import type {
  AuthRealm,
  CancelBlockedReason,
  CheckoutStep,
  CheckoutUnavailableCode,
  CodGuestVerificationMode,
  CodPayoutMethod,
  FulfillmentStatus,
  OrderAction,
  OrderChannel,
  OrderStatus,
  PaymentAttentionKind,
  PaymentMethodType,
  PaymentProvider,
  PaymentStatus,
  RefundAction,
  RefundReason,
  RefundStatus,
  ReservationStatus,
  ReturnResolution,
  ReturnStatus,
  SettlementStatus,
  ShopperRefundState,
  SplitBasis,
  SplitMode,
  SplitScope,
  TransferStatus,
  LedgerCheckUnit,
  VerifyPaymentOutcome,
  WebhookStatus,
} from '../enums';
import type { PriceBreakdown, PriceComponent } from './pricing';
import type { CartIssueDto } from './cart';

/**
 * Prompt 9A — orders, the payment ledger and the Razorpay Route split.
 *
 * THE FIVE LAWS these types exist to enforce:
 *
 *  L1 the client never sends an amount — no DTO below accepts one on the way in;
 *  L2 an order is immutable money — `breakdown` is the frozen `PriceBreakdown`, replayed on read,
 *     never re-quoted;
 *  L3 the webhook is the source of truth — every provider event is persisted before it is acted on;
 *  L4 money movement is double-entry — Order → Payment → PaymentTransfer → Settlement, and
 *     Refund → TransferReversal, with a ledger check that must balance;
 *  L5 nothing is held without a release path — every reservation carries an expiry and a reason.
 */

/* ----------------------------------------------------------------- orders */

export interface OrderItemDto {
  id: string;
  productId: string;
  variantId: string | null;
  sku: string;
  productName: string;
  variantName: string | null;
  brandName: string | null;
  imageUrl: string | null;
  optionLabels: { label: string; value: string }[];
  qty: number;
  unitPricePaise: number;
  baseUnitPricePaise: number;
  lineSubtotalPaise: number;
  lineDiscountPaise: number;
  taxablePaise: number;
  taxPaise: number;
  taxRateBp: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  hsnCode: string | null;
  lineTotalPaise: number;
  /** The per-line components frozen at placement — never recomputed. */
  components: PriceComponent[];
  isMadeToOrder: boolean;
  leadTimeDays: number | null;
  fulfilledQty: number;
  cancelledQty: number;
  refundedQty: number;
  refundedAmountPaise: number;
  position: number;
}

export interface OrderAddressDto {
  type: 'SHIPPING' | 'BILLING';
  fullName: string;
  phone: string;
  altPhone: string | null;
  line1: string;
  line2: string | null;
  landmark: string | null;
  city: string;
  state: string;
  stateCode: string;
  pincode: string;
  country: string;
  deliveryInstructions: string | null;
}

export interface OrderTimelineEntryDto {
  id: string;
  fromStatus: OrderStatus | null;
  toStatus: OrderStatus;
  /**
   * A-200: what the entry's writer noted. A shopper (`GET /me/orders/{orderNumber}/timeline`,
   * `POST /orders/track`) reads it only when `noteIsCustomerVisible`, else null; staff read all.
   */
  note: string | null;
  actorType: string;
  /**
   * A-200: who wrote the entry; null for a shopper on every entry the customer did not write, and
   * on `POST /orders/track` null on every entry, the customer's own too.
   */
  actorName: string | null;
  isCustomerVisible: boolean;
  /**
   * A-200: whether the customer reads `note`: the customer or the shop itself wrote it, or staff
   * chose to show it. A note staff wrote is for the team unless they did; an unmarked cancellation
   * (staff cancels were written by the system before) only when the customer cancelled.
   */
  noteIsCustomerVisible?: boolean;
  createdAt: string;
}

export interface OrderDto {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  fulfillmentStatus: FulfillmentStatus;
  channel: OrderChannel;
  currency: 'INR';
  isGuest: boolean;
  customerId: string | null;
  contactEmail: string | null;
  contactPhone: string | null;

  items: OrderItemDto[];
  shippingAddress: OrderAddressDto | null;
  billingAddress: OrderAddressDto | null;

