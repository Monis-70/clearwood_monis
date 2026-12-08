import { beforeAll, describe, expect, it } from 'vitest';

import type { RuleCondition } from '@shared/types/pricing';

import { prisma } from '../src/config/prisma';
import {
  evaluateCondition,
  evaluateConditionGroup,
  type ConditionFacts,
} from '../src/modules/pricing/condition.evaluator';
import { listingReconciler } from '../src/modules/storefront/listingReconciler.service';
import { priceScheduleRepository } from '../src/repositories/priceSchedule.repository';

/**
 * Coverage gate (Phases 4-5): the rule-condition evaluator operator by operator, and which
 * products a price window reaches when it opens (`listingReconciler.plan`, the reconciler's
 * question to `priceScheduleRepository`). Hermetic: every rule and price list is created here,
 * with windows in 2031 that nothing seeded crosses.
 */

/* ------------------------------------------------------- condition evaluator */

const FACTS: ConditionFacts = {
  qty: 3,
  unitPricePaise: 1_000_000,
  lineSubtotalPaise: 3_000_000,
  cartSubtotalPaise: 3_000_000,
  cartItemCount: 3,
  productId: 'prod-1',
  variantId: 'var-1',
  categoryId: ['cat-sofas', 'cat-fabric-sofas'],
  collectionId: [],
  brandId: null,
  attributeValueId: ['val-teal'],
  customerGroupCode: 'TRADE',
  channel: 'WEB',
  pincode: '400001',
  isFirstOrder: true,
  weekday: 3,
};

const holds = (field: string, operator: string, value: RuleCondition['value']): boolean =>
  evaluateCondition({ field, operator, value }, FACTS).matched;

