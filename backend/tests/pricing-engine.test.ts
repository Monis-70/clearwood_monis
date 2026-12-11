import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  allocateProportionally,
  applyBasisPoints,
  gstFromInclusive,
  gstOnTaxable,
  splitPaise,
} from '@shared/money';
import type {
  DiscountAction,
  PriceComponent,
  PriceRequest,
  PricingAdjustment,
  PricingContext,
  PricingLineContext,
  PricingSettings,
  RuleConditionGroup,
} from '@shared/types/pricing';

import {
  PricingInvariantError,
  calculate,
  pricingEngine,
} from '../src/modules/pricing/pricing.engine';
import { evaluateConditionGroup } from '../src/modules/pricing/condition.evaluator';
import { sortAdjustments } from '../src/modules/pricing/adjustment.matcher';

/**
 * Prompt 6 — the pure engine. No database, no network: every input is a fixture, so these tests
 * pin the arithmetic itself rather than the plumbing around it.
 */

const NOW = '2026-06-15T10:00:00.000Z';

const SETTINGS: PricingSettings = {
  pricesIncludeTax: false,
  sellerStateCode: 'MH',
  defaultPlaceOfSupply: 'MH',
  shippingTaxable: false,
  shippingTaxRateBp: 1800,
  roundTotalToRupee: false,
  freeShippingThresholdPaise: 5_000_000,
  showSavingsBadge: true,
  minOrderValuePaise: 0,
};

function adjustment(overrides: Partial<PricingAdjustment> & { id: string }): PricingAdjustment {
  return {
    name: overrides.name ?? overrides.id,
    scope: 'GLOBAL',
    adjustmentType: 'FIXED_AMOUNT',
    basis: 'BASE',
    priority: 100,
    valuePaise: null,
    valueBp: null,
    categoryId: null,
    productId: null,
    variantId: null,
    attributeId: null,
    attributeValueId: null,
    customerGroupId: null,
    channel: 'ALL',
    minQty: null,
    maxQty: null,
    startsAt: null,
    endsAt: null,
    conditions: null,
    ...overrides,
  };
}

function line(overrides: Partial<PricingLineContext> = {}): PricingLineContext {
  return {
    lineId: 'L1',
    productId: 'prod-1',
    productName: 'Test Sofa',
    productSlug: 'test-sofa',
    variantId: 'var-1',
    variantSku: 'TEST-1',
    baseUnitPaise: 1_000_000,
    listPricePaise: null,
    categoryIds: ['cat-sofas', 'cat-fabric-sofas'],
    collectionIds: [],
    brandId: 'brand-1',
    optionValueIds: [],
    taxClass: { id: 'tax-18', code: 'GST_18', rateBp: 1800, hsnCode: '9401' },
    isMadeToOrder: false,
    leadTimeDays: null,
    weightGrams: 10_000,
    adjustments: [],
    tiers: [],
    priceListItems: [],
    ...overrides,
  };
}

function context(overrides: Partial<PricingContext> = {}): PricingContext {
  return {
    settings: SETTINGS,
    customerGroup: null,
    customerId: null,
    isFirstOrder: true,
    channel: 'WEB',
    buyerStateCode: 'MH',
    pincode: '400001',
    lines: [line()],
    coupon: null,
    autoCoupons: [],
    discountRules: [],
    shippingRates: [],
    shippingZoneCode: null,
    ...overrides,
  };
}

function request(qty = 1, overrides: Partial<PriceRequest> = {}): PriceRequest {
  return {
    lines: [{ lineId: 'L1', productId: 'prod-1', variantId: 'var-1', qty }],
    channel: 'WEB',
    now: NOW,
    ...overrides,
  };
}

