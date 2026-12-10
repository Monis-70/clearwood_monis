import { allocateProportionally } from '@shared/money';

/**
 * What a refund is worth.
 *
 * PURE: no Prisma, no clock, no I/O. Everything arrives as fixtures, which is what makes the
 * awkward cases — a coupon spread across three lines, a partial return of one of two chairs —
 * unit tests rather than things discovered in production.
 *
 * THE LAW IT ENFORCES (Prompt 9A, L2): a refund is computed from the FROZEN order lines. It never
 * re-prices anything and never accepts an amount from a caller. The only number a human chooses is
 * a QUANTITY; the money follows from the snapshot.
 *
 * THE INVARIANT: refunding every remaining unit of every line must return exactly what is still
 * refundable — not a paise more, not a paise less. Per-unit values are therefore never computed by
 * dividing and rounding independently; they are allocated with `allocateProportionally`, which is
 * lossless, so the parts always re-sum to the whole.
 */

export class RefundCalculationError extends Error {
  readonly code = 'REFUND_CALCULATION_INVALID';

  constructor(
    message: string,
    readonly details: Record<string, unknown>,
    /**
     * Where in the requested lines the refusal points, as a Zod issue path does: `[]` is the list
     * itself, `[1, 'qty']` the second line's quantity. Absent when the whole refund is refused.
     */
    readonly path?: ReadonlyArray<string | number>,
  ) {
    super(message);
    this.name = 'RefundCalculationError';
  }
}

/** A frozen order line, exactly as `OrderItem` stores it. */
export interface RefundableLine {
  orderItemId: string;
  sku: string;
  qty: number;
  /** Units already cancelled before dispatch — they were never charged for in the first place. */
  cancelledQty: number;
  /** Units already refunded by an earlier refund. */
  refundedQty: number;
  refundedAmountPaise: number;
  /** A-075 - the line's tax already refunded, per head (booked; `withOpenClaims` adds claims). */
  refundedCgstPaise?: number;
  refundedSgstPaise?: number;
  refundedIgstPaise?: number;
  unitPricePaise: number;
  lineSubtotalPaise: number;
  lineDiscountPaise: number;
  taxablePaise: number;
  taxPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  taxRateBp: number;
  lineTotalPaise: number;
}

export interface RefundOrderContext {
  orderId: string;
  grandTotalPaise: number;
  paidPaise: number;
  refundedPaise: number;
  /** H7 - capacity already claimed by refunds in flight. Part of the ceiling, not outside it. */
  refundReservedPaise?: number;
  shippingPaise: number;
  /** Rounding applied to the order total at checkout, which has to be given back with the last unit. */
  roundingPaise: number;
  /** Prices included the tax at checkout (the frozen breakdown says so): how a line's tax splits. */
  pricesIncludeTax?: boolean;
  /** A-036 - shipping (before its tax) already refunded or claimed: it goes back once, whole. */
  refundedShippingPaise?: number;
  /** A-036 - rounding already refunded or claimed: it goes back once, with the closing refund. */
  refundedRoundingPaise?: number;
  lines: RefundableLine[];
}

export interface RefundRequestLine {
  orderItemId: string;
  qty: number;
}

export interface TaxHeads {
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
}

export interface RefundLineComputation extends TaxHeads {
  orderItemId: string;
  sku: string;
  qty: number;
  /** Goods value before tax, net of this line's share of any discount. */
  taxablePaise: number;
  /** The goods' tax: the sum of the heads. */
  taxPaise: number;
  /** Goods and their tax - never the line's shipping share or its tax, which go with shipping. */
  amountPaise: number;
  unitRefundPaise: number;
  /** True when this refund takes the line's last unshipped unit — the rounding lands here. */
  isFinalUnit: boolean;
}

export interface RefundComputation extends TaxHeads {
  lines: RefundLineComputation[];
  /** Goods before tax: the lines' taxable values. */
  goodsPaise: number;
  /** All tax going back: the lines' and the shipping's. */
  taxPaise: number;
  /** The shipping charge going back, before its tax (0 when it is not, or went back already). */
  shippingPaise: number;
  /** A-036 - the shipping charge's own tax, per head. */
  shippingCgstPaise: number;
  shippingSgstPaise: number;
  shippingIgstPaise: number;
  roundingPaise: number;
  /** goods + tax + shipping + rounding. */
  totalPaise: number;
  /** True when this refund closes out the entire order. */
  isFullRefund: boolean;
  maxRefundablePaise: number;
}

