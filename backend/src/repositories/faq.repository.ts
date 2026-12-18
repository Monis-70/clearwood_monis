import type { Prisma } from '@prisma/client';

import type { ListQuery } from '@shared/schemas/common';

import { prisma } from '../config/prisma';

import { orderBy, pageResult, skipTake } from './helpers';

/** R1 — FAQs and the help centre reach Prisma only through this file. */

const live = { deletedAt: null, isActive: true };

/** How deep the help tree nests below a top-level category: three levels in all. */
export const MAX_HELP_DEPTH = 2;

/**
 * A help category shoppers can open (class 1, the Part G sweep): live and shown, and so is every
 * category above it - hiding a category hides its whole branch, as a hidden menu item takes its
 * sub-items with it. `levels`: how many levels of the tree there are to check, this one included.
 */
function shownCategoryWhere(levels: number): Prisma.HelpCategoryWhereInput {
  return {
    deletedAt: null,
    isActive: true,
    ...(levels > 1
      ? { OR: [{ parentId: null }, { parent: { is: shownCategoryWhere(levels - 1) } }] }
      : { parentId: null }),
  };
}

const shownCategory = shownCategoryWhere(MAX_HELP_DEPTH + 1);

/**
 * A help article shoppers can open: published, and in a category they can open. Whatever lists
 * articles publicly reads through it: the pages, the sitemap and the search documents (A-315).
 */
export const shownArticle = {
  deletedAt: null,
  status: 'PUBLISHED',
  category: { is: shownCategory },
} satisfies Prisma.HelpArticleWhereInput;
/** H2 (A-115): what the public FAQ list sorts by; otherwise the admin's order. */
export const PUBLIC_FAQ_SORTS = ['position', 'createdAt', 'updatedAt'] as const;
/** ...and the admin's lists of FAQs, FAQ categories and help articles. */
const ADMIN_FAQ_SORTS = ['position', 'visibility', 'helpfulYes', 'createdAt', 'updatedAt'] as const;
const FAQ_CATEGORY_SORTS = ['name', 'slug', 'position', 'createdAt', 'updatedAt'] as const;
const HELP_ARTICLE_SORTS = [
  'title',
  'slug',
  'status',
  'position',
  'viewCount',
  'publishedAt',
  'createdAt',
  'updatedAt',
] as const;