  subtotalPaise: number;
  discountPaise: number;
  shippingPaise: number;
  taxPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  roundingPaise: number;
  grandTotalPaise: number;
  totalSavingsPaise: number;
  paidPaise: number;
  refundedPaise: number;
  duePaise: number;

  couponCode: string | null;
  placeOfSupply: string;
  /** The whole frozen breakdown, exactly as the engine produced it at placement (L2). */
  breakdown: PriceBreakdown;
  pricingEngineVersion: string;

  customerNote: string | null;
  giftMessage: string | null;
  estimatedDeliveryMinDays: number | null;
  estimatedDeliveryMaxDays: number | null;

  placedAt: string | null;
  confirmedAt: string | null;
  cancelledAt: string | null;
  /**
   * Why the order WAS cancelled (a refund reason code), once it is. A-200: a shopper reads it only
   * when they cancelled the order themselves, or staff chose to show them why; else null.
   */
  cancelReason: string | null;
  /**
   * BC-9: whether `POST /me/orders/{orderNumber}/cancel` would accept this order now - the same
   * rule the endpoint enforces. A hint: a change in between still answers 409.
   */
  cancellable: boolean;
  /** BC-9: why not, when `cancellable` is false; null when it is true. */
  cancelBlockedReason: CancelBlockedReason | null;
  /**
   * A-037: until when the shopper may still cancel this order by themselves (the payment
   * settings' cancellation window, counted from `placedAt`); null when no window applies - the
   * order is not cancellable, not yet confirmed, or seen by staff, who may cancel at any time.
   */
  cancellableUntil: string | null;
  /**
   * Phase 3 - the money going back on this order, as the shopper is told it; null when no refund
   * was ever asked for (rejected and cancelled refunds do not count).
   */
  refund: ShopperRefundDto | null;
  /**
   * D2: the order's returns, newest first, read-only (a return starts by contacting the store).
   * Only `GET /me/orders/{orderNumber}` carries it; an order with none has `[]`.
   */
  returns?: ShopperReturnDto[];
  expiresAt: string | null;
  createdAt: string;
  version: number;
}

/**
 * D2: one of the order's returns, as the shopper is told it (docs/handoff/STOREFRONT.md has the
 * words for each status). Staff raise and run returns; this never carries a note, a reason or a
 * name staff typed.
 */
export interface ShopperReturnDto {
  returnNumber: string;
  /** Where it stands: the storefront words each one (COMPLETING reads as being completed). */
  status: ReturnStatus;
  /** REFUND: the money goes back to how it was paid; EXCHANGE: a replacement; NONE: neither. */
  resolution: ReturnResolution;
  /** When it was raised. */
  requestedAt: string;
  /** When the goods are collected, once arranged; a day given without a time is 00:00 IST. */
  pickupAt: string | null;
  /** When it was completed; null until then. */
  completedAt: string | null;
  items: ShopperReturnItemDto[];
  /**
   * Its refund, as `OrderDto.refund` tells a refund (state, amount, date): null until the refund
   * is raised as the return is completed, and for an exchange or a return closed without one.
   */
  refund: ShopperRefundDto | null;
}

/** D2: one line of a return, as the shopper is told it. */
export interface ShopperReturnItemDto {
  orderItemId: string;
  sku: string;
  productName: string;
  variantName: string | null;
  /** Units asked to come back. */
  qtyRequested: number;
  /**
   * Units the return covers now: those asked for until it is approved, then those approved, then
   * those that arrived; 0 once it is rejected or cancelled.
   */
  qty: number;
}

/** Phase 3 - the refunds of an order, summed up for the shopper (docs/handoff/STOREFRONT.md). */
export interface ShopperRefundDto {
  /** The least settled refund decides: ATTENTION, then PROCESSING, then REQUESTED, else PROCESSED. */
  state: ShopperRefundState;
  /** Paise still to go back: refunds requested, approved, at Razorpay, or with our team. */
  pendingPaise: number;
  /** Paise already back with the shopper (processed refunds). */
  refundedPaise: number;
  /** When the latest refund was processed; null until one is. */
  lastProcessedAt: string | null;
}

