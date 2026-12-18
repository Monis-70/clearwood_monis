import type { PriceAdjustment } from '@prisma/client';

import { PRICE_ADJUSTMENT_SCOPE_FK } from '@shared/schemas/catalog';
import type {
  AdminPriceAdjustmentListQuery,
  PriceAdjustmentCreateInput,
  PriceAdjustmentUpdateInput,
} from '@shared/schemas/catalogAdmin';
import type { PriceAdjustmentConflictDto } from '@shared/types/catalogAdmin';

import { prisma } from '../../config/prisma';
import { catalogOutbox, type Aggregate } from '../../events/catalogOutbox';
import { runInTransaction, type OutboxTx } from '../../events/outbox';
import {
  notDeleted,
  orderBy,
  pageResult,
  skipTake,
  type PageResult,
} from '../../repositories/helpers';
import {
  priceScheduleRepository,
  type RuleTarget,
} from '../../repositories/priceSchedule.repository';
import { updateVersioned } from '../../repositories/versioned';
import { withProductLabels, type ProductLabelFields } from '../../services/productLabels.service';
import { AppError } from '../../utils/AppError';
import { assertQtyBand, assertWindow } from '../../utils/ranges';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';

import { catalogCacheService } from './catalogCache.service';

/** H2 (A-106): what the price rule list sorts by; otherwise the order the engine applies them. */
const PRICE_ADJUSTMENT_SORTS = [
  'name',
  'priority',
  'scope',
  'startsAt',
  'endsAt',
  'createdAt',
  'updatedAt',
] as const;

/**
 * Price rules are stored and validated here; nothing is ever calculated.
 * The stacking engine that turns these rows into a price is Prompt 6.
 */

/** The most products one rule write re-prices inline; past it, the leased full re-price runs. */
const TARGETED_REPRICE_LIMIT = 500;

/**
 * Re-prices every product the rule reached before AND after the write (a rule moved off a
 * product must re-price that product too). A GLOBAL rule, or a reach too wide to do inline,
 * asks for the whole index instead. A-129: announced in the write's own transaction. Exported for
 * CSV import, which writes rules the same way.
 */
export async function announcePriceRules(
  tx: OutboxTx,
  aggregate: Aggregate,
  ...rules: RuleTarget[]
): Promise<void> {
  const reached = new Set<string>();
  for (const rule of rules) {
    const reach = await priceScheduleRepository.productsForRule(rule);
    if (reach === 'ALL') return catalogOutbox.pricing(tx, aggregate);
    for (const id of reach) reached.add(id);
    if (reached.size > TARGETED_REPRICE_LIMIT) return catalogOutbox.pricing(tx, aggregate);
  }
  await catalogOutbox.pricing(tx, aggregate, [...reached]);
}

function ruleAggregate(id: string): Aggregate {
  return { type: 'PriceAdjustment', id };
}

function assertScopeTarget(input: {
  scope: string;
  categoryId?: string | null;
  productId?: string | null;
  variantId?: string | null;
  attributeValueId?: string | null;
}): void {
  const field = PRICE_ADJUSTMENT_SCOPE_FK[input.scope as keyof typeof PRICE_ADJUSTMENT_SCOPE_FK];
  if (!field) return;

  const value = (input as Record<string, unknown>)[field];
  if (!value) {
    throw AppError.validation(`A ${input.scope} rule needs ${field}`, { field });
  }
}

function overlaps(
  a: { startsAt: Date | null; endsAt: Date | null },
  b: { startsAt: Date | null; endsAt: Date | null },
): boolean {
  const aStart = a.startsAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  const aEnd = a.endsAt?.getTime() ?? Number.POSITIVE_INFINITY;
  const bStart = b.startsAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  const bEnd = b.endsAt?.getTime() ?? Number.POSITIVE_INFINITY;
  return aStart <= bEnd && bStart <= aEnd;
}

