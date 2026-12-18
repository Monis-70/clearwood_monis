import type { Attribute, AttributeGroup, AttributeValue } from '@prisma/client';

import type {
  AdminAttributeListQuery,
  AttributeCreateInput,
  AttributeGroupCreateInput,
  AttributeGroupUpdateInput,
  AttributeUpdateInput,
  AttributeValueCreateInput,
  AttributeValueUpdateInput,
  CategoryAttributeUpsertInput,
  ReorderInput,
} from '@shared/schemas/catalogAdmin';
import type { ListQuery } from '@shared/schemas/common';

import { prisma } from '../../config/prisma';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction } from '../../events/outbox';
import {
  notDeleted,
  orderBy,
  pageResult,
  skipTake,
  type PageResult,
} from '../../repositories/helpers';
import { rowLockRepository } from '../../repositories/rowLock.repository';
import { updateVersioned } from '../../repositories/versioned';
import { categoryAttributeService } from '../../services/categoryAttribute.service';
import { AppError } from '../../utils/AppError';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { mediaUsageService } from '../media/media-usage.service';

import { catalogCacheService } from './catalogCache.service';

/** H2 (A-106): what the admin's attribute list sorts by; otherwise the storefront's order. */
const ATTRIBUTE_SORTS = ['code', 'name', 'position', 'createdAt', 'updatedAt'] as const;
/** H2 (A-115): what the attribute group list sorts by; otherwise by position, then name. */
const ATTRIBUTE_GROUP_SORTS = ['code', 'name', 'position', 'createdAt', 'updatedAt'] as const;

/**
 * Attribute dictionary administration.
 *
 * The hard rule here is referential honesty: an attribute or value that is already describing a
 * product, a variant, a price rule or a colour-specific image may not be deleted, and an attribute
 * that variants are built on may not stop being variant-defining. Both refusals report exactly what
 * is referencing them so the admin can act.
 */

type AttributeWithValues = Attribute & { values: AttributeValue[] };

async function attributeUsage(attributeId: string): Promise<Record<string, number>> {
  const [variants, products, priceAdjustments, categories] = await Promise.all([
    prisma.variantAttributeValue.count({ where: { attributeId } }),
    prisma.productAttributeValue.count({ where: { attributeId } }),
    prisma.priceAdjustment.count({ where: { attributeId, deletedAt: null } }),
    prisma.categoryAttribute.count({ where: { attributeId } }),
  ]);
  return { variants, products, priceAdjustments, categories };
}

async function valueUsage(attributeValueId: string): Promise<Record<string, number>> {
  const [variants, products, priceAdjustments, productMedia] = await Promise.all([
    prisma.variantAttributeValue.count({ where: { attributeValueId } }),
    prisma.productAttributeValue.count({ where: { attributeValueId } }),
    prisma.priceAdjustment.count({ where: { attributeValueId, deletedAt: null } }),
    prisma.productMedia.count({ where: { attributeValueId } }),
  ]);
  return { variants, products, priceAdjustments, productMedia };
}

function totalUsage(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, value) => sum + value, 0);
}