/** How much of a line is still refundable, in units. */
export function remainingQty(line: RefundableLine): number {
  return Math.max(line.qty - line.cancelledQty - line.refundedQty, 0);
}

/**
 * A-036 - a line's tax covers its goods AND its share of the shipping charge (the engine taxes the
 * shipping at each line's rate). Each head is split between the two once, losslessly, by their
 * values, so a goods refund returns the goods' tax and the shipping's tax goes back with the
 * shipping. `amountPoolPaise` is what refunding every unit of the line returns: goods and their
 * tax.
 */
export function lineTaxParts(
  line: RefundableLine,
  pricesIncludeTax = false,
): { goods: TaxHeads; shipping: TaxHeads; amountPoolPaise: number } {
  const taxableBase = line.taxablePaise + (pricesIncludeTax ? line.taxPaise : 0);
  const goodsBase = Math.max(line.lineSubtotalPaise - line.lineDiscountPaise, 0);
  const shippingShare = Math.max(taxableBase - goodsBase, 0);

  const split = (head: number): [number, number] => {
    if (head === 0 || shippingShare === 0) return [head, 0];
    const [goods = 0, shipping = 0] = allocateProportionally(head, [goodsBase, shippingShare]);
    return [goods, shipping];
  };

  const [goodsCgst, shippingCgst] = split(line.cgstPaise);
  const [goodsSgst, shippingSgst] = split(line.sgstPaise);
  const [goodsIgst, shippingIgst] = split(line.igstPaise);
  const shipping = { cgstPaise: shippingCgst, sgstPaise: shippingSgst, igstPaise: shippingIgst };

  return {
    goods: { cgstPaise: goodsCgst, sgstPaise: goodsSgst, igstPaise: goodsIgst },
    shipping,
    // Inclusive prices: the line total is the goods' price with its tax in it; exclusive: the
    // line total also carries the shipping share's tax, which is the shipping's to return.
    amountPoolPaise: pricesIncludeTax
      ? line.lineTotalPaise
      : line.lineTotalPaise - shipping.cgstPaise - shipping.sgstPaise - shipping.igstPaise,
  };
}

/** A refund still in flight: requested, approved, executing or unverified, and not yet applied. */
export interface OpenRefundClaim {
  amountPaise: number;
  /** True once execution has reserved it on the order, where `refundReservedPaise` counts it. */
  capacityReserved: boolean;
  /** A-036 - the shipping and rounding it takes back. */
  shippingPaise?: number;
  roundingPaise?: number;
  items: {
    orderItemId: string;
    qty: number;
    amountPaise: number;
    cgstPaise?: number;
    sgstPaise?: number;
    igstPaise?: number;
  }[];
}

/**
 * A-017 — the order as a new refund must see it: every refund still in flight counts as if it had
 * already been paid, per line and on the order, so two refunds can never both take the same unit or
 * the same money. `refundedQty` used to move only after execution, so a return refund and a manual
 * refund of the same chair both passed. A-036/A-075 - the same holds for each head of tax, the
 * shipping and the rounding a refund took when it was requested.
 */
export function withOpenClaims(
  order: RefundOrderContext,
  claims: OpenRefundClaim[],
): RefundOrderContext {
  const byLine = new Map<string, { qty: number; amountPaise: number } & TaxHeads>();
  let unreservedPaise = 0;
  let shippingPaise = 0;
  let roundingPaise = 0;

  for (const claim of claims) {
    if (!claim.capacityReserved) unreservedPaise += claim.amountPaise;
    shippingPaise += claim.shippingPaise ?? 0;
    roundingPaise += claim.roundingPaise ?? 0;

    for (const item of claim.items) {
      const entry = byLine.get(item.orderItemId) ?? {
        qty: 0,
        amountPaise: 0,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 0,
      };
      byLine.set(item.orderItemId, {
        qty: entry.qty + item.qty,
        amountPaise: entry.amountPaise + item.amountPaise,
        cgstPaise: entry.cgstPaise + (item.cgstPaise ?? 0),
        sgstPaise: entry.sgstPaise + (item.sgstPaise ?? 0),
        igstPaise: entry.igstPaise + (item.igstPaise ?? 0),
      });
    }
  }

  return {
    ...order,
    refundReservedPaise: (order.refundReservedPaise ?? 0) + unreservedPaise,
    refundedShippingPaise: (order.refundedShippingPaise ?? 0) + shippingPaise,
    refundedRoundingPaise: (order.refundedRoundingPaise ?? 0) + roundingPaise,
    lines: order.lines.map((line) => {
      const claimed = byLine.get(line.orderItemId);
      return claimed
        ? {
            ...line,
            refundedQty: line.refundedQty + claimed.qty,
            refundedAmountPaise: line.refundedAmountPaise + claimed.amountPaise,
            refundedCgstPaise: (line.refundedCgstPaise ?? 0) + claimed.cgstPaise,
            refundedSgstPaise: (line.refundedSgstPaise ?? 0) + claimed.sgstPaise,
            refundedIgstPaise: (line.refundedIgstPaise ?? 0) + claimed.igstPaise,
          }
        : line;
    }),
  };
}

