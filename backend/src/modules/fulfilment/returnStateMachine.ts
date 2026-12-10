import { RETURN_ACTIONS, type ReturnAction, type ReturnStatus } from '@shared/enums';
import { istDateString, istNextDayStart } from '@shared/time';
import type { ReturnAllowedAction } from '@shared/types/fulfilment';

import { AppError } from '../../utils/AppError';

import { isVoid } from './shipmentStateMachine';

/**
 * The return lifecycle, as data - the third declared table beside the order's
 * (`orderStateMachine.ts`) and the shipment's (`shipmentStateMachine.ts`). Every return status
 * write is a compare-and-set predicated on it (`returnRepository.transitionStatus`), and the
 * admin's `allowedActions` are read from it, never from a client's copy (D10, S9).
 */
export const RETURN_TRANSITIONS: Record<ReturnStatus, ReturnStatus[]> = {
  REQUESTED: ['APPROVED', 'REJECTED', 'CANCELLED'],
  APPROVED: ['PICKUP_SCHEDULED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED'],
  PICKUP_SCHEDULED: ['IN_TRANSIT', 'RECEIVED', 'CANCELLED'],
  IN_TRANSIT: ['RECEIVED', 'CANCELLED'],
  RECEIVED: ['INSPECTED'],
  INSPECTED: ['COMPLETING', 'REJECTED'],
  // Claimed by one `complete` call; the restock and the refund happen in between (A-017).
  COMPLETING: ['COMPLETED'],
  // Terminal.
  COMPLETED: [],
  REJECTED: [],
  CANCELLED: [],
};

/** A COMPLETING return untouched this long belonged to a request that died (A-017). */
export const COMPLETION_LEASE_MS = 120_000;

/**
 * A-081 - the units one line of a return holds back from another return: what was asked for until
 * it is approved, then what was approved, then what arrived (from inspection on). A rejected or
 * cancelled return holds nothing.
 */
export function unitsHeld(
  status: string,
  item: { qtyRequested: number; qtyApproved: number; qtyReceived: number },
): number {
  switch (status as ReturnStatus) {
    case 'REQUESTED':
      return item.qtyRequested;
    case 'APPROVED':
    case 'PICKUP_SCHEDULED':
    case 'IN_TRANSIT':
    case 'RECEIVED':
      return item.qtyApproved;
    case 'INSPECTED':
    case 'COMPLETING':
    case 'COMPLETED':
      return item.qtyReceived;
    default:
      return 0;
  }
}

/** One open return as `returnHoldings` reads it (`returnRepository.openForOrder`). */
export interface OpenReturnFacts {
  id: string;
  returnNumber: string;
  status: string;
  resolution: string;
  items: { orderItemId: string; qtyRequested: number; qtyApproved: number; qtyReceived: number }[];
}

/** What one open return holds of the order's lines now (`unitsHeld`). */
export interface ReturnHolding {
  returnId: string;
  returnNumber: string;
  /** It will be refunded (resolution REFUND): its units are money its refund will take. */
  refunds: boolean;
  lines: { orderItemId: string; qty: number }[];
}

/**
 * R-1 (A-186), S-1 - what the order's open returns hold, in the order given (oldest first): the
 * units each covers now. A return being completed whose refund was raised (under its reference,
 * one of `raised`) holds nothing more itself: that refund does. A return that holds no unit is left
 * out.
 */
export function returnHoldings(
  open: readonly OpenReturnFacts[],
  raised: ReadonlySet<string>,
): ReturnHolding[] {
  return open
    .filter((row) => !raised.has(returnRefundReference(row.returnNumber)))
    .map((row) => ({
      returnId: row.id,
      returnNumber: row.returnNumber,
      refunds: row.resolution === 'REFUND',
      lines: row.items
        .map((item) => ({ orderItemId: item.orderItemId, qty: unitsHeld(row.status, item) }))
        .filter((line) => line.qty > 0),
    }))
    .filter((holding) => holding.lines.length > 0);
}

/** What `returnableUnits` reads of an order: its lines, parcels, returns and live refunds. */
export interface ReturnUnitFacts {
  lines: { id: string; qty: number; cancelledQty: number }[];
  /** The order reached DELIVERED (its history says so): by hand when no live parcel carries it. */
  wasDelivered: boolean;
  /** Every line of every FORWARD parcel, with the parcel's status. */
  parcels: { orderItemId: string; qty: number; status: string }[];
  returns: {
    returnNumber: string;
    status: string;
    refundId: string | null;
    items: {
      orderItemId: string;
      qtyRequested: number;
      qtyApproved: number;
      qtyReceived: number;
    }[];
  }[];
  /** The refunds that still hold what they took (requested through processed). */
  refunds: {
    id: string;
    clientReference: string | null;
    items: { orderItemId: string; qty: number; withdrawnQty: number }[];
  }[];
}

export interface ReturnableUnits {
  /** Units that reached the customer. */
  delivered: number;
  /** Units the order's returns hold (`unitsHeld`). */
  returned: number;
  /** Delivered units a refund that is not a return's already gave the money back for. */
  refunded: number;
  remaining: number;
}

/** The sum of `value` over the rows of one order line. */
function lineTotal<T extends { orderItemId: string }>(
  rows: readonly T[],
  lineId: string,
  value: (row: T) => number,
): number {
  return rows.reduce((total, row) => (row.orderItemId === lineId ? total + value(row) : total), 0);
}

/**
 * The reference a return's refund is raised under: one refund per return, whoever completes it
 * (A-017), and how the refund is told apart from the order's other refunds before `refundId` is set.
 */
export function returnRefundReference(returnNumber: string): string {
  return `${returnNumber}/REFUND`;
}