describe('the condition evaluator, operator by operator', () => {
  it('compares a single-valued fact with every whitelisted operator', () => {
    expect(holds('channel', 'EQUALS', 'WEB')).toBe(true);
    expect(holds('channel', 'EQUALS', 'APP')).toBe(false);
    expect(holds('channel', 'NOT_EQUALS', 'APP')).toBe(true);
    expect(holds('channel', 'NOT_EQUALS', 'WEB')).toBe(false);

    expect(holds('qty', 'GREATER_THAN', 2)).toBe(true);
    expect(holds('qty', 'GREATER_THAN', 3)).toBe(false);
    expect(holds('qty', 'GREATER_OR_EQUAL', 3)).toBe(true);
    expect(holds('qty', 'GREATER_OR_EQUAL', 4)).toBe(false);
    expect(holds('qty', 'LESS_THAN', 4)).toBe(true);
    expect(holds('qty', 'LESS_THAN', 3)).toBe(false);
    expect(holds('qty', 'LESS_OR_EQUAL', 3)).toBe(true);
    expect(holds('qty', 'LESS_OR_EQUAL', 2)).toBe(false);

    expect(holds('pincode', 'IN', ['110001', '400001'])).toBe(true);
    expect(holds('pincode', 'IN', '400001')).toBe(true);
    expect(holds('pincode', 'IN', ['110001'])).toBe(false);
    expect(holds('pincode', 'NOT_IN', ['110001'])).toBe(true);
    expect(holds('pincode', 'NOT_IN', ['400001'])).toBe(false);
    expect(holds('pincode', 'CONTAINS', '4000')).toBe(true);
    expect(holds('pincode', 'CONTAINS', '5600')).toBe(false);
  });

  it('orders only numbers and substring-matches only strings', () => {
    // A stored rule with the wrong type of value never matches rather than coercing.
    expect(holds('qty', 'GREATER_THAN', '2')).toBe(false);
    expect(holds('qty', 'LESS_OR_EQUAL', '9')).toBe(false);
    expect(holds('channel', 'GREATER_OR_EQUAL', 'A')).toBe(false);
    expect(holds('channel', 'LESS_THAN', 'Z')).toBe(false);
    expect(holds('qty', 'CONTAINS', 3)).toBe(false);
    expect(holds('brandId', 'CONTAINS', 'brand')).toBe(false);
    expect(holds('isFirstOrder', 'EQUALS', true)).toBe(true);
  });

  it('matches a multi-valued fact when any of its values satisfies the operator', () => {
    expect(holds('categoryId', 'EQUALS', 'cat-sofas')).toBe(true);
    expect(holds('categoryId', 'IN', ['cat-beds', 'cat-fabric-sofas'])).toBe(true);
    expect(holds('categoryId', 'IN', ['cat-beds'])).toBe(false);
    expect(holds('categoryId', 'NOT_EQUALS', 'cat-beds')).toBe(true);
    expect(holds('categoryId', 'NOT_EQUALS', 'cat-sofas')).toBe(false);
    expect(holds('categoryId', 'NOT_IN', ['cat-beds'])).toBe(true);
    expect(holds('categoryId', 'NOT_IN', ['cat-beds', 'cat-fabric-sofas'])).toBe(false);
    expect(holds('categoryId', 'CONTAINS', 'fabric')).toBe(true);
    expect(holds('categoryId', 'CONTAINS', 'leather')).toBe(false);
    // An ordering means nothing for a set of ids.
    expect(holds('categoryId', 'GREATER_THAN', 1)).toBe(false);
    // A product in no collection is in none of the listed ones, and in none of them at all.
    expect(holds('collectionId', 'IN', ['col-1'])).toBe(false);
    expect(holds('collectionId', 'NOT_IN', ['col-1'])).toBe(true);
  });

  it('says which comparison failed', () => {
    expect(evaluateCondition({ field: 'qty', operator: 'GREATER_THAN', value: 5 }, FACTS)).toEqual({
      matched: false,
      reason: 'qty GREATER_THAN 5 is false',
    });
    expect(
      evaluateCondition({ field: 'channel', operator: 'IN', value: ['APP', 'B2B'] }, FACTS),
    ).toEqual({ matched: false, reason: 'channel IN ["APP","B2B"] is false' });
  });

  it('matches an ANY group on one hit, and joins every reason when nothing hits', () => {
    const hit = evaluateConditionGroup(
      {
        match: 'ANY',
        conditions: [
          { field: 'qty', operator: 'GREATER_THAN', value: 10 },
          { field: 'channel', operator: 'EQUALS', value: 'WEB' },
        ],
      },
      FACTS,
    );
    expect(hit).toEqual({ matched: true });

    const miss = evaluateConditionGroup(
      {
        match: 'ANY',
        conditions: [
          { field: 'qty', operator: 'GREATER_THAN', value: 10 },
          { field: 'channel', operator: 'EQUALS', value: 'APP' },
        ],
      },
      FACTS,
    );
    expect(miss).toEqual({
      matched: false,
      reason: 'qty GREATER_THAN 10 is false and channel EQUALS "APP" is false',
    });
  });

  it('matches a missing or empty group, and an ALL group reports its first failure', () => {
    expect(evaluateConditionGroup(null, FACTS)).toEqual({ matched: true });
    expect(evaluateConditionGroup(undefined, FACTS)).toEqual({ matched: true });
    expect(evaluateConditionGroup({ match: 'ALL', conditions: [] }, FACTS)).toEqual({
      matched: true,
    });

    const all = evaluateConditionGroup(
      {
        match: 'ALL',
        conditions: [
          { field: 'qty', operator: 'GREATER_OR_EQUAL', value: 1 },
          { field: 'weekday', operator: 'IN', value: [0, 6] },
          { field: 'channel', operator: 'EQUALS', value: 'APP' },
        ],
      },
      FACTS,
    );
    expect(all).toEqual({ matched: false, reason: 'weekday IN [0,6] is false' });
  });
});

/* ------------------------------------------------ what an opening window reaches */

