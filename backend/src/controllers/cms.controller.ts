import type { Request, Response } from 'express';

import { blockRegistryManifest } from '@shared/cms/blockRegistry';
import type {
  AnnouncementCreateInput,
  AnnouncementUpdateInput,
  BannerCreateInput,
  BannerListQuery,
  BannerPublicQuery,
  BannerUpdateInput,
  BlockCreateInput,
  BlockReorderInput,
  BlockUpdateInput,
  CmsReorderInput,
  ContentAnnouncementQuery,
  ContentPageQuery,
  PageCreateInput,
  PageDuplicateInput,
  PageListQuery,
  PagePublishInput,
  PageScheduleInput,
  PageUpdateInput,
} from '@shared/schemas/cms';
import type { ListQuery } from '@shared/schemas/common';
import type {
  BlockType,
  ContentDevice,
  DeviceKind,
  DeviceVisibility,
  PageStatus,
  PageType,
} from '@shared/enums';
import type { AdminPageDto, PageRevisionDto } from '@shared/types/cms';

import { env } from '../config/env';
import { auditService } from '../modules/auth/audit.service';
import { announcementService, bannerService } from '../modules/cms/banner.service';
import { toAdminAnnouncementDto, toAdminBannerDto } from '../modules/cms/cmsDto';
import { pageRendererService } from '../modules/cms/pageRenderer.service';
import { pagePublicationService, type PageView } from '../modules/cms/pagePublication.service';
import { pageService, type Actor } from '../modules/cms/page.service';
import { logger } from '../config/logger';
import { AppError } from '../utils/AppError';
import { sendCacheHeaders } from '../utils/httpCache';
import { jsonColumn } from '../utils/jsonColumn';
import { created, noContent, ok, paginated } from '../utils/response';

/** R1 — thin: resolve the caller, call a service, answer through the one envelope. */

const blockConfig = jsonColumn<Record<string, unknown>>(undefined, 'PageBlock.configJson');

function actorOf(req: Request): Actor {
  return {
    actorId: req.auth?.principalId ?? null,
    actorName: req.auth?.displayName ?? null,
    // S1: a publication change commits with its audit row, built from this request.
    audit: (entry) => auditService.rowFromRequest(req, entry),
  };
}

/** Only a signed-in CUSTOMER changes prices; an admin previewing sees default-group pricing. */
function customerIdOf(req: Request): string | null {
  return req.auth?.realm === 'CUSTOMER' ? req.auth.principalId : null;
}

interface DeviceChoice<D extends ContentDevice = ContentDevice> {
  device: D | DeviceKind;
  /** Read from the User-Agent rather than asked for: the answer must say `Vary: User-Agent`. */
  inferred: boolean;
}

function deviceOf<D extends ContentDevice>(req: Request, explicit?: D): DeviceChoice<D> {
  if (explicit) return { device: explicit, inferred: false };

  const agent = String(req.headers['user-agent'] ?? '');
  return {
    device: /mobile|android|iphone|ipad/i.test(agent) ? 'MOBILE' : 'DESKTOP',
    inferred: true,
  };
}

/** The storefront helper's contract (BC-7): private once signed in, Vary when the device was guessed. */
function withETag(req: Request, res: Response, body: unknown, choice: DeviceChoice): boolean {
  return sendCacheHeaders(req, res, body, {
    maxAgeSeconds: env.CMS_CACHE_TTL_SECONDS,
    variesOnUserAgent: choice.inferred,
  });
}

/**
 * The admin page (`AdminPageDto`): its DRAFT fields and blocks, and how they stand against what
 * customers see (D3): `liveSlug` (the URL live now, null when nothing is), `hasUnpublishedChanges`
 * and the `allowedActions` the transition table gives (all additive).
 */
function pageDto(page: PageView): AdminPageDto {
  return {
    id: page.id,
    slug: page.slug,
    title: page.title,
    type: page.type as PageType,
    status: page.status as PageStatus,
    template: page.template,
    excerpt: page.excerpt,
    heroMediaId: page.heroMediaId,
    ogMediaId: page.ogMediaId,
    seoTitle: page.seoTitle,
    seoDescription: page.seoDescription,
    seoKeywords: page.seoKeywords,
    canonicalUrl: page.canonicalUrl,
    noIndex: page.noIndex,
    isSystem: page.isSystem,
    publishedAt: page.publishedAt?.toISOString() ?? null,
    scheduledAt: page.scheduledAt?.toISOString() ?? null,
    expiresAt: page.expiresAt?.toISOString() ?? null,
    viewCount: page.viewCount,
    version: page.version,
    updatedAt: page.updatedAt.toISOString(),
    liveSlug: page.liveSlug,
    // BC-53 (UX-34): what customers see now - LIVE, SCHEDULED, ENDED or NOT_LIVE - from, until.
    state: page.state,
    liveFrom: page.liveFrom?.toISOString() ?? null,
    liveUntil: page.liveUntil?.toISOString() ?? null,
    hasUnpublishedChanges: page.hasUnpublishedChanges,
    allowedActions: page.allowedActions,
    blocks: page.blocks.map((block) => ({
      id: block.id,
      type: block.type as BlockType,
      position: block.position,
      isActive: block.isActive,
      deviceVisibility: block.deviceVisibility as DeviceVisibility,
      config: blockConfig.parse(block.configJson, {}),
      rawConfig: blockConfig.parseOrNull(block.rawConfigJson),
      startsAt: block.startsAt?.toISOString() ?? null,
      endsAt: block.endsAt?.toISOString() ?? null,
      anchorId: block.anchorId,
      cssClass: block.cssClass,
      // A-074: sent back with an edit, it makes the edit a compare-and-set.
      version: block.version,
    })),
  };
}

