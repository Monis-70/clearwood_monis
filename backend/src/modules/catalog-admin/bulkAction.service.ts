import type { Prisma } from '@prisma/client';

import type { BulkActionType, Permission } from '@shared/enums';
import type { BulkActionInput } from '@shared/schemas/catalogAdmin';
import type { BulkActionItemResultDto, BulkActionResultDto } from '@shared/types/catalogAdmin';

import { prisma } from '../../config/prisma';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx } from '../../events/outbox';
import { AppError } from '../../utils/AppError';
import { auditService, type StatusActor } from '../auth/audit.service';

import { catalogCacheService } from './catalogCache.service';
import { inventoryService } from './inventory.service';
import {
  assertPurchasableCategories,
  auditProduct,
  productAdminService,
} from './product.admin.service';

/**
 * One endpoint for "do this to these 40 products".
 *
 * Deliberately not all-or-nothing: each id is attempted independently and reported on, because a
 * single unpublishable product should not stop the other 39 from being deactivated. A-128: each
 * product's write commits with its own audit row (the staff member, the product's name, what
 * changed), so a product whose row cannot be written is reported failed and left as it was.
 */

const ACTION_PERMISSIONS: Record<BulkActionType, Permission> = {
  ACTIVATE: 'catalog.product.publish',
  DEACTIVATE: 'catalog.product.update',
  PUBLISH: 'catalog.product.publish',
  UNPUBLISH: 'catalog.product.publish',
  DELETE: 'catalog.product.delete',
  RESTORE: 'catalog.product.update',
  MOVE_CATEGORY: 'catalog.product.update',
  ADD_CATEGORY: 'catalog.product.update',
  REMOVE_CATEGORY: 'catalog.product.update',
  ASSIGN_COLLECTION: 'catalog.collection.update',
  SET_TAX_CLASS: 'pricing.tax.update',
  SET_BRAND: 'catalog.product.update',
  SET_MERCHANDISING: 'catalog.product.update',
  ADJUST_STOCK: 'catalog.inventory.update',
};

export function permissionFor(action: BulkActionType): Permission {
  return ACTION_PERMISSIONS[action];
}

/**
 * Actions written here rather than by a product service. A-129: each product's write announces it
 * in its own transaction (`bulk-<action>`); PUBLISH, UNPUBLISH, DELETE, RESTORE and ADJUST_STOCK go
 * through services that announce themselves.
 */
const DIRECT_PRODUCT_WRITES = new Set<BulkActionType>([
  'ACTIVATE',
  'DEACTIVATE',
  'MOVE_CATEGORY',
  'ADD_CATEGORY',
  'REMOVE_CATEGORY',
  'ASSIGN_COLLECTION',
  'SET_TAX_CLASS',
  'SET_BRAND',
  'SET_MERCHANDISING',
]);

/** What one product's write in a batch announces, with it. */
interface Announce {
  reason: string;
  /**
   * ASSIGN_COLLECTION: the collection, announced with each product it gains (an idempotent
   * re-index), so the last delivery reads the whole batch's membership.
   */
  collectionId: string | null;
}

async function announceIn(tx: OutboxTx, productId: string, announce: Announce): Promise<void> {
  await catalogOutbox.product(tx, productId, announce.reason);
  if (announce.collectionId) {
    await catalogOutbox.collection(tx, { type: 'Collection', id: announce.collectionId });
  }
}

