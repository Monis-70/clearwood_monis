import type { Category, Prisma } from '@prisma/client';

import type { CategoryListQuery } from '@shared/schemas/catalogAdmin';
import type { ListQuery } from '@shared/schemas/common';

import { prisma } from '../config/prisma';

import { notDeleted, orderBy, pageResult, skipTake, type PageResult } from './helpers';

const SORTABLE = ['name', 'slug', 'position', 'depth', 'createdAt', 'updatedAt'] as const;
const LINK_SORTABLE = ['position', 'createdAt'] as const;

export type AdminCategoryQuery = CategoryListQuery;

export interface CategoryFilter {
  includeInactive?: boolean;
  maxDepth?: number;
  parentId?: string | null;
}

function where(filter: CategoryFilter = {}): Prisma.CategoryWhereInput {
  return {
    ...notDeleted,
    ...(filter.includeInactive ? {} : { isActive: true }),
    ...(filter.maxDepth === undefined ? {} : { depth: { lte: filter.maxDepth } }),
    ...(filter.parentId === undefined ? {} : { parentId: filter.parentId }),
  };
}

/** The nodes and every descendant of them, through the materialised path (none: matches none). */
async function subtreesOf(
  ids: string[],
  client: Prisma.TransactionClient,
): Promise<Prisma.CategoryWhereInput> {
  const roots = await client.category.findMany({
    where: { id: { in: ids } },
    select: { path: true },
  });
  return {
    OR: roots.flatMap(({ path }) => [{ path }, { path: { startsWith: `${path}/` } }]),
  };
}

