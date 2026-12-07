import type { CancelBlockedReason, FulfillmentStatus, OrderStatus } from '@shared/enums';

/**
 * BC-9 — the ONE cancel rule. `OrderDto.cancellable` and `POST …/cancel` (the shopper's and the
 * admin's) both ask `cancelDecision`, so the flag a shopper sees is exactly what the endpoint
 * enforces.
 *
 * Pre-dispatch statuses only, and nothing handed to a courier yet: an order's status can lag its
 * parcels (one picked up before the order reached READY_TO_SHIP leaves it CONFIRMED or PROCESSING,
 * which cannot jump to SHIPPED), and units on a truck must never be refunded and put back on sale
 * (A-039). `fulfillmentStatus` is derived from the parcels that left, so it settles that without
 * reading them.
 */
const BLOCKED: Record<OrderStatus, CancelBlockedReason | null> = {
  DRAFT: 'NOT_PLACED',
  PENDING_PAYMENT: null,
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  CONFIRMED: null,
  PROCESSING: null,
  READY_TO_SHIP: 'DISPATCHED',
  SHIPPED: 'DISPATCHED',
  OUT_FOR_DELIVERY: 'DISPATCHED',
  DELIVERED: 'DELIVERED',
  RETURN_REQUESTED: 'DELIVERED',
  RETURNED: 'DELIVERED',
  PARTIALLY_REFUNDED: 'REFUNDED',
  REFUNDED: 'REFUNDED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
};

export const CANCELLABLE_STATUSES = (Object.keys(BLOCKED) as OrderStatus[]).filter(
  (status) => BLOCKED[status] === null,
);

/** Fulfilment states that mean some of the order already left with a courier. */
export const DISPATCHED_FULFILMENT: FulfillmentStatus[] = ['PARTIALLY_FULFILLED', 'FULFILLED'];

export type CancelDecision =
  { cancellable: true; reason: null } | { cancellable: false; reason: CancelBlockedReason };

/**
 * A-037 - the shopper's own cancellation window (the payment settings' hours). Staff are never
 * bound by it, so the admin's cancel and the admin's view of an order pass none.
 */
export interface CancelWindow {
  hours: number;
  now: Date;
}

/** The window applies once an order is confirmed: before that nothing is paid or being made. */
const WINDOWED: readonly OrderStatus[] = ['CONFIRMED', 'PROCESSING'];

/** Until when a shopper may cancel; null when the window does not apply or is zero hours. */
export function cancelDeadline(
  order: { status: string; placedAt: Date | null; createdAt: Date },
  window: CancelWindow | undefined,
): Date | null {
  if (!window || window.hours <= 0) return null;
  if (!WINDOWED.includes(order.status as OrderStatus)) return null;
  const from = order.placedAt ?? order.createdAt;
  return new Date(from.getTime() + window.hours * 3_600_000);
}

export function cancelDecision(
  order: {
    status: string;
    fulfillmentStatus: string;
    /** A-078 - refunds now live here rather than in `status`. */
    paymentStatus?: string;
    placedAt?: Date | null;
    createdAt?: Date;
  },
  window?: CancelWindow,
): CancelDecision {
  const blocked = BLOCKED[order.status as OrderStatus];
  // A status this code does not know is never cancellable; say the safest thing about it.
  if (blocked !== null) return { cancellable: false, reason: blocked ?? 'DISPATCHED' };

  if (DISPATCHED_FULFILMENT.includes(order.fulfillmentStatus as FulfillmentStatus)) {
    return { cancellable: false, reason: 'DISPATCHED' };
  }

  // A-078 - money already went back on this order: it is settled refund by refund, as it was when
  // a refund moved the status to PARTIALLY_REFUNDED. A cancel would put every sold unit back on
  // sale, including units a refund already restocked.
  if (order.paymentStatus === 'PARTIALLY_REFUNDED' || order.paymentStatus === 'REFUNDED') {
    return { cancellable: false, reason: 'REFUNDED' };
  }

  if (window && WINDOWED.includes(order.status as OrderStatus)) {
    const deadline = cancelDeadline(
      {
        status: order.status,
        placedAt: order.placedAt ?? null,
        createdAt: order.createdAt ?? window.now,
      },
      window,
    );
    if (!deadline || window.now.getTime() > deadline.getTime()) {
      return { cancellable: false, reason: 'WINDOW_CLOSED' };
    }
  }
  return { cancellable: true, reason: null };
}
