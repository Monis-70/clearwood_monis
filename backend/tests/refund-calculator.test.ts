import { describe, expect, it } from 'vitest';

import type {
  PriceRequest,
  PricingContext,
  PricingLineContext,
  PricingSettings,
} from '@shared/types/pricing';

import { calculate } from '../src/modules/pricing/pricing.engine';
import {
  calculateRefund,
  linesThatNoLongerFit,
  priceRefund,
  RefundCalculationError,
  remainingQty,
  withHeldReturns,
  withOpenClaims,
  type OpenRefundClaim,
  type RefundComputation,
  type RefundOrderContext,
  type RefundRequestLine,
  type RefundableLine,
} from '../src/modules/payments/refund/refundCalculator';
import {
  planReversals,
  ReversalPlanError,
  type ReversibleTransfer,
} from '../src/modules/payments/refund/reversalPlanner';

/**
 * Both units under test are PURE, so every case here is a fixture rather than a database.
 *
 * The canonical case is the one from Prompt 9A: a ₹6,000 order split ₹5,000 to PRIMARY and ₹1,000
 * to PARTNER_A. It is asserted end to end — full refund and partial — because it is the case that
 * proves the split and the reversal agree with each other.
 */

/* --------------------------------------------------------------- fixtures */

function line(overrides: Partial<RefundableLine> = {}): RefundableLine {
  // One ₹2,000 unit at 18% GST inclusive: 200000 total = 169492 taxable + 30508 tax.
  return {
    orderItemId: 'item-1',
    sku: 'CW-SOFA-1',
    qty: 1,
    cancelledQty: 0,
    refundedQty: 0,
    refundedAmountPaise: 0,
    unitPricePaise: 200_000,
    lineSubtotalPaise: 200_000,
    lineDiscountPaise: 0,
    taxablePaise: 169_492,
    taxPaise: 30_508,
    cgstPaise: 15_254,
    sgstPaise: 15_254,
    igstPaise: 0,
    taxRateBp: 1_800,
    lineTotalPaise: 200_000,
    ...overrides,
  };
}

function order(overrides: Partial<RefundOrderContext> = {}): RefundOrderContext {
  const lines = overrides.lines ?? [line()];
  const total = lines.reduce((sum, entry) => sum + entry.lineTotalPaise, 0);

  return {
    orderId: 'order-1',
    grandTotalPaise: total,
    paidPaise: total,
    refundedPaise: 0,
    shippingPaise: 0,
    roundingPaise: 0,
    ...overrides,
    lines,
  };
}

/** The canonical ₹6,000 order: three ₹2,000 units on one line. */
function canonicalOrder(): RefundOrderContext {
  return order({
    lines: [
      line({
        qty: 3,
        lineSubtotalPaise: 600_000,
        taxablePaise: 508_475,
        taxPaise: 91_525,
        cgstPaise: 45_763,
        sgstPaise: 45_762,
        lineTotalPaise: 600_000,
      }),
    ],
  });
}

/** The canonical split: PRIMARY ₹5,000, PARTNER_A ₹1,000. */
function canonicalTransfers(): ReversibleTransfer[] {
  return [
    {
      transferId: 'trf-partner',
      providerTransferId: 'trf_mock_partner',
      accountId: 'acct-partner',
      accountKey: 'PARTNER_A',
      accountName: 'Partner A',
      providerAccountId: 'acc_partner',
      isPrimary: false,
      amountPaise: 100_000,
      reversedPaise: 0,
    },
    {
      transferId: 'trf-primary',
      providerTransferId: 'trf_mock_primary',
      accountId: 'acct-primary',
      accountKey: 'PRIMARY',
      accountName: 'ClearWood',
      providerAccountId: 'acc_primary',
      isPrimary: true,
      amountPaise: 500_000,
      reversedPaise: 0,
    },
  ];
}

/* ------------------------------------------------------- refund calculator */

