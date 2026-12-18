import type {
  BlockCreateInput,
  BlockReorderInput,
  BlockUpdateInput,
  PageCreateInput,
  PageDuplicateInput,
  PageListQuery,
  PageUpdateInput,
} from '@shared/schemas/cms';
import type { BlockType } from '@shared/enums';

import { env } from '../../config/env';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx } from '../../events/outbox';
import { auditLogRepository } from '../../repositories/auditLog.repository';
import {
  pageBlockRepository,
  pageRepository,
  pageRevisionRepository,
  type PageWithBlocks,
} from '../../repositories/page.repository';
import { updateVersioned } from '../../repositories/versioned';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import type { AuditChanges, AuditEntry } from '../auth/audit.service';
import { slugRedirectService } from '../catalog-admin/slugRedirect.service';
import { mediaUsageService } from '../media/media-usage.service';

import { blockValidator } from './blockValidator';
import { cmsCacheService } from './cmsCache.service';
import { auditRowFor, editChanges, SYSTEM_ACTOR, type Actor } from './pageAudit';
import { parseSnapshot } from './pageSnapshot';

export type { Actor } from './pageAudit';

const blockConfig = jsonColumn<Record<string, unknown>>(undefined, 'PageBlock.configJson');

/**
 * A-128: a page's columns its edit's row leaves out: its blocks (a block write has rows of its
 * own), the views shoppers move, and who edited it last (the row's actor says so).
 */
export const PAGE_LEFT_OUT = ['blocks', 'viewCount', 'lastEditedById'] as const;

/** The media ids a list of blocks shows (draft rows or a frozen revision's blocks). */
function mediaIdsOfBlocks(blocks: { type: string; configJson: string }[]): string[] {
  return blocks.flatMap((block) => {
    const config = blockConfig.parse(block.configJson, {});
    try {
      return blockValidator.validate(block.type, config).mediaIds;
    } catch {
      // An unknown or invalid stored block must not stop the rest of the page syncing.
      return [];
    }
  });
}

/**
 * A-129 - a page write announces itself in its own transaction, so the content search documents
 * follow it however the delivery fares; the caches drop after the commit (`afterBlockChange`).
 */
function announcePage(tx: OutboxTx, pageId: string): Promise<void> {
  return catalogOutbox.content(tx, { type: 'Page', id: pageId }, 'page-write');
}

/** A write to one page and its announcement, in one transaction. */
function writePage<T>(pageId: string, write: (tx: OutboxTx) => Promise<T>): Promise<T> {
  return runInTransaction(async (tx) => {
    const result = await write(tx);
    await announcePage(tx, pageId);
    return result;
  });
}

/** S1: a page write's audit row, in the write's own transaction - no row, no write. */
async function auditPage(tx: OutboxTx, actor: Actor, entry: AuditEntry): Promise<void> {
  await auditLogRepository.create(auditRowFor(actor, entry), tx);
}

/**
 * D3 - a draft write first settles a page the previous release left out of step with its revision
 * (`pagePublicationService.settleForWrite`, which takes the page's lock): the rows customers are
 * shown become its revision, so the edit waits for a publish like any other. Imported when
 * called, because the publication service imports this one.
 */
async function settleForWrite(pageId: string, tx: OutboxTx): Promise<void> {
  const { pagePublicationService } = await import('./pagePublication.service');
  await pagePublicationService.settleForWrite(pageId, tx);
}

/**
 * Pages and blocks: the DRAFT (D3). What customers see is the page's live revision, which only
 * `pagePublicationService` (publish, schedule, unpublish) moves.
 */