describe('the products a price window reaches when it opens', () => {
  // 11:30 IST on 12 March 2031; the span around it stays inside that IST day.
  const OPENS = new Date('2031-03-12T06:00:00.000Z');
  const FROM = new Date('2031-03-12T05:00:00.000Z');
  const TO = new Date('2031-03-12T07:00:00.000Z');
  const tag = Date.now().toString(36);

  let variantProductId = '';
  let variantId = '';
  let listedProductId = '';
  let listedVariantProductId = '';
  let listedVariantId = '';
  let parentCategoryId = '';
  let categoryReach: string[] = [];
  let attributeValueId = '';
  let attributeReach: string[] = [];

  async function liveVariantOf(slug: string): Promise<{ productId: string; variantId: string }> {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug },
      include: { variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' }, take: 1 } },
    });
    expect(product.variants, slug).toHaveLength(1);
    return { productId: product.id, variantId: product.variants[0]!.id };
  }

  beforeAll(async () => {
    ({ productId: variantProductId, variantId } = await liveVariantOf('nilgiri-rocking-chair'));
    listedProductId = (await liveVariantOf('mahseer-counter-stool')).productId;
    ({ productId: listedVariantProductId, variantId: listedVariantId } =
      await liveVariantOf('konark-storage-bench'));

    // A parent category, so the rule must reach what is linked anywhere below it.
    const child = await prisma.category.findFirstOrThrow({
      where: { deletedAt: null, parentId: { not: null }, products: { some: {} } },
      select: { parentId: true },
    });
    const parent = await prisma.category.findUniqueOrThrow({ where: { id: child.parentId! } });
    parentCategoryId = parent.id;
    const subtree = await prisma.category.findMany({
      where: { OR: [{ path: parent.path }, { path: { startsWith: `${parent.path}/` } }] },
      select: { id: true },
    });
    const links = await prisma.productCategory.findMany({
      where: { categoryId: { in: subtree.map((row) => row.id) } },
      select: { productId: true, categoryId: true },
    });
    categoryReach = [...new Set(links.map((link) => link.productId))];
    expect(links.some((link) => link.categoryId !== parent.id)).toBe(true);

    const option = await prisma.variantAttributeValue.findFirstOrThrow({
      select: { attributeValueId: true },
    });
    attributeValueId = option.attributeValueId;
    const carriers = await prisma.variantAttributeValue.findMany({
      where: { attributeValueId },
      select: { variant: { select: { productId: true } } },
    });
    attributeReach = [...new Set(carriers.map((row) => row.variant.productId))];
    expect(attributeReach.length).toBeGreaterThan(0);
  });

  it('reaches the products named by a variant, category or option rule and a price list', async () => {
    const rule = (
      name: string,
      target: { scope: string; variantId?: string; categoryId?: string; attributeValueId?: string },
    ) =>
      prisma.priceAdjustment.create({
        data: {
          name: `${name} ${tag}`,
          adjustmentType: 'PERCENT',
          valueBp: -500,
          startsAt: OPENS,
          ...target,
        },
      });

    await rule('Variant window', { scope: 'VARIANT', variantId });
    await rule('Category window', { scope: 'CATEGORY', categoryId: parentCategoryId });
    await rule('Option window', { scope: 'ATTRIBUTE_VALUE', attributeValueId });
    // Applied by the configurator, never by the engine: it re-prices no listing.
    await rule('Configurator window', { scope: 'CUSTOMIZATION' });

    await prisma.priceList.create({
      data: {
        code: `COV_WINDOW_${tag.toUpperCase()}`,
        name: 'Window list',
        startsAt: OPENS,
        items: {
          create: [
            { productId: listedProductId, pricePaise: 1_234_500 },
            { variantId: listedVariantId, pricePaise: 2_345_600 },
          ],
        },
      },
    });

    const plan = await listingReconciler.plan(FROM, TO);
    expect(plan.windows).toBe(5);
    expect(plan.checkoutRules).toBe(0);
    expect(plan.reach).not.toBe('ALL');

    const expected = new Set([
      variantProductId,
      listedProductId,
      listedVariantProductId,
      ...categoryReach,
      ...attributeReach,
    ]);
    expect([...(plan.reach as string[])].sort()).toEqual([...expected].sort());

    // The same rules, a span that ends before they open: nothing crossed, nothing to re-price.
    const before = await listingReconciler.plan(
      new Date(FROM.getTime() - 3_600_000),
      new Date(FROM.getTime() - 60_000),
    );
    expect(before).toEqual({ reach: [], windows: 0, checkoutRules: 0 });
  });

  it('reaches nothing for a rule without its target or with a variant that is gone', async () => {
    const none = { categoryId: null, productId: null, variantId: null, attributeValueId: null };

    expect(await priceScheduleRepository.productsForRule({ scope: 'GLOBAL', ...none })).toBe('ALL');
    for (const scope of ['PRODUCT', 'VARIANT', 'CATEGORY', 'ATTRIBUTE_VALUE', 'CUSTOMIZATION']) {
      expect(await priceScheduleRepository.productsForRule({ scope, ...none }), scope).toEqual([]);
    }
    expect(
      await priceScheduleRepository.productsForRule({
        scope: 'VARIANT',
        ...none,
        variantId: 'cvariantthatisgone000000',
      }),
    ).toEqual([]);
    expect(await priceScheduleRepository.productsForPriceLists([])).toEqual([]);
  });
});