describe('engine purity', () => {
  it('returns an identical breakdown, contextHash included, for identical inputs', () => {
    const ctx = context();
    const first = calculate(ctx, request()).breakdown;
    const second = calculate(ctx, request()).breakdown;

    expect(second).toStrictEqual(first);
    expect(second.contextHash).toBe(first.contextHash);
  });

  it('only changes date-windowed rules when `now` moves', () => {
    const dated = adjustment({
      id: 'adj-festive',
      name: 'Festive 10% off',
      adjustmentType: 'PERCENT',
      basis: 'BASE',
      valueBp: -1000,
      startsAt: '2026-10-01T00:00:00.000Z',
      endsAt: '2026-11-15T00:00:00.000Z',
    });

    const ctx = context({ lines: [line({ adjustments: [dated] })] });

    const before = calculate(ctx, request(1, { now: '2026-06-15T10:00:00.000Z' })).breakdown;
    const during = calculate(ctx, request(1, { now: '2026-10-20T10:00:00.000Z' })).breakdown;

    expect(before.lines[0]!.unitPricePaise).toBe(1_000_000);
    expect(during.lines[0]!.unitPricePaise).toBe(900_000);
  });

  it('reads a weekday rule by the IST day, whatever the UTC day (A-035 class)', () => {
    // Thursdays only. 1 April 2027 is a Thursday in India from 00:00 IST, while UTC still reads
    // Wednesday 31 March until 05:30 IST.
    const thursdays = adjustment({
      id: 'adj-thursday',
      adjustmentType: 'PERCENT',
      basis: 'BASE',
      valueBp: -1000,
      conditions: {
        match: 'ALL',
        conditions: [{ field: 'weekday', operator: 'EQUALS', value: 4 }],
      },
    });
    const ctx = context({ lines: [line({ adjustments: [thursdays] })] });
    const priceAt = (now: string) =>
      calculate(ctx, request(1, { now })).breakdown.lines[0]!.unitPricePaise;

    expect(priceAt('2027-03-31T18:29:59.999Z')).toBe(1_000_000); // Wednesday, 23:59 IST
    expect(priceAt('2027-03-31T19:00:00.000Z')).toBe(900_000); // Thursday, 00:30 IST
    expect(priceAt('2027-04-01T18:30:00.000Z')).toBe(1_000_000); // Friday, 00:00 IST
  });

  it('imports no database client', async () => {
    // A single accidental Prisma import would make the engine unreplayable and untestable.
    const source = await import('node:fs/promises').then((fs) =>
      fs.readFile(
        path.join(__dirname, '..', 'src', 'modules', 'pricing', 'pricing.engine.ts'),
        'utf8',
      ),
    );

    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    expect(code).not.toMatch(/from '.*config\/prisma'/);
    expect(code).not.toMatch(/@prisma\/client/);
    expect(code).not.toMatch(/Date\.now\(\)/);
    expect(code).not.toMatch(/container'/);
  });
});

describe('adjustment types', () => {
  it('FIXED_AMOUNT adds a flat amount per unit', () => {
    const ctx = context({
      lines: [
        line({
          adjustments: [
            adjustment({ id: 'a', adjustmentType: 'FIXED_AMOUNT', valuePaise: 450_000 }),
          ],
        }),
      ],
    });

    const { breakdown } = calculate(ctx, request(2));
    expect(breakdown.lines[0]!.unitPricePaise).toBe(1_450_000);
    expect(breakdown.lines[0]!.subtotalPaise).toBe(2_900_000);
  });

  it('PER_UNIT charges the configured amount on every unit', () => {
    const ctx = context({
      lines: [
        line({
          adjustments: [adjustment({ id: 'a', adjustmentType: 'PER_UNIT', valuePaise: 30_000 })],
        }),
      ],
    });

    const { breakdown } = calculate(ctx, request(3));
    expect(breakdown.lines[0]!.unitPricePaise).toBe(1_030_000);
    expect(breakdown.lines[0]!.subtotalPaise).toBe(3_090_000);
  });

  it('PERCENT on BASE uses the step-3 price, not the running one', () => {
    const ctx = context({
      lines: [
        line({
          adjustments: [
            adjustment({
              id: 'a1',
              priority: 10,
              adjustmentType: 'FIXED_AMOUNT',
              valuePaise: 500_000,
            }),
            adjustment({
              id: 'a2',
              priority: 20,
              adjustmentType: 'PERCENT',
              basis: 'BASE',
              valueBp: 1000,
            }),
          ],
        }),
      ],
    });

    // 10,000 + 5,000 = 15,000, then 10% of the BASE 10,000 = +1,000 -> 16,000
    const { breakdown } = calculate(ctx, request());
    expect(breakdown.lines[0]!.unitPricePaise).toBe(1_600_000);
  });

  it('PERCENT on RUNNING_SUBTOTAL uses the price so far', () => {
    const ctx = context({
      lines: [
        line({
          adjustments: [
            adjustment({
              id: 'a1',
              priority: 10,
              adjustmentType: 'FIXED_AMOUNT',
              valuePaise: 500_000,
            }),
            adjustment({
              id: 'a2',
              priority: 20,
              adjustmentType: 'PERCENT',
              basis: 'RUNNING_SUBTOTAL',
              valueBp: 1000,
            }),
          ],
        }),
      ],
    });

    // 10,000 + 5,000 = 15,000, then 10% of 15,000 = +1,500 -> 16,500
    const { breakdown } = calculate(ctx, request());
    expect(breakdown.lines[0]!.unitPricePaise).toBe(1_650_000);
  });

  it('MULTIPLIER scales the running price', () => {
    const ctx = context({
      lines: [
        line({
          adjustments: [adjustment({ id: 'a', adjustmentType: 'MULTIPLIER', valueBp: 13_000 })],
        }),
      ],
    });

    const { breakdown } = calculate(ctx, request());
    expect(breakdown.lines[0]!.unitPricePaise).toBe(1_300_000);
  });
});

describe('ordering', () => {
  it('sorts by priority, then scope specificity, then id', () => {
    const sorted = sortAdjustments([
      adjustment({ id: 'z', scope: 'PRODUCT', priority: 50 }),
      adjustment({ id: 'a', scope: 'PRODUCT', priority: 50 }),
      adjustment({ id: 'b', scope: 'GLOBAL', priority: 50 }),
      adjustment({ id: 'c', scope: 'VARIANT', priority: 10 }),
    ]).map((row) => row.id);

    expect(sorted).toStrictEqual(['c', 'b', 'a', 'z']);
  });

  it('applies conflicting rules in that exact order', () => {
    const ctx = context({
      lines: [
        line({
          adjustments: [
            adjustment({
              id: 'second',
              scope: 'PRODUCT',
              productId: 'prod-1',
              priority: 20,
              adjustmentType: 'PERCENT',
              basis: 'RUNNING_SUBTOTAL',
              valueBp: 1000,
            }),
            adjustment({
              id: 'first',
              scope: 'GLOBAL',
              priority: 10,
              adjustmentType: 'FIXED_AMOUNT',
              valuePaise: 100_000,
            }),
          ],
        }),
      ],
    });

    // 10,000 + 1,000 = 11,000, then +10% = 12,100
    const { breakdown } = calculate(ctx, request());
    expect(breakdown.lines[0]!.unitPricePaise).toBe(1_210_000);
  });
});

describe('scope matching', () => {
  it('applies a category rule through the ancestor path', () => {
    const ctx = context({
      lines: [
        line({
          adjustments: [
            adjustment({
              id: 'sofas',
              scope: 'CATEGORY',
              categoryId: 'cat-sofas',
              adjustmentType: 'FIXED_AMOUNT',
              valuePaise: -100_000,
            }),
          ],
        }),
      ],
    });

    expect(calculate(ctx, request()).breakdown.lines[0]!.unitPricePaise).toBe(900_000);
  });

  it('ignores a rule on a sibling category', () => {
    const ctx = context({
      lines: [
        line({
          adjustments: [
            adjustment({
              id: 'beds',
              scope: 'CATEGORY',
              categoryId: 'cat-beds',
              adjustmentType: 'FIXED_AMOUNT',
              valuePaise: -100_000,
            }),
          ],
        }),
      ],
    });

    expect(calculate(ctx, request()).breakdown.lines[0]!.unitPricePaise).toBe(1_000_000);
  });

  it('applies an attribute rule only when that option is selected', () => {
    const leather = adjustment({
      id: 'leather',
      scope: 'ATTRIBUTE_VALUE',
      attributeValueId: 'val-genuine-leather',
      adjustmentType: 'FIXED_AMOUNT',
      valuePaise: 450_000,
    });

    const without = context({ lines: [line({ adjustments: [leather] })] });
    const withOption = context({
      lines: [line({ adjustments: [leather], optionValueIds: ['val-genuine-leather'] })],
    });

    expect(calculate(without, request()).breakdown.lines[0]!.unitPricePaise).toBe(1_000_000);
    expect(calculate(withOption, request()).breakdown.lines[0]!.unitPricePaise).toBe(1_450_000);
  });

  it('honours qty windows, channel and customer group', () => {
    const bulk = adjustment({
      id: 'bulk',
      minQty: 5,
      adjustmentType: 'FIXED_AMOUNT',
      valuePaise: -50_000,
    });
    const ctx = context({ lines: [line({ adjustments: [bulk] })] });

    expect(calculate(ctx, request(4)).breakdown.lines[0]!.unitPricePaise).toBe(1_000_000);
    expect(calculate(ctx, request(5)).breakdown.lines[0]!.unitPricePaise).toBe(950_000);
  });
});

describe('price lists and tiers', () => {
  it('a price list replaces the base price', () => {
    const ctx = context({
      lines: [
        line({
          priceListItems: [
            {
              id: 'pli-1',
              priceListId: 'pl-1',
              priceListCode: 'TRADE',
              priceListPriority: 100,
              productId: 'prod-1',
              variantId: null,
              minQty: 1,
              pricePaise: 800_000,
            },
          ],
        }),
      ],
    });

    expect(calculate(ctx, request()).breakdown.lines[0]!.unitPricePaise).toBe(800_000);
  });

  it('the higher-priority price list wins', () => {
    const ctx = context({
      lines: [
        line({
          priceListItems: [
            {
              id: 'a',
              priceListId: 'pl-1',
              priceListCode: 'LOW',
              priceListPriority: 10,
              productId: 'prod-1',
              variantId: null,
              minQty: 1,
              pricePaise: 900_000,
            },
            {
              id: 'b',
              priceListId: 'pl-2',
              priceListCode: 'HIGH',
              priceListPriority: 200,
              productId: 'prod-1',
              variantId: null,
              minQty: 1,
              pricePaise: 700_000,
            },
          ],
        }),
      ],
    });

    expect(calculate(ctx, request()).breakdown.lines[0]!.unitPricePaise).toBe(700_000);
  });

  it('a tier applies exactly at minQty and never stacks', () => {
    const ctx = context({
      lines: [
        line({
          tiers: [
            {
              id: 't2',
              productId: 'prod-1',
              variantId: null,
              customerGroupId: null,
              minQty: 2,
              pricePaise: null,
              discountBp: 500,
            },
            {
              id: 't5',
              productId: 'prod-1',
              variantId: null,
              customerGroupId: null,
              minQty: 5,
              pricePaise: null,
              discountBp: 1000,
            },
          ],
        }),
      ],
    });

    expect(calculate(ctx, request(1)).breakdown.lines[0]!.unitPricePaise).toBe(1_000_000);
    expect(calculate(ctx, request(2)).breakdown.lines[0]!.unitPricePaise).toBe(950_000);
    expect(calculate(ctx, request(4)).breakdown.lines[0]!.unitPricePaise).toBe(950_000);
    // Only the qty-5 tier applies — the two discounts never compound.
    expect(calculate(ctx, request(5)).breakdown.lines[0]!.unitPricePaise).toBe(900_000);
  });

  it('a tier with pricePaise replaces the base the adjustments then work from', () => {
    const ctx = context({
      lines: [
        line({
          tiers: [
            {
              id: 't5',
              productId: 'prod-1',
              variantId: null,
              customerGroupId: null,
              minQty: 5,
              pricePaise: 800_000,
              discountBp: null,
            },
          ],
          adjustments: [
            adjustment({ id: 'pct', adjustmentType: 'PERCENT', basis: 'BASE', valueBp: 1000 }),
          ],
        }),
      ],
    });

    // Tier replaces 10,000 with 8,000; BASE for the percentage is therefore 8,000 -> +800
    expect(calculate(ctx, request(5)).breakdown.lines[0]!.unitPricePaise).toBe(880_000);
  });

  it('the price list is resolved before the tier discount applies to it', () => {
    const ctx = context({
      lines: [
        line({
          priceListItems: [
            {
              id: 'pli',
              priceListId: 'pl',
              priceListCode: 'TRADE',
              priceListPriority: 100,
              productId: 'prod-1',
              variantId: null,
              minQty: 1,
              pricePaise: 800_000,
            },
          ],
          tiers: [
            {
              id: 't2',
              productId: 'prod-1',
              variantId: null,
              customerGroupId: null,
              minQty: 2,
              pricePaise: null,
              discountBp: 1000,
            },
          ],
        }),
      ],
    });

    // 8,000 from the list, then 10% off that = 7,200
    expect(calculate(ctx, request(2)).breakdown.lines[0]!.unitPricePaise).toBe(720_000);
  });

  it('ignores a tier belonging to another customer group', () => {
    const ctx = context({
      customerGroup: {
        id: 'grp-retail',
        code: 'RETAIL',
        name: 'Retail',
        priority: 10,
        discountBp: null,
      },
      lines: [
        line({
          tiers: [
            {
              id: 't',
              productId: 'prod-1',
              variantId: null,
              customerGroupId: 'grp-trade',
              minQty: 2,
              pricePaise: null,
              discountBp: 2000,
            },
          ],
        }),
      ],
    });

    expect(calculate(ctx, request(5)).breakdown.lines[0]!.unitPricePaise).toBe(1_000_000);
  });
});

describe('tax', () => {
  it('exclusive tax adds GST on top', () => {
    const { breakdown } = calculate(context(), request());

    expect(breakdown.lines[0]!.taxPaise).toBe(180_000);
    expect(breakdown.grandTotalPaise).toBe(1_180_000);
  });

  it('inclusive tax extracts GST from the same shown price', () => {
    const ctx = context({
      settings: { ...SETTINGS, pricesIncludeTax: true },
      lines: [line({ baseUnitPaise: 1_180_000 })],
    });

    const { breakdown } = calculate(ctx, request());

    // ₹11,800 inclusive of 18% contains ₹1,800 of tax and the same ₹11,800 total.
    expect(breakdown.lines[0]!.taxPaise).toBe(180_000);
    expect(breakdown.lines[0]!.taxablePaise).toBe(1_000_000);
    expect(breakdown.grandTotalPaise).toBe(1_180_000);
  });

  it('splits CGST and SGST in half intra-state, and their sum equals the IGST equivalent', () => {
    const intra = calculate(context(), request()).breakdown;
    const inter = calculate(context({ buyerStateCode: 'KA' }), request()).breakdown;

    expect(intra.taxSplit.cgstPaise).toBe(90_000);
    expect(intra.taxSplit.sgstPaise).toBe(90_000);
    expect(intra.taxSplit.igstPaise).toBe(0);

    expect(inter.taxSplit.igstPaise).toBe(180_000);
    expect(intra.taxSplit.cgstPaise + intra.taxSplit.sgstPaise).toBe(inter.taxSplit.igstPaise);
    expect(intra.grandTotalPaise).toBe(inter.grandTotalPaise);
  });

  it('falls back to the default place of supply and flags it', () => {
    const { breakdown } = calculate(context({ buyerStateCode: null }), request());

    expect(breakdown.placeOfSupply.isFallback).toBe(true);
    expect(breakdown.placeOfSupply.buyerStateCode).toBe('MH');
    expect(breakdown.placeOfSupply.isIntraState).toBe(true);
  });

  it('charges nothing for a zero-rated class and carries the HSN through', () => {
    const ctx = context({
      lines: [line({ taxClass: { id: 'tax-0', code: 'GST_0', rateBp: 0, hsnCode: '9403' } })],
    });

    const { breakdown } = calculate(ctx, request());
    expect(breakdown.taxPaise).toBe(0);
    expect(breakdown.lines[0]!.hsnCode).toBe('9403');
  });

  // A-076 (lead decision D1): CGST and SGST are each the taxable value at half the rate, rounded
  // half-up, and the line's tax is their sum.
  it('computes CGST and SGST each on the taxable value, so they are equal (A-076)', () => {
    const { breakdown } = calculate(
      context({ lines: [line({ baseUnitPaise: 56_108 })] }),
      request(),
    );

    // 56,108 x 9 % = 5,049.72 for each half; 18 % rounded once (10,099) split 5,049 + 5,050.
    expect(breakdown.lines[0]!.taxSplit).toEqual({
      cgstPaise: 5_050,
      sgstPaise: 5_050,
      igstPaise: 0,
    });
    expect(breakdown.lines[0]!.taxPaise).toBe(10_100);
    expect(breakdown.taxSplit.cgstPaise).toBe(breakdown.taxSplit.sgstPaise);
  });

  it('moves a whole-rupee total by a rupee at the boundary, and only intra-state (D1)', () => {
    const settings = { ...SETTINGS, roundTotalToRupee: true };
    const lines = [line({ baseUnitPaise: 100_127 })];

    const intra = calculate(context({ settings, lines }), request()).breakdown;
    const inter = calculate(
      context({ settings, lines, buyerStateCode: 'KA' }),
      request(),
    ).breakdown;

    // 100,127 x 9 % = 9,011.43 twice: 18,022, so 118,149 rounds DOWN to 118,100.
    expect(intra.taxPaise).toBe(18_022);
    expect(intra.grandTotalPaise).toBe(118_100);
    // IGST is the full rate rounded once: 18,022.86 is 18,023, so 118,150 rounds UP to 118,200.
    expect(inter.taxPaise).toBe(18_023);
    expect(inter.grandTotalPaise).toBe(118_200);
  });

  it('rounds each half up at exactly half a paisa (D1)', () => {
    // 50 paise x 9 % = 4.5 for each half, so 5 + 5; IGST 50 x 18 % = 9 exactly.
    expect(gstOnTaxable(50, 1_800, true)).toEqual({
      taxPaise: 10,
      cgstPaise: 5,
      sgstPaise: 5,
      igstPaise: 0,
    });
    expect(gstOnTaxable(50, 1_800, false)).toEqual({
      taxPaise: 9,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 9,
    });
  });

  it('keeps every head within half a paisa of exact, over 5,000 seeded values (D1)', () => {
    let state = 0x5eed_0076;
    const next = (bound: number) => {
      // mulberry32: the same 5,000 cases on every run.
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * bound);
    };
    const rates = [0, 25, 300, 500, 1_200, 1_800, 2_800];

    for (let index = 0; index < 5_000; index += 1) {
      const value = next(index % 2 === 0 ? 10_000 : 500_000_000);
      const rateBp = rates[next(rates.length)]!;
      const exact = value * rateBp; // the tax x 10,000

      const intra = gstOnTaxable(value, rateBp, true);
      expect(intra.cgstPaise).toBe(intra.sgstPaise);
      expect(intra.taxPaise).toBe(intra.cgstPaise + intra.sgstPaise);
      expect(intra.igstPaise).toBe(0);
      // Each half within half a paisa of its exact value, so the tax within one paisa.
      expect(Math.abs(intra.cgstPaise * 20_000 - exact)).toBeLessThanOrEqual(10_000);
      expect(Math.abs(intra.taxPaise * 10_000 - exact)).toBeLessThanOrEqual(10_000);

      const inter = gstOnTaxable(value, rateBp, false);
      expect(inter.taxPaise).toBe(inter.igstPaise);
      expect(Math.abs(inter.igstPaise * 10_000 - exact)).toBeLessThanOrEqual(5_000);

      for (const intraState of [true, false]) {
        const inclusive = gstFromInclusive(value, rateBp, intraState);
        expect(inclusive.taxablePaise + inclusive.taxPaise).toBe(value);
        expect(inclusive.cgstPaise + inclusive.sgstPaise + inclusive.igstPaise).toBe(
          inclusive.taxPaise,
        );
        expect(inclusive.cgstPaise).toBe(inclusive.sgstPaise);
      }
    }
  });
});