/**
 * A-081 - what each line of an order can still send back. Only delivered units: those in its
 * DELIVERED forward parcels; or, for an order delivered by hand (no live parcel), every unit it
 * still owed once it reached DELIVERED. Less what its returns hold, and less the delivered units a
 * refund other than a return's already refunded (the customer keeps those). A return's own refund
 * (`refundId`, or the `returnRefundReference` it is raised under) is its units, counted once, by
 * the return.
 */
export function returnableUnits(facts: ReturnUnitFacts): Map<string, ReturnableUnits> {
  const returnRefunds = new Set(
    facts.returns.flatMap((request) => [
      returnRefundReference(request.returnNumber),
      ...(request.refundId ? [request.refundId] : []),
    ]),
  );
  const otherRefunds = facts.refunds.filter(
    (refund) =>
      !returnRefunds.has(refund.id) &&
      !(refund.clientReference !== null && returnRefunds.has(refund.clientReference)),
  );

  const live = facts.parcels.filter((parcel) => !isVoid(parcel.status));
  const delivering = live.filter((parcel) => parcel.status === 'DELIVERED');
  const refundItems = facts.refunds.flatMap((refund) => refund.items);
  const otherRefundItems = otherRefunds.flatMap((refund) => refund.items);
  const returnItems = facts.returns.flatMap((request) =>
    request.items.map((item) => ({
      orderItemId: item.orderItemId,
      held: unitsHeld(request.status, item),
    })),
  );

  return new Map(
    facts.lines.map((line) => {
      const withdrawn = lineTotal(refundItems, line.id, (item) => item.withdrawnQty);
      const delivered =
        live.length > 0
          ? lineTotal(delivering, line.id, (parcel) => parcel.qty)
          : facts.wasDelivered
            ? Math.max(line.qty - line.cancelledQty - withdrawn, 0)
            : 0;
      const returned = lineTotal(returnItems, line.id, (item) => item.held);
      const refunded = lineTotal(otherRefundItems, line.id, (item) => item.qty - item.withdrawnQty);

      return [
        line.id,
        { delivered, returned, refunded, remaining: Math.max(delivered - returned - refunded, 0) },
      ];
    }),
  );
}

const DAY_MS = 86_400_000;

/**
 * A-090 (S4) - the instant the customer's return window closes: whole IST calendar days counted
 * from the IST day the goods were delivered, the end exclusive. Delivered on 10 March with a 7-day
 * window, a return may be raised until the end of 17 March IST and not from 00:00 IST on 18 March,
 * whatever the hour of the delivery. A 0-day window keeps the delivery day itself. `windowDays` is
 * the window's length, whichever setting feeds it.
 */
export function returnWindowClosesAt(deliveredAt: Date, windowDays: number): Date {
  return new Date(istNextDayStart(istDateString(deliveredAt)).getTime() + windowDays * DAY_MS);
}

/**
 * Whether a customer may still raise a return at `now`. Nothing delivered yet means the window has
 * not started, not that it has closed.
 */
export function withinReturnWindow(
  deliveredAt: Date | null,
  windowDays: number,
  now: Date,
): boolean {
  if (!deliveredAt) return true;
  return now.getTime() < returnWindowClosesAt(deliveredAt, windowDays).getTime();
}

export function canTransition(from: ReturnStatus, to: ReturnStatus): boolean {
  return RETURN_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * The table's answer for one move: RETURN_TRANSITION_INVALID when it is no. The table has no edge
 * from a status to itself, so approving an approved return (or inspecting an inspected one again,
 * which would overwrite what was found in the box) is refused rather than redone.
 */
export function assertTransition(returnNumber: string, from: ReturnStatus, to: ReturnStatus): void {
  if (!canTransition(from, to)) {
    throw new AppError(
      409,
      'RETURN_TRANSITION_INVALID',
      `Return ${returnNumber} cannot go from ${from} to ${to}`,
      { from, to, allowed: RETURN_TRANSITIONS[from] ?? [] },
    );
  }
}

/** The status each admin action moves a return to: the edge the table must allow. */
const ACTION_TARGET: Partial<Record<ReturnAction, ReturnStatus>> = {
  APPROVE: 'APPROVED',
  REJECT: 'REJECTED',
  RECEIVE: 'RECEIVED',
  INSPECT: 'INSPECTED',
  COMPLETE: 'COMPLETING',
  CANCEL: 'CANCELLED',
};

/**
 * D2 - the statuses a return's pickup (who collects it, and when) can be changed in: while it is
 * open, until its completion is claimed.
 */
export const PICKUP_EDITABLE_STATUSES: ReturnStatus[] = [
  'REQUESTED',
  'APPROVED',
  'PICKUP_SCHEDULED',
  'IN_TRANSIT',
  'RECEIVED',
  'INSPECTED',
];

/**
 * D10 - what the admin can do to this return now. COMPLETE is also offered for a completion a dead
 * request left behind (COMPLETING past its lease), which `complete` takes over. UPDATE_PICKUP
 * moves no status: it is offered while the pickup can still be changed.
 */
export function returnAllowedActions(
  request: { status: string; updatedAt: Date },
  now: Date = new Date(),
): ReturnAllowedAction[] {
  const status = request.status as ReturnStatus;
  const staleCompletion =
    status === 'COMPLETING' && request.updatedAt.getTime() < now.getTime() - COMPLETION_LEASE_MS;

  return RETURN_ACTIONS.filter((action) => {
    if (action === 'UPDATE_PICKUP') return PICKUP_EDITABLE_STATUSES.includes(status);
    const target = ACTION_TARGET[action];
    return (
      (target !== undefined && canTransition(status, target)) ||
      (action === 'COMPLETE' && staleCompletion)
    );
  }).map((action) => ({ action }));
}
