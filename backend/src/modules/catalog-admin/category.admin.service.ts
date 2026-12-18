import type { Category } from '@prisma/client';

import type { DeleteStrategy } from '@shared/enums';
import type {
  CategoryCreateInput,
  CategoryListQuery,
  CategoryMoveInput,
  CategoryUpdateInput,
  ReorderInput,
} from '@shared/schemas/catalogAdmin';
import type { ListQuery } from '@shared/schemas/common';
import type {
  AdminCategoryDto,
  AdminCategoryProductDto,
  CategoryDeleteImpactDto,
} from '@shared/types/catalogAdmin';

import { prisma } from '../../config/prisma';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx } from '../../events/outbox';
import { categoryRepository } from '../../repositories/category.repository';
import type { PageResult } from '../../repositories/helpers';
import { updateVersioned } from '../../repositories/versioned';
import { writeGuardRepository } from '../../repositories/writeGuard.repository';
import { categoryPathService } from '../../services/categoryPath.service';
import { AppError } from '../../utils/AppError';
import { ensureUniqueSlug, slugify } from '../../utils/slug';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { mediaUsageService } from '../media/media-usage.service';

import { catalogCacheService } from './catalogCache.service';
import { publicationOf } from './product.admin.service';
import { slugRedirectService } from './slugRedirect.service';

/**
 * Admin category CRUD. Tree mechanics (path, depth, cycle guard) stay in categoryPathService —
 * this service owns the business rules around them.
 */

const MEDIA_FIELDS = [
  ['iconMediaId', 'CATEGORY_ICON'],
  ['bannerMediaId', 'CATEGORY_BANNER'],
  ['mobileBannerMediaId', 'CATEGORY_MOBILE_BANNER'],
] as const;

export async function toAdminDto(category: Category): Promise<AdminCategoryDto> {
  return {
    id: category.id,
    name: category.name,
    slug: category.slug,
    parentId: category.parentId,
    path: category.path,
    depth: category.depth,
    position: category.position,
    kind: category.kind,
    isActive: category.isActive,
    showInMenu: category.showInMenu,
    menuColumn: category.menuColumn,
    isFeatured: category.isFeatured,
    leadFormKey: category.leadFormKey,
    shortDescription: category.shortDescription,
    description: category.description,
    iconMediaId: category.iconMediaId,
    bannerMediaId: category.bannerMediaId,
    mobileBannerMediaId: category.mobileBannerMediaId,
    seoTitle: category.seoTitle,
    seoDescription: category.seoDescription,
    seoKeywords: category.seoKeywords,
    deleteStrategyNote: category.deleteStrategyNote,
    productCountCache: category.productCountCache,
    // Until the first refresh after the column arrived, the direct count stands in (BC-12).
    listingCount: category.listingCountCache ?? category.productCountCache,
    childCount: await categoryRepository.countChildren(category.id),
    version: category.version,
    createdAt: category.createdAt.toISOString(),
    updatedAt: category.updatedAt.toISOString(),
    deletedAt: category.deletedAt?.toISOString() ?? null,
  };
}

function dtoSync(category: Category, childCount: number): AdminCategoryDto {
  return {
    id: category.id,
    name: category.name,
    slug: category.slug,
    parentId: category.parentId,
    path: category.path,
    depth: category.depth,
    position: category.position,
    kind: category.kind,
    isActive: category.isActive,
    showInMenu: category.showInMenu,
    menuColumn: category.menuColumn,
    isFeatured: category.isFeatured,
    leadFormKey: category.leadFormKey,
    shortDescription: category.shortDescription,
    description: category.description,
    iconMediaId: category.iconMediaId,
    bannerMediaId: category.bannerMediaId,
    mobileBannerMediaId: category.mobileBannerMediaId,
    seoTitle: category.seoTitle,
    seoDescription: category.seoDescription,
    seoKeywords: category.seoKeywords,
    deleteStrategyNote: category.deleteStrategyNote,
    productCountCache: category.productCountCache,
    listingCount: category.listingCountCache ?? category.productCountCache,
    childCount,
    version: category.version,
    createdAt: category.createdAt.toISOString(),
    updatedAt: category.updatedAt.toISOString(),
    deletedAt: category.deletedAt?.toISOString() ?? null,
  };
}

