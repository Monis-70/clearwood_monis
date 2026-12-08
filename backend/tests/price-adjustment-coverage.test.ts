import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';
import { priceAdjustmentAdminService } from '../src/modules/catalog-admin/priceAdjustment.admin.service';

import { expectError, expectOk, superAdminClient, type AdminClient } from './helpers/adminClient';

/**
 * Price rules over the admin API: a scoped rule must name its target, the conflicts report pairs
 * exactly the active rules that would fight (same scope, target and priority, overlapping windows),
 * and switching a rule off or deleting it takes it out of the list's active view and re-prices the
 * product it reached, announced with the write (A-129). This file's database is its own.
 */

const TAG = randomUUID()
  .slice(0, 6)
  .toUpperCase()
  .replace(/[^A-Z0-9]/g, 'X');

let api: AdminClient;
let productId: string;

beforeAll(async () => {
  api = await superAdminClient(`price.coverage.${TAG.toLowerCase()}@clearwood.local`);
  productId = (
    await prisma.product.findFirstOrThrow({
      where: { deletedAt: null },
      orderBy: { sku: 'asc' },
      select: { id: true },
    })
  ).id;
});

interface Rule {
  id: string;
  name: string;
  isActive: boolean;
  version: number;
  startsAt: string | null;
  endsAt: string | null;
}

async function createRule(name: string, extra: Record<string, unknown>): Promise<Rule> {
  return expectOk(
    await api.post('/catalog/price-adjustments', {
      name: `${name} ${TAG}`,
      scope: 'PRODUCT',
      adjustmentType: 'FIXED_AMOUNT',
      valuePaise: -1_000_00,
      productId,
      ...extra,
    }),
    201,
  ) as Rule;
}

/** The `pricing.changed` rows a rule's writes announced, oldest first. */
async function repricings(ruleId: string): Promise<string[][]> {
  const rows = await prisma.outboxEvent.findMany({
    where: { topic: 'pricing.changed', aggregateType: 'PriceAdjustment', aggregateId: ruleId },
    orderBy: { createdAt: 'asc' },
    select: { payloadJson: true },
  });
  return rows.map((row) => (JSON.parse(row.payloadJson) as { productIds: string[] }).productIds);
}

describe('a scoped rule', () => {
  it('is refused when it does not name the record its scope points at', async () => {
    const cases: [string, string][] = [
      ['PRODUCT', 'productId'],
      ['CATEGORY', 'categoryId'],
      ['VARIANT', 'variantId'],
      ['ATTRIBUTE_VALUE', 'attributeValueId'],
    ];
    for (const [scope, field] of cases) {
      const name = `Untargeted ${scope} ${TAG}`;
      const refused = expectError(
        await api.post('/catalog/price-adjustments', {
          name,
          scope,
          adjustmentType: 'PERCENT',
          valueBp: -500,
        }),
        422,
        'VALIDATION_ERROR',
      );
      expect(refused.message).toBe(`A ${scope} rule needs ${field}`);
      expect(refused.details).toEqual({ field });
      expect(await prisma.priceAdjustment.count({ where: { name } })).toBe(0);
    }
  });
});

