import { Prisma, type Order, type OrderItem } from '@prisma/client';

import type { RefundStatus, ReversalStatus, TransferStatus } from '@shared/enums';
import type { RefundRequestInput } from '@shared/schemas/fulfilment';
import type { RefundAllowedAction } from '@shared/types/order';

import { logger } from '../../../config/logger';
import { prisma } from '../../../config/prisma';
import { payment as paymentDriver } from '../../../container';
import {
  classifyProviderError,
  ProviderCallError,
  redactedJson,
  refundIdempotencyKey,
  type ProviderRefund,
  type ProviderReversal,
} from '../../../drivers/payment';
import { outbox, runInTransaction, type OutboxTx } from '../../../events/outbox';
import { orderRepository, type OrderWithDetail } from '../../../repositories/order.repository';
import {
  paymentRepository,
  paymentTransferRepository,
  refundRepository,
  transferReversalRepository,
} from '../../../repositories/payment.repository';
import { returnRepository } from '../../../repositories/return.repository';
import { shipmentRepository } from '../../../repositories/shipment.repository';
import { AppError } from '../../../utils/AppError';
import { jsonColumn } from '../../../utils/jsonColumn';
import type { RequestContext } from '../../../utils/requestContext';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../../auth/audit.service';
import { inventoryService } from '../../catalog-admin/inventory.service';
import {
  returnHoldings,
  returnRefundReference,
  type ReturnHolding,
} from '../../fulfilment/returnStateMachine';
import {
  REFUND_ACTION_FROM,
  refundAllowedActions,
  refundStatusFromProvider,
  RESERVED_REVERSAL_STATUSES,
  SETTLED_TRANSFER_STATUSES,
} from '../paymentStates';

import {
  calculateRefund,
  linesThatNoLongerFit,
  priceRefund,
  RefundCalculationError,
  remainingQty,
  withHeldReturns,
  withOpenClaims,
  type RefundComputation,
  type RefundOrderContext,
  type RefundRequestLine,
} from './refundCalculator';
import {
  planReversals,
  type ReversalPlan,
  type ReversalPolicy,
  type ReversibleTransfer,
} from './reversalPlanner';
import { refundReservation, type ReversalReservation } from './refundReservation';

/**
 * Refund execution: request → approve → execute.
 *
 * Prompt 9A could only RECORD a refund. This is the half that actually moves money, which means it
 * is the most dangerous file in the project. Five rules hold it together:
 *
 *  1. **The amount is never supplied.** It is derived from the frozen order lines by
 *     `refundCalculator` at request time and frozen on the Refund row. A caller chooses quantities;
 *     nobody, including an admin, can type an amount.
 *  2. **Never partially applied.** The provider call is the commit point. Everything before it is
 *     preparation, everything after is bookkeeping, and a provider failure leaves the refund FAILED
 *     with no stock moved, no transfer reversed and no order status changed.
 *  3. **Idempotent.** Execution is a compare-and-set from APPROVED to PROCESSING, so two admins
 *     clicking at once produce one provider call. A refund that already has a `providerRefundId`
 *     returns it rather than issuing a second.
 *  4. **Restock goes through inventory.service and nowhere else.** It is also OPT-IN: a returned
 *     sofa with a scratch is not stock, and putting it back would sell a damaged item to somebody.
 *  5. **Reversals are planned before they are executed**, by the pure planner, and asserted to sum
 *     to the refund. A partner's share comes back from the partner.
 */

interface Actor {
  actorType: 'ADMIN' | 'CUSTOMER' | 'SYSTEM';
  actorId?: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  /** A-128 - the request a staff action came from, for the audit row its transaction writes. */
  request?: RequestContext | null;
}

/** Thrown inside the reversal transaction so a rejected guard rolls the increment back. */
class TransferGuardRejection extends Error {}

/** What a cancelled order's refund is asked for with (`requestCancellationRefund`). */
interface CancellationRefundInput {
  paymentId: string;
  reason: string;
  note: string | null;
  requestedByType: Actor['actorType'];
  requestedById?: string | null;
  clientReference: string;
}

/**
 * A-128 - a refund (money) commits with its audit row, named for its number (UX-76): asked for by
 * staff, raised by a return's completion or a cancellation, or by a capture its order did not take.
 */
function refundRaisedIn(
  tx: Prisma.TransactionClient,
  refund: { id: string; refundNumber: string; amountPaise: number },
  orderNumber: string,
  actor: StatusActor,
): Promise<void> {
  return auditService.recordActionIn(tx, {
    action: 'CREATE',
    entity: 'Refund',
    entityId: refund.id,
    entityLabel: refund.refundNumber,
    severity: 'CRITICAL',
    actor,
    meta: { refundNumber: refund.refundNumber, orderNumber, amountPaise: refund.amountPaise },
  });
}

/** Thrown inside `unbook`'s transaction so a counter that misses rolls every decrement back. */
class UnbookRejection extends Error {}

/** A reversal sent this long ago has had its answer; one Razorpay had not made by then never was. */
const REVERSAL_ANSWER_MS = 10 * 60_000;

/**
 * A-040 - why a refund Razorpay processed could not be booked on the order: kept on the refund,
 * which the attention queue lists at once (REFUND_NOT_BOOKED).
 */
const UNBOOKABLE: Record<string, string> = {
  REFUND_EXCEEDS_PAID:
    'Razorpay processed this refund, but the order has no room left to record it: its refunds would exceed what was paid. Check this order’s refunds before refunding anything else.',
  REFUND_EXCEEDS_LINE:
    'Razorpay processed this refund, but one of its lines would be refunded beyond what was ordered. Check this order’s refunds before refunding anything else.',
  REFUND_EXCEEDS_SHIPPING:
    'Razorpay processed this refund, but another refund had already given back this order’s delivery charge or its rounding. Check this order’s refunds before refunding anything else.',
};

export interface RefundPreview {
  computation: RefundComputation;
  reversalPlan: ReversalPlan;
  canExecute: boolean;
  blockedReason: string | null;
}

/** What the calculator needs from an order: its money columns and its frozen lines. */
export type RefundableOrder = Pick<
  Order,
  | 'id'
  | 'grandTotalPaise'
  | 'paidPaise'
  | 'refundedPaise'
  | 'refundReservedPaise'
  | 'shippingPaise'
  | 'roundingPaise'
  | 'refundedShippingPaise'
  | 'refundedRoundingPaise'
  | 'breakdownJson'
> & { items: OrderItem[] };

/**
 * A-036 - whether the order's prices included the tax, as its frozen breakdown says: it decides
 * how a line's tax splits between its goods and its share of the shipping. An unreadable breakdown
 * is logged by jsonColumn and read as exclusive, the seeded setting.
 */
const breakdownColumn = jsonColumn<{ pricesIncludeTax?: boolean }>(
  undefined,
  'Order.breakdownJson',
);

function toRefundContext(order: RefundableOrder): RefundOrderContext {
  return {
    orderId: order.id,
    grandTotalPaise: order.grandTotalPaise,
    paidPaise: order.paidPaise,
    refundedPaise: order.refundedPaise,
    refundReservedPaise: order.refundReservedPaise,
    shippingPaise: order.shippingPaise,
    roundingPaise: order.roundingPaise,
    pricesIncludeTax: breakdownColumn.parse(order.breakdownJson, {}).pricesIncludeTax === true,
    refundedShippingPaise: order.refundedShippingPaise,
    refundedRoundingPaise: order.refundedRoundingPaise,
    lines: order.items.map((item) => ({
      orderItemId: item.id,
      sku: item.sku,
      qty: item.qty,
      cancelledQty: item.cancelledQty,
      refundedQty: item.refundedQty,
      refundedAmountPaise: item.refundedAmountPaise,
      refundedCgstPaise: item.refundedCgstPaise,
      refundedSgstPaise: item.refundedSgstPaise,
      refundedIgstPaise: item.refundedIgstPaise,
      unitPricePaise: item.unitPricePaise,
      lineSubtotalPaise: item.lineSubtotalPaise,
      lineDiscountPaise: item.lineDiscountPaise,
      taxablePaise: item.taxablePaise,
      taxPaise: item.taxPaise,
      cgstPaise: item.cgstPaise,
      sgstPaise: item.sgstPaise,
      igstPaise: item.igstPaise,
      taxRateBp: item.taxRateBp,
      lineTotalPaise: item.lineTotalPaise,
    })),
  };
}

/**
 * A-036 - the parts of a computed refund frozen on its row with the amount: each item's tax per
 * head, the shipping and its tax, the rounding. The credit note prints them; nothing re-derives
 * them later. A-078 - and the units each item takes off the shipping.
 */
function frozenParts(computation: RefundComputation, withdrawn: Map<string, number>) {
  return {
    amountPaise: computation.totalPaise,
    isFullRefund: computation.isFullRefund,
    shippingPaise: computation.shippingPaise,
    shippingCgstPaise: computation.shippingCgstPaise,
    shippingSgstPaise: computation.shippingSgstPaise,
    shippingIgstPaise: computation.shippingIgstPaise,
    roundingPaise: computation.roundingPaise,
    items: {
      create: computation.lines.map((line) => ({
        orderItemId: line.orderItemId,
        qty: line.qty,
        amountPaise: line.amountPaise,
        taxPaise: line.taxPaise,
        cgstPaise: line.cgstPaise,
        sgstPaise: line.sgstPaise,
        igstPaise: line.igstPaise,
        withdrawnQty: withdrawn.get(line.orderItemId) ?? 0,
      })),
    },
  };
}

type ShippableLine = Pick<OrderItem, 'id' | 'qty' | 'cancelledQty'>;

/**
 * A-078 - per line, the units no live forward parcel carries and no other live refund has taken
 * off the shipping: what a refund asked for now may withdraw. Read under the order lock, which
 * every parcel and every refund of the order takes first.
 */
async function unparcelledUnits(
  tx: Prisma.TransactionClient,
  order: { id: string; items: ShippableLine[] },
  exceptRefundId?: string,
): Promise<Map<string, number>> {
  const parcelled = await shipmentRepository.forwardParcelledByOrderItem(order.id, tx);
  const withdrawn = await refundRepository.withdrawnByOrderItem(order.id, tx, exceptRefundId);

  return new Map(
    order.items.map((item) => [
      item.id,
      Math.max(
        item.qty -
          item.cancelledQty -
          (parcelled.get(item.id) ?? 0) -
          (withdrawn.get(item.id) ?? 0),
        0,
      ),
    ]),
  );
}

/**
 * A-078 - the units each refunded line takes off the shipping: those not yet in a parcel come back
 * first, up to the units refunded, so a refund before dispatch is never shipped and a refund of
 * delivered goods withdraws nothing. A return's refund takes none: its units came back.
 */
async function withdrawalFor(
  tx: Prisma.TransactionClient,
  order: { id: string; items: ShippableLine[] },
  lines: { orderItemId: string; qty: number }[],
  returnedGoods: boolean,
): Promise<Map<string, number>> {
  if (returnedGoods || lines.length === 0) return new Map();
  const free = await unparcelledUnits(tx, order);
  return new Map(
    lines.map((line) => [line.orderItemId, Math.min(line.qty, free.get(line.orderItemId) ?? 0)]),
  );
}

