import { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';

import { shownArticle } from './faq.repository';
import { browsableSql, liveCollectionWhere } from './storefront.repository';

/**
 * R1 — the CMS reaches Prisma only through this file.
 *
 * Every method here takes a LIST and returns a list. That is not a style preference: the page
 * renderer hydrates an arbitrary number of blocks within a fixed query budget, and it can only do
 * that if nothing it calls fetches one row at a time.
 */

/** A product of a collection or category, with its place in it (A-328). */
type MemberRow<Group extends 'collectionId' | 'categoryId'> = Record<Group, string> & {
  productId: string;
  position: number;
};

/** What a block may ask of the testimonials it does not name (its `limit` is at most 24). */
const MAX_TESTIMONIALS = 200;

export const cmsReferenceRepository = {
  async liveCategoryIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];

    const rows = await prisma.category.findMany({
      where: { id: { in: ids }, deletedAt: null, isActive: true },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  },

  async liveCollectionIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];

    const rows = await prisma.collection.findMany({
      where: { id: { in: ids }, deletedAt: null, isActive: true },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  },

  async liveProductIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];

    const rows = await prisma.product.findMany({
      where: { id: { in: ids }, deletedAt: null, status: 'ACTIVE' },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  },

  async liveFaqIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];

    const rows = await prisma.faq.findMany({
      where: { id: { in: ids }, deletedAt: null, isActive: true },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  },
};

const mediaSelect = {
  id: true,
  url: true,
  path: true,
  disk: true,
  status: true,
  width: true,
  height: true,
  altText: true,
  blurhash: true,
  lqipDataUri: true,
  dominantColorHex: true,
  focalPointX: true,
  focalPointY: true,
  mimeType: true,
  variants: {
    select: {
      label: true,
      path: true,
      width: true,
      height: true,
      format: true,
      deviceTarget: true,
    },
  },
} as const;

export const cmsHydrationRepository = {
  /** Live READY assets only: one whose upload failed or is still processing has nothing to show. */
  mediaByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);

    return prisma.media.findMany({
      where: { id: { in: ids }, deletedAt: null, status: 'READY' },
      select: mediaSelect,
    });
  },

  categoriesByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);

    return prisma.category.findMany({
      where: { id: { in: ids }, deletedAt: null, isActive: true },
      select: {
        id: true,
        slug: true,
        name: true,
        path: true,
        iconMediaId: true,
        productCountCache: true,
      },
    });
  },

  /** Collections shoppers can open now: active, not deleted, inside their window. */
  collectionsByIds(ids: string[], now = new Date()) {
    if (ids.length === 0) return Promise.resolve([]);

    return prisma.collection.findMany({
      where: { id: { in: ids }, ...liveCollectionWhere(now) },
      select: { id: true, slug: true, name: true, description: true, bannerMediaId: true },
    });
  },

  /**
   * A-328 - the first `perCollection` browsable products of EACH collection, in the collection's
   * order (position, then id), in one statement however many collections the page names. One
   * read shared by them all and cut per collection afterwards gave the collection whose id sorts
   * first every row it had room for, and a block of another collection nothing.
   */
  collectionMembers(collectionIds: string[], perCollection: number, now = new Date()) {
    if (collectionIds.length === 0) return Promise.resolve([]);

    return prisma.$queryRaw<MemberRow<'collectionId'>[]>`
      SELECT m.collectionId, m.productId, m.position
      FROM (
        SELECT cp.collectionId, cp.productId, cp.position,
          ROW_NUMBER() OVER (PARTITION BY cp.collectionId ORDER BY cp.position, cp.id) AS place
        FROM CollectionProduct cp
        JOIN Product p ON p.id = cp.productId
        WHERE cp.collectionId IN (${Prisma.join(collectionIds)}) AND ${browsableSql(now)}
      ) m
      WHERE m.place <= ${Math.max(perCollection, 1)}
      ORDER BY m.collectionId, m.place`;
  },

  /** A-328 - the same, per category, for the product blocks that draw from a category. */
  categoryMembers(categoryIds: string[], perCategory: number, now = new Date()) {
    if (categoryIds.length === 0) return Promise.resolve([]);

    return prisma.$queryRaw<MemberRow<'categoryId'>[]>`
      SELECT m.categoryId, m.productId, m.position
      FROM (
        SELECT pc.categoryId, pc.productId, pc.position,
          ROW_NUMBER() OVER (PARTITION BY pc.categoryId ORDER BY pc.position, pc.id) AS place
        FROM ProductCategory pc
        JOIN Product p ON p.id = pc.productId
        WHERE pc.categoryId IN (${Prisma.join(categoryIds)}) AND ${browsableSql(now)}
      ) m
      WHERE m.place <= ${Math.max(perCategory, 1)}
      ORDER BY m.categoryId, m.place`;
  },

  faqsByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);

    return prisma.faq.findMany({
      where: { id: { in: ids }, deletedAt: null, isActive: true },
      select: { id: true, question: true, answer: true, visibility: true, position: true },
      orderBy: { position: 'asc' },
    });
  },

  /**
   * A-328 - the first `limit` live FAQs of EACH visibility (position, then id), in one statement:
   * a read shared by every visibility, in position order, left a second accordion empty.
   */
  faqsByVisibility(visibilities: string[], limit: number) {
    if (visibilities.length === 0) return Promise.resolve([]);

    return prisma.$queryRaw<
      { id: string; question: string; answer: string; visibility: string; position: number }[]
    >`
      SELECT f.id, f.question, f.answer, f.visibility, f.position
      FROM (
        SELECT q.id, q.question, q.answer, q.visibility, q.position,
          ROW_NUMBER() OVER (PARTITION BY q.visibility ORDER BY q.position, q.id) AS place
        FROM Faq q
        WHERE q.visibility IN (${Prisma.join(visibilities)})
          AND q.deletedAt IS NULL AND q.isActive = TRUE
      ) f
      WHERE f.place <= ${Math.max(limit, 1)}
      ORDER BY f.visibility, f.place`;
  },

  /**
   * A-328 - the first `limit` active testimonials, the featured first: what a block that picks
   * none by name shows (featured only, or any), from the start of this one order. The ones blocks
   * name are read by id (`testimonialsByIds`), wherever they would come in it.
   */
  testimonials(limit: number) {
    if (limit <= 0) return Promise.resolve([]);

    return prisma.testimonial.findMany({
      where: { deletedAt: null, isActive: true },
      orderBy: [{ isFeatured: 'desc' }, { position: 'asc' }, { id: 'asc' }],
      take: Math.min(limit, MAX_TESTIMONIALS),
    });
  },

  testimonialsByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);

    return prisma.testimonial.findMany({
      where: { id: { in: ids }, deletedAt: null, isActive: true },
    });
  },

  stores() {
    return prisma.storeLocation.findMany({
      where: { deletedAt: null, isActive: true },
      orderBy: [{ isFlagship: 'desc' }, { position: 'asc' }],
    });
  },

  /** Brands shoppers can see: a hidden one is left out of a strip, as it is of the brand list. */
  brandsByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);

    return prisma.brand.findMany({
      where: { id: { in: ids }, deletedAt: null, isActive: true },
      select: { id: true, slug: true, name: true, logoMediaId: true },
    });
  },
};

export type CmsMediaRow = Awaited<ReturnType<typeof cmsHydrationRepository.mediaByIds>>[number];

/**
 * What the search indexer needs to make published content findable (Prompt B1 Task 4). Pages are
 * indexed from their live revisions (D3, `pageLive.snapshots`); help articles are those shoppers
 * can open (`shownArticle`, A-315), so hiding a category takes its branch's articles out of search
 * on the `content.changed` the hide announces, and showing it puts them back.
 */
export const cmsSearchRepository = {
  indexableHelpArticles() {
    return prisma.helpArticle.findMany({
      where: shownArticle,
      select: {
        id: true,
        slug: true,
        title: true,
        seoTitle: true,
        bodyHtml: true,
        viewCount: true,
        category: { select: { name: true } },
      },
    });
  },

  /** A-054 - the ids `indexableHelpArticles` answers, without their bodies. */
  async indexableHelpArticleIds(): Promise<string[]> {
    const rows = await prisma.helpArticle.findMany({
      where: shownArticle,
      select: { id: true },
    });
    return rows.map((row) => row.id);
  },
};
