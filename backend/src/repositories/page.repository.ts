import type { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';

import { pageResult, skipTake, type PageResult } from './helpers';

/** R1 — pages, blocks and revisions reach Prisma only through this file. */

type Client = Prisma.TransactionClient | typeof prisma;

const withBlocks = {
  blocks: { orderBy: { position: 'asc' as const } },
} satisfies Prisma.PageInclude;

export type PageWithBlocks = Prisma.PageGetPayload<{ include: typeof withBlocks }>;

export interface PageListQuery {
  page: number;
  limit: number;
  order: 'asc' | 'desc';
  sort?: string;
  status?: string;
  type?: string;
  q?: string;
}

/**
 * D3 - the statuses whose live revision customers may see. A SCHEDULED page may be live on its
 * published revision while a newer one waits for its time.
 */
export const LIVE_PAGE_STATUSES = ['PUBLISHED', 'SCHEDULED'];

/**
 * Live now (D3, A-101): a published revision, a live status, inside its window, not deleted. The
 * one predicate every public read of a page uses: the render, the home page, the resolver, the
 * sitemap and the search documents.
 */
export function livePageWhere(now: Date): Prisma.PageWhereInput {
  return {
    deletedAt: null,
    status: { in: LIVE_PAGE_STATUSES },
    publishedRevisionId: { not: null },
    AND: [
      { OR: [{ publishedAt: null }, { publishedAt: { lte: now } }] },
      { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    ],
  };
}

const liveRowSelect = {
  id: true,
  status: true,
  publishedAt: true,
  liveAt: true,
  publishedRevisionId: true,
} satisfies Prisma.PageSelect;

export type LivePageRecord = Prisma.PageGetPayload<{ select: typeof liveRowSelect }>;

export const pageRepository = {
  findById(id: string): Promise<PageWithBlocks | null> {
    return prisma.page.findFirst({ where: { id, deletedAt: null }, include: withBlocks });
  },

  /** The DRAFT behind a slug (the admin preview); the public reads use `findLiveBySlug`. */
  findBySlug(slug: string): Promise<PageWithBlocks | null> {
    return prisma.page.findFirst({ where: { slug, deletedAt: null }, include: withBlocks });
  },

  /** The page live at this URL now (D3): its live revision's slug, not the draft's. */
  findLiveBySlug(slug: string, now: Date): Promise<LivePageRecord | null> {
    return prisma.page.findFirst({
      where: { liveSlug: slug, ...livePageWhere(now) },
      select: liveRowSelect,
    });
  },

  /** The live home page (A-101): inside its window; the most recently started one wins. */
  findLiveHome(now: Date): Promise<LivePageRecord | null> {
    return prisma.page.findFirst({
      where: { liveType: 'HOME', ...livePageWhere(now) },
      select: liveRowSelect,
      orderBy: [{ publishedAt: 'desc' }, { liveAt: 'desc' }, { id: 'asc' }],
    });
  },

  /** This page, if it is live now. */
  findLiveById(id: string, now: Date): Promise<LivePageRecord | null> {
    return prisma.page.findFirst({ where: { id, ...livePageWhere(now) }, select: liveRowSelect });
  },

  /**
   * Locks the page row for this transaction (S3: one writer per page), then reads the page and its
   * blocks. Every write to a page's publication or draft takes this lock first, so a publish
   * freezes a whole draft and never half of one.
   */
  async lockForWrite(id: string, tx: Prisma.TransactionClient): Promise<PageWithBlocks | null> {
    await tx.$queryRaw`SELECT \`id\` FROM \`Page\` WHERE \`id\` = ${id} FOR UPDATE`;
    return tx.page.findFirst({ where: { id, deletedAt: null }, include: withBlocks });
  },

  /**
   * S1 - the compare-and-set every publication change is: the page moves only while it is still
   * in the status it was read in. False when it was not (deleted, or moved by someone else).
   */
  async movePublication(
    id: string,
    from: string,
    data: Prisma.PageUncheckedUpdateManyInput,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.page.updateMany({
      where: { id, status: from, deletedAt: null },
      data,
    });
    return count === 1;
  },

  /**
   * BC-60: a write to the page's draft (a block) moves the page row: its `updatedAt` and who
   * edited it last. First in the writer's transaction, so it also takes the page's lock. Null
   * when the page does not exist.
   */
  async touch(
    id: string,
    actorId: string | null,
    tx: Prisma.TransactionClient,
  ): Promise<{ slug: string; title: string } | null> {
    const { count } = await tx.page.updateMany({
      where: { id, deletedAt: null },
      data: { lastEditedById: actorId, updatedAt: new Date() },
    });
    if (count === 0) return null;
    return tx.page.findUnique({ where: { id }, select: { slug: true, title: true } });
  },

  /** This page's revision pointers as they stand in the caller's transaction. */
  pointersOf(id: string, tx: Prisma.TransactionClient) {
    return tx.page.findUnique({
      where: { id },
      select: { publishedRevisionId: true, scheduledRevisionId: true },
    });
  },

  async list(query: PageListQuery): Promise<PageResult<PageWithBlocks>> {
    const where: Prisma.PageWhereInput = {
      deletedAt: null,
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.q
        ? { OR: [{ title: { contains: query.q } }, { slug: { contains: query.q } }] }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.page.findMany({
        where,
        include: withBlocks,
        orderBy: { updatedAt: 'desc' },
        ...skipTake(query),
      }),
      prisma.page.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  create(
    data: Prisma.PageUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<PageWithBlocks> {
    return client.page.create({ data, include: withBlocks });
  },

  update(
    id: string,
    data: Prisma.PageUncheckedUpdateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<PageWithBlocks> {
    return client.page.update({ where: { id }, data, include: withBlocks });
  },

  /** A deleted page leaves the live URLs: its live slug is released with it. */
  softDelete(id: string, client: Prisma.TransactionClient = prisma): Promise<unknown> {
    return client.page.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        liveSlug: null,
        liveTitle: null,
        liveType: null,
        liveNoIndex: null,
        scheduledSlug: null,
      },
    });
  },

  /** The page holding a slug as its draft slug, live URL or scheduled slug (D3). */
  slugHolder(slug: string, exceptId: string | null) {
    return prisma.page.findFirst({
      where: {
        deletedAt: null,
        ...(exceptId ? { NOT: { id: exceptId } } : {}),
        OR: [{ slug }, { liveSlug: slug }, { scheduledSlug: slug }],
      },
      select: { id: true, title: true, slug: true, liveSlug: true, scheduledSlug: true },
    });
  },

  /** Live, indexable pages - the set the sitemap lists (BC-6, A-101): the live slug and type. */
  listPublished(now: Date, skip: number, take: number) {
    return prisma.page.findMany({
      where: { ...livePageWhere(now), liveNoIndex: false },
      select: { liveSlug: true, liveType: true, liveAt: true, updatedAt: true },
      orderBy: { liveSlug: 'asc' },
      skip,
      take,
    });
  },

  countPublished(now: Date): Promise<number> {
    return prisma.page.count({ where: { ...livePageWhere(now), liveNoIndex: false } });
  },

  /** Every live page and the revision it shows (the search documents, D3). */
  listLive(now: Date) {
    return prisma.page.findMany({
      where: livePageWhere(now),
      select: { id: true, viewCount: true, publishedRevisionId: true },
      orderBy: { id: 'asc' },
    });
  },

  /**
   * The rows the post-deploy snapshot visits (D3): pages the previous release may have published,
   * scheduled or unpublished without a revision pointer. `afterId` pages through them.
   */
  findPublicationDrift(afterId: string | null, take: number) {
    return prisma.page.findMany({
      where: {
        deletedAt: null,
        ...(afterId ? { id: { gt: afterId } } : {}),
        OR: [
          { status: 'PUBLISHED' },
          { status: 'SCHEDULED' },
          { publishedRevisionId: { not: null } },
          { scheduledRevisionId: { not: null } },
          { liveSlug: { not: null } },
        ],
      },
      select: {
        id: true,
        status: true,
        publishedRevisionId: true,
        scheduledRevisionId: true,
        liveSlug: true,
        liveAt: true,
      },
      orderBy: { id: 'asc' },
      take,
    });
  },

  incrementView(id: string): Promise<unknown> {
    return prisma.page.update({ where: { id }, data: { viewCount: { increment: 1 } } });
  },
};

export const pageBlockRepository = {
  findById(id: string) {
    return prisma.pageBlock.findUnique({ where: { id } });
  },

  create(data: Prisma.PageBlockUncheckedCreateInput, client: Prisma.TransactionClient = prisma) {
    return client.pageBlock.create({ data });
  },

  update(
    id: string,
    data: Prisma.PageBlockUncheckedUpdateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.pageBlock.update({ where: { id }, data });
  },

  remove(id: string, client: Prisma.TransactionClient = prisma) {
    return client.pageBlock.delete({ where: { id } });
  },

  listForPage(pageId: string, client: Client = prisma) {
    return client.pageBlock.findMany({ where: { pageId }, orderBy: { position: 'asc' } });
  },

  /** The types of a page's blocks, read in the caller's transaction (the caps). */
  async typesOf(pageId: string, client: Client = prisma): Promise<string[]> {
    const rows = await client.pageBlock.findMany({ where: { pageId }, select: { type: true } });
    return rows.map((row) => row.type);
  },

  nextPosition(pageId: string, client: Client = prisma): Promise<number> {
    return client.pageBlock
      .aggregate({ where: { pageId }, _max: { position: true } })
      .then((result) => (result._max.position ?? -1) + 1);
  },

  /** Reorder is one transaction (the caller's): a half-applied order is a visibly broken page. */
  async reorder(
    pageId: string,
    order: { id: string; position: number }[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    for (const entry of order) {
      await tx.pageBlock.updateMany({
        where: { id: entry.id, pageId },
        data: { position: entry.position },
      });
    }
  },

  /** In the caller's transaction, so a page is never left half its old blocks and half new. */
  async replaceAll(
    pageId: string,
    blocks: Prisma.PageBlockCreateManyInput[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.pageBlock.deleteMany({ where: { pageId } });
    if (blocks.length > 0) await tx.pageBlock.createMany({ data: blocks });
  },
};

const revisionSelect = {
  id: true,
  pageId: true,
  version: true,
  snapshotJson: true,
  contentHash: true,
  note: true,
  createdAt: true,
} satisfies Prisma.PageRevisionSelect;

export type PageRevisionRecord = Prisma.PageRevisionGetPayload<{ select: typeof revisionSelect }>;

export const pageRevisionRepository = {
  listForPage(pageId: string) {
    return prisma.pageRevision.findMany({
      where: { pageId },
      orderBy: { version: 'desc' },
      select: {
        id: true,
        version: true,
        editedById: true,
        editedByName: true,
        note: true,
        createdAt: true,
      },
    });
  },

  find(pageId: string, version: number, client: Client = prisma) {
    return client.pageRevision.findUnique({
      where: { pageId_version: { pageId, version } },
      select: revisionSelect,
    });
  },

  findById(id: string, client: Client = prisma): Promise<PageRevisionRecord | null> {
    return client.pageRevision.findUnique({ where: { id }, select: revisionSelect });
  },

  findByIds(ids: string[], client: Client = prisma): Promise<PageRevisionRecord[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return client.pageRevision.findMany({ where: { id: { in: ids } }, select: revisionSelect });
  },

  /** Those of these revisions whose stored text holds `text` (a pre-filter; callers parse). */
  findByIdsContaining(ids: string[], text: string): Promise<{ snapshotJson: string }[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.pageRevision.findMany({
      where: { id: { in: ids }, snapshotJson: { contains: text } },
      select: { snapshotJson: true },
    });
  },

  /** Only the content hashes (the admin's page list compares drafts against them). */
  findHashes(ids: string[]): Promise<{ id: string; contentHash: string | null }[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.pageRevision.findMany({
      where: { id: { in: ids } },
      select: { id: true, contentHash: true },
    });
  },

  /** The newest revision the previous release wrote on publishing (no content hash; D3 deploy). */
  findLegacyPublish(pageId: string, client: Client = prisma) {
    return client.pageRevision.findFirst({
      where: { pageId, note: 'published', contentHash: null },
      orderBy: [{ createdAt: 'desc' }, { version: 'desc' }],
      select: { id: true, createdAt: true },
    });
  },

  create(
    data: Prisma.PageRevisionUncheckedCreateInput,
    client: Client = prisma,
  ): Promise<PageRevisionRecord> {
    return client.pageRevision.create({ data, select: revisionSelect });
  },

  nextVersion(pageId: string, client: Client = prisma): Promise<number> {
    return client.pageRevision
      .aggregate({ where: { pageId }, _max: { version: true } })
      .then((result) => (result._max.version ?? 0) + 1);
  },

  /**
   * Keeps the newest `keep` revisions and every revision in `pinned` (D3: the live and the
   * scheduled one, whatever their age); history is capped, not unbounded.
   */
  async prune(
    pageId: string,
    keep: number,
    pinned: (string | null)[],
    client: Client = prisma,
  ): Promise<number> {
    const survivors = await client.pageRevision.findMany({
      where: { pageId },
      orderBy: { version: 'desc' },
      take: keep,
      select: { id: true },
    });
    const kept = [
      ...survivors.map((row) => row.id),
      ...pinned.filter((id): id is string => id !== null),
    ];

    const { count } = await client.pageRevision.deleteMany({
      where: { pageId, id: { notIn: kept } },
    });

    return count;
  },
};
