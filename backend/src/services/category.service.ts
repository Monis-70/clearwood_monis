import type { Category } from '@prisma/client';

import { PUBLIC_IMAGE_RENDITIONS } from '@shared/constants';
import { BROWSE_VISIBILITIES, isRuleCategoryKind, type CategoryKind } from '@shared/enums';
import type { CategoryTreeQuery } from '@shared/schemas/catalog';
import type { CategoryBreadcrumbDto, CategoryDetail, CategoryNode } from '@shared/types/catalog';

import { cache } from '../container';
import { publicImageService, type PublicImages } from '../modules/media/publicImage.service';
import { merchandisingAt } from '../modules/storefront/merchandising';
import { settingsService } from '../modules/storefront/storefrontSettings.service';
import { categoryRepository } from '../repositories/category.repository';
import { listingRepository, type ListingFilter } from '../repositories/listing.repository';
import { productRepository } from '../repositories/product.repository';
import { AppError } from '../utils/AppError';

import { categoryAttributeService } from './categoryAttribute.service';
import { categoryPathService } from './categoryPath.service';

const TREE_CACHE_PREFIX = 'cat:tree:';
const TTL_SECONDS = 300;

/**
 * Ids the storefront may show: active, not deleted, and every ancestor the same. Deactivating a
 * parent hides its whole subtree without touching the children's own flags, so reactivating it
 * brings back exactly what was live before.
 */
export function liveCategoryIds(
  rows: Pick<Category, 'id' | 'parentId' | 'isActive'>[],
): Set<string> {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const memo = new Map<string, boolean>();

  const isLive = (id: string, seen: Set<string>): boolean => {
    const known = memo.get(id);
    if (known !== undefined) return known;
    const row = byId.get(id);
    // A missing parent is a deleted one; a repeated id would be a cycle the tree guard forbids.
    const live =
      row !== undefined &&
      row.isActive &&
      !seen.has(id) &&
      (row.parentId === null || isLive(row.parentId, new Set([...seen, id])));
    memo.set(id, live);
    return live;
  };

  return new Set(rows.filter((row) => isLive(row.id, new Set())).map((row) => row.id));
}

/**
 * The live categories at `path` and below: what a category's own listing is scoped to (the
 * category and its live descendants). Shared by the count refresh (BC-12) and the CMS product
 * blocks that draw from a category (A-349), which compute it from one read of the tree.
 */
export function liveSubtreeIds(
  rows: Pick<Category, 'id' | 'path'>[],
  live: Set<string>,
  path: string,
): string[] {
  return rows
    .filter((row) => live.has(row.id) && (row.path === path || row.path.startsWith(`${path}/`)))
    .map((row) => row.id);
}

/** Every category's place in the tree and which of them the storefront shows (one read). */
export interface LiveCategoryTree {
  rows: Pick<Category, 'id' | 'parentId' | 'isActive' | 'path' | 'kind'>[];
  live: Set<string>;
}

function toNode(row: Category, images: PublicImages): CategoryNode {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    path: row.path,
    depth: row.depth,
    position: row.position,
    kind: row.kind as CategoryKind,
    leadFormKey: row.leadFormKey,
    parentId: row.parentId,
    isActive: row.isActive,
    showInMenu: row.showInMenu,
    menuColumn: row.menuColumn,
    isFeatured: row.isFeatured,
    shortDescription: row.shortDescription,
    iconMediaId: row.iconMediaId,
    iconMedia: images.get(row.iconMediaId, PUBLIC_IMAGE_RENDITIONS.treeTile),
    productCountCache: row.productCountCache,
    // Until the first refresh after the column arrived, the direct count stands in (BC-12).
    listingCount: row.listingCountCache ?? row.productCountCache,
    children: [],
  };
}

