import type {
  CourierStrategy,
  DocumentType,
  NdrAction,
  NdrStatus,
  NotificationChannel,
  NotificationEvent,
  NotificationStatus,
  PackagingType,
  ProviderFailureKind,
  ProviderOperationStatus,
  ReturnAction,
  ReturnItemCondition,
  ReturnReason,
  ReturnResolution,
  ReturnStatus,
  ShipmentAction,
  ShipmentDirection,
  ShipmentEventSource,
  ShipmentStatus,
  ShippingProviderDriver,
} from '../enums';

/**
 * Prompt 9B — fulfilment, shipments, returns, documents and notifications.
 *
 * THE RULE THAT SHAPES EVERY TYPE BELOW: **the local Shipment is the source of truth.** Provider
 * identifiers (`providerOrderId`, `providerShipmentId`, `awbNumber`, `providerStatus`) are external
 * references we store so we can talk to the courier, not fields we take orders from. A courier
 * renaming a status, or returning one we have never seen, must never be able to corrupt an order.
 *
 * THE OTHER RULE: **nothing here re-prices anything.** A shipping provider's charge is an
 * operational cost recorded on the shipment; the customer's frozen order total (Prompt 9A, law L2)
 * is untouchable.
 */

/* ---------------------------------------------------------------- provider */

export interface ProviderCapabilities {
  supportsForwardShipment: boolean;
  supportsReversePickup: boolean;
  supportsNdr: boolean;
  supportsExchange: boolean;
  supportsTracking: boolean;
  supportsLabel: boolean;
  supportsManifest: boolean;
  supportsCod: boolean;
  supportsCancellation: boolean;
  supportsServiceability: boolean;
  supportsPickupLocations: boolean;
}

export interface ShippingProviderDto {
  id: string;
  code: string;
  name: string;
  driver: ShippingProviderDriver;
  isActive: boolean;
  isDefault: boolean;
  /** True once credentials are present. The credentials themselves are never returned. */
  isConfigured: boolean;
  capabilities: ProviderCapabilities;
  lastHealthyAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  notes: string | null;
  version: number;
}

export interface ProviderHealthDto {
  code: string;
  driver: ShippingProviderDriver;
  reachable: boolean;
  authenticated: boolean;
  checkedAt: string;
  message: string;
  /** Present only when the driver could not be reached — never a credential. */
  failureKind: ProviderFailureKind | null;
}

export interface ProviderOperationDto {
  id: string;
  providerCode: string;
  operation: string;
  entityType: string;
  entityId: string;
  status: ProviderOperationStatus;
  attempt: number;
  failureKind: ProviderFailureKind | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/* ------------------------------------------------------- pickup locations */

export interface PickupLocationDto {
  id: string;
  code: string;
  name: string;
  providerCode: string | null;
  /** The provider's own name for this pickup point, which its API addresses it by. */
  providerLocationId: string | null;
  contactName: string;
  phone: string;
  email: string | null;
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  stateCode: string;
  pincode: string;
  country: string;
  isActive: boolean;
  isDefault: boolean;
  version: number;
}

/* ---------------------------------------------------------- serviceability */

export interface CourierOptionDto {
  courierId: string;
  courierName: string;
  service: string | null;
  estimatedDeliveryDays: number | null;
  estimatedDeliveryDate: string | null;
  estimatedPickupDate: string | null;
  /** What the courier charges US. Never added to the customer's frozen order total. */
  chargePaise: number;
  codAvailable: boolean;
  codChargePaise: number;
  reversePickupAvailable: boolean;
  rating: number | null;
  /** An opaque handle for the follow-up call. Never the provider's raw payload. */
  providerRawReference: string | null;
  providerCode: string;
  isRecommended: boolean;
  recommendationReason: string | null;
}

export interface ServiceabilityResultDto {
  providerCode: string;
  pickupPincode: string;
  deliveryPincode: string;
  isServiceable: boolean;
  codAvailable: boolean;
  options: CourierOptionDto[];
  strategy: CourierStrategy;
  checkedAt: string;
  message: string | null;
}

/* ---------------------------------------------------------------- shipment */

export interface ShipmentItemDto {
  id: string;
  orderItemId: string;
  sku: string;
  productName: string;
  variantName: string | null;
  qty: number;
}

export interface ShipmentEventDto {
  id: string;
  status: ShipmentStatus | null;
  providerStatus: string | null;
  providerStatusCode: string | null;
  description: string;
  location: string | null;
  source: ShipmentEventSource;
  occurredAt: string;
  isCustomerVisible: boolean;
}

export interface ShipmentPackageDto {
  weightGrams: number;
  lengthMm: number;
  widthMm: number;
  heightMm: number;
  packageCount: number;
  packagingType: PackagingType;
  declaredValuePaise: number;
}

/**
 * BC-65 - what every admin route that answers a parcel answers: `GET /admin/shipments` and
 * `/{shipmentNumber}`, each write (the draft and the one-dialog booking, AWB, pickup, status, sync,
 * cancel) and an order's parcels (`GET /admin/orders/{orderNumber}/shipments`). Its Zod twin is
 * `shipmentDtoSchema` (@shared/schemas/fulfilment).
 */
export interface ShipmentDto {
  id: string;
  shipmentNumber: string;
  orderId: string;
  orderNumber: string;
  direction: ShipmentDirection;
  status: ShipmentStatus;