export const faqRepository = {
  listCategories(includeInactive = false) {
    return prisma.faqCategory.findMany({
      where: { deletedAt: null, ...(includeInactive ? {} : { isActive: true }) },
      orderBy: { position: 'asc' },
    });
  },

  /** A-115: a page of the FAQ categories (R5), by position unless `sort` says otherwise. */
  async pageCategories(includeInactive: boolean, query: ListQuery) {
    const where = { deletedAt: null, ...(includeInactive ? {} : { isActive: true }) };
    const [items, total] = await Promise.all([
      prisma.faqCategory.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, FAQ_CATEGORY_SORTS, [{ position: 'asc' }]),
        ...skipTake(query),
      }),
      prisma.faqCategory.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  findCategory(id: string, client: Prisma.TransactionClient = prisma) {
    return client.faqCategory.findFirst({ where: { id, deletedAt: null } });
  },

  /**
   * S3 (A-279) - locks a live FAQ category's row to the end of `tx`, as `helpRepository`'s
   * `lockCategory` does a help category's: `update` to delete it, `share` to put a FAQ in it. The
   * two wait for each other, so no FAQ lands in a category that is being deleted, and a delete sees
   * every FAQ that landed before it. False: missing or deleted.
   */
  async lockCategory(
    id: string,
    mode: 'update' | 'share',
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const rows =
      mode === 'update'
        ? await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM FaqCategory WHERE id = ${id} AND deletedAt IS NULL FOR UPDATE`
        : await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM FaqCategory WHERE id = ${id} AND deletedAt IS NULL FOR SHARE`;
    return rows.length > 0;
  },

  createCategory(
    data: Prisma.FaqCategoryUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.faqCategory.create({ data });
  },

  softDeleteCategory(id: string, client: Prisma.TransactionClient = prisma) {
    return client.faqCategory.update({ where: { id }, data: { deletedAt: new Date() } });
  },

  /** How many live FAQs a category holds (hidden ones too), and the first as staff list them. */
  async faqsIn(
    categoryId: string,
    client: Prisma.TransactionClient = prisma,
  ): Promise<{ count: number; first: { id: string; question: string } | null }> {
    const where = { faqCategoryId: categoryId, deletedAt: null };
    const count = await client.faq.count({ where });
    const first =
      count > 0
        ? await client.faq.findFirst({
            where,
            orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
            select: { id: true, question: true },
          })
        : null;
    return { count, first };
  },

  findById(id: string, client: Prisma.TransactionClient = prisma) {
    return client.faq.findFirst({ where: { id, deletedAt: null } });
  },

  list(filter: { visibility?: string; categoryId?: string; includeInactive?: boolean }) {
    return prisma.faq.findMany({
      where: {
        deletedAt: null,
        ...(filter.includeInactive ? {} : { isActive: true }),
        ...(filter.visibility ? { visibility: filter.visibility } : {}),
        ...(filter.categoryId ? { faqCategoryId: filter.categoryId } : {}),
      },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    });
  },

  /** A-115: a page of the admin's FAQs (R5), by position unless `sort` says otherwise. */
  async page(
    filter: { visibility?: string; categoryId?: string; includeInactive?: boolean },
    query: ListQuery,
  ) {
    const where: Prisma.FaqWhereInput = {
      deletedAt: null,
      ...(filter.includeInactive ? {} : { isActive: true }),
      ...(filter.visibility ? { visibility: filter.visibility } : {}),
      ...(filter.categoryId ? { faqCategoryId: filter.categoryId } : {}),
    };
    const [items, total] = await Promise.all([
      prisma.faq.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, ADMIN_FAQ_SORTS, [
          { position: 'asc' },
          { createdAt: 'asc' },
        ]),
        ...skipTake(query),
      }),
      prisma.faq.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  /** Everything live, for the targeting filter to narrow in memory rather than in five queries. */
  listAllLive() {
    return prisma.faq.findMany({ where: live, orderBy: { position: 'asc' } });
  },

  /**
   * A-115: a page of the live FAQs a question matches (R5), as `searchPage` orders them: by
   * position unless `sort` says otherwise, each ordering ending with the id.
   */
  async searchPage(
    term: string,
    query: { page: number; limit: number; sort?: string; order: 'asc' | 'desc' },
  ) {
    const where = {
      ...live,
      OR: [{ question: { contains: term } }, { answer: { contains: term } }],
    };
    const [items, total] = await Promise.all([
      prisma.faq.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, PUBLIC_FAQ_SORTS, [{ position: 'asc' }]),
        ...skipTake(query),
      }),
      prisma.faq.count({ where }),
    ]);
    return { items, total };
  },

  create(data: Prisma.FaqUncheckedCreateInput, client: Prisma.TransactionClient = prisma) {
    return client.faq.create({ data });
  },

  /** Into another category (or none): only after the caller has share-locked it (`lockCategory`). */
  moveToCategory(id: string, faqCategoryId: string | null, client: Prisma.TransactionClient) {
    return client.faq.update({ where: { id }, data: { faqCategoryId } });
  },

  softDelete(id: string, client: Prisma.TransactionClient = prisma) {
    return client.faq.update({ where: { id }, data: { deletedAt: new Date() } });
  },

  vote(id: string, helpful: boolean) {
    return prisma.faq.updateMany({
      where: { id, deletedAt: null },
      data: helpful ? { helpfulYes: { increment: 1 } } : { helpfulNo: { increment: 1 } },
    });
  },

  /** A-128: where these FAQs stand now, read in the reorder's transaction. */
  positionsOf(ids: string[], client: Prisma.TransactionClient) {
    return client.faq.findMany({
      where: { id: { in: ids } },
      select: { id: true, question: true, position: true },
    });
  },

  /** In the caller's transaction (A-128: with the reorder's audit rows). */
  async reorder(
    order: { id: string; position: number }[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    for (const entry of order) {
      await tx.faq.updateMany({ where: { id: entry.id }, data: { position: entry.position } });
    }
  },
};

