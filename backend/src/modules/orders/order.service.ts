import type {
  CancelBlockedReason,
  CodPayoutMethod,
  FulfillmentStatus,
  OrderChannel,
  OrderStatus,
  PaymentMethodType,
  PaymentProvider,
  PaymentStatus,
  RefundReason,
  RefundStatus,
  ReservationStatus,
  ReturnResolution,
  ReturnStatus,
  SettlementStatus,
  SplitMode,
  TransferStatus,
} from '@shared/enums';
import type {
  AdminOrderCancelInput,
  AdminOrderListQuery,
  AdminOrderStatusInput,
  MyOrderListQuery,
  OrderCancelInput,
} from '@shared/schemas/order';
import type {
  AdminOrderDetailDto,
  AdminOrderRowDto,
  OrderAddressDto,
  OrderAllowedAction,
  OrderDto,
  OrderItemDto,
  OrderSummaryDto,
  OrderTimelineEntryDto,
  OrderTrackingDto,
  PaymentDto,
  PaymentTransferDto,
  RefundDto,
  ShopperRefundDto,
  ShopperReturnDto,
  SplitAllocationDto,
  StockReservationDto,
} from '@shared/types/order';
import type { PriceBreakdown, PriceComponent } from '@shared/types/pricing';
import { API_PREFIX } from '@shared/constants';

import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { outbox, type OutboxTx } from '../../events/outbox';
import {
  CANCELLATION_REFUND_SUFFIX,
  orderRepository,
  stockReservationRepository,
  type OrderWithDetail,
} from '../../repositories/order.repository';
import {
  paymentRepository,
  paymentTransferRepository,
  refundRepository,
  splitAllocationRepository,
} from '../../repositories/payment.repository';
import { returnRepository, type ReturnWithDetail } from '../../repositories/return.repository';
import { shipmentRepository } from '../../repositories/shipment.repository';
import { AppError } from '../../utils/AppError';
import { type StatusActor } from '../auth/audit.service';
import { inventoryService } from '../catalog-admin/inventory.service';
import { invoiceable } from '../documents/invoiceRules';
import { returnService } from '../fulfilment/return.service';
import { returnRefundReference, unitsHeld } from '../fulfilment/returnStateMachine';
import { shipmentService, type Actor as ShipmentActor } from '../fulfilment/shipment.service';
import { isVoid } from '../fulfilment/shipmentStateMachine';
import { codCollectionRefusal } from '../payments/codCollection.service';
import { refundAllowedActions } from '../payments/paymentStates';
import { paymentSettingsService } from '../payments/paymentSettings.service';
import { refundService } from '../payments/refund/refund.service';
import { refundRestock } from '../payments/refund/refundRestock';
import { jsonColumn } from '../../utils/jsonColumn';

import {
  CANCELLABLE_STATUSES,
  DISPATCHED_FULFILMENT,
  cancelDeadline,
  cancelDecision,
  type CancelWindow,
} from './cancelRule';
import { checkoutService } from './checkout.service';
import { ledgerIntegrityService } from './ledgerIntegrity.service';
import { actorIsShownToCustomer, isCancellation, noteIsCustomerVisible } from './orderHistory';
import {
  ACTION_ONLY_STATUSES,
  adminSettableFrom,
  orderStateMachine,
  settableNow,
} from './orderStateMachine';

/** A-030 — the sentence a refused status change shows; `details.use` names the route. */
const STATUS_ACTION_MESSAGES = {
  CANCEL: 'Use Cancel order instead: it puts the stock back and starts any refund.',
  REFUND: 'Refunds are made from the order’s refunds, not by changing its status.',
  RETURN: 'Raise a return instead: the return’s steps move the order.',
} as const;

/** The route `details.use` points a refused status change at (A-030, A-047). */
function routeFor(action: keyof typeof STATUS_ACTION_MESSAGES, order: OrderWithDetail): string {
  const number = encodeURIComponent(order.orderNumber);
  switch (action) {
    case 'REFUND':
      return `POST ${API_PREFIX}/admin/orders/${number}/refunds`;
    case 'RETURN':
      return `POST ${API_PREFIX}/admin/orders/${number}/returns`;
    case 'CANCEL':
      return `POST ${API_PREFIX}/admin/orders/${order.id}/cancel`;
  }
}

/**
 * A-048 - an order with a return open is its returns' to move: set by hand to DELIVERED, it would
 * read "Delivered" with goods on their way back until the return's next step moved it again. Asked
 * in the status change's transaction, after its compare-and-set took the order's row, which a
 * raise locks first: a return raised meanwhile is seen (S3). The repair of an order left
 * RETURN_REQUESTED with no return open stays.
 */
async function refuseWhileReturnOpen(
  tx: OutboxTx,
  orderId: string,
  from: OrderStatus,
  to: OrderStatus,
): Promise<void> {
  const [open] = await returnRepository.openForOrder(orderId, tx);
  if (!open) return;

  throw new AppError(
    409,
    'RETURN_OPEN',
    `Return ${open.returnNumber} is open: cancel or reject it first.`,
    {
      from,
      to,
      returnId: open.id,
      returnNumber: open.returnNumber,
      // Nothing this endpoint sets moves an order whose return is open.
      allowed: [],
      field: 'status',
    },
  );
}

/**
 * The Part C sweep (class 1; A-048's class) - an order with a live forward parcel follows its
 * parcels (A-084, `deriveOrderStatus`). Set by hand it could say "Delivered" with the parcel still
 * on its way, and nothing would put it right: no step leads back from DELIVERED, so a parcel that
 * came back would leave it delivered, and the customer's "out for delivery" and "delivered"
 * messages follow the order's own moves, so neither would ever be sent. Staff move the parcel
 * instead and the order moves with it (a parcel moved to the status it has repairs an order left
 * behind). Asked in the change's transaction, after its compare-and-set took the order's row, which
 * every parcel move locks first: a parcel drafted meanwhile is seen. Once none of its parcels is
 * live (cancelled, back with us, lost), the order is staff's to move again (goods delivered by
 * hand); one a return holds is its returns' (`refuseWhileReturnOpen`).
 */