/** The action's target is checked once, so 500 ids cannot produce 500 identical errors. */
async function assertTarget(input: BulkActionInput): Promise<void> {
  if (input.categoryId) {
    const category = await prisma.category.findFirst({
      where: { id: input.categoryId, deletedAt: null },
      select: { id: true, kind: true },
    });
    if (!category) {
      throw AppError.validation('Unknown category', {
        categoryId: input.categoryId,
        field: 'categoryId',
      });
    }
    // Refused once for the batch, not once per id (removing a stray link stays possible).
    if (input.action === 'ADD_CATEGORY' || input.action === 'MOVE_CATEGORY') {
      assertPurchasableCategories([category], () => 'categoryId');
    }
  }
  if (input.action === 'ASSIGN_COLLECTION' && input.collectionId) {
    const collection = await prisma.collection.findFirst({
      where: { id: input.collectionId, deletedAt: null },
      select: { type: true },
    });
    if (!collection) {
      throw AppError.validation('Unknown collection', {
        collectionId: input.collectionId,
        field: 'collectionId',
      });
    }
    if (collection.type !== 'MANUAL') {
      throw new AppError(
        409,
        'COLLECTION_NOT_MANUAL',
        'An automatic collection is defined by its rules, not by a product list',
        { collectionId: input.collectionId, type: collection.type, field: 'collectionId' },
      );
    }
  }
  if (input.action === 'SET_BRAND' && input.brandId) {
    const brand = await prisma.brand.findFirst({
      where: { id: input.brandId, deletedAt: null },
      select: { id: true },
    });
    if (!brand) {
      throw AppError.validation('Unknown brand', { brandId: input.brandId, field: 'brandId' });
    }
  }
  if (input.action === 'SET_TAX_CLASS' && input.taxClassId) {
    const taxClass = await prisma.taxClass.findFirst({
      where: { id: input.taxClassId, deletedAt: null },
      select: { id: true },
    });
    if (!taxClass) {
      throw AppError.validation('Unknown tax class', {
        taxClassId: input.taxClassId,
        field: 'taxClassId',
      });
    }
  }
}

export const bulkActionService = {
  permissionFor,

  async run(input: BulkActionInput, actor: StatusActor): Promise<BulkActionResultDto> {
    await assertTarget(input);
    const results: BulkActionItemResultDto[] = [];
    const announce: Announce = {
      reason: `bulk-${input.action.toLowerCase()}`,
      collectionId: input.action === 'ASSIGN_COLLECTION' ? (input.collectionId ?? null) : null,
    };

    for (const id of input.ids) {
      try {
        await applyOne(input, id, actor, announce);
        results.push({ id, ok: true, code: null, message: null });
      } catch (error) {
        results.push({
          id,
          ok: false,
          code: error instanceof AppError ? error.code : 'UNEXPECTED_ERROR',
          // Never echo a driver's message (it can carry SQL); AppErrors are written for people.
          message: error instanceof AppError ? error.message : 'The change could not be applied',
        });
      }
    }

    // One targeted drop for the batch: product and storefront payloads, not every cache.
    await catalogCacheService.invalidateProduct();
    if (input.action === 'ASSIGN_COLLECTION') await catalogCacheService.invalidateCollection();

    const succeeded = results.filter((result) => result.ok).length;

    return {
      action: input.action,
      requested: input.ids.length,
      succeeded,
      failed: results.length - succeeded,
      results,
    };
  },
};

/**
 * A-128 - one product's direct write (a field or two), its audit row and its announcement, in one
 * transaction: the product as the write found it and as it left it.
 */
async function writeProduct(
  id: string,
  data: Prisma.ProductUncheckedUpdateManyInput,
  actor: StatusActor,
  announce: Announce,
): Promise<void> {
  await runInTransaction(async (tx) => {
    const before = await tx.product.findFirst({ where: { id, deletedAt: null } });
    const { count } = await tx.product.updateMany({
      where: { id, deletedAt: null },
      data: { ...data, version: { increment: 1 } },
    });
    if (count === 0 || !before) throw AppError.notFound('Product not found', { id });
    const after = await tx.product.findUniqueOrThrow({ where: { id } });
    await auditProduct(tx, actor, {
      action: 'UPDATE',
      id,
      name: after.name,
      changes: auditService.recordChanges(before, after),
      meta: { bulk: announce.reason },
    });
    await announceIn(tx, id, announce);
  });
}

