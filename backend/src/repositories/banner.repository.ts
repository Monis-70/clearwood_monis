import { Prisma, type ContentView } from '@prisma/client';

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
  findById(id: string, client: Prisma.TransactionClient = prisma) {
    return client.banner.findFirst({ where: { id, deletedAt: null } });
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

  create(data: Prisma.BannerUncheckedCreateInput, client: Prisma.TransactionClient = prisma) {
    return client.banner.create({ data });
  },

  softDelete(id: string, client: Prisma.TransactionClient = prisma) {
    return client.banner.update({ where: { id }, data: { deletedAt: new Date() } });
  },

  /** A-128: where these banners stand now, read in the reorder's transaction for its audit rows. */
  positionsOf(ids: string[], client: Prisma.TransactionClient) {
    return client.banner.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, position: true },
    });
  },

  /** In the caller's transaction (A-128: with the reorder's audit rows). */
  async reorder(
    order: { id: string; position: number }[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    for (const entry of order) {
      await tx.banner.updateMany({ where: { id: entry.id }, data: { position: entry.position } });
    }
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
  findById(id: string, client: Prisma.TransactionClient = prisma) {
    return client.announcementBar.findFirst({ where: { id, deletedAt: null } });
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

  create(
    data: Prisma.AnnouncementBarUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.announcementBar.create({ data });
  },

  softDelete(id: string, client: Prisma.TransactionClient = prisma) {
    return client.announcementBar.update({ where: { id }, data: { deletedAt: new Date() } });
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

  /**
   * A-332 (A-328's class) - the latest `days` days with a count of EACH kind, newest first, in one
   * statement: one read shared by the kinds and cut at 60 rows answered a banner shown and clicked
   * every day 30 days of each.
   */
  listFor(entityTypes: string[], entityId: string, days = 60) {
    if (entityTypes.length === 0) return Promise.resolve([]);

    return prisma.$queryRaw<ContentView[]>`
      SELECT v.id, v.entityType, v.entityId, v.dayKey, v.viewCount
      FROM (
        SELECT c.id, c.entityType, c.entityId, c.dayKey, c.viewCount,
          ROW_NUMBER() OVER (PARTITION BY c.entityType ORDER BY c.dayKey DESC) AS place
        FROM ContentView c
        WHERE c.entityId = ${entityId} AND c.entityType IN (${Prisma.join(entityTypes)})
      ) v
      WHERE v.place <= ${days}
      ORDER BY v.dayKey DESC, v.entityType`;
  },
};