describe('refundCalculator', () => {
  it('refunds a whole single-unit line at its frozen total', () => {
    const result = calculateRefund(order(), [{ orderItemId: 'item-1', qty: 1 }]);

    expect(result.totalPaise).toBe(200_000);
    expect(result.taxPaise).toBe(30_508);
    expect(result.goodsPaise).toBe(169_492);
    expect(result.isFullRefund).toBe(true);
  });

  it('splits a partial refund without losing a paise', () => {
    const result = calculateRefund(canonicalOrder(), [{ orderItemId: 'item-1', qty: 1 }]);

    // 600000 / 3 divides exactly; the point is that the parts re-sum to the whole.
    expect(result.lines[0]!.amountPaise).toBe(200_000);
    expect(result.totalPaise).toBe(200_000);
    expect(result.isFullRefund).toBe(false);
  });

  it('never loses a paise when a line does not divide evenly', () => {
    const awkward = order({
      lines: [line({ qty: 3, lineTotalPaise: 100_000, taxPaise: 15_254 })],
    });

    const parts = [1, 1, 1].map(
      (qty) => calculateRefund(awkward, [{ orderItemId: 'item-1', qty }]).totalPaise,
    );

    // Each unit is 33333.33 paise; three independent roundings would lose one.
    const whole = calculateRefund(awkward, [{ orderItemId: 'item-1', qty: 3 }]).totalPaise;
    expect(whole).toBe(100_000);
    expect(parts.every((part) => part === 33_333 || part === 33_334)).toBe(true);
  });

  it('refunding every unit returns exactly what was paid', () => {
    const result = calculateRefund(canonicalOrder(), [{ orderItemId: 'item-1', qty: 3 }]);

    expect(result.totalPaise).toBe(600_000);
    expect(result.isFullRefund).toBe(true);
    expect(result.maxRefundablePaise).toBe(600_000);
  });

  it('does not re-refund value an earlier refund already returned', () => {
    const partlyRefunded = order({
      lines: [
        line({
          qty: 3,
          refundedQty: 1,
          refundedAmountPaise: 200_000,
          lineTotalPaise: 600_000,
          taxPaise: 91_525,
        }),
      ],
      paidPaise: 600_000,
      refundedPaise: 200_000,
    });

    const result = calculateRefund(partlyRefunded, [{ orderItemId: 'item-1', qty: 2 }]);

    expect(result.totalPaise).toBe(400_000);
    expect(result.maxRefundablePaise).toBe(400_000);
  });

  it('refuses to refund more units than remain', () => {
    expect(() => calculateRefund(canonicalOrder(), [{ orderItemId: 'item-1', qty: 4 }])).toThrow(
      RefundCalculationError,
    );
  });

  it('refuses to refund more money than was taken', () => {
    const underpaid = order({ paidPaise: 50_000 });

    expect(() => calculateRefund(underpaid, [{ orderItemId: 'item-1', qty: 1 }])).toThrow(
      /only 50000 paise is still refundable/,
    );
  });

  it('refuses a line that is not on the order', () => {
    expect(() => calculateRefund(order(), [{ orderItemId: 'nope', qty: 1 }])).toThrow(
      /not on this order/,
    );
  });

  it('refuses the same line listed twice', () => {
    expect(() =>
      calculateRefund(order(), [
        { orderItemId: 'item-1', qty: 1 },
        { orderItemId: 'item-1', qty: 1 },
      ]),
    ).toThrow(/listed twice/);
  });

  it('returns shipping only when the whole order goes back', () => {
    const withShipping = order({
      lines: [line({ qty: 2, lineTotalPaise: 400_000 })],
      shippingPaise: 50_000,
      paidPaise: 450_000,
    });

    const partial = calculateRefund(withShipping, [{ orderItemId: 'item-1', qty: 1 }]);
    expect(partial.shippingPaise).toBe(0);

    const full = calculateRefund(withShipping, [{ orderItemId: 'item-1', qty: 2 }]);
    expect(full.shippingPaise).toBe(50_000);
    expect(full.totalPaise).toBe(450_000);
  });

  it('ignores units that were cancelled before dispatch', () => {
    const partlyCancelled = line({ qty: 3, cancelledQty: 1 });
    expect(remainingQty(partlyCancelled)).toBe(2);
  });
});

/* ------------------------------------- A-036 / A-075: tax per head, shipping and rounding */