/**
 * R-1 (A-186) - the order as a return raised after `held` must see it, and its refund too: each
 * return still open before it takes the units it holds, in the order they were raised, priced as
 * its own refund will be and counted as if it were already a refund in flight (`withOpenClaims`).
 * So two returns of one line are each priced their own units, never the line's top share twice,
 * and the one that takes the order's last units is the one that gives the rounding back. A held
 * return reserves no money (its refund, once raised, is checked against what is left), and units
 * it holds beyond what is still refundable count as what is left.
 */
export function withHeldReturns(
  order: RefundOrderContext,
  held: readonly (readonly RefundRequestLine[])[],
  options: { includeShipping?: boolean } = {},
): RefundOrderContext {
  return held.reduce<RefundOrderContext>((context, lines) => {
    const byId = new Map(context.lines.map((line) => [line.orderItemId, line]));
    const taking = lines.flatMap((line) => {
      const found = byId.get(line.orderItemId);
      const qty = found ? Math.min(line.qty, remainingQty(found)) : 0;
      return qty > 0 ? [{ orderItemId: line.orderItemId, qty }] : [];
    });
    if (taking.length === 0) return context;

    const priced = priceRefund(context, taking, options);
    return withOpenClaims(context, [
      {
        amountPaise: priced.totalPaise,
        // Not money in flight: no refund of it exists yet, so it holds no capacity.
        capacityReserved: true,
        shippingPaise: priced.shippingPaise,
        roundingPaise: priced.roundingPaise,
        items: priced.lines.map((line) => ({
          orderItemId: line.orderItemId,
          qty: line.qty,
          amountPaise: line.amountPaise,
          cgstPaise: line.cgstPaise,
          sgstPaise: line.sgstPaise,
          igstPaise: line.igstPaise,
        })),
      },
    ]);
  }, order);
}

/** A-017 — the lines of a stored refund that no longer fit what is left of the order. */
export function linesThatNoLongerFit(
  order: RefundOrderContext,
  items: {
    orderItemId: string;
    qty: number;
    amountPaise: number;
    cgstPaise?: number;
    sgstPaise?: number;
    igstPaise?: number;
  }[],
): string[] {
  const byId = new Map(order.lines.map((line) => [line.orderItemId, line]));

  return items
    .filter((item) => {
      const line = byId.get(item.orderItemId);
      if (!line) return true;
      const tax = remainingLineTax(line, order.pricesIncludeTax);
      return (
        item.qty > remainingQty(line) ||
        item.amountPaise > remainingLineValuePaise(line, order.pricesIncludeTax) ||
        (item.cgstPaise ?? 0) > tax.cgstPaise ||
        (item.sgstPaise ?? 0) > tax.sgstPaise ||
        (item.igstPaise ?? 0) > tax.igstPaise
      );
    })
    .map((item) => item.orderItemId);
}

/**
 * Everything a line is still worth, in paise: its goods and their tax.
 *
 * Derived from the frozen totals minus what has already gone back, rather than from
 * `unitPrice × qty` — because the line total already carries its share of the cart-level discount
 * and its tax, and multiplying the unit price would quietly refund the discount too.
 */
export function remainingLineValuePaise(line: RefundableLine, pricesIncludeTax = false): number {
  return Math.max(
    lineTaxParts(line, pricesIncludeTax).amountPoolPaise - line.refundedAmountPaise,
    0,
  );
}