/** What a guest sees from `/orders/track` — deliberately narrower than `OrderDto`. */
export interface OrderTrackingDto {
  orderNumber: string;
  status: OrderStatus;
  fulfillmentStatus: FulfillmentStatus;
  placedAt: string | null;
  estimatedDeliveryMinDays: number | null;
  estimatedDeliveryMaxDays: number | null;
  itemCount: number;
  grandTotalPaise: number;
  timeline: OrderTimelineEntryDto[];
  /** City only — never the full address, and never a phone number or an email. */
  shippingCity: string | null;
}

export interface OrderSummaryDto {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  itemCount: number;
  grandTotalPaise: number;
  placedAt: string | null;
  createdAt: string;
  firstItemName: string | null;
  firstItemImageUrl: string | null;
}

/* --------------------------------------------------------------- checkout */

export interface CheckoutPaymentMethodDto {
  provider: PaymentProvider;
  label: string;
  isAvailable: boolean;
  unavailableReason: string | null;
  /** BC-37: why the method is not offered, as a code; null when it is available. */
  unavailableCode: CheckoutUnavailableCode | null;
  /**
   * A-037: what choosing this method adds to the order - the payment settings' cash on delivery
   * fee for COD, 0 otherwise. Charged with delivery: it is part of `shippingPaise` and taxed like
   * it, so the total below is the engine's, not this fee added to the session's total.
   */
  feePaise: number;
  /** A-037: the order's grand total when paid this way (the breakdown's total plus any fee). */
  grandTotalPaise: number;
}

export interface CheckoutSessionDto {
  id: string;
  step: CheckoutStep;
  cartId: string;
  orderId: string | null;
  /** BC-30: the number of the order this session placed; null until it places one. */
  orderNumber: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  /** BC-36: the shopper's note, from init, PATCH or place; the order copies it. */
  customerNote: string | null;
  shippingAddress: OrderAddressDto | null;
  billingAddress: OrderAddressDto | null;
  sameAsShipping: boolean;
  /** Always a live quote while the session is open; frozen only when the order is placed. */
  breakdown: PriceBreakdown;
  quotedTotalPaise: number;
  quoteHash: string;
  /** True when the live quote no longer matches the one the shopper agreed to. */
  priceChanged: boolean;
  methods: CheckoutPaymentMethodDto[];
  issues: CartIssueDto[];
  isCheckoutReady: boolean;
  etaMinDays: number | null;
  etaMaxDays: number | null;
  codAvailable: boolean;
  /**
   * A-026: true once the session's mobile number was confirmed by a one-time code (it stops being
   * true if the number is changed). Only asked of a guest paying on delivery, and only while the
   * payment settings require it: methods[] COD says CONTACT_UNVERIFIED then.
   */
  contactPhoneVerified: boolean;
  expiresAt: string;
  status: string;
  version: number;
}

/** What the payment widget needs. Note there is no amount the client can influence (L1). */
export interface PlaceOrderResultDto {
  orderId: string;
  orderNumber: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  provider: PaymentProvider;
  providerOrderId: string | null;
  /** Server-computed, echoed only so the widget can display it. */
  amountPaise: number;
  currency: 'INR';
  keyId: string | null;
  prefill: { name: string | null; email: string | null; contact: string | null };
  /**
   * True while the order can still be paid on `providerOrderId`: online and waiting for its
   * payment. False for cash on delivery, once paid or authorised, and (A-080) for an order that
   * failed, expired or was cancelled - its checkout then places a new order.
   */
  requiresPayment: boolean;
}

export interface VerifyPaymentResultDto {
  orderId: string;
  orderNumber: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  /** True when the webhook got there first — the verify call is then a happy no-op (L3). */
  alreadyConfirmed: boolean;
  /**
   * A-031 - what to tell the shopper (docs/handoff/STOREFRONT.md has the words). CONFIRMED only
   * when Razorpay says the payment is captured; PAYMENT_PENDING: ask again (verify is idempotent).
   */
  outcome: VerifyPaymentOutcome;
  /** REFUND_REQUESTED: the amount being returned to the shopper, in paise; null otherwise. */
  refundPaise: number | null;
}

