import type { Prisma } from '@prisma/client';
import { z } from 'zod';

import type {
  OrderStatus,
  PackagingType,
  ShipmentDirection,
  ShipmentEventSource,
  ShipmentStatus,
} from '@shared/enums';
import type {
  AssignAwbInput as AssignAwbBody,
  SchedulePickupInput,
  ServiceabilityQuery,
  ShipmentCancelInput,
  ShipmentCreateInput,
} from '@shared/schemas/fulfilment';
import { istDateString } from '@shared/time';
import type {
  CourierOptionDto,
  PublicShipmentTrackingDto,
  ShipmentDto,
  ShipmentTrackingDto,
} from '@shared/types/fulfilment';

import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import type { CreateShipmentOrderInput, ProviderAddress } from '../../drivers/shipping';
import { outbox, runInTransaction, type OutboxTx } from '../../events/outbox';
import { orderRepository, type OrderWithDetail } from '../../repositories/order.repository';
import { paymentRepository, refundRepository } from '../../repositories/payment.repository';
import { returnRepository } from '../../repositories/return.repository';
import {
  ndrRepository,
  pickupLocationRepository,
  shipmentEventRepository,
  shipmentRepository,
  shippingProviderRepository,
  type ShipmentWithDetail,
} from '../../repositories/shipment.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { jsonColumn } from '../../utils/jsonColumn';
import type { RequestContext } from '../../utils/requestContext';
import { auditService } from '../auth/audit.service';
import { orderStateMachine } from '../orders/orderStateMachine';

import { fulfilmentNumberService } from './fulfilmentNumber.service';
import { awbSpellings } from './awbNumber';
import { ndrSettlementService } from './ndrSettlement.service';
import { providerGateway } from './providerGateway.service';
import { publicTimeline } from './publicTracking';
import {
  assertTransition,
  cancelTargetFor,
  canTransition,
  COD_MOVABLE_STATUSES,
  COD_VOID_STATUSES,
  deriveFulfilledQuantities,
  deriveFulfillmentStatus,
  deriveOrderStatus,
  HAND_ARRANGED_PROVIDER,
  isDispatched,
  isTerminal,
  isVoid,
  NOT_CANCELLABLE_STATUSES,
  pickupReference,
  shipmentAllowedActions,
} from './shipmentStateMachine';

/**
 * A-085 - one step of a parcel, as `moveIn` made it: the parcel, where it went, and its timeline
 * entry - what a message the step owes the customer is keyed by.
 */
export interface ParcelStep {
  shipmentId: string;
  to: ShipmentStatus;
  eventId: string;
}

/** A-085 - the order messages a parcel's progress owes its customer. */
type ParcelNotice = 'ORDER_SHIPPED' | 'OUT_FOR_DELIVERY' | 'ORDER_DELIVERED';

/** Order statuses its returns own (`return.service`): the order no longer follows its parcels. */
const RETURN_HELD_STATUSES: OrderStatus[] = ['RETURN_REQUESTED', 'RETURNED'];

/**
 * A-085 - the parcel an order's message names: the one the move was about while it is live, else
 * the latest live forward parcel with a tracking number, else the latest live one. Never a
 * cancelled, returned or lost parcel (`shipments` oldest first, as `listForOrder` reads them).
 */
function parcelToName(
  shipments: ShipmentWithDetail[],
  movedId: string | null,
): ShipmentWithDetail | null {
  const live = shipments.filter(
    (shipment) => shipment.direction === 'FORWARD' && !isVoid(shipment.status),
  );
  const moved = movedId ? live.find((shipment) => shipment.id === movedId) : undefined;
  if (moved) return moved;
  const latestFirst = [...live].reverse();
  return latestFirst.find((shipment) => shipment.awbNumber) ?? latestFirst[0] ?? null;
}

/**
 * A-085 - what a change of an order's parcels owes its customer, keyed by what caused it:
 *  - "shipped" when a forward parcel is handed to the courier (PICKED_UP) while no other live
 *    parcel of the order is with a courier or the customer, the order then SHIPPED: its first
 *    parcel, or one re-sent after the goods came back or were lost - keyed by that step's own
 *    timeline entry, `notify:ORDER_SHIPPED:<shipmentEventId>`;
 *  - "out for delivery" when a forward parcel goes out while no other is, the order then
 *    OUT_FOR_DELIVERY: every attempt, a reattempt after a failed one included - keyed the same way;
 *  - "delivered" once per order, when it first moves to DELIVERED: `notify:ORDER_DELIVERED:<orderId>`.
 *    An order that was DELIVERED before (a legacy PARTIALLY_REFUNDED one, A-078, re-derived) owes
 *    nothing: its key may be gone with its purged row (A-205).
 * A courier repeating itself moves no parcel and writes no entry, so it owes nothing; a repair
 * that moved no parcel owes only "delivered".
 */
function noticesFor(change: {
  orderId: string;
  before: OrderStatus;
  after: OrderStatus;
  shipments: ShipmentWithDetail[];
  step: ParcelStep | null;
  deliveredBefore: boolean;
}): { event: ParcelNotice; key: string }[] {
  const { orderId, before, after, shipments, step, deliveredBefore } = change;
  const notices: { event: ParcelNotice; key: string }[] = [];

  const stepped = step ? shipments.find((shipment) => shipment.id === step.shipmentId) : undefined;
  if (step && stepped?.direction === 'FORWARD') {
    const others = shipments.filter(
      (shipment) =>
        shipment.direction === 'FORWARD' &&
        shipment.id !== step.shipmentId &&
        !isVoid(shipment.status),
    );
    if (
      step.to === 'PICKED_UP' &&
      after === 'SHIPPED' &&
      !others.some((shipment) => isDispatched(shipment.status))
    ) {
      notices.push({ event: 'ORDER_SHIPPED', key: `notify:ORDER_SHIPPED:${step.eventId}` });
    }
    if (
      step.to === 'OUT_FOR_DELIVERY' &&
      after === 'OUT_FOR_DELIVERY' &&
      !others.some((shipment) => shipment.status === 'OUT_FOR_DELIVERY')
    ) {
      notices.push({ event: 'OUT_FOR_DELIVERY', key: `notify:OUT_FOR_DELIVERY:${step.eventId}` });
    }
  }

  if (after === 'DELIVERED' && before !== 'DELIVERED' && !deliveredBefore) {
    notices.push({ event: 'ORDER_DELIVERED', key: `notify:ORDER_DELIVERED:${orderId}` });
  }
  return notices;
}

/**
 * Shipments: the bridge between a paid order and a parcel that physically moves.
 *
 * THE RULES THIS SERVICE EXISTS TO ENFORCE:
 *
 *  - **You cannot ship what you have not got.** Every create re-derives the remaining quantity per
 *    order line from the shipments that already exist. Over-shipping is rejected, not clamped.
 *  - **Partial shipment is normal.** A bed frame ships today and the mattress on Friday; both are
 *    real shipments with their own AWB, their own timeline and their own delivery date.
 *  - **The order status is derived, never set by hand.** `syncOrderStatus` recomputes it from the
 *    shipments, so an order cannot claim to be delivered while a parcel is still in transit.
 *  - **Stock left when the order was confirmed.** Shipping does not touch inventory — 9A already
 *    committed it. Only a RESTOCK on return puts anything back, and only via inventory.service.
 *  - **COD is collected once.** The parcels still going to the customer collect exactly what the
 *    order has due, decided under the order's row lock whenever a parcel is drafted, handed to a
 *    courier, cancelled, returned or lost (A-007, `planCod`).
 */

/** Who moves a parcel, and the request it came from, for its timeline and its audit row (UX-45). */
export interface Actor {
  actorType: 'ADMIN' | 'SYSTEM' | 'CUSTOMER';
  actorId?: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  request?: RequestContext | null;
}

/** Columns a move writes with the status - never the status itself, which only the move sets. */
type ShipmentMoveData = Omit<Prisma.ShipmentUpdateManyMutationInput, 'status'> & {
  status?: never;
};