async function applyOne(
  input: BulkActionInput,
  id: string,
  actor: StatusActor,
  announce: Announce,
): Promise<void> {
  if (!DIRECT_PRODUCT_WRITES.has(input.action)) {
    await applyThroughService(input, id, actor);
    return;
  }

  switch (input.action) {
    case 'ACTIVATE': {
      await productAdminService.activate(id, announce.reason, actor);
      return;
    }

    case 'DEACTIVATE': {
      await writeProduct(id, { status: 'DRAFT' }, actor, announce);
      return;
    }

    case 'MOVE_CATEGORY': {
      await productAdminService.applyCategories(
        id,
        { primaryCategoryId: input.categoryId!, categoryIds: [] },
        announce.reason,
        actor,
      );
      await productAdminService.refreshCompleteness(id);
      return;
    }

    case 'ADD_CATEGORY': {
      const current = await productAdminService.currentCategories(id);
      await productAdminService.applyCategories(
        id,
        {
          primaryCategoryId: current.primaryCategoryId ?? input.categoryId!,
          categoryIds: [...current.categoryIds, input.categoryId!],
        },
        announce.reason,
        actor,
      );
      await productAdminService.refreshCompleteness(id);
      return;
    }

    case 'REMOVE_CATEGORY': {
      const current = await productAdminService.currentCategories(id);
      if (!current.categoryIds.includes(input.categoryId!)) return;
      if (current.primaryCategoryId === input.categoryId || !current.primaryCategoryId) {
        throw new AppError(
          409,
          'CATEGORY_IS_PRIMARY',
          'Choose another primary category before removing this one',
          { productId: id, categoryId: input.categoryId },
        );
      }
      await productAdminService.applyCategories(
        id,
        {
          primaryCategoryId: current.primaryCategoryId,
          categoryIds: current.categoryIds.filter((categoryId) => categoryId !== input.categoryId),
        },
        announce.reason,
        actor,
      );
      return;
    }

    case 'ASSIGN_COLLECTION': {
      const product = await prisma.product.findFirst({
        where: { id, deletedAt: null },
        select: { id: true, name: true },
      });
      if (!product) throw AppError.notFound('Product not found', { id });
      await runInTransaction(async (tx) => {
        await tx.collectionProduct.upsert({
          where: {
            collectionId_productId: { collectionId: input.collectionId!, productId: id },
          },
          update: {},
          create: { collectionId: input.collectionId!, productId: id },
        });
        await auditProduct(tx, actor, {
          action: 'UPDATE',
          id,
          name: product.name,
          meta: { bulk: announce.reason, collectionId: input.collectionId },
        });
        await announceIn(tx, id, announce);
      });
      return;
    }

    case 'SET_TAX_CLASS': {
      await writeProduct(id, { taxClassId: input.taxClassId! }, actor, announce);
      return;
    }

    case 'SET_BRAND': {
      await writeProduct(id, { brandId: input.brandId! }, actor, announce);
      return;
    }

    case 'SET_MERCHANDISING': {
      await productAdminService.applyMerchandising(
        id,
        input.merchandising!,
        announce.reason,
        actor,
      );
      return;
    }
  }
}

/** The actions whose service announces the write itself, and writes its audit row with it. */
async function applyThroughService(
  input: BulkActionInput,
  id: string,
  actor: StatusActor,
): Promise<void> {
  switch (input.action) {
    case 'PUBLISH': {
      await productAdminService.publish(id, {}, actor);
      return;
    }

    case 'UNPUBLISH': {
      await productAdminService.unpublish(id, actor);
      return;
    }

    case 'DELETE': {
      await productAdminService.softDelete(id, actor);
      return;
    }

    case 'RESTORE': {
      await productAdminService.restore(id, actor);
      return;
    }

    case 'ADJUST_STOCK': {
      // Here `id` is a variant id — stock does not exist at product level.
      await inventoryService.adjust(
        id,
        { delta: input.delta!, reason: input.reason ?? 'MANUAL_ADJUSTMENT', note: 'Bulk action' },
        { actorType: 'ADMIN', actorId: actor.actorId ?? null },
        actor,
      );
      return;
    }

    default:
      return;
  }
}
