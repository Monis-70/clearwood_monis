import type { Banner } from '@prisma/client';

import { PUBLIC_IMAGE_RENDITIONS } from '@shared/constants';
import type {
  AnnouncementCreateInput,
  AnnouncementUpdateInput,
  BannerCreateInput,
  BannerListQuery,
  BannerUpdateInput,
  CmsReorderInput,
} from '@shared/schemas/cms';
import type { ListQuery } from '@shared/schemas/common';
import type { BannerPlacement, ContentDevice, DeviceKind, DeviceVisibility } from '@shared/enums';
import { formatIstDate, istParts } from '@shared/time';
import type { AnnouncementDto, BannerDto, BannerStatsDto } from '@shared/types/cms';

import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction } from '../../events/outbox';
import {
  announcementRepository,
  bannerRepository,
  contentViewRepository,
} from '../../repositories/banner.repository';
import { updateVersioned } from '../../repositories/versioned';
import { settingService } from '../../services/setting.service';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { jsonColumn } from '../../utils/jsonColumn';
import { assertWindow } from '../../utils/ranges';
import { mediaUsageService } from '../media/media-usage.service';
import { publicImageService, type PublicImages } from '../media/publicImage.service';

import { cmsCacheService } from './cmsCache.service';
import { toBannerStatsDto } from './cmsDto';
import { auditEdit, auditIn, auditReorder, SYSTEM_ACTOR, type Actor } from './pageAudit';

const idList = jsonColumn<string[]>(undefined, 'Banner targets');

/** A-128: what shoppers move on a banner (its counters), never put on the editor's audit row. */
const BANNER_COUNTERS = ['impressionCount', 'clickCount'] as const;

/** The content screen's switch for the announcement bar (a public setting, seeded on). */
const ANNOUNCEMENTS_SWITCH = 'site.announcement_enabled';

/** An instant as a person in India reads it, `08/12/2026 18:30 IST` (S4: shared/src/time.ts). */
function istDateTime(instant: Date): string {
  const { hour, minute } = istParts(instant);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${formatIstDate(instant)} ${pad(hour)}:${pad(minute)} IST`;
}

/**
 * Class 2 (A-101's class): a banner or bar switched on with an end that has already passed shows
 * nothing, so a write that switches one on, or sets such an end, is refused as a page's publish
 * is (422 PUBLISH_WINDOW_ENDED on endsAt). One whose window ended by itself still saves an edit
 * that leaves its switch and its end as they are.
 */
function assertStillShowing(
  word: 'banner' | 'announcement',
  next: { isActive: boolean; endsAt: Date | null },
  stored: { isActive: boolean; endsAt: Date | null } | null,
): void {
  const { endsAt } = next;
  if (!next.isActive || !endsAt || endsAt > clock.now()) return;
  const switchedOn = !stored?.isActive;
  const endMoved = stored?.endsAt?.getTime() !== endsAt.getTime();
  if (!switchedOn && !endMoved) return;

  throw new AppError(
    422,
    'PUBLISH_WINDOW_ENDED',
    `This ${word}'s end, ${istDateTime(endsAt)}, has passed: clear the end or choose a later one`,
    { field: 'endsAt', endedAt: endsAt.toISOString() },
  );
}

function matchesDevice(visibility: string, device: ContentDevice): boolean {
  if (visibility === 'ALL' || device === 'ALL') return true;
  return visibility === (device === 'MOBILE' ? 'MOBILE_ONLY' : 'DESKTOP_ONLY');
}

/** Where a banner is shown in its placement: on its targets only, or everywhere without any. */
interface BannerTarget {
  categoryId?: string;
  collectionId?: string;
}

function matchesTarget(
  banner: { targetCategoryIdsJson: string | null; targetCollectionIdsJson: string | null },
  target: BannerTarget,
): boolean {
  const categories = idList.parseOrNull(banner.targetCategoryIdsJson);
  const collections = idList.parseOrNull(banner.targetCollectionIdsJson);

  // An empty target list means "everywhere in this placement", not "nowhere".
  if (categories?.length && (!target.categoryId || !categories.includes(target.categoryId))) {
    return false;
  }
  if (collections?.length && (!target.collectionId || !collections.includes(target.collectionId))) {
    return false;
  }

  return true;
}

/**
 * Banners, their placements and the counters behind them.
 *
 * Impressions and clicks are counted into a daily ContentView rollup rather than a row per event:
 * the hero banner on the homepage would otherwise be the fastest-growing table in the database,
 * for a number nobody reads per-second.
 */