function nest(rows: Category[], images: PublicImages): CategoryNode[] {
  const nodes = new Map<string, CategoryNode>();
  for (const row of rows) nodes.set(row.id, toNode(row, images));

  const roots: CategoryNode[] = [];
  for (const row of rows) {
    const node = nodes.get(row.id)!;
    const parent = row.parentId ? nodes.get(row.parentId) : undefined;
    if (parent) parent.children.push(node);
    // A child whose parent was filtered out is not a new root: it disappears with its parent.
    else if (row.parentId === null) roots.push(node);
  }

  const sort = (list: CategoryNode[]): CategoryNode[] => {
    list.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
    for (const node of list) sort(node.children);
    return list;
  };

  return sort(roots);
}

export const categoryService = {
  /**
   * Every category the storefront may show (see liveCategoryIds). One small query, read fresh:
   * callers sit behind their own caches, which every category write drops.
   */
  async liveIds(): Promise<Set<string>> {
    return liveCategoryIds(await categoryRepository.findLiveness());
  },

  /** `liveIds` with the rows it was judged on, for a caller that also needs subtrees (A-349). */
  async liveTree(): Promise<LiveCategoryTree> {
    const rows = await categoryRepository.findLiveness();
    return { rows, live: liveCategoryIds(rows) };
  },

  /** R9 — the storefront's whole category navigation comes from here, never from code. */
  async getTree(query: CategoryTreeQuery): Promise<CategoryNode[]> {
    const key = `${TREE_CACHE_PREFIX}${query.depth ?? 'all'}:${query.includeInactive}`;

    // Without inactive rows, nest() drops every node below an inactive or deleted one.
    return cache.wrap(key, TTL_SECONDS, async () => {
      const rows = await categoryRepository.findAllForTree({
        includeInactive: query.includeInactive,
        ...(query.depth === undefined ? {} : { maxDepth: query.depth - 1 }),
      });
      const images = await publicImageService.load([
        { ids: rows.map((row) => row.iconMediaId), labels: PUBLIC_IMAGE_RENDITIONS.treeTile },
      ]);
      return nest(rows, images);
    });
  },

  /**
   * `resolveMedia: false` leaves every image null for a caller that resolves its own renditions
   * (the landing page), so the statement is not paid twice.
   */
  async getBySlug(
    slug: string,
    options: { includeInactive?: boolean; resolveMedia?: boolean } = {},
  ): Promise<CategoryDetail> {
    const { includeInactive = false, resolveMedia = true } = options;
    const category = await categoryRepository.findBySlug(slug, includeInactive);
    if (!category) throw AppError.notFound(`Category "${slug}" not found`, { slug });

    const lineageSlugs = categoryPathService.ancestorSlugs(category.path);
    const [lineage, children, attributes] = await Promise.all([
      categoryRepository.findManyBySlugs(lineageSlugs),
      categoryRepository.findChildren(category.id, includeInactive),
      categoryAttributeService.resolveForCategory(category.id),
    ]);

    // Under an inactive or deleted ancestor the category is not on the storefront at all.
    const byLineage = new Map(lineage.map((row) => [row.slug, row]));
    const hidden = lineageSlugs.some((lineageSlug) => {
      const row = byLineage.get(lineageSlug);
      return !row || !row.isActive;
    });
    if (!includeInactive && hidden) {
      throw AppError.notFound(`Category "${slug}" not found`, { slug });
    }

    const bySlug = new Map(lineage.map((row) => [row.slug, row]));
    const breadcrumbs: CategoryBreadcrumbDto[] = lineageSlugs.flatMap((lineageSlug) => {
      const row = bySlug.get(lineageSlug);
      return row ? [{ id: row.id, name: row.name, slug: row.slug, depth: row.depth }] : [];
    });

    const images = resolveMedia
      ? await publicImageService.load([
          {
            ids: [category, ...children].map((row) => row.iconMediaId),
            labels: PUBLIC_IMAGE_RENDITIONS.treeTile,
          },
          {
            ids: [category.bannerMediaId, category.mobileBannerMediaId],
            labels: PUBLIC_IMAGE_RENDITIONS.banner,
          },
        ])
      : publicImageService.none;

    return {
      ...toNode(category, images),
      children: children.map((child) => toNode(child, images)),
      description: category.description,
      bannerMediaId: category.bannerMediaId,
      mobileBannerMediaId: category.mobileBannerMediaId,
      bannerMedia: images.get(category.bannerMediaId, PUBLIC_IMAGE_RENDITIONS.banner),
      mobileBannerMedia: images.get(category.mobileBannerMediaId, PUBLIC_IMAGE_RENDITIONS.banner),
      seoTitle: category.seoTitle,
      seoDescription: category.seoDescription,
      seoKeywords: category.seoKeywords,
      breadcrumbs,
      attributes,
    };
  },

  /**
   * Refreshes `Category.productCountCache`: what each category's own listing can show. A product
   * counts towards every category it is linked to, including its "All X" parent; a rule category
   * (New Arrivals, Special Collection, Make Your Own) also counts the parent's products with its
   * fact, judged by the listing SQL itself. The seed and the listing reconciler call this.
   *
   * In the same pass, `listingCountCache` (BC-12): the distinct products the category's own
   * listing shows with no filter - itself and its live descendants, the listing's visibility,
   * schedule and out-of-stock rules - so it equals that listing's `totalCount` by construction.
   * One grouped statement for every plain category, one summary per rule category (reused when
   * it is the same filter as its productCountCache). Never per request.
   */
  async recomputeProductCounts(now = new Date()): Promise<number> {
    const [counts, categories, settings] = await Promise.all([
      productRepository.countByCategory(),
      categoryRepository.findAllForTree({ includeInactive: true }),
      settingsService.read(),
    ]);
    const merchandising = merchandisingAt(settings, now);

    const totals = new Map(counts.map((row) => [row.categoryId, row.total]));
    const live = liveCategoryIds(categories);
    const liveSubtree = (path: string): string[] => liveSubtreeIds(categories, live, path);

    const listingBase: ListingFilter = {
      now,
      newArrivalSince: merchandising.newArrivalSince,
      visibilities: BROWSE_VISIBILITIES,
      categoryIds: [],
      collectionId: null,
      brandIds: [],
      attributeValues: [],
      inStockOnly: false,
      hideOutOfStock: !settings.showOutOfStock,
      onSale: false,
    };
    const listing = new Map<string, number>();

    for (const category of categories) {
      if (!isRuleCategoryKind(category.kind) || !live.has(category.id)) continue;

      const parentPath = category.path.split('/').slice(0, -1).join('/');
      const parentCategoryIds = parentPath ? liveSubtree(parentPath) : null;
      const categoryRule = { kind: category.kind, parentCategoryIds };

      const summary = await listingRepository.summary({
        ...listingBase,
        categoryIds: [category.id],
        categoryRule,
        hideOutOfStock: false,
      });
      totals.set(category.id, summary.total);

      // The listing's own filter: the live subtree and the out-of-stock policy.
      const subtree = liveSubtree(category.path);
      const sameFilter = subtree.length === 1 && settings.showOutOfStock;
      listing.set(
        category.id,
        sameFilter
          ? summary.total
          : (
              await listingRepository.summary({
                ...listingBase,
                categoryIds: subtree,
                categoryRule,
              })
            ).total,
      );
    }

    const plain = categories.filter((row) => live.has(row.id) && !isRuleCategoryKind(row.kind));
    const grouped = await listingRepository.countByScope(
      listingBase,
      plain.map((row) => ({ scopeId: row.id, categoryIds: liveSubtree(row.path) })),
    );
    for (const row of plain) listing.set(row.id, grouped.get(row.id) ?? 0);

    let updated = 0;

    for (const category of categories) {
      const next = {
        productCountCache: totals.get(category.id) ?? 0,
        listingCountCache: listing.get(category.id) ?? 0,
      };
      if (
        next.productCountCache !== category.productCountCache ||
        next.listingCountCache !== category.listingCountCache
      ) {
        await categoryRepository.updateCounts(category.id, next);
        updated += 1;
      }
    }

    return updated;
  },
};