/**
 * A-078 - the refund state lives in `paymentStatus`, never in `status`: CAPTURED until money goes
 * back, PARTIALLY_REFUNDED, then REFUNDED once all of it has. A refund of a duplicate payment
 * leaves the order's own payment as it was (A-016). Runs inside the transaction that moved the
 * order's refund counters, which holds its row, so the status always agrees with them.
 */
async function syncPaymentStatusIn(
  tx: Prisma.TransactionClient,
  orderId: string,
  write = true,
): Promise<{ from: string; to: string } | null> {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { paidPaise: true, refundedPaise: true, paymentStatus: true },
  });
  if (order.paidPaise <= 0) return null;

  const duplicates = await tx.refund.aggregate({
    where: {
      orderId,
      reason: 'DUPLICATE_PAYMENT',
      status: 'PROCESSED',
      capacityConfirmed: true,
    },
    _sum: { amountPaise: true },
  });
  const duplicatePaise = duplicates._sum.amountPaise ?? 0;
  const refunded = order.refundedPaise - duplicatePaise;
  const paid = order.paidPaise - duplicatePaise;
  const expected =
    refunded <= 0 ? 'CAPTURED' : refunded >= paid ? 'REFUNDED' : 'PARTIALLY_REFUNDED';

  if (expected === order.paymentStatus) return null;
  // Only an order whose money was taken: a payment still pending, failed or expired keeps its word.
  if (!['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(order.paymentStatus)) return null;

  if (write) {
    await tx.order.update({
      where: { id: orderId },
      data: { paymentStatus: expected, version: { increment: 1 } },
    });
  }
  return { from: order.paymentStatus, to: expected };
}

/**
 * S-1 - what the order's open returns hold (`returnHoldings`), oldest first, read in the caller's
 * transaction (or, for a preview, as it stands): units coming back, whose refund or replacement is
 * their return's. A refund raised under a return's reference (`exceptReference`) is that return's
 * own, and is not held off from itself.
 */
async function returnHoldingsIn(
  db: Prisma.TransactionClient,
  orderId: string,
  exceptReference?: string,
): Promise<ReturnHolding[]> {
  const open = (await returnRepository.openForOrder(orderId, db)).filter(
    (row) => returnRefundReference(row.returnNumber) !== exceptReference,
  );
  const raised = await refundRepository.referencesIn(
    db,
    orderId,
    open
      .filter((row) => row.status === 'COMPLETING')
      .map((row) => returnRefundReference(row.returnNumber)),
  );
  return returnHoldings(open, raised);
}

/** S-1 - the units of one line the open returns hold, and the returns that hold them. */
function heldOf(
  holdings: readonly ReturnHolding[],
  orderItemId: string,
): { units: number; holders: ReturnHolding[] } {
  const holders = holdings.filter((holding) =>
    holding.lines.some((line) => line.orderItemId === orderItemId),
  );
  const units = holders.reduce(
    (total, holding) =>
      total +
      holding.lines.reduce(
        (sum, line) => (line.orderItemId === orderItemId ? sum + line.qty : sum),
        0,
      ),
    0,
  );
  return { units, holders };
}

/**
 * S-1 - a refund asked for by hand never takes a unit an open return holds: that unit is coming
 * back, and its refund (or replacement) is the return's. 409 REFUND_UNITS_IN_RETURN names the
 * return in the way, in words for staff: refund it through that return, or cancel the return first.
 * The units no return holds are refunded, and priced, as the order stands: a held unit has not come
 * back yet, so it never lets a refund close the order (its delivery charge, its rounding) early.
 * `namesField`: the lines are the request's own (`lines.{n}.qty`); a stored refund's are not.
 */
function refuseHeldUnits(
  context: RefundOrderContext,
  holdings: readonly ReturnHolding[],
  lines: readonly { orderItemId: string; qty: number }[],
  namesField = true,
): void {
  for (const [index, request] of lines.entries()) {
    const line = context.lines.find((entry) => entry.orderItemId === request.orderItemId);
    if (!line) continue;

    const { units, holders } = heldOf(holdings, request.orderItemId);
    const available = Math.max(remainingQty(line) - units, 0);
    if (units === 0 || request.qty <= available) continue;

    const numbers = holders.map((holding) => holding.returnNumber);
    const one = numbers.length === 1;
    const theReturn = one ? 'that return' : 'those returns';
    throw new AppError(
      409,
      'REFUND_UNITS_IN_RETURN',
      `${units === 1 ? '1 unit' : `${units} units`} of ${line.sku} ${units === 1 ? 'is' : 'are'} ` +
        `coming back in ${one ? `return ${numbers[0]}` : `returns ${numbers.join(' and ')}`}: ` +
        `refund ${units === 1 ? 'it' : 'them'} through ${theReturn}, or cancel ${theReturn} ` +
        `first. ${available === 0 ? 'None' : available} can be refunded here.`,
      {
        orderItemId: request.orderItemId,
        sku: line.sku,
        requested: request.qty,
        available,
        held: units,
        returnId: holders[0]!.returnId,
        returnNumber: numbers[0],
        returnNumbers: numbers,
        ...(namesField ? { field: `lines.${index}.qty` } : {}),
      },
    );
  }
}

/**
 * A-078, A-209 - the order's derivation from its parcels that a refund's booking or failure owes
 * (the units it took off the shipping may have been all that was still owed, or are owed again),
 * as durable work of that write (S2): an `order.followParcels` outbox row written in its
 * transaction, delivered after the commit and retried until it is done - never a call after the
 * commit that a crash loses or whose failure is only logged. Keyed on the refund's version after
 * the write, so each write owes one row and a row is never written twice.
 */
async function followParcelsLater(
  tx: OutboxTx,
  refund: { id: string; orderId: string; refundNumber: string },
  change: 'booked' | 'failed',
): Promise<void> {
  const version = await refundRepository.versionIn(tx, refund.id);
  await outbox.enqueue(tx, {
    topic: 'order.followParcels',
    aggregateType: 'Order',
    aggregateId: refund.orderId,
    payload: { orderId: refund.orderId, reason: `refund ${refund.refundNumber} ${change}` },
    dedupeKey: `order.followParcels:refund:${refund.id}:${version}`,
  });
}

/**
 * A-078, A-209 - moves a refund to FAILED (predicated, as `advance`) and, in the same transaction,
 * records the order's derivation it owes: a failed refund is no longer live, so the units it took
 * off the shipping are owed again, and an order fulfilled without them must say it is not. False
 * when the refund was in no status FAILED follows: nothing was written.
 */
async function failRefund(
  refund: { id: string; orderId: string; refundNumber: string },
  data: Prisma.RefundUpdateManyMutationInput,
): Promise<boolean> {
  return runInTransaction(async (tx) => {
    if (!(await refundRepository.advance(refund.id, 'FAILED', data, tx))) return false;
    await followParcelsLater(tx, refund, 'failed');
    return true;
  });
}

/**
 * The refund the request describes, or the calculator's refusal as a 422 the caller can act on
 * (R4): a refusal is an answer, never a 500. Preview and request share it.
 */
function computeRefund(context: RefundOrderContext, input: RefundRequestInput): RefundComputation {
  return asAnswer(
    () =>
      calculateRefund(context, input.lines, {
        ...(input.includeShipping === undefined ? {} : { includeShipping: input.includeShipping }),
      }),
    'lines',
  );
}

/** A calculator refusal as a 422; UX-58: one of the requested lines named, as `lines.1.qty`. */
function asAnswer<T>(work: () => T, field: string): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof RefundCalculationError) {
      const named = error.path ? [field, ...error.path].join('.') : undefined;
      throw new AppError(422, error.code, error.message, {
        ...error.details,
        ...(named ? { field: named } : {}),
      });
    }
    throw error;
  }
}

/**
 * A-018 - the legs a refund takes a share back from: those Razorpay processed (reversed at once)
 * and those still on their way or failed (the share waits on the leg as an obligation, executed if
 * and when the partner is paid, so a retried leg cannot pay out a refunded share). A cancelled or
 * fully reversed leg holds nothing.
 */
const SHAREABLE_TRANSFER_STATUSES = [
  'PROCESSED',
  'PARTIALLY_REVERSED',
  'PENDING',
  'RETRYING',
  'FAILED',
];

interface ShareableTransfer extends ReversibleTransfer {
  /** Razorpay processed it, so its share can be reversed now. */
  settled: boolean;
}

/** The transfers a refund shares, in the shape the pure planner wants. */
async function reversibleTransfers(orderId: string): Promise<ShareableTransfer[]> {
  const transfers = await paymentTransferRepository.forOrder(orderId);

  return transfers
    .filter((transfer) => SHAREABLE_TRANSFER_STATUSES.includes(transfer.status))
    .map((transfer) => ({
      transferId: transfer.id,
      providerTransferId: transfer.providerTransferId,
      accountId: transfer.splitAccountId,
      accountKey: transfer.account.key,
      accountName: transfer.account.name,
      providerAccountId: transfer.account.providerAccountId,
      isPrimary: transfer.account.isPrimary,
      amountPaise: transfer.amountPaise,
      reversedPaise: transfer.reversedPaise,
      settled:
        SETTLED_TRANSFER_STATUSES.includes(transfer.status as TransferStatus) &&
        transfer.providerTransferId !== null,
    }));
}