/* ------------------------------------------------------------- payments */

export interface PaymentDto {
  id: string;
  provider: PaymentProvider;
  method: PaymentMethodType | null;
  methodDetail: string | null;
  status: PaymentStatus;
  attemptNumber: number;
  amountPaise: number;
  capturedPaise: number;
  refundedPaise: number;
  feePaise: number | null;
  providerOrderId: string | null;
  providerPaymentId: string | null;
  authorizedAt: string | null;
  capturedAt: string | null;
  failedAt: string | null;
  errorCode: string | null;
  errorDescription: string | null;
  /**
   * A-038 (D3): on a cash-on-delivery payment, who recorded the cash as collected (an admin user
   * id) and the reference they gave; `capturedAt` is when. Null for online payments.
   */
  collectedById: string | null;
  collectionReference: string | null;
  createdAt: string;
}

export interface PaymentTransferDto {
  id: string;
  paymentId: string;
  splitAccountKey: string;
  splitAccountName: string;
  providerTransferId: string | null;
  providerRecipientId: string;
  amountPaise: number;
  feePaise: number | null;
  status: TransferStatus;
  onHold: boolean;
  reversedPaise: number;
  settlementStatus: SettlementStatus | null;
  processedAt: string | null;
  errorCode: string | null;
  errorDescription: string | null;
}

export interface RefundDto {
  id: string;
  refundNumber: string;
  orderId: string;
  paymentId: string;
  amountPaise: number;
  status: RefundStatus;
  reason: RefundReason;
  reasonNote: string | null;
  isFullRefund: boolean;
  providerRefundId: string | null;
  requestedByType: string;
  approvedAt: string | null;
  processedAt: string | null;
  errorCode: string | null;
  errorDescription: string | null;
  /**
   * A-038 (D3): a cash-on-delivery refund is paid by staff outside the system - how, and the
   * payout's reference (the UTR). Null for refunds Razorpay makes.
   */
  payoutMethod: CodPayoutMethod | null;
  payoutReference: string | null;
  /**
   * A-036: the parts of `amountPaise` that are the order's rather than a line's - the delivery
   * charge before its tax, that tax, and the rounding. 0 when the refund does not return them; a
   * refund of money the order did not take has none.
   */
  shippingPaise: number;
  shippingTaxPaise: number;
  roundingPaise: number;
  createdAt: string;
  /** A-165: its units going back on sale; null when staff did not ask for that. */
  restock?: RefundRestockDto | null;
  /**
   * A-210: what the admin can do to this refund now, from the refund table the routes enforce; a
   * refund held for verification (PENDING_VERIFICATION) lists nothing. A hint: a change in between
   * still answers with the route's refusal.
   */
  allowedActions?: RefundAllowedAction[];
}

/** A-210: one action the admin can take on a refund now. */
export interface RefundAllowedAction {
  action: RefundAction;
}

/** A-165: a refund's units going back on sale, when staff asked for that. */
export interface RefundRestockDto {
  /** Units its lines put back on sale: lines with stock (a made-to-order piece has none). */
  units: number;
  /** How many of them went back so far. */
  restockedUnits: number;
  /** When every one had gone back; null while any has not. */
  restockedAt: string | null;
  /**
   * Refunded, and not every unit went back on sale (a stock change failed): the attention queue
   * lists it (REFUND_NOT_RESTOCKED) until the reconciliation run has put the rest back.
   */
  incomplete: boolean;
}

export interface StockReservationDto {
  id: string;
  variantId: string;
  sku: string | null;
  qty: number;
  status: ReservationStatus;
  reservedAt: string;
  expiresAt: string;
  consumedAt: string | null;
  releasedAt: string | null;
  releaseReason: string | null;
}

/* ------------------------------------------------------------------ split */

export interface SplitAccountDto {
  id: string;
  key: string;
  name: string;
  providerAccountId: string;
  isActive: boolean;
  isPrimary: boolean;
  notes: string | null;
  version: number;
}