async function loadOrThrow(id: string, includeDeleted = false): Promise<Category> {
  const category = await categoryRepository.findByIdForAdmin(id, includeDeleted);
  if (!category) throw AppError.notFound('Category not found', { id });
  return category;
}

async function syncMediaUsage(category: Category, previous?: Category): Promise<void> {
  for (const [field, usageType] of MEDIA_FIELDS) {
    const next = category[field];
    const before = previous?.[field] ?? null;
    if (next === before) continue;

    if (before) {
      await mediaUsageService.detach({
        mediaId: before,
        usageType,
        entityId: category.id,
        field,
      });
    }
    if (next) {
      await mediaUsageService.attach({ mediaId: next, usageType, entityId: category.id, field });
    }
  }
}

export const categoryAdminService = {
  toAdminDto,

  async list(query: CategoryListQuery): Promise<PageResult<AdminCategoryDto>> {
    const page = await categoryRepository.listForAdmin(query);
    const counts = await prisma.category.groupBy({
      by: ['parentId'],
      where: { deletedAt: null, parentId: { in: page.items.map((item) => item.id) } },
      _count: { _all: true },
    });
    const byParent = new Map(counts.map((row) => [row.parentId, row._count._all]));

    return {
      ...page,
      items: page.items.map((item) => dtoSync(item, byParent.get(item.id) ?? 0)),
    };
  },

  /** The whole tree, inactive rows included, assembled in one query. */
  async tree(includeDeleted = false): Promise<AdminCategoryDto[]> {
    const rows = await categoryRepository.findAllForAdminTree(includeDeleted);
    const childCounts = new Map<string, number>();
    for (const row of rows) {
      if (!row.parentId) continue;
      childCounts.set(row.parentId, (childCounts.get(row.parentId) ?? 0) + 1);
    }
    return rows.map((row) => dtoSync(row, childCounts.get(row.id) ?? 0));
  },

  async get(id: string): Promise<AdminCategoryDto> {
    return toAdminDto(await loadOrThrow(id, true));
  },

  async create(
    input: CategoryCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminCategoryDto> {
    if (input.parentId) await loadOrThrow(input.parentId);

    const base = input.slug ? slugify(input.slug) : slugify(input.name);
    const slug = await ensureUniqueSlug(categoryRepository, base);
    await slugRedirectService.assertSlugFree('CATEGORY', slug, null);

    const position =
      input.position ?? (await categoryRepository.nextPosition(input.parentId ?? null));

    // A-129: the node and what it announces commit together. A brand-new node has no products, so
    // no product document mentions it yet. A-278: a node under a parent takes the tree's guard and
    // reads its parent's path inside it, so a move of the parent cannot leave it a stale path.
    const write = async (tx: OutboxTx) => {
      const parent = input.parentId ? await categoryRepository.findById(input.parentId, tx) : null;
      if (input.parentId && !parent) {
        throw AppError.notFound('Category not found', { id: input.parentId });
      }
      const path = categoryPathService.buildPath(parent?.path ?? null, slug);
      const depth = categoryPathService.depthFor(parent?.depth ?? null);
      categoryPathService.assertDepthWithinCap(depth, slug);

      const row = await categoryRepository.create(
        {
          name: input.name,
          slug,
          parentId: parent?.id ?? null,
          path,
          depth,
          position,
          kind: input.kind,
          isActive: input.isActive,
          showInMenu: input.showInMenu,
          menuColumn: input.menuColumn ?? null,
          isFeatured: input.isFeatured,
          leadFormKey: input.leadFormKey ?? null,
          shortDescription: input.shortDescription ?? null,
          description: input.description ?? null,
          iconMediaId: input.iconMediaId ?? null,
          bannerMediaId: input.bannerMediaId ?? null,
          mobileBannerMediaId: input.mobileBannerMediaId ?? null,
          deleteStrategyNote: input.deleteStrategyNote ?? null,
          seoTitle: input.seoTitle ?? null,
          seoDescription: input.seoDescription ?? null,
          seoKeywords: input.seoKeywords ?? null,
        },
        tx,
      );
      // A-128: the node commits with its audit row.
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'Category',
        entityId: row.id,
        entityLabel: row.name,
        actor,
        meta: { slug: row.slug, path: row.path },
      });
      await catalogOutbox.category(tx, { type: 'Category', id: row.id }, 'tree', []);
      return row;
    };
    const created = input.parentId
      ? await writeGuardRepository.withGuard('category', write)
      : await runInTransaction(write);

    await syncMediaUsage(created);
    await catalogCacheService.invalidateCategoryTree();

    return toAdminDto(created);
  },

  async update(
    id: string,
    input: CategoryUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminCategoryDto> {
    const existing = await loadOrThrow(id, true);
    const { version, slug: requestedSlug, parentId: _ignored, ...rest } = input;

    let slug = existing.slug;
    if (requestedSlug !== undefined || rest.name !== undefined) {
      const base = requestedSlug ? slugify(requestedSlug) : existing.slug;
      if (base !== existing.slug) {
        slug = await ensureUniqueSlug(categoryRepository, base, id);
        await slugRedirectService.assertSlugFree('CATEGORY', slug, id);
      }
    }

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }

    // A service line takes enquiries, not products: it cannot become one while it holds some.
    if (rest.kind === 'SERVICE' && existing.kind !== 'SERVICE') {
      const products = await prisma.productCategory.count({
        where: { categoryId: id, product: { deletedAt: null } },
      });
      if (products > 0) {
        throw new AppError(
          409,
          'CATEGORY_HAS_PRODUCTS',
          'Move its products elsewhere before making this a service category',
          { id, products, field: 'kind' },
        );
      }
    }

    const slugChanged = slug !== existing.slug;
    if (slugChanged) data.slug = slug;

    // The node, its redirect, its subtree's paths and the announcement commit together (A-129).
    // A-278: a new slug rewrites the paths below it, under the tree's guard, from the tree as the
    // last move or rename left it (the node's own path included).
    const write = async (tx: OutboxTx) => {
      // A-128: the node as this transaction found it (its version makes it the state replaced).
      const before = await tx.category.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.category, 'Category', id, version, data);
      if (slugChanged) {
        await slugRedirectService.recordSlugChange('CATEGORY', id, existing.slug, slug, tx);
        await categoryPathService.recomputeSubtree(id, tx);
      }
      const after = await tx.category.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Category',
        entityId: id,
        entityLabel: after.name,
        actor,
        changes: auditService.recordChanges(before, after),
      });
      await catalogOutbox.category(tx, { type: 'Category', id }, 'detail', [id]);
    };
    if (slugChanged) await writeGuardRepository.withGuard('category', write);
    else await runInTransaction(write);

    const updated = await loadOrThrow(id, true);
    await syncMediaUsage(updated, existing);
    await catalogCacheService.invalidateCategory();

    return toAdminDto(updated);
  },

  /**
   * Re-parents a node and recomputes the whole subtree's path/depth in one transaction. A-278: under
   * the tree's guard, and every check (the parent, a cycle, the depth of the deepest descendant)
   * reads the tree inside it, so two moves at once cannot both pass on what the other has not
   * committed (A under B beside B under A): the second sees the first and is refused.
   */
  async move(
    id: string,
    input: CategoryMoveInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminCategoryDto> {
    await loadOrThrow(id);

    if (input.parentId === id) {
      throw AppError.conflict('A category cannot be its own parent', { id, field: 'parentId' });
    }
    if (input.parentId) await loadOrThrow(input.parentId);

    await writeGuardRepository.withGuard('category', async (tx) => {
      const existing = await categoryRepository.findById(id, tx);
      if (!existing) throw AppError.notFound('Category not found', { id });
      const parent = input.parentId ? await categoryRepository.findById(input.parentId, tx) : null;
      if (input.parentId && !parent) {
        throw AppError.notFound('Category not found', { id: input.parentId });
      }
      await categoryPathService.assertNoCycle(id, input.parentId, tx);

      const newPath = categoryPathService.buildPath(parent?.path ?? null, existing.slug);
      const newDepth = categoryPathService.depthFor(parent?.depth ?? null);
      categoryPathService.assertDepthWithinCap(newDepth, existing.slug);

      const deepest = await tx.category.findFirst({
        where: { path: { startsWith: `${existing.path}/` }, deletedAt: null },
        orderBy: { depth: 'desc' },
        select: { depth: true, slug: true },
      });
      if (deepest) {
        const shift = newDepth - existing.depth;
        categoryPathService.assertDepthWithinCap(deepest.depth + shift, deepest.slug);
      }

      const position =
        input.position ?? (await categoryRepository.nextPosition(input.parentId ?? null, tx));

      await updateVersioned(tx.category, 'Category', id, input.version, {
        parentId: input.parentId,
        position,
        path: newPath,
        depth: newDepth,
      });
      await categoryPathService.recomputeSubtree(id, tx);
      // A-128: the move commits with its audit row (where the node was, where it is now).
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Category',
        entityId: id,
        entityLabel: existing.name,
        severity: 'NOTICE',
        actor,
        changes: auditService.diff(
          {
            parentId: existing.parentId,
            path: existing.path,
            depth: existing.depth,
            position: existing.position,
          },
          { parentId: input.parentId ?? null, path: newPath, depth: newDepth, position },
        ),
        meta: { from: existing.path, to: newPath, parentId: input.parentId ?? null },
      });
      // A new parent: the moved subtree's documents are the worker's to rebuild (S7).
      await catalogOutbox.category(tx, { type: 'Category', id }, 'tree', [id], { moved: true });
    });
    await catalogCacheService.invalidateCategoryTree();

    return toAdminDto(await loadOrThrow(id));
  },

  /** A-128: each category it moves commits with its own audit row (its position, before and after). */
  async reorder(input: ReorderInput, actor: StatusActor = SYSTEM_ACTOR): Promise<number> {
    await runInTransaction(async (tx) => {
      const ids = input.items.map((item) => item.id);
      const before = new Map(
        (await tx.category.findMany({ where: { id: { in: ids } } })).map((row) => [row.id, row]),
      );
      for (const item of input.items) {
        await tx.category.update({ where: { id: item.id }, data: { position: item.position } });
        const row = before.get(item.id);
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'Category',
          entityId: item.id,
          entityLabel: row?.name ?? null,
          actor,
          changes: auditService.diff(
            { position: row?.position ?? null },
            { position: item.position },
          ),
          meta: { reordered: input.items.length },
        });
      }
      await catalogOutbox.category(tx, { type: 'Category', id: 'reorder' }, 'tree', []);
    });
    await catalogCacheService.invalidateCategoryTree();
    return input.items.length;
  },

  /** The category's own products in the order its CURATED storefront listing shows them. */
  async listProducts(id: string, query: ListQuery): Promise<PageResult<AdminCategoryProductDto>> {
    await loadOrThrow(id, true);
    const page = await categoryRepository.listProductLinks(id, query);
    return {
      ...page,
      items: page.items.map((link) => ({
        productId: link.productId,
        sku: link.product.sku,
        name: link.product.name,
        slug: link.product.slug,
        status: link.product.status,
        visibility: link.product.visibility,
        publication: publicationOf(link.product),
        isPrimary: link.isPrimary,
        position: link.position,
      })),
    };
  },

  /** Positions inside one category's curated order. Every product must already be linked. */
  async reorderProducts(
    id: string,
    input: ReorderInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<number> {
    const category = await loadOrThrow(id);

    const productIds = input.items.map((item) => item.id);
    const repeated = productIds.filter(
      (productId, index) => productIds.indexOf(productId) !== index,
    );
    if (repeated.length > 0) {
      throw AppError.validation('A product may appear only once', {
        productIds: repeated,
        field: `items.${productIds.findIndex((productId, index) => productIds.indexOf(productId) !== index)}.id`,
      });
    }

    const linked = await categoryRepository.findLinkedProductIds(id, productIds);
    const missing = productIds.filter((productId) => !linked.has(productId));
    if (missing.length > 0) {
      throw AppError.validation('These products are not in this category', {
        productIds: missing,
        field: `items.${productIds.indexOf(missing[0]!)}.id`,
      });
    }

    // A-128: the curated order and its audit row (the category's) commit together.
    await runInTransaction(async (tx) => {
      await categoryRepository.setProductPositions(id, input.items, tx);
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Category',
        entityId: id,
        entityLabel: category.name,
        actor,
        meta: { reorderedProducts: input.items.length, productIds },
      });
    });
    await catalogCacheService.invalidateCategoryMerchandising();
    return input.items.length;
  },

  /** A-128: each category it switches on or off commits with its own audit row. */
  async bulkSetActive(
    ids: string[],
    isActive: boolean,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<number> {
    const { count } = await runInTransaction(async (tx) => {
      const before = await tx.category.findMany({ where: { id: { in: ids } } });
      const result = await categoryRepository.setActive(ids, isActive, tx);
      for (const row of before) {
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'Category',
          entityId: row.id,
          entityLabel: row.name,
          severity: 'WARNING',
          actor,
          changes: auditService.diff({ isActive: row.isActive }, { isActive }),
          meta: { bulk: isActive ? 'ACTIVATE' : 'DEACTIVATE', requested: ids.length },
        });
      }
      await catalogOutbox.category(tx, { type: 'Category', id: ids[0] ?? 'bulk' }, 'tree', ids);
      return result;
    });
    await catalogCacheService.invalidateCategoryTree();
    return count;
  },

  /** What a delete would touch — the UI shows this before asking for confirmation. */
  async deleteImpact(id: string, strategy: DeleteStrategy): Promise<CategoryDeleteImpactDto> {
    const category = await loadOrThrow(id);

    const [directChildren, descendants, directProducts, descendantProducts] = await Promise.all([
      categoryRepository.countChildren(id),
      categoryRepository.countDescendants(category.path),
      categoryRepository.countProducts(id),
      categoryRepository.countProductsInSubtree(category.path),
    ]);

    let blockReason: string | null = null;

    if (strategy === 'BLOCK' && (directChildren > 0 || directProducts > 0)) {
      blockReason = 'The category still has children or products';
    }
    if (strategy === 'REASSIGN_CHILDREN' && directProducts > 0) {
      blockReason = 'The category still has products of its own';
    }
    if (category.kind === 'ALL' && category.parentId) {
      const siblingProducts = await categoryRepository.countProductsInSubtree(
        category.path.split('/').slice(0, -1).join('/'),
      );
      if (siblingProducts > directProducts) {
        blockReason = 'An "All" category cannot be removed while its parent still has products';
      }
    }

    return {
      categoryId: id,
      strategy,
      directChildren,
      descendants,
      directProducts,
      descendantProducts,
      blocked: blockReason !== null,
      blockReason,
    };
  },

  /**
   * BLOCK              refuse while anything depends on it (default)
   * SOFT               soft-delete just this node; anything still under it becomes unreachable
   *                    with it (a missing ancestor is a hidden one) until the node is restored
   * REASSIGN_CHILDREN  children move up to the parent, then this node is soft-deleted
   * CASCADE_SOFT       the whole subtree is soft-deleted in one transaction
   */
  async remove(
    id: string,
    strategy: DeleteStrategy,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<{ deleted: number }> {
    await loadOrThrow(id);
    const impact = await this.deleteImpact(id, strategy);

    if (impact.blocked) {
      throw new AppError(
        409,
        'CATEGORY_IN_USE',
        impact.blockReason ?? 'Category is in use',
        impact,
      );
    }

    // The re-parenting, the deletes, the paths and the announcement commit together (A-129).
    // A-278: under the tree's guard, reading the node, its children and its subtree inside it, so
    // a move into the branch or of the node's parent beside the delete cannot leave a stale path or
    // a live node under a deleted one.
    const ids = await writeGuardRepository.withGuard('category', async (tx) => {
      const node = await categoryRepository.findById(id, tx);
      if (!node) throw AppError.notFound('Category not found', { id });
      const children =
        strategy === 'REASSIGN_CHILDREN' ? await categoryRepository.findChildren(id, true, tx) : [];
      const descendants =
        strategy === 'CASCADE_SOFT' ? await categoryRepository.findDescendants(node.path, tx) : [];
      const removed = [id, ...descendants.map((row) => row.id)];

      if (strategy === 'REASSIGN_CHILDREN') {
        await categoryRepository.reparentChildren(id, node.parentId, tx);
      }

      await categoryRepository.softDelete(removed, tx);

      if (strategy === 'REASSIGN_CHILDREN') {
        // Children of a removed ROOT become roots themselves: each subtree's path starts over.
        if (node.parentId) {
          await categoryPathService.recomputeSubtree(node.parentId, tx);
        } else {
          for (const child of children) await categoryPathService.recomputeSubtree(child.id, tx);
        }
      }

      // A-128: every node the delete removes or moves commits with its own audit row.
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'Category',
        entityId: id,
        entityLabel: node.name,
        severity: 'WARNING',
        actor,
        meta: {
          strategy,
          deleted: removed.length,
          reassignedChildren: children.map((child) => child.id),
        },
      });
      for (const descendant of descendants) {
        await auditService.recordActionIn(tx, {
          action: 'DELETE',
          entity: 'Category',
          entityId: descendant.id,
          entityLabel: descendant.name,
          severity: 'WARNING',
          actor,
          meta: { strategy, deletedWith: id },
        });
      }
      for (const child of children) {
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'Category',
          entityId: child.id,
          entityLabel: child.name,
          severity: 'NOTICE',
          actor,
          changes: auditService.diff({ parentId: id }, { parentId: node.parentId }),
          meta: { strategy, parentDeleted: id },
        });
      }

      // Children given a new parent are a move, the worker's to re-index (S7).
      await catalogOutbox.category(
        tx,
        { type: 'Category', id },
        'tree',
        [...removed, ...children.map((child) => child.id)],
        { moved: children.length > 0 },
      );
      return removed;
    });

    await catalogCacheService.invalidateCategoryTree();
    return { deleted: ids.length };
  },

  async restore(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<AdminCategoryDto> {
    const category = await categoryRepository.findByIdForAdmin(id, true);
    if (!category) throw AppError.notFound('Category not found', { id });

    // Restoring under a deleted parent would leave a live node hanging off a dead branch.
    if (category.deletedAt && category.parentId) {
      const parent = await categoryRepository.findByIdForAdmin(category.parentId, true);
      if (!parent || parent.deletedAt) {
        throw new AppError(409, 'CATEGORY_PARENT_DELETED', 'Restore the parent category first', {
          id,
          parentId: category.parentId,
        });
      }
    }

    const restored = await runInTransaction(async (tx) => {
      const row = await categoryRepository.restore(id, tx);
      await auditService.recordActionIn(tx, {
        action: 'RESTORE',
        entity: 'Category',
        entityId: id,
        entityLabel: row.name,
        actor,
      });
      await catalogOutbox.category(tx, { type: 'Category', id }, 'tree', [id]);
      return row;
    });
    await catalogCacheService.invalidateCategoryTree();
    return toAdminDto(restored);
  },
};
