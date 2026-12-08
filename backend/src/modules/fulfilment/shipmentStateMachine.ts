import type { FulfillmentStatus, ShipmentStatus } from '@shared/enums';
import type { ShipmentAllowedAction } from '@shared/types/fulfilment';

import { AppError } from '../../utils/AppError';

/**
 * The shipment lifecycle, as data — the same declarative approach the order state machine uses.
 *
 * A shipment has its own life because it is not the order: one order can have three parcels, one of
 * which is delivered while another is stuck in transit and a third has gone RTO. Collapsing that
 * into a single order status is how fulfilment systems start lying to customers.
 *
 * The order status is DERIVED from its shipments (see `deriveOrderStatus`), never the other way
 * round.
 */

export const SHIPMENT_TRANSITIONS: Record<ShipmentStatus, ShipmentStatus[]> = {
  DRAFT: ['READY', 'CANCELLED'],
  READY: ['AWB_ASSIGNED', 'CANCELLED'],
  AWB_ASSIGNED: ['PICKUP_SCHEDULED', 'PICKED_UP', 'CANCELLATION_REQUESTED', 'CANCELLED'],
  PICKUP_SCHEDULED: ['PICKED_UP', 'CANCELLATION_REQUESTED', 'CANCELLED'],
  // Once a courier physically has the parcel, cancelling is a request, not a decision.
  PICKED_UP: [
    'IN_TRANSIT',
    'OUT_FOR_DELIVERY',
    'DELIVERED',
    'UNDELIVERED',
    'LOST',
    'CANCELLATION_REQUESTED',
  ],
  IN_TRANSIT: [
    'OUT_FOR_DELIVERY',
    'DELIVERED',
    'UNDELIVERED',
    'RTO_INITIATED',
    'LOST',
    'CANCELLATION_REQUESTED',
  ],
  // A-087 - a parcel at the customer's door can still be stopped: asked, never decided by us.
  OUT_FOR_DELIVERY: ['DELIVERED', 'UNDELIVERED', 'IN_TRANSIT', 'LOST', 'CANCELLATION_REQUESTED'],
  // A failed attempt is not the end: couriers reattempt, usually twice.
  UNDELIVERED: [
    'OUT_FOR_DELIVERY',
    'IN_TRANSIT',
    'DELIVERED',
    'RTO_INITIATED',
    'LOST',
    'CANCELLATION_REQUESTED',
  ],
  RTO_INITIATED: ['RTO_DELIVERED', 'IN_TRANSIT', 'LOST'],
  CANCELLATION_REQUESTED: ['CANCELLED', 'IN_TRANSIT', 'DELIVERED', 'RTO_INITIATED'],
  // Terminal.
  DELIVERED: [],
  RTO_DELIVERED: [],
  CANCELLED: [],
  LOST: [],
};

/** Statuses that mean the courier physically holds the goods. */
export const IN_FLIGHT_STATUSES: ShipmentStatus[] = [
  'PICKED_UP',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'UNDELIVERED',
  'RTO_INITIATED',
  'CANCELLATION_REQUESTED',
];

/**
 * Statuses that mean a unit has actually left us and has not come back.
 *
 * Fulfilment is about physical dispatch, so a packed-but-uncollected parcel does not count: the
 * handover to the courier is `PICKED_UP`. Anything returning to origin (RTO) or written off (LOST)
 * is excluded, because an order whose goods are on their way back to the warehouse has not been
 * fulfilled however far the parcel once travelled.
 */
export const DISPATCHED_STATUSES: ShipmentStatus[] = [
  'PICKED_UP',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'UNDELIVERED',
  'DELIVERED',
  'CANCELLATION_REQUESTED',
];

export function isDispatched(status: string): boolean {
  return DISPATCHED_STATUSES.includes(status as ShipmentStatus);
}

/**
 * Statuses whose quantities no longer count against the order (A-043): a cancelled parcel, one
 * that came back to us, and one the courier lost. Their units are owed again, so they can be
 * shipped in a new parcel or refunded; and they collect no cash on delivery (`COD_VOID_STATUSES`).
 */
export const VOID_STATUSES: ShipmentStatus[] = ['CANCELLED', 'RTO_DELIVERED', 'LOST'];

export function isVoid(status: string): boolean {
  return VOID_STATUSES.includes(status as ShipmentStatus);
}

/**
 * A-007 — parcels that will never collect cash on delivery: cancelled, back with us, or gone. A
 * COD amount on one of them moves to a parcel that is still going to the customer.
 */