  providerCode: string;
  providerOrderId: string | null;
  providerShipmentId: string | null;
  providerCourierId: string | null;
  providerCourierName: string | null;
  awbNumber: string | null;
  /** The courier's own words, kept purely for diagnostics. Never drives a transition alone. */
  providerStatus: string | null;
  providerStatusCode: string | null;

  isCod: boolean;
  codAmountPaise: number;
  /** Operational cost, not customer money. */
  shippingCostPaise: number;

  package: ShipmentPackageDto;
  pickupLocationCode: string | null;
  pickupScheduledAt: string | null;
  pickupTokenNumber: string | null;

  estimatedDeliveryAt: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;

  labelDocumentId: string | null;
  manifestDocumentId: string | null;

  lastSyncedAt: string | null;
  items: ShipmentItemDto[];
  events: ShipmentEventDto[];
  version: number;
  createdAt: string;
  /** B4 (UX-46): where the customer follows a hand-arranged parcel, when staff gave a link. */
  trackingUrl?: string | null;
  /** D10 (UX-03, BC-49): what the admin can do to this parcel now, from the shipment table. */
  allowedActions?: ShipmentAllowedAction[];
  /**
   * BC-65: the fields below are sent by every admin route too, as they were before BC-65
   * (`shipmentDtoSchema` in @shared/schemas/fulfilment requires them). The courier's name, the
   * same as `providerCourierName`: the one the courier gave, or staff for a hand-arranged parcel.
   */
  courierName?: string | null;
  /** BC-65: the same as `package.weightGrams`. */
  weightGrams?: number;
  /** BC-65: the same as `package.packageCount`. */
  packageCount?: number;
  /** BC-65: the same as `package.packagingType`. */
  packagingType?: PackagingType;
  /** BC-65: the note staff kept on the parcel; never shown to the customer. */
  internalNote?: string | null;
  /** BC-65: the parcel's failed deliveries still waiting on a decision (OPEN or ACTION_REQUESTED). */
  openNdrs?: number;
}

/** D10: one action the admin can take on a parcel now; CHANGE_STATUS names its statuses. */
export interface ShipmentAllowedAction {
  action: ShipmentAction;
  toStatuses?: ShipmentStatus[];
}

/**
 * What a customer is allowed to see. No provider ids, no cost, no internal notes. BC-34: this is
 * exactly what `GET /me/orders/{orderNumber}/shipments` answers (one per parcel).
 */
export interface ShipmentTrackingDto {
  shipmentNumber: string;
  status: ShipmentStatus;
  courierName: string | null;
  awbNumber: string | null;
  estimatedDeliveryAt: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
  /**
   * B4 (UX-46): the courier's own tracking page for a hand-arranged parcel, an https link; null
   * when staff gave none (track by `awbNumber` then).
   */
  trackingUrl?: string | null;
  items: { qty: number; sku: string; productName: string; variantName: string | null }[];
  /**
   * The customer-visible events, oldest first, in the same words as `PublicShipmentTrackingDto`:
   * an entry staff or the system wrote says the standard words for its status and no `location` (a
   * cancel reason, a manual description or place, an NDR note never appear); a courier's scan
   * keeps the courier's own words and place.
   */
  timeline: {
    status: ShipmentStatus | null;
    description: string;
    location: string | null;
    occurredAt: string;
  }[];
}

/**
 * BC-47 - exactly what `GET /track/shipments/{awb}` answers anyone holding the tracking number
 * (`publicShipmentTrackingDtoSchema` in @shared/schemas/fulfilment): the parcel's progress and
 * nothing that identifies the buyer - no shipment or order number, no items, no address, no name,
 * no amount. `status` is any shipment status: on its way, delivered, coming back to us
 * (RTO_INITIATED), back with us (RTO_DELIVERED), lost, or cancelled (CANCELLATION_REQUESTED,
 * CANCELLED).
 */
export interface PublicShipmentTrackingDto {
  awbNumber: string;
  status: ShipmentStatus;
  courierName: string | null;
  estimatedDeliveryAt: string | null;
  /** Set once the parcel was delivered. */
  deliveredAt: string | null;
  /**
   * B4 (UX-46): the courier's own tracking page for a hand-arranged parcel, an https link; null
   * when staff gave none.
   */
  trackingUrl: string | null;
  /**
   * The customer-visible events, oldest first. An entry staff or the system wrote says the standard
   * words for its status and no `location` (a cancel reason, a manual description or place, an NDR
   * note never appear); a courier's scan keeps the courier's own words and place.
   */
  timeline: {
    status: ShipmentStatus | null;
    description: string;
    location: string | null;
    occurredAt: string;
  }[];
}

/* --------------------------------------------------------------------- NDR */

/**
 * BC-66 - one failed delivery waiting on, or given, a decision: what `GET /admin/ndr` answers per
 * row. Its Zod twin is `ndrRecordDtoSchema` (@shared/schemas/fulfilment).
 */
export interface NdrRecordDto {
  id: string;
  shipmentId: string;
  shipmentNumber: string;
  orderNumber: string;
  awbNumber: string | null;
  reason: string;
  reasonCode: string | null;
  attemptCount: number;
  status: NdrStatus;
  actionTaken: NdrAction | null;
  actionNote: string | null;
  actedById: string | null;
  actedAt: string | null;
  raisedAt: string;
  /** BC-66: the order the parcel belongs to (`GET /admin/orders/{id}`). */
  orderId?: string;
  /** BC-66: the courier's own id for this failed delivery; null for one recorded here. */
  providerNdrId?: string | null;
  /** BC-66: when the record was written. */
  createdAt?: string;
  /** BC-66: when the record last changed. */
  updatedAt?: string;
  /**
   * BC-66: the parcel, as `GET /admin/ndr` answered it before BC-66.
   * @deprecated Until Phase 8: read `shipmentNumber`, `awbNumber` and `orderId` instead.
   */
  shipment?: { shipmentNumber: string; awbNumber: string | null; orderId: string };
  /**
   * A-210: the decisions `POST /admin/ndr/{id}/action` accepts now: every action while the NDR
   * still waits on an outcome (OPEN, ACTION_REQUESTED or RTO) and its parcel is UNDELIVERED; none
   * otherwise (settled, or its parcel moved on: out for delivery again, on its way back). A hint: a
   * change in between still answers with the route's refusal.
   */
  allowedActions?: NdrAllowedAction[];
}

/** A-210: one decision the admin can record on a failed delivery now. */
export interface NdrAllowedAction {
  action: NdrAction;
}

/** BC-66 - what `POST /admin/ndr/{id}/action` answers: the record, decided. */
export interface NdrActionResultDto extends NdrRecordDto {
  /**
   * True when the courier accepted the decision. False when it could not act on one, or refused
   * it: the decision is recorded all the same.
   */
  providerAccepted: boolean;
}

/* ----------------------------------------------------------------- returns */

export interface ReturnItemDto {
  id: string;
  orderItemId: string;
  sku: string;
  productName: string;
  variantName: string | null;
  qtyRequested: number;
  qtyApproved: number;
  qtyReceived: number;
  qtyRestocked: number;
  condition: ReturnItemCondition;
  inspectionNote: string | null;
  /** Taken from the FROZEN order line. Never recomputed. */
  refundableAmountPaise: number;
  refundableTaxPaise: number;
}

/**
 * BC-65 sibling - what every admin route that answers a return answers: `GET /admin/returns` and
 * `/{returnNumber}`, the raise (`POST /admin/orders/{orderNumber}/returns`) and each step (approve,
 * reject, pickup, receive, inspect, cancel, complete). Its Zod twin is `returnRequestDtoSchema`
 * (@shared/schemas/fulfilment).
 */
export interface ReturnRequestDto {
  id: string;
  returnNumber: string;
  orderId: string;
  orderNumber: string;
  customerId: string | null;
  status: ReturnStatus;
  reason: ReturnReason;
  reasonNote: string | null;
  resolution: ReturnResolution;
  isExchange: boolean;

