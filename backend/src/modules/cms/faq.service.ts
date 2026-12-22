import { Prisma, type Faq } from '@prisma/client';
import MarkdownIt from 'markdown-it';

import type {
  CmsReorderInput,
  FaqCategoryCreateInput,
  FaqCategoryUpdateInput,
  FaqCreateInput,
  FaqPublicQuery,
  FaqUpdateInput,
  HelpArticleCreateInput,
  HelpArticleUpdateInput,
  HelpCategoryCreateInput,
  HelpCategoryUpdateInput,
} from '@shared/schemas/cms';
import { utf8ByteLength, type ListQuery } from '@shared/schemas/common';
import type {
  FaqDto,
  HelpArticleDto,
  HelpCategoryPageDto,
  HelpOverviewDto,
} from '@shared/types/cms';

import { prisma } from '../../config/prisma';
import { TEXT_MAX_BYTES } from '../../db/columnSizes';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx, type RunInTransactionOptions } from '../../events/outbox';
import {
  faqRepository,
  helpRepository,
  MAX_HELP_DEPTH,
  PUBLIC_FAQ_SORTS,
} from '../../repositories/faq.repository';
import { sortKey } from '../../repositories/helpers';
import { updateVersioned } from '../../repositories/versioned';
import { writeGuardRepository } from '../../repositories/writeGuard.repository';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import {
  buildPath,
  depthFor,
  recomputeSubtree,
  type PathNode,
  type SubtreeAdapter,
} from '../../utils/materializedPath';
import { mediaUsageService } from '../media/media-usage.service';

import { cmsCacheService } from './cmsCache.service';
import {
  toFaqDto,
  toHelpArticleSummaryDto,
  toHelpCategoryDto,
  toHelpCategoryNodeDto,
} from './cmsDto';
import { sanitizeRichHtml, toPlainText } from './htmlSanitizer';
import { auditEdit, auditIn, auditReorder, SYSTEM_ACTOR, type Actor } from './pageAudit';

const idList = jsonColumn<string[]>(undefined, 'FAQ/help targets');

/** A-128: what shoppers move on a FAQ (votes, views), never put on the editor's audit row. */
const FAQ_COUNTERS = ['helpfulYes', 'helpfulNo', 'viewCount'] as const;

/**
 * A-128: an article's columns its edit's row leaves out: the views and votes shoppers move, and
 * the HTML rendered from the Markdown (the Markdown's change says it).
 */
const HELP_ARTICLE_LEFT_OUT = ['viewCount', 'helpfulYes', 'helpfulNo', 'bodyHtml'] as const;

type LiveFaq = Awaited<ReturnType<typeof faqRepository.listAllLive>>[number];

/** A-115: the targeted FAQs are narrowed in memory, so `sort` orders them there, then by id. */
function sortFaqs(rows: LiveFaq[], query: FaqPublicQuery): LiveFaq[] {
  const key = sortKey(query.sort ?? 'position', PUBLIC_FAQ_SORTS);
  const direction = query.order === 'asc' ? 1 : -1;
  const value = (row: LiveFaq): number => (key === 'position' ? row.position : row[key].getTime());
  return [...rows].sort((a, b) => direction * (value(a) - value(b)) || a.id.localeCompare(b.id));
}

/**
 * A-129 - a help write announces the help content (`content.changed`) in its own transaction, so
 * the articles' search documents follow it; the help caches drop after the commit. `guarded`
 * (A-278): a write that sets paths in the help tree (a move, a new slug) takes the tree's guard
 * first, so such writes run one at a time and each reads the tree as the last one left it.
 */
function writeHelp<T>(
  aggregate: { type: 'HelpCategory' | 'HelpArticle'; id: string },
  write: (tx: OutboxTx) => Promise<T>,
  options?: RunInTransactionOptions,
  guarded = false,
): Promise<T> {
  const run = async (tx: OutboxTx) => {
    const result = await write(tx);
    await catalogOutbox.content(tx, aggregate, 'help-write');
    return result;
  };
  return guarded
    ? writeGuardRepository.withGuard('helpCategory', run, options)
    : runInTransaction(run, options);
}

/**
 * S3 - a write that locks a help category's row runs READ COMMITTED (A-204): what it reads after
 * the lock is what committed before it, and a lock on an id that is not there takes no gap lock
 * that a create beside it could deadlock on.
 */