export const COD_VOID_STATUSES: ShipmentStatus[] = VOID_STATUSES;

/** A-007 — no courier has been told a COD amount yet, so it is still ours to move. */
export const COD_MOVABLE_STATUSES: ShipmentStatus[] = ['DRAFT', 'READY'];

export function isTerminal(status: ShipmentStatus): boolean {
  return SHIPMENT_TRANSITIONS[status].length === 0;
}

export function canTransition(from: ShipmentStatus, to: ShipmentStatus): boolean {
  return SHIPMENT_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(
  shipmentNumber: string,
  from: ShipmentStatus,
  to: ShipmentStatus,
): void {
  if (from === to) return;

  if (!canTransition(from, to)) {
    throw new AppError(
      409,
      'SHIPMENT_TRANSITION_INVALID',
      `Shipment ${shipmentNumber} cannot go from ${from} to ${to}`,
      { from, to },
    );
  }
}

/** Statuses in which a courier physically has the parcel: cancelling it is a request, not ours. */
export const COLLECTED_STATUSES: ShipmentStatus[] = [
  'PICKED_UP',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'UNDELIVERED',
];

/** What `shipmentService.cancel` moves a parcel to: stopped while ours, a request once collected. */
export function cancelTargetFor(status: ShipmentStatus): ShipmentStatus {
  return COLLECTED_STATUSES.includes(status) ? 'CANCELLATION_REQUESTED' : 'CANCELLED';
}

/** `cancel` refuses these outright (delivered, or back with us); a CANCELLED one is a no-op. */
export const NOT_CANCELLABLE_STATUSES: ShipmentStatus[] = ['DELIVERED', 'RTO_DELIVERED'];

/** `assignAwb` books a tracking number from these (a DRAFT is packed first). */
const AWB_ASSIGNABLE_STATUSES: ShipmentStatus[] = ['DRAFT', 'READY', 'AWB_ASSIGNED'];

/**
 * A-041 - statuses only their own route sets, because the status means nothing without what that
 * route writes with it: the tracking number (`assignAwb`) and the pickup day (`schedulePickup`).
 * The status route refuses them (422 STATUS_REQUIRES_ACTION) and never offers them.
 */
export const ROUTE_ONLY_STATUSES: Partial<
  Record<ShipmentStatus, 'ASSIGN_AWB' | 'SCHEDULE_PICKUP'>
> = {
  AWB_ASSIGNED: 'ASSIGN_AWB',
  PICKUP_SCHEDULED: 'SCHEDULE_PICKUP',
};

/** Where the status route (`trackingService.setStatus`) may move a parcel from `status`. */
export function statusRouteTargets(status: ShipmentStatus): ShipmentStatus[] {
  return (SHIPMENT_TRANSITIONS[status] ?? []).filter((to) => !ROUTE_ONLY_STATUSES[to]);
}

/** The provider a hand-arranged parcel is booked with (`create`'s `manual: true`): no courier API. */
export const HAND_ARRANGED_PROVIDER = 'MANUAL';

/** `schedulePickup` books from these: once the parcel is booked, and again to move the day. */
const PICKUP_SCHEDULABLE_STATUSES: ShipmentStatus[] = ['AWB_ASSIGNED', 'PICKUP_SCHEDULED'];

/**
 * A-041 - what a pickup is booked against: the courier's registration of the parcel, or, for a
 * hand-arranged parcel with its docket, the parcel itself (there is no courier API to register
 * with; the day is recorded by hand). Null: nothing to book a pickup against yet.
 */
export function pickupReference(shipment: {
  shipmentNumber: string;
  providerCode: string;
  providerShipmentId: string | null;
  awbNumber: string | null;
}): string | null {
  if (shipment.providerShipmentId) return shipment.providerShipmentId;
  return shipment.providerCode === HAND_ARRANGED_PROVIDER && shipment.awbNumber
    ? shipment.shipmentNumber
    : null;
}

/**
 * D10 - what the admin can do to this parcel now, read from this table and the rules the service
 * enforces: every status the status route may move it to, a tracking number while it has none, a
 * pickup once it is booked, and a cancel `cancel` would take.
 */
export function shipmentAllowedActions(shipment: {
  shipmentNumber: string;
  status: string;
  awbNumber: string | null;
  providerCode: string;
  providerShipmentId: string | null;
}): ShipmentAllowedAction[] {
  const status = shipment.status as ShipmentStatus;
  const actions: ShipmentAllowedAction[] = [];

  const toStatuses = statusRouteTargets(status);
  if (toStatuses.length > 0) actions.push({ action: 'CHANGE_STATUS', toStatuses });

  if (!shipment.awbNumber && AWB_ASSIGNABLE_STATUSES.includes(status)) {
    actions.push({ action: 'ASSIGN_AWB' });
  }

  if (PICKUP_SCHEDULABLE_STATUSES.includes(status) && pickupReference(shipment)) {
    actions.push({ action: 'SCHEDULE_PICKUP' });
  }

  if (
    status !== 'CANCELLED' &&
    !NOT_CANCELLABLE_STATUSES.includes(status) &&
    canTransition(status, cancelTargetFor(status))
  ) {
    actions.push({ action: 'CANCEL' });
  }

  return actions;
}

/**
 * Maps a courier's own status vocabulary onto ours.
 *
 * Providers describe the same physical event a dozen ways ("RTO INITIATED", "rto_initiated",
 * "Return To Origin"), and Shiprocket additionally sends a numeric `sr-status`. Both are checked:
 * the numeric code first because it is unambiguous, then a normalised text match.
 *
 * An unrecognised status returns null — which is deliberate. An unknown courier status must record
 * an event and leave the shipment where it is, never guess it forward.
 */

/** Shiprocket `sr-status` codes confirmed from its published webhook documentation. */
const CODE_MAP: Record<string, ShipmentStatus> = {
  '5': 'READY', // MANIFEST GENERATED
  '6': 'IN_TRANSIT', // SHIPPED
  '7': 'DELIVERED',
  '8': 'CANCELLED',
  '9': 'RTO_INITIATED',
  '10': 'RTO_DELIVERED',
  '15': 'UNDELIVERED',
  '17': 'OUT_FOR_DELIVERY',
  '18': 'IN_TRANSIT',
  '19': 'OUT_FOR_DELIVERY',
  '38': 'IN_TRANSIT',
  '42': 'PICKED_UP',
  '4': 'PICKUP_SCHEDULED',
};

const TEXT_MAP: Record<string, ShipmentStatus> = {
  'awb assigned': 'AWB_ASSIGNED',
  'manifest generated': 'READY',
  'pickup scheduled': 'PICKUP_SCHEDULED',
  'pickup generated': 'PICKUP_SCHEDULED',
  'pickup queued': 'PICKUP_SCHEDULED',
  'picked up': 'PICKED_UP',
  shipped: 'IN_TRANSIT',
  'in transit': 'IN_TRANSIT',
  'out for delivery': 'OUT_FOR_DELIVERY',
  delivered: 'DELIVERED',
  undelivered: 'UNDELIVERED',
  'delivery failed': 'UNDELIVERED',
  'rto initiated': 'RTO_INITIATED',
  'rto in transit': 'RTO_INITIATED',
  'rto delivered': 'RTO_DELIVERED',
  'rto acknowledged': 'RTO_DELIVERED',
  cancelled: 'CANCELLED',
  canceled: 'CANCELLED',
  lost: 'LOST',
  damaged: 'LOST',
};

export function mapProviderStatus(
  providerStatus: string | null | undefined,
  providerStatusCode: string | null | undefined,
): ShipmentStatus | null {
  if (providerStatusCode && CODE_MAP[providerStatusCode]) return CODE_MAP[providerStatusCode]!;

  if (!providerStatus) return null;

  const normalised = providerStatus.trim().toLowerCase().replace(/[_-]+/g, ' ');
  return TEXT_MAP[normalised] ?? null;
}

/**
 * Live parcels that put the order at SHIPPED: the goods are with a courier (on the way, out again
 * after a failed attempt, coming back, or waiting on a cancellation the courier has to agree to),
 * or with the customer while another parcel is not.
 */
const SHIPPED_PARCEL_STATUSES: ShipmentStatus[] = [
  'PICKED_UP',
  'IN_TRANSIT',
  'UNDELIVERED',
  'RTO_INITIATED',
  'CANCELLATION_REQUESTED',
  'DELIVERED',
];

/** Live parcels that put the order at READY_TO_SHIP: packed and booked, not collected yet. */
const BOOKED_PARCEL_STATUSES: ShipmentStatus[] = ['READY', 'AWB_ASSIGNED', 'PICKUP_SCHEDULED'];

/**
 * What the ORDER should say, given every shipment on it.
 *
 * Only live forward parcels speak (`VOID_STATUSES` - cancelled, back with us, lost - do not), the
 * most advanced first: any parcel out for delivery, then any that left us, then any booked, then
 * any being packed. DELIVERED needs every live parcel delivered and nothing left unshipped.
 *
 * A-043 - two void parcels still say something. A LOST parcel's goods left us and never came back,
 * so the order stays SHIPPED until a replacement or a refund settles it (never back where a cancel
 * would put lost goods on sale). With nothing live and nothing lost - every parcel cancelled or
 * returned to us - the order is worked on again: PROCESSING, from which it ships again what is
 * still owed or is cancelled; also when refunds took every unit off the shipping (A-043, a refund
 * made while its units were on their way). Returns null when the order has no forward parcel yet,
 * leaving the order status untouched.
 */
export function deriveOrderStatus(
  shipments: { status: string; direction: string }[],
  allItemsShipped: boolean,
): 'PROCESSING' | 'READY_TO_SHIP' | 'SHIPPED' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | null {
  const forward = shipments.filter((shipment) => shipment.direction === 'FORWARD');
  if (forward.length === 0) return null;

  const live = forward.filter((shipment) => !isVoid(shipment.status));
  const statuses = new Set(live.map((shipment) => shipment.status as ShipmentStatus));
  const lost = forward.some((shipment) => shipment.status === 'LOST');

  // Everything arrived — but only if there is nothing left unshipped in the order.
  if (live.length > 0 && allItemsShipped && [...statuses].every((status) => status === 'DELIVERED'))
    return 'DELIVERED';

  if (statuses.has('OUT_FOR_DELIVERY')) return 'OUT_FOR_DELIVERY';

  if (lost || SHIPPED_PARCEL_STATUSES.some((status) => statuses.has(status))) return 'SHIPPED';

  if (BOOKED_PARCEL_STATUSES.some((status) => statuses.has(status))) return 'READY_TO_SHIP';

  // Nothing with a courier or the customer: back to PROCESSING (A-043), whether units are still
  // owed or refunds took every one of them off the shipping when their parcel came back.
  return 'PROCESSING';
}

/**
 * How much of each order line has actually been dispatched.
 *
 * PURE, and derived rather than counted incrementally: a stored counter drifts, and a drifted
 * fulfilment counter is how an order gets marked complete while a wardrobe is still on the floor.
 */
export function deriveFulfilledQuantities(
  shipments: { status: string; direction: string; items: { orderItemId: string; qty: number }[] }[],
): Map<string, number> {
  const fulfilled = new Map<string, number>();

  for (const shipment of shipments) {
    // Reverse shipments are goods coming BACK; they never count towards fulfilment.
    if (shipment.direction !== 'FORWARD') continue;
    if (!isDispatched(shipment.status)) continue;

    for (const item of shipment.items) {
      fulfilled.set(item.orderItemId, (fulfilled.get(item.orderItemId) ?? 0) + item.qty);
    }
  }

  return fulfilled;
}

/**
 * The order's fulfilment status, given what has been dispatched.
 *
 * Separate from `Order.status` on purpose. Status answers "where is this order in its life";
 * fulfilment answers the narrower question "have the goods gone out", and the two legitimately
 * disagree — a DELIVERED order that is now RETURN_REQUESTED is still FULFILLED, because the goods
 * did go out.
 *
 * `shippableByItem` is the quantity each line SHOULD dispatch: ordered minus cancelled.
 */
export function deriveFulfillmentStatus(
  shippableByItem: Map<string, number>,
  fulfilledByItem: Map<string, number>,
  orderStatus: string,
): FulfillmentStatus {
  if (orderStatus === 'CANCELLED' || orderStatus === 'EXPIRED') return 'CANCELLED';

  const totalShippable = [...shippableByItem.values()].reduce((sum, qty) => sum + qty, 0);

  // Nothing was ever going to ship. Vacuously "all fulfilled" would be a lie, so it is not.
  if (totalShippable === 0) return 'UNFULFILLED';

  let totalFulfilled = 0;
  for (const [orderItemId, shippable] of shippableByItem) {
    // A line can never be more than fully fulfilled, however many shipments touched it.
    totalFulfilled += Math.min(fulfilledByItem.get(orderItemId) ?? 0, shippable);
  }

  if (totalFulfilled === 0) return 'UNFULFILLED';
  if (totalFulfilled >= totalShippable) return 'FULFILLED';

  return 'PARTIALLY_FULFILLED';
}
