import type { Prisma } from '@prisma/client';

import type { ListQuery } from '@shared/schemas/common';
import { istDateString } from '@shared/time';

import { prisma } from '../config/prisma';
import { clock } from '../utils/clock';

import { orderBy, pageResult, skipTake, type PageResult } from './helpers';

/** R1 — banners, the announcement bar and the view rollup reach Prisma only through this file. */

/** H2 (A-106): what the admin's banner list sorts by; otherwise by placement in display order. */
const BANNER_SORTS = [
  'name',
  'placement',
  'position',
  'startsAt',
  'endsAt',
  'createdAt',
  'updatedAt',
] as const;
/** H2 (A-115): what the announcement list sorts by; otherwise in display order. */
const ANNOUNCEMENT_SORTS = ['position', 'startsAt', 'endsAt', 'createdAt', 'updatedAt'] as const;

/** Equal `position`s used to resolve arbitrarily; the newest now wins, as an admin expects. */
const DISPLAY_ORDER: Partial<Record<'position' | 'createdAt' | 'id', Prisma.SortOrder>>[] = [
  { position: 'asc' },
  { createdAt: 'desc' },
  { id: 'asc' },
];

export interface BannerListQueryish {
  page: number;
  limit: number;
  order: 'asc' | 'desc';
  sort?: string;
  placement?: string;
  isActive?: boolean;
}

export const bannerRepository = {
  findById(id: string) {
    return prisma.banner.findFirst({ where: { id, deletedAt: null } });
  },

  async list(query: BannerListQueryish): Promise<PageResult<Prisma.BannerGetPayload<object>>> {
    const where: Prisma.BannerWhereInput = {
      deletedAt: null,
      ...(query.placement ? { placement: query.placement } : {}),
      ...(query.isActive === undefined ? {} : { isActive: query.isActive }),
    };

    const [items, total] = await Promise.all([
      prisma.banner.findMany({
        where,
        orderBy: orderBy<(typeof BANNER_SORTS)[number]>(query.sort, query.order, BANNER_SORTS, [
          { placement: 'asc' },
          ...DISPLAY_ORDER,
        ]),
        ...skipTake(query),
      }),
      prisma.banner.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  /** Active, in-window banners for several placements in ONE query. */
  liveForPlacements(placements: string[], now: Date) {
    return prisma.banner.findMany({
      where: {
        placement: { in: placements },
        isActive: true,
        deletedAt: null,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      orderBy: [{ placement: 'asc' }, ...DISPLAY_ORDER],
    });
  },

  create(data: Prisma.BannerUncheckedCreateInput) {
    return prisma.banner.create({ data });
  },

  softDelete(id: string) {
    return prisma.banner.update({ where: { id }, data: { deletedAt: new Date() } });
  },

  reorder(order: { id: string; position: number }[]) {
    return prisma.$transaction(
      order.map((entry) =>
        prisma.banner.updateMany({ where: { id: entry.id }, data: { position: entry.position } }),
      ),
    );
  },

  bumpImpression(id: string) {
    return prisma.banner.updateMany({
      where: { id, deletedAt: null },
      data: { impressionCount: { increment: 1 } },
    });
  },

  bumpClick(id: string) {
    return prisma.banner.updateMany({
      where: { id, deletedAt: null },
      data: { clickCount: { increment: 1 } },
    });
  },
};

export const announcementRepository = {
  findById(id: string) {
    return prisma.announcementBar.findFirst({ where: { id, deletedAt: null } });
  },

  list() {
    return prisma.announcementBar.findMany({
      where: { deletedAt: null },
      orderBy: DISPLAY_ORDER,
    });
  },

  /** A-115: a page of the bars (R5), in display order unless `sort` says otherwise. */
  async page(query: ListQuery): Promise<PageResult<Prisma.AnnouncementBarGetPayload<object>>> {
    const where = { deletedAt: null };
    const [items, total] = await Promise.all([
      prisma.announcementBar.findMany({
        where,
        orderBy: orderBy<(typeof ANNOUNCEMENT_SORTS)[number]>(
          query.sort,
          query.order,
          ANNOUNCEMENT_SORTS,
          DISPLAY_ORDER,
        ),
        ...skipTake(query),
      }),
      prisma.announcementBar.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  live(now: Date) {
    return prisma.announcementBar.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      orderBy: DISPLAY_ORDER,
    });
  },

  create(data: Prisma.AnnouncementBarUncheckedCreateInput) {
    return prisma.announcementBar.create({ data });
  },

  softDelete(id: string) {
    return prisma.announcementBar.update({ where: { id }, data: { deletedAt: new Date() } });
  },
};

export const contentViewRepository = {
  /**
   * Upsert on (entityType, entityId, dayKey) — a day's counter is one row, not one per hit. The
   * day is the IST calendar day the admin reads the counts by.
   */
  bump(entityType: string, entityId: string, at = clock.now()) {
    const key = istDateString(at);

    return prisma.contentView.upsert({
      where: { entityType_entityId_dayKey: { entityType, entityId, dayKey: key } },
      create: { entityType, entityId, dayKey: key, viewCount: 1 },
      update: { viewCount: { increment: 1 } },
    });
  },

  listFor(entityTypes: string[], entityId: string) {
    return prisma.contentView.findMany({
      where: { entityType: { in: entityTypes }, entityId },
      orderBy: { dayKey: 'desc' },
      take: 60,
    });
  },
};