/** What booking a refund does to the order the next refund reads (applyToOrder, in memory). */
function booked(context: RefundOrderContext, result: RefundComputation): RefundOrderContext {
  return {
    ...context,
    refundedPaise: context.refundedPaise + result.totalPaise,
    refundedShippingPaise: (context.refundedShippingPaise ?? 0) + result.shippingPaise,
    refundedRoundingPaise: (context.refundedRoundingPaise ?? 0) + result.roundingPaise,
    lines: context.lines.map((entry) => {
      const taken = result.lines.find((item) => item.orderItemId === entry.orderItemId);
      return taken
        ? {
            ...entry,
            refundedQty: entry.refundedQty + taken.qty,
            refundedAmountPaise: entry.refundedAmountPaise + taken.amountPaise,
            refundedCgstPaise: (entry.refundedCgstPaise ?? 0) + taken.cgstPaise,
            refundedSgstPaise: (entry.refundedSgstPaise ?? 0) + taken.sgstPaise,
            refundedIgstPaise: (entry.refundedIgstPaise ?? 0) + taken.igstPaise,
          }
        : entry;
    }),
  };
}

/** A computed refund as the claim it makes while it waits (A-017). */
function claimOf(result: RefundComputation): OpenRefundClaim {
  return {
    amountPaise: result.totalPaise,
    capacityReserved: false,
    shippingPaise: result.shippingPaise,
    roundingPaise: result.roundingPaise,
    items: result.lines.map((item) => ({
      orderItemId: item.orderItemId,
      qty: item.qty,
      amountPaise: item.amountPaise,
      cgstPaise: item.cgstPaise,
      sgstPaise: item.sgstPaise,
      igstPaise: item.igstPaise,
    })),
  };
}

function total(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0);
}

describe('A-075 - the tax of successive refunds of one line', () => {
  // Three units taxed 100 paise intra-state: 50 CGST + 50 SGST on 556 paise of goods.
  const taxedLine = () =>
    order({
      lines: [
        line({
          qty: 3,
          unitPricePaise: 185,
          lineSubtotalPaise: 556,
          taxablePaise: 556,
          taxPaise: 100,
          cgstPaise: 50,
          sgstPaise: 50,
          lineTotalPaise: 656,
        }),
      ],
    });

  it('returns exactly the line’s 100 paise over three single-unit refunds, each booked first', () => {
    let context = taxedLine();
    const refunds: RefundComputation[] = [];
    for (let unit = 0; unit < 3; unit += 1) {
      const result = calculateRefund(context, [{ orderItemId: 'item-1', qty: 1 }]);
      refunds.push(result);
      context = booked(context, result);
    }

    expect(total(refunds.map((refund) => refund.taxPaise))).toBe(100);
    expect(total(refunds.map((refund) => refund.cgstPaise))).toBe(50);
    expect(total(refunds.map((refund) => refund.sgstPaise))).toBe(50);
    expect(total(refunds.map((refund) => refund.totalPaise))).toBe(656);
  });

  it('claims exactly the line’s tax with three pending refunds, which fit in any execution order', () => {
    const claims: OpenRefundClaim[] = [];
    const refunds: RefundComputation[] = [];
    for (let unit = 0; unit < 3; unit += 1) {
      const result = calculateRefund(withOpenClaims(taxedLine(), claims), [
        { orderItemId: 'item-1', qty: 1 },
      ]);
      refunds.push(result);
      claims.push(claimOf(result));
    }
    expect(total(refunds.map((refund) => refund.cgstPaise))).toBe(50);
    expect(total(refunds.map((refund) => refund.sgstPaise))).toBe(50);

    // Executed last first: each must still fit what the booked ones and the waiting ones leave.
    let context = taxedLine();
    const waiting = new Set([0, 1, 2]);
    for (const index of [2, 0, 1]) {
      waiting.delete(index);
      const others = [...waiting].map((other) => claims[other]!);
      expect(linesThatNoLongerFit(withOpenClaims(context, others), refunds[index]!.lines)).toEqual(
        [],
      );
      context = booked(context, refunds[index]!);
    }
    expect(context.lines[0]).toMatchObject({
      refundedQty: 3,
      refundedAmountPaise: 656,
      refundedCgstPaise: 50,
      refundedSgstPaise: 50,
    });
  });
});