  items: ReturnItemDto[];
  /** The reverse shipment, once one exists: the latest of `shipments`; null while there is none. */
  shipmentId: string | null;
  shipmentNumber: string | null;
  refundId: string | null;

  requestedAmountPaise: number;
  approvedAmountPaise: number;
  refundedAmountPaise: number;

  requestedByType: string;
  approvedById: string | null;
  approvedAt: string | null;
  rejectedReason: string | null;
  receivedAt: string | null;
  inspectedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  version: number;
  /** D2 (A-047): who collects the goods (a courier's name, "our van"), as staff recorded it. */
  pickupBy?: string | null;
  /** D2: when they collect them (a day given without a time is 00:00 IST that day). */
  pickupAt?: string | null;
  /** D10 (UX-03, BC-49): what the admin can do to this return now, from the return table. */
  allowedActions?: ReturnAllowedAction[];
  /**
   * BC-65 sibling: the fields below are sent by every admin route too, as they were before
   * (`returnRequestDtoSchema` in @shared/schemas/fulfilment requires them). When the return was
   * raised: the same as `createdAt`.
   */
  requestedAt?: string;
  /** BC-65 sibling: the return's own parcels (reverse shipments), oldest first; `[]` when none. */
  shipments?: ReturnShipmentDto[];
}

/** BC-65 sibling: one parcel a return's goods travel in, as the admin return lists it. */
export interface ReturnShipmentDto {
  shipmentNumber: string;
  status: ShipmentStatus;
  awbNumber: string | null;
}

/** D10: one action the admin can take on a return now. */
export interface ReturnAllowedAction {
  action: ReturnAction;
}

/* --------------------------------------------------------------- documents */

/**
 * BC-34: exactly what `GET /me/orders/{orderNumber}/documents` answers, one per tax document. The
 * file is fetched through the authenticated `GET /me/orders/{orderNumber}/invoice`, never a URL.
 */
export interface OrderDocumentDto {
  id: string;
  type: DocumentType;
  documentNumber: string | null;
  totalPaise: number;
  taxPaise: number;
  sizeBytes: number;
  /** SHA-256 of the stored bytes: an invoice that changed is a detectable event. */
  checksum: string;
  issuedAt: string;
  /** BC-68: the refund a credit note was issued for; null on every other document. */
  refundId?: string | null;
}

/* ----------------------------------------------------------- notifications */

export interface NotificationTemplateDto {
  id: string;
  event: NotificationEvent;
  channel: NotificationChannel;
  subject: string | null;
  body: string;
  isActive: boolean;
  version: number;
}

export interface NotificationLogDto {
  id: string;
  event: NotificationEvent;
  channel: NotificationChannel;
  recipient: string;
  /** The subject as sent (clipped to its column), null for channels without one. */
  subject?: string | null;
  status: NotificationStatus;
  orderId: string | null;
  /** UX-16 - the number of the order the message was about; null when it was about none. */
  orderNumber?: string | null;
  shipmentId: string | null;
  error: string | null;
  sentAt: string | null;
  createdAt: string;
}

/* ------------------------------------------------------------- settings */

/**
 * A-185 - what `GET` and `PUT /admin/shipping/settings` answer: the values the server acts on, and
 * what the two defaults may be set to. The courier automation (strategy, NDR policy, tracking
 * polls) arrives with Shiprocket in Phase 10; cash on delivery is the payment settings'.
 */
export interface ShippingSettingsDto {
  /** The courier a shipment uses when it names none; null when no usable courier is the default. */
  defaultProviderCode: string | null;
  /** The pickup point a shipment leaves from when it names none; null when none is set. */
  defaultPickupLocationCode: string | null;
  /** Days after delivery a customer may still return goods (`fulfilment.return_window_days`). */
  returnWindowDays: number;
  options: {
    /** Couriers this server can use now (active, not on hold, never the demo one in production). */
    providers: { code: string; name: string; driver: ShippingProviderDriver }[];
    /** Active pickup points. */
    pickupLocations: { code: string; name: string; city: string }[];
  };
}

/* ---------------------------------------------------------- reconciliation */

export interface ShipmentReconciliationIssueDto {
  shipmentId: string;
  shipmentNumber: string;
  orderNumber: string;
  issue:
    | 'MISSING_PROVIDER_ORDER'
    | 'MISSING_AWB'
    | 'AWB_MISMATCH'
    | 'STALE_LOCAL_STATUS'
    | 'UNKNOWN_PROVIDER_STATUS'
    | 'CANCELLED_LOCALLY_ACTIVE_REMOTELY'
    | 'DUPLICATE_PROVIDER_ORDER'
    | 'DELIVERED_REMOTELY_NOT_LOCALLY'
    | 'RTO_REMOTELY_NOT_LOCALLY';
  detail: string;
  localValue: string | null;
  providerValue: string | null;
  /** True when `repair` can fix it without a human deciding anything. */
  autoRepairable: boolean;
}

export interface ShipmentReconciliationReportDto {
  scanned: number;
  synced: number;
  repaired: number;
  issues: ShipmentReconciliationIssueDto[];
  checkedAt: string;
}

/* ------------------------------------------------------------- reporting */

export interface ShipmentSummaryReportDto {
  byStatus: { status: ShipmentStatus; count: number }[];
  byCourier: { courierName: string; count: number; costPaise: number }[];
  totals: {
    shipments: number;
    delivered: number;
    undelivered: number;
    rto: number;
    returns: number;
    codShipments: number;
    shippingCostPaise: number;
  };
  slaDays: { averageDeliveryDays: number | null; onTimeRateBp: number | null };
}