describe('the rules a span crosses without re-pricing a listing', () => {
  // 11:30 IST on 1 July 2031; the first span stays inside that IST day, the second crosses
  // midnight in India (23:30 to 00:30 IST) while staying inside one UTC day.
  const OPENS = new Date('2031-07-01T06:00:00.000Z');
  const SAME_DAY = [new Date('2031-07-01T05:00:00.000Z'), new Date('2031-07-01T07:00:00.000Z')];
  const MIDNIGHT = [new Date('2031-07-01T18:00:00.000Z'), new Date('2031-07-01T19:00:00.000Z')];
  const tag = Date.now().toString(36).toUpperCase();
  // Reads the weekday, so it changes at every IST midnight, but never matches a real line.
  const readsWeekday = JSON.stringify({
    match: 'ALL',
    conditions: [
      { field: 'weekday', operator: 'IN', value: [0, 1, 2, 3, 4, 5, 6] },
      { field: 'qty', operator: 'GREATER_OR_EQUAL', value: 999 },
    ],
  });
  const neverMatches = JSON.stringify({
    match: 'ALL',
    conditions: [{ field: 'qty', operator: 'GREATER_OR_EQUAL', value: 999 }],
  });
  const onePercent = JSON.stringify([{ type: 'PERCENT', valueBp: 100 }]);

  it('counts checkout rules whose window crosses it, and weekday ones only across IST midnight', async () => {
    const weekdayProduct = await prisma.product.findUniqueOrThrow({
      where: { slug: 'coorg-outdoor-lounger' },
    });

    await prisma.discountRule.create({
      data: {
        code: `COV_OPENS_${tag}`,
        name: 'Opens in the span',
        scope: 'LINE',
        conditionsJson: neverMatches,
        actionsJson: onePercent,
        startsAt: OPENS,
      },
    });
    await prisma.coupon.create({
      data: {
        code: `COVAUTO${tag}`,
        name: 'Auto-applied, ends in the span',
        type: 'PERCENT',
        valueBp: 100,
        isAutoApply: true,
        startsAt: new Date('2031-06-30T00:00:00.000Z'),
        endsAt: new Date(OPENS.getTime() + 30 * 60_000),
      },
    });
    // A coupon the shopper has to type shows on no product page: its window drops no cache.
    await prisma.coupon.create({
      data: {
        code: `COVTYPED${tag}`,
        name: 'Typed, opens in the span',
        type: 'PERCENT',
        valueBp: 100,
        startsAt: OPENS,
      },
    });
    await prisma.discountRule.create({
      data: {
        code: `COV_WEEKDAY_${tag}`,
        name: 'Reads the weekday',
        scope: 'LINE',
        conditionsJson: readsWeekday,
        actionsJson: onePercent,
      },
    });
    await prisma.priceAdjustment.create({
      data: {
        name: `Weekday adjustment ${tag}`,
        scope: 'PRODUCT',
        productId: weekdayProduct.id,
        adjustmentType: 'PERCENT',
        valueBp: -100,
        conditionsJson: readsWeekday,
      },
    });

    expect(await listingReconciler.plan(SAME_DAY[0]!, SAME_DAY[1]!)).toEqual({
      reach: [],
      windows: 0,
      checkoutRules: 2,
    });
    expect(await listingReconciler.plan(MIDNIGHT[0]!, MIDNIGHT[1]!)).toEqual({
      reach: [weekdayProduct.id],
      windows: 1,
      checkoutRules: 1,
    });
  });

  it('counts the live rules that read a fact a category, collection or option write can move', async () => {
    const counts = async () => ({
      categoryId: await priceScheduleRepository.countRulesReading('categoryId'),
      collectionId: await priceScheduleRepository.countRulesReading('collectionId'),
      attributeValueId: await priceScheduleRepository.countRulesReading('attributeValueId'),
    });
    const before = await counts();

    const category = await prisma.category.findFirstOrThrow({ where: { deletedAt: null } });
    const option = await prisma.variantAttributeValue.findFirstOrThrow();
    const base = { adjustmentType: 'PERCENT', valueBp: -100 };

    // A CATEGORY or ATTRIBUTE_VALUE scope reads the fact; so does a condition on it.
    await prisma.priceAdjustment.create({
      data: { ...base, name: `By category ${tag}`, scope: 'CATEGORY', categoryId: category.id },
    });
    await prisma.priceAdjustment.create({
      data: {
        ...base,
        name: `By option ${tag}`,
        scope: 'ATTRIBUTE_VALUE',
        attributeValueId: option.attributeValueId,
      },
    });
    await prisma.priceAdjustment.create({
      data: {
        ...base,
        name: `By collection condition ${tag}`,
        scope: 'GLOBAL',
        conditionsJson: JSON.stringify({
          match: 'ALL',
          conditions: [
            { field: 'collectionId', operator: 'IN', value: ['ccollectionnone00000000'] },
          ],
        }),
      },
    });
    // A switched-off rule reads nothing.
    await prisma.priceAdjustment.create({
      data: {
        ...base,
        name: `Inactive by category ${tag}`,
        scope: 'CATEGORY',
        categoryId: category.id,
        isActive: false,
      },
    });

    expect(await counts()).toEqual({
      categoryId: before.categoryId + 1,
      collectionId: before.collectionId + 1,
      attributeValueId: before.attributeValueId + 1,
    });
  });
});