export interface SplitRuleDto {
  id: string;
  code: string;
  name: string;
  scope: SplitScope;
  scopeEntityId: string | null;
  basis: SplitBasis;
  mode: SplitMode;
  valuePaise: number | null;
  valueBp: number | null;
  recipientKey: string;
  priority: number;
  isActive: boolean;
  startsAt: string | null;
  endsAt: string | null;
  minOrderPaise: number | null;
  maxTransferPaise: number | null;
  onHold: boolean;
  onHoldUntil: string | null;
  notes: string | null;
  version: number;
}

/** One line of the computed split. Zero-value rows are kept for audit but never sent to a provider. */
export interface SplitAllocationDto {
  id?: string;
  splitAccountKey: string;
  splitAccountName: string;
  providerAccountId: string;
  splitRuleCode: string | null;
  orderItemId: string | null;
  amountPaise: number;
  basisAmountPaise: number;
  mode: SplitMode;
  sequence: number;
  isRemainder: boolean;
  /** Why an allocation ended up at zero, or was clamped. */
  note: string | null;
}

export interface SplitPreviewDto {
  transferablePaise: number;
  allocations: SplitAllocationDto[];
  /** Always equals `transferablePaise`; a mismatch throws SPLIT_INVARIANT_VIOLATION (L4). */
  allocatedPaise: number;
  rulesApplied: { code: string; scope: SplitScope; mode: SplitMode; priority: number }[];
}

/* ---------------------------------------------------------------- webhook */

export interface WebhookEventDto {
  id: string;
  provider: string;
  providerEventId: string;
  eventType: string;
  signatureValid: boolean;
  status: WebhookStatus;
  attempts: number;
  relatedEntityType: string | null;
  relatedEntityId: string | null;
  receivedAt: string;
  processedAt: string | null;
  errorMessage: string | null;
}

/* --------------------------------------------------------------- integrity */

export interface LedgerCheckDto {
  orderId: string;
  orderNumber: string;
  ok: boolean;
  checks: {
    name: string;
    ok: boolean;
    expected: number;
    actual: number;
    message: string;
    /** BC-42 - `money`: expected and actual are paise; `count`: they count things. */
    unit: LedgerCheckUnit;
  }[];
}

export interface ReconciliationReportDto {
  scanned: number;
  confirmed: number;
  released: number;
  expired: number;
  /** Kept with their holds: a payment is authorised, or a failed one may still be (A-015). */
  waiting: number;
  /** Left as they were: Razorpay could not be asked, or a step failed. The next run asks again. */
  unreachable: number;
  capturedWithoutTransfers: string[];
  allocationMismatches: string[];
  /**
   * Holds closed orders still keep after this run gave back every one it could (the Phase 3
   * sweep): more than zero needs a person.
   */
  orphanReservations: number;
  /** A-040 - closed orders (inside the capture window) asked about at Razorpay by this run. */
  closedChecked: number;
  /**
   * Refunds this run asked for: money that reached an order closed first (A-016), and a cancelled
   * order's refund its cancel never got to ask for (the Phase 3 sweep).
   */
  refundsRequested: number;
  /** A-040 - captured payments with no Route transfers whose follow-up steps were made due. */
  transfersRepaired: number;
  /** A-040 - steps of the run that failed; the rest still ran. Empty when all went well. */
  stepsFailed: string[];
  /** A-027 - DRAFT orders whose placement died, expired with their holds given back. */
  draftsExpired: number;
  /** A-027 - variants whose `reservedQty` is not the sum of their RESERVED holds. */
  reservedMismatches: { variantId: string; sku: string; reservedQty: number; heldQty: number }[];
}

/* -------------------------------------------------- the attention queue (BC-40) */

/** What every entry of the attention queue says (BC-40, BC-41). */
export interface PaymentAttentionEntryBase {
  kind: PaymentAttentionKind;
  /** BC-41 - the order the entry is about; null only for an event no order was tied to. */
  orderId: string | null;
  orderNumber: string | null;
  /** Staff words: what happened and what to do. */
  reason: string;
  /** Whether the entry offers a retry button; false means a sweep or a person settles it. */
  canRetry: boolean;
}