export const pageService = {
  list(query: PageListQuery) {
    return pageRepository.list(query);
  },

  async get(id: string): Promise<PageWithBlocks> {
    const page = await pageRepository.findById(id);
    if (!page) throw AppError.notFound('Page not found', { id });
    return page;
  },

  async create(input: PageCreateInput, actor: Actor): Promise<PageWithBlocks> {
    await this.assertSlugFree(input.slug, null);

    const page = await runInTransaction(async (tx) => {
      const created = await pageRepository.create(
        {
          ...input,
          template: input.template ?? null,
          excerpt: input.excerpt ?? null,
          heroMediaId: input.heroMediaId ?? null,
          ogMediaId: input.ogMediaId ?? null,
          seoTitle: input.seoTitle ?? null,
          seoDescription: input.seoDescription ?? null,
          seoKeywords: input.seoKeywords ?? null,
          canonicalUrl: input.canonicalUrl ?? null,
          status: 'DRAFT',
          authorId: actor.actorId,
          lastEditedById: actor.actorId,
        },
        tx,
      );
      await auditPage(tx, actor, {
        action: 'CREATE',
        entity: 'Page',
        entityId: created.id,
        entityLabel: created.title,
        severity: 'NOTICE',
        meta: { slug: created.slug },
      });
      await announcePage(tx, created.id);
      return created;
    });

    await this.syncPageMedia(page);
    await cmsCacheService.invalidatePages();

    return page;
  },

  async update(id: string, input: PageUpdateInput, actor: Actor): Promise<PageWithBlocks> {
    const existing = await this.get(id);
    const { version, ...data } = input;

    if (data.slug && data.slug !== existing.slug) {
      await this.assertSlugFree(data.slug, id);
    }

    // D3: a rename is in the draft; its redirect is written when the new slug goes live.
    await writePage(id, async (tx) => {
      await settleForWrite(id, tx);
      // A-128: the page as this transaction found it (its version makes it the state replaced).
      const before = (await pageRepository.findById(id, tx)) ?? existing;
      await updateVersioned(tx.page, 'Page', id, version, {
        ...data,
        lastEditedById: actor.actorId,
      });
      const after = (await pageRepository.findById(id, tx)) ?? before;
      await auditPage(tx, actor, {
        action: 'UPDATE',
        entity: 'Page',
        entityId: id,
        entityLabel: after.title,
        severity: 'NOTICE',
        meta: {
          slug: data.slug ?? existing.slug,
          title: data.title ?? existing.title,
          fields: Object.keys(data),
        },
        changes: editChanges(before, after, PAGE_LEFT_OUT),
      });
    });

    const page = await this.get(id);
    await this.syncPageMedia(page);
    await cmsCacheService.invalidatePages();

    return page;
  },

  async remove(id: string, actor: Actor): Promise<void> {
    const page = await this.get(id);

    if (page.isSystem) {
      throw new AppError(
        409,
        'PAGE_IS_SYSTEM',
        'This page is part of the storefront\u2019s fixed routes and cannot be deleted. Unpublish it instead.',
        { slug: page.slug },
      );
    }

    await writePage(id, async (tx) => {
      await pageRepository.softDelete(id, tx);
      await auditPage(tx, actor, {
        action: 'DELETE',
        entity: 'Page',
        entityId: id,
        entityLabel: page.title,
        severity: 'WARNING',
        meta: { slug: page.slug, title: page.title },
      });
    });
    await mediaUsageService.detachEntity('CMS_PAGE', id);
    await cmsCacheService.invalidatePages();
  },

  /**
   * A slug is held by a page while it is that page's draft slug, its live URL or the slug its
   * scheduled revision goes live with (D3): a draft rename never frees the URL customers use.
   * The refusal names the page in the way and how it holds the slug.
   */
  async assertSlugFree(slug: string, exceptId: string | null): Promise<void> {
    const holder = await pageRepository.slugHolder(slug, exceptId);
    if (holder) {
      const heldAs =
        holder.slug === slug ? 'DRAFT' : holder.liveSlug === slug ? 'LIVE' : 'SCHEDULED';
      throw new AppError(409, 'SLUG_TAKEN', `Another page already uses "${slug}"`, {
        slug,
        field: 'slug',
        pageId: holder.id,
        pageTitle: holder.title,
        heldAs,
      });
    }

    // Pages share the storefront's root namespace with products, categories and collections.
    await slugRedirectService.assertSlugFree('PAGE', slug, exceptId);
  },

  /* ------------------------------------------------------------- blocks */

  /**
   * BC-60, BC-57 (UX-63, UX-56): a block write is a write to its page. It takes the page row
   * first (the lock every page writer takes, so a publish never freezes half of it; D3: settling a
   * page the previous release left without its revision first), moves the page's `updatedAt`, and
   * writes its audit row - naming the page and the block - in the same transaction. On a live page
   * the draft then differs from it: `hasUnpublishedChanges`.
   */
  async writeBlocks<T>(
    pageId: string,
    actor: Actor,
    write: (tx: OutboxTx, page: { slug: string; title: string }) => Promise<T>,
  ): Promise<T> {
    return writePage(pageId, async (tx) => {
      await settleForWrite(pageId, tx);
      const page = await pageRepository.touch(pageId, actor.actorId, tx);
      if (!page) throw AppError.notFound('Page not found', { id: pageId });
      return write(tx, page);
    });
  },

  /**
   * A block write's audit row (entity Page, named by the page's title, UX-76), naming the block;
   * `changes`: what an edit or a move changed of the block (A-128).
   */
  async blockAudit(
    tx: OutboxTx,
    actor: Actor,
    page: { slug: string; title: string },
    pageId: string,
    change: 'BLOCK_ADDED' | 'BLOCK_EDITED' | 'BLOCK_MOVED' | 'BLOCK_REMOVED',
    block: { id: string; type: string },
    detail: Record<string, unknown> = {},
    changes: AuditChanges | null = null,
  ): Promise<void> {
    await auditLogRepository.create(
      auditRowFor(actor, {
        action: 'UPDATE',
        entity: 'Page',
        entityId: pageId,
        entityLabel: page.title,
        severity: 'NOTICE',
        meta: {
          change,
          blockId: block.id,
          blockType: block.type,
          slug: page.slug,
          title: page.title,
          ...detail,
        },
        changes,
      }),
      tx,
    );
  },

  async addBlock(
    pageId: string,
    input: BlockCreateInput,
    actor: Actor = SYSTEM_ACTOR,
  ): Promise<PageWithBlocks> {
    const validated = blockValidator.validate(input.type, input.config, {
      iframeHosts: await cmsCacheService.iframeHosts(),
    });

    await this.writeBlocks(pageId, actor, async (tx, page) => {
      // Counted behind the page's lock: two adds cannot both take the last place.
      const existing = await pageBlockRepository.typesOf(pageId, tx);
      if (existing.length >= env.CMS_MAX_BLOCKS_PER_PAGE) {
        throw AppError.validation(`A page may hold at most ${env.CMS_MAX_BLOCKS_PER_PAGE} blocks`, {
          max: env.CMS_MAX_BLOCKS_PER_PAGE,
        });
      }
      blockValidator.assertWithinPerTypeCaps([
        ...existing.map((type) => ({ type: type as BlockType })),
        { type: input.type },
      ]);

      const position = input.position ?? (await pageBlockRepository.nextPosition(pageId, tx));
      const block = await pageBlockRepository.create(
        {
          pageId,
          type: validated.type,
          position,
          isActive: input.isActive,
          deviceVisibility: input.deviceVisibility,
          configJson: JSON.stringify(validated.config),
          rawConfigJson: validated.rawConfig ? JSON.stringify(validated.rawConfig) : null,
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
          anchorId: input.anchorId ?? null,
          cssClass: input.cssClass ?? null,
        },
        tx,
      );
      await this.blockAudit(tx, actor, page, pageId, 'BLOCK_ADDED', block, { position });
    });

    return this.afterBlockChange(pageId);
  },

  async updateBlock(
    pageId: string,
    blockId: string,
    input: BlockUpdateInput,
    actor: Actor = SYSTEM_ACTOR,
  ): Promise<PageWithBlocks> {
    const block = await pageBlockRepository.findById(blockId);
    if (!block || block.pageId !== pageId) throw AppError.notFound('Block not found', { blockId });

    const type = (input.type ?? block.type) as BlockType;
    const data: Record<string, unknown> = {
      ...(input.position !== undefined ? { position: input.position } : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      ...(input.deviceVisibility ? { deviceVisibility: input.deviceVisibility } : {}),
      ...(input.startsAt !== undefined ? { startsAt: input.startsAt ?? null } : {}),
      ...(input.endsAt !== undefined ? { endsAt: input.endsAt ?? null } : {}),
      ...(input.anchorId !== undefined ? { anchorId: input.anchorId ?? null } : {}),
      ...(input.cssClass !== undefined ? { cssClass: input.cssClass ?? null } : {}),
      ...(input.type ? { type } : {}),
    };

    if (input.config !== undefined || input.type) {
      const source = input.config ?? blockConfig.parse(block.configJson, {});
      const validated = blockValidator.validate(type, source, {
        iframeHosts: await cmsCacheService.iframeHosts(),
      });

      data.configJson = JSON.stringify(validated.config);
      data.rawConfigJson = validated.rawConfig ? JSON.stringify(validated.rawConfig) : null;
    }

    const fields = Object.keys(data);
    const change = fields.length === 1 && fields[0] === 'position' ? 'BLOCK_MOVED' : 'BLOCK_EDITED';

    await this.writeBlocks(pageId, actor, async (tx, page) => {
      if (input.type && input.type !== block.type) {
        // A-241's class: a block turned into another type takes a place of that type, counted
        // behind the page's lock as an add counts it.
        blockValidator.assertWithinPerTypeCaps([
          ...(await pageBlockRepository.typesOf(pageId, tx, blockId)).map((other) => ({
            type: other as BlockType,
          })),
          { type },
        ]);
      }
      // A-074: with the version it was read at, an edit is a compare-and-set on that version.
      // A-128: the block as this transaction found it, behind the page's lock, for what changed.
      const before = await pageBlockRepository.findById(blockId, tx);
      if (input.version === undefined) {
        await pageBlockRepository.update(blockId, { ...data, version: { increment: 1 } }, tx);
      } else {
        await updateVersioned(tx.pageBlock, 'PageBlock', blockId, input.version, data);
      }
      const after = await pageBlockRepository.findById(blockId, tx);
      await this.blockAudit(
        tx,
        actor,
        page,
        pageId,
        change,
        { id: blockId, type },
        { fields },
        before && after ? editChanges(before, after) : null,
      );
    });

    return this.afterBlockChange(pageId);
  },

  async removeBlock(
    pageId: string,
    blockId: string,
    actor: Actor = SYSTEM_ACTOR,
  ): Promise<PageWithBlocks> {
    const block = await pageBlockRepository.findById(blockId);
    if (!block || block.pageId !== pageId) throw AppError.notFound('Block not found', { blockId });

    await this.writeBlocks(pageId, actor, async (tx, page) => {
      await pageBlockRepository.remove(blockId, tx);
      await this.blockAudit(tx, actor, page, pageId, 'BLOCK_REMOVED', block);
    });

    return this.afterBlockChange(pageId);
  },

  /** One audit row per block whose position the reorder changed. */
  async reorderBlocks(
    pageId: string,
    input: BlockReorderInput,
    actor: Actor = SYSTEM_ACTOR,
  ): Promise<PageWithBlocks> {
    await this.writeBlocks(pageId, actor, async (tx, page) => {
      const before = new Map(
        (await pageBlockRepository.listForPage(pageId, tx)).map((block) => [block.id, block]),
      );
      await pageBlockRepository.reorder(pageId, input.order, tx);
      for (const entry of input.order) {
        const block = before.get(entry.id);
        if (!block || block.position === entry.position) continue;
        await this.blockAudit(
          tx,
          actor,
          page,
          pageId,
          'BLOCK_MOVED',
          block,
          { from: block.position, to: entry.position },
          { before: { position: block.position }, after: { position: entry.position } },
        );
      }
    });

    return this.afterBlockChange(pageId);
  },

  async afterBlockChange(pageId: string): Promise<PageWithBlocks> {
    const page = await this.get(pageId);
    await this.syncPageMedia(page);
    await cmsCacheService.invalidatePages();
    return page;
  },

  /**
   * One MediaUsage sync per page, covering the page's own media and every block's - in the draft
   * AND in the live and the scheduled revision (D3): an image an editor removed from the draft
   * only is still shown to customers, or is about to be, and must never look unused.
   */
  async syncPageMedia(page: PageWithBlocks): Promise<void> {
    const frozen = await pageRevisionRepository.findByIds(
      [page.publishedRevisionId, page.scheduledRevisionId].filter(
        (id): id is string => id !== null,
      ),
    );
    const sources = [
      page,
      ...frozen.flatMap((revision) => parseSnapshot(revision.snapshotJson) ?? []),
    ];

    const ids = [
      ...new Set(
        sources.flatMap((source) =>
          [source.heroMediaId, source.ogMediaId, ...mediaIdsOfBlocks(source.blocks)].filter(
            (id): id is string => Boolean(id),
          ),
        ),
      ),
    ];

    await mediaUsageService.sync('CMS_PAGE', page.id, ids);
  },

  /* --------------------------------------------------------- revisions */

  /** The page's history, newest first; the published and the scheduled revision are marked (D3). */
  async listRevisions(page: PageWithBlocks) {
    const revisions = await pageRevisionRepository.listForPage(page.id);
    return revisions.map((revision) => ({
      ...revision,
      isPublished: revision.id === page.publishedRevisionId,
      isScheduled: revision.id === page.scheduledRevisionId,
    }));
  },

  /* --------------------------------------------------------- duplicate */

  async duplicate(id: string, input: PageDuplicateInput, actor: Actor): Promise<PageWithBlocks> {
    const source = await this.get(id);
    await this.assertSlugFree(input.slug, null);

    // A copy starts unpublished and with no history of its own: it has not been anywhere yet.
    const copy = await runInTransaction(async (tx) => {
      const created = await pageRepository.create(
        {
          slug: input.slug,
          title: input.title,
          type: source.type,
          status: 'DRAFT',
          template: source.template,
          excerpt: source.excerpt,
          heroMediaId: source.heroMediaId,
          ogMediaId: source.ogMediaId,
          seoTitle: source.seoTitle,
          seoDescription: source.seoDescription,
          seoKeywords: source.seoKeywords,
          canonicalUrl: null,
          noIndex: source.noIndex,
          isSystem: false,
          authorId: actor.actorId,
          lastEditedById: actor.actorId,
        },
        tx,
      );

      if (source.blocks.length > 0) {
        await pageBlockRepository.replaceAll(
          created.id,
          source.blocks.map((block) => ({
            pageId: created.id,
            type: block.type,
            position: block.position,
            isActive: block.isActive,
            deviceVisibility: block.deviceVisibility,
            configJson: block.configJson,
            rawConfigJson: block.rawConfigJson,
            startsAt: block.startsAt,
            endsAt: block.endsAt,
            anchorId: block.anchorId,
            cssClass: block.cssClass,
          })),
          tx,
        );
      }
      await auditPage(tx, actor, {
        action: 'CREATE',
        entity: 'Page',
        entityId: created.id,
        entityLabel: created.title,
        severity: 'NOTICE',
        meta: { slug: created.slug, duplicatedFrom: id },
      });
      await announcePage(tx, created.id);
      return created;
    });

    return this.afterBlockChange(copy.id);
  },
};