/** BC-39: a revision as the history lists it, with whether it is live or waiting. */
function revisionDto(revision: {
  id: string;
  version: number;
  editedById: string | null;
  editedByName: string | null;
  note: string | null;
  createdAt: Date;
  isPublished: boolean;
  isScheduled: boolean;
}): PageRevisionDto {
  return {
    id: revision.id,
    version: revision.version,
    editedById: revision.editedById,
    editedByName: revision.editedByName,
    note: revision.note,
    createdAt: revision.createdAt.toISOString(),
    isPublished: revision.isPublished,
    isScheduled: revision.isScheduled,
  };
}

/** The DTO of one page, with its publication facts. */
async function adminPage(page: Awaited<ReturnType<typeof pageService.get>>) {
  return pageDto(await pagePublicationService.view(page));
}

/* ----------------------------------------------------------------- public */

export const contentController = {
  async home(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as ContentPageQuery;
    const choice = deviceOf(req, query.device);

    const page = await pageRendererService.renderHome({
      device: choice.device,
      customerId: customerIdOf(req),
      customerGroupId: null,
    });

    if (withETag(req, res, page, choice)) return;
    ok(res, page);
  },

  async page(req: Request, res: Response): Promise<void> {
    const { slug } = req.params as { slug: string };
    const query = req.query as unknown as ContentPageQuery;
    const choice = deviceOf(req, query.device);

    const page = await pageRendererService.renderBySlug(slug, {
      device: choice.device,
      customerId: customerIdOf(req),
      customerGroupId: null,
    });

    if (withETag(req, res, page, choice)) return;
    ok(res, page);
  },

  async banners(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as BannerPublicQuery;
    const choice = deviceOf(req, query.device);

    const banners = await bannerService.forPlacement(query.placement, choice.device, new Date(), {
      categoryId: query.categoryId,
      collectionId: query.collectionId,
    });

    if (withETag(req, res, banners, choice)) return;
    ok(res, banners);
  },

  /**
   * 202 and fire-and-forget. A counter must never make the page that reported it slower, and a
   * failed counter must never surface to a shopper.
   */
  async impression(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };

    void bannerService
      .recordImpression(id)
      .catch((error: unknown) => logger.debug({ err: error, id }, 'banner impression skipped'));

    res.status(202).json({ success: true, data: { accepted: true }, meta: null });
  },

  async click(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };

    void bannerService
      .recordClick(id)
      .catch((error: unknown) => logger.debug({ err: error, id }, 'banner click skipped'));

    res.status(202).json({ success: true, data: { accepted: true }, meta: null });
  },

  async announcement(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as ContentAnnouncementQuery;
    const choice = deviceOf(req, query.device);
    const announcement = await announcementService.current(choice.device);

    if (withETag(req, res, announcement, choice)) return;
    ok(res, announcement);
  },
};

/* ------------------------------------------------------------------ admin */

