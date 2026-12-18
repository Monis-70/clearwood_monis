import type { Prisma, TaxClass } from '@prisma/client';

import type { TaxClassCreateInput, TaxClassUpdateInput } from '@shared/schemas/catalogAdmin';
import type { ListQuery } from '@shared/schemas/common';

import { prisma } from '../../config/prisma';
import { runInTransaction } from '../../events/outbox';
import {
  notDeleted,
  orderBy,
  pageResult,
  skipTake,
  type PageResult,
} from '../../repositories/helpers';
import { rowLockRepository } from '../../repositories/rowLock.repository';
import { AppError } from '../../utils/AppError';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { pricingContextLoader } from '../pricing/pricingContext.loader';

import { catalogCacheService } from './catalogCache.service';

/** H2 (A-106): what the tax class list sorts by; otherwise the lowest rate first. */
const TAX_CLASS_SORTS = ['code', 'name', 'rateBp', 'createdAt', 'updatedAt'] as const;

/** GST classes. `rateBp` is basis points (18% = 1800) — never a float (D5). */
export const taxClassAdminService = {
  async list(query: ListQuery): Promise<PageResult<TaxClass>> {
    const args = { where: notDeleted };
    const [items, total] = await Promise.all([
      prisma.taxClass.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, TAX_CLASS_SORTS, [{ rateBp: 'asc' }]),
      }),
      prisma.taxClass.count(args),
    ]);
    return pageResult(items, total, query);
  },

  async get(id: string): Promise<TaxClass> {
    const taxClass = await prisma.taxClass.findFirst({ where: { id, ...notDeleted } });
    if (!taxClass) throw AppError.notFound('Tax class not found', { id });
    return taxClass;
  },

  async create(input: TaxClassCreateInput, actor: StatusActor = SYSTEM_ACTOR): Promise<TaxClass> {
    const clash = await prisma.taxClass.count({ where: { code: input.code } });
    if (clash > 0) {
      throw AppError.conflict('That tax class code is already in use', {
        code: input.code,
        field: 'code',
      });
    }

    // A-128: the class, the default it may take over and its audit row commit together.
    const created = await runInTransaction(async (tx) => {
      const row = await tx.taxClass.create({
        data: { ...input, hsnCode: input.hsnCode ?? null },
      });
      if (row.isDefault) await demoteOtherDefaults(tx, row.id);
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'TaxClass',
        entityId: row.id,
        entityLabel: row.name,
        severity: 'NOTICE',
        actor,
        meta: { code: row.code, rateBp: row.rateBp },
      });
      return row;
    });

    // Tax is applied after the unit price the listing index holds: caches only, nothing announced.
    await catalogCacheService.invalidatePricing();
    return created;
  },

  async update(
    id: string,
    input: TaxClassUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<TaxClass> {
    const current = await this.get(id);

    // The Part F sweep (class 3, A-273's) - a product with no class of its own is taxed at the
    // default one: switched off in place, those products would be taxed at whichever active class
    // the database returned first. Making another class the default moves the flag instead.
    if (input.isDefault === false && current.isDefault) {
      throw new AppError(
        409,
        'TAX_CLASS_DEFAULT',
        'Products without a tax class of their own are taxed at this one. Make another tax class the default instead.',
        { id, code: current.code, name: current.name, field: 'isDefault' },
      );
    }

    // F3 - the pricing settings name the delivery class by its code: a new code would leave them
    // naming a class that no longer exists. Its name, rate and the rest may still change.
    if (
      input.code !== undefined &&
      input.code !== current.code &&
      current.code === (await pricingContextLoader.readShippingTaxClassCode())
    ) {
      throw new AppError(
        409,
        'TAX_CLASS_IN_USE',
        'Delivery is taxed at this tax class by its code. Choose another one for delivery in the pricing settings, then change its code.',
        { id, code: current.code, name: current.name, field: 'shippingTaxClassCode' },
      );
    }

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined) data[key] = value;
    }

    // A-128 (S3): nothing versions a tax class, so its "before" is read under the row's lock.
    const updated = await runInTransaction(async (tx) => {
      await rowLockRepository.lock(tx, 'TaxClass', id);
      const before = await tx.taxClass.findUniqueOrThrow({ where: { id } });
      const after = await tx.taxClass.update({ where: { id }, data });
      if (after.isDefault) await demoteOtherDefaults(tx, id);
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'TaxClass',
        entityId: id,
        entityLabel: after.name,
        severity: 'NOTICE',
        actor,
        changes: auditService.recordChanges(before, after),
      });
      return after;
    });

    await catalogCacheService.invalidatePricing();
    return updated;
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const taxClass = await this.get(id);
    if (taxClass.isDefault) {
      throw new AppError(409, 'TAX_CLASS_DEFAULT', 'The default tax class cannot be removed', {
        id,
      });
    }

    const products = await prisma.product.count({ where: { taxClassId: id, ...notDeleted } });
    if (products > 0) {
      throw new AppError(409, 'TAX_CLASS_IN_USE', 'Products still use this tax class', {
        id,
        products,
      });
    }

    // F3 - delivery is taxed at one class, named by code in the pricing settings: removing it
    // would leave that setting naming a class that is gone.
    if (taxClass.code === (await pricingContextLoader.readShippingTaxClassCode())) {
      throw new AppError(
        409,
        'TAX_CLASS_IN_USE',
        'Delivery is taxed at this tax class. Choose another one for delivery in the pricing settings, then remove it.',
        { id, code: taxClass.code, name: taxClass.name, field: 'shippingTaxClassCode' },
      );
    }

    await runInTransaction(async (tx) => {
      await tx.taxClass.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'TaxClass',
        entityId: id,
        entityLabel: taxClass.name,
        severity: 'WARNING',
        actor,
        meta: { code: taxClass.code },
      });
    });
    await catalogCacheService.invalidatePricing();
  },
};

async function demoteOtherDefaults(tx: Prisma.TransactionClient, keepId: string): Promise<void> {
  await tx.taxClass.updateMany({
    where: { id: { not: keepId }, isDefault: true },
    data: { isDefault: false },
  });
}