describe('shipping', () => {
  const rate = {
    id: 'rate-1',
    zoneId: 'zone-1',
    zoneCode: 'METRO',
    method: 'STANDARD' as const,
    name: 'Standard delivery',
    conditionType: 'PRICE',
    minValue: null,
    maxValue: null,
    basePaise: 49_900,
    perUnitPaise: null,
    freeAbovePaise: 5_000_000,
    etaMinDays: 2,
    etaMaxDays: 5,
    priority: 10,
  };

  it('charges the matching rate and zeroes it above the free threshold', () => {
    const charged = calculate(context({ shippingRates: [rate] }), request()).breakdown;
    expect(charged.shippingPaise).toBe(49_900);

    const free = calculate(
      context({ shippingRates: [rate], lines: [line({ baseUnitPaise: 6_000_000 })] }),
      request(),
    ).breakdown;
    expect(free.shippingPaise).toBe(0);
  });

  it('picks the band whose condition matches the cart weight', () => {
    const light = {
      ...rate,
      id: 'light',
      conditionType: 'WEIGHT',
      minValue: 0,
      maxValue: 20_000,
      basePaise: 49_900,
      priority: 10,
    };
    const heavy = {
      ...rate,
      id: 'heavy',
      conditionType: 'WEIGHT',
      minValue: 20_001,
      maxValue: null,
      basePaise: 99_900,
      priority: 20,
    };

    const heavyCart = context({
      shippingRates: [light, heavy],
      lines: [line({ weightGrams: 68_000 })],
    });

    expect(calculate(heavyCart, request()).breakdown.shippingPaise).toBe(99_900);
  });

  it('a FREE_SHIPPING coupon zeroes the charge', () => {
    const ctx = context({
      shippingRates: [rate],
      coupon: {
        id: 'c1',
        code: 'FREESHIP',
        name: 'Free delivery',
        type: 'FREE_SHIPPING',
        valueBp: null,
        valuePaise: null,
        minSubtotalPaise: null,
        maxDiscountPaise: null,
        isStackable: true,
        isAutoApply: false,
        firstOrderOnly: false,
        appliesTo: null,
        termsText: null,
      },
    });

    const { breakdown } = calculate(ctx, request());
    expect(breakdown.shippingPaise).toBe(0);
    expect(breakdown.appliedCouponCode).toBe('FREESHIP');
  });

  /** BC-44 - the cart-level SHIPPING components of a breakdown. */
  const delivery = (breakdown: { components: PriceComponent[] }) =>
    breakdown.components.filter((component) => component.kind === 'SHIPPING');

  it('says free delivery with a zero SHIPPING component, whatever made it free (BC-44)', () => {
    const freeCoupon = {
      id: 'c1',
      code: 'FREESHIP',
      name: 'Free delivery',
      type: 'FREE_SHIPPING' as const,
      valueBp: null,
      valuePaise: null,
      minSubtotalPaise: null,
      maxDiscountPaise: null,
      isStackable: true,
      isAutoApply: false,
      firstOrderOnly: false,
      appliesTo: null,
      termsText: null,
    };
    const cases = [
      {
        reason: 'THRESHOLD',
        ctx: context({ shippingRates: [rate], lines: [line({ baseUnitPaise: 6_000_000 })] }),
      },
      { reason: 'COUPON', ctx: context({ shippingRates: [rate], coupon: freeCoupon }) },
      { reason: 'RATE', ctx: context({ shippingRates: [{ ...rate, basePaise: 0 }] }) },
    ];

    for (const { reason, ctx } of cases) {
      const { breakdown } = calculate(ctx, request());
      expect(breakdown.shippingPaise, reason).toBe(0);
      expect(delivery(breakdown), reason).toEqual([
        {
          code: 'SHIP_STANDARD',
          label: 'Standard delivery',
          kind: 'SHIPPING',
          amountPaise: 0,
          sourceType: 'SHIPPING_RATE',
          sourceId: 'rate-1',
          meta: { zone: 'METRO', method: 'STANDARD', etaMinDays: 2, free: reason },
        },
      ]);
      // Saying it changes no money: the invariant and the total are as before.
      expect(() => pricingEngine.assertInvariant(breakdown)).not.toThrow();
    }

    // G1: a charged delivery is one positive component, as before.
    const charged = calculate(context({ shippingRates: [rate] }), request()).breakdown;
    expect(delivery(charged).map((component) => component.amountPaise)).toEqual([49_900]);
  });

  it('says nothing about delivery when there is none: no rate, or a collection (BC-44)', () => {
    const noRate = calculate(context({ shippingRates: [] }), request()).breakdown;
    expect(delivery(noRate)).toEqual([]);

    const pickup = { ...rate, id: 'pickup', method: 'SELF_PICKUP' as const, basePaise: 0 };
    const collected = calculate(
      context({ shippingRates: [pickup] }),
      request(1, { shippingMethod: 'SELF_PICKUP' }),
    ).breakdown;
    expect(collected.shippingPaise).toBe(0);
    expect(delivery(collected)).toEqual([]);
  });
});

