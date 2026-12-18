import type { Prisma, ProductVariant } from '@prisma/client';

import type {
  VariantCreateInput,
  VariantListQuery,
  VariantUpdateInput,
  ReorderInput,
} from '@shared/schemas/catalogAdmin';
import type { AdminVariantDto } from '@shared/types/catalogAdmin';

import { prisma } from '../../config/prisma';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction } from '../../events/outbox';
import { orderBy, pageResult, skipTake, type PageResult } from '../../repositories/helpers';
import { productRepository } from '../../repositories/product.repository';
import { updateVersioned } from '../../repositories/versioned';
import { categoryAttributeService } from '../../services/categoryAttribute.service';
import { AppError } from '../../utils/AppError';
import { isUniqueViolation } from '../../utils/prismaErrors';
import { mark } from '../../utils/uniqueMark';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';

import { catalogCacheService } from './catalogCache.service';
import { inventoryService, stockStatusFor } from './inventory.service';
import { nextFreeVariantSku } from './product.admin.service';
import { combinationKeyOf, type OptionPair } from './variantOptions';

/** Variant CRUD. Stock is never written here — it goes through InventoryService. */

/** H2 (A-106): what a product's variant list sorts by; otherwise its position, then the SKU. */
const VARIANT_SORTS = [
  'sku',
  'name',
  'position',
  'pricePaise',
  'stockQty',
  'createdAt',
  'updatedAt',
] as const;

type VariantRow = ProductVariant & {
  attributeValues: { attributeId: string; attributeValueId: string }[];
};

export function toVariantDto(variant: VariantRow): AdminVariantDto {
  return {
    id: variant.id,
    productId: variant.productId,
    sku: variant.sku,
    name: variant.name,
    pricePaise: variant.pricePaise,
    compareAtPricePaise: variant.compareAtPricePaise,
    costPricePaise: variant.costPricePaise,
    position: variant.position,
    isDefault: variant.isDefault,
    isActive: variant.isActive,
    stockQty: variant.stockQty,
    reservedQty: variant.reservedQty,
    availableQty: Math.max(0, variant.stockQty - variant.reservedQty),
    stockStatus: variant.stockStatus,
    lowStockThreshold: variant.lowStockThreshold,
    allowBackorder: variant.allowBackorder,
    barcode: variant.barcode,
    weightGrams: variant.weightGrams,
    leadTimeDays: variant.leadTimeDays,
    lengthMm: variant.lengthMm,
    widthMm: variant.widthMm,
    heightMm: variant.heightMm,
    attributeValues: variant.attributeValues.map((row) => ({
      attributeId: row.attributeId,
      attributeValueId: row.attributeValueId,
    })),
    version: variant.version,
    createdAt: variant.createdAt.toISOString(),
    updatedAt: variant.updatedAt.toISOString(),
  };
}

async function loadOrThrow(productId: string, variantId: string): Promise<VariantRow> {
  const variant = await prisma.productVariant.findFirst({
    where: { id: variantId, productId, deletedAt: null },
    include: { attributeValues: true },
  });
  if (!variant) throw AppError.notFound('Variant not found', { productId, variantId });
  return variant;
}

/** At most one default per product: the old mark is cleared before a new one is set. */
async function clearDefault(
  tx: Prisma.TransactionClient,
  productId: string,
  keepId?: string,
): Promise<void> {
  await tx.productVariant.updateMany({
    where: { productId, defaultMark: true, ...(keepId ? { id: { not: keepId } } : {}) },
    data: { isDefault: false, defaultMark: null },
  });
}

/**
 * A-100 - a product with variants keeps a default a shopper can buy. When `leaving` stops being
 * the default (deleted, switched off or unticked), the first other live, active variant by position
 * takes it, in the caller's transaction (under the product's lock). With none left, a default that
 * was usable is not given up: 409 DEFAULT_VARIANT_REQUIRED and nothing is written; one that was
 * already switched off simply goes.
 */