export const helpRepository = {
  /** Every live category for staff; for shoppers (the default), those they can open. */
  listCategories(includeInactive = false) {
    return prisma.helpCategory.findMany({
      where: includeInactive ? { deletedAt: null } : shownCategory,
      orderBy: [{ depth: 'asc' }, { position: 'asc' }],
    });
  },

  findCategory(id: string, client: Prisma.TransactionClient = prisma) {
    return client.helpCategory.findFirst({ where: { id, deletedAt: null } });
  },

  /**
   * S3 - locks a live category's row to the end of `tx`: `update` to delete it, `share` to put a
   * sub-category or an article in it. The two wait for each other, so nothing lands in a category
   * that is being deleted, and a delete sees what landed before it. False: missing or deleted.
   */
  async lockCategory(
    id: string,
    mode: 'update' | 'share',
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const rows =
      mode === 'update'
        ? await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM HelpCategory WHERE id = ${id} AND deletedAt IS NULL FOR UPDATE`
        : await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM HelpCategory WHERE id = ${id} AND deletedAt IS NULL FOR SHARE`;
    return rows.length > 0;
  },

  /** The category shoppers open at this slug: one in a hidden branch is not there. */
  findCategoryBySlug(slug: string) {
    return prisma.helpCategory.findFirst({ where: { slug, ...shownCategory } });
  },

  createCategory(
    data: Prisma.HelpCategoryUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.helpCategory.create({ data });
  },

  updateCategory(
    id: string,
    data: Prisma.HelpCategoryUncheckedUpdateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.helpCategory.update({ where: { id }, data });
  },

  softDeleteCategory(id: string, client: Prisma.TransactionClient = prisma) {
    return client.helpCategory.update({ where: { id }, data: { deletedAt: new Date() } });
  },

  categoryChildren(parentId: string, client: Prisma.TransactionClient = prisma) {
    return client.helpCategory.findMany({
      where: { parentId, deletedAt: null },
      orderBy: { position: 'asc' },
    });
  },

  /** How many live articles a category holds, and the first as staff list them (to name it). */
  async articlesIn(
    categoryId: string,
    client: Prisma.TransactionClient = prisma,
  ): Promise<{ count: number; first: { id: string; title: string } | null }> {
    const where = { helpCategoryId: categoryId, deletedAt: null };
    const count = await client.helpArticle.count({ where });
    const first =
      count > 0
        ? await client.helpArticle.findFirst({
            where,
            orderBy: [{ position: 'asc' }, { title: 'asc' }],
            select: { id: true, title: true },
          })
        : null;
    return { count, first };
  },

  findArticle(id: string, client: Prisma.TransactionClient = prisma) {
    return client.helpArticle.findFirst({ where: { id, deletedAt: null } });
  },

  /** The article shoppers open at this slug (any status: the caller refuses an unpublished one). */
  findArticleBySlug(slug: string) {
    return prisma.helpArticle.findFirst({
      where: { slug, deletedAt: null, category: { is: shownCategory } },
    });
  },

  /** Every article for staff (`includeDrafts`); for shoppers, those they can open. */
  listArticles(filter: { categoryId?: string; status?: string; includeDrafts?: boolean }) {
    return prisma.helpArticle.findMany({
      where: {
        deletedAt: null,
        ...(filter.categoryId ? { helpCategoryId: filter.categoryId } : {}),
        ...(filter.includeDrafts ? {} : shownArticle),
        ...(filter.status ? { status: filter.status } : {}),
      },
      orderBy: [{ position: 'asc' }, { title: 'asc' }],
    });
  },

  /** A-115: a page of the admin's articles (R5), by position then title unless `sort` says so. */
  async pageArticles(
    filter: { categoryId?: string; status?: string; includeDrafts?: boolean },
    query: ListQuery,
  ) {
    const where: Prisma.HelpArticleWhereInput = {
      deletedAt: null,
      ...(filter.categoryId ? { helpCategoryId: filter.categoryId } : {}),
      ...(filter.includeDrafts ? {} : { status: 'PUBLISHED' }),
      ...(filter.status ? { status: filter.status } : {}),
    };
    const [items, total] = await Promise.all([
      prisma.helpArticle.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, HELP_ARTICLE_SORTS, [
          { position: 'asc' },
          { title: 'asc' },
        ]),
        ...skipTake(query),
      }),
      prisma.helpArticle.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  articlesByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);

    return prisma.helpArticle.findMany({
      where: { id: { in: ids }, ...shownArticle },
      select: { id: true, slug: true, title: true, excerpt: true },
    });
  },

  createArticle(
    data: Prisma.HelpArticleUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.helpArticle.create({ data });
  },

  softDeleteArticle(id: string, client: Prisma.TransactionClient = prisma) {
    return client.helpArticle.update({ where: { id }, data: { deletedAt: new Date() } });
  },

  /** Into another category: only after the caller has share-locked it (`lockCategory`). */
  moveArticle(id: string, helpCategoryId: string, client: Prisma.TransactionClient) {
    return client.helpArticle.update({ where: { id }, data: { helpCategoryId } });
  },

  voteArticle(id: string, helpful: boolean) {
    return prisma.helpArticle.updateMany({
      where: { id, deletedAt: null },
      data: helpful ? { helpfulYes: { increment: 1 } } : { helpfulNo: { increment: 1 } },
    });
  },

  bumpArticleView(id: string) {
    return prisma.helpArticle.updateMany({
      where: { id, deletedAt: null },
      data: { viewCount: { increment: 1 } },
    });
  },

  slugExists(slug: string, exceptId: string | null) {
    return prisma.helpArticle.findFirst({
      where: { slug, deletedAt: null, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
      select: { id: true },
    });
  },

  /** Articles shoppers can open, for the sitemap, paginated. */
  listPublished(skip: number, take: number) {
    return prisma.helpArticle.findMany({
      where: shownArticle,
      select: { slug: true, updatedAt: true },
      orderBy: { slug: 'asc' },
      skip,
      take,
    });
  },

  countPublished(): Promise<number> {
    return prisma.helpArticle.count({ where: shownArticle });
  },

  /** A-128: where these articles stand now, read in the reorder's transaction. */
  articlePositionsOf(ids: string[], client: Prisma.TransactionClient) {
    return client.helpArticle.findMany({
      where: { id: { in: ids } },
      select: { id: true, title: true, position: true },
    });
  },

  /** In the caller's transaction (A-129: with what the write announces). */
  async reorderArticles(
    order: { id: string; position: number }[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    for (const entry of order) {
      await tx.helpArticle.updateMany({
        where: { id: entry.id },
        data: { position: entry.position },
      });
    }
  },
};