describe('A-036 - the delivery charge, its tax and the rounding', () => {
  // Two units: 10,000 paise of goods and 1,000 of delivery, taxed 18 % intra-state on 11,000 -
  // 990 CGST + 990 SGST, of which 90 + 90 is the delivery's. 12,980 rounded to 13,000.
  const delivered = () =>
    order({
      lines: [
        line({
          qty: 2,
          unitPricePaise: 5_000,
          lineSubtotalPaise: 10_000,
          taxablePaise: 11_000,
          taxPaise: 1_980,
          cgstPaise: 990,
          sgstPaise: 990,
          lineTotalPaise: 11_980,
        }),
      ],
      shippingPaise: 1_000,
      roundingPaise: 20,
      grandTotalPaise: 13_000,
      paidPaise: 13_000,
    });

  it('returns the goods’ tax with goods, and the delivery’s tax and the rounding with the last', () => {
    const first = calculateRefund(delivered(), [{ orderItemId: 'item-1', qty: 1 }]);
    expect(first).toMatchObject({
      totalPaise: 5_900,
      cgstPaise: 450,
      sgstPaise: 450,
      shippingPaise: 0,
      roundingPaise: 0,
    });

    const last = calculateRefund(booked(delivered(), first), [{ orderItemId: 'item-1', qty: 1 }]);
    expect(last).toMatchObject({
      shippingPaise: 1_000,
      shippingCgstPaise: 90,
      shippingSgstPaise: 90,
      cgstPaise: 540,
      roundingPaise: 20,
      totalPaise: 7_100,
    });
    expect(first.totalPaise + last.totalPaise).toBe(13_000);
    expect(first.cgstPaise + last.cgstPaise).toBe(990);
  });

  it('gives the delivery back once: a later refund leaves it out, claimed or booked', () => {
    const early = calculateRefund(delivered(), [{ orderItemId: 'item-1', qty: 1 }], {
      includeShipping: true,
    });
    expect(early.totalPaise).toBe(5_900 + 1_180);

    for (const context of [
      withOpenClaims(delivered(), [claimOf(early)]),
      booked(delivered(), early),
    ]) {
      const rest = calculateRefund(context, [{ orderItemId: 'item-1', qty: 1 }], {
        includeShipping: true,
      });
      expect(rest).toMatchObject({
        shippingPaise: 0,
        shippingCgstPaise: 0,
        roundingPaise: 20,
        totalPaise: 5_920,
      });
    }
  });

  it('with no unit left, refunds what is left of the order: the delivery and its tax', () => {
    const goods = calculateRefund(delivered(), [{ orderItemId: 'item-1', qty: 2 }], {
      includeShipping: false,
    });
    expect(goods).toMatchObject({ shippingPaise: 0, roundingPaise: 20, totalPaise: 11_820 });

    const rest = calculateRefund(booked(delivered(), goods), [], { includeShipping: true });
    expect(rest).toMatchObject({ shippingPaise: 1_000, roundingPaise: 0, totalPaise: 1_180 });
    expect(goods.totalPaise + rest.totalPaise).toBe(13_000);

    // While a unit is left, a refund still has to name one.
    expect(() => calculateRefund(delivered(), [], { includeShipping: true })).toThrow(
      /at least one line/,
    );
  });

  it('splits the same way when the prices included the tax', () => {
    // 11,800 of goods (10,000 + 1,800 tax) and 1,180 of delivery (1,000 + 180), 18 % intra-state.
    const inclusive = order({
      pricesIncludeTax: true,
      lines: [
        line({
          qty: 2,
          unitPricePaise: 5_900,
          lineSubtotalPaise: 11_800,
          taxablePaise: 11_000,
          taxPaise: 1_980,
          cgstPaise: 990,
          sgstPaise: 990,
          lineTotalPaise: 11_800,
        }),
      ],
      shippingPaise: 1_180,
      grandTotalPaise: 12_980,
      paidPaise: 12_980,
    });

    expect(calculateRefund(inclusive, [{ orderItemId: 'item-1', qty: 2 }])).toMatchObject({
      goodsPaise: 10_000,
      cgstPaise: 990,
      sgstPaise: 990,
      shippingPaise: 1_000,
      shippingCgstPaise: 90,
      shippingSgstPaise: 90,
      totalPaise: 12_980,
    });
  });
});