export interface PaymentAttentionRefundDto extends PaymentAttentionEntryBase {
  id: string;
  refundNumber: string;
  status: RefundStatus;
  amountPaise: number;
  executionAttempt: number;
  executionLockedAt: string | null;
  providerRefundId: string | null;
  /** H7 - held capacity is why an order may refuse a further refund. */
  capacityHeldPaise: number;
  /** A-165: its units going back on sale (REFUND_NOT_RESTOCKED says how many did). */
  restock?: RefundRestockDto | null;
  /** A-210: what the admin can do to this refund now, as `RefundDto.allowedActions` says. */
  allowedActions?: RefundAllowedAction[];
}

export interface PaymentAttentionReversalDto extends PaymentAttentionEntryBase {
  id: string;
  refundNumber: string | null;
  status: string;
  amountPaise: number;
  error: string | null;
}

export interface PaymentAttentionStockDto extends PaymentAttentionEntryBase {
  id: string;
  orderStatus: OrderStatus;
  variantId: string;
  qty: number;
  status: ReservationStatus;
}

export interface PaymentAttentionTransferDto extends PaymentAttentionEntryBase {
  id: string;
  accountKey: string;
  status: TransferStatus;
  amountPaise: number;
  providerTransferId: string | null;
  sentAt: string | null;
  error: string | null;
}

export interface PaymentAttentionWebhookDto extends PaymentAttentionEntryBase {
  id: string;
  eventType: string;
  attempts: number;
  error: string | null;
}

export interface PaymentAttentionOrderDto extends PaymentAttentionEntryBase {
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  /** FOLLOW_UP_FAILING: how many times the steps ran, and the last reason. */
  followUpAttempts: number;
  error: string | null;
}

/**
 * A-038 (D3): COD_UNCOLLECTED - a cash-on-delivery order delivered more than the settings'
 * `codCollectionAlertDays` ago whose cash nobody has recorded as collected.
 */
export interface PaymentAttentionCodDto extends PaymentAttentionEntryBase {
  status: OrderStatus;
  /** What the crew or courier should have collected. */
  duePaise: number;
  /** When the order was delivered (the status history's DELIVERED). */
  deliveredAt: string;
  daysSinceDelivery: number;
}

/**
 * A-129: OUTBOX_DEAD - a background update that failed on every attempt it had, so the search
 * index or the storefront may be stale. `orderId`/`orderNumber` are set when it was about an
 * order (a confirmed order's counters), null otherwise.
 */
export interface PaymentAttentionOutboxDto extends PaymentAttentionEntryBase {
  id: string;
  /** What the update was: 'product.changed', 'content.changed', 'order.confirmed' ... */
  topic: string;
  /** The record it was about: 'Product', 'Page', 'Order' ... and its id. */
  aggregateType: string;
  aggregateId: string;
  attempts: number;
  /** The last failure, as the delivery recorded it. */
  error: string | null;
  /** When its last attempt failed (ISO). */
  failedAt: string;
}

/**
 * A-020 (lead decision D5): SIGN_IN_MANY_CLIENTS - an account that saw failed sign-ins from more
 * than `LOGIN_ALARM_CLIENTS` browsers or networks within `LOGIN_ALARM_WINDOW_MINUTES`. Nobody is
 * locked out: each client is slowed down on its own. Listed for `LOGIN_THROTTLE_DECAY_HOURS`
 * after the alarm, or until a super admin clears the account's sign-in blocks. `orderId` and
 * `orderNumber` are null; `canRetry` is false.
 */
export interface PaymentAttentionSignInDto extends PaymentAttentionEntryBase {
  realm: AuthRealm;
  /** The AdminUser or Customer id: the admin user's or the customer's page. */
  accountId: string;
  /** Who the account is, in words: its email, else its phone; null when it no longer has one. */
  account: string | null;
  /** How many clients had failed within the window when the alarm sounded. */
  clients: number;
  /** When it last sounded (it sounds again each window while the failures go on). */
  raisedAt: string;
}

/**
 * A-020 (lead decision D5): OTP_CEILING_REACHED - a number or address sent the hourly ceiling of
 * one-time codes (`OTP_DESTINATION_MAX_PER_HOUR`) in the last hour, from every client together;
 * each requester also has budgets of its own, so this took several. Nobody can get a code for it
 * until the hour has passed. Listed while it lasts; `orderId` and `orderNumber` are null.
 */