describe('coupons and allocation', () => {
  const percentCoupon = {
    id: 'c-welcome',
    code: 'WELCOME10',
    name: 'Welcome',
    type: 'PERCENT' as const,
    valueBp: 1000,
    valuePaise: null,
    minSubtotalPaise: null,
    maxDiscountPaise: 200_000,
    isStackable: false,
    isAutoApply: false,
    firstOrderOnly: true,
    appliesTo: null,
    termsText: null,
  };

  it('caps the discount at maxDiscountPaise', () => {
    const ctx = context({ coupon: percentCoupon, lines: [line({ baseUnitPaise: 5_000_000 })] });

    // 10% of ₹50,000 would be ₹5,000; the cap holds it to ₹2,000.
    const { breakdown } = calculate(ctx, request());
    expect(breakdown.discountPaise).toBe(200_000);
  });

  it('allocates a cart discount across unequal lines with zero loss', () => {
    const lines = [
      line({ lineId: 'L1', productId: 'p1', variantId: 'v1', baseUnitPaise: 333_333 }),
      line({ lineId: 'L2', productId: 'p2', variantId: 'v2', baseUnitPaise: 777_777 }),
      line({ lineId: 'L3', productId: 'p3', variantId: 'v3', baseUnitPaise: 111_111 }),
    ];

    const ctx = context({
      lines,
      coupon: { ...percentCoupon, type: 'FIXED', valuePaise: 100_000, maxDiscountPaise: null },
    });

    const { breakdown } = calculate(ctx, {
      lines: lines.map((row) => ({
        lineId: row.lineId,
        productId: row.productId,
        variantId: row.variantId,
        qty: 1,
      })),
      channel: 'WEB',
      now: NOW,
    });

    const allocated = breakdown.lines.reduce((total, row) => total + row.discountPaise, 0);
    expect(allocated).toBe(100_000);
    expect(breakdown.discountPaise).toBe(100_000);
  });

  it('allocateProportionally is deterministic and lossless', () => {
    const allocations = allocateProportionally(100_000, [333_333, 777_777, 111_111]);

    expect(allocations.reduce((sum, value) => sum + value, 0)).toBe(100_000);
    expect(allocateProportionally(100_000, [333_333, 777_777, 111_111])).toStrictEqual(allocations);
  });
});

describe('rounding and floors', () => {
  it('rounds the grand total to whole rupees when enabled', () => {
    const ctx = context({
      settings: { ...SETTINGS, roundTotalToRupee: true },
      lines: [line({ baseUnitPaise: 99_999 })],
    });

    const { breakdown } = calculate(ctx, request());

    expect(breakdown.grandTotalPaise % 100).toBe(0);
    expect(Math.abs(breakdown.roundingPaise)).toBeLessThan(100);
  });

  it('leaves the total alone when rounding is off', () => {
    const ctx = context({ lines: [line({ baseUnitPaise: 99_999 })] });
    expect(calculate(ctx, request()).breakdown.roundingPaise).toBe(0);
  });

  it('floors the unit price at zero instead of going negative', () => {
    const ctx = context({
      lines: [
        line({
          adjustments: [
            adjustment({ id: 'huge', adjustmentType: 'FIXED_AMOUNT', valuePaise: -5_000_000 }),
          ],
        }),
      ],
    });

    const { breakdown } = calculate(ctx, request());
    expect(breakdown.lines[0]!.unitPricePaise).toBe(0);
    expect(breakdown.grandTotalPaise).toBe(0);
  });
});

describe('the invariant', () => {
  it('holds across 500 randomised carts', () => {
    let seed = 12_345;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };

    for (let iteration = 0; iteration < 500; iteration += 1) {
      const qty = 1 + Math.floor(random() * 25);
      const inclusive = random() > 0.5;
      const intraState = random() > 0.5;

      const adjustments: PricingAdjustment[] = [];
      const count = Math.floor(random() * 4);

      for (let index = 0; index < count; index += 1) {
        const types = ['FIXED_AMOUNT', 'PERCENT', 'PER_UNIT', 'MULTIPLIER'];
        const type = types[Math.floor(random() * types.length)]!;

        adjustments.push(
          adjustment({
            id: `rand-${iteration}-${index}`,
            priority: Math.floor(random() * 100),
            adjustmentType: type,
            basis: random() > 0.5 ? 'BASE' : 'RUNNING_SUBTOTAL',
            valuePaise: Math.floor((random() - 0.4) * 200_000),
            valueBp:
              type === 'MULTIPLIER'
                ? 5_000 + Math.floor(random() * 10_000)
                : Math.floor((random() - 0.4) * 3_000),
          }),
        );
      }

      const ctx = context({
        settings: { ...SETTINGS, pricesIncludeTax: inclusive, roundTotalToRupee: random() > 0.5 },
        buyerStateCode: intraState ? 'MH' : 'KA',
        lines: [line({ baseUnitPaise: 50_000 + Math.floor(random() * 5_000_000), adjustments })],
        coupon:
          random() > 0.6
            ? {
                id: 'c',
                code: 'RANDOM',
                name: 'Random',
                type: 'PERCENT',
                valueBp: Math.floor(random() * 3_000),
                valuePaise: null,
                minSubtotalPaise: null,
                maxDiscountPaise: null,
                isStackable: true,
                isAutoApply: false,
                firstOrderOnly: false,
                appliesTo: null,
                termsText: null,
              }
            : null,
      });

      const { breakdown } = calculate(ctx, request(qty));

      const lineTotals = breakdown.lines.reduce((total, row) => total + row.totalPaise, 0);
      const cartTotal = breakdown.components.reduce((total, row) => total + row.amountPaise, 0);

      expect(lineTotals + cartTotal).toBe(breakdown.grandTotalPaise);

      for (const row of breakdown.lines) {
        const componentSum = row.components.reduce((total, part) => total + part.amountPaise, 0);
        expect(componentSum).toBe(row.totalPaise);
      }
    }
  });

  it('throws PRICING_INVARIANT_VIOLATION when a breakdown is tampered with', () => {
    const { breakdown } = calculate(context(), request());
    const tampered = { ...breakdown, grandTotalPaise: breakdown.grandTotalPaise + 1 };

    expect(() => pricingEngine.assertInvariant(tampered)).toThrow(PricingInvariantError);
  });
});

describe('the condition evaluator', () => {
  const facts = {
    qty: 3,
    unitPricePaise: 1_000_000,
    lineSubtotalPaise: 3_000_000,
    cartSubtotalPaise: 3_000_000,
    cartItemCount: 3,
    productId: 'prod-1',
    variantId: 'var-1',
    categoryId: ['cat-sofas'],
    collectionId: [],
    brandId: 'brand-1',
    attributeValueId: ['val-leather'],
    customerGroupCode: 'TRADE',
    channel: 'WEB',
    pincode: '400001',
    isFirstOrder: true,
    weekday: 1,
  };

  it('evaluates whitelisted operators', () => {
    expect(
      evaluateConditionGroup(
        { match: 'ALL', conditions: [{ field: 'qty', operator: 'GREATER_OR_EQUAL', value: 3 }] },
        facts,
      ).matched,
    ).toBe(true);

    expect(
      evaluateConditionGroup(
        {
          match: 'ALL',
          conditions: [{ field: 'categoryId', operator: 'IN', value: ['cat-beds'] }],
        },
        facts,
      ).matched,
    ).toBe(false);
  });

  it('refuses an unknown field or operator instead of evaluating it', () => {
    const unknownField = evaluateConditionGroup(
      { match: 'ALL', conditions: [{ field: 'process.env', operator: 'EQUALS', value: 'x' }] },
      facts,
    );
    const unknownOperator = evaluateConditionGroup(
      { match: 'ALL', conditions: [{ field: 'qty', operator: 'EVAL', value: '1;process.exit()' }] },
      facts,
    );

    expect(unknownField.matched).toBe(false);
    expect(unknownField.reason).toContain('unknown field');
    expect(unknownOperator.matched).toBe(false);
    expect(unknownOperator.reason).toContain('unknown operator');
  });
});

describe('the ₹6,000 split sanity check', () => {
  it('produces exactly 600000 paise and splits it without a remainder', () => {
    // Prompt 9's Razorpay Route transfers depend on this being exact.
    const ctx = context({
      settings: { ...SETTINGS, pricesIncludeTax: true },
      lines: [
        line({
          baseUnitPaise: 600_000,
          taxClass: { id: 't', code: 'GST_18', rateBp: 1800, hsnCode: null },
        }),
      ],
    });

    const { breakdown } = calculate(ctx, request());
    expect(breakdown.grandTotalPaise).toBe(600_000);

    const split = splitPaise(600_000, [
      { mode: 'FIXED', value: 500_000, account: 'primary' },
      { mode: 'REMAINDER', account: 'secondary' },
    ]);

    expect(split.map((row) => row.amountPaise)).toStrictEqual([500_000, 100_000]);
    expect(split.reduce((total, row) => total + row.amountPaise, 0)).toBe(600_000);
  });
});

/* ------------------------------------------------- steps 4 – 8 beyond the basics */

