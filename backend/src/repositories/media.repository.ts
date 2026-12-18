import { Prisma, type Media, type MediaVariant } from '@prisma/client';

import type { MediaListQuery } from '@shared/schemas/media';

import { prisma } from '../config/prisma';

import { notDeleted, orderBy, pageResult, skipTake, type PageResult } from './helpers';

const SORTABLE = ['originalName', 'sizeBytes', 'usageCount', 'createdAt', 'updatedAt'] as const;

/**
 * An asset's renditions are written under its Media row's lock (each writer takes it first) and
 * READ COMMITTED: under REPEATABLE READ, clearing the renditions of an asset that has none locked
 * the gap new ones go into, so two uploads of different images at once deadlocked on each other's
 * gap and one answered 409 WRITE_CONFLICT (S3, A-055 class).
 */
const RENDITION_WRITE = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/** One media row per requested rendition (or one with null variant columns when it has none). */
export interface PublicImageRow {
  id: string;
  path: string;
  width: number | null;
  height: number | null;
  altText: string | null;
  blurhash: string | null;
  lqipDataUri: string | null;
  dominantColorHex: string | null;
  focalPointX: number | null;
  focalPointY: number | null;
  variantLabel: string | null;
  variantFormat: string | null;
  variantPath: string | null;
  variantWidth: number | null;
  variantHeight: number | null;
}

/** A public image row that also says whether an attribute value shows it as a swatch (1 or 0). */
export interface FlaggedImageRow extends PublicImageRow {
  isSwatch: number | bigint | boolean;
}

export interface MediaReferences {
  category: boolean;
  navigation: boolean;
  swatch: boolean;
}

/** Every media id an attribute value shows as its swatch. */
const SWATCH_MEDIA_IDS = Prisma.sql`SELECT av.swatchMediaId FROM AttributeValue av
  WHERE av.swatchMediaId IS NOT NULL AND av.deletedAt IS NULL`;

/**
 * Live, READY images and only the requested renditions, in ONE statement (PROJECT_CONTEXT §51).
 * Only IMAGE media: a document or a video chosen for an image slot resolves to nothing, as a gone
 * image does, rather than to a broken picture (A-024's sibling: both upload since then).
 */
function publicImages<Row extends PublicImageRow>(
  scope: Prisma.Sql,
  labels: readonly string[],
  extraColumns: Prisma.Sql = Prisma.empty,
): Promise<Row[]> {
  return prisma.$queryRaw<Row[]>`
    SELECT m.id, m.path, m.width, m.height, m.altText, m.blurhash, m.lqipDataUri,
           m.dominantColorHex, m.focalPointX, m.focalPointY,
           v.label AS variantLabel, v.format AS variantFormat, v.path AS variantPath,
           v.width AS variantWidth, v.height AS variantHeight${extraColumns}
    FROM Media m
    LEFT JOIN MediaVariant v ON v.mediaId = m.id AND v.label IN (${Prisma.join([...labels])})
    WHERE m.deletedAt IS NULL AND m.status = 'READY' AND m.kind = 'IMAGE' AND ${scope}
    ORDER BY m.id, v.width, v.format`;
}

const withVariants = {
  variants: { orderBy: [{ width: 'asc' as const }] },
} satisfies Prisma.MediaInclude;

/** An image the rendition backfill may add to: live, READY, of a type that has renditions. */
function renditionCandidate(mimeTypes: readonly string[]): Prisma.MediaWhereInput {
  return { ...notDeleted, status: 'READY', kind: 'IMAGE', mimeType: { in: [...mimeTypes] } };
}

const withDetail = {
  variants: { orderBy: [{ width: 'asc' as const }] },
  usages: { orderBy: [{ createdAt: 'asc' as const }] },
  folderRef: { select: { id: true, path: true } },
} satisfies Prisma.MediaInclude;

export type MediaWithVariants = Prisma.MediaGetPayload<{ include: typeof withVariants }>;
export type MediaWithDetail = Prisma.MediaGetPayload<{ include: typeof withDetail }>;

export interface MediaFilter {
  kind?: string;
  folder?: string;
  ids?: string[];
}