const LOCKING: RunInTransactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
};

/** The help tree uses the same materialised-path machinery as the category tree (Prompt 2). */
const HELP_PATH_OPTIONS = {
  maxDepth: MAX_HELP_DEPTH,
  entity: 'Help category',
  cycleCode: 'HELP_CATEGORY_CYCLE',
};

const helpPathNode = (row: PathNode): PathNode => ({
  id: row.id,
  slug: row.slug,
  parentId: row.parentId,
  path: row.path,
  depth: row.depth,
});

/**
 * The help tree as the materialised-path algorithm walks it, inside `tx`: an edit's own
 * transaction, so the walk reads the tree as the edit left it, and a refusal anywhere in it undoes
 * the whole edit.
 */
function helpPathAdapter(tx: OutboxTx): SubtreeAdapter {
  return {
    async load(id) {
      const row = await helpRepository.findCategory(id, tx);
      return row ? helpPathNode(row) : null;
    },
    async children(parentId) {
      return (await helpRepository.categoryChildren(parentId, tx)).map(helpPathNode);
    },
    save: (id, path, depth) => helpRepository.updateCategory(id, { path, depth }, tx),
  };
}

/** `html: false` — markdown is admin input, so raw HTML in it goes through the sanitiser anyway. */
const markdown = new MarkdownIt({ html: true, linkify: true, breaks: false });

/** A-279: the FAQ category a write names is deleted or was never made, refused on its field. */
function faqCategoryNotFound(id: string): AppError {
  return AppError.notFound('FAQ category not found', { id, field: 'faqCategoryId' });
}

/** A-279's sibling: a help category's parent that is deleted or was never made, on its field. */
function parentCategoryGone(parentId: string): AppError {
  return AppError.notFound('Parent help category not found', { parentId, field: 'parentId' });
}