/* -------------------------------- every refund sequence adds up, on orders the engine priced */

/** mulberry32: the same orders and the same refund sequences on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random order priced by the real engine, as checkout freezes it onto the order (L2). */
function pricedOrder(random: () => number, index: number): RefundOrderContext {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const settings: PricingSettings = {
    pricesIncludeTax: random() < 0.3,
    sellerStateCode: 'MH',
    defaultPlaceOfSupply: 'MH',
    shippingTaxable: random() < 0.8,
    shippingTaxRateBp: 1_800,
    roundTotalToRupee: random() < 0.7,
    freeShippingThresholdPaise: 5_000_000,
    showSavingsBadge: false,
    minOrderValuePaise: 0,
  };

  const lines: PricingLineContext[] = Array.from(
    { length: 1 + Math.floor(random() * 3) },
    (_, n) => ({
      lineId: `L${n}`,
      productId: `p${n}`,
      productName: `Product ${n}`,
      productSlug: `product-${n}`,
      variantId: `v${n}`,
      variantSku: `SKU-${n}`,
      baseUnitPaise: 1_000 + Math.floor(random() * 3_000_000),
      listPricePaise: null,
      categoryIds: [],
      collectionIds: [],
      brandId: null,
      optionValueIds: [],
      taxClass: {
        id: `tax-${n}`,
        code: 'GST',
        rateBp: pick([0, 500, 1_200, 1_800, 2_800]),
        hsnCode: '9403',
      },
      isMadeToOrder: false,
      leadTimeDays: null,
      weightGrams: 5_000,
      adjustments: [],
      tiers: [],
      priceListItems: [],
    }),
  );

  const context: PricingContext = {
    settings,
    customerGroup: null,
    customerId: null,
    isFirstOrder: false,
    channel: 'WEB',
    buyerStateCode: pick(['MH', 'KA']),
    pincode: '400001',
    lines,
    coupon:
      random() < 0.4
        ? {
            id: 'c-ten',
            code: 'TEN',
            name: 'Ten off',
            type: 'PERCENT',
            valueBp: 1_000,
            valuePaise: null,
            minSubtotalPaise: null,
            maxDiscountPaise: null,
            isStackable: false,
            isAutoApply: false,
            firstOrderOnly: false,
            appliesTo: null,
            termsText: null,
          }
        : null,
    autoCoupons: [],
    discountRules: [],
    shippingRates: [
      {
        id: 'rate-1',
        zoneId: 'zone-1',
        zoneCode: 'METRO',
        method: 'STANDARD',
        name: 'Standard delivery',
        conditionType: 'PRICE',
        minValue: null,
        maxValue: null,
        basePaise: pick([0, 4_999, 49_900, 99_900]),
        perUnitPaise: null,
        freeAbovePaise: null,
        etaMinDays: 2,
        etaMaxDays: 5,
        priority: 10,
      },
    ],
    shippingZoneCode: null,
  };
  const request: PriceRequest = {
    lines: lines.map((entry) => ({
      lineId: entry.lineId,
      productId: entry.productId,
      variantId: entry.variantId,
      qty: 1 + Math.floor(random() * 4),
    })),
    channel: 'WEB',
    now: '2026-06-15T10:00:00.000Z',
  };

  const { breakdown } = calculate(context, request);

  return {
    orderId: `order-${index}`,
    grandTotalPaise: breakdown.grandTotalPaise,
    paidPaise: breakdown.grandTotalPaise,
    refundedPaise: 0,
    shippingPaise: breakdown.shippingPaise,
    roundingPaise: breakdown.roundingPaise,
    pricesIncludeTax: breakdown.pricesIncludeTax,
    lines: breakdown.lines.map((entry) => ({
      orderItemId: entry.lineId,
      sku: entry.lineId,
      qty: entry.qty,
      cancelledQty: 0,
      refundedQty: 0,
      refundedAmountPaise: 0,
      unitPricePaise: entry.unitPricePaise,
      lineSubtotalPaise: entry.subtotalPaise,
      lineDiscountPaise: entry.discountPaise,
      taxablePaise: entry.taxablePaise,
      taxPaise: entry.taxPaise,
      cgstPaise: entry.taxSplit.cgstPaise,
      sgstPaise: entry.taxSplit.sgstPaise,
      igstPaise: entry.taxSplit.igstPaise,
      taxRateBp: entry.taxRateBp,
      lineTotalPaise: entry.totalPaise,
    })),
  };
}