export const adminPageController = {
  async list(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as PageListQuery;
    const page = await pageService.list(query);

    paginated(res, (await pagePublicationService.views(page.items)).map(pageDto), page);
  },

  async get(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    ok(res, await adminPage(await pageService.get(id)));
  },

  /** S1: each page write commits with its audit row (the service writes it in the transaction). */
  async create(req: Request, res: Response): Promise<void> {
    const page = await pageService.create(req.body as PageCreateInput, actorOf(req));
    created(res, await adminPage(page));
  },

  async update(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const page = await pageService.update(id, req.body as PageUpdateInput, actorOf(req));
    ok(res, await adminPage(page));
  },

  async remove(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    await pageService.remove(id, actorOf(req));
    noContent(res);
  },

  async duplicate(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const copy = await pageService.duplicate(id, req.body as PageDuplicateInput, actorOf(req));
    created(res, await adminPage(copy));
  },

  /** D3: the draft is frozen and made live; its audit row is written in the same transaction. */
  async publish(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const input = req.body as PagePublishInput;
    ok(res, await adminPage(await pagePublicationService.publish(id, input, actorOf(req))));
  },

  async unpublish(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    ok(res, await adminPage(await pagePublicationService.unpublish(id, actorOf(req))));
  },

  async schedule(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const input = req.body as PageScheduleInput;
    ok(res, await adminPage(await pagePublicationService.schedule(id, input, actorOf(req))));
  },

  /** D3: the published (or scheduled) revision goes back into the draft. */
  async discard(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    ok(res, await adminPage(await pagePublicationService.discard(id, actorOf(req))));
  },

  async preview(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const page = await pageService.get(id);

    ok(
      res,
      await pageRendererService.hydrate(page, {
        preview: true,
        device: deviceOf(req).device,
        customerId: null,
      }),
    );
  },

  /* ------------------------------------------------------------ blocks */

  /**
   * BC-57, BC-60: each block write moves its page and writes its audit row (entity Page, naming
   * the block) in its own transaction.
   */
  async addBlock(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const input = req.body as BlockCreateInput;
    created(res, await adminPage(await pageService.addBlock(id, input, actorOf(req))));
  },

  async updateBlock(req: Request, res: Response): Promise<void> {
    const { id, blockId } = req.params as { id: string; blockId: string };
    const input = req.body as BlockUpdateInput;
    ok(res, await adminPage(await pageService.updateBlock(id, blockId, input, actorOf(req))));
  },

  async removeBlock(req: Request, res: Response): Promise<void> {
    const { id, blockId } = req.params as { id: string; blockId: string };
    ok(res, await adminPage(await pageService.removeBlock(id, blockId, actorOf(req))));
  },

  async reorderBlocks(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const input = req.body as BlockReorderInput;
    ok(res, await adminPage(await pageService.reorderBlocks(id, input, actorOf(req))));
  },

  /* --------------------------------------------------------- revisions */

  async listRevisions(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const page = await pageService.get(id);

    ok(res, (await pageService.listRevisions(page)).map(revisionDto));
  },

  async restoreRevision(req: Request, res: Response): Promise<void> {
    const { id, version } = req.params as { id: string; version: string };
    const parsed = Number(version);

    if (!Number.isInteger(parsed) || parsed < 1) {
      throw AppError.validation('Revision version must be a positive integer', { version });
    }

    // D3, A-074: into the draft only, through today's rules; its audit row in the same transaction.
    const page = await pagePublicationService.restore(id, parsed, actorOf(req));

    ok(res, await adminPage(page));
  },

  /** The registry as JSON, so Prompt 15's builder is generated rather than hardcoded. */
  blockTypes(_req: Request, res: Response): void {
    ok(res, blockRegistryManifest());
  },
};

export const adminBannerController = {
  async list(req: Request, res: Response): Promise<void> {
    const page = await bannerService.list(req.query as unknown as BannerListQuery);
    paginated(res, page.items.map(toAdminBannerDto), page);
  },

  async create(req: Request, res: Response): Promise<void> {
    const banner = await bannerService.create(req.body as BannerCreateInput);

    await auditService.recordFromRequest(req, {
      action: 'CREATE',
      entity: 'Banner',
      entityId: banner.id,
      severity: 'NOTICE',
      meta: { placement: banner.placement },
    });

    created(res, toAdminBannerDto(banner));
  },

  /** S1 (class 3): the edit commits with its audit row, written by the service. */
  async update(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const banner = await bannerService.update(id, req.body as BannerUpdateInput, actorOf(req));

    ok(res, toAdminBannerDto(banner));
  },

  async remove(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    await bannerService.remove(id);

    await auditService.recordFromRequest(req, {
      action: 'DELETE',
      entity: 'Banner',
      entityId: id,
      severity: 'WARNING',
    });

    noContent(res);
  },

  async reorder(req: Request, res: Response): Promise<void> {
    await bannerService.reorder(req.body as CmsReorderInput);

    await auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'Banner',
      entityId: 'reorder',
      severity: 'INFO',
    });

    noContent(res);
  },

  async stats(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    ok(res, await bannerService.stats(id));
  },
};

export const adminAnnouncementController = {
  async list(req: Request, res: Response): Promise<void> {
    const page = await announcementService.list(req.query as unknown as ListQuery);
    paginated(res, page.items.map(toAdminAnnouncementDto), page);
  },

  async create(req: Request, res: Response): Promise<void> {
    const row = await announcementService.create(req.body as AnnouncementCreateInput);

    await auditService.recordFromRequest(req, {
      action: 'CREATE',
      entity: 'AnnouncementBar',
      entityId: row.id,
      severity: 'NOTICE',
    });

    created(res, toAdminAnnouncementDto(row));
  },

  /** S1 (class 3): the edit commits with its audit row, written by the service. */
  async update(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const row = await announcementService.update(
      id,
      req.body as AnnouncementUpdateInput,
      actorOf(req),
    );

    ok(res, toAdminAnnouncementDto(row));
  },

  async remove(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    await announcementService.remove(id);

    await auditService.recordFromRequest(req, {
      action: 'DELETE',
      entity: 'AnnouncementBar',
      entityId: id,
      severity: 'WARNING',
    });

    noContent(res);
  },
};