async function handOverDefault(
  tx: Prisma.TransactionClient,
  productId: string,
  leaving: { id: string; sku: string; isActive: boolean },
  field?: 'isActive' | 'isDefault',
): Promise<void> {
  const next = await tx.productVariant.findFirst({
    where: { productId, deletedAt: null, isActive: true, id: { not: leaving.id } },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  if (!next) {
    if (!leaving.isActive) return;
    throw new AppError(
      409,
      'DEFAULT_VARIANT_REQUIRED',
      'This is the only variant a shopper can buy: switch on or add another before you remove it or take away its default',
      { productId, variantId: leaving.id, sku: leaving.sku, ...(field ? { field } : {}) },
    );
  }
  await clearDefault(tx, productId, next.id);
  await tx.productVariant.update({
    where: { id: next.id },
    data: { isDefault: true, defaultMark: true },
  });
}

/**
 * A-100 - a switched-off variant cannot be the default: a shopper could never buy it. `id` is
 * absent for a variant being created.
 */
function inactiveDefault(variant: { id?: string; sku: string }): AppError {
  return new AppError(
    409,
    'DEFAULT_VARIANT_INACTIVE',
    'Switch this variant on before you make it the default',
    {
      ...(variant.id ? { variantId: variant.id } : {}),
      sku: variant.sku,
      field: 'isDefault',
    },
  );
}

/**
 * The options a variant may carry: one value per attribute; attributes that are active and
 * variant-defining for this product (globally, or through its primary category's mapping); active
 * values that belong to them; and the same attributes as every sibling variant with options, so
 * the storefront's option matrix stays a grid.
 */
export async function assertVariantOptions(
  tx: Prisma.TransactionClient,
  productId: string,
  pairs: OptionPair[],
  exceptVariantId?: string,
): Promise<void> {
  if (pairs.length === 0) return;

  // Each refusal names the first option it is about, by its place in `attributeValues` (UX-58).
  const at = (index: number, key: 'attributeId' | 'attributeValueId') =>
    `attributeValues.${index}.${key}`;
  const attributeIds = pairs.map((pair) => pair.attributeId);
  if (new Set(attributeIds).size !== attributeIds.length) {
    throw AppError.validation('A variant takes one value per attribute', {
      attributeIds,
      field: at(
        attributeIds.findIndex((id, index) => attributeIds.indexOf(id) !== index),
        'attributeId',
      ),
    });
  }

  const values = await tx.attributeValue.findMany({
    where: {
      id: { in: pairs.map((pair) => pair.attributeValueId) },
      deletedAt: null,
      isActive: true,
    },
    select: { id: true, attributeId: true },
  });
  const owner = new Map(values.map((value) => [value.id, value.attributeId]));
  const invalid = pairs.filter((pair) => owner.get(pair.attributeValueId) !== pair.attributeId);

  if (invalid.length > 0) {
    throw AppError.validation('That value does not belong to the attribute, or is inactive', {
      pairs: invalid,
      field: at(pairs.indexOf(invalid[0]!), 'attributeValueId'),
    });
  }

  const attributes = await tx.attribute.findMany({
    where: { id: { in: attributeIds }, deletedAt: null, isActive: true },
    select: { id: true, name: true, isVariantDefining: true },
  });
  if (attributes.length !== attributeIds.length) {
    const known = new Set(attributes.map((attribute) => attribute.id));
    throw AppError.validation('Unknown or inactive attribute', {
      attributeIds: attributeIds.filter((id) => !known.has(id)),
      field: at(
        attributeIds.findIndex((id) => !known.has(id)),
        'attributeId',
      ),
    });
  }

  const notGlobal = attributes.filter((attribute) => !attribute.isVariantDefining);
  if (notGlobal.length > 0) {
    const primary = await tx.productCategory.findFirst({
      where: { productId, isPrimary: true },
      select: { categoryId: true },
    });
    const mapped = primary
      ? await categoryAttributeService.resolveForCategory(primary.categoryId)
      : [];
    const definingHere = new Set(
      mapped.filter((row) => row.isVariantDefiningForCategory).map((row) => row.id),
    );
    const refused = notGlobal.filter((attribute) => !definingHere.has(attribute.id));
    if (refused.length > 0) {
      throw new AppError(
        422,
        'ATTRIBUTE_NOT_VARIANT_DEFINING',
        `"${refused[0]!.name}" is not a variant-defining attribute for this product`,
        {
          attributeIds: refused.map((attribute) => attribute.id),
          field: at(attributeIds.indexOf(refused[0]!.id), 'attributeId'),
        },
      );
    }
  }

  const siblings = await tx.productVariant.findMany({
    where: {
      productId,
      deletedAt: null,
      ...(exceptVariantId ? { id: { not: exceptVariantId } } : {}),
      attributeValues: { some: {} },
    },
    select: { attributeValues: { select: { attributeId: true } } },
  });
  const shape = (ids: string[]) => [...ids].sort().join('|');
  const shapes = new Set(
    siblings.map((variant) => shape(variant.attributeValues.map((row) => row.attributeId))),
  );
  if (shapes.size > 0 && !shapes.has(shape(attributeIds))) {
    throw new AppError(
      422,
      'VARIANT_OPTIONS_INCONSISTENT',
      'Every variant of a product uses the same option attributes; use the variant matrix to change them',
      { expected: [...shapes][0]!.split('|'), received: attributeIds, field: 'attributeValues' },
    );
  }
}

function combinationTaken(existing?: { id: string; sku: string }): AppError {
  return new AppError(
    409,
    'VARIANT_COMBINATION_EXISTS',
    'Another variant of this product already has exactly these options',
    existing
      ? { variantId: existing.id, sku: existing.sku, field: 'attributeValues' }
      : { field: 'attributeValues' },
  );
}

export async function assertCombinationFree(
  tx: Prisma.TransactionClient,
  productId: string,
  combinationKey: string | null,
  exceptId?: string,
): Promise<void> {
  if (!combinationKey) return;

  const clash = await tx.productVariant.findFirst({
    where: { productId, combinationKey, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true, sku: true },
  });
  if (clash) throw combinationTaken(clash);
}

/** A write that raced past the checks still hits the unique index; report it the same way. */
function asCombinationConflict(error: unknown): unknown {
  return isUniqueViolation(error, 'combinationKey') ? combinationTaken() : error;
}

export const variantAdminService = {
  toVariantDto,

  /** A-115: a product's variants, paged (R5); `sort` as VARIANT_SORTS says (A-106). */
  async list(productId: string, query: VariantListQuery): Promise<PageResult<AdminVariantDto>> {
    const where: Prisma.ProductVariantWhereInput = {
      productId,
      deletedAt: null,
      ...(query.includeInactive ? {} : { isActive: true }),
    };
    const [variants, total] = await Promise.all([
      prisma.productVariant.findMany({
        where,
        include: { attributeValues: true },
        orderBy: orderBy(query.sort, query.order, VARIANT_SORTS, [
          { position: 'asc' },
          { sku: 'asc' },
        ]),
        ...skipTake(query),
      }),
      prisma.productVariant.count({ where }),
    ]);
    return pageResult(variants.map(toVariantDto), total, query);
  },

  async create(
    productId: string,
    input: VariantCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminVariantDto> {
    const product = await prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      select: { id: true, sku: true, isMadeToOrder: true },
    });
    if (!product) throw AppError.notFound('Product not found', { productId });

    const sku = await nextFreeVariantSku(input.sku ?? `${product.sku}-V`);
    // A-100 - made the default switched off, it would take the mark from one a shopper can buy.
    if (input.isDefault && !input.isActive) throw inactiveDefault({ sku });
    const pairs: OptionPair[] = input.attributeValues.map((row) => ({
      attributeId: row.attributeId,
      attributeValueId: row.attributeValueId,
    }));
    const combinationKey = combinationKeyOf(pairs);

    const created = await productRepository
      .withProductLock(productId, async (tx) => {
        await assertVariantOptions(tx, productId, pairs);
        await assertCombinationFree(tx, productId, combinationKey);
        if (input.isDefault) await clearDefault(tx, productId);

        const variant = await tx.productVariant.create({
          data: {
            productId,
            sku,
            name: input.name ?? null,
            pricePaise: input.pricePaise ?? null,
            compareAtPricePaise: input.compareAtPricePaise ?? null,
            costPricePaise: input.costPricePaise ?? null,
            weightGrams: input.weightGrams ?? null,
            barcode: input.barcode ?? null,
            position: input.position,
            isDefault: input.isDefault,
            defaultMark: mark(input.isDefault),
            combinationKey,
            isActive: input.isActive,
            lowStockThreshold: input.lowStockThreshold,
            allowBackorder: input.allowBackorder,
            leadTimeDays: input.leadTimeDays ?? null,
            lengthMm: input.lengthMm ?? null,
            widthMm: input.widthMm ?? null,
            heightMm: input.heightMm ?? null,
            stockStatus: stockStatusFor({
              stockQty: 0,
              lowStockThreshold: input.lowStockThreshold,
              allowBackorder: input.allowBackorder,
              isMadeToOrder: product.isMadeToOrder,
            }),
            attributeValues: { createMany: { data: pairs } },
          },
          select: { id: true },
        });
        // A-128: the variant commits with its audit row, named for its SKU.
        await auditService.recordActionIn(tx, {
          action: 'CREATE',
          entity: 'ProductVariant',
          entityId: variant.id,
          entityLabel: sku,
          actor,
          meta: { productId, sku },
        });
        // A-129: announced with the variant; the opening stock announces itself below.
        await catalogOutbox.product(tx, productId, 'variant-create');
        return variant;
      })
      .catch((error: unknown) => {
        throw asCombinationConflict(error);
      });

    if (input.openingStock) {
      await inventoryService.adjust(
        created.id,
        { delta: input.openingStock, reason: 'INITIAL_STOCK' },
        { actorType: 'SYSTEM', actorId: null },
        actor === SYSTEM_ACTOR ? undefined : actor,
      );
    }

    await catalogCacheService.invalidateProduct();
    return toVariantDto(await loadOrThrow(productId, created.id));
  },

  async update(
    productId: string,
    variantId: string,
    input: VariantUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminVariantDto> {
    const existing = await loadOrThrow(productId, variantId);
    const { version, attributeValues, sku, isDefault, ...rest } = input;

    if (sku && sku !== existing.sku) {
      const clash = await prisma.productVariant.count({ where: { sku, id: { not: variantId } } });
      if (clash > 0) {
        throw AppError.conflict('That variant SKU is already in use', { sku, field: 'sku' });
      }
    }

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }
    if (sku) data.sku = sku;
    if (isDefault !== undefined) {
      data.isDefault = isDefault;
      data.defaultMark = mark(isDefault);
    }

    const pairs: OptionPair[] | undefined = attributeValues?.map((row) => ({
      attributeId: row.attributeId,
      attributeValueId: row.attributeValueId,
    }));
    if (pairs) data.combinationKey = combinationKeyOf(pairs);

    if (rest.lowStockThreshold !== undefined || rest.allowBackorder !== undefined) {
      const product = await prisma.product.findUniqueOrThrow({
        where: { id: productId },
        select: { isMadeToOrder: true },
      });
      data.stockStatus = stockStatusFor({
        stockQty: existing.stockQty,
        lowStockThreshold: rest.lowStockThreshold ?? existing.lowStockThreshold,
        allowBackorder: rest.allowBackorder ?? existing.allowBackorder,
        isMadeToOrder: product.isMadeToOrder,
      });
    }

    const activeAfter = rest.isActive ?? existing.isActive;
    if (isDefault && !activeAfter) throw inactiveDefault(existing);

    await productRepository
      .withProductLock(productId, async (tx) => {
        if (pairs) {
          await assertVariantOptions(tx, productId, pairs, variantId);
          await assertCombinationFree(tx, productId, combinationKeyOf(pairs), variantId);
        }
        if (isDefault) await clearDefault(tx, productId, variantId);

        // A-100 - the default switched off or unticked: the next variant on sale takes it over.
        // A-128: the whole row, as this transaction found it, is the audit row's "before".
        const current = await tx.productVariant.findUniqueOrThrow({ where: { id: variantId } });
        if (current.isDefault && (isDefault === false || !activeAfter)) {
          await handOverDefault(
            tx,
            productId,
            current,
            isDefault === false ? 'isDefault' : 'isActive',
          );
          data.isDefault = false;
          data.defaultMark = null;
        }

        // Inside the transaction, so a stale version also rolls back the default change above.
        await updateVersioned(tx.productVariant, 'Variant', variantId, version, data);

        if (pairs) {
          await tx.variantAttributeValue.deleteMany({ where: { variantId } });
          if (pairs.length > 0) {
            await tx.variantAttributeValue.createMany({
              data: pairs.map((pair) => ({ variantId, ...pair })),
            });
          }
        }
        const after = await tx.productVariant.findUniqueOrThrow({ where: { id: variantId } });
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'ProductVariant',
          entityId: variantId,
          entityLabel: after.sku,
          actor,
          changes: auditService.recordChanges(current, after),
          meta: { productId },
        });
        await catalogOutbox.product(tx, productId, 'variant-update');
      })
      .catch((error: unknown) => {
        throw asCombinationConflict(error);
      });

    await catalogCacheService.invalidateProduct();
    return toVariantDto(await loadOrThrow(productId, variantId));
  },

  /** A-128 (Appendix E): the default (the card's price) moves with its audit row. */
  async setDefault(
    productId: string,
    variantId: string,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminVariantDto> {
    await productRepository.withProductLock(productId, async (tx) => {
      const variant = await tx.productVariant.findFirst({
        where: { id: variantId, productId, deletedAt: null },
        select: { id: true, sku: true, isActive: true, isDefault: true },
      });
      if (!variant) throw AppError.notFound('Variant not found', { productId, variantId });
      if (!variant.isActive) throw inactiveDefault(variant);

      const previous = await tx.productVariant.findFirst({
        where: { productId, defaultMark: true, id: { not: variantId } },
        select: { id: true },
      });
      await clearDefault(tx, productId, variantId);
      await tx.productVariant.update({
        where: { id: variantId },
        data: { isDefault: true, defaultMark: true },
      });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'ProductVariant',
        entityId: variantId,
        entityLabel: variant.sku,
        actor,
        changes: auditService.diff({ isDefault: variant.isDefault }, { isDefault: true }),
        meta: { productId, previousDefaultId: previous?.id ?? null },
      });
      await catalogOutbox.product(tx, productId, 'variant-default');
    });

    await catalogCacheService.invalidateProduct();
    return toVariantDto(await loadOrThrow(productId, variantId));
  },

  /** A-128 (Appendix E): each variant it moves commits with its own audit row. */
  async reorder(
    productId: string,
    input: ReorderInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<number> {
    await runInTransaction(async (tx) => {
      const before = new Map(
        (
          await tx.productVariant.findMany({
            where: { productId, id: { in: input.items.map((item) => item.id) } },
            select: { id: true, sku: true, position: true },
          })
        ).map((row) => [row.id, row]),
      );
      for (const item of input.items) {
        await tx.productVariant.updateMany({
          where: { id: item.id, productId },
          data: { position: item.position },
        });
        const row = before.get(item.id);
        if (!row) continue;
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'ProductVariant',
          entityId: item.id,
          entityLabel: row.sku,
          actor,
          changes: auditService.diff({ position: row.position }, { position: item.position }),
          meta: { productId, reordered: input.items.length },
        });
      }
      await catalogOutbox.product(tx, productId, 'variant-reorder');
    });
    await catalogCacheService.invalidateProduct();
    return input.items.length;
  },

  async remove(
    productId: string,
    variantId: string,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<void> {
    await productRepository.withProductLock(productId, async (tx) => {
      const variant = await tx.productVariant.findFirst({
        where: { id: variantId, productId, deletedAt: null },
        select: { id: true, sku: true, reservedQty: true, isDefault: true, isActive: true },
      });
      if (!variant) throw AppError.notFound('Variant not found', { productId, variantId });

      if (variant.reservedQty > 0) {
        throw new AppError(409, 'VARIANT_RESERVED', 'This variant has reserved stock', {
          variantId,
          reservedQty: variant.reservedQty,
        });
      }
      // A-100 - the next variant on sale becomes the default, or the default is not deleted.
      if (variant.isDefault) await handOverDefault(tx, productId, variant);

      // A deleted variant gives up its default mark and its options, so both can be reused.
      await tx.productVariant.update({
        where: { id: variantId },
        data: {
          deletedAt: new Date(),
          isActive: false,
          isDefault: false,
          defaultMark: null,
          combinationKey: null,
        },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'ProductVariant',
        entityId: variantId,
        entityLabel: variant.sku,
        severity: 'WARNING',
        actor,
        meta: { productId },
      });
      await catalogOutbox.product(tx, productId, 'variant-delete');
    });
    await catalogCacheService.invalidateProduct();
  },
};