describe('A-036 / A-075 - any sequence of refunds returns exactly what was paid, head by head', () => {
  it('holds for 300 seeded orders, refunded in random parts, some waiting while others book', () => {
    const random = seeded(0xa036);

    for (let index = 0; index < 300; index += 1) {
      const priced = pricedOrder(random, index);
      let context = priced;
      const waiting: RefundComputation[] = [];
      const refunds: RefundComputation[] = [];

      const view = () => withOpenClaims(context, waiting.map(claimOf));
      while (view().lines.some((entry) => remainingQty(entry) > 0)) {
        const open = view().lines.filter((entry) => remainingQty(entry) > 0);
        const target = open[Math.floor(random() * open.length)]!;
        const qty = 1 + Math.floor(random() * remainingQty(target));

        const result = calculateRefund(view(), [{ orderItemId: target.orderItemId, qty }], {
          ...(random() < 0.2 ? { includeShipping: true } : {}),
        });
        refunds.push(result);

        if (random() < 0.5) waiting.push(result);
        else context = booked(context, result);
      }
      // The ones still waiting execute last, newest first.
      for (const result of waiting.reverse()) context = booked(context, result);

      const label = `order ${index}`;
      expect(total(refunds.map((refund) => refund.totalPaise)), label).toBe(priced.paidPaise);
      for (const head of ['cgstPaise', 'sgstPaise', 'igstPaise'] as const) {
        expect(total(refunds.map((refund) => refund[head])), `${label} ${head}`).toBe(
          total(priced.lines.map((entry) => entry[head])),
        );
      }
      expect(context.refundedRoundingPaise, label).toBe(priced.roundingPaise);
      // The delivery charge goes back once: before its tax, or with it when prices included it.
      const shippingNet = total(refunds.map((refund) => refund.shippingPaise));
      const shippingTax = total(
        refunds.map(
          (refund) =>
            refund.shippingCgstPaise + refund.shippingSgstPaise + refund.shippingIgstPaise,
        ),
      );
      expect(priced.pricesIncludeTax ? shippingNet + shippingTax : shippingNet, label).toBe(
        priced.shippingPaise,
      );
    }
  });
});

/* ---------- R-1 (A-186): returns open at once are priced in turn, and paid so in any order */