function where(query: Partial<MediaListQuery> = {}): Prisma.MediaWhereInput {
  return {
    ...(query.includeDeleted ? {} : notDeleted),
    ...(query.kind ? { kind: query.kind } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.folderId ? { folderId: query.folderId } : {}),
    ...(query.folderPath ? { folderRef: { path: { startsWith: query.folderPath } } } : {}),
    ...(query.tag ? { tagsJson: { contains: `"${query.tag}"` } } : {}),
    ...(query.unusedOnly ? { usageCount: 0 } : {}),
    ...(query.search
      ? {
          OR: [
            { originalName: { contains: query.search } },
            { altText: { contains: query.search } },
            { title: { contains: query.search } },
          ],
        }
      : {}),
    ...(query.from || query.to
      ? {
          createdAt: {
            ...(query.from ? { gte: query.from } : {}),
            // Half-open: `to` is the first instant left out (a date-only day ends there).
            ...(query.to ? { lt: query.to } : {}),
          },
        }
      : {}),
  };
}

export const mediaRepository = {
  findById(
    id: string,
    includeDeleted = false,
    client: Prisma.TransactionClient = prisma,
  ): Promise<MediaWithVariants | null> {
    return client.media.findFirst({
      where: { id, ...(includeDeleted ? {} : notDeleted) },
      include: withVariants,
    });
  },

  findDetail(id: string, includeDeleted = false): Promise<MediaWithDetail | null> {
    return prisma.media.findFirst({
      where: { id, ...(includeDeleted ? {} : notDeleted) },
      include: withDetail,
    });
  },

  findManyByIds(ids: string[]): Promise<MediaWithVariants[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.media.findMany({
      where: { id: { in: ids }, ...notDeleted },
      include: withVariants,
    });
  },

  findByPath(disk: string, path: string): Promise<Media | null> {
    return prisma.media.findFirst({ where: { disk, path } });
  },

  /**
   * De-duplication (A-055): the asset these bytes already made. A READY one wins; otherwise the
   * row last touched (FAILED or PROCESSING), which the upload takes over or waits for - never
   * answered as an upload. Deleted rows are never returned.
   */
  async findByChecksum(checksum: string): Promise<MediaWithVariants | null> {
    const ready = await prisma.media.findFirst({
      where: { checksumSha256: checksum, status: 'READY', ...notDeleted },
      include: withVariants,
      orderBy: { createdAt: 'asc' },
    });
    if (ready) return ready;

    return prisma.media.findFirst({
      where: { checksumSha256: checksum, ...notDeleted },
      include: withVariants,
      orderBy: { updatedAt: 'desc' },
    });
  },

  /*
   * S1 - how a Media row's status moves (A-055). Each write below is one predicated UPDATE on the
   * row's own columns, so of two writers exactly one lands:
   *   PROCESSING -> READY | FAILED   an upload attempt ends (the stuck-job reaper, A-114, fails one
   *                                  silent for REAPER_STALE_MINUTES)
   *   FAILED -> PROCESSING           the same bytes uploaded again take the row over
   *   PROCESSING -> PROCESSING       ... also once silent for MEDIA_UPLOAD_STALE_SECONDS
   *   READY | FAILED -> READY        a replace or reprocess switches to its new files
   * An upload attempt owns the row through its `pending/` key, then through its stored original's
   * key: a slower attempt that was taken over matches nothing and cleans up after itself.
   */

  /**
   * Claims a row the same bytes left FAILED, or PROCESSING and silent since `staleBefore`, for a new
   * upload attempt whose `pending/` key is in `data.path`. False: another upload holds it.
   */
  async claimForUpload(
    id: string,
    staleBefore: Date,
    data: Prisma.MediaUncheckedUpdateManyInput & { path: string },
    client: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await client.media.updateMany({
      where: {
        id,
        deletedAt: null,
        OR: [{ status: 'FAILED' }, { status: 'PROCESSING', updatedAt: { lt: staleBefore } }],
      },
      data: { ...data, status: 'PROCESSING', updatedAt: new Date() },
    });
    return count === 1;
  },

  /** An attempt's original is stored: recorded only while the attempt (`ownKey`) holds the row. */
  async recordOriginal(
    id: string,
    ownKey: string,
    data: Prisma.MediaUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await prisma.media.updateMany({
      where: { id, status: 'PROCESSING', path: ownKey },
      data: { ...data, updatedAt: new Date() },
    });
    return count === 1;
  },

  /**
   * The last step of an attempt: the row's new state and its renditions, in one transaction, only
   * while the row is still at `expected` (the key and status the attempt worked from). Null: a newer
   * attempt or a replace moved the row on, and nothing was written. Otherwise the keys of the
   * renditions it replaced, read in the transaction - so one the rendition backfill added a moment
   * earlier is among them, and goes with the rest.
   *
   * F14-10 (b732497's class) - a rendition whose (label, format) stays is updated in place; only a
   * new one is inserted and only one no longer made is deleted. Deleting a key and inserting it
   * again made the insert's unique check take next-key locks on the delete-marked row and on the
   * row after it - the next asset's first rendition - even under READ COMMITTED, so a replace or a
   * reprocess beside a neighbour's could deadlock with it, and one answered 409 WRITE_CONFLICT.
   */
  completeProcessing(
    id: string,
    expected: { path: string; status: string },
    data: Prisma.MediaUncheckedUpdateManyInput,
    variants: Omit<Prisma.MediaVariantUncheckedCreateInput, 'mediaId'>[],
    /** A-128: the switch's audit row, written by its transaction once the switch is made. */
    withSwitch?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<string[] | null> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.media.updateMany({
        where: { id, path: expected.path, status: expected.status },
        data: { ...data, updatedAt: new Date() },
      });
      if (count !== 1) return null;

      const current = await tx.mediaVariant.findMany({
        where: { mediaId: id },
        select: { id: true, label: true, format: true, path: true },
      });
      const keyOf = (variant: { label: string; format: string }) =>
        `${variant.label}\u0000${variant.format}`;
      const held = new Map(current.map((variant) => [keyOf(variant), variant.id]));

      const added: typeof variants = [];
      for (const variant of variants) {
        const keptId = held.get(keyOf(variant));
        if (keptId === undefined) {
          added.push(variant);
          continue;
        }
        held.delete(keyOf(variant));
        const { label: _label, format: _format, ...columns } = variant;
        await tx.mediaVariant.update({ where: { id: keptId }, data: columns });
      }
      if (added.length > 0) {
        await tx.mediaVariant.createMany({
          data: added.map((variant) => ({ ...variant, mediaId: id })),
        });
      }
      if (held.size > 0) {
        await tx.mediaVariant.deleteMany({ where: { id: { in: [...held.values()] } } });
      }
      await withSwitch?.(tx);
      return current.map((variant) => variant.path);
    }, RENDITION_WRITE);
  },

  /** An upload attempt failed: FAILED with the reason, only while the attempt holds the row. */
  async failProcessing(id: string, ownKey: string, processingError: string): Promise<boolean> {
    const { count } = await prisma.media.updateMany({
      where: { id, status: 'PROCESSING', path: ownKey },
      data: { status: 'FAILED', processingError, updatedAt: new Date() },
    });
    return count === 1;
  },

  /**
   * D9 - the images the rendition backfill looks at, a page at a time after `afterId` in id order:
   * live READY images of a raster type, each with the renditions it has.
   */
  renditionCandidates(afterId: string | null, take: number, mimeTypes: readonly string[]) {
    return prisma.media.findMany({
      where: {
        ...renditionCandidate(mimeTypes),
        ...(afterId === null ? {} : { id: { gt: afterId } }),
      },
      select: {
        id: true,
        path: true,
        folder: true,
        originalName: true,
        mimeType: true,
        width: true,
        height: true,
        sizeBytes: true,
        variants: {
          select: { label: true, format: true, width: true, height: true, sizeBytes: true },
        },
      },
      orderBy: { id: 'asc' },
      take,
    });
  },

  countRenditionCandidates(mimeTypes: readonly string[]): Promise<number> {
    return prisma.media.count({ where: renditionCandidate(mimeTypes) });
  },

  /**
   * D9 - adds renditions to an image whose original is still `expectedPath`. The row is locked for
   * the insert (S3), so a replace or reprocess switching it waits, then replaces these too. Null:
   * the image changed meanwhile (switched, failed or deleted) and nothing was added. Otherwise the
   * keys now recorded for those labels: a rendition another write recorded first keeps its own.
   */
  addVariants(
    mediaId: string,
    expectedPath: string,
    variants: Omit<Prisma.MediaVariantUncheckedCreateInput, 'mediaId'>[],
  ): Promise<Set<string> | null> {
    return prisma.$transaction(async (tx) => {
      const held = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM Media
        WHERE id = ${mediaId} AND status = 'READY' AND deletedAt IS NULL AND path = ${expectedPath}
        FOR UPDATE`;
      if (held.length === 0) return null;

      await tx.mediaVariant.createMany({
        data: variants.map((variant) => ({ ...variant, mediaId })),
        skipDuplicates: true,
      });
      const recorded = await tx.mediaVariant.findMany({
        where: { mediaId, label: { in: [...new Set(variants.map((variant) => variant.label))] } },
        select: { path: true },
      });
      return new Set(recorded.map((variant) => variant.path));
    }, RENDITION_WRITE);
  },

  async list(query: MediaListQuery): Promise<PageResult<MediaWithVariants>> {
    const args = { where: where(query) };
    const [items, total] = await Promise.all([
      prisma.media.findMany({
        ...args,
        ...skipTake(query),
        include: withVariants,
        orderBy: orderBy(query.sort, query.order, SORTABLE, [{ createdAt: 'desc' }]),
      }),
      prisma.media.count(args),
    ]);
    return pageResult(items, total, query);
  },

  /** `client`: the write's own transaction, which also stores its audit row (A-128). */
  create(
    data: Prisma.MediaUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<MediaWithVariants> {
    return client.media.create({ data, include: withVariants });
  },

  update(
    id: string,
    data: Prisma.MediaUncheckedUpdateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<MediaWithVariants> {
    return client.media.update({ where: { id }, data, include: withVariants });
  },

  softDelete(id: string, client: Prisma.TransactionClient = prisma): Promise<Media> {
    return client.media.update({ where: { id }, data: { deletedAt: new Date() } });
  },

  restore(id: string, client: Prisma.TransactionClient = prisma): Promise<Media> {
    return client.media.update({ where: { id }, data: { deletedAt: null } });
  },

  hardDelete(id: string, client: Prisma.TransactionClient = prisma): Promise<Media> {
    return client.media.delete({ where: { id } });
  },

  setUsageCount(id: string, usageCount: number): Promise<Media> {
    return prisma.media.update({ where: { id }, data: { usageCount } });
  },

  /* ------------------------------------------------------------ variants */

  findVariants(mediaId: string): Promise<MediaVariant[]> {
    return prisma.mediaVariant.findMany({ where: { mediaId }, orderBy: [{ width: 'asc' }] });
  },

  countVariants(): Promise<number> {
    return prisma.mediaVariant.count();
  },

  /* ------------------------------------------------------- public images */

  findPublicImages(ids: string[], labels: readonly string[]): Promise<PublicImageRow[]> {
    if (ids.length === 0 || labels.length === 0) return Promise.resolve([]);
    return publicImages(Prisma.sql`m.id IN (${Prisma.join(ids)})`, labels);
  },

  /** Every image an attribute value uses as its swatch. */
  findSwatchImages(labels: readonly string[]): Promise<PublicImageRow[]> {
    return publicImages(Prisma.sql`m.id IN (${SWATCH_MEDIA_IDS})`, labels);
  },

  /**
   * `findPublicImages` and `findSwatchImages` in ONE statement, for a payload that needs its own
   * images while the shared swatch map is cold. `isSwatch` tells the swatch rows apart.
   */
  findPublicAndSwatchImages(ids: string[], labels: readonly string[]): Promise<FlaggedImageRow[]> {
    if (ids.length === 0 || labels.length === 0) return Promise.resolve([]);
    return publicImages<FlaggedImageRow>(
      Prisma.sql`(m.id IN (${Prisma.join(ids)}) OR m.id IN (${SWATCH_MEDIA_IDS}))`,
      labels,
      Prisma.sql`, m.id IN (${SWATCH_MEDIA_IDS}) AS isSwatch`,
    );
  },

  /**
   * Which cached, id-only references resolve these media (§51), so a media write drops exactly
   * their payloads. Collections, banners, stores and testimonials are read live, or inside CMS
   * pages, which every media write drops.
   */
  async findReferences(mediaIds: string[]): Promise<MediaReferences> {
    if (mediaIds.length === 0) return { category: false, navigation: false, swatch: false };
    const ids = { in: mediaIds };
    const select = { id: true } as const;

    const [category, navigation, swatch] = await Promise.all([
      prisma.category.findFirst({
        where: { OR: [{ iconMediaId: ids }, { bannerMediaId: ids }, { mobileBannerMediaId: ids }] },
        select,
      }),
      prisma.navigationItem.findFirst({ where: { iconMediaId: ids }, select }),
      prisma.attributeValue.findFirst({ where: { swatchMediaId: ids }, select }),
    ]);

    return {
      category: category !== null,
      navigation: navigation !== null,
      swatch: swatch !== null,
    };
  },

  /* -------------------------------------------------------- housekeeping */

  allPaths(): Promise<{ id: string; path: string }[]> {
    return prisma.media.findMany({ select: { id: true, path: true } });
  },

  allVariantPaths(): Promise<{ id: string; path: string }[]> {
    return prisma.mediaVariant.findMany({ select: { id: true, path: true } });
  },

  count(filter: MediaFilter = {}): Promise<number> {
    return prisma.media.count({
      where: {
        ...notDeleted,
        ...(filter.kind ? { kind: filter.kind } : {}),
        ...(filter.folder ? { folder: filter.folder } : {}),
        ...(filter.ids ? { id: { in: filter.ids } } : {}),
      },
    });
  },
};