/** One status move of a parcel, as the one writer (`shipmentService.move`) takes it (A-041). */
export interface ShipmentMove {
  actor: Actor;
  /** The timeline entry the move writes. */
  event: {
    description: string;
    isCustomerVisible: boolean;
    location?: string | null;
    source?: ShipmentEventSource;
    providerStatus?: string | null;
    providerStatusCode?: string | null;
  };
  /**
   * When the step happened (A-090): a manual step's staff-entered moment; now otherwise. The
   * parcel's dated column for the step (`shippedAt`, `deliveredAt`, `cancelledAt`) and its timeline
   * entry take it.
   */
  occurredAt?: Date;
  /** Columns written with the status (the courier's AWB, a cancel's reason, …). */
  data?: ShipmentMoveData;
  /** What the audit row shows besides the status (the AWB, the courier, the reason). */
  audit?: Record<string, unknown>;
  /** Why an UNDELIVERED parcel opened its delivery problem. */
  ndrReason?: string | null;
  /** The parcel is handed to a courier now: it takes the cash still due on delivery (A-007). */
  dispatching?: boolean;
  /**
   * What a move that lost a race does: staff are told (409 SHIPMENT_CHANGED, `refuse`); a courier
   * update reads the parcel again and makes the move only if it still can (`reevaluate`).
   */
  onLostRace?: 'refuse' | 'reevaluate';
  /**
   * B4 - what must still hold, under the order's lock, before the parcel moves (a docket no other
   * live parcel carries). It throws to refuse, and then nothing is written.
   */
  guard?: (tx: Prisma.TransactionClient) => Promise<void>;
  /**
   * A-041 - columns the parcel must still hold, besides its status, for the write to land (a
   * docket goes only on a parcel that has none). Not holding them is a lost race.
   */
  expect?: Prisma.ShipmentWhereInput;
  /** A-041 - the request field a docket conflict names, when staff typed the docket. */
  docketField?: 'manualAwb';
}

/** Stamps a move writes for itself: never part of what it asked the parcel to hold. */
const BOOKKEEPING_COLUMNS = new Set(['providerUpdatedAt', 'providerCreatedAt', 'lastSyncedAt']);

/**
 * A-041 - the parcel holds every column the move wanted to write (its own stamps aside), so a move
 * that found it already made is answered with it; anything else it wanted is a conflict.
 */
function storedAsWanted(actual: ShipmentWithDetail, data: ShipmentMoveData | undefined): boolean {
  return Object.entries(data ?? {}).every(([column, wanted]) => {
    if (wanted === undefined || BOOKKEEPING_COLUMNS.has(column)) return true;
    const stored = (actual as Record<string, unknown>)[column];
    if (wanted instanceof Date) {
      return stored instanceof Date && stored.getTime() === wanted.getTime();
    }
    return stored === wanted;
  });
}

/** A move with columns of its own to write (a docket, a pickup day, a reason). */
function carriesData(move: ShipmentMove): boolean {
  return Object.values(move.data ?? {}).some((value) => value !== undefined);
}

/** B4 (UX-46) - a docket somebody arranged by hand, and where the customer can follow it. */
interface ManualDocket {
  awbNumber: string;
  courierName: string | null;
  trackingUrl: string | null;
}

/** B4 - what a parcel keeps in `providerMetadataJson` (D3): the tracking link staff gave. */
const shipmentMetadata = jsonColumn(
  z.object({ trackingUrl: z.string().url().optional() }).passthrough(),
  'Shipment.providerMetadataJson',
);

function trackingUrlOf(shipment: { providerMetadataJson: string | null }): string | null {
  return shipmentMetadata.parseOrNull(shipment.providerMetadataJson)?.trackingUrl ?? null;
}

/** Moves the audit trail flags: a parcel stopped, or gone. */
const WARNING_MOVES: ShipmentStatus[] = ['CANCELLATION_REQUESTED', 'CANCELLED', 'LOST'];

/**
 * Order statuses from which it is legitimate to create a forward shipment. A-078 - refunds no
 * longer move an order's status, so a PARTIALLY_REFUNDED order is one from before that, still owed
 * its other units; a DELIVERED order owes a unit again only when the refund that took it off the
 * shipping failed or was rejected. The quantities decide what may go: nothing left is
 * SHIPMENT_EMPTY.
 */
const SHIPPABLE_ORDER_STATUSES: readonly string[] = [
  'CONFIRMED',
  'PROCESSING',
  'READY_TO_SHIP',
  'SHIPPED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'PARTIALLY_REFUNDED',
];

/**
 * A-007 — how much cash each forward parcel collects, so that the parcels still going to the
 * customer collect exactly what the order has due: once, never once per box, never nothing.
 *
 * A parcel a courier has been told about (an AWB onwards) keeps its amount. `dispatchingId`, the
 * parcel being handed to a courier now, takes everything still outstanding: the first parcel to
 * leave collects. Whatever remains sits on ONE parcel still ours to change (DRAFT or READY), the
 * one already carrying it or else the oldest. Void parcels collect nothing, so their amount moves
 * back to that open parcel. If nothing open is left, the shortfall stays visible to the ledger
 * check `cod_allocated_equals_due` instead of being quietly dropped.
 */
function planCod(
  duePaise: number,
  parcels: { id: string; status: string; codAmountPaise: number }[],
  dispatchingId: string | null,
): Map<string, number> {
  const plan = new Map<string, number>();
  const open: typeof parcels = [];
  let outstanding = duePaise;

  for (const parcel of parcels) {
    const status = parcel.status as ShipmentStatus;
    if (COD_VOID_STATUSES.includes(status)) {
      plan.set(parcel.id, 0);
    } else if (parcel.id === dispatchingId) {
      continue;
    } else if (COD_MOVABLE_STATUSES.includes(status)) {
      open.push(parcel);
    } else {
      plan.set(parcel.id, parcel.codAmountPaise);
      outstanding -= parcel.codAmountPaise;
    }
  }

  if (dispatchingId) {
    const amount = Math.max(outstanding, 0);
    plan.set(dispatchingId, amount);
    outstanding -= amount;
  }

  const carrier = open.find((parcel) => parcel.codAmountPaise > 0) ?? open[0];
  for (const parcel of open) plan.set(parcel.id, parcel === carrier ? Math.max(outstanding, 0) : 0);

  return plan;
}

function toProviderAddress(
  address: {
    fullName: string;
    phone: string;
    line1: string;
    line2: string | null;
    city: string;
    state: string;
    stateCode: string;
    pincode: string;
    country: string;
  },
  email: string | null,
): ProviderAddress {
  return {
    name: address.fullName,
    phone: address.phone,
    email,
    line1: address.line1,
    line2: address.line2,
    city: address.city,
    state: address.state,
    stateCode: address.stateCode,
    pincode: address.pincode,
    country: address.country,
  };
}