/** R1 — the only layer allowed to talk to Prisma. */
export const categoryRepository = {
  findById(id: string, client: Prisma.TransactionClient = prisma): Promise<Category | null> {
    return client.category.findFirst({ where: { id, ...notDeleted } });
  },

  findBySlug(slug: string, includeInactive = false): Promise<Category | null> {
    return prisma.category.findFirst({
      where: { slug, ...notDeleted, ...(includeInactive ? {} : { isActive: true }) },
    });
  },

  findManyBySlugs(slugs: string[]): Promise<Category[]> {
    return prisma.category.findMany({ where: { slug: { in: slugs }, ...notDeleted } });
  },

  /**
   * Just enough of every live-or-not row to work out which categories the storefront shows, and
   * (A-349) what each one's own listing is scoped to: its path and its kind.
   */
  findLiveness(): Promise<Pick<Category, 'id' | 'parentId' | 'isActive' | 'path' | 'kind'>[]> {
    return prisma.category.findMany({
      where: notDeleted,
      select: { id: true, parentId: true, isActive: true, path: true, kind: true },
    });
  },

  /** BC-6: one sitemap page of the given (live) categories, in slug order. */
  findForSitemap(ids: string[], skip: number, take: number) {
    return prisma.category.findMany({
      where: { id: { in: ids }, ...notDeleted },
      select: { slug: true, updatedAt: true },
      orderBy: { slug: 'asc' },
      skip,
      take,
    });
  },

  /** Flat, ordered list used to assemble the tree in one query (no N+1). */
  findAllForTree(filter: CategoryFilter = {}): Promise<Category[]> {
    return prisma.category.findMany({
      where: where(filter),
      orderBy: [{ depth: 'asc' }, { position: 'asc' }, { name: 'asc' }],
    });
  },

  findChildren(
    parentId: string,
    includeInactive = false,
    client: Prisma.TransactionClient = prisma,
  ): Promise<Category[]> {
    return client.category.findMany({
      where: where({ parentId, includeInactive }),
      orderBy: [{ position: 'asc' }, { name: 'asc' }],
    });
  },

  /** Every descendant of a node, found through the materialised path. */
  findDescendants(path: string, client: Prisma.TransactionClient = prisma): Promise<Category[]> {
    return client.category.findMany({
      where: { path: { startsWith: `${path}/` }, ...notDeleted },
      orderBy: [{ depth: 'asc' }, { position: 'asc' }],
    });
  },

  async list(query: ListQuery, filter: CategoryFilter = {}): Promise<PageResult<Category>> {
    const args = { where: where(filter) };
    const [items, total] = await Promise.all([
      prisma.category.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, SORTABLE, [
          { depth: 'asc' },
          { position: 'asc' },
        ]),
      }),
      prisma.category.count(args),
    ]);
    return pageResult(items, total, query);
  },

  updatePathAndDepth(
    id: string,
    path: string,
    depth: number,
    client: Prisma.TransactionClient = prisma,
  ): Promise<Category> {
    return client.category.update({ where: { id }, data: { path, depth } });
  },

  /** Both refreshed counts at once (BC-12): what a category links directly, and what it lists. */
  updateCounts(
    id: string,
    counts: { productCountCache: number; listingCountCache: number },
  ): Promise<Category> {
    return prisma.category.update({ where: { id }, data: counts });
  },

  /** Any category whose listing count was never computed (a fresh column, a seed-made row). */
  async hasUncountedListing(): Promise<boolean> {
    const row = await prisma.category.findFirst({
      where: { listingCountCache: null, ...notDeleted },
      select: { id: true },
    });
    return row !== null;
  },

  /** A category's own product links in curated order (the storefront's CURATED sort). */
  async listProductLinks(categoryId: string, query: ListQuery) {
    const where = { categoryId, product: notDeleted };
    const [items, total] = await Promise.all([
      prisma.productCategory.findMany({
        where,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, LINK_SORTABLE, [{ position: 'asc' }]),
        select: {
          productId: true,
          isPrimary: true,
          position: true,
          product: {
            select: {
              sku: true,
              name: true,
              slug: true,
              status: true,
              visibility: true,
              publishedAt: true,
              deletedAt: true,
            },
          },
        },
      }),
      prisma.productCategory.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  async findLinkedProductIds(categoryId: string, productIds: string[]): Promise<Set<string>> {
    const rows = await prisma.productCategory.findMany({
      where: { categoryId, productId: { in: productIds } },
      select: { productId: true },
    });
    return new Set(rows.map((row) => row.productId));
  },

  async setProductPositions(
    categoryId: string,
    items: { id: string; position: number }[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    for (const item of items) {
      await tx.productCategory.updateMany({
        where: { categoryId, productId: item.id },
        data: { position: item.position },
      });
    }
  },

  async slugExists(slug: string, excludeId?: string): Promise<boolean> {
    const found = await prisma.category.findFirst({
      where: { slug, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    return found !== null;
  },

  count(filter: CategoryFilter = {}): Promise<number> {
    return prisma.category.count({ where: where(filter) });
  },

  /* ------------------------------------------------------- admin (Prompt 5) */

  /** Admin reads see inactive and (optionally) soft-deleted rows. */
  findByIdForAdmin(id: string, includeDeleted = false): Promise<Category | null> {
    return prisma.category.findFirst({
      where: { id, ...(includeDeleted ? {} : notDeleted) },
    });
  },

  async listForAdmin(query: AdminCategoryQuery): Promise<PageResult<Category>> {
    const args = {
      where: {
        ...(query.includeDeleted ? {} : notDeleted),
        ...(query.isActive === undefined ? {} : { isActive: query.isActive }),
        ...(query.parentId === undefined ? {} : { parentId: query.parentId }),
        ...(query.kind ? { kind: query.kind } : {}),
        ...(query.depth === undefined ? {} : { depth: query.depth }),
        ...(query.q
          ? { OR: [{ name: { contains: query.q } }, { slug: { contains: query.q } }] }
          : {}),
      } satisfies Prisma.CategoryWhereInput,
    };

    const [items, total] = await Promise.all([
      prisma.category.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, SORTABLE, [
          { depth: 'asc' },
          { position: 'asc' },
        ]),
      }),
      prisma.category.count(args),
    ]);
    return pageResult(items, total, query);
  },

  /** Every node of the tree including inactive ones, for the admin manager. */
  findAllForAdminTree(includeDeleted = false): Promise<Category[]> {
    return prisma.category.findMany({
      where: includeDeleted ? {} : notDeleted,
      orderBy: [{ depth: 'asc' }, { position: 'asc' }, { name: 'asc' }],
    });
  },

  create(
    data: Prisma.CategoryUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<Category> {
    return client.category.create({ data });
  },

  countChildren(parentId: string): Promise<number> {
    return prisma.category.count({ where: { parentId, ...notDeleted } });
  },

  countDescendants(path: string): Promise<number> {
    return prisma.category.count({ where: { path: { startsWith: `${path}/` }, ...notDeleted } });
  },

  /**
   * A-129 - how many categories the subtrees of these nodes hold, the nodes included (deleted ones
   * too): what decides whether re-indexing them is small enough for the API's fast path.
   */
  async countSubtrees(ids: string[], client: Prisma.TransactionClient = prisma): Promise<number> {
    if (ids.length === 0) return 0;
    return client.category.count({ where: await subtreesOf(ids, client) });
  },

  /**
   * A-129 - how many product links the subtrees of these nodes hold (a product linked twice counts
   * twice): an upper bound on the products a re-index of them rebuilds.
   */
  async countProductLinksInSubtrees(
    ids: string[],
    client: Prisma.TransactionClient = prisma,
  ): Promise<number> {
    if (ids.length === 0) return 0;
    return client.productCategory.count({ where: { category: await subtreesOf(ids, client) } });
  },

  countProducts(categoryId: string): Promise<number> {
    return prisma.productCategory.count({
      where: { categoryId, product: { ...notDeleted } },
    });
  },

  countProductsInSubtree(path: string): Promise<number> {
    return prisma.productCategory.count({
      where: {
        product: { ...notDeleted },
        category: { OR: [{ path }, { path: { startsWith: `${path}/` } }] },
      },
    });
  },

  async nextPosition(
    parentId: string | null,
    client: Prisma.TransactionClient = prisma,
  ): Promise<number> {
    const last = await client.category.findFirst({
      where: { parentId, ...notDeleted },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    return (last?.position ?? -1) + 1;
  },

  setPosition(id: string, position: number): Promise<Category> {
    return prisma.category.update({ where: { id }, data: { position } });
  },

  softDelete(ids: string[], client: Prisma.TransactionClient = prisma): Promise<{ count: number }> {
    return client.category.updateMany({
      where: { id: { in: ids } },
      data: { deletedAt: new Date(), isActive: false },
    });
  },

  restore(id: string, client: Prisma.TransactionClient = prisma): Promise<Category> {
    return client.category.update({ where: { id }, data: { deletedAt: null, isActive: true } });
  },

  hardDelete(id: string): Promise<Category> {
    return prisma.category.delete({ where: { id } });
  },

  setActive(
    ids: string[],
    isActive: boolean,
    client: Prisma.TransactionClient = prisma,
  ): Promise<{ count: number }> {
    return client.category.updateMany({ where: { id: { in: ids } }, data: { isActive } });
  },

  reparentChildren(
    fromParentId: string,
    toParentId: string | null,
    client: Prisma.TransactionClient = prisma,
  ): Promise<{ count: number }> {
    return client.category.updateMany({
      where: { parentId: fromParentId },
      data: { parentId: toParentId },
    });
  },
};