type DiscountRuleFixture = PricingContext['discountRules'][number];
type CouponFixture = NonNullable<PricingContext['coupon']>;
type RateFixture = PricingContext['shippingRates'][number];
type ComponentFixture = NonNullable<
  PriceRequest['lines'][number]['customizationAdjustments']
>[number];

function lineRule(
  overrides: Partial<DiscountRuleFixture> & Pick<DiscountRuleFixture, 'id' | 'code' | 'actions'>,
): DiscountRuleFixture {
  return {
    name: overrides.name ?? overrides.code,
    scope: 'LINE',
    priority: 100,
    stopFurtherRules: false,
    conditions: null,
    ...overrides,
  };
}

function coupon(
  overrides: Partial<CouponFixture> & Pick<CouponFixture, 'id' | 'code' | 'type'>,
): CouponFixture {
  return {
    name: overrides.code,
    valueBp: null,
    valuePaise: null,
    minSubtotalPaise: null,
    maxDiscountPaise: null,
    isStackable: true,
    isAutoApply: false,
    firstOrderOnly: false,
    appliesTo: null,
    termsText: null,
    ...overrides,
  };
}

function requestFor(lines: PricingLineContext[], qty: number[] = []): PriceRequest {
  return {
    lines: lines.map((row, index) => ({
      lineId: row.lineId,
      productId: row.productId,
      variantId: row.variantId,
      qty: qty[index] ?? 1,
    })),
    channel: 'WEB',
    now: NOW,
  };
}

const codesOf = (components: { code: string }[]) => components.map((component) => component.code);

describe('an adjustment type the engine does not know', () => {
  it('leaves the price alone and explains the skip in the trace', () => {
    const ctx = context({
      lines: [
        line({
          adjustments: [
            adjustment({ id: 'mystery', adjustmentType: 'BUY_ONE_GET_ONE', valuePaise: 250_000 }),
          ],
        }),
      ],
    });

    const { breakdown, trace } = calculate(ctx, request(2), { collectTrace: true });

    // ₹10,000 x 2 untouched, plus 18% GST on ₹20,000.
    expect(breakdown.lines[0]!.unitPricePaise).toBe(1_000_000);
    expect(breakdown.lines[0]!.subtotalPaise).toBe(2_000_000);
    expect(codesOf(breakdown.lines[0]!.components)).toStrictEqual(['BASE', 'GST_18']);
    expect(breakdown.grandTotalPaise).toBe(2_360_000);
    expect(trace).toContainEqual(
      expect.objectContaining({
        step: 'L1:adjustment',
        ruleId: 'mystery',
        matched: false,
        reason: 'unknown adjustment type "BUY_ONE_GET_ONE"',
      }),
    );
  });
});

describe('customisation surcharges (step 5)', () => {
  const velvet: ComponentFixture = {
    code: 'CUSTOM_VELVET',
    label: 'Velvet upgrade',
    kind: 'ADJUSTMENT',
    amountPaise: 150_000,
    sourceType: 'CUSTOMIZATION',
    sourceId: 'opt-velvet',
  };

  it('adds a configurator surcharge to every unit and keeps the components summing', () => {
    const { breakdown, trace } = calculate(
      context(),
      {
        ...request(2),
        lines: [
          {
            lineId: 'L1',
            productId: 'prod-1',
            variantId: 'var-1',
            qty: 2,
            customizationAdjustments: [velvet],
          },
        ],
      },
      { collectTrace: true },
    );

    const priced = breakdown.lines[0]!;
    // ₹10,000 + ₹1,500 velvet = ₹11,500 a unit; two units ₹23,000; GST 18% = ₹4,140.
    expect(priced.unitPricePaise).toBe(1_150_000);
    expect(priced.subtotalPaise).toBe(2_300_000);
    expect(priced.components.find((component) => component.code === 'CUSTOM_VELVET')).toMatchObject(
      {
        amountPaise: 300_000,
        sourceType: 'CUSTOMIZATION',
        kind: 'ADJUSTMENT',
      },
    );
    expect(priced.taxPaise).toBe(414_000);
    expect(breakdown.grandTotalPaise).toBe(2_714_000);
    expect(trace).toContainEqual(
      expect.objectContaining({
        step: 'L1:customization',
        ruleId: 'opt-velvet',
        matched: true,
        amountPaise: 150_000,
        runningUnitPaise: 1_150_000,
      }),
    );
  });

  it('floors a credit larger than the price at zero with an explicit FLOOR component', () => {
    const credit: ComponentFixture = { ...velvet, code: 'CUSTOM_CREDIT', amountPaise: -1_500_000 };

    const { breakdown } = calculate(context(), {
      ...request(1),
      lines: [
        {
          lineId: 'L1',
          productId: 'prod-1',
          variantId: 'var-1',
          qty: 1,
          customizationAdjustments: [credit],
        },
      ],
    });

    const priced = breakdown.lines[0]!;
    expect(priced.unitPricePaise).toBe(0);
    // ₹10,000 base − ₹15,000 credit = −₹5,000, so the floor puts ₹5,000 back.
    expect(priced.components.find((component) => component.code === 'FLOOR')!.amountPaise).toBe(
      500_000,
    );
    expect(priced.totalPaise).toBe(0);
    expect(breakdown.grandTotalPaise).toBe(0);
  });
});

describe('automatic LINE discount rules (step 7)', () => {
  const sofa = line({
    lineId: 'L1',
    productId: 'prod-1',
    variantId: 'var-1',
    baseUnitPaise: 1_000_000,
  });
  const table = line({
    lineId: 'L2',
    productId: 'prod-2',
    variantId: 'var-2',
    baseUnitPaise: 400_000,
    categoryIds: ['cat-tables'],
  });

  it('takes a capped percentage off the lines whose conditions match, and only those', () => {
    const sofasOnly = lineRule({
      id: 'rule-sofa',
      code: 'SOFA10',
      conditions: {
        match: 'ALL',
        conditions: [{ field: 'categoryId', operator: 'IN', value: ['cat-sofas'] }],
      },
      actions: [{ type: 'PERCENT', valueBp: 1000, maxDiscountPaise: 80_000 }],
    });

    const { breakdown, trace } = calculate(
      context({ lines: [sofa, table], discountRules: [sofasOnly] }),
      requestFor([sofa, table], [1, 2]),
      { collectTrace: true },
    );

    const [first, second] = breakdown.lines;
    // 10% of ₹10,000 is ₹1,000, capped at ₹800.
    expect(first!.discountPaise).toBe(80_000);
    expect(first!.components.find((component) => component.code === 'RULE_SOFA10')).toMatchObject({
      kind: 'DISCOUNT',
      amountPaise: -80_000,
      sourceType: 'DISCOUNT_RULE',
    });
    expect(second!.discountPaise).toBe(0);
    // (₹9,200 + 18%) + (₹8,000 + 18%) = ₹10,856 + ₹9,440.
    expect(first!.totalPaise).toBe(1_085_600);
    expect(second!.totalPaise).toBe(944_000);
    expect(breakdown.discountPaise).toBe(80_000);
    expect(breakdown.grandTotalPaise).toBe(2_029_600);

    expect(trace).toContainEqual(
      expect.objectContaining({
        step: 'L1:discountRule',
        ruleId: 'rule-sofa',
        matched: true,
        amountPaise: -80_000,
      }),
    );
    expect(trace).toContainEqual(
      expect.objectContaining({ step: 'L2:discountRule', ruleId: 'rule-sofa', matched: false }),
    );
  });

  it('applies a fixed amount and stops at a rule that says no further rules apply', () => {
    const first = lineRule({
      id: 'rule-first',
      code: 'FIRST500',
      stopFurtherRules: true,
      actions: [{ type: 'FREE_SHIPPING' }, { type: 'FIXED', valuePaise: 50_000 }],
    });
    const second = lineRule({
      id: 'rule-second',
      code: 'SECOND300',
      actions: [{ type: 'FIXED', valuePaise: 30_000 }],
    });

    const { breakdown } = calculate(
      context({ lines: [sofa], discountRules: [first, second] }),
      requestFor([sofa]),
    );

    const priced = breakdown.lines[0]!;
    expect(priced.discountPaise).toBe(50_000);
    expect(codesOf(priced.components)).toStrictEqual(['BASE', 'RULE_FIRST500', 'GST_18']);
    // ₹9,500 + 18% GST.
    expect(breakdown.grandTotalPaise).toBe(1_121_000);
  });

  it('never discounts a line below zero however many rules stack', () => {
    const rules = [
      lineRule({ id: 'r1', code: 'BIG1', actions: [{ type: 'FIXED', valuePaise: 600_000 }] }),
      lineRule({ id: 'r2', code: 'BIG2', actions: [{ type: 'FIXED', valuePaise: 600_000 }] }),
      lineRule({ id: 'r3', code: 'TINY', actions: [{ type: 'FIXED', valuePaise: 100 }] }),
    ];

    const { breakdown } = calculate(
      context({ lines: [sofa], discountRules: rules }),
      requestFor([sofa]),
    );

    const priced = breakdown.lines[0]!;
    // ₹6,000 + the ₹4,000 left; nothing remains for the third rule to take.
    expect(
      priced.components.map((component) => [component.code, component.amountPaise]),
    ).toStrictEqual([
      ['BASE', 1_000_000],
      ['RULE_BIG1', -600_000],
      ['RULE_BIG2', -400_000],
    ]);
    expect(priced.discountPaise).toBe(1_000_000);
    expect(priced.totalPaise).toBe(0);
    expect(breakdown.grandTotalPaise).toBe(0);
  });
});