export const priceAdjustmentAdminService = {
  /** UX-71: each rule names its product (and a variant rule its SKU) beside the ids. */
  async list(
    query: AdminPriceAdjustmentListQuery,
  ): Promise<PageResult<PriceAdjustment & ProductLabelFields>> {
    const args = {
      where: {
        ...notDeleted,
        ...(query.includeInactive ? {} : { isActive: true }),
        ...(query.scope ? { scope: query.scope } : {}),
        ...(query.productId ? { productId: query.productId } : {}),
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
        ...(query.variantId ? { variantId: query.variantId } : {}),
        ...(query.attributeValueId ? { attributeValueId: query.attributeValueId } : {}),
      },
    };

    const [items, total] = await Promise.all([
      prisma.priceAdjustment.findMany({
        ...args,
        ...skipTake(query),
        orderBy: orderBy(query.sort, query.order, PRICE_ADJUSTMENT_SORTS, [
          { priority: 'asc' },
          { createdAt: 'desc' },
        ]),
      }),
      prisma.priceAdjustment.count(args),
    ]);

    return pageResult(await withProductLabels(items), total, query);
  },

  async get(id: string): Promise<PriceAdjustment> {
    const row = await prisma.priceAdjustment.findFirst({ where: { id, ...notDeleted } });
    if (!row) throw AppError.notFound('Price adjustment not found', { id });
    return row;
  },

  async create(
    input: PriceAdjustmentCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<PriceAdjustment> {
    assertScopeTarget(input);
    assertQtyBand(input);

    const created = await runInTransaction(async (tx) => {
      const rule = await tx.priceAdjustment.create({
        data: {
          name: input.name,
          scope: input.scope,
          adjustmentType: input.adjustmentType,
          basis: input.basis,
          priority: input.priority,
          isActive: input.isActive,
          valuePaise: input.valuePaise ?? null,
          valueBp: input.valueBp ?? null,
          categoryId: input.categoryId ?? null,
          productId: input.productId ?? null,
          variantId: input.variantId ?? null,
          attributeId: input.attributeId ?? null,
          attributeValueId: input.attributeValueId ?? null,
          minQty: input.minQty ?? null,
          maxQty: input.maxQty ?? null,
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
          note: input.note ?? null,
        },
      });
      // A-128: a price rule (money) commits with its audit row.
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'PriceAdjustment',
        entityId: rule.id,
        entityLabel: rule.name,
        severity: 'NOTICE',
        actor,
        meta: { scope: rule.scope, adjustmentType: rule.adjustmentType },
      });
      await announcePriceRules(tx, ruleAggregate(rule.id), rule);
      return rule;
    });

    await catalogCacheService.invalidatePricing();
    return created;
  },

  async update(
    id: string,
    input: PriceAdjustmentUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<PriceAdjustment> {
    const before = await this.get(id);
    assertQtyBand(input, before);
    assertWindow(input, before);
    // F6 - a rule needs a value: the create's body refuses neither, and so does the row a change
    // leaves.
    const valuePaise = input.valuePaise === undefined ? before.valuePaise : input.valuePaise;
    const valueBp = input.valueBp === undefined ? before.valueBp : input.valueBp;
    if (valuePaise === null && valueBp === null) {
      throw AppError.validation('Provide either valuePaise or valueBp', { field: 'valuePaise' });
    }
    const { version, ...rest } = input;

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) data[key] = value;
    }

    const after = await runInTransaction(async (tx) => {
      // A-128: the rule as this transaction found it (the version makes it the one replaced).
      const replaced = await tx.priceAdjustment.findUniqueOrThrow({ where: { id } });
      await updateVersioned(tx.priceAdjustment, 'PriceAdjustment', id, version, data);
      const rule = await tx.priceAdjustment.findUniqueOrThrow({ where: { id } });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'PriceAdjustment',
        entityId: id,
        entityLabel: rule.name,
        severity: 'NOTICE',
        actor,
        changes: auditService.recordChanges(replaced, rule),
      });
      await announcePriceRules(tx, ruleAggregate(id), before, rule);
      return rule;
    });
    await catalogCacheService.invalidatePricing();
    return after;
  },

  async setActive(id: string, isActive: boolean): Promise<PriceAdjustment> {
    const before = await this.get(id);
    const updated = await runInTransaction(async (tx) => {
      const rule = await tx.priceAdjustment.update({ where: { id }, data: { isActive } });
      await announcePriceRules(tx, ruleAggregate(id), before, rule);
      return rule;
    });
    await catalogCacheService.invalidatePricing();
    return updated;
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const before = await this.get(id);
    await runInTransaction(async (tx) => {
      await tx.priceAdjustment.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'PriceAdjustment',
        entityId: id,
        entityLabel: before.name,
        severity: 'WARNING',
        actor,
      });
      await announcePriceRules(tx, ruleAggregate(id), before);
    });
    await catalogCacheService.invalidatePricing();
  },

  /**
   * Rules with the same scope, target and priority whose date windows overlap will fight each
   * other once Prompt 6 starts stacking them — this report surfaces them before that happens.
   */
  async conflicts(): Promise<PriceAdjustmentConflictDto[]> {
    const rows = await prisma.priceAdjustment.findMany({
      where: { ...notDeleted, isActive: true },
      orderBy: [{ scope: 'asc' }, { priority: 'asc' }],
    });

    const buckets = new Map<string, typeof rows>();
    for (const row of rows) {
      const target =
        row.variantId ?? row.productId ?? row.categoryId ?? row.attributeValueId ?? 'GLOBAL';
      const key = `${row.scope}|${target}|${row.priority}`;
      buckets.set(key, [...(buckets.get(key) ?? []), row]);
    }

    const conflicts: PriceAdjustmentConflictDto[] = [];

    for (const bucket of buckets.values()) {
      if (bucket.length < 2) continue;

      for (let i = 0; i < bucket.length; i += 1) {
        for (let j = i + 1; j < bucket.length; j += 1) {
          const a = bucket[i]!;
          const b = bucket[j]!;
          if (!overlaps(a, b)) continue;

          conflicts.push({
            scope: a.scope,
            priority: a.priority,
            window: {
              startsAt: a.startsAt?.toISOString() ?? null,
              endsAt: a.endsAt?.toISOString() ?? null,
            },
            adjustmentIds: [a.id, b.id],
            names: [a.name, b.name],
          });
        }
      }
    }

    return conflicts;
  },
};
