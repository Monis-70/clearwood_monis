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
import { logger } from '../../config/logger';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx } from '../../events/outbox';
import {
  pageBlockRepository,
  pageRepository,
  pageRevisionRepository,
  type PageWithBlocks,
} from '../../repositories/page.repository';
import { updateVersioned } from '../../repositories/versioned';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import { slugRedirectService } from '../catalog-admin/slugRedirect.service';
import { mediaUsageService } from '../media/media-usage.service';

import { blockValidator } from './blockValidator';
import { cmsCacheService } from './cmsCache.service';
import type { Actor } from './pageAudit';
import { contentHash, parseSnapshot, toSnapshot } from './pageSnapshot';

export type { Actor } from './pageAudit';

const blockConfig = jsonColumn<Record<string, unknown>>(undefined, 'PageBlock.configJson');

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
      await updateVersioned(tx.page, 'Page', id, version, {
        ...data,
        lastEditedById: actor.actorId,
      });
    });

    const page = await this.get(id);
    await this.syncPageMedia(page);
    await cmsCacheService.invalidatePages();

    return page;
  },

  async remove(id: string): Promise<void> {
    const page = await this.get(id);

    if (page.isSystem) {
      throw new AppError(
        409,
        'PAGE_IS_SYSTEM',
        'This page is part of the storefront\u2019s fixed routes and cannot be deleted. Unpublish it instead.',
        { slug: page.slug },
      );
    }

    await writePage(id, (tx) => pageRepository.softDelete(id, tx));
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

  async addBlock(pageId: string, input: BlockCreateInput): Promise<PageWithBlocks> {
    const page = await this.get(pageId);
    const count = await pageBlockRepository.countForPage(pageId);

    if (count >= env.CMS_MAX_BLOCKS_PER_PAGE) {
      throw AppError.validation(`A page may hold at most ${env.CMS_MAX_BLOCKS_PER_PAGE} blocks`, {
        max: env.CMS_MAX_BLOCKS_PER_PAGE,
      });
    }

    const existing = page.blocks.map((block) => ({ type: block.type as BlockType }));
    blockValidator.assertWithinPerTypeCaps([...existing, { type: input.type }]);

    const validated = blockValidator.validate(input.type, input.config, {
      iframeHosts: await cmsCacheService.iframeHosts(),
    });

    const position = input.position ?? (await pageBlockRepository.nextPosition(pageId));
    await writePage(pageId, (tx) =>
      pageBlockRepository.create(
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
      ),
    );

    return this.afterBlockChange(pageId);
  },

  async updateBlock(
    pageId: string,
    blockId: string,
    input: BlockUpdateInput,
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

    await writePage(pageId, (tx) => pageBlockRepository.update(blockId, data, tx));

    return this.afterBlockChange(pageId);
  },

  async removeBlock(pageId: string, blockId: string): Promise<PageWithBlocks> {
    const block = await pageBlockRepository.findById(blockId);
    if (!block || block.pageId !== pageId) throw AppError.notFound('Block not found', { blockId });

    await writePage(pageId, (tx) => pageBlockRepository.remove(blockId, tx));

    return this.afterBlockChange(pageId);
  },

  async reorderBlocks(pageId: string, input: BlockReorderInput): Promise<PageWithBlocks> {
    await this.get(pageId);
    await writePage(pageId, (tx) => pageBlockRepository.reorder(pageId, input.order, tx));

    return this.afterBlockChange(pageId);
  },

  async afterBlockChange(pageId: string): Promise<PageWithBlocks> {
    const page = await this.get(pageId);
    await this.syncPageMedia(page);
    await cmsCacheService.invalidatePages();
    return page;
  },

  /** One MediaUsage sync per page, covering the page's own media and every block's. */
  async syncPageMedia(page: PageWithBlocks): Promise<void> {
    const fromBlocks = page.blocks.flatMap((block) => {
      const config = blockConfig.parse(block.configJson, {});
      try {
        return blockValidator.validate(block.type, config).mediaIds;
      } catch {
        // An unknown or invalid stored block must not stop the rest of the page syncing.
        return [];
      }
    });

    const ids = [
      ...new Set(
        [page.heroMediaId, page.ogMediaId, ...fromBlocks].filter((id): id is string => Boolean(id)),
      ),
    ];

    await mediaUsageService.sync('CMS_PAGE', page.id, ids);
  },

  /* --------------------------------------------------------- revisions */

  listRevisions(pageId: string) {
    return pageRevisionRepository.listForPage(pageId);
  },

  async writeRevision(page: PageWithBlocks, actor: Actor, note: string): Promise<number> {
    const version = await pageRevisionRepository.nextVersion(page.id);
    const frozen = toSnapshot(page);

    await pageRevisionRepository.create({
      pageId: page.id,
      version,
      snapshotJson: JSON.stringify(frozen),
      contentHash: contentHash(frozen),
      editedById: actor.actorId,
      editedByName: actor.actorName,
      note,
    });

    const pruned = await pageRevisionRepository.prune(page.id, env.CMS_MAX_REVISIONS);
    if (pruned > 0) logger.debug({ pageId: page.id, pruned }, 'cms: pruned old page revisions');

    return version;
  },

  /**
   * Restoring writes a NEW revision rather than rewinding to an old one, so the history stays
   * append-only and "who changed it back, and when" remains answerable.
   */
  async restoreRevision(pageId: string, version: number, actor: Actor): Promise<PageWithBlocks> {
    const current = await this.get(pageId);
    const revision = await pageRevisionRepository.find(pageId, version);

    if (!revision) throw AppError.notFound('Revision not found', { pageId, version });

    const restored = parseSnapshot(revision.snapshotJson);
    if (!restored) throw AppError.validation('That revision is unreadable', { pageId, version });

    // Snapshot what is there NOW before overwriting it, or the restore is unreversible.
    await this.writeRevision(current, actor, `before restoring v${version}`);

    if (restored.slug !== current.slug) await this.assertSlugFree(restored.slug, pageId);

    // The page, its blocks, the slug's redirect and the announcement commit together.
    await writePage(pageId, async (tx) => {
      if (restored.slug !== current.slug) {
        await slugRedirectService.recordSlugChange('PAGE', pageId, current.slug, restored.slug, tx);
      }

      await pageRepository.update(
        pageId,
        {
          slug: restored.slug,
          title: restored.title,
          type: restored.type,
          template: restored.template,
          excerpt: restored.excerpt,
          heroMediaId: restored.heroMediaId,
          ogMediaId: restored.ogMediaId,
          seoTitle: restored.seoTitle,
          seoDescription: restored.seoDescription,
          seoKeywords: restored.seoKeywords,
          canonicalUrl: restored.canonicalUrl,
          noIndex: restored.noIndex,
          lastEditedById: actor.actorId,
        },
        tx,
      );

      await pageBlockRepository.replaceAll(
        pageId,
        restored.blocks.map((block) => ({
          pageId,
          type: block.type,
          position: block.position,
          isActive: block.isActive,
          deviceVisibility: block.deviceVisibility,
          configJson: block.configJson,
          rawConfigJson: block.rawConfigJson,
          startsAt: block.startsAt ? new Date(block.startsAt) : null,
          endsAt: block.endsAt ? new Date(block.endsAt) : null,
          anchorId: block.anchorId,
          cssClass: block.cssClass,
        })),
        tx,
      );
    });

    await this.writeRevision(await this.get(pageId), actor, `restored v${version}`);

    return this.afterBlockChange(pageId);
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
      await announcePage(tx, created.id);
      return created;
    });

    return this.afterBlockChange(copy.id);
  },
};