describe('which lines a coupon covers (step 8)', () => {
  const lines = [
    line({ lineId: 'L1', productId: 'prod-1', variantId: 'var-1', baseUnitPaise: 1_000_000 }),
    line({ lineId: 'L2', productId: 'prod-2', variantId: 'var-2', baseUnitPaise: 600_000 }),
    line({
      lineId: 'L3',
      productId: 'prod-3',
      variantId: 'var-3',
      baseUnitPaise: 300_000,
      categoryIds: ['cat-tables'],
      collectionIds: ['col-festive'],
    }),
    line({
      lineId: 'L4',
      productId: 'prod-4',
      variantId: 'var-4',
      baseUnitPaise: 400_000,
      categoryIds: ['cat-tables', 'cat-clearance'],
      collectionIds: ['col-festive'],
    }),
  ];

  const discountsOf = (ctx: PricingContext) =>
    calculate(ctx, requestFor(lines)).breakdown.lines.map((row) => row.discountPaise);

  it('honours category and collection targets and both kinds of exclusion', () => {
    const festive = coupon({
      id: 'c-festive',
      code: 'FESTIVE10',
      type: 'PERCENT',
      valueBp: 1000,
      appliesTo: {
        categoryIds: ['cat-sofas'],
        collectionIds: ['col-festive'],
        excludeProductIds: ['prod-2'],
        excludeCategoryIds: ['cat-clearance'],
      },
    });

    const { breakdown } = calculate(context({ lines, coupon: festive }), requestFor(lines));

    // Covered: L1 (sofa category) and L3 (festive collection). L2 and L4 are excluded.
    // 10% of (₹10,000 + ₹3,000) = ₹1,300, allocated ₹1,000 / ₹300.
    expect(breakdown.lines.map((row) => row.discountPaise)).toStrictEqual([100_000, 0, 30_000, 0]);
    expect(breakdown.discountPaise).toBe(130_000);
    expect(breakdown.appliedCouponCode).toBe('FESTIVE10');
  });

  it('honours product and variant targets', () => {
    const targeted = coupon({
      id: 'c-targeted',
      code: 'PICKED500',
      type: 'FIXED',
      valuePaise: 50_000,
      appliesTo: { productIds: ['prod-2'], variantIds: ['var-4'] },
    });

    // ₹500 over L2 (₹6,000) and L4 (₹4,000) in proportion: ₹300 and ₹200.
    expect(discountsOf(context({ lines, coupon: targeted }))).toStrictEqual([0, 30_000, 0, 20_000]);
  });

  it('refuses a coupon that covers nothing in the cart and says why', () => {
    const elsewhere = coupon({
      id: 'c-elsewhere',
      code: 'ELSEWHERE',
      type: 'PERCENT',
      valueBp: 1000,
      appliesTo: { productIds: ['prod-not-in-cart'] },
    });

    const { breakdown, trace } = calculate(
      context({ lines, coupon: elsewhere }),
      requestFor(lines),
      {
        collectTrace: true,
      },
    );

    expect(breakdown.discountPaise).toBe(0);
    expect(breakdown.appliedCouponCode).toBeUndefined();
    expect(trace).toContainEqual({
      step: 'coupon',
      ruleId: 'c-elsewhere',
      ruleName: 'Coupon ELSEWHERE',
      matched: false,
      reason: 'no eligible items in the cart',
    });
  });
});

describe('a coupon next to an automatic discount (step 8)', () => {
  const sofa = line({ baseUnitPaise: 1_000_000 });
  const houseRule = lineRule({
    id: 'rule-house',
    code: 'HOUSE1000',
    actions: [{ type: 'FIXED', valuePaise: 100_000 }],
  });

  it('refuses a non-stackable coupon once a rule has discounted the cart', () => {
    const solo = coupon({
      id: 'c-solo',
      code: 'SOLO10',
      type: 'PERCENT',
      valueBp: 1000,
      isStackable: false,
    });

    const { breakdown, trace } = calculate(
      context({ lines: [sofa], discountRules: [houseRule], coupon: solo }),
      request(),
      { collectTrace: true },
    );

    expect(breakdown.discountPaise).toBe(100_000);
    expect(breakdown.appliedCouponCode).toBeUndefined();
    expect(trace).toContainEqual(
      expect.objectContaining({
        step: 'coupon',
        ruleId: 'c-solo',
        matched: false,
        reason: 'it does not combine with the discount already applied',
      }),
    );
  });

  it('applies a stackable coupon on the price the rule left, and traces the amount', () => {
    const stacking = coupon({ id: 'c-stack', code: 'STACK10', type: 'PERCENT', valueBp: 1000 });

    const { breakdown, trace } = calculate(
      context({ lines: [sofa], discountRules: [houseRule], coupon: stacking }),
      request(),
      { collectTrace: true },
    );

    // ₹1,000 from the rule, then 10% of the remaining ₹9,000.
    expect(breakdown.discountPaise).toBe(190_000);
    expect(breakdown.appliedCouponCode).toBe('STACK10');
    expect(trace).toContainEqual(
      expect.objectContaining({
        step: 'coupon',
        ruleId: 'c-stack',
        matched: true,
        amountPaise: -90_000,
      }),
    );
  });

  it('does not report a coupon worth nothing as applied', () => {
    const empty = coupon({ id: 'c-zero', code: 'ZERO', type: 'FIXED', valuePaise: 0 });

    const { breakdown, trace } = calculate(context({ lines: [sofa], coupon: empty }), request(), {
      collectTrace: true,
    });

    expect(breakdown.discountPaise).toBe(0);
    expect(breakdown.appliedCouponCode).toBeUndefined();
    expect(codesOf(breakdown.lines[0]!.components)).not.toContain('COUPON_ZERO');
    expect(trace).toContainEqual(
      expect.objectContaining({ step: 'coupon', ruleId: 'c-zero', matched: false }),
    );
  });
});

describe('shipping bands by item count and the free-shipping coupon trace', () => {
  const band = (overrides: Partial<RateFixture> & Pick<RateFixture, 'id'>): RateFixture => ({
    zoneId: 'zone-1',
    zoneCode: 'METRO',
    method: 'STANDARD',
    name: overrides.id,
    conditionType: 'ITEM_COUNT',
    minValue: null,
    maxValue: null,
    basePaise: 0,
    perUnitPaise: null,
    freeAbovePaise: null,
    etaMinDays: 2,
    etaMaxDays: 5,
    priority: 10,
    ...overrides,
  });

  const few = band({
    id: 'few',
    minValue: 1,
    maxValue: 2,
    basePaise: 49_900,
    perUnitPaise: 10_000,
  });
  const many = band({ id: 'many', minValue: 3, basePaise: 99_900, priority: 20 });

  it('chooses the band for the number of items and charges its per-unit extra', () => {
    const ctx = context({ shippingRates: [few, many] });

    const two = calculate(ctx, request(2)).breakdown;
    const three = calculate(ctx, request(3)).breakdown;

    // Two items: ₹499 + ₹100 for the second. Three items: the flat ₹999 band.
    expect(two.shippingPaise).toBe(59_900);
    expect(two.grandTotalPaise).toBe(2_000_000 + 360_000 + 59_900);
    expect(three.shippingPaise).toBe(99_900);
    expect(three.grandTotalPaise).toBe(3_000_000 + 540_000 + 99_900);
  });

  it('names the free-shipping coupon as the reason the charge is zero', () => {
    const freeShip = coupon({ id: 'c-ship', code: 'SHIPFREE', type: 'FREE_SHIPPING' });

    const { breakdown, trace } = calculate(
      context({ shippingRates: [few], coupon: freeShip }),
      request(1),
      { collectTrace: true },
    );

    expect(breakdown.shippingPaise).toBe(0);
    expect(trace).toContainEqual(
      expect.objectContaining({
        step: 'shipping',
        ruleId: 'few',
        amountPaise: 0,
        reason: 'free shipping coupon',
      }),
    );
  });
});