describe('R-1 (A-186) - returns open at once are priced in turn, and their refunds pay those prices', () => {
  const RETURN = { includeShipping: false };

  /** A refund's lines reduced to their money: what a return's price must equal, head by head. */
  const money = (result: RefundComputation) =>
    result.lines.map((entry) => ({
      orderItemId: entry.orderItemId,
      qty: entry.qty,
      amountPaise: entry.amountPaise,
      cgstPaise: entry.cgstPaise,
      sgstPaise: entry.sgstPaise,
      igstPaise: entry.igstPaise,
    }));

  it('holds for 400 seeded orders with two or three returns, completed in any order, refunds booked or waiting', () => {
    const random = seeded(0xa186);
    let cases = 0;
    let moved = 0;
    let rounded = 0;

    for (let index = 0; index < 400; index += 1) {
      const priced = pricedOrder(random, index);

      // Two or three returns of the order's units, never the same unit twice; the last one takes
      // everything left half the time, so it closes the order.
      const left = new Map(priced.lines.map((entry) => [entry.orderItemId, entry.qty]));
      const count = 2 + Math.floor(random() * 2);
      const returns: RefundRequestLine[][] = [];
      for (let made = 0; made < count; made += 1) {
        const everything = made === count - 1 && random() < 0.5;
        const lines = priced.lines.flatMap((entry) => {
          const free = left.get(entry.orderItemId) ?? 0;
          if (free === 0 || (!everything && random() < 0.3)) return [];
          const qty = everything ? free : 1 + Math.floor(random() * free);
          left.set(entry.orderItemId, free - qty);
          return [{ orderItemId: entry.orderItemId, qty }];
        });
        if (lines.length > 0) returns.push(lines);
      }
      if (returns.length < 2) continue;
      cases += 1;

      // Raised in turn: each priced after the ones raised before it, as a raise and an approval do.
      const prices = returns.map((lines, at) =>
        priceRefund(withHeldReturns(priced, returns.slice(0, at), RETURN), lines, RETURN),
      );
      for (const [at, price] of prices.entries()) {
        if (price.totalPaise !== priceRefund(priced, returns[at]!, RETURN).totalPaise) moved += 1;
        if (price.roundingPaise !== 0) rounded += 1;
      }

      // Completed in a seeded order: each refund counts the returns raised before it that are
      // still open, and the refunds already raised, waiting or booked.
      const sequence = [...returns.keys()];
      for (let at = sequence.length - 1; at > 0; at -= 1) {
        const other = Math.floor(random() * (at + 1));
        [sequence[at], sequence[other]] = [sequence[other]!, sequence[at]!];
      }
      let context = priced;
      const waiting: RefundComputation[] = [];
      const completed = new Set<number>();
      for (const at of sequence) {
        const open = returns.filter((_, other) => other < at && !completed.has(other));
        const view = withHeldReturns(withOpenClaims(context, waiting.map(claimOf)), open, RETURN);
        const refund = calculateRefund(view, returns[at]!, RETURN);

        const label = `order ${index}: return ${at + 1} of ${returns.length}`;
        expect(refund.totalPaise, label).toBeGreaterThan(0);
        expect(refund.totalPaise, label).toBe(prices[at]!.totalPaise);
        expect(refund.roundingPaise, `${label} rounding`).toBe(prices[at]!.roundingPaise);
        expect(money(refund), `${label} lines`).toEqual(money(prices[at]!));

        completed.add(at);
        if (random() < 0.5) waiting.push(refund);
        else context = booked(context, refund);
      }
    }

    // G1: real cases, prices that taking the others in turn moved, and roundings given back.
    expect(cases).toBeGreaterThan(200);
    expect(moved, 'returns whose price in turn is not their price alone').toBeGreaterThan(0);
    expect(rounded, 'returns that close the order with a rounding').toBeGreaterThan(0);
  });

  it('holds no money for a held return, and counts no unit twice', () => {
    // Three units of 100 paise and 1 paisa over: the first return holds the top share.
    const context = order({
      lines: [
        line({
          qty: 3,
          unitPricePaise: 100,
          lineSubtotalPaise: 301,
          taxablePaise: 301,
          taxPaise: 0,
          cgstPaise: 0,
          sgstPaise: 0,
          lineTotalPaise: 301,
        }),
      ],
    });
    const held = withHeldReturns(context, [[{ orderItemId: 'item-1', qty: 1 }]], RETURN);

    expect(held.refundReservedPaise ?? 0).toBe(0);
    expect(held.lines[0]).toMatchObject({ refundedQty: 1, refundedAmountPaise: 101 });
    expect(priceRefund(held, [{ orderItemId: 'item-1', qty: 1 }], RETURN).totalPaise).toBe(100);
    // A held return asking for more than is left takes only what is left.
    const over = withHeldReturns(held, [[{ orderItemId: 'item-1', qty: 5 }]], RETURN);
    expect(over.lines[0]).toMatchObject({ refundedQty: 3, refundedAmountPaise: 301 });
  });
});

/* -------------------------------------------------------- reversal planner */