export const faqService = {
  /* --------------------------------------------------------- categories */

  /** A-115: a page of the FAQ categories (R5). */
  listCategories(includeInactive: boolean, query: ListQuery) {
    return faqRepository.pageCategories(includeInactive, query);
  },

  /**
   * A-128 (S1): the category and its audit row (CREATE, named) commit together. A-355 (S2): and,
   * as every FAQ and FAQ category write, the announcement that drops the page caches.
   */
  async createCategory(input: FaqCategoryCreateInput, actor: Actor = SYSTEM_ACTOR) {
    const row = await runInTransaction(async (tx) => {
      const created = await faqRepository.createCategory(
        {
          ...input,
          description: input.description ?? null,
          iconMediaId: input.iconMediaId ?? null,
        },
        tx,
      );
      await auditIn(tx, actor, {
        action: 'CREATE',
        entity: 'FaqCategory',
        entityId: created.id,
        entityLabel: created.name,
        severity: 'NOTICE',
        meta: { slug: created.slug },
      });
      await catalogOutbox.content(tx, { type: 'FaqCategory', id: created.id }, 'page-write');
      return created;
    });

    await cmsCacheService.invalidateFaqs();
    return row;
  },

  /** A-128 (S1): the version's compare-and-set and its audit row (what it changed) together. */
  async updateCategory(id: string, input: FaqCategoryUpdateInput, actor: Actor = SYSTEM_ACTOR) {
    const existing = await faqRepository.findCategory(id);
    if (!existing) throw AppError.notFound('FAQ category not found', { id });

    const { version, ...data } = input;
    await runInTransaction(async (tx) => {
      // As this transaction found it: its version makes it the state the edit replaces.
      const before = (await faqRepository.findCategory(id, tx)) ?? existing;
      await updateVersioned(tx.faqCategory, 'FaqCategory', id, version, data);
      const after = (await faqRepository.findCategory(id, tx)) ?? before;
      await auditEdit(tx, actor, {
        entity: 'FaqCategory',
        entityId: id,
        label: after.name,
        fields: Object.keys(data),
        before,
        after,
      });
      await catalogOutbox.content(tx, { type: 'FaqCategory', id }, 'page-write');
    });
    await cmsCacheService.invalidateFaqs();

    return faqRepository.findCategory(id);
  },

  /**
   * S3 (A-279), as a help category's delete: the category's row is locked first, and only then are
   * its FAQs counted, in the same transaction as the delete. A FAQ put in it meanwhile either landed
   * first and is named in the 409, or waits for the delete and is refused (404). No FAQ lands in a
   * deleted category. A-128 (S1): the delete's audit row commits with it.
   */
  async removeCategory(id: string, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    await runInTransaction(async (tx) => {
      if (!(await faqRepository.lockCategory(id, 'update', tx))) {
        throw AppError.notFound('FAQ category not found', { id });
      }

      const faqs = await faqRepository.faqsIn(id, tx);
      if (faqs.first) {
        const { first } = faqs;
        throw new AppError(
          409,
          'FAQ_CATEGORY_HAS_FAQS',
          faqs.count === 1
            ? `Move or delete the FAQ “${first.question}” first`
            : `Move or delete its ${faqs.count} FAQs first, starting with “${first.question}”`,
          { faqs: faqs.count, conflictsWith: { id: first.id, name: first.question } },
        );
      }

      // Read behind its lock: the name its row keeps.
      const category = await faqRepository.findCategory(id, tx);
      await faqRepository.softDeleteCategory(id, tx);
      await auditIn(tx, actor, {
        action: 'DELETE',
        entity: 'FaqCategory',
        entityId: id,
        entityLabel: category?.name ?? null,
        severity: 'WARNING',
        meta: { slug: category?.slug ?? null },
      });
      await catalogOutbox.content(tx, { type: 'FaqCategory', id }, 'page-write');
    }, LOCKING);
    await cmsCacheService.invalidateFaqs();
  },

  /* --------------------------------------------------------------- faqs */

  async get(id: string) {
    const faq = await faqRepository.findById(id);
    if (!faq) throw AppError.notFound('FAQ not found', { id });
    return faq;
  },

  /** A-115: a page of the admin's FAQs (R5). */
  list(
    filter: { visibility?: string; categoryId?: string; includeInactive?: boolean },
    query: ListQuery,
  ) {
    return faqRepository.page(filter, query);
  },

  /**
   * S3 (A-279) - the category is share-locked to the commit: a delete of it waits for this FAQ and
   * then finds it in its way; a category deleted first, or never made, is refused (404). A-128
   * (S1): the FAQ's audit row commits with it.
   */
  async create(input: FaqCreateInput, actor: Actor = SYSTEM_ACTOR) {
    const { targetProductIds, targetCategoryIds, faqCategoryId, ...rest } = input;

    const faq = await runInTransaction(async (tx) => {
      if (
        typeof faqCategoryId === 'string' &&
        !(await faqRepository.lockCategory(faqCategoryId, 'share', tx))
      ) {
        throw faqCategoryNotFound(faqCategoryId);
      }

      const created = await faqRepository.create(
        {
          ...rest,
          faqCategoryId: faqCategoryId ?? null,
          // An answer is rendered as text, not markup: a FAQ is not a place to embed an iframe.
          answer: toPlainText(rest.answer, 8_000) || rest.answer,
          targetProductIdsJson: idList.serialize(targetProductIds ?? null),
          targetCategoryIdsJson: idList.serialize(targetCategoryIds ?? null),
        },
        tx,
      );
      await auditIn(tx, actor, {
        action: 'CREATE',
        entity: 'Faq',
        entityId: created.id,
        entityLabel: created.question,
        severity: 'NOTICE',
      });
      await catalogOutbox.content(tx, { type: 'Faq', id: created.id }, 'page-write');
      return created;
    }, LOCKING);

    await cmsCacheService.invalidateFaqs();
    return faq;
  },

  /**
   * One transaction, as a help article's edit: the version predicate first, then a new category is
   * share-locked before the FAQ moves into it (S3, A-279): one being deleted is waited for and then
   * refused, like one deleted or never made (404 on faqCategoryId); nothing of the edit is saved.
   * Its audit row (a FAQ switched on or off says so) and the announcement that drops the pages
   * showing it commit with it (S1, class 3). A-128: the row names the FAQ and what the edit
   * changed, read in the transaction.
   */
  async update(id: string, input: FaqUpdateInput, actor: Actor = SYSTEM_ACTOR) {
    const existing = await this.get(id);
    const { version, targetProductIds, targetCategoryIds, faqCategoryId, ...rest } = input;
    const moving = faqCategoryId !== undefined && faqCategoryId !== existing.faqCategoryId;

    await runInTransaction(async (tx) => {
      // As this transaction found it: the version predicate makes it the state the edit replaces.
      const before = (await faqRepository.findById(id, tx)) ?? existing;
      await updateVersioned(tx.faq, 'Faq', id, version, {
        ...rest,
        ...(rest.answer ? { answer: toPlainText(rest.answer, 8_000) || rest.answer } : {}),
        ...(targetProductIds !== undefined
          ? { targetProductIdsJson: idList.serialize(targetProductIds ?? null) }
          : {}),
        ...(targetCategoryIds !== undefined
          ? { targetCategoryIdsJson: idList.serialize(targetCategoryIds ?? null) }
          : {}),
      });

      if (moving) {
        if (
          typeof faqCategoryId === 'string' &&
          !(await faqRepository.lockCategory(faqCategoryId, 'share', tx))
        ) {
          throw faqCategoryNotFound(faqCategoryId);
        }
        await faqRepository.moveToCategory(id, faqCategoryId ?? null, tx);
      }

      const after = (await faqRepository.findById(id, tx)) ?? before;
      await auditEdit(tx, actor, {
        entity: 'Faq',
        entityId: id,
        label: after.question,
        fields: Object.keys(input).filter((key) => key !== 'version'),
        before,
        after,
        leaveOut: FAQ_COUNTERS,
      });
      await catalogOutbox.content(tx, { type: 'Faq', id }, 'page-write');
    }, LOCKING);

    await cmsCacheService.invalidateFaqs();
    return this.get(id);
  },

  /** A-128 (S1): the delete and its audit row (DELETE, named) commit together. */
  async remove(id: string, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    const faq = await this.get(id);
    await runInTransaction(async (tx) => {
      await faqRepository.softDelete(id, tx);
      await auditIn(tx, actor, {
        action: 'DELETE',
        entity: 'Faq',
        entityId: id,
        entityLabel: faq.question,
        severity: 'WARNING',
      });
      await catalogOutbox.content(tx, { type: 'Faq', id }, 'page-write');
    });
    await cmsCacheService.invalidateFaqs();
  },

  /** A-128 (S1): the new order and one audit row per FAQ it moved commit together. */
  async reorder(input: CmsReorderInput, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    await runInTransaction(async (tx) => {
      const before = await faqRepository.positionsOf(
        input.order.map((entry) => entry.id),
        tx,
      );
      await faqRepository.reorder(input.order, tx);
      await auditReorder(
        tx,
        actor,
        'Faq',
        before.map((row) => ({ id: row.id, position: row.position, label: row.question })),
        input.order,
      );
      await catalogOutbox.content(tx, { type: 'Faq', id: 'reorder' }, 'page-write');
    });
    await cmsCacheService.invalidateFaqs();
  },

  /**
   * Which FAQs apply here.
   *
   * Targeting is deliberately inclusive: a FAQ with no targets applies everywhere in its
   * visibility, and one with targets applies only where listed. The alternative — empty means
   * nowhere — would silently hide every FAQ an admin forgot to target.
   */
  /**
   * A-115: a page of the FAQs a shopper may read (R5), in the admin's order unless `sort` says
   * otherwise. The targeting below narrows every live FAQ in memory, so it pages there too.
   */
  async publicList(query: FaqPublicQuery) {
    if (query.q) {
      const found = await faqRepository.searchPage(query.q, query);
      return {
        items: found.items.map((faq) => this.toDto(faq)),
        total: found.total,
        page: query.page,
        limit: query.limit,
      };
    }

    const [all, product, category] = await Promise.all([
      faqRepository.listAllLive(),
      query.productSlug
        ? prisma.product.findFirst({
            where: { slug: query.productSlug, deletedAt: null },
            select: { id: true, categories: { select: { categoryId: true } } },
          })
        : Promise.resolve(null),
      query.categorySlug
        ? prisma.category.findFirst({
            where: { slug: query.categorySlug, deletedAt: null },
            select: { id: true },
          })
        : Promise.resolve(null),
    ]);

    const categoryIds = new Set<string>([
      ...(category ? [category.id] : []),
      ...(product?.categories.map((entry) => entry.categoryId) ?? []),
    ]);

    const matched = all.filter((faq) => {
      if (query.visibility && faq.visibility !== query.visibility) return false;

      const products = idList.parseOrNull(faq.targetProductIdsJson);
      const categories = idList.parseOrNull(faq.targetCategoryIdsJson);

      if (!products?.length && !categories?.length) {
        // Untargeted: applies everywhere, unless the caller asked about a specific thing and
        // wants only what is specific to it.
        return true;
      }

      if (products?.length && product && products.includes(product.id)) return true;
      if (categories?.length && [...categoryIds].some((id) => categories.includes(id))) return true;

      return false;
    });

    const ordered = query.sort ? sortFaqs(matched, query) : matched;
    const start = (query.page - 1) * query.limit;
    return {
      items: ordered.slice(start, start + query.limit).map((faq) => this.toDto(faq)),
      total: matched.length,
      page: query.page,
      limit: query.limit,
    };
  },

  toDto(faq: Faq): FaqDto {
    return toFaqDto(faq);
  },

  async vote(id: string, helpful: boolean): Promise<{ counted: boolean }> {
    await this.get(id);
    await faqRepository.vote(id, helpful);

    return { counted: true };
  },
};