export interface PaymentAttentionOtpDto extends PaymentAttentionEntryBase {
  /** The phone number (digits) or email address. */
  destination: string;
  /** Codes sent to it in the last hour. */
  sent: number;
  ceiling: number;
}

/**
 * A-318: one list of the attention queue in numbers. A list carries at most its first entries in
 * its own order (each list says which); `total` says how many it has in all.
 */
export interface PaymentAttentionCountDto {
  /** Every entry of the list this viewer would see, listed or not. */
  total: number;
  /** True when the list carries fewer entries than `total`: it is cut, not whole. */
  truncated: boolean;
}

/**
 * A-318: beside each list that stops at a cap, how many entries it has in all and whether it is
 * cut. `refunds`, `reversals`, `transfers`, `webhooks` and `orders` carry their latest 200:
 * `refunds`, `transfers` and `orders` by when they last changed, `reversals` by when they were
 * made, `webhooks` by when they were received. `stock` carries the oldest 100 of each of its two
 * kinds (by when the stock was held), `outbox` the latest 100 to fail, `signIns` the latest 100
 * alarms and `oneTimeCodes` the busiest 100 numbers and addresses.
 */
export interface PaymentAttentionCountsDto {
  refunds: PaymentAttentionCountDto;
  reversals: PaymentAttentionCountDto;
  stock: PaymentAttentionCountDto;
  transfers: PaymentAttentionCountDto;
  webhooks: PaymentAttentionCountDto;
  orders: PaymentAttentionCountDto;
  outbox: PaymentAttentionCountDto;
  signIns: PaymentAttentionCountDto;
  oneTimeCodes: PaymentAttentionCountDto;
}

/** `GET /api/v1/admin/payments/attention` (BC-40). */
export interface PaymentAttentionDto {
  refunds: PaymentAttentionRefundDto[];
  reversals: PaymentAttentionReversalDto[];
  stock: PaymentAttentionStockDto[];
  transfers: PaymentAttentionTransferDto[];
  webhooks: PaymentAttentionWebhookDto[];
  orders: PaymentAttentionOrderDto[];
  /** A-038: delivered cash-on-delivery orders whose cash is not recorded. */
  cod: PaymentAttentionCodDto[];
  /** A-129: background updates that failed on every attempt, newest first (at most 100). */
  outbox: PaymentAttentionOutboxDto[];
  /**
   * A-020: accounts failing to sign in from many clients - an admin account's only to staff
   * holding `system.user.read`, a customer's only to staff holding `order.customer.read`.
   */
  signIns: PaymentAttentionSignInDto[];
  /**
   * A-020: numbers and addresses at the hourly ceiling of one-time codes - only to staff holding
   * `order.customer.read` (a number or address is personal data).
   */
  oneTimeCodes: PaymentAttentionOtpDto[];
  /** A-318: how many entries each capped list has in all, and whether it is cut. */
  counts?: PaymentAttentionCountsDto;
  /**
   * Every entry this viewer sees, also those past a list's cap (A-318: `counts`); before A-318,
   * only the entries listed.
   */
  total: number;
}

/**
 * `POST /api/v1/admin/orders/{id}/cod-collected` (A-038, D3): the cash recorded, once. Its
 * transaction touches only the COD payment and the order's money - no status, stock or transfer.
 */
export interface CodCollectionDto {
  orderId: string;
  orderNumber: string;
  paymentId: string;
  amountPaise: number;
  collectedAt: string;
  collectedById: string | null;
  reference: string | null;
}

/* ------------------------------------------------------- payment settings */

/**
 * `GET` and `PUT /api/v1/admin/payments/settings` (A-037). Every field is in effect: checkout, the
 * split engine, cancellation and the worker read these (cached for at most 30 s, dropped at once
 * by a change), never the env. `availability` says what this server can do whatever is chosen.
 */