export const shipmentService = {
  /* ------------------------------------------------------------ mapping */

  /**
   * BC-65 - the admin view, the shared `ShipmentDto` (`shipmentDtoSchema` in @shared/schemas):
   * everything we know, including what the courier charged us. Every admin route that answers a
   * parcel answers this; the fields the type keeps optional are sent too, as before BC-65.
   */
  toDto(shipment: ShipmentWithDetail): ShipmentDto {
    const packagingType = shipment.packagingType as PackagingType;
    return {
      id: shipment.id,
      shipmentNumber: shipment.shipmentNumber,
      orderId: shipment.orderId,
      orderNumber: shipment.order.orderNumber,
      direction: shipment.direction as ShipmentDirection,
      status: shipment.status as ShipmentStatus,
      providerCode: shipment.providerCode,
      providerOrderId: shipment.providerOrderId,
      providerShipmentId: shipment.providerShipmentId,
      providerCourierId: shipment.providerCourierId,
      providerCourierName: shipment.providerCourierName,
      awbNumber: shipment.awbNumber,
      courierName: shipment.providerCourierName,
      providerStatus: shipment.providerStatus,
      providerStatusCode: shipment.providerStatusCode,
      isCod: shipment.isCod,
      codAmountPaise: shipment.codAmountPaise,
      shippingCostPaise: shipment.shippingCostPaise,
      package: {
        weightGrams: shipment.weightGrams,
        lengthMm: shipment.lengthMm,
        widthMm: shipment.widthMm,
        heightMm: shipment.heightMm,
        packageCount: shipment.packageCount,
        packagingType,
        declaredValuePaise: shipment.declaredValuePaise,
      },
      weightGrams: shipment.weightGrams,
      packageCount: shipment.packageCount,
      packagingType,
      pickupLocationCode: shipment.pickupLocation?.code ?? null,
      pickupScheduledAt: shipment.pickupScheduledAt?.toISOString() ?? null,
      pickupTokenNumber: shipment.pickupTokenNumber,
      estimatedDeliveryAt: shipment.estimatedDeliveryAt?.toISOString() ?? null,
      shippedAt: shipment.shippedAt?.toISOString() ?? null,
      deliveredAt: shipment.deliveredAt?.toISOString() ?? null,
      cancelledAt: shipment.cancelledAt?.toISOString() ?? null,
      cancelReason: shipment.cancelReason,
      labelDocumentId: shipment.labelDocumentId,
      manifestDocumentId: shipment.manifestDocumentId,
      lastSyncedAt: shipment.lastSyncedAt?.toISOString() ?? null,
      internalNote: shipment.internalNote,
      items: shipment.items.map((item) => ({
        id: item.id,
        orderItemId: item.orderItemId,
        qty: item.qty,
        sku: item.sku,
        productName: item.productName,
        variantName: item.variantName,
      })),
      events: shipment.events.map((event) => ({
        id: event.id,
        status: event.status as ShipmentStatus | null,
        providerStatus: event.providerStatus,
        providerStatusCode: event.providerStatusCode,
        description: event.description,
        location: event.location,
        source: event.source as ShipmentEventSource,
        occurredAt: event.occurredAt.toISOString(),
        isCustomerVisible: event.isCustomerVisible,
      })),
      openNdrs: shipment.ndrs.filter(
        (ndr) => ndr.status === 'OPEN' || ndr.status === 'ACTION_REQUESTED',
      ).length,
      version: shipment.version,
      createdAt: shipment.createdAt.toISOString(),
      // B4 (UX-46) - the courier's page staff gave for a hand-arranged parcel.
      trackingUrl: trackingUrlOf(shipment),
      // D10 - what staff can do to this parcel now, from the shipment table.
      allowedActions: shipmentAllowedActions(shipment),
    };
  },

  /**
   * The customer view, typed as the shared `ShipmentTrackingDto` (BC-34).
   *
   * What it leaves out is the point: our cost, the COD float, internal notes, any event an admin
   * marked not-customer-visible, and anything staff typed - the timeline says the same standard
   * words as the public page (`publicTimeline`). Staff tell an owner something on the order, in a
   * note marked for the customer, never on a parcel.
   */
  toCustomerDto(shipment: ShipmentWithDetail): ShipmentTrackingDto {
    return {
      shipmentNumber: shipment.shipmentNumber,
      status: shipment.status as ShipmentStatus,
      courierName: shipment.providerCourierName,
      awbNumber: shipment.awbNumber,
      estimatedDeliveryAt: shipment.estimatedDeliveryAt?.toISOString() ?? null,
      shippedAt: shipment.shippedAt?.toISOString() ?? null,
      deliveredAt: shipment.deliveredAt?.toISOString() ?? null,
      trackingUrl: trackingUrlOf(shipment),
      items: shipment.items.map((item) => ({
        qty: item.qty,
        sku: item.sku,
        productName: item.productName,
        variantName: item.variantName,
      })),
      timeline: publicTimeline(shipment.events),
    };
  },

  /**
   * Public AWB lookup (BC-47): the shared `PublicShipmentTrackingDto` - the parcel's progress and
   * nothing that identifies the buyer: no shipment or order number, no items, no address, no name,
   * no amount, and nothing staff typed (`publicTimeline`).
   */
  toPublicTrackingDto(shipment: ShipmentWithDetail, awbNumber: string): PublicShipmentTrackingDto {
    return {
      awbNumber: shipment.awbNumber ?? awbNumber,
      status: shipment.status as ShipmentStatus,
      courierName: shipment.providerCourierName,
      estimatedDeliveryAt: shipment.estimatedDeliveryAt?.toISOString() ?? null,
      deliveredAt: shipment.deliveredAt?.toISOString() ?? null,
      // B4 - the courier's page staff gave for a hand-arranged parcel, as its owner sees it.
      trackingUrl: trackingUrlOf(shipment),
      timeline: publicTimeline(shipment.events),
    };
  },

  /**
   * Anyone holding a tracking number: 404 for one we do not know. It is found typed in any case
   * and with spaces around it, as B4 stores a docket; one stored before B4 is found as it was
   * stored (`awbSpellings`). Of the parcels either spelling names, the newest answers.
   */
  async trackByAwb(awbNumber: string): Promise<PublicShipmentTrackingDto> {
    const shipment = await shipmentRepository.findByAwb(awbSpellings(awbNumber));
    if (!shipment) throw AppError.notFound('No shipment with that tracking number');

    return this.toPublicTrackingDto(shipment, awbNumber.trim());
  },

  /* ------------------------------------------------------------ reading */

  async getByNumber(shipmentNumber: string): Promise<ShipmentWithDetail> {
    const shipment = await shipmentRepository.findByNumber(shipmentNumber);
    if (!shipment) throw AppError.notFound('Shipment not found');
    return shipment;
  },

  listForOrder(orderId: string) {
    return shipmentRepository.listForOrder(orderId);
  },

  listForAdmin(query: Parameters<typeof shipmentRepository.listForAdmin>[0]) {
    return shipmentRepository.listForAdmin(query);
  },

  /**
   * What is still waiting to be shipped on this order.
   *
   * Derived every time rather than tracked in a column, because a counter that drifts is a counter
   * that eventually lets a customer be sent two of something. A-078 - units a live refund took off
   * the shipping (`withdrawn`: before a parcel carried them, or, A-043, paid back while on a parcel
   * that came back, was cancelled or was lost - `withdrawRefundedIn`) are not owed either. Pass the
   * transaction to read it under the order lock.
   */
  async remainingQuantities(
    order: Pick<OrderWithDetail, 'id' | 'items'>,
    tx: Prisma.TransactionClient = prisma,
  ) {
    const shipped = await shipmentRepository.forwardParcelledByOrderItem(order.id, tx);
    const withdrawn = await refundRepository.withdrawnByOrderItem(order.id, tx);

    return order.items.map((item) => {
      const already = shipped.get(item.id) ?? 0;
      const taken = withdrawn.get(item.id) ?? 0;
      // Cancelled units were never going to move, nor units refunds took off the shipping.
      const shippable = Math.max(item.qty - item.cancelledQty - taken, 0);

      return {
        orderItemId: item.id,
        sku: item.sku,
        productName: item.productName,
        variantName: item.variantName,
        ordered: item.qty,
        cancelled: item.cancelledQty,
        withdrawn: taken,
        shipped: already,
        remaining: Math.max(shippable - already, 0),
        weightGrams: item.weightGrams ?? 0,
        unitPricePaise: item.unitPricePaise,
        lineTotalPaise: item.lineTotalPaise,
        hsnCode: item.hsnCode,
        taxRateBp: item.taxRateBp,
        lineDiscountPaise: item.lineDiscountPaise,
      };
    });
  },

  /**
   * D10 - whether `create` would draft a parcel for this order now: it is in a status that ships
   * and some unit is still owed (`remainingQuantities`).
   */
  async canShip(order: Pick<OrderWithDetail, 'id' | 'status' | 'items'>): Promise<boolean> {
    if (!SHIPPABLE_ORDER_STATUSES.includes(order.status)) return false;
    return (await this.remainingQuantities(order)).some((entry) => entry.remaining > 0);
  },

  /* ----------------------------------------------------------- creation */

  /**
   * Creates a DRAFT shipment against an order.
   *
   * Nothing is sent to the courier here. A draft is a packing decision — which lines, which boxes,
   * which pickup point — and it stays entirely ours until somebody asks for an AWB. That separation
   * is what makes the provider call idempotent later: by then the shipment already has an identity.
   */
  async create(
    orderNumber: string,
    input: ShipmentCreateInput,
    actor: Actor,
  ): Promise<ShipmentWithDetail> {
    const order = await orderRepository.findByNumber(orderNumber);
    if (!order) throw AppError.notFound('Order not found');

    if (!SHIPPABLE_ORDER_STATUSES.includes(order.status)) {
      throw new AppError(
        422,
        'ORDER_NOT_SHIPPABLE',
        `An order in ${order.status} cannot be shipped`,
        { status: order.status },
      );
    }

    const remaining = await this.remainingQuantities(order);
    const byItem = new Map(remaining.map((entry) => [entry.orderItemId, entry]));

    // Omitting `items` means "everything still unfulfilled", which is the common case: one parcel,
    // the whole order, no line-picking.
    const requested =
      input.items ??
      remaining
        .filter((entry) => entry.remaining > 0)
        .map((entry) => ({ orderItemId: entry.orderItemId, qty: entry.remaining }));

    // Validate the whole request before writing anything: a half-accepted shipment is worse than a
    // rejected one. A refusal names the line the request sent (UX-58); derived lines are not sent.
    const at = (index: number, key: 'orderItemId' | 'qty') =>
      input.items ? { field: `items.${index}.${key}` } : {};
    const lines = requested.map((line, index) => {
      const entry = byItem.get(line.orderItemId);

      if (!entry) {
        throw new AppError(422, 'SHIPMENT_ITEM_INVALID', 'That line is not on this order', {
          orderItemId: line.orderItemId,
          ...at(index, 'orderItemId'),
        });
      }

      if (line.qty > entry.remaining) {
        throw new AppError(
          422,
          'SHIPMENT_OVER_QUANTITY',
          `Only ${entry.remaining} of ${entry.sku} is left to ship`,
          {
            orderItemId: line.orderItemId,
            requested: line.qty,
            remaining: entry.remaining,
            ...at(index, 'qty'),
          },
        );
      }

      return { line, entry, index };
    });

    if (lines.length === 0) {
      throw new AppError(422, 'SHIPMENT_EMPTY', 'There is nothing left on this order to ship');
    }

    // `manual: true` records a shipment somebody arranged by hand, so it must not be pushed to a
    // courier API even when one is configured.
    const provider = await providerGateway.resolve(
      input.manual ? HAND_ARRANGED_PROVIDER : (input.providerCode ?? null),
    );

    const pickup = input.pickupLocationCode
      ? await pickupLocationRepository.findByCode(input.pickupLocationCode)
      : await pickupLocationRepository.findDefault();

    if (!pickup) {
      throw new AppError(
        422,
        'PICKUP_LOCATION_MISSING',
        'No pickup location is configured to ship from',
        input.pickupLocationCode ? { field: 'pickupLocationCode' } : null,
      );
    }

    // Weight defaults to the sum of the line weights; an admin override wins because they are the
    // one holding the box.
    const derivedWeight = lines.reduce(
      (total: number, { line, entry }) => total + entry.weightGrams * line.qty,
      0,
    );

    const declaredValuePaise = lines.reduce(
      (total: number, { line, entry }) => total + entry.unitPricePaise * line.qty,
      0,
    );

    // COD is a payment attempt with provider 'COD', not a column on the order.
    const payments = await paymentRepository.forOrder(order.id);
    const isCod = payments.some((payment) => payment.provider === 'COD');

    const { number: shipmentNumber } = await fulfilmentNumberService.shipment();

    // B4 (UX-46) - a manual parcel booked in this same call (the schema allows it only for one).
    const booking =
      input.manual && input.awbNumber && input.courierName
        ? {
            awbNumber: input.awbNumber,
            courierName: input.courierName,
            trackingUrl: input.trackingUrl ?? null,
            field: 'awbNumber' as const,
          }
        : null;

    await runInTransaction(async (tx) => {
      // A-007 — the order lock first: two drafts at once cannot both decide they collect it all.
      await shipmentRepository.lockOrder(order.id, tx);

      // B4 - then, for a booking, the provider's lock (`assertAwbFreeIn`), BEFORE the parcel's row
      // is inserted: the insert's foreign-key check holds the provider row shared until the
      // commit, and two bookings that each held it shared would deadlock asking for it outright.
      if (booking) await shippingProviderRepository.lockByCodeIn(tx, provider.row.code);

      // A-042 - everything the draft depends on is decided again under that lock, from what the
      // order is now: a cancel or a return that landed since the reading above wins.
      const { status } = await orderRepository.paymentStateIn(tx, order.id);
      if (!SHIPPABLE_ORDER_STATUSES.includes(status)) {
        throw new AppError(422, 'ORDER_NOT_SHIPPABLE', `An order in ${status} cannot be shipped`, {
          status,
        });
      }

      // The quantities again, under the lock: a parcel or a refund (A-078) that took these units
      // since the check above wins, so two drafts or a draft and a refund never share a unit.
      const locked = new Map(
        (await this.remainingQuantities(order, tx)).map((entry) => [entry.orderItemId, entry]),
      );
      for (const { line, entry, index } of lines) {
        const left = locked.get(line.orderItemId)?.remaining ?? 0;
        if (line.qty > left) {
          throw new AppError(
            422,
            'SHIPMENT_OVER_QUANTITY',
            `Only ${left} of ${entry.sku} is left to ship`,
            {
              orderItemId: line.orderItemId,
              requested: line.qty,
              remaining: left,
              ...at(index, 'qty'),
            },
          );
        }
      }

      const created = await shipmentRepository.create(
        {
          shipmentNumber,
          order: { connect: { id: order.id } },
          direction: 'FORWARD',
          status: 'DRAFT',
          provider: { connect: { id: provider.row.id } },
          providerCode: provider.row.code,
          pickupLocation: { connect: { id: pickup.id } },
          isCod,
          // Decided by allocateCod below, against every parcel of the order.
          codAmountPaise: 0,
          weightGrams: input.package?.weightGrams ?? derivedWeight,
          lengthMm: input.package?.lengthMm ?? 0,
          widthMm: input.package?.widthMm ?? 0,
          heightMm: input.package?.heightMm ?? 0,
          packageCount: input.package?.packageCount ?? 1,
          packagingType: input.package?.packagingType ?? 'BOX',
          declaredValuePaise,
          internalNote: input.note ?? null,
          items: {
            create: lines.map(({ line, entry }) => ({
              orderItem: { connect: { id: line.orderItemId } },
              qty: line.qty,
              sku: entry.sku,
              productName: entry.productName,
              variantName: entry.variantName,
            })),
          },
        },
        tx,
      );

      await this.allocateCod(order.id, tx);

      await shipmentEventRepository.append(
        {
          shipmentId: created.id,
          status: 'DRAFT',
          description: `Shipment ${shipmentNumber} created with ${lines.length} line(s)`,
          source: actor.actorType === 'ADMIN' ? 'ADMIN' : 'SYSTEM',
          isCustomerVisible: false,
        },
        tx,
      );
      // A-128: the draft commits with its audit row, named for its number.
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'Shipment',
        entityId: created.id,
        entityLabel: shipmentNumber,
        actor,
        meta: { shipmentNumber, orderNumber, lines: lines.length },
      });

      // B4 (UX-46) - a manual parcel booked in the same call: packed and given its docket at once
      // (the moves the AWB route makes, in this transaction), unless another live parcel of the
      // courier carries that docket.
      if (booking) await this.bookManuallyIn(tx, created, booking, actor);

      // A-084 - the order follows its new parcel in the same transaction (A-085: drafting and
      // booking a parcel owes the customer no message; its handover to the courier does).
      await this.followParcelsIn(tx, order.id, actor, null);
    });

    logger.info({ shipmentNumber, orderNumber, provider: provider.row.code }, 'shipment drafted');

    return (await shipmentRepository.findByNumber(shipmentNumber))!;
  },

  /* ------------------------------------------------------ serviceability */

  /**
   * Which couriers will carry this, how fast and for how much.
   *
   * Read-only and uncommitted, so an admin can compare before choosing. The returned options are
   * ranked by the requested strategy rather than by whatever order the provider happened to use.
   */
  async serviceability(
    query: ServiceabilityQuery,
    context: { strategy?: string; orderNumber?: string } = {},
  ): Promise<CourierOptionDto[]> {
    const { row } = await providerGateway.assertCapability(null, 'supportsServiceability');

    const pickup = query.pickupLocationCode
      ? await pickupLocationRepository.findByCode(query.pickupLocationCode)
      : await pickupLocationRepository.findDefault();

    if (!pickup) {
      throw new AppError(
        422,
        'PICKUP_LOCATION_MISSING',
        'No pickup location is configured to quote from',
        query.pickupLocationCode ? { field: 'pickupLocationCode' } : null,
      );
    }

    // Either the caller supplies the destination, or it is taken from the order being fulfilled.
    let deliveryPincode = query.deliveryPincode ?? null;
    let weightGrams = query.weightGrams ?? null;
    let declaredValuePaise = query.declaredValuePaise ?? null;

    if (context.orderNumber) {
      const order = await orderRepository.findByNumber(context.orderNumber);
      if (!order) throw AppError.notFound('Order not found');

      const address =
        order.addresses.find((entry) => entry.type === 'SHIPPING') ??
        order.addresses.find((entry) => entry.type === 'BILLING');

      deliveryPincode ??= address?.pincode ?? null;
      declaredValuePaise ??= order.grandTotalPaise;

      if (weightGrams === null) {
        const remaining = await this.remainingQuantities(order);
        weightGrams = remaining.reduce(
          (total, entry) => total + entry.weightGrams * entry.remaining,
          0,
        );
      }
    }

    if (!deliveryPincode) {
      throw new AppError(
        422,
        'SERVICEABILITY_DESTINATION_MISSING',
        'A delivery pincode is required to quote a courier',
        { field: 'deliveryPincode' },
      );
    }

    const { driver } = await providerGateway.resolve(row.code);

    const options = await driver
      .serviceability({
        pickupPincode: pickup.pincode,
        deliveryPincode,
        // A courier will not quote for a zero-weight parcel; 500g is the minimum we book.
        weightGrams: Math.max(weightGrams ?? 0, 500),
        isCod: query.cod ?? false,
        declaredValuePaise: declaredValuePaise ?? 0,
        ...(query.isReturn === undefined ? {} : { isReturn: query.isReturn }),
      })
      .catch((error: unknown) => {
        // A quote failing must not look like a server bug: it is a courier being unhelpful.
        logger.warn({ provider: row.code }, 'serviceability lookup failed');
        throw error;
      });

    return rankCouriers(options, context.strategy ?? 'LOWEST_COST');
  },

  /* ----------------------------------------------- pushing to the courier */

  /**
   * Registers the shipment with the courier and gets an AWB.
   *
   * This is the first externally visible act, so it goes through the operation journal. If the
   * courier times out we do NOT retry into a second parcel — the shipment is left for
   * reconciliation, which can ask the courier what actually happened.
   */
  async assignAwb(
    shipmentNumber: string,
    input: AssignAwbBody,
    actor: Actor,
  ): Promise<ShipmentWithDetail> {
    const shipment = await this.getByNumber(shipmentNumber);

    if (shipment.awbNumber) {
      // Already done: the same answer again is the correct idempotent reply. Another number is not
      // a retry, and silently keeping the old one would leave staff believing they corrected it.
      if (!input.manualAwb || input.manualAwb === shipment.awbNumber) return shipment;
      throw new AppError(
        409,
        'AWB_ALREADY_ASSIGNED',
        `Shipment ${shipmentNumber} already has tracking number ${shipment.awbNumber}`,
        { field: 'manualAwb', shipmentNumber, awbNumber: shipment.awbNumber },
      );
    }

    /**
     * Asking for an AWB says the parcel is packed, so a DRAFT is promoted to READY first.
     *
     * Without this `assertTransition` refuses DRAFT -> AWB_ASSIGNED and no shipment, on any
     * provider, can ever leave the building.
     */
    if (shipment.status === 'DRAFT') {
      await this.move(shipment, 'READY', {
        actor,
        event: { description: 'Packed and ready for the courier', isCustomerVisible: false },
      });
    }

    // A-007 — the first parcel handed to a courier collects whatever is still due, decided before
    // the courier (or the docket) is told an amount.
    await this.reallocateCod(shipment.orderId, shipment.id);

    const readied = await this.getByNumber(shipmentNumber);
    assertTransition(shipmentNumber, readied.status as ShipmentStatus, 'AWB_ASSIGNED');

    /**
     * A docket number somebody wrote down.
     *
     * Furniture often moves on our own truck or with a local transporter booked by phone, and
     * `ManualShippingDriver` has no `assignAwb` to call. Without this branch a manual shipment
     * reaches READY and can then only be CANCELLED — it could never be dispatched at all.
     */
    if (input.manualAwb) {
      const docket = {
        awbNumber: input.manualAwb,
        courierName: input.manualCourierName ?? null,
        trackingUrl: null,
      };
      return this.move(readied, 'AWB_ASSIGNED', {
        ...this.manualBooking(docket, actor),
        // B4 - refused while another live parcel of the courier carries the docket.
        guard: (tx) => this.assertAwbFreeIn(tx, readied, { ...docket, field: 'manualAwb' }),
        // A-041 - one docket per parcel: a second one typed at once is a conflict, not a rewrite.
        expect: { awbNumber: null },
        docketField: 'manualAwb',
        dispatching: true,
      });
    }

    const order = await orderRepository.findById(shipment.orderId);
    if (!order) throw AppError.notFound('Order not found');

    const { row } = await providerGateway.assertCapability(
      shipment.providerCode,
      'supportsForwardShipment',
    );

    // Step one: make sure the courier knows about the order at all.
    let providerOrderId = shipment.providerOrderId;
    let providerShipmentId = shipment.providerShipmentId;

    if (!providerShipmentId) {
      // `readied`, read after the COD was decided: the courier is told the amount it collects.
      const payload = await this.buildProviderOrder(readied, order);

      const created = await providerGateway.run(
        {
          providerCode: row.code,
          providerId: row.id,
          operation: 'createOrder',
          entityType: 'Shipment',
          entityId: shipment.id,
        },
        (driver) => driver.createOrder(payload),
      );

      providerOrderId = created.providerOrderId;
      providerShipmentId = created.providerShipmentId;

      // The courier's references only: the parcel is READY already, and stays where it is.
      await shipmentRepository.update(shipment.id, {
        providerOrderId,
        providerShipmentId,
        providerCreatedAt: new Date(),
      });

      await shipmentEventRepository.append({
        shipmentId: shipment.id,
        status: 'READY',
        description: `Registered with ${row.name}`,
        source: 'SYSTEM',
        isCustomerVisible: false,
      });
    }

    if (!providerShipmentId) {
      throw new AppError(
        502,
        'SHIPPING_PROVIDER_ERROR',
        'The courier accepted the order but returned no shipment id',
      );
    }

    // Step two: the AWB itself.
    const awb = await providerGateway.run(
      {
        providerCode: row.code,
        providerId: row.id,
        operation: 'assignAwb',
        entityType: 'Shipment',
        entityId: shipment.id,
        ...(input.courierId ? { salt: input.courierId } : {}),
      },
      (driver) =>
        driver.assignAwb({
          providerShipmentId,
          providerOrderId: providerOrderId ?? shipment.shipmentNumber,
          courierId: input.courierId ?? null,
          isReturn: shipment.direction === 'REVERSE',
        }),
    );

    return this.move(readied, 'AWB_ASSIGNED', {
      actor,
      data: {
        awbNumber: awb.awbNumber,
        providerCourierId: awb.courierId,
        providerCourierName: awb.courierName,
        shippingCostPaise: awb.chargePaise,
        estimatedDeliveryAt: awb.estimatedDeliveryAt ? new Date(awb.estimatedDeliveryAt) : null,
        providerUpdatedAt: new Date(),
      },
      audit: { awbNumber: awb.awbNumber, courierName: awb.courierName },
      event: {
        description: `AWB ${awb.awbNumber} assigned to ${awb.courierName ?? 'courier'}`,
        isCustomerVisible: true,
      },
      expect: { awbNumber: null },
      dispatching: true,
    });
  },

  /**
   * Books the courier's pickup. A-041 - a hand-arranged parcel with its docket records the day by
   * hand (`pickupReference`; no courier API to ask), and booking again from PICKUP_SCHEDULED moves
   * the day: the new day and token are written, with their timeline entry and audit row.
   */
  async schedulePickup(
    shipmentNumber: string,
    input: SchedulePickupInput,
    actor: Actor,
  ): Promise<ShipmentWithDetail> {
    const shipment = await this.getByNumber(shipmentNumber);
    assertTransition(shipmentNumber, shipment.status as ShipmentStatus, 'PICKUP_SCHEDULED');

    const reference = pickupReference(shipment);
    if (!reference) {
      throw new AppError(
        422,
        'SHIPMENT_NOT_REGISTERED',
        'Assign an AWB before scheduling a pickup',
      );
    }

    const { row } = await providerGateway.resolve(shipment.providerCode);

    const pickup = await providerGateway.run(
      {
        providerCode: row.code,
        providerId: row.id,
        operation: 'schedulePickup',
        entityType: 'Shipment',
        entityId: shipment.id,
        // The pickup DAY, as India names it (S4).
        ...(input.pickupDate ? { salt: istDateString(input.pickupDate) } : {}),
      },
      (driver) => driver.schedulePickup(reference, input.pickupDate ?? undefined),
    );

    const pickupScheduledAt = pickup.scheduledAt ? new Date(pickup.scheduledAt) : new Date();
    return this.move(shipment, 'PICKUP_SCHEDULED', {
      actor,
      data: { pickupScheduledAt, pickupTokenNumber: pickup.tokenNumber },
      audit: {
        pickupScheduledAt: pickupScheduledAt.toISOString(),
        pickupTokenNumber: pickup.tokenNumber,
      },
      event: {
        description: pickup.tokenNumber
          ? `Pickup scheduled (token ${pickup.tokenNumber})`
          : 'Pickup scheduled',
        isCustomerVisible: true,
      },
    });
  },

  /* ------------------------------------------------------- cancellation */

  /**
   * Cancels a shipment.
   *
   * Before pickup this is ours to decide. After pickup the courier owns the parcel, so the best we
   * can do is ASK — the shipment goes to CANCELLATION_REQUESTED and waits for the courier to agree
   * or for the parcel to come back as an RTO. Pretending otherwise would tell a customer their
   * order is cancelled while a lorry is still carrying it to them.
   */
  async cancel(
    shipmentNumber: string,
    input: ShipmentCancelInput,
    actor: Actor,
  ): Promise<ShipmentWithDetail> {
    const shipment = await this.getByNumber(shipmentNumber);
    const status = shipment.status as ShipmentStatus;

    if (status === 'CANCELLED') return shipment;

    if (NOT_CANCELLABLE_STATUSES.includes(status)) {
      throw new AppError(
        422,
        'SHIPMENT_NOT_CANCELLABLE',
        'A delivered shipment cannot be cancelled — raise a return instead',
      );
    }

    const target = cancelTargetFor(status);
    const alreadyCollected = target === 'CANCELLATION_REQUESTED';

    assertTransition(shipmentNumber, status, target);

    let providerMessage: string | null = null;

    if (shipment.providerShipmentId || shipment.awbNumber) {
      const { row } = await providerGateway.resolve(shipment.providerCode);

      if ((await providerGateway.capabilities(row.code)).supportsCancellation) {
        const result = await providerGateway.run(
          {
            providerCode: row.code,
            providerId: row.id,
            operation: 'cancelShipment',
            entityType: 'Shipment',
            entityId: shipment.id,
          },
          (driver) =>
            driver.cancelShipment({
              providerOrderId: shipment.providerOrderId,
              providerShipmentId: shipment.providerShipmentId,
              awbNumber: shipment.awbNumber,
            }),
          // Cancelling twice is harmless, unlike creating twice.
          { onDuplicate: 'proceed' },
        );

        providerMessage = result.message;
        if (!result.cancelled && !alreadyCollected) {
          throw new AppError(
            422,
            'SHIPMENT_NOT_CANCELLABLE',
            result.message ?? 'The courier refused to cancel this shipment',
          );
        }
      }
    }

    // A-007 - the move reallocates in its own transaction: a cancelled parcel's COD moves to an
    // open parcel. A-041 - on the status the parcel was read in, so a cancel that waited on the
    // courier cannot overwrite a pickup that landed meanwhile.
    return this.move(shipment, target, {
      actor,
      data: { cancelReason: input.reason },
      audit: { cancelReason: input.reason },
      event: {
        description:
          target === 'CANCELLED'
            ? `Shipment cancelled: ${input.reason}`
            : `Cancellation requested with the courier: ${input.reason}${providerMessage ? ` (${providerMessage})` : ''}`,
        isCustomerVisible: true,
      },
    });
  },

  /* ---------------------------------------------- a docket booked by hand */

  /** B4 - the AWB_ASSIGNED move of a docket somebody arranged by hand (both dialogs). */
  manualBooking(docket: ManualDocket, actor: Actor): ShipmentMove {
    return {
      actor,
      data: {
        awbNumber: docket.awbNumber,
        providerCourierName: docket.courierName,
        providerUpdatedAt: new Date(),
        ...(docket.trackingUrl
          ? {
              providerMetadataJson: shipmentMetadata.serialize({ trackingUrl: docket.trackingUrl }),
            }
          : {}),
      },
      audit: {
        awbNumber: docket.awbNumber,
        courierName: docket.courierName,
        ...(docket.trackingUrl ? { trackingUrl: docket.trackingUrl } : {}),
      },
      event: {
        description: `AWB ${docket.awbNumber} recorded for ${docket.courierName ?? 'manual dispatch'}`,
        isCustomerVisible: true,
      },
    };
  },

  /**
   * B4 (UX-46) - books a DRAFT manual parcel inside the caller's transaction, which holds the
   * order's lock: the docket checked free, then DRAFT -> READY -> AWB_ASSIGNED through `moveIn`
   * (each with its timeline entry and audit row), the parcel handed over collecting whatever is
   * still due on delivery (A-007) - all of it with the draft, or none of it.
   */
  async bookManuallyIn(
    tx: Prisma.TransactionClient,
    parcel: ShipmentWithDetail,
    docket: ManualDocket & { courierName: string; field: 'awbNumber' | 'manualAwb' },
    actor: Actor,
  ): Promise<void> {
    await this.assertAwbFreeIn(tx, parcel, docket);

    const packed = await this.moveIn(tx, parcel, 'READY', {
      actor,
      event: { description: 'Packed and ready for the courier', isCustomerVisible: false },
    });
    const booked =
      packed &&
      (await this.moveIn(tx, { ...parcel, status: 'READY' }, 'AWB_ASSIGNED', {
        ...this.manualBooking(docket, actor),
      }));
    // The parcel was drafted in this very transaction: nobody else can have moved it.
    if (!booked) throw AppError.internal('A parcel drafted in this transaction moved under it');

    await this.allocateCod(parcel.orderId, tx, parcel.id);
  },

  /**
   * B4 - refuses a docket another live parcel of the same courier carries: 409 AWB_TAKEN naming
   * that parcel and its order, `field` the request field that carried it. Under the provider's
   * lock, taken after the order's (which the caller holds): every manual docket write queues on
   * it, so of two parcels booking one docket at once the second sees the first.
   */
  async assertAwbFreeIn(
    tx: Prisma.TransactionClient,
    parcel: { id: string; providerCode: string },
    docket: { awbNumber: string; courierName: string | null; field: 'awbNumber' | 'manualAwb' },
  ): Promise<void> {
    // A docket is the courier's: without a courier there is nothing to compare it with.
    if (!docket.courierName) return;

    await shippingProviderRepository.lockByCodeIn(tx, parcel.providerCode);
    const holder = await shipmentRepository.awbHolderIn(tx, {
      providerCode: parcel.providerCode,
      courierName: docket.courierName,
      awbNumber: docket.awbNumber,
      exceptId: parcel.id,
    });
    if (!holder) return;

    // Read outside this transaction: the holder committed, and its order before it.
    const orderNumber = (await orderRepository.numbersFor([holder.orderId])).get(holder.orderId);
    throw new AppError(
      409,
      'AWB_TAKEN',
      `AWB ${docket.awbNumber} of ${docket.courierName} is already on shipment ${holder.shipmentNumber}`,
      {
        field: docket.field,
        awbNumber: docket.awbNumber,
        courierName: docket.courierName,
        shipmentNumber: holder.shipmentNumber,
        orderNumber: orderNumber ?? null,
      },
    );
  },

  /* ------------------------------------------------------ the one writer */

  /**
   * The one writer of a parcel's status (A-041, S1): a compare-and-set on the status the move was
   * decided from, in ONE transaction that takes the order's row first (A-007: every change to an
   * order's parcels queues on it) and writes, with the status, its timeline entry, its audit row
   * (UX-45), its delivery problem, the cash-on-delivery allocation and the order that follows its
   * parcels (A-084: the parcel and its order never disagree, whatever fails). A move that lost a
   * race wrote nothing: staff get 409 SHIPMENT_CHANGED with what the parcel is now; a courier
   * update reads it again and makes the move only if it still can. Asking for the status it
   * already has moves no parcel, but the order still follows its parcels (a repeat repairs).
   * A-041 - a move that carries data (a docket, a pickup day) is written even on the status the
   * parcel has, by compare-and-set on it; and a lost race is answered with the parcel only when it
   * holds what this move wanted: another docket is 409 AWB_ALREADY_ASSIGNED.
   */
  async move(
    shipment: ShipmentWithDetail,
    to: ShipmentStatus,
    move: ShipmentMove,
  ): Promise<ShipmentWithDetail> {
    // Already there with nothing to write: no parcel moves, but the order still follows its parcels.
    if (shipment.status === to && !carriesData(move)) {
      await this.syncOrderStatus(shipment.orderId, move.actor);
      return this.getByNumber(shipment.shipmentNumber);
    }

    let current = shipment;

    for (let attempt = 1; ; attempt += 1) {
      const from = current.status as ShipmentStatus;
      assertTransition(current.shipmentNumber, from, to);

      const parcel = current;
      const won = await runInTransaction(async (tx) => {
        await shipmentRepository.lockOrder(parcel.orderId, tx);
        if (move.guard) await move.guard(tx);
        const step = await this.moveIn(tx, parcel, to, move);
        if (!step) return false;
        await this.allocateCod(parcel.orderId, tx, move.dispatching ? parcel.id : null);
        await this.followParcelsIn(tx, parcel.orderId, move.actor, step);
        return true;
      });
      if (won) break;

      const actual = await this.getByNumber(current.shipmentNumber);
      // Somebody made this very move first: that is the answer, not a conflict - when the parcel
      // holds what this move wanted (A-041). Another docket, day or reason is a conflict.
      if (actual.status === to) {
        if (storedAsWanted(actual, move.data)) return actual;
        const docket = move.data?.awbNumber;
        if (typeof docket === 'string' && actual.awbNumber !== docket) {
          throw new AppError(
            409,
            'AWB_ALREADY_ASSIGNED',
            `Shipment ${actual.shipmentNumber} already has tracking number ${actual.awbNumber}`,
            {
              ...(move.docketField ? { field: move.docketField } : {}),
              shipmentNumber: actual.shipmentNumber,
              awbNumber: actual.awbNumber,
            },
          );
        }
        throw new AppError(
          409,
          'SHIPMENT_CHANGED',
          `Shipment ${current.shipmentNumber} changed while you were working on it — reload and try again`,
          { shipmentNumber: current.shipmentNumber, from, to, actual: actual.status },
        );
      }

      const reevaluate = move.onLostRace === 'reevaluate' && attempt < 3;
      if (reevaluate && canTransition(actual.status as ShipmentStatus, to)) {
        current = actual;
        continue;
      }
      if (reevaluate) {
        logger.warn(
          { shipmentNumber: actual.shipmentNumber, from: actual.status, to },
          'courier status ignored: the parcel moved on meanwhile',
        );
        return actual;
      }

      throw new AppError(
        409,
        'SHIPMENT_CHANGED',
        `Shipment ${current.shipmentNumber} changed while you were working on it — reload and try again`,
        { shipmentNumber: current.shipmentNumber, from, to, actual: actual.status },
      );
    }

    return this.getByNumber(current.shipmentNumber);
  },

  /**
   * The parcel's half of a move, inside the caller's transaction: the step it made (A-085: with
   * its timeline entry), or null when the parcel no longer had the status `shipment` was read in,
   * and then nothing is written.
   */
  async moveIn(
    tx: Prisma.TransactionClient,
    shipment: ShipmentWithDetail,
    to: ShipmentStatus,
    move: ShipmentMove,
  ): Promise<ParcelStep | null> {
    const from = shipment.status as ShipmentStatus;
    // A-090 - a step is dated when it happened: a manual step's staff-entered moment, or now.
    const at = move.occurredAt ?? clock.now();
    // A-041 - a move on the status the parcel has writes its data only: no step to date or count.
    const stepping = from !== to;

    const moved = await shipmentRepository.transitionStatus(
      shipment.id,
      from,
      {
        ...move.data,
        ...(stepping && to === 'PICKED_UP' && !shipment.shippedAt ? { shippedAt: at } : {}),
        ...(stepping && to === 'DELIVERED' ? { deliveredAt: at } : {}),
        ...(stepping && to === 'CANCELLED' ? { cancelledAt: at } : {}),
        status: to,
      },
      tx,
      move.expect,
    );
    if (!moved) return null;

    const entry = await shipmentEventRepository.createIn(tx, {
      shipmentId: shipment.id,
      status: to,
      description: move.event.description,
      location: move.event.location ?? null,
      providerStatus: move.event.providerStatus ?? null,
      providerStatusCode: move.event.providerStatusCode ?? null,
      source: move.event.source ?? (move.actor.actorType === 'ADMIN' ? 'ADMIN' : 'SYSTEM'),
      occurredAt: at,
      isCustomerVisible: move.event.isCustomerVisible,
    });

    // An undelivered parcel is a customer problem that needs a decision: one open NDR per parcel,
    // however many attempts fail.
    if (stepping && to === 'UNDELIVERED') {
      const open = await ndrRepository.openFor(shipment.id, tx);
      if (open) {
        await ndrRepository.update(open.id, { attemptCount: { increment: 1 } }, tx);
      } else {
        await ndrRepository.create(
          {
            shipmentId: shipment.id,
            reason: move.ndrReason ?? 'Delivery attempt failed',
            status: 'OPEN',
            attemptCount: 1,
          },
          tx,
        );
      }
    }

    // A-088 - a parcel at its end has no delivery problem left to decide: delivered after all, or
    // closed with it (back with us, cancelled, lost), each with its audit row.
    if (isTerminal(to)) {
      await ndrSettlementService.settleIn(
        tx,
        {
          id: shipment.id,
          status: to,
          shipmentNumber: shipment.shipmentNumber,
          orderId: shipment.orderId,
        },
        move.actor,
      );
    }

    // A-043 - goods a live refund already paid back stay off the shipping when their parcel came
    // back, was cancelled or was lost: never owed again, whatever parcel goes next.
    if (stepping && isVoid(to) && shipment.direction === 'FORWARD') {
      await this.withdrawRefundedIn(tx, shipment);
    }

    await auditService.recordStatusChangeIn(tx, {
      entity: 'Shipment',
      entityId: shipment.id,
      entityLabel: shipment.shipmentNumber,
      from,
      to,
      actor: move.actor,
      ...(move.audit ? { after: move.audit } : {}),
      meta: { shipmentNumber: shipment.shipmentNumber, orderId: shipment.orderId },
      ...(WARNING_MOVES.includes(to) ? { severity: 'WARNING' as const } : {}),
    });
    return { shipmentId: shipment.id, to, eventId: entry.id };
  },

  /* -------------------------------------------------- derived order state */

  /**
   * A-043 - the move that voids a forward parcel (back with us, cancelled, lost) takes off the
   * shipping, in its own transaction, the units it carried that live refunds already paid back:
   * per line, the refunded units no live or delivered forward parcel still carries (a refund reads
   * as covering what reached, or is reaching, the customer first), up to the units this parcel
   * carried. Kept as the refunds' `withdrawnQty`, so a replacement parcel never makes them owed
   * again; a refund that fails or is cancelled stops being live and gives them back.
   */
  async withdrawRefundedIn(
    tx: Prisma.TransactionClient,
    parcel: ShipmentWithDetail,
  ): Promise<void> {
    const refunds = await refundRepository.liveRefundUnitsByOrderItem(parcel.orderId, tx);
    if (refunds.size === 0) return;
    const parcelled = await shipmentRepository.forwardParcelledByOrderItem(parcel.orderId, tx);

    const carried = new Map<string, number>();
    for (const item of parcel.items) {
      carried.set(item.orderItemId, (carried.get(item.orderItemId) ?? 0) + item.qty);
    }

    let returned: string[] | null = null;
    for (const [orderItemId, units] of carried) {
      const live = refunds.get(orderItemId);
      if (!live) continue;
      const uncovered = live.refunded - live.withdrawn - (parcelled.get(orderItemId) ?? 0);
      const taken = Math.min(units, uncovered);
      if (taken <= 0) continue;
      // A return's refund is for goods that came back to us, never for this parcel's.
      returned ??= await returnRepository.refundIdsForOrder(parcel.orderId, tx);
      await refundRepository.withdrawUnitsIn(tx, {
        orderId: parcel.orderId,
        orderItemId,
        units: taken,
        exceptRefundIds: returned,
      });
    }
  },

  /**
   * A-007 — writes `planCod` for every forward parcel of a COD order. The caller holds the order
   * lock (`shipmentRepository.lockOrder`), taken before it changed any parcel, so the decision and
   * the change it follows commit together.
   */
  async allocateCod(
    orderId: string,
    tx: Prisma.TransactionClient,
    dispatchingId: string | null = null,
  ): Promise<void> {
    const facts = await shipmentRepository.codFacts(orderId, tx);
    if (!facts.isCod) return;

    const plan = planCod(facts.duePaise, facts.parcels, dispatchingId);
    for (const parcel of facts.parcels) {
      const amount = plan.get(parcel.id) ?? parcel.codAmountPaise;
      if (amount !== parcel.codAmountPaise) {
        await shipmentRepository.setCodAmount(parcel.id, amount, tx);
      }
    }
  },

  /** A-007 — the same decision in its own transaction, after a change made elsewhere. */
  async reallocateCod(orderId: string, dispatchingId: string | null = null): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await shipmentRepository.lockOrder(orderId, tx);
      await this.allocateCod(orderId, tx, dispatchingId);
    });
  },

  /**
   * Recomputes the ORDER's status from its shipments, in one transaction under the order lock.
   *
   * The order is a summary of its parcels, so it is always derived and never set directly — which
   * is what keeps "delivered" honest when one of three boxes is still in transit. A parcel move
   * does this inside its own transaction (`move`); this is the same work for a change made
   * elsewhere (a refund that took units off the shipping) and for a repeat that moved no parcel,
   * which repairs an order left behind. Idempotent: nothing to change writes nothing.
   */
  async syncOrderStatus(orderId: string, actor: Actor): Promise<void> {
    await runInTransaction(async (tx) => {
      await shipmentRepository.lockOrder(orderId, tx);
      // A-007 — a courier update or a manual move may have voided the parcel carrying the COD.
      await this.allocateCod(orderId, tx);
      await this.followParcelsIn(tx, orderId, actor, null);
    });
  },

  /**
   * A-084 - the order follows its parcels inside the caller's transaction, which holds the order
   * lock (taken first): the lines' fulfilled quantities and the fulfilment status, then the order
   * status derived from the parcels (`deriveOrderStatus`). A-085 - what the customer is owed is
   * written with it (`noticesFor`): `step` is the parcel's step the caller made, null for a repair
   * that moved no parcel.
   */
  async followParcelsIn(
    tx: OutboxTx,
    orderId: string,
    actor: Actor,
    step: ParcelStep | null,
  ): Promise<void> {
    const order = await orderRepository.findById(orderId, tx);
    if (!order) return;

    const shipments = await shipmentRepository.listForOrder(orderId, tx);
    if (shipments.length === 0) return;

    // Fulfilment is written first: it is a fact about goods, independent of whether the order's
    // own status is allowed to move.
    await this.syncFulfillmentIn(tx, order, shipments);

    // An order with a return under way is its returns' to move (`return.service`): its forward
    // parcels say nothing new about it, so a refund booked for one return never takes it out of
    // RETURN_REQUESTED while another is still open.
    if (RETURN_HELD_STATUSES.includes(order.status as OrderStatus)) return;

    const remaining = await this.remainingQuantities(order, tx);
    const allItemsShipped = remaining.every((entry) => entry.remaining === 0);

    const derived = deriveOrderStatus(
      shipments.map((shipment) => ({ status: shipment.status, direction: shipment.direction })),
      allItemsShipped,
    );

    const before = order.status as OrderStatus;
    let after = before;
    // Read before the move writes its own history row (A-205).
    const deliveredBefore =
      derived === 'DELIVERED' && before !== 'DELIVERED'
        ? await orderRepository.hasReachedStatus(orderId, 'DELIVERED', tx)
        : false;
    // A REVERSE-only situation, or a refund already in flight, must not drag the order backwards.
    if (
      derived &&
      derived !== before &&
      orderStateMachine.canTransition(before as never, derived as never)
    ) {
      const moved = await orderStateMachine.moveIn(tx, order, derived, {
        note: 'Derived from shipment progress',
        actorType: actor.actorType,
        actorId: actor.actorId ?? null,
        actorName: actor.actorName ?? null,
        actorEmail: actor.actorEmail ?? null,
        request: actor.request ?? null,
        isCustomerVisible: true,
        // A-200 - the shop's own words, whoever moved the parcel.
        noteIsCustomerVisible: true,
        followsParcels: true,
      });
      if (moved) {
        logger.info({ orderId, from: before, to: derived }, 'order status changed');
        after = derived;
      }
    }

    const notices = noticesFor({ orderId, before, after, shipments, step, deliveredBefore });
    if (notices.length === 0) return;

    const named = parcelToName(shipments, step?.shipmentId ?? null);
    for (const notice of notices) {
      await outbox.enqueue(tx, {
        topic: 'notification.order',
        aggregateType: 'Order',
        aggregateId: orderId,
        payload: {
          event: notice.event,
          orderId,
          shipmentId: named?.id ?? null,
          context: {
            trackingNumber: named?.awbNumber ?? 'not yet allocated',
            courierName: named?.providerCourierName ?? 'our courier',
          },
        },
        dedupeKey: notice.key,
      });
    }
  },

  /**
   * Recomputes `Order.fulfillmentStatus` and each line's `fulfilledQty` from the shipments, in its
   * own transaction under the order lock (`syncFulfillmentIn`).
   */
  async syncFulfillment(orderId: string): Promise<void> {
    await prisma.$transaction(async (tx) => {
      // The order row first, like every transaction that changes this order's parcels (A-007),
      // so this one and a shipment create can never hold each other's rows.
      await shipmentRepository.lockOrder(orderId, tx);
      const order = await orderRepository.findById(orderId, tx);
      if (!order) return;
      await this.syncFulfillmentIn(tx, order, await shipmentRepository.listForOrder(orderId, tx));
    });
  },

  /**
   * Both were declared in Prompt 9A and read by the order DTOs, but nothing ever wrote them. They
   * are derived here for the same reason the order status is: a counter that is incremented as
   * events arrive drifts the first time an event is replayed or a shipment is cancelled. The
   * caller holds the order lock.
   */
  async syncFulfillmentIn(
    tx: Prisma.TransactionClient,
    order: OrderWithDetail,
    shipments: ShipmentWithDetail[],
  ): Promise<void> {
    const fulfilledByItem = deriveFulfilledQuantities(shipments);
    // A-078 - units a live refund took off the shipping were never going to be dispatched.
    const withdrawn = await refundRepository.withdrawnByOrderItem(order.id, tx);

    const shippableByItem = new Map(
      order.items.map((item) => [
        item.id,
        Math.max(item.qty - item.cancelledQty - (withdrawn.get(item.id) ?? 0), 0),
      ]),
    );

    const fulfillmentStatus = deriveFulfillmentStatus(
      shippableByItem,
      fulfilledByItem,
      order.status,
    );

    for (const item of order.items) {
      const shippable = shippableByItem.get(item.id) ?? 0;
      const qty = Math.min(fulfilledByItem.get(item.id) ?? 0, shippable);

      if (qty === item.fulfilledQty) continue;

      await tx.orderItem.update({ where: { id: item.id }, data: { fulfilledQty: qty } });
    }

    if (fulfillmentStatus !== order.fulfillmentStatus) {
      await tx.order.update({
        where: { id: order.id },
        data: { fulfillmentStatus, version: { increment: 1 } },
      });
    }
  },

  /* ---------------------------------------------------------- internals */

  /** Translates our frozen order snapshot into the provider's create-order shape. */
  async buildProviderOrder(
    shipment: ShipmentWithDetail,
    order: OrderWithDetail,
  ): Promise<CreateShipmentOrderInput> {
    const billing = order.addresses.find((address) => address.type === 'BILLING');
    const shippingAddress = order.addresses.find((address) => address.type === 'SHIPPING');
    const primary = shippingAddress ?? billing;

    if (!primary) {
      throw new AppError(422, 'ORDER_ADDRESS_MISSING', 'This order has no address to ship to');
    }

    const pickup = shipment.pickupLocationId
      ? await pickupLocationRepository.findById(shipment.pickupLocationId)
      : null;

    const itemsById = new Map(order.items.map((item) => [item.id, item]));

    const lines = shipment.items.map((line) => {
      const source = itemsById.get(line.orderItemId);

      return {
        sku: line.sku,
        name: line.productName,
        qty: line.qty,
        unitPricePaise: source?.unitPricePaise ?? 0,
        hsnCode: source?.hsnCode ?? null,
        taxRateBp: source?.taxRateBp ?? 0,
        // Per-unit share of the line discount, so the provider's subtotal reconciles.
        discountPaise:
          source && source.qty > 0
            ? Math.round((source.lineDiscountPaise / source.qty) * line.qty)
            : 0,
      };
    });

    const subTotalPaise = lines.reduce(
      (total, line) => total + line.unitPricePaise * line.qty - (line.discountPaise ?? 0),
      0,
    );

    const email = order.guestEmail ?? null;

    return {
      // OUR reference. The provider's own id comes back on the response.
      referenceNumber: shipment.shipmentNumber,
      orderedAt: order.placedAt ?? order.createdAt,
      pickupLocationName: pickup?.providerLocationId ?? pickup?.name ?? null,
      billing: toProviderAddress(billing ?? primary, email),
      shipping: shippingAddress ? toProviderAddress(shippingAddress, email) : null,
      lines,
      parcel: {
        weightGrams: shipment.weightGrams,
        lengthMm: shipment.lengthMm,
        widthMm: shipment.widthMm,
        heightMm: shipment.heightMm,
        packageCount: shipment.packageCount,
        declaredValuePaise: shipment.declaredValuePaise,
      },
      isCod: shipment.isCod,
      codAmountPaise: shipment.codAmountPaise,
      subTotalPaise,
      isReturn: shipment.direction === 'REVERSE',
    };
  },
};