async function refuseWhileParcelLive(
  tx: OutboxTx,
  orderId: string,
  from: OrderStatus,
  to: OrderStatus,
): Promise<void> {
  const parcel = await shipmentRepository.liveForwardParcel(orderId, tx);
  if (!parcel) return;

  throw new AppError(
    409,
    'ORDER_FOLLOWS_PARCELS',
    `This order follows its parcel ${parcel.shipmentNumber}: move the parcel, and the order moves with it.`,
    {
      from,
      to,
      shipmentId: parcel.id,
      shipmentNumber: parcel.shipmentNumber,
      use: `POST ${API_PREFIX}/admin/shipments/${encodeURIComponent(parcel.shipmentNumber)}/status`,
      // Nothing this endpoint sets moves an order its parcels carry.
      allowed: [],
      field: 'status',
    },
  );
}

/**
 * The read side.
 *
 * L2 IN PRACTICE: everything here RENDERS THE SNAPSHOT. `breakdownJson` is parsed and returned as
 * it was written; the item rows are returned as they were written. Nothing on this path calls the
 * pricing engine, so a price change, a coupon expiry or a new tax rate cannot retroactively alter
 * what a customer sees they were charged.
 *
 * Ownership is enforced by scoping every query to the caller, and a miss answers 404 rather than
 * 403 so order ids and numbers cannot be probed.
 */

/** D3 — the frozen JSON columns, decoded once here and nowhere else. */
const breakdownColumn = jsonColumn<PriceBreakdown>(undefined, 'Order.breakdownJson');
const componentsColumn = jsonColumn<PriceComponent[]>(undefined, 'OrderItem.componentsJson');
const optionLabelsColumn = jsonColumn<{ label: string; value: string }[]>(
  undefined,
  'OrderItem.optionLabelsJson',
);

function parseBreakdown(order: OrderWithDetail): PriceBreakdown {
  return breakdownColumn.parse(order.breakdownJson, {} as PriceBreakdown);
}

function toAddressDto(row: OrderWithDetail['addresses'][number]): OrderAddressDto {
  return {
    type: row.type as 'SHIPPING' | 'BILLING',
    fullName: row.fullName,
    phone: row.phone,
    altPhone: row.altPhone,
    line1: row.line1,
    line2: row.line2,
    landmark: row.landmark,
    city: row.city,
    state: row.state,
    stateCode: row.stateCode,
    pincode: row.pincode,
    country: row.country,
    deliveryInstructions: row.deliveryInstructions,
  };
}

function toItemDto(row: OrderWithDetail['items'][number]): OrderItemDto {
  return {
    id: row.id,
    productId: row.productId,
    variantId: row.variantId,
    sku: row.sku,
    productName: row.productName,
    variantName: row.variantName,
    brandName: row.brandName,
    imageUrl: row.imageUrlSnapshot,
    optionLabels: optionLabelsColumn.parse(row.optionLabelsJson, []),
    qty: row.qty,
    unitPricePaise: row.unitPricePaise,
    baseUnitPricePaise: row.baseUnitPricePaise,
    lineSubtotalPaise: row.lineSubtotalPaise,
    lineDiscountPaise: row.lineDiscountPaise,
    taxablePaise: row.taxablePaise,
    taxPaise: row.taxPaise,
    taxRateBp: row.taxRateBp,
    cgstPaise: row.cgstPaise,
    sgstPaise: row.sgstPaise,
    igstPaise: row.igstPaise,
    hsnCode: row.hsnCode,
    lineTotalPaise: row.lineTotalPaise,
    components: componentsColumn.parse(row.componentsJson, []),
    isMadeToOrder: row.isMadeToOrder,
    leadTimeDays: row.leadTimeDays,
    fulfilledQty: row.fulfilledQty,
    cancelledQty: row.cancelledQty,
    refundedQty: row.refundedQty,
    refundedAmountPaise: row.refundedAmountPaise,
    position: row.position,
  };
}