/** A-075 - the goods' tax still on the line, per head: what was taxed minus what went back. */
export function remainingLineTax(line: RefundableLine, pricesIncludeTax = false): TaxHeads {
  const { goods } = lineTaxParts(line, pricesIncludeTax);
  return {
    cgstPaise: Math.max(goods.cgstPaise - (line.refundedCgstPaise ?? 0), 0),
    sgstPaise: Math.max(goods.sgstPaise - (line.refundedSgstPaise ?? 0), 0),
    igstPaise: Math.max(goods.igstPaise - (line.refundedIgstPaise ?? 0), 0),
  };
}

/**
 * Splits a line's frozen totals across its units without losing a paise.
 *
 * Three units of a ₹1,000 line that carries a ₹100 discount are worth 300, 300 and 300 — and the
 * leftover paise has to go somewhere deterministic rather than being rounded away three times.
 */
function perUnit(totalPaise: number, units: number): number[] {
  if (units <= 0) return [];
  return allocateProportionally(totalPaise, new Array(units).fill(1));
}

/**
 * Computes what a refund of the requested quantities is worth.
 *
 * `shipping: true` adds the shipping charge back. That is a business decision, not a calculation —
 * a customer returning one of four chairs does not get the delivery refunded, but a customer whose
 * entire order is cancelled does — so the caller must say, and the caller is an admin.
 *
 * A-075 - every value is the units' share of what is LEFT: the line's remaining value and each
 * head of its remaining tax, spread over its remaining units losslessly. Refunding a line unit by
 * unit therefore returns exactly its tax (three single-unit refunds of a 100-paise line: 34, 33,
 * 33), never a rounded proportion of the original added up again.
 */
export function calculateRefund(
  order: RefundOrderContext,
  requested: RefundRequestLine[],
  options: { includeShipping?: boolean } = {},
): RefundComputation {
  const computation = priceRefund(order, requested, options);

  if (computation.totalPaise <= 0) {
    throw new RefundCalculationError('That refund works out to nothing', {
      orderId: order.orderId,
      totalPaise: computation.totalPaise,
    });
  }

  // The hard ceiling: we cannot return money we never took.
  if (computation.totalPaise > computation.maxRefundablePaise) {
    throw new RefundCalculationError(
      `That refund comes to ${computation.totalPaise} paise but only ${computation.maxRefundablePaise} paise is still refundable`,
      {
        orderId: order.orderId,
        totalPaise: computation.totalPaise,
        maxRefundablePaise: computation.maxRefundablePaise,
      },
    );
  }

  return computation;
}

/**
 * The pricing half of `calculateRefund`: what refunding these units would be worth, with the
 * request's own refusals (a line twice, not on the order, more units than remain) but WITHOUT the
 * money checks - a total of nothing, or more than is still refundable, is returned, not refused.
 *
 * A-186 - a return is priced here, so its amounts are its refund's paisa for paisa; it is priced
 * before its refund is asked for, when the money it will be held to may not be recorded yet.
 */