export const refundService = {
  /**
   * What this refund would do, without doing any of it.
   *
   * Drives the admin's live preview. An admin about to return ₹6,000 of somebody's money should be
   * able to see the line maths AND which account each rupee comes out of before they commit.
   */
  async preview(orderNumber: string, input: RefundRequestInput): Promise<RefundPreview> {
    const order = await orderRepository.findByNumber(orderNumber);
    if (!order) throw AppError.notFound('Order not found');

    // What `request` would allow: refunds still in flight already claim their lines (A-017), and
    // the units open returns hold are theirs (S-1).
    const context = withOpenClaims(
      toRefundContext(order),
      await refundRepository.openClaims(order.id),
    );
    refuseHeldUnits(context, await returnHoldingsIn(prisma, order.id), input.lines);
    const computation = computeRefund(context, input);

    const transfers = await reversibleTransfers(order.id);
    const reversalPlan = planReversals(
      computation.totalPaise,
      transfers,
      input.reversalPolicy as ReversalPolicy,
    );

    const blockedReason = await this.blockedReason(order);

    return { computation, reversalPlan, canExecute: blockedReason === null, blockedReason };
  },

  /**
   * A-186 - what refunding these units would pay now, priced as `request` prices them: from the
   * frozen lines, every refund still in flight counted as paid (A-017), read in the caller's
   * transaction (which holds the order's lock), and without the money checks (`priceRefund`). A
   * return's lines are priced here, so they are what its refund pays, paisa for paisa, when
   * nothing else is refunded in between. `field` names the request's list in a refusal. R-1 -
   * `held`: the units of the order's returns still open before this one, taken in turn
   * (`withHeldReturns`), as its refund will count them.
   */
  async priceUnitsIn(
    tx: Prisma.TransactionClient,
    order: RefundableOrder,
    lines: { orderItemId: string; qty: number }[],
    options: {
      includeShipping: boolean;
      field: string;
      held?: readonly (readonly RefundRequestLine[])[];
    },
  ): Promise<RefundComputation> {
    const context = withHeldReturns(
      withOpenClaims(toRefundContext(order), await refundRepository.openClaims(order.id, tx)),
      options.held ?? [],
      { includeShipping: options.includeShipping },
    );
    return asAnswer(
      () => priceRefund(context, lines, { includeShipping: options.includeShipping }),
      options.field,
    );
  },

  /** Why this order cannot be refunded right now, or null. */
  async blockedReason(order: OrderWithDetail): Promise<string | null> {
    if (order.paidPaise <= 0) return 'Nothing has been paid on this order yet';
    if (order.paidPaise - order.refundedPaise <= 0) return 'This order is already fully refunded';

    // H7 - a refund whose outcome is unknown still holds its capacity, so the ceiling is lower
    // than "paid minus refunded" until reconciliation resolves it.
    if (order.paidPaise - order.refundedPaise - order.refundReservedPaise <= 0) {
      return 'A refund on this order is awaiting verification with the provider; its amount is held until that is resolved';
    }

    const captured = await paymentRepository.capturedFor(order.id);
    if (!captured) return 'This order has no captured payment to refund against';

    return null;
  },

  /**
   * D10 - whether a refund can be requested on this order now: nothing blocks it
   * (`blockedReason`), and money is left that no refund still in flight already claims (A-017's
   * open claims, as `request` counts them). Which lines, and how much, the calculator decides per
   * request. S-1 - and, while a return is open, a unit left that no return holds (or none left at
   * all, so the delivery charge or the rounding can still go back).
   */
  async refundable(order: OrderWithDetail): Promise<boolean> {
    if ((await this.blockedReason(order)) !== null) return false;

    const context = withOpenClaims(
      toRefundContext(order),
      await refundRepository.openClaims(order.id),
    );
    if (context.paidPaise - context.refundedPaise - (context.refundReservedPaise ?? 0) <= 0) {
      return false;
    }
    // Only a return under way holds units, and only it keeps the order RETURN_REQUESTED (A-048).
    if (order.status !== 'RETURN_REQUESTED') return true;

    const holdings = await returnHoldingsIn(prisma, order.id);
    const left = context.lines.filter((line) => remainingQty(line) > 0);
    return (
      left.length === 0 ||
      left.some((line) => remainingQty(line) > heldOf(holdings, line.orderItemId).units)
    );
  },

  /**
   * Records a refund and freezes its amount. Money does NOT move here.
   *
   * Splitting request from execution is what makes approval meaningful: the figures an approver
   * sees are the figures that will be paid, because they were computed once and stored.
   *
   * A-017 — requests on one order queue on its row, and each is calculated as if every refund
   * still in flight had already been paid, so two of them can never claim the same unit or the
   * same money. `clientReference` makes a request idempotent: a caller that names one (a return
   * names its own) gets the refund already recorded under it instead of a second.
   *
   * A-078 — units not yet in a parcel are taken off the shipping with the refund (`withdrawnQty`),
   * so the order keeps its status and still ships the rest. `returnedGoods` (a return's refund)
   * withdraws none: those units were shipped and came back.
   *
   * R-1 (A-186) - a return's refund is priced as the return was: `held` reads, in this request's
   * transaction, the units of the order's returns still open before it, which its price counts as
   * taken (`withHeldReturns`); `noteFor` words the refund's note from what it computed (a return
   * says so when that is not what was approved). S-1 - any other refund (staff's, by hand) never
   * takes a unit an open return holds (409 REFUND_UNITS_IN_RETURN names the return).
   */
  async request(
    orderNumber: string,
    input: RefundRequestInput,
    actor: Actor,
    options: {
      clientReference?: string;
      returnedGoods?: boolean;
      held?: (tx: Prisma.TransactionClient) => Promise<readonly (readonly RefundRequestLine[])[]>;
      noteFor?: (computation: RefundComputation) => string | null;
    } = {},
  ) {
    const found = await orderRepository.findByNumber(orderNumber);
    if (!found) throw AppError.notFound('Order not found');

    const blocked = await this.blockedReason(found);
    if (blocked) throw new AppError(422, 'REFUND_NOT_POSSIBLE', blocked);

    const captured = await paymentRepository.capturedFor(found.id);
    if (!captured) throw new AppError(422, 'REFUND_NOT_POSSIBLE', 'No captured payment');

    const refund = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${found.id} FOR UPDATE`;

        if (options.clientReference) {
          const existing = await tx.refund.findUnique({
            where: { clientReference: options.clientReference },
            include: { items: true },
          });
          if (existing) return existing;
        }

        const order = await tx.order.findUniqueOrThrow({
          where: { id: found.id },
          include: { items: { orderBy: { position: 'asc' } } },
        });
        const claimed = withOpenClaims(
          toRefundContext(order),
          await refundRepository.openClaims(order.id, tx),
        );
        if (!options.held) {
          // S-1 - a refund asked for by hand leaves what open returns hold to them.
          refuseHeldUnits(
            claimed,
            await returnHoldingsIn(tx, order.id, options.clientReference),
            input.lines,
          );
        }
        const context = options.held
          ? withHeldReturns(claimed, await options.held(tx), {
              ...(input.includeShipping === undefined
                ? {}
                : { includeShipping: input.includeShipping }),
            })
          : claimed;
        const computation = computeRefund(context, input);
        const withdrawn = await withdrawalFor(
          tx,
          order,
          computation.lines,
          options.returnedGoods ?? false,
        );

        // Counted under the lock, so two requests can no longer draw the same number.
        const sequence = (await tx.refund.count({ where: { orderId: order.id } })) + 1;
        const refundNumber = `${found.orderNumber}/R${String(sequence).padStart(2, '0')}`;

        const created = await tx.refund.create({
          data: {
            orderId: order.id,
            paymentId: captured.id,
            refundNumber,
            // Frozen here. Execution reads this and never recomputes.
            ...frozenParts(computation, withdrawn),
            status: 'REQUESTED',
            reason: input.reason,
            reasonNote: options.noteFor?.(computation) ?? input.note ?? null,
            requestedByType: actor.actorType,
            requestedById: actor.actorId ?? null,
            restockRequested: input.restock,
            clientReference: options.clientReference ?? refundNumber,
          },
          include: { items: true },
        });
        await refundRaisedIn(tx, created, found.orderNumber, actor);
        return created;
      },
      // Reads after the lock must see what the previous holder committed.
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    logger.info(
      { refundNumber: refund.refundNumber, orderNumber, amountPaise: refund.amountPaise },
      'refund requested',
    );

    return refund;
  },

  /**
   * Records an amount-only refund (no lines) under the order lock: A-016's refund of money captured
   * for an order that did not take it. It has no parts, so it reverses no supply and gets no
   * credit note (A-036). A `clientReference` makes it idempotent, as in `request`.
   */
  async recordAmountRefund(
    orderId: string,
    input: {
      paymentId: string;
      amountPaise: number;
      reason: string;
      note: string | null;
      requestedByType: Actor['actorType'];
      requestedById?: string | null;
      clientReference?: string;
    },
    actor: StatusActor = SYSTEM_ACTOR,
  ) {
    return prisma.$transaction((tx) => this.recordAmountRefundIn(tx, orderId, input, actor), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });
  },

  /**
   * `recordAmountRefund` inside the caller's transaction (A-029: a confirmation that finds its
   * order closed records the capture and asks for its refund in the transaction that captured it,
   * so a crash can never leave the money with no refund asked for). Takes the order lock itself.
   * A-128: the refund commits with its audit row (`actor`: SYSTEM unless a person asked for it).
   */
  async recordAmountRefundIn(
    tx: Prisma.TransactionClient,
    orderId: string,
    input: {
      paymentId: string;
      amountPaise: number;
      reason: string;
      note: string | null;
      requestedByType: Actor['actorType'];
      requestedById?: string | null;
      clientReference?: string;
    },
    actor: StatusActor = SYSTEM_ACTOR,
  ) {
    await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${orderId} FOR UPDATE`;

    if (input.clientReference) {
      const existing = await tx.refund.findUnique({
        where: { clientReference: input.clientReference },
      });
      if (existing) return existing;
    }

    const order = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { orderNumber: true },
    });
    const sequence = (await tx.refund.count({ where: { orderId } })) + 1;
    const refundNumber = `${order.orderNumber}/R${String(sequence).padStart(2, '0')}`;

    const created = await tx.refund.create({
      data: {
        orderId,
        paymentId: input.paymentId,
        refundNumber,
        amountPaise: input.amountPaise,
        status: 'REQUESTED',
        reason: input.reason,
        reasonNote: input.note,
        isFullRefund: true,
        requestedByType: input.requestedByType,
        requestedById: input.requestedById ?? null,
        restockRequested: false,
        clientReference: input.clientReference ?? refundNumber,
      },
    });
    await refundRaisedIn(tx, created, order.orderNumber, actor);
    return created;
  },

  /**
   * A-036 - the refund of a cancelled order: every unit still refundable, the shipping and the
   * rounding, built by the calculator like any other refund, so its credit note reverses the tax
   * the invoice charged. Under the order lock and keyed on the order, so it is recorded once
   * (A-016); refunds still in flight keep what they claimed. Null when nothing is left. A-128: the
   * refund commits with its audit row, naming who cancelled (`actor`; SYSTEM for the sweep). In a
   * transaction of its own: the reconciliation's sweep asks for the refund of an order an earlier
   * release cancelled without one (a cancel now raises it itself, `requestCancellationRefundIn`).
   */
  async requestCancellationRefund(
    orderId: string,
    input: CancellationRefundInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ) {
    return prisma.$transaction(
      (tx) => this.requestCancellationRefundIn(tx, orderId, input, actor),
      // Reads after the lock must see what the previous holder committed.
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  },

  /**
   * `requestCancellationRefund` inside the caller's transaction (A-337): an order's cancel raises
   * its refund in the transaction that cancels it, so the cancel, its refund and both audit rows
   * commit together or not at all. It writes rows only; the money moves when the refund is
   * executed (Razorpay), never here. Takes the order lock itself, which the cancel's
   * compare-and-set already holds, so every read after it sees what the order's earlier lock
   * holders committed.
   */
  async requestCancellationRefundIn(
    tx: Prisma.TransactionClient,
    orderId: string,
    input: CancellationRefundInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ) {
    await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${orderId} FOR UPDATE`;

    const existing = await tx.refund.findUnique({
      where: { clientReference: input.clientReference },
    });
    if (existing) return existing;

    const order = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: { orderBy: { position: 'asc' } } },
    });
    const context = withOpenClaims(
      toRefundContext(order),
      await refundRepository.openClaims(order.id, tx),
    );
    const heldPaise =
      context.paidPaise - context.refundedPaise - (context.refundReservedPaise ?? 0);
    if (heldPaise <= 0) return null;

    const lines = context.lines
      .filter((line) => remainingQty(line) > 0)
      .map((line) => ({ orderItemId: line.orderItemId, qty: remainingQty(line) }));

    let computation: RefundComputation | null = null;
    try {
      computation = calculateRefund(context, lines, { includeShipping: true });
    } catch (error) {
      if (!(error instanceof RefundCalculationError)) throw error;
    }

    if (!computation || computation.totalPaise !== heldPaise) {
      // M4 - the lines no longer account for the money the order holds (a refund recorded
      // before C4 took an amount without lines, or the payment differs from the total). A
      // cancelled order keeps no money (A-016), so it goes back as an amount; the log names
      // the order, and that refund has no parts for a credit note to print.
      logger.error(
        { orderId, heldPaise, computedPaise: computation?.totalPaise ?? null },
        'cancellation refund recorded as an amount: the order lines do not account for its money',
      );
      return this.recordAmountRefundIn(
        tx,
        orderId,
        {
          paymentId: input.paymentId,
          amountPaise: heldPaise,
          reason: input.reason,
          note: input.note,
          requestedByType: input.requestedByType,
          requestedById: input.requestedById ?? null,
          clientReference: input.clientReference,
        },
        actor,
      );
    }

    const sequence = (await tx.refund.count({ where: { orderId } })) + 1;
    const refundNumber = `${order.orderNumber}/R${String(sequence).padStart(2, '0')}`;
    // Nothing of a cancelled order ships; its units are recorded as never shipped all the same.
    const withdrawn = await withdrawalFor(tx, order, computation.lines, false);

    const created = await tx.refund.create({
      data: {
        orderId,
        paymentId: input.paymentId,
        refundNumber,
        ...frozenParts(computation, withdrawn),
        status: 'REQUESTED',
        reason: input.reason,
        reasonNote: input.note,
        requestedByType: input.requestedByType,
        requestedById: input.requestedById ?? null,
        // The cancellation put the units back on sale itself (A-039).
        restockRequested: false,
        clientReference: input.clientReference,
      },
    });
    await refundRaisedIn(tx, created, order.orderNumber, actor);
    return created;
  },

  /**
   * A-210 - a refund as the admin's refund routes answer it (raise, approve, execute): the row, and
   * what staff can do to it now (`refundAllowedActions`, from the table `approve` and `execute`
   * enforce).
   */
  withActions<T extends { status: string; executionLockedAt: Date | null }>(
    refund: T,
  ): T & { allowedActions: RefundAllowedAction[] } {
    return { ...refund, allowedActions: refundAllowedActions(refund) };
  },

  /** A-128: the approval commits with its audit row (`note`: the staff member's words, in it). */
  async approve(refundId: string, actor: Actor, options: { note?: string | null } = {}) {
    const refund = await refundRepository.findById(refundId);
    if (!refund) throw AppError.notFound('Refund not found');

    if (refund.status === 'APPROVED') return refund;

    // H4 - no route may walk an unverified refund back into an executable state.
    if (refund.status === 'PENDING_VERIFICATION') {
      throw new AppError(
        403,
        'REFUND_AWAITING_VERIFICATION',
        'This refund is awaiting verification with the provider and cannot be acted on',
        { refundNumber: refund.refundNumber },
      );
    }

    // A-210 - the table `allowedActions` reads (APPROVE: from REQUESTED).
    if (!REFUND_ACTION_FROM.APPROVE.includes(refund.status as RefundStatus)) {
      throw new AppError(
        409,
        'REFUND_NOT_APPROVABLE',
        `A refund in ${refund.status} cannot be approved`,
      );
    }

    // M2 - from REQUESTED only, in the write: a second approval finds it APPROVED already.
    const moved = await runInTransaction(async (tx) => {
      const advanced = await refundRepository.advance(
        refundId,
        'APPROVED',
        { approvedById: actor.actorId ?? null, approvedAt: new Date() },
        tx,
      );
      if (advanced) {
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'Refund',
          entityId: refundId,
          entityLabel: refund.refundNumber,
          severity: 'CRITICAL',
          actor,
          changes: { before: { status: 'REQUESTED' }, after: { status: 'APPROVED' } },
          meta: { note: options.note ?? null, amountPaise: refund.amountPaise },
        });
      }
      return advanced;
    });
    const current = await refundRepository.findById(refundId);
    if (!moved && current?.status !== 'APPROVED') {
      throw new AppError(
        409,
        'REFUND_NOT_APPROVABLE',
        `A refund in ${current?.status ?? 'an unknown state'} cannot be approved`,
      );
    }
    return current!;
  },

  /**
   * Sends the refund to the provider and applies everything that follows from it succeeding.
   *
   * THE COMMIT POINT is the `createRefund` call. Before it, nothing has changed. After it, the money
   * is gone and the bookkeeping must complete — so the post-call work is deliberately ordered so
   * that a crash leaves recoverable state rather than a silent discrepancy.
   */
  async execute(
    refundId: string,
    options: {
      speed?: 'NORMAL' | 'OPTIMUM';
      reverseTransfers?: boolean;
      /** A-038 (D3): how staff paid a cash-on-delivery refund, and its reference. */
      payout?: { method: string; reference: string };
    } = {},
    actor: Actor = { actorType: 'SYSTEM' },
  ) {
    const refund = await refundRepository.findById(refundId);
    if (!refund) throw AppError.notFound('Refund not found');

    // Already done. Returning it is the correct idempotent answer, not a second refund.
    if (refund.providerRefundId && refund.status === 'PROCESSED') return refund;

    // H4 - we do not know whether this one moved money. Nobody may touch it but reconciliation.
    if (refund.status === 'PENDING_VERIFICATION') {
      throw new AppError(
        403,
        'REFUND_AWAITING_VERIFICATION',
        'This refund is awaiting verification with the provider and cannot be acted on',
        { refundNumber: refund.refundNumber },
      );
    }

    // A-210 - the table `allowedActions` reads (EXECUTE: APPROVED, or FAILED for a retry).
    if (!REFUND_ACTION_FROM.EXECUTE.includes(refund.status as RefundStatus)) {
      throw new AppError(
        409,
        'REFUND_NOT_EXECUTABLE',
        `A refund in ${refund.status} cannot be executed`,
      );
    }

    // A-038 (D3) - cash on delivery never passed through Razorpay: staff pay it back themselves.
    const paidWith = await paymentRepository.findById(refund.paymentId);
    if (paidWith?.provider === 'COD') return this.executeOffline(refund, options.payout, actor);
    if (options.payout) {
      throw new AppError(
        422,
        'PAYOUT_NOT_EXPECTED',
        'This order was paid online, so Razorpay refunds it: a payout reference is recorded only ' +
          'for a cash-on-delivery refund.',
        { field: 'payout' },
      );
    }

    /**
     * H1 - mutual exclusion AT THE DATABASE.
     *
     * Prompt 17 runs PM2 with several workers, so an in-process guard protects nothing: two
     * workers would each hold their own. Only a conditional UPDATE can decide a winner, and the
     * null-lock predicate is what makes it a claim rather than a race.
     */
    const claimedAt = new Date();
    const claimed = await refundRepository.claimForExecution(refundId, refund.status, claimedAt);

    if (!claimed) {
      const current = await refundRepository.findById(refundId);

      // Somebody else finished it while we waited. That is success, not a conflict.
      if (current?.status === 'PROCESSED') return current;

      throw new AppError(409, 'REFUND_ALREADY_EXECUTING', 'This refund is already being executed', {
        status: current?.status ?? 'UNKNOWN',
      });
    }

    const order = await orderRepository.findById(refund.orderId);
    const payment = await paymentRepository.findById(refund.paymentId);

    if (!order || !payment?.providerPaymentId) {
      await failRefund(refund, {
        failedAt: new Date(),
        executionLockedAt: null,
        errorDescription: 'The original payment cannot be located.',
      });
      throw new AppError(422, 'REFUND_NOT_POSSIBLE', 'The original payment cannot be located');
    }

    /**
     * H5 - ONE decision about who reverses.
     *
     * Razorpay can reverse linked-account transfers as part of the refund. Doing that AND issuing
     * our own would take the partner's money back twice, so the capability decides, once, here.
     */
    const providerReverses = paymentDriver.capabilities().reversesTransfersWithRefund;
    const wantsReversal = options.reverseTransfers !== false;

    // Planned BEFORE the provider call so a plan that cannot balance stops us from refunding at all.
    const transfers = await reversibleTransfers(order.id);
    const plan =
      wantsReversal && !providerReverses && transfers.length > 0
        ? planReversals(refund.amountPaise, transfers, 'PROPORTIONAL')
        : null;

    /**
     * H3 - persist the intent and COMMIT it before touching the provider.
     *
     * If the process dies immediately after the provider call, this is the only evidence that the
     * call was ever made. Writing it afterwards would be writing it too late.
     */
    const clientReference = refund.clientReference ?? refund.refundNumber;

    await refundRepository.update(refundId, {
      clientReference,
      reversalStrategy: providerReverses ? 'PROVIDER' : 'EXPLICIT',
    });

    if (plan) {
      const settled = new Set(
        transfers.filter((transfer) => transfer.settled).map((transfer) => transfer.transferId),
      );
      await this.recordIntendedReversals(refundId, plan, settled);
    }

    /**
     * H7 - CLAIM the capacity before the provider is touched.
     *
     * A check would answer "is there room now"; by the time the provider replies, seconds later,
     * another worker may have taken it. A reservation holds the room across the call, so two
     * concurrent refunds cannot both see the same money as available.
     *
     * If this throws, no provider call happens at all — which is the point.
     */
    const reservations: ReversalReservation[] = (plan?.reversals ?? [])
      .filter((entry) => entry.amountPaise > 0)
      .map((entry) => ({ transferId: entry.transferId, amountPaise: entry.amountPaise }));

    const alreadyReserved = refund.capacityReserved;

    if (!alreadyReserved) {
      try {
        await refundReservation.reserve(order.id, refund.amountPaise, reservations, (tx) =>
          this.assertLinesStillFit(refund, tx),
        );
        await refundRepository.update(refundId, { capacityReserved: true });
      } catch (error) {
        // Nothing was claimed and nothing was sent: the plan is void (a retry plans afresh), and
        // the refund goes back to what it was - a retried FAILED one stays FAILED, for staff.
        await this.cancelPlannedReversals(refundId, 'The refund could not claim its capacity');
        const released = await refundRepository.releaseExecution(
          refundId,
          claimedAt,
          refund.status === 'FAILED' ? 'FAILED' : 'APPROVED',
        );
        if (!released) {
          // M2 - nothing to undo: reconciliation took the claim over (it outlived its lease).
          logger.warn({ refundNumber: refund.refundNumber }, 'refund claim was taken over');
        }
        throw error;
      }
    }

    /**
     * H3 - before creating anything, ask whether the provider already has it.
     *
     * This is what makes a retry after an ambiguous timeout safe: the refund we may or may not have
     * created carries a deterministic reference, so we can look for it instead of guessing.
     */
    const adopted = await this.adoptExistingRefund(payment.providerPaymentId, clientReference);

    let provider = adopted;

    if (!provider) {
      try {
        provider = await paymentDriver.createRefund(payment.providerPaymentId, {
          amountPaise: refund.amountPaise,
          speed: options.speed ?? 'NORMAL',
          notes: { refundNumber: refund.refundNumber, orderNumber: order.orderNumber },
          clientReference,
          /*
           * A-011 - Razorpay's own refund idempotency. One key per attempt that may create a
           * refund: a new attempt is only ever claimed once the previous one is known to have
           * created nothing (or a refund Razorpay failed), and resending a failed refund's key
           * would only replay that failure.
           */
          idempotencyKey: refundIdempotencyKey(refund.id, refund.executionAttempt + 1),
          // Exactly one side reverses. See H5 above.
          reverseAllTransfers: providerReverses && wantsReversal,
        });
      } catch (error) {
        return this.handleProviderFailure(refundId, refund.refundNumber, error, {
          orderId: order.id,
          amountPaise: refund.amountPaise,
          reservations,
        });
      }
    }

    // --- past the commit point: Razorpay holds the refund ---

    /*
     * A-013 - recorded with its provider id, and booked only once Razorpay says `processed`. A
     * `pending` refund stays PROCESSING with its capacity reserved and its lock released; the
     * refund.processed webhook or verification finishes it through the same `settleProcessed`.
     */
    await refundRepository.update(refundId, {
      providerRefundId: provider.providerRefundId,
      speed: provider.speed,
      executionLockedAt: null,
      rawResponseJson: redactedJson(provider.raw),
    });

    const outcome = refundStatusFromProvider(provider.status);
    if (outcome === 'PROCESSED') {
      await this.settleProcessed(refundId, {
        actor,
        // H5 - exactly one side reverses.
        providerReversals: providerReverses ? provider.reversals : null,
      });
    } else if (outcome === 'FAILED') {
      await this.settleFailed(refundId, 'Razorpay answered that this refund failed.');
    }

    logger.info(
      {
        refundNumber: refund.refundNumber,
        amountPaise: refund.amountPaise,
        providerRefundId: provider.providerRefundId,
        providerStatus: provider.status,
        reversalStrategy: providerReverses ? 'PROVIDER' : 'EXPLICIT',
        adopted: adopted !== null,
      },
      'refund executed',
    );

    return refundRepository.findById(refundId);
  },

  /**
   * A-038 (D3) - a cash-on-delivery refund. Staff pay the customer outside the system (a bank
   * transfer or UPI) and record it here: how, and the payout's reference (the UTR). No provider is
   * called and no bank detail is stored. The claim records the payout, so a refund a crash leaves
   * PROCESSING is finished by verification from that record; then it is booked exactly as a
   * processed provider refund is (`settleProcessed`): capacity, the order and its lines, restock.
   */
  async executeOffline(
    refund: NonNullable<Awaited<ReturnType<typeof refundRepository.findById>>>,
    payout: { method: string; reference: string } | undefined,
    actor: Actor,
  ) {
    if (!payout) {
      throw new AppError(
        422,
        'PAYOUT_REFERENCE_REQUIRED',
        'A cash-on-delivery refund is paid outside the system: pay the customer by bank transfer ' +
          'or UPI, then record how and the payment reference (the UTR).',
        { field: 'payout' },
      );
    }

    if (!(await refundRepository.claimOffline(refund.id, refund.status, payout))) {
      const current = await refundRepository.findById(refund.id);
      if (current?.status === 'PROCESSED') return current;
      throw new AppError(409, 'REFUND_ALREADY_EXECUTING', 'This refund is already being executed', {
        status: current?.status ?? 'UNKNOWN',
      });
    }

    if (!refund.capacityReserved) {
      try {
        await refundReservation.reserve(refund.orderId, refund.amountPaise, [], (tx) =>
          this.assertLinesStillFit(refund, tx),
        );
        await refundRepository.update(refund.id, { capacityReserved: true });
      } catch (error) {
        // M4 - recorded as state: FAILED keeps the payout staff reported, on the attention queue.
        await failRefund(refund, {
          failedAt: new Date(),
          executionLockedAt: null,
          errorDescription:
            `The payout ${payout.reference} was recorded but this order has no room left to book it: ${
              error instanceof Error ? error.message : 'the refund does not fit'
            }. Check this order's refunds before paying anything else.`.slice(0, 500),
        });
        throw error;
      }
    }

    await this.settleProcessed(refund.id, { actor });

    logger.info(
      {
        refundNumber: refund.refundNumber,
        amountPaise: refund.amountPaise,
        payoutMethod: payout.method,
      },
      'cash-on-delivery refund recorded as paid',
    );

    return refundRepository.findById(refund.id);
  },

  /**
   * A-013 - Razorpay says the refund is processed: the one way a refund is booked. Moves it to
   * PROCESSED (predicated), then - each step idempotent - reverses the planned transfer shares,
   * books it on the order (H2/H7: the reservation becomes refunded money), and restocks if asked.
   * Called by execute, the refund webhooks and verification alike.
   */
  async settleProcessed(
    refundId: string,
    context: {
      actor?: Actor;
      providerReversals?: ProviderRefund['reversals'] | null;
    } = {},
  ): Promise<void> {
    const before = await refundRepository.findById(refundId);
    if (!before) return;

    const moved = await refundRepository.advance(refundId, 'PROCESSED', {
      processedAt: new Date(),
      executionLockedAt: null,
      failedAt: null,
      errorDescription: null,
    });
    // Only the caller that moved it books it: a webhook racing `execute` must not reverse a
    // partner's share, or book the money, a second time.
    if (!moved) return;

    // Booked FAILED earlier, so its capacity went back; Razorpay processed it after all.
    if (!before.capacityReserved && !before.capacityConfirmed) {
      try {
        await refundReservation.reserveOrder(before.orderId, before.amountPaise);
        await refundRepository.update(refundId, { capacityReserved: true });
      } catch (error) {
        // M4 - recorded as state: PROCESSED and unbooked is listed on the attention queue.
        await refundRepository.update(refundId, {
          errorDescription:
            'Razorpay processed this refund after it was booked as failed, and the order has no room left to record it. Check this order’s refunds before refunding anything else.',
        });
        logger.error(
          { err: error, refundNumber: before.refundNumber },
          'a refund processed after it was booked failed does not fit the order',
        );
        return;
      }
    }

    if (context.providerReversals) {
      await this.recordProviderReversals(refundId, context.providerReversals);
    } else {
      await this.executePlannedReversals(refundId);
    }

    const order = await orderRepository.findById(before.orderId);
    if (order) await this.applyToOrder(order, refundId);

    if (before.restockRequested)
      await this.restock(refundId, context.actor ?? { actorType: 'SYSTEM' });
  },

  /**
   * A-013 - Razorpay says the refund failed: the customer has not been paid. Moves it to FAILED
   * (predicated), with the order's derivation it owes in the same transaction (A-209). Capacity
   * still reserved goes back with its planned reversals; a refund already booked is un-booked by
   * predicated decrements of the order and its lines. Either way the FAILED refund is on the
   * attention queue with `reason`, for staff to pay the customer another way.
   */
  async settleFailed(refundId: string, reason: string): Promise<void> {
    const before = await refundRepository.findById(refundId);
    if (!before) return;

    const moved = await failRefund(before, {
      failedAt: new Date(),
      executionLockedAt: null,
      errorDescription: reason.slice(0, 500),
    });
    if (!moved) return;

    const planned = await prisma.transferReversal.findMany({
      where: { refundId, status: { in: ['PENDING', 'AWAITING_TRANSFER'] } },
    });
    const plannedReservations = planned
      .filter((row) => row.amountPaise > 0)
      .map((row) => ({ transferId: row.paymentTransferId, amountPaise: row.amountPaise }));

    if (before.capacityConfirmed) {
      const unbooked = await this.unbook(before);
      await prisma.$transaction(async (tx) => {
        for (const reservation of plannedReservations) {
          await refundReservation.releaseTransfer(
            reservation.transferId,
            reservation.amountPaise,
            tx,
          );
        }
      });
      await refundRepository.update(
        refundId,
        unbooked
          ? {
              capacityConfirmed: false,
              capacityReserved: false,
              errorDescription:
                `${reason} It had been booked as refunded; the order's refunded amount was put back. Refund the customer another way, or retry this refund.`.slice(
                  0,
                  500,
                ),
            }
          : {
              // M4 - left booked, so the ledger shows counters that hold a refund that failed.
              errorDescription:
                `${reason} It had been booked as refunded, but the order's refund counters no longer hold its share, so they were left as they are. Check this order's refunds, then refund the customer another way.`.slice(
                  0,
                  500,
                ),
            },
      );
    } else if (before.capacityReserved) {
      await refundReservation.releaseAll(before.orderId, before.amountPaise, plannedReservations);
      await refundRepository.update(refundId, { capacityReserved: false });
    }

    await this.cancelPlannedReversals(refundId, 'The refund failed at Razorpay');

    logger.error(
      { refundNumber: before.refundNumber, wasBooked: before.capacityConfirmed },
      'refund failed at Razorpay',
    );
  },

  /** A-018 - the planned reversals of a refund that did not go through are void. */
  async cancelPlannedReversals(refundId: string, reason: string): Promise<void> {
    await prisma.transferReversal.updateMany({
      where: { refundId, status: { in: ['PENDING', 'AWAITING_TRANSFER'] } },
      data: { status: 'CANCELLED', errorDescription: reason },
    });
  },

  /**
   * A-013 - takes a booked refund off the order and its lines again, each by a predicated
   * decrement, so it can never go below zero or touch another refund's share. All or nothing
   * (M4): a counter that no longer holds this refund's share rolls every decrement back and
   * answers false, for the caller to record.
   */
  async unbook(
    refund: NonNullable<Awaited<ReturnType<typeof refundRepository.findById>>>,
  ): Promise<boolean> {
    const unbooked = await prisma
      .$transaction(async (tx) => {
        const money = await tx.order.updateMany({
          where: {
            id: refund.orderId,
            refundedPaise: { gte: refund.amountPaise },
            refundedShippingPaise: { gte: refund.shippingPaise },
            // The rounding went back once, whole, so the counter holds exactly this refund's.
            ...(refund.roundingPaise !== 0 ? { refundedRoundingPaise: refund.roundingPaise } : {}),
          },
          data: {
            refundedPaise: { decrement: refund.amountPaise },
            refundedShippingPaise: { decrement: refund.shippingPaise },
            refundedRoundingPaise: { decrement: refund.roundingPaise },
            version: { increment: 1 },
          },
        });
        if (money.count !== 1) throw new UnbookRejection();

        for (const item of refund.items) {
          const line = await tx.orderItem.updateMany({
            where: {
              id: item.orderItemId,
              refundedQty: { gte: item.qty },
              refundedAmountPaise: { gte: item.amountPaise },
              refundedCgstPaise: { gte: item.cgstPaise },
              refundedSgstPaise: { gte: item.sgstPaise },
              refundedIgstPaise: { gte: item.igstPaise },
            },
            data: {
              refundedQty: { decrement: item.qty },
              refundedAmountPaise: { decrement: item.amountPaise },
              refundedCgstPaise: { decrement: item.cgstPaise },
              refundedSgstPaise: { decrement: item.sgstPaise },
              refundedIgstPaise: { decrement: item.igstPaise },
            },
          });
          if (line.count !== 1) throw new UnbookRejection();
        }

        // A-078 - the payment's state follows what is left booked, in the same transaction; the
        // order's status is left as it is.
        await syncPaymentStatusIn(tx, refund.orderId);
        return true;
      })
      .catch((error: unknown) => {
        if (error instanceof UnbookRejection) return false;
        throw error;
      });

    if (!unbooked) {
      logger.error(
        { refundNumber: refund.refundNumber, orderId: refund.orderId },
        'a failed refund could not be taken off the order: its counters no longer hold its share',
      );
      return false;
    }
    return true;
  },

  /**
   * A-078 - puts an order's `paymentStatus` in line with what its booked refunds gave back, under
   * its row lock; never its `status`. What the refund-status correction script runs for orders
   * booked before refunds stopped moving the status. Null when it already agreed.
   */
  async syncPaymentStatus(orderId: string): Promise<{ from: string; to: string } | null> {
    return prisma.$transaction(async (tx) => {
      await orderRepository.lockForUpdate(orderId, tx);
      return syncPaymentStatusIn(tx, orderId);
    });
  },

  /**
   * A-078 - before Phase 3 a refund wrote the payment's state only when it could also move the
   * order's status, so an order refunded while out for delivery, or after a return was asked for,
   * still says CAPTURED. Lists every order whose `paymentStatus` disagrees with its booked refunds
   * and, with `apply`, corrects each through `syncPaymentStatus` - never its `status`. Keyset pages
   * of `batch` orders; one order that fails is reported and the rest still run.
   */
  async correctPaymentStatuses(options: { apply: boolean; batch?: number }): Promise<{
    applied: boolean;
    checked: number;
    corrections: { orderNumber: string; from: string; to: string }[];
    failures: { orderNumber: string; error: string }[];
  }> {
    const batch = options.batch ?? 200;
    const corrections: { orderNumber: string; from: string; to: string }[] = [];
    const failures: { orderNumber: string; error: string }[] = [];
    let checked = 0;
    let after: string | undefined;

    for (;;) {
      // Keyset on the id (A-206): a correction can take the last order of a page out of the
      // filter, and a cursor with `skip: 1` would then skip the next one.
      const orders = await prisma.order.findMany({
        where: {
          OR: [
            { refundedPaise: { gt: 0 } },
            { paymentStatus: { in: ['PARTIALLY_REFUNDED', 'REFUNDED'] } },
          ],
          ...(after ? { id: { gt: after } } : {}),
        },
        select: { id: true, orderNumber: true },
        orderBy: { id: 'asc' },
        take: batch,
      });
      if (orders.length === 0) break;

      for (const order of orders) {
        checked += 1;
        try {
          const change = options.apply
            ? await this.syncPaymentStatus(order.id)
            : await syncPaymentStatusIn(prisma, order.id, false);
          if (change) corrections.push({ orderNumber: order.orderNumber, ...change });
        } catch (error) {
          failures.push({
            orderNumber: order.orderNumber,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      after = orders[orders.length - 1]!.id;
    }

    return { applied: options.apply, checked, corrections, failures };
  },

  /**
   * The reversals planned (and reserved) before the provider call, executed now: those on legs
   * Razorpay processed, including obligations whose leg has been processed since (A-018). The
   * rest wait on their legs (`executeAwaitingReversals`).
   */
  async executePlannedReversals(refundId: string): Promise<void> {
    const awaiting = await prisma.transferReversal.findMany({
      where: {
        refundId,
        status: 'AWAITING_TRANSFER',
        transfer: {
          status: { in: [...SETTLED_TRANSFER_STATUSES] },
          providerTransferId: { not: null },
        },
      },
      select: { id: true },
    });
    for (const row of awaiting) await transferReversalRepository.advance(row.id, 'PENDING');

    await this.executeReversalRows(
      await prisma.transferReversal.findMany({ where: { refundId, status: 'PENDING' } }),
    );
  },

  /**
   * A-018 - a leg Razorpay has just processed: the shares of processed refunds waiting on it are
   * taken back now. Shares of refunds still in flight wait for them (`executePlannedReversals`).
   */
  async executeAwaitingReversals(transferId: string): Promise<void> {
    const due = await prisma.transferReversal.findMany({
      where: {
        paymentTransferId: transferId,
        status: 'AWAITING_TRANSFER',
        refund: { status: 'PROCESSED' },
      },
      select: { id: true },
    });
    const activated: string[] = [];
    for (const row of due) {
      if (await transferReversalRepository.advance(row.id, 'PENDING')) activated.push(row.id);
    }
    if (activated.length === 0) return;

    await this.executeReversalRows(
      await prisma.transferReversal.findMany({
        where: { id: { in: activated }, status: 'PENDING' },
      }),
    );
  },

  /**
   * A-018 - a leg that will never be paid out (cancelled before it was sent): the shares waiting
   * on it are void, and their reservations on it go back.
   */
  async cancelAwaitingReversals(transferId: string, reason: string): Promise<void> {
    const waiting = await prisma.transferReversal.findMany({
      where: { paymentTransferId: transferId, status: 'AWAITING_TRANSFER' },
    });
    for (const row of waiting) {
      await prisma.$transaction(async (tx) => {
        const cancelled = await transferReversalRepository.advance(
          row.id,
          'CANCELLED',
          { errorDescription: reason },
          tx,
        );
        if (cancelled) await refundReservation.releaseTransfer(transferId, row.amountPaise, tx);
      });
    }
  },
  /**
   * A-017 — run inside the capacity reservation, under the order lock, before the provider call:
   * the refund's lines must still fit what is left once every OTHER refund in flight is counted. A
   * FAILED refund gave its claim back, so retrying one has to win it again here. A-036 - so must
   * its tax per head, and the shipping and rounding, which go back once. A-078 - and the units it
   * takes off the shipping must still be off it: a parcel that took them while it was FAILED
   * means the customer has those goods. The Part C sweep (A-219's class) - and none of its units
   * may be one an open return holds: while it was FAILED a return could be raised for them, and
   * that return's refund pays them. A return's own refund is not held off by its return.
   */
  async assertLinesStillFit(
    refund: {
      id: string;
      orderId: string;
      refundNumber: string;
      clientReference: string | null;
      shippingPaise: number;
      roundingPaise: number;
      items: {
        orderItemId: string;
        qty: number;
        amountPaise: number;
        cgstPaise: number;
        sgstPaise: number;
        igstPaise: number;
        withdrawnQty: number;
      }[];
    },
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    if (refund.items.length === 0 && refund.shippingPaise === 0 && refund.roundingPaise === 0) {
      return;
    }

    const order = await tx.order.findUniqueOrThrow({
      where: { id: refund.orderId },
      include: { items: true },
    });
    const context = withOpenClaims(
      toRefundContext(order),
      await refundRepository.openClaims(order.id, tx, refund.id),
    );

    const exceeded = linesThatNoLongerFit(context, refund.items);
    if (exceeded.length > 0) {
      throw new AppError(
        409,
        'REFUND_LINE_EXCEEDED',
        'Another refund has already returned some of these units',
        { refundNumber: refund.refundNumber, orderItemIds: exceeded },
      );
    }

    refuseHeldUnits(
      context,
      await returnHoldingsIn(tx, order.id, refund.clientReference ?? undefined),
      refund.items,
      false,
    );

    const shippingTaken = refund.shippingPaise > 0 && (context.refundedShippingPaise ?? 0) > 0;
    const roundingTaken = refund.roundingPaise !== 0 && (context.refundedRoundingPaise ?? 0) !== 0;
    if (shippingTaken || roundingTaken) {
      throw new AppError(
        409,
        'REFUND_LINE_EXCEEDED',
        'Another refund has already returned this order’s delivery charge or its rounding',
        { refundNumber: refund.refundNumber, shipping: shippingTaken, rounding: roundingTaken },
      );
    }

    if (refund.items.some((item) => item.withdrawnQty > 0)) {
      const free = await unparcelledUnits(tx, order, refund.id);
      const shipped = refund.items
        .filter((item) => item.withdrawnQty > (free.get(item.orderItemId) ?? 0))
        .map((item) => item.orderItemId);
      if (shipped.length > 0) {
        throw new AppError(
          409,
          'REFUND_LINE_EXCEEDED',
          'Some of these units were put in a parcel after this refund was asked for. Reject it and refund what the customer has not received.',
          { refundNumber: refund.refundNumber, orderItemIds: shipped },
        );
      }
    }
  },

  /**
   * H3 - looks for a refund the provider already holds under our deterministic reference.
   *
   * Returns it when found, so a retry adopts the original instead of creating a second one. A
   * provider that cannot search is simply not asked; those drivers must rely on their idempotency
   * key instead.
   */
  async adoptExistingRefund(providerPaymentId: string, clientReference: string) {
    if (!paymentDriver.capabilities().supportsClientReference) return null;

    try {
      const existing = await paymentDriver.fetchRefundsForPayment(providerPaymentId);
      // A-013 - a refund Razorpay failed is not one to adopt: the customer was not paid by it.
      const match = existing.find(
        (refund) => refund.clientReference === clientReference && refund.status !== 'failed',
      );

      if (match) {
        logger.warn(
          { clientReference, providerRefundId: match.providerRefundId },
          'adopted an existing provider refund instead of creating a second one',
        );
      }

      return match ?? null;
    } catch (error) {
      // Not being able to look is not a reason to create a duplicate.
      logger.warn({ clientReference, err: error }, 'could not search for an existing refund');
      return null;
    }
  },

  /**
   * H4 - decides what a provider failure MEANS.
   *
   * The only genuinely dangerous outcome is UNKNOWN, and it is the one most systems mislabel:
   * a timeout looks like a failure but may have moved the money. It becomes PENDING_VERIFICATION,
   * which no user action can touch — only reconciliation, once it has asked the provider.
   */
  async handleProviderFailure(
    refundId: string,
    refundNumber: string,
    error: unknown,
    held: { orderId: string; amountPaise: number; reservations: ReversalReservation[] },
  ): Promise<never> {
    const outcome = classifyProviderError(error);
    const message = error instanceof Error ? error.message : 'unknown provider error';

    if (outcome === 'UNKNOWN') {
      /**
       * H7 - HOLD the reservation.
       *
       * Releasing would hand the capacity to the next refund, and if this one did land the
       * customer is paid twice. Holding only lowers the ceiling until reconciliation asks the
       * provider what actually happened. Same rule as the stale lock: only something that can
       * verify is allowed to decide.
       */
      await refundRepository.advance(refundId, 'PENDING_VERIFICATION', {
        executionLockedAt: null,
        errorDescription: `Unverified: ${message}`.slice(0, 500),
      });

      logger.error(
        { refundNumber, err: error },
        'refund outcome UNKNOWN — capacity held, nothing applied, awaiting verification',
      );

      throw new AppError(
        502,
        'REFUND_PENDING_VERIFICATION',
        'The provider did not confirm this refund. It is held for verification and must not be retried.',
        { refundNumber },
      );
    }

    // TERMINAL and RETRYABLE both mean nothing moved, so the capacity goes straight back, and the
    // reversals planned for it are void (a retry plans afresh).
    await refundReservation.releaseAll(held.orderId, held.amountPaise, held.reservations);
    await this.cancelPlannedReversals(refundId, 'The refund did not go through');

    await failRefund(
      { id: refundId, orderId: held.orderId, refundNumber },
      {
        failedAt: new Date(),
        executionLockedAt: null,
        capacityReserved: false,
        errorDescription: message.slice(0, 500),
      },
    );

    logger.error(
      { refundNumber, outcome, err: error },
      'refund failed at the provider — nothing applied',
    );

    throw new AppError(
      502,
      'REFUND_PROVIDER_FAILED',
      outcome === 'RETRYABLE'
        ? 'The provider could not be reached. Nothing was charged; try again.'
        : 'The provider rejected this refund.',
      { refundNumber, outcome },
    );
  },

  /**
   * H3 - the pre-call intent record, so a lost response still leaves evidence of what we meant.
   * A-018 - a share on a leg Razorpay processed is PENDING (reversed once the refund is processed);
   * one on a leg not processed yet is an AWAITING_TRANSFER obligation on that leg. A retry after a
   * refund that did not go through plans afresh: only live rows count.
   */
  async recordIntendedReversals(
    refundId: string,
    plan: ReversalPlan,
    settled: ReadonlySet<string>,
  ): Promise<void> {
    const existing = await prisma.transferReversal.count({
      where: { refundId, status: { notIn: ['CANCELLED', 'FAILED'] } },
    });
    if (existing > 0) return;

    for (const reversal of plan.reversals) {
      await transferReversalRepository.create({
        paymentTransferId: reversal.transferId,
        refundId,
        amountPaise: reversal.amountPaise,
        status: settled.has(reversal.transferId) ? 'PENDING' : 'AWAITING_TRANSFER',
      });
    }
  },
  /**
   * H5 - the provider reversed the transfers itself; we record what it did and reverse nothing.
   * One row per refund and leg: Razorpay's reversal goes on the row an earlier explicit attempt
   * planned when that row holds nothing (`adoptProviderReversal`), else on a new row - and a leg
   * already recorded, or whose row moved meanwhile, adds nothing to the leg (M2: no status is
   * rewritten in place).
   */
  async recordProviderReversals(
    refundId: string,
    reversals: { providerReversalId: string; providerTransferId: string; amountPaise: number }[],
  ): Promise<void> {
    for (const reversal of reversals) {
      const transfer = await prisma.paymentTransfer.findUnique({
        where: { providerTransferId: reversal.providerTransferId },
      });
      if (!transfer) continue;

      const rows = await prisma.transferReversal.findMany({
        where: { refundId, paymentTransferId: transfer.id },
      });
      if (rows.some((row) => row.status === 'PROCESSED')) continue;

      const reusable = rows.find(
        (row) => (row.status === 'CANCELLED' || row.status === 'FAILED') && !row.providerReversalId,
      );
      const live = rows.find((row) =>
        RESERVED_REVERSAL_STATUSES.includes(row.status as ReversalStatus),
      );
      const data = {
        providerReversalId: reversal.providerReversalId,
        amountPaise: reversal.amountPaise,
        processedAt: new Date(),
      };

      await prisma.$transaction(async (tx) => {
        const recorded = reusable
          ? await transferReversalRepository.adoptProviderReversal(reusable.id, data, tx)
          : !live &&
            Boolean(
              await tx.transferReversal.create({
                data: { ...data, paymentTransferId: transfer.id, refundId, status: 'PROCESSED' },
              }),
            );
        if (!recorded) {
          // A planned row still live (only an explicit strategy plans one): the reversal job settles
          // it by reading Razorpay back, and the ledger reports the leg until then.
          logger.error(
            { refundId, transferId: transfer.id, status: (reusable ?? live)?.status },
            'a provider reversal met a live planned reversal; left for the reversal job',
          );
          return;
        }
        // H2 - predicated, so a reversal can never take more than the transfer holds.
        await tx.paymentTransfer.updateMany({
          where: {
            id: transfer.id,
            reversedPaise: { lte: transfer.amountPaise - reversal.amountPaise },
          },
          data: { reversedPaise: { increment: reversal.amountPaise } },
        });
      });
    }
  },

  /**
   * Reverses each PENDING reversal row on its leg (A-018).
   *
   * One partner failing must not roll back a refund the customer has already been given, so each
   * reversal is recorded independently. Every outcome settles the row's reservation on the leg:
   * taken back - confirmed (any part the leg no longer holds released); nothing left to take, or
   * refused by Razorpay - released (FAILED is offered to staff for a retry); no answer - held, and
   * the reversal is read back by the id it carries in its notes, never sent blind again (M1).
   */
  async executeReversalRows(
    rows: { id: string; paymentTransferId: string; amountPaise: number }[],
  ): Promise<void> {
    for (const row of rows) {
      const leg = await prisma.paymentTransfer.findUnique({ where: { id: row.paymentTransferId } });
      if (!leg) continue;

      // Only a leg Razorpay processed can be reversed; a share on any other waits for it.
      if (
        !leg.providerTransferId ||
        !SETTLED_TRANSFER_STATUSES.includes(leg.status as TransferStatus)
      ) {
        continue;
      }

      /**
       * The plan was made before the provider call, and a concurrent refund may have reversed some
       * of the same transfer since. So the amount is re-derived against CURRENT state rather than
       * trusted from the plan: a stale plan must not try to take money that is no longer there.
       */
      const amountPaise = Math.min(
        row.amountPaise,
        Math.max(leg.amountPaise - leg.reversedPaise, 0),
      );

      if (amountPaise <= 0) {
        // Nothing left on this leg: the platform bears the share, and its reservation goes back.
        await prisma.$transaction(async (tx) => {
          const cancelled = await transferReversalRepository.advance(
            row.id,
            'CANCELLED',
            { errorDescription: 'Nothing left to reverse on this transfer' },
            tx,
          );
          if (cancelled) await refundReservation.releaseTransfer(leg.id, row.amountPaise, tx);
        });
        continue;
      }

      await prisma.transferReversal.update({
        where: { id: row.id },
        data: { attemptedAt: new Date() },
      });

      let result: ProviderReversal;
      try {
        result = await paymentDriver.reverseTransfer(leg.providerTransferId, amountPaise, {
          reversalId: row.id,
        });
      } catch (error) {
        await this.reversalFailed(row, leg.id, error);
        continue;
      }

      await this.recordReversal(row, leg, result).catch(async (error: unknown) => {
        // Razorpay took the money back but recording it failed: verification reads it back.
        await transferReversalRepository.advance(row.id, 'PENDING_VERIFICATION', {
          errorDescription: 'Reversed at Razorpay; recording it failed. It is read back.',
        });
        logger.error({ err: error, reversalId: row.id }, 'a reversal could not be recorded');
      });
    }
  },

  /** A reversal request that failed: settled by what the failure means (H4, A-018). */
  async reversalFailed(
    row: { id: string; amountPaise: number },
    transferId: string,
    error: unknown,
  ): Promise<void> {
    const outcome = classifyProviderError(error);
    const message = (error instanceof Error ? error.message : 'unknown error').slice(0, 500);

    if (outcome === 'UNKNOWN') {
      // May have moved the money: the reservation stays until Razorpay is read back.
      await transferReversalRepository.advance(row.id, 'PENDING_VERIFICATION', {
        errorDescription: message,
      });
    } else {
      // Nothing moved: the capacity goes back, so a later refund is not refused for it.
      await prisma.$transaction(async (tx) => {
        const failed = await transferReversalRepository.advance(
          row.id,
          'FAILED',
          { errorDescription: message },
          tx,
        );
        if (failed) await refundReservation.releaseTransfer(transferId, row.amountPaise, tx);
      });
    }

    logger.error(
      { reversalId: row.id, transferId, outcome, err: error },
      'transfer reversal failed — refund stands, reversal left for reconciliation or a retry',
    );
  },

  /**
   * Records a reversal Razorpay made, in one transaction: the row PROCESSED (predicated, so it is
   * recorded once), the leg's reservation confirmed as reversed money (the part of the planned
   * amount it no longer held released), and the leg marked (partially) reversed.
   */
  async recordReversal(
    row: { id: string; amountPaise: number },
    leg: { id: string; amountPaise: number },
    result: ProviderReversal,
  ): Promise<void> {
    const amountPaise = result.amountPaise;

    await prisma.$transaction(async (tx) => {
      const recorded = await transferReversalRepository.advance(
        row.id,
        'PROCESSED',
        {
          providerReversalId: result.providerReversalId,
          amountPaise,
          processedAt: new Date(),
          errorDescription: null,
          rawResponseJson: redactedJson(result.raw),
        },
        tx,
      );
      if (!recorded) return;

      // H7 - the reservation made before the provider call becomes settled money here.
      const confirmed = await refundReservation.confirmTransfer(leg.id, amountPaise, tx);
      if (!confirmed) {
        // H2 - predicated, so a reversal can never take more than the leg holds.
        const applied = await tx.paymentTransfer.updateMany({
          where: { id: leg.id, reversedPaise: { lte: leg.amountPaise - amountPaise } },
          data: { reversedPaise: { increment: amountPaise } },
        });
        if (applied.count !== 1) throw new TransferGuardRejection('the transfer changed');
      } else if (row.amountPaise > amountPaise) {
        await refundReservation.releaseTransfer(leg.id, row.amountPaise - amountPaise, tx);
      }

      const after = await tx.paymentTransfer.findUniqueOrThrow({ where: { id: leg.id } });
      await paymentTransferRepository.advance(
        leg.id,
        after.reversedPaise >= after.amountPaise ? 'REVERSED' : 'PARTIALLY_REVERSED',
        {},
        tx,
      );
    });
  },

  /**
   * A-018 - staff retry a FAILED reversal. It is claimed back to PENDING with its amount reserved
   * on the leg again (409 REVERSAL_EXCEEDS_TRANSFER if the leg no longer holds it), and Razorpay
   * is read back first: a reversal it already made is recorded, never made a second time.
   */
  async retryReversal(reversalId: string) {
    const row = await prisma.transferReversal.findUnique({
      where: { id: reversalId },
      include: { transfer: true },
    });
    if (!row) throw AppError.notFound('Reversal not found', { reversalId });

    if (row.status !== 'FAILED') {
      throw new AppError(
        409,
        'REVERSAL_NOT_RETRYABLE',
        row.status === 'PENDING_VERIFICATION'
          ? 'Razorpay never answered this reversal. Reconciliation checks it with Razorpay; it can’t be retried.'
          : 'Only a failed reversal can be retried.',
        { status: row.status },
      );
    }
    const leg = row.transfer;
    if (!leg.providerTransferId) {
      throw new AppError(409, 'REVERSAL_NOT_RETRYABLE', 'The transfer was never made.');
    }

    await prisma.$transaction(async (tx) => {
      const claimed = await transferReversalRepository.advance(
        row.id,
        'PENDING',
        { errorDescription: null },
        tx,
      );
      if (!claimed) {
        throw new AppError(
          409,
          'REVERSAL_ALREADY_RETRYING',
          'This reversal is already being retried.',
        );
      }
      await refundReservation.reserveTransfer(leg.id, row.amountPaise, tx);
    });

    let made: ProviderReversal | undefined;
    try {
      made = (await paymentDriver.fetchReversals(leg.providerTransferId)).find(
        (entry) => entry.notes.reversalId === row.id,
      );
    } catch (error) {
      // Razorpay could not be read: nothing is sent blind, and the claim is handed back.
      await this.reversalFailed(
        row,
        leg.id,
        new ProviderCallError('RETRYABLE', 'Razorpay could not be reached'),
      );
      throw error;
    }

    if (made) await this.recordReversal(row, leg, made);
    else await this.executeReversalRows([row]);

    return prisma.transferReversal.findUniqueOrThrow({ where: { id: row.id } });
  },

  /**
   * A-018 - reversals sent with no answer, read back by the id their notes carry once the answer
   * is overdue: one Razorpay made is recorded; one it never made is FAILED and its reservation
   * released, for staff to retry. Reconciliation runs this; nothing else may decide them.
   */
  async verifyPendingReversals(
    now = new Date(),
    options: { limit?: number; keepAlive?: () => Promise<void> } = {},
  ): Promise<{ checked: number; resolved: number }> {
    const rows = await prisma.transferReversal.findMany({
      where: {
        status: 'PENDING_VERIFICATION',
        OR: [
          { attemptedAt: null },
          { attemptedAt: { lt: new Date(now.getTime() - REVERSAL_ANSWER_MS) } },
        ],
      },
      include: { transfer: true },
      orderBy: { createdAt: 'asc' },
      take: options.limit ?? 100,
    });

    let resolved = 0;
    for (const row of rows) {
      await options.keepAlive?.();
      const providerTransferId = row.transfer.providerTransferId;
      if (!providerTransferId) continue;
      try {
        const made = (await paymentDriver.fetchReversals(providerTransferId)).find(
          (entry) => entry.notes.reversalId === row.id,
        );
        if (made) {
          await this.recordReversal(row, row.transfer, made);
        } else {
          await prisma.$transaction(async (tx) => {
            const failed = await transferReversalRepository.advance(
              row.id,
              'FAILED',
              { errorDescription: 'Razorpay has no such reversal. Retry it.' },
              tx,
            );
            if (failed)
              await refundReservation.releaseTransfer(row.transfer.id, row.amountPaise, tx);
          });
        }
        resolved += 1;
      } catch (error) {
        // Still cannot ask: left exactly as it is.
        logger.warn(
          { err: error, reversalId: row.id },
          'could not verify a reversal — left for the next run',
        );
      }
    }
    return { checked: rows.length, resolved };
  },
  /**
   * Rolls the refund up onto the order and its lines; the order's status follows its parcels
   * through the derivation the booking owes (A-209), written with it.
   *
   * H2 - THE OVER-REFUND GUARD IS THE WRITE ITSELF.
   *
   * A read-then-write check is only as good as the gap between the two statements, and with PM2
   * running several workers that gap is where a double refund lives. So the increment carries its
   * own predicate: the row updates only while the new total still fits inside what was paid. Losing
   * that predicate is a conflict, not a silent overwrite.
   */
  async applyToOrder(order: OrderWithDetail, refundId: string): Promise<void> {
    const refund = await refundRepository.findById(refundId);
    if (!refund) return;

    /**
     * A-034 - booked once. The flag is claimed (`capacityConfirmed = false` → true) in the same
     * transaction that moves the money, so a second caller - a concurrent verification, a replayed
     * event - matches nothing and books nothing; it can never count this refund twice or consume
     * another refund's reservation.
     */
    const booked = await runInTransaction(async (tx) => {
      const claimed = await tx.refund.updateMany({
        where: { id: refundId, capacityConfirmed: false },
        data: { capacityConfirmed: true, version: { increment: 1 } },
      });
      if (claimed.count !== 1) return false;

      /**
       * H7 - the reservation becomes settled money.
       *
       * The capacity was claimed before the provider call, so this only moves it from reserved to
       * refunded. A refund adopted by reconciliation may never have reserved, so the plain
       * predicate remains as the fallback.
       */
      const confirmed = refund.capacityReserved
        ? await refundReservation.confirmOrder(order.id, refund.amountPaise, tx)
        : false;

      const guarded = confirmed
        ? { count: 1 }
        : await tx.order.updateMany({
            where: {
              id: order.id,
              // Only if this refund still fits within what the customer actually paid.
              refundedPaise: { lte: order.paidPaise - refund.amountPaise },
            },
            data: { refundedPaise: { increment: refund.amountPaise }, version: { increment: 1 } },
          });

      if (guarded.count !== 1) {
        const current = await tx.order.findUnique({ where: { id: order.id } });

        logger.error(
          {
            orderId: order.id,
            refundNumber: refund.refundNumber,
            attempted: refund.amountPaise,
            alreadyRefunded: current?.refundedPaise,
            paid: current?.paidPaise,
          },
          'refund would exceed what was paid — order not updated',
        );

        // Rolls the claim back with everything else: the refund stays unbooked, for staff.
        throw new AppError(
          409,
          'REFUND_EXCEEDS_PAID',
          'This refund would take back more than was paid for the order',
          {
            paidPaise: current?.paidPaise ?? order.paidPaise,
            refundedPaise: current?.refundedPaise ?? order.refundedPaise,
            attemptedPaise: refund.amountPaise,
          },
        );
      }

      // A-036 - the shipping and the rounding go back once: booked only while still 0.
      if (refund.shippingPaise !== 0 || refund.roundingPaise !== 0) {
        const parts = await tx.order.updateMany({
          where: {
            id: order.id,
            ...(refund.shippingPaise !== 0 ? { refundedShippingPaise: 0 } : {}),
            ...(refund.roundingPaise !== 0 ? { refundedRoundingPaise: 0 } : {}),
          },
          data: {
            refundedShippingPaise: { increment: refund.shippingPaise },
            refundedRoundingPaise: { increment: refund.roundingPaise },
          },
        });
        if (parts.count !== 1) {
          throw new AppError(
            409,
            'REFUND_EXCEEDS_SHIPPING',
            'Another refund has already given back this order’s delivery charge or rounding',
            { refundNumber: refund.refundNumber },
          );
        }
      }

      for (const item of refund.items) {
        const line = order.items.find((candidate) => candidate.id === item.orderItemId);
        if (!line) continue;

        // Same predicate shape per line: a line can never be refunded beyond its own total, nor
        // any head of its tax beyond what the invoice charged on it (A-075).
        const applied = await tx.orderItem.updateMany({
          where: {
            id: item.orderItemId,
            refundedQty: { lte: line.qty - item.qty },
            refundedAmountPaise: { lte: line.lineTotalPaise - item.amountPaise },
            refundedCgstPaise: { lte: line.cgstPaise - item.cgstPaise },
            refundedSgstPaise: { lte: line.sgstPaise - item.sgstPaise },
            refundedIgstPaise: { lte: line.igstPaise - item.igstPaise },
          },
          data: {
            refundedQty: { increment: item.qty },
            refundedAmountPaise: { increment: item.amountPaise },
            refundedCgstPaise: { increment: item.cgstPaise },
            refundedSgstPaise: { increment: item.sgstPaise },
            refundedIgstPaise: { increment: item.igstPaise },
          },
        });

        if (applied.count !== 1) {
          // M4 - rolls the whole booking back, like REFUND_EXCEEDS_PAID: a line that cannot take
          // its share must not leave the order's counters disagreeing with the line's.
          throw new AppError(
            409,
            'REFUND_EXCEEDS_LINE',
            'This refund would take back more of an order line than was ordered',
            { orderItemId: item.orderItemId, refundNumber: refund.refundNumber },
          );
        }
      }

      // A-078 - the refund state is the payment's; the order's status stays with its parcels.
      // The timeline still says what went back, under the status the order keeps.
      await syncPaymentStatusIn(tx, order.id);
      const { status } = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
        select: { status: true },
      });
      await orderRepository.recordHistory(
        {
          orderId: order.id,
          fromStatus: status,
          toStatus: status,
          note: `${refund.refundNumber} — ${refund.amountPaise} paise refunded`,
          actorType: 'SYSTEM',
          actorId: null,
          actorName: null,
          isCustomerVisible: true,
          metaJson: JSON.stringify({
            refundNumber: refund.refundNumber,
            amountPaise: refund.amountPaise,
          }),
        },
        tx,
      );
      // A-078, A-209 - the order's status follows its parcels: the units this refund took off
      // the shipping may have been all that was still owed. Owed by the booking, so written with
      // it and delivered after its commit, however often that delivery has to be tried.
      await followParcelsLater(tx, refund, 'booked');
      return true;
    }).catch(async (error: unknown) => {
      const words = error instanceof AppError ? UNBOOKABLE[error.code] : undefined;
      // M4 - recorded as state: PROCESSED and unbooked, listed on the attention queue at once.
      if (words) await refundRepository.update(refundId, { errorDescription: words });
      throw error;
    });

    if (booked) {
      logger.info(
        { refundNumber: refund.refundNumber, orderId: order.id, amountPaise: refund.amountPaise },
        'refund booked on its order',
      );
    }
  },

  /**
   * Puts refunded units back on sale.
   *
   * OPT-IN, and `inventory.service` is the only thing that writes stock — so a restock is a normal
   * ledgered adjustment with a reason, not a quiet `stockQty` bump nobody can audit later.
   *
   * A-165 - line by line, each once (`restockRefundItem`: the line's `restockedQty` moves with its
   * stock, in one transaction), and `restockedAt` only once every unit went back. A line that fails
   * is logged and the refund stays unrestocked: the attention queue lists it and the
   * reconciliation run calls this again, which never puts a line back twice. A refund a cancel
   * already restocked (A-039) is left alone.
   */
  async restock(refundId: string, actor: Actor): Promise<void> {
    const refund = await refundRepository.findById(refundId);
    if (!refund || !refund.restockRequested || refund.restockedAt) return;

    const order = await orderRepository.findById(refund.orderId);
    if (!order) return;

    const variantByItem = new Map(order.items.map((item) => [item.id, item.variantId]));

    for (const item of refund.items) {
      const variantId = variantByItem.get(item.orderItemId);
      // A made-to-order piece has no variant stock to return.
      if (!variantId || item.restockedQty >= item.qty) continue;

      try {
        await inventoryService.restockRefundItem(
          {
            refundItemId: item.id,
            refundId: refund.id,
            variantId,
            note: `Restocked by refund ${refund.refundNumber}`,
          },
          { actorType: actor.actorType, actorId: actor.actorId ?? null },
        );
      } catch (error) {
        // A restock failure must not unwind a completed refund.
        logger.error(
          { refundId, variantId, err: error },
          'restock failed — refund stands; it stays on the attention queue until its units are back',
        );
      }
    }

    await refundRepository.markRestockedIfComplete(refund.id);
  },
};
