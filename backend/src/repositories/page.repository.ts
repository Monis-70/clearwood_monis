import { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';

import { orderBy, pageResult, skipTake, type PageResult } from './helpers';

/** R1 — pages, blocks and revisions reach Prisma only through this file. */

/** H2 (A-106): what the admin's page list sorts by; otherwise the latest changed first. */
const PAGE_SORTS = [
  'title',
  'slug',
  'type',
  'status',
  'publishedAt',
  'createdAt',
  'updatedAt',
] as const;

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

/** Inside its window: started (or no start) and not ended. */
function windowOpen(now: Date): Prisma.PageWhereInput[] {
  return [
    { OR: [{ publishedAt: null }, { publishedAt: { lte: now } }] },
    { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
  ];
}

/** What narrows a live read: the URL, the type and whether it may be indexed. */
export interface LiveFilter {
  slug?: string;
  type?: string;
  indexable?: boolean;
}

/**
 * Live now (D3, A-101). The one predicate every public read of a page uses: the render, the home
 * page, the resolver, the sitemap, the search documents, the SEO meta and the enquiry check.
 *
 * - From its published revision: a live status, a published revision, inside its window; found
 *   by the live revision's slug, type and noIndex.
 * - From its rows: a page the previous release published or scheduled that has no revision
 *   pointer yet (neither the deploy snapshot - the worker's `cms-snapshot-live` job or
 *   `npm run cms:snapshot-live` - nor a write has reached it), by that release's own rule
 *   (PUBLISHED from `publishedAt`, or at once; SCHEDULED from `publishedAt`), until `expiresAt`;
 *   found by its own slug, type and noIndex. Nothing a customer sees changes on deploy, whether or
 *   not the snapshot has run.
 */
export function livePageWhere(now: Date, filter: LiveFilter = {}): Prisma.PageWhereInput {
  const { slug, type, indexable } = filter;
  return {
    deletedAt: null,
    OR: [
      {
        status: { in: LIVE_PAGE_STATUSES },
        publishedRevisionId: { not: null },
        AND: windowOpen(now),
        ...(slug === undefined ? {} : { liveSlug: slug }),
        ...(type === undefined ? {} : { liveType: type }),
        ...(indexable ? { liveNoIndex: false } : {}),
      },
      {
        publishedRevisionId: null,
        scheduledRevisionId: null,
        OR: [
          { status: 'PUBLISHED', OR: [{ publishedAt: null }, { publishedAt: { lte: now } }] },
          { status: 'SCHEDULED', publishedAt: { lte: now } },
        ],
        AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
        ...(slug === undefined ? {} : { slug }),
        ...(type === undefined ? {} : { type }),
        ...(indexable ? { noIndex: false } : {}),
      },
    ],
  };
}

const liveRowSelect = {
  id: true,
  status: true,
  publishedAt: true,
  publishedRevisionId: true,
  liveAt: true,
  liveSlug: true,
  liveTitle: true,
  liveType: true,
  liveNoIndex: true,
  slug: true,
  title: true,
  type: true,
  noIndex: true,
  updatedAt: true,
} satisfies Prisma.PageSelect;

type LiveRow = Prisma.PageGetPayload<{ select: typeof liveRowSelect }>;

/** A live page as customers find it: from its live revision, or from its rows (D3). */
export interface LivePageRecord {
  id: string;
  status: string;
  publishedAt: Date | null;
  /** Null: shown from its rows, as the previous release showed it. */
  publishedRevisionId: string | null;
  slug: string;
  title: string;
  type: string;
  noIndex: boolean;
  /** When what customers see went live; a page shown from its rows: its last change. */
  liveAt: Date;
}

function liveRecordOf(row: LiveRow): LivePageRecord {
  const frozen = row.publishedRevisionId !== null;
  return {
    id: row.id,
    status: row.status,
    publishedAt: row.publishedAt,
    publishedRevisionId: row.publishedRevisionId,
    slug: frozen ? (row.liveSlug ?? row.slug) : row.slug,
    title: frozen ? (row.liveTitle ?? row.title) : row.title,
    type: frozen ? (row.liveType ?? row.type) : row.type,
    noIndex: frozen ? (row.liveNoIndex ?? row.noIndex) : row.noIndex,
    liveAt: frozen ? (row.liveAt ?? row.updatedAt) : row.updatedAt,
  };
}

/**
 * D3 - a page out of step with its revision pointers, as only the previous release leaves one:
 * published or scheduled by it with no pointer; published again by it after its revision was
 * taken (a 'published' revision with no content hash, newer than `liveAt`); or unpublished by it
 * with its pointers still set. What the deploy snapshot settles, and what a write settles first.
 */
const DRIFT = Prisma.sql`(
  (p.\`status\` = 'PUBLISHED' AND p.\`publishedRevisionId\` IS NULL)
  OR (p.\`status\` = 'SCHEDULED' AND p.\`scheduledRevisionId\` IS NULL)
  OR (
    p.\`status\` NOT IN ('PUBLISHED', 'SCHEDULED')
    AND (
      p.\`publishedRevisionId\` IS NOT NULL
      OR p.\`scheduledRevisionId\` IS NOT NULL
      OR p.\`liveSlug\` IS NOT NULL
    )
  )
  OR (
    p.\`status\` = 'PUBLISHED'
    AND EXISTS (
      SELECT 1 FROM \`PageRevision\` r
      WHERE r.\`pageId\` = p.\`id\`
        AND r.\`note\` = 'published'
        AND r.\`contentHash\` IS NULL
        AND (p.\`liveAt\` IS NULL OR r.\`createdAt\` > p.\`liveAt\`)
    )
  )
)`;

/**
 * A locking read of the page row only: the first statement of a page write, so every consistent
 * read the transaction makes after it already sees what the writers before it committed.
 */
async function lockRow(id: string, tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw`SELECT \`id\` FROM \`Page\` WHERE \`id\` = ${id} FOR UPDATE`;
}

export const pageRepository = {
  findById(id: string, client: Client = prisma): Promise<PageWithBlocks | null> {
    return client.page.findFirst({ where: { id, deletedAt: null }, include: withBlocks });
  },

  /** These pages with their blocks (a live page shown from its rows, D3). */
  findManyByIds(ids: string[]): Promise<PageWithBlocks[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.page.findMany({
      where: { id: { in: ids }, deletedAt: null },
      include: withBlocks,
    });
  },

  /** The DRAFT behind a slug (the admin preview); the public reads use `findLiveBySlug`. */
  findBySlug(slug: string): Promise<PageWithBlocks | null> {
    return prisma.page.findFirst({ where: { slug, deletedAt: null }, include: withBlocks });
  },

  /** The page live at this URL now (D3): its live revision's slug, not the draft's. */
  async findLiveBySlug(slug: string, now: Date): Promise<LivePageRecord | null> {
    const row = await prisma.page.findFirst({
      where: livePageWhere(now, { slug }),
      select: liveRowSelect,
    });
    return row ? liveRecordOf(row) : null;
  },

  /** The live home page (A-101): inside its window; the most recently started one wins. */
  async findLiveHome(now: Date): Promise<LivePageRecord | null> {
    const row = await prisma.page.findFirst({
      where: livePageWhere(now, { type: 'HOME' }),
      select: liveRowSelect,
      orderBy: [{ publishedAt: 'desc' }, { liveAt: 'desc' }, { id: 'asc' }],
    });
    return row ? liveRecordOf(row) : null;
  },

  /** This page, if it is live now. */
  async findLiveById(id: string, now: Date): Promise<LivePageRecord | null> {
    const row = await prisma.page.findFirst({
      where: { id, ...livePageWhere(now) },
      select: liveRowSelect,
    });
    return row ? liveRecordOf(row) : null;
  },

  /** Takes the page row's lock for this transaction (S3), reading nothing. */
  async lock(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await lockRow(id, tx);
  },

  /**
   * Locks the page row for this transaction (S3: one writer per page), then reads the page and its
   * blocks. Every write to a page's publication or draft takes this lock first, so a publish
   * freezes a whole draft and never half of one.
   */
  async lockForWrite(id: string, tx: Prisma.TransactionClient): Promise<PageWithBlocks | null> {
    await lockRow(id, tx);
    return tx.page.findFirst({ where: { id, deletedAt: null }, include: withBlocks });
  },

  /** Is this page out of step with its revision pointers (`DRIFT`)? Read after its lock. */
  async isDrifted(id: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT p.\`id\` FROM \`Page\` p
      WHERE p.\`id\` = ${id} AND p.\`deletedAt\` IS NULL AND ${DRIFT}`;
    return rows.length > 0;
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
        orderBy: orderBy(query.sort, query.order, PAGE_SORTS, [{ updatedAt: 'desc' }]),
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

  /**
   * Live, indexable pages - the set the sitemap lists (BC-6, A-101): each at the URL customers
   * use, its live revision's or, before its snapshot, its rows' (D3).
   */
  async listPublished(now: Date, skip: number, take: number): Promise<LivePageRecord[]> {
    const rows = await prisma.page.findMany({
      where: livePageWhere(now, { indexable: true }),
      select: liveRowSelect,
      orderBy: [{ liveSlug: 'asc' }, { slug: 'asc' }],
      skip,
      take,
    });
    return rows.map(liveRecordOf);
  },

  countPublished(now: Date): Promise<number> {
    return prisma.page.count({ where: livePageWhere(now, { indexable: true }) });
  },

  /**
   * Which of these slugs a CMS page holds or held - its URL, draft or live, or an old URL its
   * rename redirects from - without opening a live page now (D3). A menu's PAGE link to one is
   * left out; one to a URL no page ever had (a storefront route, as the seeded footer's) is not
   * the pages' to judge.
   */
  async closedSlugs(slugs: string[], now: Date): Promise<Set<string>> {
    if (slugs.length === 0) return new Set();
    const bySlug = { OR: [{ liveSlug: { in: slugs } }, { slug: { in: slugs } }] };
    const [held, live, redirects] = await Promise.all([
      prisma.page.findMany({ where: bySlug, select: { slug: true, liveSlug: true } }),
      prisma.page.findMany({ where: { AND: [livePageWhere(now), bySlug] }, select: liveRowSelect }),
      prisma.slugRedirect.findMany({
        where: { entityType: 'PAGE', fromSlug: { in: slugs } },
        select: { fromSlug: true, entityId: true },
      }),
    ]);
    const known = new Set(
      [
        ...held.flatMap((row) => [row.slug, row.liveSlug]),
        ...redirects.map((row) => row.fromSlug),
      ].filter((slug): slug is string => slug !== null && slugs.includes(slug)),
    );
    const open = new Set(live.map((row) => liveRecordOf(row).slug));

    const moved = redirects.filter((redirect) => !open.has(redirect.fromSlug));
    if (moved.length > 0) {
      const target = await prisma.page.findMany({
        where: { AND: [livePageWhere(now), { id: { in: moved.map((row) => row.entityId) } }] },
        select: { id: true },
      });
      const liveIds = new Set(target.map((row) => row.id));
      for (const redirect of moved) {
        if (liveIds.has(redirect.entityId)) open.add(redirect.fromSlug);
      }
    }
    return new Set([...known].filter((slug) => !open.has(slug)));
  },

  /** Every live page and the revision it shows, none for one shown from its rows (D3). */
  listLive(now: Date) {
    return prisma.page.findMany({
      where: livePageWhere(now),
      select: { id: true, viewCount: true, publishedRevisionId: true },
      orderBy: { id: 'asc' },
    });
  },

  /**
   * The pages out of step with their revision pointers (`DRIFT`), the next `take` after
   * `afterId`: what the deploy snapshot settles. None once every page is settled, so an idle
   * run is this one indexed read.
   */
  findPublicationDrift(afterId: string | null, take: number): Promise<{ id: string }[]> {
    return prisma.$queryRaw<{ id: string }[]>`
      SELECT p.\`id\` FROM \`Page\` p
      WHERE p.\`deletedAt\` IS NULL
        ${afterId === null ? Prisma.empty : Prisma.sql`AND p.\`id\` > ${afterId}`}
        AND ${DRIFT}
      ORDER BY p.\`id\` ASC
      LIMIT ${take}`;
  },

  incrementView(id: string): Promise<unknown> {
    return prisma.page.update({ where: { id }, data: { viewCount: { increment: 1 } } });
  },
};

export const pageBlockRepository = {
  findById(id: string, client: Client = prisma) {
    return client.pageBlock.findUnique({ where: { id } });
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

  /** Active blocks of these pages, of this type, whose config holds `text` (a pre-filter). */
  findActiveHolding(
    pageIds: string[],
    type: string,
    text: string,
  ): Promise<{ type: string; isActive: boolean; configJson: string }[]> {
    if (pageIds.length === 0) return Promise.resolve([]);
    return prisma.pageBlock.findMany({
      where: { pageId: { in: pageIds }, type, isActive: true, configJson: { contains: text } },
      select: { type: true, isActive: true, configJson: true },
    });
  },

  /** The types of a page's blocks, read in the caller's transaction (the caps); `except`: but one. */
  async typesOf(pageId: string, client: Client = prisma, except?: string): Promise<string[]> {
    const rows = await client.pageBlock.findMany({
      where: { pageId, ...(except ? { NOT: { id: except } } : {}) },
      select: { type: true },
    });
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