export const attributeAdminService = {
  /* ------------------------------------------------------------- groups */

  /** A-115: the attribute groups, paged (R5), by position then name unless `sort` says so. */
  async listGroups(query: ListQuery): Promise<PageResult<AttributeGroup>> {
    const [items, total] = await Promise.all([
      prisma.attributeGroup.findMany({
        orderBy: orderBy(query.sort, query.order, ATTRIBUTE_GROUP_SORTS, [
          { position: 'asc' },
          { name: 'asc' },
        ]),
        ...skipTake(query),
      }),
      prisma.attributeGroup.count(),
    ]);
    return pageResult(items, total, query);
  },

  async createGroup(
    input: AttributeGroupCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AttributeGroup> {
    const clash = await prisma.attributeGroup.count({ where: { code: input.code } });
    if (clash > 0) {
      throw AppError.conflict('That group code is already in use', {
        code: input.code,
        field: 'code',
      });
    }

    // A-129: every attribute write commits with what it announces (`catalogOutbox.attributes`);
    // A-128: and with its audit row.
    const group = await runInTransaction(async (tx) => {
      const created = await tx.attributeGroup.create({ data: input });
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'AttributeGroup',
        entityId: created.id,
        entityLabel: created.name,
        actor,
      });
      await catalogOutbox.attributes(tx, { type: 'AttributeGroup', id: created.id }, 'structure');
      return created;
    });
    await catalogCacheService.invalidateAttributes();
    return group;
  },

  async updateGroup(
    id: string,
    input: AttributeGroupUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AttributeGroup> {
    const existing = await prisma.attributeGroup.findUnique({ where: { id } });
    if (!existing) throw AppError.notFound('Attribute group not found', { id });
    const group = await runInTransaction(async (tx) => {
      // A-128 (S3): a group has no version, so its "before" is read under the row's lock.
      await rowLockRepository.lock(tx, 'AttributeGroup', id);
      const before = await tx.attributeGroup.findUniqueOrThrow({ where: { id } });
      const updated = await tx.attributeGroup.update({ where: { id }, data: input });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'AttributeGroup',
        entityId: id,
        entityLabel: updated.name,
        actor,
        changes: auditService.recordChanges(before, updated),
      });
      await catalogOutbox.attributes(tx, { type: 'AttributeGroup', id }, 'structure');
      return updated;
    });
    await catalogCacheService.invalidateAttributes();
    return group;
  },

  async removeGroup(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const attached = await prisma.attribute.count({ where: { groupId: id, ...notDeleted } });
    if (attached > 0) {
      throw new AppError(409, 'ATTRIBUTE_GROUP_IN_USE', 'This group still has attributes', {
        id,
        attributes: attached,
      });
    }
    await runInTransaction(async (tx) => {
      const removed = await tx.attributeGroup.delete({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'AttributeGroup',
        entityId: id,
        entityLabel: removed.name,
        severity: 'WARNING',
        actor,
        meta: { code: removed.code },
      });
      await catalogOutbox.attributes(tx, { type: 'AttributeGroup', id }, 'structure');
    });
    await catalogCacheService.invalidateAttributes();
  },

  /* --------------------------------------------------------- attributes */

  async list(query: AdminAttributeListQuery): Promise<PageResult<AttributeWithValues>> {
    const args = {
      where: {
        ...notDeleted,
        ...(query.includeInactive ? {} : { isActive: true }),
        ...(query.groupId ? { groupId: query.groupId } : {}),
        ...(query.isVariantDefining === undefined
          ? {}
          : { isVariantDefining: query.isVariantDefining }),
        ...(query.isFilterable === undefined ? {} : { isFilterable: query.isFilterable }),
        ...(query.q
          ? { OR: [{ name: { contains: query.q } }, { code: { contains: query.q } }] }
          : {}),
      },
    };

    const [items, total] = await Promise.all([
      prisma.attribute.findMany({
        ...args,
        ...skipTake(query),
        include: { values: { where: notDeleted, orderBy: { position: 'asc' } } },
        orderBy: orderBy(query.sort, query.order, ATTRIBUTE_SORTS, [
          { position: 'asc' },
          { name: 'asc' },
        ]),
      }),
      prisma.attribute.count(args),
    ]);

    return pageResult(items, total, query);
  },

  async get(id: string): Promise<AttributeWithValues> {
    const attribute = await prisma.attribute.findFirst({
      where: { id, ...notDeleted },
      include: { values: { where: notDeleted, orderBy: { position: 'asc' } } },
    });
    if (!attribute) throw AppError.notFound('Attribute not found', { id });
    return attribute;
  },

  async create(
    input: AttributeCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AttributeWithValues> {
    const clash = await prisma.attribute.count({ where: { code: input.code } });
    if (clash > 0) {
      throw AppError.conflict('That attribute code is already in use', {
        code: input.code,
        field: 'code',
      });
    }

    const created = await runInTransaction(async (tx) => {
      const row = await tx.attribute.create({
        data: {
          ...input,
          groupId: input.groupId ?? null,
          unit: input.unit ?? null,
          helpText: input.helpText ?? null,
        },
        select: { id: true, name: true, code: true },
      });
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'Attribute',
        entityId: row.id,
        entityLabel: row.name,
        actor,
        meta: { code: row.code },
      });
      await catalogOutbox.attributes(tx, { type: 'Attribute', id: row.id }, 'structure');
      return row;
    });

    await catalogCacheService.invalidateAttributes();
    return this.get(created.id);
  },

  async update(
    id: string,
    input: AttributeUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AttributeWithValues> {
    const existing = await this.get(id);
    const { version, ...rest } = input;

    if (
      rest.isVariantDefining !== undefined &&
      rest.isVariantDefining !== existing.isVariantDefining
    ) {
      const usage = await attributeUsage(id);
      if (usage.variants > 0) {
        throw new AppError(
          409,
          'ATTRIBUTE_VARIANT_LOCK',
          'Variants are already built on this attribute, so it cannot change its variant-defining flag',
          { attributeId: id, usage, field: 'isVariantDefining' },
        );
      }
    }

    if (rest.code && rest.code !== existing.code) {
      const clash = await prisma.attribute.count({ where: { code: rest.code, id: { not: id } } });
      if (clash > 0) {
        throw AppError.conflict('That attribute code is already in use', {
          code: rest.code,
          field: 'code',
        });
      }
    }

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }

    await runInTransaction(async (tx) => {
      // A-128: the attribute as this transaction found it (its version makes it the one replaced).
      const before = await tx.attribute.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.attribute, 'Attribute', id, version, data);
      const after = await tx.attribute.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Attribute',
        entityId: id,
        entityLabel: after.name,
        actor,
        changes: auditService.recordChanges(before, after),
      });
      await catalogOutbox.attributes(tx, { type: 'Attribute', id }, id);
    });
    await catalogCacheService.invalidateAttributes();

    return this.get(id);
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const attribute = await this.get(id);
    const usage = await attributeUsage(id);

    if (totalUsage(usage) > 0) {
      throw new AppError(409, 'ATTRIBUTE_IN_USE', 'This attribute is still referenced', {
        attributeId: id,
        usage,
      });
    }

    await runInTransaction(async (tx) => {
      await tx.attribute.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'Attribute',
        entityId: id,
        entityLabel: attribute.name,
        severity: 'WARNING',
        actor,
        meta: { code: attribute.code },
      });
      await catalogOutbox.attributes(tx, { type: 'Attribute', id }, id);
    });
    await catalogCacheService.invalidateAttributes();
  },

  /** A-128: each attribute it moves commits with its own audit row (its position, before and after). */
  async reorder(input: ReorderInput, actor: StatusActor = SYSTEM_ACTOR): Promise<number> {
    await runInTransaction(async (tx) => {
      const before = new Map(
        (
          await tx.attribute.findMany({ where: { id: { in: input.items.map((item) => item.id) } } })
        ).map((row) => [row.id, row]),
      );
      for (const item of input.items) {
        await tx.attribute.update({ where: { id: item.id }, data: { position: item.position } });
        const row = before.get(item.id);
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'Attribute',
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
      await catalogOutbox.attributes(tx, { type: 'Attribute', id: 'reorder' }, 'structure');
    });
    await catalogCacheService.invalidateAttributes();
    return input.items.length;
  },

  /* ------------------------------------------------------------- values */

  async createValue(
    attributeId: string,
    input: AttributeValueCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AttributeValue> {
    await this.get(attributeId);

    const clash = await prisma.attributeValue.count({
      where: { attributeId, code: input.code },
    });
    if (clash > 0) {
      throw AppError.conflict('That value code is already used by this attribute', {
        code: input.code,
        field: 'code',
      });
    }

    const value = await runInTransaction(async (tx) => {
      const created = await tx.attributeValue.create({
        data: {
          attributeId,
          code: input.code,
          label: input.label,
          description: input.description ?? null,
          position: input.position,
          colorHex: input.colorHex ?? null,
          swatchMediaId: input.swatchMediaId ?? null,
          numericValue: input.numericValue ?? null,
          isActive: input.isActive,
        },
      });
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'AttributeValue',
        entityId: created.id,
        entityLabel: created.label,
        actor,
        meta: { attributeId, code: created.code },
      });
      await catalogOutbox.attributes(tx, { type: 'AttributeValue', id: created.id }, 'structure');
      return created;
    });

    if (value.swatchMediaId) {
      await mediaUsageService.attach({
        mediaId: value.swatchMediaId,
        usageType: 'ATTRIBUTE_SWATCH',
        entityId: value.id,
        field: 'swatchMediaId',
      });
    }

    await catalogCacheService.invalidateAttributes();
    return value;
  },

  async updateValue(
    id: string,
    input: AttributeValueUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AttributeValue> {
    const existing = await prisma.attributeValue.findFirst({ where: { id, ...notDeleted } });
    if (!existing) throw AppError.notFound('Attribute value not found', { id });

    const { version, ...rest } = input;
    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }

    const updated = await runInTransaction(async (tx) => {
      // A-128: the value as this transaction found it (its version makes it the one replaced).
      const before = await tx.attributeValue.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.attributeValue, 'AttributeValue', id, version, data);
      const after = await tx.attributeValue.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'AttributeValue',
        entityId: id,
        entityLabel: after.label,
        actor,
        changes: auditService.recordChanges(before, after),
      });
      await catalogOutbox.attributes(tx, { type: 'AttributeValue', id }, existing.attributeId);
      return after;
    });

    if (updated.swatchMediaId !== existing.swatchMediaId) {
      if (existing.swatchMediaId) {
        await mediaUsageService.detach({
          mediaId: existing.swatchMediaId,
          usageType: 'ATTRIBUTE_SWATCH',
          entityId: id,
          field: 'swatchMediaId',
        });
      }
      if (updated.swatchMediaId) {
        await mediaUsageService.attach({
          mediaId: updated.swatchMediaId,
          usageType: 'ATTRIBUTE_SWATCH',
          entityId: id,
          field: 'swatchMediaId',
        });
      }
    }

    await catalogCacheService.invalidateAttributes();
    return updated;
  },

  async removeValue(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const existing = await prisma.attributeValue.findFirst({ where: { id, ...notDeleted } });
    if (!existing) throw AppError.notFound('Attribute value not found', { id });

    const usage = await valueUsage(id);
    if (totalUsage(usage) > 0) {
      throw new AppError(409, 'ATTRIBUTE_IN_USE', 'This value is still referenced', {
        attributeValueId: id,
        usage,
      });
    }

    await runInTransaction(async (tx) => {
      await tx.attributeValue.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'AttributeValue',
        entityId: id,
        entityLabel: existing.label,
        severity: 'WARNING',
        actor,
        meta: { attributeId: existing.attributeId, code: existing.code },
      });
      await catalogOutbox.attributes(tx, { type: 'AttributeValue', id }, 'structure');
    });

    if (existing.swatchMediaId) {
      await mediaUsageService.detach({
        mediaId: existing.swatchMediaId,
        usageType: 'ATTRIBUTE_SWATCH',
        entityId: id,
        field: 'swatchMediaId',
      });
    }

    await catalogCacheService.invalidateAttributes();
  },

  /* -------------------------------------------------- category mapping */

  listForCategory(categoryId: string) {
    return prisma.categoryAttribute.findMany({
      where: { categoryId },
      include: { attribute: true },
      orderBy: { position: 'asc' },
    });
  },

  async resolvedForCategory(categoryId: string) {
    const category = await prisma.category.findFirst({
      where: { id: categoryId, ...notDeleted },
      select: { id: true },
    });
    if (!category) throw AppError.notFound('Category not found', { categoryId });
    return categoryAttributeService.resolveForCategory(categoryId);
  },

  /** Attaches an attribute to a category, or overrides its flags for that category. */
  async upsertCategoryAttribute(
    categoryId: string,
    input: CategoryAttributeUpsertInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ) {
    const [category, attribute] = await Promise.all([
      prisma.category.findFirst({ where: { id: categoryId, ...notDeleted } }),
      prisma.attribute.findFirst({ where: { id: input.attributeId, ...notDeleted } }),
    ]);
    if (!category) throw AppError.notFound('Category not found', { categoryId });
    if (!attribute) throw AppError.notFound('Attribute not found', { id: input.attributeId });

    const link = await runInTransaction(async (tx) => {
      const before = await tx.categoryAttribute.findUnique({
        where: { categoryId_attributeId: { categoryId, attributeId: input.attributeId } },
      });
      const written = await tx.categoryAttribute.upsert({
        where: { categoryId_attributeId: { categoryId, attributeId: input.attributeId } },
        update: {
          ...(input.isRequired === undefined ? {} : { isRequired: input.isRequired }),
          ...(input.isVariantDefining === undefined
            ? {}
            : { isVariantDefining: input.isVariantDefining }),
          ...(input.isFilterable === undefined ? {} : { isFilterable: input.isFilterable }),
          ...(input.position === undefined ? {} : { position: input.position }),
        },
        create: {
          categoryId,
          attributeId: input.attributeId,
          isRequired: input.isRequired ?? attribute.isRequired,
          isVariantDefining: input.isVariantDefining ?? attribute.isVariantDefining,
          isFilterable: input.isFilterable ?? attribute.isFilterable,
          position: input.position ?? attribute.position,
        },
      });
      // A-128: the link commits with its audit row, named for the attribute and its category.
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'CategoryAttribute',
        entityId: written.id,
        entityLabel: `${attribute.name} in ${category.name}`,
        actor,
        changes: before ? auditService.recordChanges(before, written) : null,
        meta: { categoryId, attributeId: input.attributeId, attached: before === null },
      });
      await catalogOutbox.attributes(tx, { type: 'Category', id: categoryId }, 'structure');
      return written;
    });

    await catalogCacheService.invalidateAttributes();
    return link;
  },

  async removeCategoryAttribute(
    categoryId: string,
    attributeId: string,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<void> {
    const variantsUsing = await prisma.variantAttributeValue.count({
      where: { attributeId, variant: { product: { categories: { some: { categoryId } } } } },
    });

    if (variantsUsing > 0) {
      throw new AppError(
        409,
        'ATTRIBUTE_IN_USE',
        'Variants in this category are built on that attribute',
        { categoryId, attributeId, variants: variantsUsing },
      );
    }

    await runInTransaction(async (tx) => {
      const link = await tx.categoryAttribute.findUnique({
        where: { categoryId_attributeId: { categoryId, attributeId } },
        include: {
          attribute: { select: { name: true } },
          category: { select: { name: true } },
        },
      });
      await tx.categoryAttribute.deleteMany({ where: { categoryId, attributeId } });
      if (link) {
        await auditService.recordActionIn(tx, {
          action: 'DELETE',
          entity: 'CategoryAttribute',
          entityId: link.id,
          entityLabel: `${link.attribute.name} in ${link.category.name}`,
          severity: 'WARNING',
          actor,
          meta: { categoryId, attributeId },
        });
      }
      await catalogOutbox.attributes(tx, { type: 'Category', id: categoryId }, 'structure');
    });
    await catalogCacheService.invalidateAttributes();
  },
};