function toTimelineDto(row: OrderWithDetail['history'][number]): OrderTimelineEntryDto {
  return {
    id: row.id,
    fromStatus: row.fromStatus as OrderStatus | null,
    toStatus: row.toStatus as OrderStatus,
    note: row.note,
    actorType: row.actorType,
    actorName: row.actorName,
    isCustomerVisible: row.isCustomerVisible,
    noteIsCustomerVisible: noteIsCustomerVisible(row),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Who reads a shopper's timeline: its owner, signed in (`GET /me/orders/{orderNumber}/timeline`),
 * or anyone holding the order number and its contact (`POST /orders/track`).
 */
type ShopperView = 'OWNER' | 'TRACKING';

/**
 * A-200 - an entry as a shopper reads it: never who on our team wrote it, and its note only when
 * the customer may read it (`orderHistory.ts`). The track answer names nobody at all, the
 * customer included: it is open to anyone with the number and the contact.
 */
function toCustomerTimelineDto(
  row: OrderWithDetail['history'][number],
  view: ShopperView,
): OrderTimelineEntryDto {
  const entry = toTimelineDto(row);
  return {
    ...entry,
    note: entry.noteIsCustomerVisible ? entry.note : null,
    actorName: view === 'OWNER' && actorIsShownToCustomer(row) ? entry.actorName : null,
  };
}

/** The entries a shopper reads, oldest first: those marked customer-visible, as they read them. */
function customerTimeline(order: OrderWithDetail, view: ShopperView): OrderTimelineEntryDto[] {
  return order.history
    .filter((row) => row.isCustomerVisible)
    .map((row) => toCustomerTimelineDto(row, view));
}

/**
 * A-200 - why the order was cancelled, as a shopper may read it: when they cancelled it
 * themselves, or staff showed them why. The entry that moved the order into CANCELLED says which;
 * a refund booked after it writes CANCELLED -> CANCELLED, and says nothing about why.
 */
function customerCancelReason(order: OrderWithDetail): string | null {
  const cancellation = order.history.filter(isCancellation).at(-1);
  return cancellation && noteIsCustomerVisible(cancellation) ? order.cancelReason : null;
}

/**
 * BC-9 — what the cancel endpoint would say now, from the same rule it enforces. A-037 - the
 * shopper's view passes the cancellation window, and says until when it is open.
 */
function cancelFlags(
  order: OrderWithDetail,
  window?: CancelWindow,
): Pick<OrderDto, 'cancellable' | 'cancelBlockedReason' | 'cancellableUntil'> {
  const decision = cancelDecision(order, window);
  const until = decision.cancellable ? cancelDeadline(order, window) : null;
  return {
    cancellable: decision.cancellable,
    cancelBlockedReason: decision.reason,
    cancellableUntil: until?.toISOString() ?? null,
  };
}

const NOT_CANCELLABLE_MESSAGE: Record<CancelBlockedReason, string> = {
  NOT_PLACED: 'This order was never placed',
  PAYMENT_FAILED: 'This order is waiting for a new payment and closes by itself if none comes',
  DISPATCHED: 'This order is already with the courier, or about to be',
  DELIVERED: 'This order has been delivered; ask for a return instead',
  REFUNDED: 'This order has been refunded',
  CANCELLED: 'This order is already cancelled',
  EXPIRED: 'This order expired without being paid',
  WINDOW_CLOSED: 'This order can no longer be cancelled online. Contact us and we will help.',
};

/** A-037 - the words for a closed window name the window the shop set. */
function windowClosedMessage(hours: number): string {
  return hours > 0
    ? `Orders can be cancelled online within ${hours} hours of being placed, and this one is past ` +
        'that. Contact us and we will help.'
    : 'Orders cannot be cancelled online. Contact us and we will help.';
}

/** Parcels no courier holds yet: packed by us (or still being packed) and booked with nobody. */
const UNBOOKED_PARCEL_STATUSES: readonly string[] = ['DRAFT', 'READY'];

/**
 * The Part C sweep (class 1, S1) - a cancelled order's parcels that no courier holds yet (a DRAFT,
 * or one packed READY without a docket) are packed for nobody now: each is cancelled with the
 * order, in its transaction, through the parcel's own compare-and-set (its timeline entry and its
 * audit row), so nobody books or ships the goods of a cancelled order, whose sold units went back
 * on sale with it (A-039) and whose money is refunded. A parcel a courier already holds means the
 * order left us after all (its status lagged): the cancel is refused as dispatched, and nothing is
 * written. Read after the cancel's compare-and-set took the order's row, which every parcel move
 * locks first, so no parcel moves meanwhile.
 */
async function cancelUnbookedParcelsIn(
  tx: OutboxTx,
  order: OrderWithDetail,
  actor: ShipmentActor,
  reason: string,
): Promise<void> {
  for (const parcel of await shipmentRepository.listForOrder(order.id, tx)) {
    if (parcel.direction !== 'FORWARD' || isVoid(parcel.status)) continue;

    const unbooked =
      UNBOOKED_PARCEL_STATUSES.includes(parcel.status) &&
      !parcel.awbNumber &&
      !parcel.providerShipmentId;
    if (!unbooked) {
      throw new AppError(409, 'ORDER_NOT_CANCELLABLE', NOT_CANCELLABLE_MESSAGE.DISPATCHED, {
        status: order.status,
        reason: 'DISPATCHED',
        cancellable: CANCELLABLE_STATUSES,
        shipmentId: parcel.id,
        shipmentNumber: parcel.shipmentNumber,
      });
    }

    const step = await shipmentService.moveIn(tx, parcel, 'CANCELLED', {
      actor,
      data: { cancelReason: reason },
      audit: { cancelReason: reason, orderCancelled: order.orderNumber },
      event: {
        description: `Shipment cancelled with order ${order.orderNumber}: ${reason}`,
        isCustomerVisible: true,
      },
    });
    if (!step) {
      throw new AppError(
        409,
        'ORDER_CHANGED',
        'This order changed while you were working on it — reload and try again',
        { shipmentNumber: parcel.shipmentNumber, actual: parcel.status },
      );
    }
  }
}

/** What `shopperRefund` reads of a refund. */
export interface RefundForShopper {
  status: string;
  amountPaise: number;
  processedAt: Date | null;
}

/**
 * Phase 3 - an order's refunds summed up for the shopper (OrderDto.refund; the words are in
 * docs/handoff/STOREFRONT.md). The least settled refund decides the state: one our team must
 * resolve (FAILED, or held for verification with Razorpay) is ATTENTION and promises no date;
 * then one at Razorpay (PROCESSING); then one requested or approved; else all are PROCESSED.
 * Rejected and cancelled refunds never moved money and are left out; none left is null.
 */
export function shopperRefund(refunds: readonly RefundForShopper[]): ShopperRefundDto | null {
  const counted = refunds.filter(
    (refund) => refund.status !== 'REJECTED' && refund.status !== 'CANCELLED',
  );
  if (counted.length === 0) return null;

  const has = (...statuses: string[]) => counted.some((refund) => statuses.includes(refund.status));
  const processed = counted.filter((refund) => refund.status === 'PROCESSED');
  const sum = (rows: readonly RefundForShopper[]) =>
    rows.reduce((total, refund) => total + refund.amountPaise, 0);
  const last = processed.reduce<Date | null>(
    (latest, refund) =>
      refund.processedAt && (!latest || refund.processedAt > latest) ? refund.processedAt : latest,
    null,
  );

  return {
    state: has('FAILED', 'PENDING_VERIFICATION')
      ? 'ATTENTION'
      : has('PROCESSING')
        ? 'PROCESSING'
        : has('REQUESTED', 'APPROVED')
          ? 'REQUESTED'
          : 'PROCESSED',
    pendingPaise: sum(counted.filter((refund) => refund.status !== 'PROCESSED')),
    refundedPaise: sum(processed),
    lastProcessedAt: last?.toISOString() ?? null,
  };
}

/**
 * D2 - one of the order's returns as the shopper is told it: its number, status, lines and the
 * units each covers now (`unitsHeld`), the pickup day staff arranged and its refund (state, amount
 * and date, as `shopperRefund` tells a refund) - found by `refundId`, or, while the return is
 * being completed, by the reference its refund is raised under. Shopper-safe by construction: no
 * note, reason, inspection or name staff typed is read from the return.
 */
export function shopperReturn(
  request: Pick<
    ReturnWithDetail,
    'returnNumber' | 'status' | 'resolution' | 'createdAt' | 'pickupAt' | 'completedAt' | 'refundId'
  > & {
    items: Pick<
      ReturnWithDetail['items'][number],
      | 'orderItemId'
      | 'sku'
      | 'productName'
      | 'variantName'
      | 'qtyRequested'
      | 'qtyApproved'
      | 'qtyReceived'
    >[];
  },
  refunds: readonly (RefundForShopper & { id: string; clientReference: string | null })[],
): ShopperReturnDto {
  const reference = returnRefundReference(request.returnNumber);
  const refund = refunds.find((row) =>
    request.refundId ? row.id === request.refundId : row.clientReference === reference,
  );

  return {
    returnNumber: request.returnNumber,
    status: request.status as ReturnStatus,
    resolution: request.resolution as ReturnResolution,
    requestedAt: request.createdAt.toISOString(),
    pickupAt: request.pickupAt?.toISOString() ?? null,
    completedAt: request.completedAt?.toISOString() ?? null,
    items: request.items.map((item) => ({
      orderItemId: item.orderItemId,
      sku: item.sku,
      productName: item.productName,
      variantName: item.variantName,
      qtyRequested: item.qtyRequested,
      qty: unitsHeld(request.status, item),
    })),
    refund: refund ? shopperRefund([refund]) : null,
  };
}

export const orderService = {
  /**
   * `window`: the shopper's cancellation window (A-037); staff views pass none. `refunds`: the
   * order's refunds (`refundRepository.forOrder`), summed up in `refund`. `reader`: who it is for -
   * a shopper reads why the order was cancelled only as A-200 allows (`customerCancelReason`).
   */
  toDto(
    order: OrderWithDetail,
    window: CancelWindow | undefined,
    refunds: readonly RefundForShopper[],
    reader: 'CUSTOMER' | 'STAFF',
  ): OrderDto {
    const shipping = order.addresses.find((row) => row.type === 'SHIPPING');
    const billing = order.addresses.find((row) => row.type === 'BILLING');

    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status as OrderStatus,
      paymentStatus: order.paymentStatus as PaymentStatus,
      fulfillmentStatus: order.fulfillmentStatus as FulfillmentStatus,
      channel: order.channel as OrderChannel,
      currency: 'INR',
      isGuest: order.isGuest,
      customerId: order.customerId,
      contactEmail: order.guestEmail,
      contactPhone: order.guestPhone,
      items: order.items.map(toItemDto),
      shippingAddress: shipping ? toAddressDto(shipping) : null,
      billingAddress: billing ? toAddressDto(billing) : null,
      subtotalPaise: order.subtotalPaise,
      discountPaise: order.discountPaise,
      shippingPaise: order.shippingPaise,
      taxPaise: order.taxPaise,
      cgstPaise: order.cgstPaise,
      sgstPaise: order.sgstPaise,
      igstPaise: order.igstPaise,
      roundingPaise: order.roundingPaise,
      grandTotalPaise: order.grandTotalPaise,
      totalSavingsPaise: order.totalSavingsPaise,
      paidPaise: order.paidPaise,
      refundedPaise: order.refundedPaise,
      duePaise: order.duePaise,
      couponCode: order.couponCode,
      placeOfSupply: order.placeOfSupply,
      breakdown: parseBreakdown(order),
      pricingEngineVersion: order.pricingEngineVersion,
      customerNote: order.customerNote,
      giftMessage: order.giftMessage,
      estimatedDeliveryMinDays: order.estimatedDeliveryMinDays,
      estimatedDeliveryMaxDays: order.estimatedDeliveryMaxDays,
      placedAt: order.placedAt?.toISOString() ?? null,
      confirmedAt: order.confirmedAt?.toISOString() ?? null,
      cancelledAt: order.cancelledAt?.toISOString() ?? null,
      cancelReason: reader === 'CUSTOMER' ? customerCancelReason(order) : order.cancelReason,
      ...cancelFlags(order, window),
      refund: shopperRefund(refunds),
      expiresAt: order.expiresAt?.toISOString() ?? null,
      createdAt: order.createdAt.toISOString(),
      version: order.version,
    };
  },

  toSummary(order: OrderWithDetail): OrderSummaryDto {
    const first = order.items[0];
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status as OrderStatus,
      paymentStatus: order.paymentStatus as PaymentStatus,
      itemCount: order.items.length,
      grandTotalPaise: order.grandTotalPaise,
      placedAt: order.placedAt?.toISOString() ?? null,
      createdAt: order.createdAt.toISOString(),
      firstItemName: first?.productName ?? null,
      firstItemImageUrl: first?.imageUrlSnapshot ?? null,
    };
  },

  /* --------------------------------------------------------- customer */

  async listForCustomer(customerId: string, query: MyOrderListQuery) {
    const page = await orderRepository.listForCustomer(customerId, query);
    return { ...page, items: page.items.map((order) => this.toSummary(order)) };
  },

  /** 404 rather than 403 for somebody else's order, so numbers cannot be probed. */
  async getForCustomer(customerId: string, orderNumber: string): Promise<OrderDto> {
    const order = await orderRepository.findByNumber(orderNumber);
    if (!order || order.customerId !== customerId) {
      throw AppError.notFound('Order not found', { orderNumber });
    }
    const refunds = await refundRepository.forOrder(order.id);
    const returns = await returnService.listForOrder(order.id);
    return {
      ...this.toDto(order, await this.shopperWindow(), refunds, 'CUSTOMER'),
      returns: returns.map((request) => shopperReturn(request, refunds)),
    };
  },

  /**
   * D2 (A-200's rule) - an order's returns as its shopper reads them, newest first: what
   * `OrderDto.returns` says (`shopperReturn`), for the shopper's own return route. Never who
   * collects them, a reason or a note staff typed; staff read `returnService.toDto`.
   */
  async returnsForCustomer(orderId: string): Promise<ShopperReturnDto[]> {
    const [returns, refunds] = await Promise.all([
      returnService.listForOrder(orderId),
      refundRepository.forOrder(orderId),
    ]);
    return returns.map((request) => shopperReturn(request, refunds));
  },

  /** A-037 - the cancellation window a shopper is held to, from the payment settings. */
  async shopperWindow(now = new Date()): Promise<CancelWindow> {
    const settings = await paymentSettingsService.read();
    return { hours: settings.cancellationWindowHours, now };
  },

  async timelineForCustomer(
    customerId: string,
    orderNumber: string,
  ): Promise<OrderTimelineEntryDto[]> {
    const order = await orderRepository.findByNumber(orderNumber);
    if (!order || order.customerId !== customerId) {
      throw AppError.notFound('Order not found', { orderNumber });
    }
    return customerTimeline(order, 'OWNER');
  },

  /**
   * Public tracking.
   *
   * Deliberately narrow: an order number plus a matching email or phone gets a status and a city,
   * never an address, a price breakdown or another person's contact details. Guessing a number
   * without the matching contact answers exactly the same 404 as a number that does not exist.
   */
  async track(input: {
    orderNumber: string;
    email?: string;
    phone?: string;
  }): Promise<OrderTrackingDto> {
    const order = await orderRepository.findForTracking(input.orderNumber);

    const matches = order
      ? [order.guestEmail, order.guestPhone].some((value) => {
          if (!value) return false;
          if (input.email && value.toLowerCase() === input.email.toLowerCase()) return true;
          return Boolean(input.phone && value === input.phone);
        }) ||
        (order.customerId !== null && (await this.customerContactMatches(order.customerId, input)))
      : false;

    if (!order || !matches) {
      throw AppError.notFound('We could not find an order with those details');
    }

    const shipping = order.addresses.find((row) => row.type === 'SHIPPING');

    return {
      orderNumber: order.orderNumber,
      status: order.status as OrderStatus,
      fulfillmentStatus: order.fulfillmentStatus as FulfillmentStatus,
      placedAt: order.placedAt?.toISOString() ?? null,
      estimatedDeliveryMinDays: order.estimatedDeliveryMinDays,
      estimatedDeliveryMaxDays: order.estimatedDeliveryMaxDays,
      itemCount: order.items.length,
      grandTotalPaise: order.grandTotalPaise,
      timeline: customerTimeline(order, 'TRACKING'),
      shippingCity: shipping?.city ?? null,
    };
  },

  async customerContactMatches(
    customerId: string,
    input: { email?: string; phone?: string },
  ): Promise<boolean> {
    const customer = await prisma.customer.findUnique({
      where: { id: customerId },
      select: { email: true, phone: true },
    });
    if (!customer) return false;

    if (input.email && customer.email?.toLowerCase() === input.email.toLowerCase()) return true;
    return Boolean(input.phone && customer.phone === input.phone);
  },

  /**
   * Customer cancellation; the admin cancel is the same call with no customer.
   *
   * 9A stops at the Refund ROW: the money is recorded as owed and the holds are released, but the
   * provider refund is executed in 9B. Creating the row now means nothing is lost in between.
   * A-337 - the row is raised in the cancel's own transaction: the cancel, its refund and both
   * audit rows commit together or not at all, so an answer that says the cancel failed means
   * nothing changed, and the same cancel may simply be sent again.
   *
   * A-200 - the cancellation is always on the customer's timeline. Its reason and note are the
   * customer's own when they cancel; staff's stay the team's unless `input.isCustomerVisible`.
   */
  async cancelForCustomer(
    customerId: string | null,
    orderNumber: string,
    input: AdminOrderCancelInput,
    /** UX-45 - who cancels and from which request, for the timeline and the audit row. */
    by: StatusActor = {},
  ): Promise<OrderDto> {
    const order = await orderRepository.findByNumber(orderNumber);
    if (!order || (customerId !== null && order.customerId !== customerId)) {
      throw AppError.notFound('Order not found', { orderNumber });
    }

    // BC-9 — the same rule `OrderDto.cancellable` reports. A-037 - a shopper is held to the
    // cancellation window; staff (no customer) are not.
    const window = customerId !== null ? await this.shopperWindow() : undefined;
    const decision = cancelDecision(order, window);
    if (!decision.cancellable) {
      const message =
        decision.reason === 'WINDOW_CLOSED' && window
          ? windowClosedMessage(window.hours)
          : NOT_CANCELLABLE_MESSAGE[decision.reason];
      throw new AppError(409, 'ORDER_NOT_CANCELLABLE', message, {
        status: order.status,
        reason: decision.reason,
        cancellable: CANCELLABLE_STATUSES,
      });
    }

    const actor = {
      actorType: by.actorType ?? (customerId ? 'CUSTOMER' : 'SYSTEM'),
      actorId: by.actorId ?? customerId,
      actorName: by.actorName ?? null,
      actorEmail: by.actorEmail ?? null,
      request: by.request ?? null,
    };

    // A-016 — the status first: a capture that already claimed an unpaid order keeps it (the
    // cancel answers 409 ORDER_CHANGED and may be retried on the now-confirmed order), and money
    // that arrives after this cancel is refunded by `checkoutService.confirmPayment`. Nothing may
    // have left with a courier since the rule was asked, either.
    const cancelled = await orderStateMachine.transition(order, 'CANCELLED', {
      note: input.note ?? input.reason,
      ...actor,
      noteIsCustomerVisible: actor.actorType === 'CUSTOMER' || input.isCustomerVisible === true,
      meta: { action: 'CANCEL', reason: input.reason },
      data: { cancelledAt: new Date(), cancelReason: input.reason },
      expect: {
        fulfillmentStatus: { notIn: DISPATCHED_FULFILMENT },
        // A refund booked since the rule was asked has settled this order refund by refund.
        paymentStatus:
          order.status === 'PENDING_PAYMENT'
            ? 'PENDING'
            : { notIn: ['PARTIALLY_REFUNDED', 'REFUNDED'] },
      },
      // A-039 — a confirmed order's holds became a sale; its units go back on sale with the
      // status, in the same transaction, so of two cancels racing only the winner returns them -
      // and no refund of it still to restock puts them back again (the Phase 3 sweep). A-129:
      // each returned variant is announced in that transaction too.
      within: async (tx) => {
        // The Part C sweep (class 1) - a parcel drafted for the order goes with it.
        await cancelUnbookedParcelsIn(
          tx,
          order,
          {
            actorType:
              actor.actorType === 'ADMIN' || actor.actorType === 'CUSTOMER'
                ? actor.actorType
                : 'SYSTEM',
            actorId: actor.actorId ?? null,
            actorName: actor.actorName,
            actorEmail: actor.actorEmail,
            request: actor.request,
          },
          input.reason,
        );
        await inventoryService.returnSold(
          tx,
          order.id,
          { refType: 'ORDER', refId: order.id, note: `order ${order.orderNumber} cancelled` },
          actor,
        );
        await refundRepository.markRestockedByCancel(order.id, tx);
        // A-085 - the customer's message is written with the cancel, once per order (S2).
        await outbox.enqueue(tx, {
          topic: 'notification.order',
          aggregateType: 'Order',
          aggregateId: order.id,
          payload: { event: 'ORDER_CANCELLED', orderId: order.id, shipmentId: null, context: {} },
          dedupeKey: `notify:ORDER_CANCELLED:${order.id}`,
        });
        // A-337 - and the money it holds is asked back here, after its parcels and units went.
        await this.requestRefundIn(tx, order, input, actor);
      },
    });

    // The A-337 class: the cancel has committed, so it is answered as one. A hold whose release
    // fails stays RESERVED on this closed order, and reconciliation's orphan step gives it back.
    await checkoutService
      .releaseHolds(cancelled, 'CANCELLED')
      .catch((error: unknown) =>
        logger.error(
          { err: error, orderNumber: cancelled.orderNumber },
          'a cancelled order kept its holds; reconciliation gives them back',
        ),
      );

    return this.toDto(
      cancelled,
      undefined,
      await refundRepository.forOrder(cancelled.id),
      customerId !== null ? 'CUSTOMER' : 'STAFF',
    );
  },

  /**
   * Creates the REQUESTED refund row for what is still refundable, in the cancel's transaction
   * (A-337). Execution belongs to 9B. Under the order lock, with a reference derived from the
   * order, so it is recorded once (A-016). A-036 - built by the refund calculator from the lines,
   * the shipping and the rounding still refundable, so its credit note reverses the tax the
   * invoice charged. A-128: it commits with its audit row, naming who cancelled (`actor`). An
   * order with no captured payment, or none of its money left, raises none.
   */
  async requestRefundIn(
    tx: OutboxTx,
    order: Pick<OrderWithDetail, 'id' | 'orderNumber' | 'customerId'>,
    input: OrderCancelInput,
    actor: StatusActor,
  ): Promise<void> {
    const captured = await paymentRepository.capturedFor(order.id, tx);
    if (!captured) return;

    await refundService.requestCancellationRefundIn(
      tx,
      order.id,
      {
        paymentId: captured.id,
        reason: input.reason,
        note: input.note ?? null,
        requestedByType: order.customerId ? 'CUSTOMER' : 'SYSTEM',
        requestedById: order.customerId,
        clientReference: `${order.orderNumber}${CANCELLATION_REFUND_SUFFIX}`,
      },
      actor,
    );
  },

  /* ------------------------------------------------------------ admin */

  /**
   * A-030 — the admin's "change status" moves an order along its fulfilment edges only.
   *
   * Cancelling, expiring or failing an order, and saying its money went back, each have their own
   * path that also releases or returns the stock and moves the money; set here they would only
   * have changed a word. So do the return statuses, which a return's steps set (A-047). Those
   * answer 422 STATUS_REQUIRES_ACTION naming the route to use, and a refused step lists only what
   * this endpoint can set. A-048 - while one of its returns is open, an order is not moved by hand
   * at all: 409 RETURN_OPEN names the return (`refuseWhileReturnOpen`). The Part C sweep - nor while
   * a live parcel carries it: 409 ORDER_FOLLOWS_PARCELS names the parcel (`refuseWhileParcelLive`).
   */
  async setStatusForAdmin(
    id: string,
    input: AdminOrderStatusInput,
    actor: Omit<StatusActor, 'actorType'> & { actorId: string | null; actorName: string | null },
  ): Promise<{ order: OrderDto; from: OrderStatus }> {
    const order = await orderRepository.findById(id);
    if (!order) throw AppError.notFound('Order not found', { id });

    const from = order.status as OrderStatus;
    const to = input.status as OrderStatus;
    const allowed = adminSettableFrom(from);
    const action = ACTION_ONLY_STATUSES[to];

    if (action) {
      throw new AppError(422, 'STATUS_REQUIRES_ACTION', STATUS_ACTION_MESSAGES[action], {
        from,
        to,
        action,
        use: routeFor(action, order),
        allowed,
        // UX-58: the status asked for is never settable here, whatever the order's state.
        field: 'status',
      });
    }

    try {
      const updated = await orderStateMachine.transition(order, to, {
        note: input.note ?? null,
        actorType: 'ADMIN',
        actorId: actor.actorId,
        actorName: actor.actorName,
        actorEmail: actor.actorEmail ?? null,
        request: actor.request ?? null,
        // A-200 - omitted, the customer sees the change and the note stays the team's; true shows
        // both; false keeps the whole entry the team's.
        isCustomerVisible: input.isCustomerVisible !== false,
        noteIsCustomerVisible: input.isCustomerVisible === true,
        // A-048 - an order a return holds is its returns'; the Part C sweep - any other one a live
        // parcel carries is its parcels'.
        within: (tx: OutboxTx) =>
          from === 'RETURN_REQUESTED'
            ? refuseWhileReturnOpen(tx, order.id, from, to)
            : refuseWhileParcelLive(tx, order.id, from, to),
      });
      return {
        order: this.toDto(updated, undefined, await refundRepository.forOrder(updated.id), 'STAFF'),
        from,
      };
    } catch (error) {
      // The state machine lists every legal next step; this endpoint offers only its own.
      if (error instanceof AppError && error.code === 'INVALID_ORDER_TRANSITION') {
        throw new AppError(409, error.code, error.message, {
          ...(error.details as Record<string, unknown>),
          allowed,
        });
      }
      throw error;
    }
  },

  async listForAdmin(query: AdminOrderListQuery) {
    const page = await orderRepository.listForAdmin(query);

    const rows = await Promise.all(page.items.map((order) => this.toAdminRow(order)));
    return { ...page, items: rows };
  },

  async toAdminRow(order: OrderWithDetail): Promise<AdminOrderRowDto> {
    const [customer, failedTransfers] = await Promise.all([
      order.customerId
        ? prisma.customer.findUnique({
            where: { id: order.customerId },
            select: { name: true, email: true },
          })
        : Promise.resolve(null),
      paymentTransferRepository.failedForOrder(order.id),
    ]);

    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status as OrderStatus,
      paymentStatus: order.paymentStatus as PaymentStatus,
      fulfillmentStatus: order.fulfillmentStatus as FulfillmentStatus,
      customerName: customer?.name ?? order.guestName,
      customerEmail: customer?.email ?? order.guestEmail,
      isGuest: order.isGuest,
      itemCount: order.items.length,
      grandTotalPaise: order.grandTotalPaise,
      paidPaise: order.paidPaise,
      refundedPaise: order.refundedPaise,
      couponCode: order.couponCode,
      channel: order.channel as OrderChannel,
      hasFailedTransfer: failedTransfers > 0,
      placedAt: order.placedAt?.toISOString() ?? null,
      createdAt: order.createdAt.toISOString(),
    };
  },

  async detailForAdmin(id: string): Promise<AdminOrderDetailDto> {
    const order = await orderRepository.findById(id);
    if (!order) throw AppError.notFound('Order not found', { id });

    const [row, payments, transfers, allocations, reservations, refunds, integrity] =
      await Promise.all([
        this.toAdminRow(order),
        paymentRepository.forOrder(order.id),
        paymentTransferRepository.forOrder(order.id),
        splitAllocationRepository.forOrder(order.id),
        stockReservationRepository.forOrder(order.id),
        refundRepository.forOrderWithItems(order.id),
        ledgerIntegrityService.verifyOrder(order.id),
      ]);

    const skus = new Map(order.items.map((item) => [item.variantId ?? '', item.sku]));
    // A-165 - a line with a variant has stock its refund can put back.
    const stocked = new Set(order.items.filter((item) => item.variantId).map((item) => item.id));

    return {
      ...row,
      order: this.toDto(order, undefined, refunds, 'STAFF'),
      allowedActions: await this.allowedActions(order, payments),
      payments: payments.map((payment): PaymentDto => ({
        id: payment.id,
        provider: payment.provider as PaymentProvider,
        method: payment.method as PaymentMethodType | null,
        methodDetail: payment.methodDetail,
        status: payment.status as PaymentStatus,
        attemptNumber: payment.attemptNumber,
        amountPaise: payment.amountPaise,
        capturedPaise: payment.capturedPaise,
        refundedPaise: payment.refundedPaise,
        feePaise: payment.feePaise,
        providerOrderId: payment.providerOrderId,
        providerPaymentId: payment.providerPaymentId,
        authorizedAt: payment.authorizedAt?.toISOString() ?? null,
        capturedAt: payment.capturedAt?.toISOString() ?? null,
        failedAt: payment.failedAt?.toISOString() ?? null,
        errorCode: payment.errorCode,
        errorDescription: payment.errorDescription,
        collectedById: payment.collectedById,
        collectionReference: payment.collectionReference,
        createdAt: payment.createdAt.toISOString(),
      })),
      transfers: transfers.map((transfer): PaymentTransferDto => ({
        id: transfer.id,
        paymentId: transfer.paymentId,
        splitAccountKey: transfer.account.key,
        splitAccountName: transfer.account.name,
        providerTransferId: transfer.providerTransferId,
        providerRecipientId: transfer.providerRecipientId,
        amountPaise: transfer.amountPaise,
        feePaise: transfer.feePaise,
        status: transfer.status as TransferStatus,
        onHold: transfer.onHold,
        reversedPaise: transfer.reversedPaise,
        settlementStatus: transfer.settlementStatus as SettlementStatus | null,
        processedAt: transfer.processedAt?.toISOString() ?? null,
        errorCode: transfer.errorCode,
        errorDescription: transfer.errorDescription,
      })),
      allocations: allocations.map((allocation): SplitAllocationDto => ({
        id: allocation.id,
        splitAccountKey: allocation.account.key,
        splitAccountName: allocation.account.name,
        providerAccountId: allocation.account.providerAccountId,
        splitRuleCode: allocation.rule?.code ?? null,
        orderItemId: allocation.orderItemId,
        amountPaise: allocation.amountPaise,
        basisAmountPaise: allocation.basisAmountPaise,
        mode: allocation.mode as SplitMode,
        sequence: allocation.sequence,
        isRemainder: allocation.isRemainder,
        note: allocation.note,
      })),
      reservations: reservations.map((reservation): StockReservationDto => ({
        id: reservation.id,
        variantId: reservation.variantId,
        sku: skus.get(reservation.variantId) ?? null,
        qty: reservation.qty,
        status: reservation.status as ReservationStatus,
        reservedAt: reservation.reservedAt.toISOString(),
        expiresAt: reservation.expiresAt.toISOString(),
        consumedAt: reservation.consumedAt?.toISOString() ?? null,
        releasedAt: reservation.releasedAt?.toISOString() ?? null,
        releaseReason: reservation.releaseReason,
      })),
      refunds: refunds.map((refund): RefundDto => ({
        id: refund.id,
        refundNumber: refund.refundNumber,
        orderId: refund.orderId,
        paymentId: refund.paymentId,
        amountPaise: refund.amountPaise,
        status: refund.status as RefundStatus,
        reason: refund.reason as RefundReason,
        reasonNote: refund.reasonNote,
        isFullRefund: refund.isFullRefund,
        providerRefundId: refund.providerRefundId,
        requestedByType: refund.requestedByType,
        approvedAt: refund.approvedAt?.toISOString() ?? null,
        processedAt: refund.processedAt?.toISOString() ?? null,
        errorCode: refund.errorCode,
        errorDescription: refund.errorDescription,
        payoutMethod: refund.payoutMethod as CodPayoutMethod | null,
        payoutReference: refund.payoutReference,
        shippingPaise: refund.shippingPaise,
        shippingTaxPaise:
          refund.shippingCgstPaise + refund.shippingSgstPaise + refund.shippingIgstPaise,
        roundingPaise: refund.roundingPaise,
        createdAt: refund.createdAt.toISOString(),
        restock: refundRestock({
          ...refund,
          items: refund.items.map((item) => ({
            qty: item.qty,
            restockedQty: item.restockedQty,
            hasStock: stocked.has(item.orderItemId),
          })),
        }),
        allowedActions: refundAllowedActions(refund),
      })),
      timeline: order.history.map(toTimelineDto),
      integrity,
    };
  },

  async timeline(orderId: string): Promise<OrderTimelineEntryDto[]> {
    const rows = await orderRepository.history(orderId);
    return rows.map(toTimelineDto);
  },

  /**
   * D10 (UX-03, BC-49) - what staff can do to this order now. Each action asks the rule its own
   * route enforces, never a copy of it: the status table and its guards, the one cancel rule, the
   * refund's own refusal, what is left to ship, the cash-on-delivery rule, the invoice's, and what
   * a return may still take back (A-047).
   */
  async allowedActions(
    order: OrderWithDetail,
    payments: {
      provider: string;
      status: string;
      attemptNumber: number;
      capturedAt: Date | null;
    }[],
  ): Promise<OrderAllowedAction[]> {
    const actions: OrderAllowedAction[] = [];

    // A-048 - an order with a return open is its returns' to move: nothing is set by hand.
    const returnOpen =
      order.status === 'RETURN_REQUESTED' &&
      (await returnRepository.openForOrder(order.id)).length > 0;
    const settable = returnOpen ? [] : settableNow(order);
    // The Part C sweep - nor is one a live parcel carries: it follows its parcels.
    const parcelLive =
      settable.length > 0 &&
      order.status !== 'RETURN_REQUESTED' &&
      (await shipmentRepository.liveForwardParcel(order.id)) !== null;
    const toStatuses = parcelLive ? [] : settable;
    if (toStatuses.length > 0) actions.push({ action: 'CHANGE_STATUS', toStatuses });
    if (cancelDecision(order).cancellable) actions.push({ action: 'CANCEL' });
    if (await refundService.refundable(order)) actions.push({ action: 'REFUND' });
    if (await shipmentService.canShip(order)) actions.push({ action: 'SHIP' });

    // The COD payment `codPaymentFor` reads: the first cash-on-delivery attempt.
    const cod =
      [...payments]
        .sort((left, right) => left.attemptNumber - right.attemptNumber)
        .find((payment) => payment.provider === 'COD') ?? null;
    if (cod && !codCollectionRefusal(order, cod)) actions.push({ action: 'RECORD_COD_COLLECTED' });

    if (await invoiceable(order)) actions.push({ action: 'ISSUE_INVOICE' });

    // A-047 - the return `POST /admin/orders/{orderNumber}/returns` would raise now.
    const raise = await returnService.raiseable(order);
    if (raise) {
      actions.push(
        raise.outsideWindow
          ? { action: 'RAISE_RETURN', outsideWindow: true }
          : { action: 'RAISE_RETURN' },
      );
    }

    return actions;
  },
};
