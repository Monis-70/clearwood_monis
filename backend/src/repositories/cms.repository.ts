import { prisma } from '../config/prisma';

import { shownArticle } from './faq.repository';
import { browsableWhere, liveCollectionWhere } from './storefront.repository';

/**
 * R1 — the CMS reaches Prisma only through this file.
 *
 * Every method here takes a LIST and returns a list. That is not a style preference: the page
 * renderer hydrates an arbitrary number of blocks within a fixed query budget, and it can only do
 * that if nothing it calls fetches one row at a time.
 */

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

  collectionsByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);

    return prisma.collection.findMany({
      where: { id: { in: ids }, ...liveCollectionWhere() },
      select: { id: true, slug: true, name: true, description: true, bannerMediaId: true },
    });
  },

  /** Members of several collections in ONE query, so N collection blocks cost one lookup. */
  collectionMembers(collectionIds: string[], perCollection: number) {
    if (collectionIds.length === 0) return Promise.resolve([]);

    return prisma.collectionProduct.findMany({
      where: {
        collectionId: { in: collectionIds },
        product: browsableWhere(),
      },
      select: { collectionId: true, productId: true, position: true },
      orderBy: [{ collectionId: 'asc' }, { position: 'asc' }],
      // Over-fetch rather than query per collection; trimmed per collection in the renderer.
      take: collectionIds.length * Math.max(perCollection, 1) * 4,
    });
  },

  categoryMembers(categoryIds: string[], perCategory: number) {
    if (categoryIds.length === 0) return Promise.resolve([]);

    return prisma.productCategory.findMany({
      where: {
        categoryId: { in: categoryIds },
        product: browsableWhere(),
      },
      select: { categoryId: true, productId: true, position: true },
      orderBy: [{ categoryId: 'asc' }, { position: 'asc' }],
      take: categoryIds.length * Math.max(perCategory, 1) * 4,
    });
  },

  faqsByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);

    return prisma.faq.findMany({
      where: { id: { in: ids }, deletedAt: null, isActive: true },
      select: { id: true, question: true, answer: true, visibility: true, position: true },
      orderBy: { position: 'asc' },
    });
  },

  faqsByVisibility(visibilities: string[], limit: number) {
    if (visibilities.length === 0) return Promise.resolve([]);

    return prisma.faq.findMany({
      where: { visibility: { in: visibilities }, deletedAt: null, isActive: true },
      select: { id: true, question: true, answer: true, visibility: true, position: true },
      orderBy: { position: 'asc' },
      take: Math.max(limit, 1) * visibilities.length,
    });
  },

  /** Every active testimonial (capped); each block then applies its own selection. */
  testimonials() {
    return prisma.testimonial.findMany({
      where: { deletedAt: null, isActive: true },
      orderBy: [{ isFeatured: 'desc' }, { position: 'asc' }],
      take: 200,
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