export function priceRefund(
  order: RefundOrderContext,
  requested: RefundRequestLine[],
  options: { includeShipping?: boolean } = {},
): RefundComputation {
  // A-036 - with no units left on any line, what remains is the order's own: the shipping and the
  // rounding a cancellation still has to give back.
  if (requested.length === 0 && order.lines.some((line) => remainingQty(line) > 0)) {
    throw new RefundCalculationError(
      'A refund must include at least one line',
      { orderId: order.orderId },
      [],
    );
  }

  const inclusive = order.pricesIncludeTax ?? false;
  const byId = new Map(order.lines.map((line) => [line.orderItemId, line]));
  const seen = new Set<string>();
  const lines: RefundLineComputation[] = [];

  for (const [index, request] of requested.entries()) {
    if (seen.has(request.orderItemId)) {
      throw new RefundCalculationError(
        'The same line was listed twice',
        { orderItemId: request.orderItemId },
        [index, 'orderItemId'],
      );
    }
    seen.add(request.orderItemId);

    const line = byId.get(request.orderItemId);
    if (!line) {
      throw new RefundCalculationError(
        'That line is not on this order',
        { orderItemId: request.orderItemId },
        [index, 'orderItemId'],
      );
    }

    if (request.qty <= 0) {
      throw new RefundCalculationError(
        'A refund quantity must be at least one',
        { orderItemId: request.orderItemId, qty: request.qty },
        [index, 'qty'],
      );
    }

    const available = remainingQty(line);
    if (request.qty > available) {
      throw new RefundCalculationError(
        `Only ${available} unit(s) of ${line.sku} can still be refunded`,
        { orderItemId: request.orderItemId, requested: request.qty, available },
        [index, 'qty'],
      );
    }

    // Units are valued against what is LEFT on the line, so a second partial refund cannot
    // re-refund value the first one already returned.
    const tax = remainingLineTax(line, inclusive);
    const take = (total: number): number => sum(perUnit(total, available).slice(0, request.qty));

    const amountPaise = take(remainingLineValuePaise(line, inclusive));
    const cgstPaise = take(tax.cgstPaise);
    const sgstPaise = take(tax.sgstPaise);
    const igstPaise = take(tax.igstPaise);
    const taxPaise = cgstPaise + sgstPaise + igstPaise;

    lines.push({
      orderItemId: line.orderItemId,
      sku: line.sku,
      qty: request.qty,
      taxablePaise: amountPaise - taxPaise,
      taxPaise,
      cgstPaise,
      sgstPaise,
      igstPaise,
      amountPaise,
      unitRefundPaise: request.qty > 0 ? Math.round(amountPaise / request.qty) : 0,
      isFinalUnit: request.qty === available,
    });
  }

  // Every remaining unit of every line is going back: this closes the order out.
  const closesOrder = order.lines.every((line) => {
    const requestedQty =
      requested.find((entry) => entry.orderItemId === line.orderItemId)?.qty ?? 0;
    return requestedQty >= remainingQty(line);
  });

  // A-036 - the shipping charge goes back once, whole, with the tax the lines charged on it.
  const shippingTaken = (order.refundedShippingPaise ?? 0) > 0;
  const includeShipping = (options.includeShipping ?? closesOrder) && !shippingTaken;
  const shippingTax: TaxHeads = { cgstPaise: 0, sgstPaise: 0, igstPaise: 0 };
  let shippingPaise = 0;
  if (includeShipping && order.shippingPaise > 0) {
    for (const line of order.lines) {
      const { shipping } = lineTaxParts(line, inclusive);
      shippingTax.cgstPaise += shipping.cgstPaise;
      shippingTax.sgstPaise += shipping.sgstPaise;
      shippingTax.igstPaise += shipping.igstPaise;
    }
    // Inclusive prices carry the shipping's tax inside the charge; exclusive, on top of it.
    shippingPaise = inclusive
      ? order.shippingPaise - shippingTax.cgstPaise - shippingTax.sgstPaise - shippingTax.igstPaise
      : order.shippingPaise;
  }

  // The checkout rounding belongs to the order, not to a line, so it only comes back when the
  // whole order does - and once. Otherwise two partial refunds would each try to return it.
  const roundingPaise =
    closesOrder && (order.refundedRoundingPaise ?? 0) === 0 ? order.roundingPaise : 0;

  const goodsPaise = sum(lines.map((line) => line.taxablePaise));
  const heads: TaxHeads = {
    cgstPaise: sum(lines.map((line) => line.cgstPaise)) + shippingTax.cgstPaise,
    sgstPaise: sum(lines.map((line) => line.sgstPaise)) + shippingTax.sgstPaise,
    igstPaise: sum(lines.map((line) => line.igstPaise)) + shippingTax.igstPaise,
  };
  const taxPaise = heads.cgstPaise + heads.sgstPaise + heads.igstPaise;
  const totalPaise = goodsPaise + taxPaise + shippingPaise + roundingPaise;

  // Money held by a refund that has not landed yet is NOT available: if it did land, offering it
  // again would refund the same money twice.
  const maxRefundablePaise = Math.max(
    order.paidPaise - order.refundedPaise - (order.refundReservedPaise ?? 0),
    0,
  );

  return {
    lines,
    goodsPaise,
    taxPaise,
    ...heads,
    shippingPaise,
    shippingCgstPaise: shippingTax.cgstPaise,
    shippingSgstPaise: shippingTax.sgstPaise,
    shippingIgstPaise: shippingTax.igstPaise,
    roundingPaise,
    totalPaise,
    isFullRefund: closesOrder && totalPaise === maxRefundablePaise,
    maxRefundablePaise,
  };
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