describe('the conflicts report', () => {
  it('pairs exactly the active rules with one target and priority whose windows overlap', async () => {
    const early = await createRule('Early', {
      priority: 9001,
      startsAt: '2031-01-01T00:00:00.000Z',
      endsAt: '2031-03-01T00:00:00.000Z',
    });
    const overlapping = await createRule('Overlapping', {
      priority: 9001,
      startsAt: '2031-02-01T00:00:00.000Z',
      endsAt: '2031-04-01T00:00:00.000Z',
    });
    const later = await createRule('Later', {
      priority: 9001,
      startsAt: '2031-05-01T00:00:00.000Z',
      endsAt: '2031-06-01T00:00:00.000Z',
    });
    const otherPriority = await createRule('Other priority', { priority: 9002 });
    const inactive = await createRule('Inactive', { priority: 9001, isActive: false });
    const openEnded = await createRule('Open ended', { priority: 9003 });
    const fromDate = await createRule('From a date', {
      priority: 9003,
      startsAt: '2031-01-01T00:00:00.000Z',
    });
    const mine = new Map(
      [early, overlapping, later, otherPriority, inactive, openEnded, fromDate].map((rule) => [
        rule.id,
        rule,
      ]),
    );

    const conflicts = (
      expectOk(await api.get('/catalog/price-adjustments/conflicts')) as {
        scope: string;
        priority: number;
        window: { startsAt: string | null; endsAt: string | null };
        adjustmentIds: string[];
        names: string[];
      }[]
    ).filter((conflict) => conflict.adjustmentIds.some((id) => mine.has(id)));

    const pairs = conflicts.map((conflict) => [...conflict.adjustmentIds].sort());
    expect(pairs).toEqual(
      expect.arrayContaining([
        [early.id, overlapping.id].sort(),
        [openEnded.id, fromDate.id].sort(),
      ]),
    );
    expect(pairs).toHaveLength(2);

    for (const conflict of conflicts) {
      expect(conflict.scope).toBe('PRODUCT');
      expect([9001, 9003]).toContain(conflict.priority);
      const [first, second] = conflict.adjustmentIds.map((id) => mine.get(id)!);
      expect(conflict.names).toEqual([first!.name, second!.name]);
      expect(conflict.window).toEqual({ startsAt: first!.startsAt, endsAt: first!.endsAt });
    }
  });
});

describe('switching a rule off and deleting it', () => {
  it('takes it out of the active view and re-prices the product it reached, each time', async () => {
    const rule = await createRule('Switchable', { priority: 9100 });
    expect(await repricings(rule.id)).toEqual([[productId]]);
    const activeIds = async () =>
      (
        expectOk(
          await api.get(
            `/catalog/price-adjustments?scope=PRODUCT&productId=${productId}&includeInactive=false&limit=100`,
          ),
        ) as Rule[]
      ).map((row) => row.id);
    expect(await activeIds()).toContain(rule.id);

    const off = await priceAdjustmentAdminService.setActive(rule.id, false);
    expect(off.isActive).toBe(false);
    expect(
      (await prisma.priceAdjustment.findUniqueOrThrow({ where: { id: rule.id } })).isActive,
    ).toBe(false);
    expect(await repricings(rule.id)).toEqual([[productId], [productId]]);
    expect(await activeIds()).not.toContain(rule.id);
    const everything = expectOk(
      await api.get(`/catalog/price-adjustments?productId=${productId}&limit=100`),
    ) as Rule[];
    expect(everything.find((row) => row.id === rule.id)).toMatchObject({ isActive: false });

    const on = await priceAdjustmentAdminService.setActive(rule.id, true);
    expect(on.isActive).toBe(true);
    expect(await activeIds()).toContain(rule.id);
    expect(await repricings(rule.id)).toHaveLength(3);

    expectOk(await api.delete(`/catalog/price-adjustments/${rule.id}`));
    const removed = await prisma.priceAdjustment.findUniqueOrThrow({ where: { id: rule.id } });
    expect(removed.deletedAt).not.toBeNull();
    expect(removed.isActive).toBe(false);
    expect(await repricings(rule.id)).toEqual([[productId], [productId], [productId], [productId]]);
    expect(await activeIds()).not.toContain(rule.id);
  });

  it('answers 404 for a rule that does not exist, and for one already deleted', async () => {
    const missing = `missing${TAG}`;
    const refused = expectError(
      await api.patch(`/catalog/price-adjustments/${missing}`, { priority: 5, version: 0 }),
      404,
      'NOT_FOUND',
    );
    expect(refused.details).toEqual({ id: missing });

    const rule = await createRule('Deleted twice', { priority: 9200 });
    expectOk(await api.delete(`/catalog/price-adjustments/${rule.id}`));
    expectError(await api.delete(`/catalog/price-adjustments/${rule.id}`), 404, 'NOT_FOUND');
    await expect(priceAdjustmentAdminService.setActive(rule.id, true)).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOT_FOUND',
    });
  });
});