describe('the engine refuses what it cannot explain', () => {
  it('throws for a requested line that has no pricing context', () => {
    let caught: unknown;
    try {
      calculate(context(), {
        ...request(),
        lines: [{ lineId: 'GHOST', productId: 'prod-x', qty: 1 }],
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(PricingInvariantError);
    expect((caught as PricingInvariantError).details).toStrictEqual({ lineId: 'GHOST' });
  });

  it('throws when one line’s components stop summing to that line’s total', () => {
    const { breakdown } = calculate(context(), request());
    const original = breakdown.lines[0]!;
    const tampered = {
      ...breakdown,
      lines: [
        {
          ...original,
          components: original.components.map((component, index) =>
            index === 0 ? { ...component, amountPaise: component.amountPaise + 1 } : component,
          ),
        },
      ],
    };

    let caught: unknown;
    try {
      pricingEngine.assertInvariant(tampered);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(PricingInvariantError);
    expect((caught as PricingInvariantError).message).toBe(
      'Line components do not sum to the line total',
    );
    expect((caught as PricingInvariantError).details).toMatchObject({
      lineId: 'L1',
      componentSum: 1_180_001,
      totalPaise: 1_180_000,
    });
  });
});

describe('the cart-level entry point', () => {
  it('prices every line of a cart and totals them', () => {
    const lines = [
      line({ lineId: 'L1', productId: 'prod-1', variantId: 'var-1', baseUnitPaise: 1_000_000 }),
      line({ lineId: 'L2', productId: 'prod-2', variantId: 'var-2', baseUnitPaise: 250_000 }),
    ];

    const { breakdown } = pricingEngine.calculateCart(
      context({ lines }),
      requestFor(lines, [1, 2]),
    );

    // ₹10,000 + 2 x ₹2,500 = ₹15,000, plus 18% GST of ₹2,700.
    expect(breakdown.lines.map((row) => row.subtotalPaise)).toStrictEqual([1_000_000, 500_000]);
    expect(breakdown.subtotalPaise).toBe(1_500_000);
    expect(breakdown.taxPaise).toBe(270_000);
    expect(breakdown.grandTotalPaise).toBe(1_770_000);
  });
});

/* ------------------------------------- A-167 (lead decision D6): CART rules and free delivery */

function cartRule(
  overrides: Partial<DiscountRuleFixture> & Pick<DiscountRuleFixture, 'id' | 'code' | 'actions'>,
): DiscountRuleFixture {
  return lineRule({ scope: 'CART', ...overrides });
}

const atLeast = (field: string, value: number): RuleConditionGroup => ({
  match: 'ALL',
  conditions: [{ field, operator: 'GREATER_OR_EQUAL', value }],
});

const inCategory = (categoryId: string): RuleConditionGroup => ({
  match: 'ALL',
  conditions: [{ field: 'categoryId', operator: 'IN', value: [categoryId] }],
});

/** A delivery rate the free-delivery threshold never waives (`freeAbovePaise` 0). */
const PAID_DELIVERY: RateFixture = {
  id: 'rate-paid',
  zoneId: 'zone-1',
  zoneCode: 'METRO',
  method: 'STANDARD',
  name: 'Standard delivery',
  conditionType: 'PRICE',
  minValue: null,
  maxValue: null,
  basePaise: 49_900,
  perUnitPaise: null,
  freeAbovePaise: 0,
  etaMinDays: 2,
  etaMaxDays: 5,
  priority: 10,
};

describe('automatic CART discount rules and free delivery (A-167, D6)', () => {
  const sofa = line({ lineId: 'L1', productId: 'prod-1', variantId: 'var-1' });
  const table = (lineId: string, baseUnitPaise: number) =>
    line({
      lineId,
      productId: `prod-${lineId}`,
      variantId: `var-${lineId}`,
      baseUnitPaise,
      categoryIds: ['cat-tables'],
    });

  it('takes ₹2,000 off a ₹60,000 cart above ₹50,000, spread over its lines, and nothing off a ₹40,000 one', () => {
    const above50k = cartRule({
      id: 'rule-cart',
      code: 'BIG_CART_2000',
      conditions: {
        match: 'ALL',
        conditions: [{ field: 'cartSubtotalPaise', operator: 'GREATER_THAN', value: 5_000_000 }],
      },
      actions: [{ type: 'FIXED', valuePaise: 200_000 }],
    });
    const big = line({ lineId: 'L1', baseUnitPaise: 4_000_000 });
    const small = table('L2', 2_000_000);

    const sixty = calculate(
      context({ lines: [big, small], discountRules: [above50k] }),
      requestFor([big, small]),
    ).breakdown;

    expect(sixty.discountPaise).toBe(200_000);
    // In proportion to ₹40,000 and ₹20,000, the largest remainder taking the odd paisa.
    expect(sixty.lines.map((row) => row.discountPaise)).toStrictEqual([133_333, 66_667]);
    expect(sixty.lines[0]!.components.find((part) => part.code === 'RULE_BIG_CART_2000')).toEqual({
      code: 'RULE_BIG_CART_2000',
      label: 'BIG_CART_2000',
      kind: 'DISCOUNT',
      amountPaise: -133_333,
      sourceType: 'DISCOUNT_RULE',
      sourceId: 'rule-cart',
      meta: { allocated: true, scope: 'CART' },
    });
    expect(sixty.appliedRuleIds).toStrictEqual(['rule-cart']);

    const forty = calculate(
      context({ lines: [big], discountRules: [above50k] }),
      requestFor([big]),
    ).breakdown;

    expect(forty.discountPaise).toBe(0);
    expect(forty.appliedRuleIds).toStrictEqual([]);
  });

  it('takes a capped percentage of the lines its conditions hold for, and only from them', () => {
    const tablesOnly = cartRule({
      id: 'rule-tables',
      code: 'TABLES10',
      conditions: inCategory('cat-tables'),
      actions: [{ type: 'PERCENT', valueBp: 1000, maxDiscountPaise: 90_000 }],
    });
    const lines = [sofa, table('L2', 400_000), table('L3', 300_000)];

    const { breakdown, trace } = calculate(
      context({ lines, discountRules: [tablesOnly] }),
      requestFor(lines, [1, 2, 1]),
      { collectTrace: true },
    );

    // 10% of the tables' ₹11,000 is ₹1,100, capped at ₹900, spread ₹8,000 : ₹3,000.
    expect(breakdown.lines.map((row) => row.discountPaise)).toStrictEqual([0, 65_455, 24_545]);
    expect(breakdown.discountPaise).toBe(90_000);
    expect(trace).toContainEqual(
      expect.objectContaining({
        step: 'cart:discountRule',
        ruleId: 'rule-tables',
        matched: true,
        amountPaise: -90_000,
      }),
    );
  });

  it('zeroes delivery with a FREE_SHIPPING rule, as a free-shipping coupon does, and keeps the COD fee', () => {
    const freeDelivery = cartRule({
      id: 'rule-ship',
      code: 'FREE_DELIVERY',
      actions: [{ type: 'FREE_SHIPPING' }],
    });

    const charged = calculate(context({ shippingRates: [PAID_DELIVERY] }), request()).breakdown;
    expect(charged.shippingPaise).toBe(49_900);

    const { breakdown, trace } = calculate(
      context({ shippingRates: [PAID_DELIVERY], discountRules: [freeDelivery] }),
      request(),
      { collectTrace: true },
    );

    expect(breakdown.shippingPaise).toBe(0);
    expect(breakdown.grandTotalPaise).toBe(charged.grandTotalPaise - 49_900);
    expect(breakdown.appliedRuleIds).toStrictEqual(['rule-ship']);
    expect(trace).toContainEqual(
      expect.objectContaining({
        step: 'shipping',
        ruleId: 'rate-paid',
        amountPaise: 0,
        reason: 'free shipping rule',
      }),
    );

    const cod = calculate(
      context({ shippingRates: [PAID_DELIVERY], discountRules: [freeDelivery] }),
      request(1, { codFeePaise: 5_000 }),
    ).breakdown;
    expect(cod.shippingPaise).toBe(5_000);
  });

  it('says a delivery a FREE_SHIPPING rule made free was made free by a rule (BC-44 with A-167)', () => {
    const freeDelivery = cartRule({
      id: 'rule-ship',
      code: 'FREE_DELIVERY',
      actions: [{ type: 'FREE_SHIPPING' }],
    });

    const { breakdown } = calculate(
      context({ shippingRates: [PAID_DELIVERY], discountRules: [freeDelivery] }),
      request(),
    );

    expect(breakdown.components.filter((component) => component.kind === 'SHIPPING')).toEqual([
      {
        code: 'SHIP_STANDARD',
        label: 'Standard delivery',
        kind: 'SHIPPING',
        amountPaise: 0,
        sourceType: 'SHIPPING_RATE',
        sourceId: 'rate-paid',
        meta: { zone: 'METRO', method: 'STANDARD', etaMinDays: 2, free: 'RULE' },
      },
    ]);
  });

  it('lists in appliedRuleIds only the rules that changed the price', () => {
    const rules = [
      lineRule({
        id: 'rule-line-hit',
        code: 'SOFA_100',
        conditions: inCategory('cat-sofas'),
        actions: [{ type: 'FIXED', valuePaise: 10_000 }],
      }),
      lineRule({
        id: 'rule-line-miss',
        code: 'BEDS_100',
        conditions: inCategory('cat-beds'),
        actions: [{ type: 'FIXED', valuePaise: 10_000 }],
      }),
      cartRule({
        id: 'rule-cart-miss',
        code: 'HUGE_CART',
        conditions: atLeast('cartSubtotalPaise', 99_000_000),
        actions: [{ type: 'PERCENT', valueBp: 500 }],
      }),
      cartRule({
        id: 'rule-cart-hit',
        code: 'ANY_CART_50',
        actions: [{ type: 'FIXED', valuePaise: 5_000 }],
      }),
    ];

    const { breakdown } = calculate(context({ discountRules: rules }), request());

    expect(breakdown.discountPaise).toBe(15_000);
    expect(breakdown.appliedRuleIds).toStrictEqual(['rule-line-hit', 'rule-cart-hit']);
  });

  it('judges CART rules on the cart the line rules left; a non-stackable coupon then stays out', () => {
    const expensive = line({ baseUnitPaise: 6_000_000 });
    const rules = [
      lineRule({
        id: 'rule-house',
        code: 'HOUSE1000',
        actions: [{ type: 'FIXED', valuePaise: 100_000 }],
      }),
      cartRule({
        id: 'rule-cart-10',
        code: 'CART10',
        conditions: atLeast('cartSubtotalPaise', 5_000_000),
        actions: [{ type: 'PERCENT', valueBp: 1000 }],
      }),
      // ₹60,000 before the line rule, ₹59,000 after it: this one is not met.
      cartRule({
        id: 'rule-cart-59500',
        code: 'CART_59500',
        conditions: atLeast('cartSubtotalPaise', 5_950_000),
        actions: [{ type: 'FIXED', valuePaise: 100 }],
      }),
    ];

    const solo = coupon({
      id: 'c-solo',
      code: 'SOLO10',
      type: 'PERCENT',
      valueBp: 1000,
      isStackable: false,
    });
    const refused = calculate(
      context({ lines: [expensive], discountRules: rules, coupon: solo }),
      request(),
    ).breakdown;

    // ₹1,000 by the line rule, then 10% of the ₹59,000 left.
    expect(refused.discountPaise).toBe(690_000);
    expect(refused.appliedCouponCode).toBeUndefined();
    expect(refused.appliedRuleIds).toStrictEqual(['rule-house', 'rule-cart-10']);

    const stacking = coupon({ id: 'c-stack', code: 'STACK10', type: 'PERCENT', valueBp: 1000 });
    const stacked = calculate(
      context({ lines: [expensive], discountRules: rules, coupon: stacking }),
      request(),
    ).breakdown;

    // Then 10% of the ₹53,100 the rules left.
    expect(stacked.discountPaise).toBe(690_000 + 531_000);
    expect(stacked.appliedCouponCode).toBe('STACK10');
  });

  it('stops later CART rules after one that matched and says so', () => {
    const rules = [
      cartRule({
        id: 'rule-first',
        code: 'FIRST',
        stopFurtherRules: true,
        actions: [{ type: 'FIXED', valuePaise: 1_000 }],
      }),
      cartRule({ id: 'rule-second', code: 'SECOND', actions: [{ type: 'FREE_SHIPPING' }] }),
    ];

    const { breakdown } = calculate(
      context({ discountRules: rules, shippingRates: [PAID_DELIVERY] }),
      request(),
    );

    expect(breakdown.discountPaise).toBe(1_000);
    expect(breakdown.shippingPaise).toBe(49_900);
    expect(breakdown.appliedRuleIds).toStrictEqual(['rule-first']);
  });

  it('gives no free delivery for a LINE rule stored before the API refused one, and says why', () => {
    const stored = lineRule({
      id: 'rule-line-ship',
      code: 'LINE_SHIP',
      actions: [{ type: 'FREE_SHIPPING' }],
    });

    const { breakdown, trace } = calculate(
      context({ discountRules: [stored], shippingRates: [PAID_DELIVERY] }),
      request(),
      { collectTrace: true },
    );

    expect(breakdown.shippingPaise).toBe(49_900);
    expect(breakdown.appliedRuleIds).toStrictEqual([]);
    expect(trace).toContainEqual(
      expect.objectContaining({
        step: 'L1:discountRule',
        ruleId: 'rule-line-ship',
        matched: false,
        reason: 'free delivery is given by whole-cart rules only',
      }),
    );
  });

  it('keeps every paisa over 2,000 generated carts of line rules, cart rules and coupons (D6)', () => {
    // mulberry32: the same 2,000 carts on every run and machine.
    let state = 20_261_208 >>> 0;
    const random = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const CATEGORIES = ['cat-a', 'cat-b', 'cat-c'];

    const condition = (): RuleConditionGroup | null => {
      const roll = random();
      if (roll < 0.3) return null;
      if (roll < 0.6) return inCategory(pick(CATEGORIES));
      return atLeast('cartSubtotalPaise', int(0, 12_000_000));
    };
    const money = (): DiscountAction => {
      const cap = random() < 0.3 ? { maxDiscountPaise: int(0, 600_000) } : {};
      return random() < 0.5
        ? { type: 'PERCENT', valueBp: int(0, 10_000), ...cap }
        : { type: 'FIXED', valuePaise: int(0, 4_000_000), ...cap };
    };
    /** The oracle's own reading of the conditions above, not the engine's evaluator. */
    const holds = (rule: DiscountRuleFixture, row: PricingLineContext, cart: number) => {
      const only = rule.conditions?.conditions[0];
      if (!only) return true;
      if (only.field === 'categoryId')
        return row.categoryIds.includes((only.value as string[])[0]!);
      return cart >= (only.value as number);
    };

    let cartRuleAmounts = 0;
    let freeDeliveries = 0;

    for (let index = 0; index < 2_000; index += 1) {
      const lines = Array.from({ length: int(1, 5) }, (_, at) =>
        line({
          lineId: `L${at + 1}`,
          productId: `prod-${at + 1}`,
          variantId: `var-${at + 1}`,
          baseUnitPaise: int(1, 5_000_000),
          categoryIds: [pick(CATEGORIES)],
          taxClass: {
            id: `tax-${at}`,
            code: 'GST',
            rateBp: pick([0, 500, 1200, 1800, 2800]),
            hsnCode: null,
          },
        }),
      );
      const qty = lines.map(() => int(1, 5));

      const rules: DiscountRuleFixture[] = [];
      for (let at = int(0, 3); at > 0; at -= 1) {
        rules.push(
          lineRule({
            id: `line-${at}`,
            code: `LINE_${at}`,
            conditions: condition(),
            stopFurtherRules: random() < 0.15,
            actions: [money()],
          }),
        );
      }
      const cartRules: DiscountRuleFixture[] = [];
      for (let at = int(0, 3); at > 0; at -= 1) {
        const roll = random();
        cartRules.push(
          cartRule({
            id: `cart-${at}`,
            code: `CART_${at}`,
            conditions: condition(),
            stopFurtherRules: random() < 0.15,
            actions:
              roll < 0.2
                ? [{ type: 'FREE_SHIPPING' }]
                : roll < 0.35
                  ? [money(), { type: 'FREE_SHIPPING' }]
                  : [money()],
          }),
        );
      }

      const codFeePaise = random() < 0.2 ? int(1, 20_000) : 0;
      const ctx = context({
        settings: {
          ...SETTINGS,
          pricesIncludeTax: random() < 0.5,
          shippingTaxable: random() < 0.5,
          roundTotalToRupee: random() < 0.5,
        },
        buyerStateCode: random() < 0.5 ? 'MH' : 'KA',
        lines,
        discountRules: [...rules, ...cartRules],
        shippingRates: random() < 0.8 ? [{ ...PAID_DELIVERY, basePaise: int(0, 200_000) }] : [],
        coupon:
          random() < 0.4
            ? coupon({
                id: 'coupon',
                code: 'RANDOM',
                type: pick(['PERCENT', 'FIXED', 'FREE_SHIPPING'] as const),
                valueBp: int(0, 5_000),
                valuePaise: int(0, 2_000_000),
                isStackable: random() < 0.5,
                appliesTo: random() < 0.3 ? { categoryIds: [pick(CATEGORIES)] } : null,
              })
            : null,
      });
      const priced = calculate(ctx, {
        ...requestFor(lines, qty),
        ...(codFeePaise ? { codFeePaise } : {}),
      }).breakdown;
      const where = `case ${index}`;

      // Every line: its discount is its DISCOUNT and COUPON components, within its subtotal.
      let lineDiscounts = 0;
      for (const row of priced.lines) {
        const taken = row.components
          .filter((part) => part.kind === 'DISCOUNT' || part.kind === 'COUPON')
          .reduce((total, part) => total - part.amountPaise, 0);
        expect(taken, where).toBe(row.discountPaise);
        expect(row.discountPaise, where).toBeGreaterThanOrEqual(0);
        expect(row.discountPaise, where).toBeLessThanOrEqual(row.subtotalPaise);
        lineDiscounts += row.discountPaise;
      }
      expect(priced.discountPaise, where).toBe(lineDiscounts);
      expect(priced.grandTotalPaise, where).toBeGreaterThanOrEqual(0);

      // The CART step, replayed: what each rule takes is exactly what its lines received.
      const ruleShare = (ruleId: string, row: (typeof priced.lines)[number]) =>
        row.components
          .filter((part) => part.sourceType === 'DISCOUNT_RULE' && part.sourceId === ruleId)
          .reduce((total, part) => total - part.amountPaise, 0);
      const left = priced.lines.map(
        (row) =>
          row.subtotalPaise - rules.reduce((total, rule) => total + ruleShare(rule.id, row), 0),
      );
      const cart = left.reduce((total, value) => total + value, 0);
      const applied = new Set(
        rules
          .filter((rule) => priced.lines.some((row) => ruleShare(rule.id, row) > 0))
          .map((rule) => rule.id),
      );
      let free = false;

      for (const rule of cartRules) {
        const eligible = lines.flatMap((row, at) => (holds(rule, row, cart) ? [at] : []));
        if (eligible.length === 0) continue;

        let took = false;
        for (const action of rule.actions) {
          if (action.type === 'FREE_SHIPPING') {
            free = true;
            took = true;
            continue;
          }
          const base = eligible.reduce((total, at) => total + left[at]!, 0);
          const nominal =
            action.type === 'PERCENT'
              ? applyBasisPoints(base, action.valueBp ?? 0)
              : (action.valuePaise ?? 0);
          const amount = Math.min(nominal, action.maxDiscountPaise ?? nominal, base);
          const shares = priced.lines.map((row) => ruleShare(rule.id, row));
          expect(
            shares.reduce((total, share) => total + share, 0),
            `${where}: ${rule.id}`,
          ).toBe(Math.max(0, amount));
          for (const [at, share] of shares.entries()) {
            expect(share, where).toBeGreaterThanOrEqual(0);
            expect(share, where).toBeLessThanOrEqual(eligible.includes(at) ? left[at]! : 0);
            left[at] = left[at]! - share;
          }
          if (amount > 0) {
            took = true;
            cartRuleAmounts += 1;
          }
        }
        if (took) applied.add(rule.id);
        if (rule.stopFurtherRules) break;
      }

      expect(priced.appliedRuleIds.filter((id) => id !== 'coupon').sort(), where).toStrictEqual(
        [...applied].sort(),
      );
      if (free && ctx.shippingRates.length > 0) {
        freeDeliveries += 1;
        expect(priced.shippingPaise, where).toBe(codFeePaise);
      }
    }

    // G1: the generator reached the cases it exists for.
    expect(cartRuleAmounts).toBeGreaterThan(300);
    expect(freeDeliveries).toBeGreaterThan(100);
  });
});