export const bannerService = {
  list(query: BannerListQuery) {
    return bannerRepository.list(query);
  },

  async get(id: string) {
    const banner = await bannerRepository.findById(id);
    if (!banner) throw AppError.notFound('Banner not found', { id });
    return banner;
  },

  /**
   * A-128 (S1): the banner and its audit row (CREATE, named) commit together, or neither does.
   * A-355 (S2): and, as every banner and bar write, the announcement that drops the page caches.
   */
  async create(input: BannerCreateInput, actor: Actor = SYSTEM_ACTOR) {
    const { targetCategoryIds, targetCollectionIds, ...rest } = input;
    assertWindow(rest);
    assertStillShowing('banner', { isActive: rest.isActive, endsAt: rest.endsAt ?? null }, null);

    const banner = await runInTransaction(async (tx) => {
      const created = await bannerRepository.create(
        {
          ...rest,
          mediaId: rest.mediaId ?? null,
          mobileMediaId: rest.mobileMediaId ?? null,
          altText: rest.altText ?? null,
          headline: rest.headline ?? null,
          subheadline: rest.subheadline ?? null,
          ctaLabel: rest.ctaLabel ?? null,
          ctaUrl: rest.ctaUrl ?? null,
          ctaStyle: rest.ctaStyle ?? null,
          backgroundHex: rest.backgroundHex ?? null,
          textHex: rest.textHex ?? null,
          startsAt: rest.startsAt ?? null,
          endsAt: rest.endsAt ?? null,
          targetCategoryIdsJson: idList.serialize(targetCategoryIds ?? null),
          targetCollectionIdsJson: idList.serialize(targetCollectionIds ?? null),
        },
        tx,
      );
      await auditIn(tx, actor, {
        action: 'CREATE',
        entity: 'Banner',
        entityId: created.id,
        entityLabel: created.name,
        severity: 'NOTICE',
        meta: { placement: created.placement },
      });
      await catalogOutbox.content(tx, { type: 'Banner', id: created.id }, 'page-write');
      return created;
    });

    await this.syncMedia(banner.id, [banner.mediaId, banner.mobileMediaId]);
    await cmsCacheService.invalidateBanners();

    return banner;
  },

  /**
   * S1 (class 3): the version's compare-and-set, the audit row (the activation's move in it) and
   * the announcement that drops the page caches and tells the storefront, in one transaction.
   * A-128: the row names the banner and what the edit changed, read in the transaction.
   */
  async update(id: string, input: BannerUpdateInput, actor: Actor = SYSTEM_ACTOR) {
    const existing = await this.get(id);
    const { version, targetCategoryIds, targetCollectionIds, ...rest } = input;
    // Judged on the row as the write leaves it: a field left out keeps its stored value.
    assertWindow(rest, existing);
    assertStillShowing(
      'banner',
      {
        isActive: rest.isActive ?? existing.isActive,
        endsAt: rest.endsAt === undefined ? existing.endsAt : rest.endsAt,
      },
      existing,
    );

    await runInTransaction(async (tx) => {
      // The banner as this transaction found it: its version makes it the state the edit replaces.
      const before = (await bannerRepository.findById(id, tx)) ?? existing;
      await updateVersioned(tx.banner, 'Banner', id, version, {
        ...rest,
        ...(targetCategoryIds !== undefined
          ? { targetCategoryIdsJson: idList.serialize(targetCategoryIds ?? null) }
          : {}),
        ...(targetCollectionIds !== undefined
          ? { targetCollectionIdsJson: idList.serialize(targetCollectionIds ?? null) }
          : {}),
      });
      const after = (await bannerRepository.findById(id, tx)) ?? before;
      await auditEdit(tx, actor, {
        entity: 'Banner',
        entityId: id,
        label: after.name,
        fields: Object.keys(input).filter((key) => key !== 'version'),
        before,
        after,
        leaveOut: BANNER_COUNTERS,
      });
      await catalogOutbox.content(tx, { type: 'Banner', id }, 'page-write');
    });

    const banner = await this.get(id);
    await this.syncMedia(id, [banner.mediaId, banner.mobileMediaId]);
    await cmsCacheService.invalidateBanners();

    return banner;
  },

  /** A-128 (S1): the delete and its audit row (DELETE, named) commit together. */
  async remove(id: string, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    const banner = await this.get(id);
    await runInTransaction(async (tx) => {
      await bannerRepository.softDelete(id, tx);
      await auditIn(tx, actor, {
        action: 'DELETE',
        entity: 'Banner',
        entityId: id,
        entityLabel: banner.name,
        severity: 'WARNING',
        meta: { placement: banner.placement },
      });
      await catalogOutbox.content(tx, { type: 'Banner', id }, 'page-write');
    });
    await mediaUsageService.detachEntity('CMS_BANNER', id);
    await cmsCacheService.invalidateBanners();
  },

  /** A-128 (S1): the new order and one audit row per banner it moved commit together. */
  async reorder(input: CmsReorderInput, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    await runInTransaction(async (tx) => {
      const before = await bannerRepository.positionsOf(
        input.order.map((entry) => entry.id),
        tx,
      );
      await bannerRepository.reorder(input.order, tx);
      await auditReorder(
        tx,
        actor,
        'Banner',
        before.map((row) => ({ id: row.id, position: row.position, label: row.name })),
        input.order,
      );
      await catalogOutbox.content(tx, { type: 'Banner', id: 'reorder' }, 'page-write');
    });
    await cmsCacheService.invalidateBanners();
  },

  async syncMedia(bannerId: string, ids: (string | null)[]): Promise<void> {
    await mediaUsageService.sync('CMS_BANNER', bannerId, [
      ...new Set(ids.filter((id): id is string => Boolean(id))),
    ]);
  },

  /* ------------------------------------------------------------- public */

  /** Live banners for one placement, filtered by schedule, device and targeting. */
  async forPlacement(
    placement: string,
    device: DeviceKind = 'DESKTOP',
    now = new Date(),
    target: BannerTarget = {},
  ) {
    const rows = await bannerRepository.liveForPlacements([placement], now);

    const live = rows
      .filter((banner) => matchesDevice(banner.deviceVisibility, device))
      .filter((banner) => matchesTarget(banner, target));

    const images = await publicImageService.load([
      { ids: this.mediaIdsOf(live), labels: PUBLIC_IMAGE_RENDITIONS.banner },
    ]);
    return live.map((banner) => this.toDto(banner, images));
  },

  /**
   * Several placements in one query, for the page renderer's fixed query budget. Rows, not DTOs:
   * the renderer resolves their media inside the page's one media query. `ALL` (BC-8): every
   * device's banners; each DTO says its `deviceVisibility`. A CMS page is no category's or
   * collection's, so a banner targeted at one is left out, as the placement's own list leaves it
   * out without a target (A-315 class).
   */
  async forPlacements(placements: string[], device: ContentDevice, now = new Date()) {
    const rows = await bannerRepository.liveForPlacements(placements, now);
    return rows.filter(
      (banner) => matchesDevice(banner.deviceVisibility, device) && matchesTarget(banner, {}),
    );
  },

  mediaIdsOf(banners: { mediaId: string | null; mobileMediaId: string | null }[]): string[] {
    return banners.flatMap((banner) =>
      [banner.mediaId, banner.mobileMediaId].filter((id): id is string => id !== null),
    );
  },

  toDto(banner: Banner, images: PublicImages): BannerDto {
    return {
      id: banner.id,
      name: banner.name,
      placement: banner.placement as BannerPlacement,
      mediaId: banner.mediaId,
      mobileMediaId: banner.mobileMediaId,
      media: images.get(banner.mediaId, PUBLIC_IMAGE_RENDITIONS.banner),
      mobileMedia: images.get(banner.mobileMediaId, PUBLIC_IMAGE_RENDITIONS.banner),
      altText: banner.altText,
      headline: banner.headline,
      subheadline: banner.subheadline,
      ctaLabel: banner.ctaLabel,
      ctaUrl: banner.ctaUrl,
      ctaStyle: banner.ctaStyle,
      backgroundHex: banner.backgroundHex,
      textHex: banner.textHex,
      position: banner.position,
      deviceVisibility: banner.deviceVisibility as DeviceVisibility,
    };
  },

  /** Fire-and-forget: a counter must never delay or fail the page it was counted on. */
  async recordImpression(id: string): Promise<void> {
    await contentViewRepository.bump('BANNER_IMPRESSION', id);
    await bannerRepository.bumpImpression(id);
  },

  async recordClick(id: string): Promise<void> {
    await contentViewRepository.bump('BANNER_CLICK', id);
    await bannerRepository.bumpClick(id);
  },

  async stats(id: string): Promise<BannerStatsDto> {
    const banner = await this.get(id);
    const daily = await contentViewRepository.listFor(['BANNER_IMPRESSION', 'BANNER_CLICK'], id);

    return toBannerStatsDto(
      banner,
      daily,
      banner.impressionCount === 0
        ? 0
        : Math.round((banner.clickCount / banner.impressionCount) * 10_000),
    );
  },
};