/**
 * Ranks courier quotes by the chosen policy.
 *
 * The provider's own ordering is not trustworthy as a business decision — it reflects their
 * commercial preferences, not ours. `isRecommended` is set here so the admin UI can explain WHY a
 * courier is suggested rather than just presenting a list.
 */
export function rankCouriers(options: CourierOptionDto[], strategy: string): CourierOptionDto[] {
  if (options.length === 0) return options;

  const sorted = [...options];

  // A courier that will not commit to a date is not "instant" — it sorts last on speed.
  const days = (option: CourierOptionDto): number => option.estimatedDeliveryDays ?? 9_999;

  switch (strategy) {
    case 'FASTEST':
      sorted.sort((a, b) => days(a) - days(b) || a.chargePaise - b.chargePaise);
      break;
    case 'COD_COMPATIBLE':
      sorted.sort(
        (a, b) => Number(b.codAvailable) - Number(a.codAvailable) || a.chargePaise - b.chargePaise,
      );
      break;
    case 'RETURN_COMPATIBLE':
      sorted.sort(
        (a, b) =>
          Number(b.reversePickupAvailable) - Number(a.reversePickupAvailable) ||
          a.chargePaise - b.chargePaise,
      );
      break;
    case 'ADMIN_PRIORITY':
      sorted.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || a.chargePaise - b.chargePaise);
      break;
    case 'LOWEST_COST':
    default:
      sorted.sort((a, b) => a.chargePaise - b.chargePaise || days(a) - days(b));
  }

  const reason: Record<string, string> = {
    FASTEST: 'Quickest promised delivery',
    LOWEST_COST: 'Cheapest available rate',
    COD_COMPATIBLE: 'Cheapest courier that accepts cash on delivery',
    RETURN_COMPATIBLE: 'Cheapest courier that supports reverse pickup',
    ADMIN_PRIORITY: 'Best performance rating',
    MANUAL: 'Chosen manually',
  };

  return sorted.map((option, index) => ({
    ...option,
    isRecommended: index === 0,
    recommendationReason: index === 0 ? (reason[strategy] ?? null) : null,
  }));
}
