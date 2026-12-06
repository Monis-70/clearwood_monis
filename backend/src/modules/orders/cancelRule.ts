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

export function cancelDecision(order: {
  status: string;
  fulfillmentStatus: string;
}): CancelDecision {
  const blocked = BLOCKED[order.status as OrderStatus];
  // A status this code does not know is never cancellable; say the safest thing about it.
  if (blocked !== null) return { cancellable: false, reason: blocked ?? 'DISPATCHED' };

  if (DISPATCHED_FULFILMENT.includes(order.fulfillmentStatus as FulfillmentStatus)) {
    return { cancellable: false, reason: 'DISPATCHED' };
  }
  return { cancellable: true, reason: null };
}