/* ------------------------------------------------------- announcement bar */

export const announcementService = {
  /** A-115: a page of the announcement bars (R5). */
  list(query: ListQuery) {
    return announcementRepository.page(query);
  },

  async get(id: string) {
    const row = await announcementRepository.findById(id);
    if (!row) throw AppError.notFound('Announcement not found', { id });
    return row;
  },

  /** A-128 (S1): the bar and its audit row (CREATE, named by its message) commit together. */
  async create(input: AnnouncementCreateInput, actor: Actor = SYSTEM_ACTOR) {
    assertWindow(input);
    assertStillShowing(
      'announcement',
      { isActive: input.isActive, endsAt: input.endsAt ?? null },
      null,
    );

    const row = await runInTransaction(async (tx) => {
      const created = await announcementRepository.create(
        {
          ...input,
          linkUrl: input.linkUrl ?? null,
          linkLabel: input.linkLabel ?? null,
          backgroundHex: input.backgroundHex ?? null,
          textHex: input.textHex ?? null,
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
        },
        tx,
      );
      await auditIn(tx, actor, {
        action: 'CREATE',
        entity: 'AnnouncementBar',
        entityId: created.id,
        entityLabel: created.message,
        severity: 'NOTICE',
      });
      await catalogOutbox.content(tx, { type: 'AnnouncementBar', id: created.id }, 'page-write');
      return created;
    });

    await cmsCacheService.invalidateBanners();
    return row;
  },

  /**
   * S1 (class 3): as a banner's edit - compare-and-set, audit row, announcement, one transaction.
   * A-128: the row names the bar and what the edit changed, read in the transaction.
   */
  async update(id: string, input: AnnouncementUpdateInput, actor: Actor = SYSTEM_ACTOR) {
    const existing = await this.get(id);
    const { version, ...data } = input;
    assertWindow(data, existing);
    assertStillShowing(
      'announcement',
      {
        isActive: data.isActive ?? existing.isActive,
        endsAt: data.endsAt === undefined ? existing.endsAt : data.endsAt,
      },
      existing,
    );

    await runInTransaction(async (tx) => {
      const before = (await announcementRepository.findById(id, tx)) ?? existing;
      await updateVersioned(tx.announcementBar, 'Announcement', id, version, data);
      const after = (await announcementRepository.findById(id, tx)) ?? before;
      await auditEdit(tx, actor, {
        entity: 'AnnouncementBar',
        entityId: id,
        label: after.message,
        fields: Object.keys(data),
        before,
        after,
      });
      await catalogOutbox.content(tx, { type: 'AnnouncementBar', id }, 'page-write');
    });
    await cmsCacheService.invalidateBanners();

    return this.get(id);
  },

  /** A-128 (S1): the delete and its audit row (DELETE, named by its message) commit together. */
  async remove(id: string, actor: Actor = SYSTEM_ACTOR): Promise<void> {
    const row = await this.get(id);
    await runInTransaction(async (tx) => {
      await announcementRepository.softDelete(id, tx);
      await auditIn(tx, actor, {
        action: 'DELETE',
        entity: 'AnnouncementBar',
        entityId: id,
        entityLabel: row.message,
        severity: 'WARNING',
      });
      await catalogOutbox.content(tx, { type: 'AnnouncementBar', id }, 'page-write');
    });
    await cmsCacheService.invalidateBanners();
  },

  /**
   * The one bar showing right now, or null. Position breaks ties. None at all while staff have
   * switched announcements off on the content screen (class 1, S9: the storefront had to apply
   * `site.announcement_enabled` by itself; the API now answers what it shows).
   */
  async current(device: DeviceKind = 'DESKTOP', now = new Date()): Promise<AnnouncementDto | null> {
    if ((await settingService.getValue(ANNOUNCEMENTS_SWITCH)) !== true) return null;

    const rows = await announcementRepository.live(now);
    const match = rows.find((row) => matchesDevice(row.deviceVisibility, device));

    if (!match) return null;

    return {
      id: match.id,
      message: match.message,
      linkUrl: match.linkUrl,
      linkLabel: match.linkLabel,
      backgroundHex: match.backgroundHex,
      textHex: match.textHex,
      isDismissible: match.isDismissible,
    };
  },
};