describe('reversalPlanner', () => {
  it('reverses the canonical split exactly: 500000 primary + 100000 partner', () => {
    const plan = planReversals(600_000, canonicalTransfers());

    const byKey = Object.fromEntries(
      plan.reversals.map((entry) => [entry.accountKey, entry.amountPaise]),
    );

    expect(byKey.PRIMARY).toBe(500_000);
    expect(byKey.PARTNER_A).toBe(100_000);
    expect(plan.totalReversedPaise).toBe(600_000);
    expect(plan.hasShortfall).toBe(false);
  });

  it('splits a partial refund proportionally across both accounts', () => {
    // ₹1,200 of a ₹6,000 order split 5000/1000 → 1000 primary, 200 partner.
    const plan = planReversals(120_000, canonicalTransfers());

    const byKey = Object.fromEntries(
      plan.reversals.map((entry) => [entry.accountKey, entry.amountPaise]),
    );

    expect(byKey.PRIMARY).toBe(100_000);
    expect(byKey.PARTNER_A).toBe(20_000);
    expect(plan.totalReversedPaise).toBe(120_000);
  });

  it('always sums to exactly the refund, however awkward the ratio', () => {
    const awkward: ReversibleTransfer[] = [
      { ...canonicalTransfers()[0]!, amountPaise: 33_333 },
      { ...canonicalTransfers()[1]!, amountPaise: 66_667 },
    ];

    for (const refund of [1, 7, 99, 12_345, 99_999, 100_000]) {
      const plan = planReversals(refund, awkward);
      expect(plan.totalReversedPaise).toBe(refund);
    }
  });

  it('PRIMARY_FIRST spares the partner until the platform is exhausted', () => {
    const plan = planReversals(120_000, canonicalTransfers(), 'PRIMARY_FIRST');

    const byKey = Object.fromEntries(
      plan.reversals.map((entry) => [entry.accountKey, entry.amountPaise]),
    );

    expect(byKey.PRIMARY).toBe(120_000);
    expect(byKey.PARTNER_A ?? 0).toBe(0);
    expect(plan.totalReversedPaise).toBe(120_000);
  });

  it('PRIMARY_FIRST reaches the partner once our own share runs out', () => {
    const plan = planReversals(550_000, canonicalTransfers(), 'PRIMARY_FIRST');

    const byKey = Object.fromEntries(
      plan.reversals.map((entry) => [entry.accountKey, entry.amountPaise]),
    );

    expect(byKey.PRIMARY).toBe(500_000);
    expect(byKey.PARTNER_A).toBe(50_000);
  });

  it('never reverses more than a transfer still holds', () => {
    const partlyReversed = canonicalTransfers().map((transfer) => ({
      ...transfer,
      reversedPaise: transfer.amountPaise - 10_000,
    }));

    const plan = planReversals(20_000, partlyReversed);

    expect(plan.totalReversedPaise).toBe(20_000);
    for (const entry of plan.reversals) {
      expect(entry.amountPaise).toBeLessThanOrEqual(entry.availablePaise);
    }
  });

  it('reports a shortfall rather than over-reversing', () => {
    const plan = planReversals(700_000, canonicalTransfers());

    expect(plan.totalReversedPaise).toBe(600_000);
    expect(plan.hasShortfall).toBe(true);
    expect(plan.shortfallPaise).toBe(100_000);
    expect(plan.primaryAbsorbedPaise).toBe(100_000);
  });

  it('falls back to the platform when there was no split at all', () => {
    const plan = planReversals(200_000, []);

    expect(plan.reversals).toHaveLength(0);
    expect(plan.primaryAbsorbedPaise).toBe(200_000);
    expect(plan.hasShortfall).toBe(false);
  });

  it('treats a fully reversed transfer as nothing left to take', () => {
    const exhausted = canonicalTransfers().map((transfer) => ({
      ...transfer,
      reversedPaise: transfer.amountPaise,
    }));

    const plan = planReversals(100_000, exhausted);
    expect(plan.reversals).toHaveLength(0);
    expect(plan.primaryAbsorbedPaise).toBe(100_000);
  });

  it('refuses a zero or fractional refund', () => {
    expect(() => planReversals(0, canonicalTransfers())).toThrow(ReversalPlanError);
    expect(() => planReversals(-5, canonicalTransfers())).toThrow(ReversalPlanError);
    expect(() => planReversals(10.5, canonicalTransfers())).toThrow(ReversalPlanError);
  });
});