/* ------------------------------------------------------------ help centre */

export const helpService = {
  /** The category tree, built from the materialised path in memory — one query, not one per node. */
  async tree(includeInactive = false) {
    const rows = await helpRepository.listCategories(includeInactive);

    const byId = new Map(
      rows.map((row) => ({ ...row, children: [] as typeof rows })).map((row) => [row.id, row]),
    );

    const roots: ((typeof rows)[number] & { children: unknown[] })[] = [];

    for (const row of byId.values()) {
      if (row.parentId && byId.has(row.parentId)) byId.get(row.parentId)!.children.push(row);
      else roots.push(row);
    }

    return roots;
  },

  /**
   * The parent is share-locked to the commit (S3): a delete of it waits for this one and then
   * finds the new sub-category in its way; a parent deleted first is refused here (404). A-128
   * (S1): the category's audit row commits with it.
   */
  async createCategory(input: HelpCategoryCreateInput, actor: Actor = SYSTEM_ACTOR) {
    const row = await runInTransaction(async (tx) => {
      const parent = input.parentId
        ? (await helpRepository.lockCategory(input.parentId, 'share', tx))
          ? await helpRepository.findCategory(input.parentId, tx)
          : null
        : null;

      if (input.parentId && !parent) throw parentCategoryGone(input.parentId);

      const depth = depthFor(parent?.depth ?? null);
      if (depth > MAX_HELP_DEPTH) {
        throw AppError.validation(`Help categories may nest ${MAX_HELP_DEPTH + 1} levels deep`, {
          depth,
          max: MAX_HELP_DEPTH,
          field: 'parentId',
        });
      }

      const created = await helpRepository.createCategory(
        {
          ...input,
          description: input.description ?? null,
          iconMediaId: input.iconMediaId ?? null,
          parentId: input.parentId ?? null,
          path: buildPath(parent?.path ?? null, input.slug),
          depth,
        },
        tx,
      );
      await auditIn(tx, actor, {
        action: 'CREATE',
        entity: 'HelpCategory',
        entityId: created.id,
        entityLabel: created.name,
        severity: 'NOTICE',
        meta: { slug: created.slug, path: created.path },
      });
      await catalogOutbox.content(tx, { type: 'HelpCategory', id: created.id }, 'help-write');
      return created;
    }, LOCKING);

    await cmsCacheService.invalidateHelp();
    return row;
  },

  /**
   * One transaction, as the category tree's edit and move: the version predicate first, then the
   * fields, the new parent and the path of the node and every descendant (moving a branch, or a
   * new slug, rewrites them all), then the announcement - an article's document shows its
   * category's name. Whatever refuses the edit - a stale version (409), a parent missing or
   * deleted (404), a cycle (409), the depth cap (422) - rolls all of it back: nothing is saved,
   * moved or announced. A move or a new slug takes the help tree's guard first (A-278), so two at
   * once cannot write a branch's paths from what the other has not committed. A-128 (S1): its
   * audit row (what it changed, read in the transaction) commits with it.
   */
  async updateCategory(id: string, input: HelpCategoryUpdateInput, actor: Actor = SYSTEM_ACTOR) {
    const existing = await helpRepository.findCategory(id);
    if (!existing) throw AppError.notFound('Help category not found', { id });

    const { version, parentId, ...data } = input;
    const newParentId = parentId === undefined ? existing.parentId : (parentId ?? null);
    const moving = newParentId !== existing.parentId;
    const renaming = data.slug !== undefined && data.slug !== existing.slug;

    await writeHelp(
      { type: 'HelpCategory', id },
      async (tx) => {
        // As this transaction found it: its version makes it the state the edit replaces.
        const before = (await helpRepository.findCategory(id, tx)) ?? existing;
        await updateVersioned(tx.helpCategory, 'HelpCategory', id, version, data);

        if (moving) {
          // S3 - share-locked to the commit, as on create: a parent being deleted is waited for,
          // then refused (404), and a parent that never existed never reaches its foreign key.
          if (newParentId && !(await helpRepository.lockCategory(newParentId, 'share', tx))) {
            throw parentCategoryGone(newParentId);
          }
          await helpRepository.updateCategory(id, { parentId: newParentId }, tx);
        }

        if (moving || renaming) {
          await recomputeSubtree(id, helpPathAdapter(tx), HELP_PATH_OPTIONS);
        }

        const after = (await helpRepository.findCategory(id, tx)) ?? before;
        await auditEdit(tx, actor, {
          entity: 'HelpCategory',
          entityId: id,
          label: after.name,
          fields: Object.keys(input).filter((key) => key !== 'version'),
          before,
          after,
        });
      },
      LOCKING,
      moving || renaming,
    );

    await cmsCacheService.invalidateHelp();

    return helpRepository.findCategory(id);
  },

  /**
   * S3 - the category's row is locked first, and only then are its sub-categories and articles
   * counted, in the same transaction as the delete: a sub-category or article put in it meanwhile
   * either landed first and is named in the 409, or waits for the delete and is refused (404). No
   * write lands in a deleted category. A-128 (S1): the delete's audit row commits with it.
   */
  async removeCategory(id: string, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    await writeHelp(
      { type: 'HelpCategory', id },
      async (tx) => {
        if (!(await helpRepository.lockCategory(id, 'update', tx))) {
          throw AppError.notFound('Help category not found', { id });
        }

        const children = await helpRepository.categoryChildren(id, tx);
        const child = children[0];
        if (child) {
          throw new AppError(
            409,
            'HELP_CATEGORY_HAS_CHILDREN',
            children.length === 1
              ? `Move or delete the sub-category “${child.name}” first`
              : `Move or delete its ${children.length} sub-categories first, starting with “${child.name}”`,
            { children: children.length, conflictsWith: { id: child.id, name: child.name } },
          );
        }

        const articles = await helpRepository.articlesIn(id, tx);
        if (articles.first) {
          const { first } = articles;
          throw new AppError(
            409,
            'HELP_CATEGORY_HAS_ARTICLES',
            articles.count === 1
              ? `Move or delete the article “${first.title}” first`
              : `Move or delete its ${articles.count} articles first, starting with “${first.title}”`,
            { articles: articles.count, conflictsWith: { id: first.id, name: first.title } },
          );
        }

        // Read behind its lock: the name its row keeps.
        const category = await helpRepository.findCategory(id, tx);
        await helpRepository.softDeleteCategory(id, tx);
        await auditIn(tx, actor, {
          action: 'DELETE',
          entity: 'HelpCategory',
          entityId: id,
          entityLabel: category?.name ?? null,
          severity: 'WARNING',
          meta: { slug: category?.slug ?? null },
        });
      },
      LOCKING,
    );
    await cmsCacheService.invalidateHelp();
  },

  /* ----------------------------------------------------------- articles */

  async getArticle(id: string) {
    const article = await helpRepository.findArticle(id);
    if (!article) throw AppError.notFound('Help article not found', { id });
    return article;
  },

  /** A-115: a page of the admin's help articles (R5). */
  listArticles(
    filter: { categoryId?: string; status?: string; includeDrafts?: boolean },
    query: ListQuery,
  ) {
    return helpRepository.pageArticles(filter, query);
  },

  /**
   * Markdown is rendered and sanitised HERE, at write time. Read paths never run a parser. The HTML
   * is longer than its Markdown and has a TEXT column of its own, so an article whose Markdown fits
   * but whose HTML would not is refused on the field the editor wrote (the A-023 class).
   */
  async renderBody(bodyMarkdown: string): Promise<string> {
    const html = sanitizeRichHtml(markdown.render(bodyMarkdown), {
      iframeHosts: await cmsCacheService.iframeHosts(),
      // A help article has no reason to embed a third-party frame.
      allowIframes: false,
    });
    if (utf8ByteLength(html) > TEXT_MAX_BYTES) {
      throw new AppError(
        422,
        'VALUE_TOO_LONG',
        'This article is too long once formatted: shorten it or split it in two',
        { field: 'bodyMarkdown' },
      );
    }
    return html;
  },

  /** A-128 (S1): the article, its announcement and its audit row (CREATE) commit together. */
  async createArticle(input: HelpArticleCreateInput, actor: Actor = SYSTEM_ACTOR) {
    // A-279: refused on the field that names it, as the article's move is.
    const categoryGone = () =>
      AppError.notFound('Help category not found', {
        id: input.helpCategoryId,
        field: 'helpCategoryId',
      });
    const category = await helpRepository.findCategory(input.helpCategoryId);
    if (!category) throw categoryGone();

    const clash = await helpRepository.slugExists(input.slug, null);
    if (clash) {
      throw new AppError(409, 'SLUG_TAKEN', `Another article uses "${input.slug}"`, {
        ...input,
        field: 'slug',
      });
    }

    const { relatedArticleIds, ...rest } = input;
    const bodyHtml = await this.renderBody(rest.bodyMarkdown);

    const article = await runInTransaction(async (tx) => {
      // S3 - share-locked to the commit: a delete of the category waits for this article and then
      // finds it in its way; a category deleted since the check above is refused here.
      if (!(await helpRepository.lockCategory(input.helpCategoryId, 'share', tx))) {
        throw categoryGone();
      }

      const created = await helpRepository.createArticle(
        {
          ...rest,
          excerpt: rest.excerpt ?? toPlainText(bodyHtml, 300),
          bodyHtml,
          seoTitle: rest.seoTitle ?? null,
          seoDescription: rest.seoDescription ?? null,
          relatedArticleIdsJson: idList.serialize(relatedArticleIds ?? null),
          publishedAt: rest.status === 'PUBLISHED' ? new Date() : null,
        },
        tx,
      );
      await auditIn(tx, actor, {
        action: 'CREATE',
        entity: 'HelpArticle',
        entityId: created.id,
        entityLabel: created.title,
        severity: 'NOTICE',
        meta: { slug: created.slug, status: created.status },
      });
      await catalogOutbox.content(tx, { type: 'HelpArticle', id: created.id }, 'help-write');
      return created;
    }, LOCKING);

    await cmsCacheService.invalidateHelp();
    return article;
  },

  /**
   * As a help category's edit: one transaction, the version predicate first. A new category is
   * share-locked before the article moves into it (S3): one being deleted is waited for and then
   * refused, like one deleted or never made (404 on helpCategoryId); nothing of the edit is saved.
   */
  async updateArticle(id: string, input: HelpArticleUpdateInput, actor: Actor = SYSTEM_ACTOR) {
    const existing = await this.getArticle(id);
    const { version, relatedArticleIds, helpCategoryId, ...rest } = input;
    const moving = helpCategoryId !== undefined && helpCategoryId !== existing.helpCategoryId;

    if (rest.slug && rest.slug !== existing.slug) {
      const clash = await helpRepository.slugExists(rest.slug, id);
      if (clash) {
        throw new AppError(409, 'SLUG_TAKEN', `Another article uses "${rest.slug}"`, {
          ...rest,
          ...(helpCategoryId !== undefined ? { helpCategoryId } : {}),
          field: 'slug',
        });
      }
    }

    const bodyHtml = rest.bodyMarkdown ? await this.renderBody(rest.bodyMarkdown) : undefined;
    await writeHelp(
      { type: 'HelpArticle', id },
      async (tx) => {
        // As this transaction found it: the version predicate makes it the state replaced.
        const before = (await helpRepository.findArticle(id, tx)) ?? existing;
        await updateVersioned(tx.helpArticle, 'HelpArticle', id, version, {
          ...rest,
          ...(bodyHtml !== undefined ? { bodyHtml } : {}),
          ...(relatedArticleIds !== undefined
            ? { relatedArticleIdsJson: idList.serialize(relatedArticleIds ?? null) }
            : {}),
          ...(rest.status === 'PUBLISHED' && !existing.publishedAt
            ? { publishedAt: new Date() }
            : {}),
        });

        if (moving) {
          if (!(await helpRepository.lockCategory(helpCategoryId, 'share', tx))) {
            throw AppError.notFound('Help category not found', {
              id: helpCategoryId,
              field: 'helpCategoryId',
            });
          }
          await helpRepository.moveArticle(id, helpCategoryId, tx);
        }

        // S1 (class 3): a publication or withdrawal commits with its audit row, which says so.
        // A-128: the row names the article and what the edit changed, read in the transaction.
        const after = (await helpRepository.findArticle(id, tx)) ?? before;
        await auditEdit(tx, actor, {
          entity: 'HelpArticle',
          entityId: id,
          label: after.title,
          fields: Object.keys(input).filter((key) => key !== 'version'),
          before,
          after,
          leaveOut: HELP_ARTICLE_LEFT_OUT,
        });
      },
      LOCKING,
    );

    await cmsCacheService.invalidateHelp();
    return this.getArticle(id);
  },

  /** A-128 (S1): the delete, its announcement and its audit row (DELETE) commit together. */
  async removeArticle(id: string, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    const article = await this.getArticle(id);
    await writeHelp({ type: 'HelpArticle', id }, async (tx) => {
      await helpRepository.softDeleteArticle(id, tx);
      await auditIn(tx, actor, {
        action: 'DELETE',
        entity: 'HelpArticle',
        entityId: id,
        entityLabel: article.title,
        severity: 'WARNING',
        meta: { slug: article.slug },
      });
    });
    await mediaUsageService.detachEntity('CMS_PAGE', id);
    await cmsCacheService.invalidateHelp();
  },

  /** A-128: one audit row per article the reorder moved, in its transaction. */
  async reorderArticles(input: CmsReorderInput, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    await writeHelp({ type: 'HelpArticle', id: 'reorder' }, async (tx) => {
      const before = await helpRepository.articlePositionsOf(
        input.order.map((entry) => entry.id),
        tx,
      );
      await helpRepository.reorderArticles(input.order, tx);
      await auditReorder(
        tx,
        actor,
        'HelpArticle',
        before.map((row) => ({ id: row.id, position: row.position, label: row.title })),
        input.order,
      );
    });
    await cmsCacheService.invalidateHelp();
  },

  /* ------------------------------------------------------------ public */

  async publicArticle(slug: string): Promise<HelpArticleDto> {
    const article = await helpRepository.findArticleBySlug(slug);

    if (!article || article.status !== 'PUBLISHED') {
      throw AppError.notFound('Help article not found', { slug });
    }

    const related = await helpRepository.articlesByIds(
      idList.parseOrNull(article.relatedArticleIdsJson) ?? [],
    );

    void helpRepository.bumpArticleView(article.id).catch(() => undefined);

    return {
      id: article.id,
      slug: article.slug,
      title: article.title,
      excerpt: article.excerpt,
      bodyHtml: article.bodyHtml,
      helpCategoryId: article.helpCategoryId,
      helpfulYes: article.helpfulYes,
      helpfulNo: article.helpfulNo,
      seoTitle: article.seoTitle,
      seoDescription: article.seoDescription,
      publishedAt: article.publishedAt?.toISOString() ?? null,
      related: related.map(toHelpArticleSummaryDto),
    };
  },

  async publicCategory(slug: string): Promise<HelpCategoryPageDto> {
    const category = await helpRepository.findCategoryBySlug(slug);
    if (!category || !category.isActive)
      throw AppError.notFound('Help category not found', { slug });

    const [articles, children] = await Promise.all([
      helpRepository.listArticles({ categoryId: category.id }),
      helpRepository.categoryChildren(category.id),
    ]);

    return {
      id: category.id,
      slug: category.slug,
      name: category.name,
      description: category.description,
      children: children.filter((child) => child.isActive).map(toHelpCategoryDto),
      articles: articles.map(toHelpArticleSummaryDto),
    };
  },

  async overview(): Promise<HelpOverviewDto> {
    const [tree, featured] = await Promise.all([this.tree(), helpRepository.listArticles({})]);

    return {
      categories: tree.map(toHelpCategoryNodeDto),
      featured: featured.slice(0, 8).map((article) => ({
        ...toHelpArticleSummaryDto(article),
        helpCategoryId: article.helpCategoryId,
      })),
    };
  },

  async voteArticle(id: string, helpful: boolean): Promise<{ counted: boolean }> {
    await this.getArticle(id);
    await helpRepository.voteArticle(id, helpful);

    return { counted: true };
  },
};