export interface PaymentSettingsDto {
  /**
   * Split the online payments of orders placed from now on with the Route partners. Orders placed
   * while it was on keep their split; in effect only while `availability.split` is true.
   */
  splitEnabled: boolean;
  codEnabled: boolean;
  /** The largest order, fee included, that may be paid on delivery. */
  codMaxOrderPaise: number;
  /** Added to cash-on-delivery orders with delivery: part of `shippingPaise`, taxed like it. */
  codFeePaise: number;
  /** The methods checkout offers; RAZORPAY also needs `availability.onlinePayments`. */
  methodsEnabled: PaymentProvider[];
  captureMode: 'AUTOMATIC' | 'MANUAL';
  /** A-015: how long after a payment is created it can still be captured. */
  captureWindowMinutes: number;
  /** How long a checkout session and an unpaid order keep their stock and coupon holds. */
  holdMinutes: number;
  /** Hours after placing in which a shopper may cancel a confirmed order; 0 = only staff can. */
  cancellationWindowHours: number;
  /** Always true: COD orders are confirmed when placed (no staff-confirmation hold is built). */
  autoConfirmCod: boolean;
  /**
   * A-026 (D2): how many undelivered cash-on-delivery orders one phone number, one email address
   * and one device may have at once, and one connection may place in 24 hours. Above any of them
   * COD is not offered (`OPEN_ORDER_LIMIT`). A connection that is not a public address (loopback,
   * a private network) is never counted: behind a misconfigured proxy every shopper shares it.
   */
  codMaxOpenPerPhone: number;
  codMaxOpenPerEmail: number;
  codMaxOpenPerDevice: number;
  codMaxPerIpPerDay: number;
  /**
   * A-026 (D2): OTP - a guest confirms their mobile number with a one-time code before paying on
   * delivery (`CONTACT_UNVERIFIED` until they do). Refused while no code can reach a shopper
   * (`availability.otpDelivery` false), and not in effect if that changes later.
   */
  codGuestVerification: CodGuestVerificationMode;
  /**
   * A-038 (D3): days after delivery before a COD order whose cash nobody recorded as collected is
   * put on the attention queue (COD_UNCOLLECTED).
   */
  codCollectionAlertDays: number;
  availability: {
    /** False while Razorpay is not enabled on this server: RAZORPAY is then never offered. */
    onlinePayments: boolean;
    /** False while Route is not configured on this server: no order is split. */
    split: boolean;
    /** False while a one-time code cannot reach a shopper (production with the log OTP driver). */
    otpDelivery: boolean;
  };
}

/** `POST /api/v1/checkout/{sessionId}/contact/code` (A-026): where the code went. */
export interface CheckoutContactCodeDto {
  /** The session's mobile number, masked to its last four digits. */
  destination: string;
  channel: 'SMS';
  expiresInSeconds: number;
  resendAfterSeconds: number;
  /** Development and test only: the code itself, so the flow runs without an SMS provider. */
  devCode?: string;
}

/* ------------------------------------------------------------------ admin */

export interface AdminOrderRowDto {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  fulfillmentStatus: FulfillmentStatus;
  customerName: string | null;
  customerEmail: string | null;
  isGuest: boolean;
  itemCount: number;
  grandTotalPaise: number;
  paidPaise: number;
  refundedPaise: number;
  couponCode: string | null;
  channel: OrderChannel;
  hasFailedTransfer: boolean;
  placedAt: string | null;
  createdAt: string;
}

export interface AdminOrderDetailDto extends AdminOrderRowDto {
  order: OrderDto;
  payments: PaymentDto[];
  transfers: PaymentTransferDto[];
  allocations: SplitAllocationDto[];
  reservations: StockReservationDto[];
  refunds: RefundDto[];
  timeline: OrderTimelineEntryDto[];
  integrity: LedgerCheckDto;
  /**
   * D10 (UX-03, BC-49): what the admin can do to this order now, from the same tables and rules
   * the routes enforce. A hint: a change in between still answers with the route's refusal.
   */
  allowedActions?: OrderAllowedAction[];
}

/** D10: one action the admin can take now; CHANGE_STATUS names the statuses it may set. */
export interface OrderAllowedAction {
  action: OrderAction;
  toStatuses?: OrderStatus[];
  /**
   * RAISE_RETURN only (A-047): true when the return window has closed, so the route raises a
   * return only when asked for a late one (`outsideWindow: true`); absent while it is open.
   */
  outsideWindow?: boolean;
}
