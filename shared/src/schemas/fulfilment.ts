import { z } from 'zod';

import {
  COD_PAYOUT_METHODS,
  DOCUMENT_TYPES,
  NDR_ACTIONS,
  NDR_STATUSES,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  PACKAGING_TYPES,
  REFUND_REASONS,
  RETURN_ACTIONS,
  RETURN_ITEM_CONDITIONS,
  RETURN_REASONS,
  RETURN_RESOLUTIONS,
  RETURN_STATUSES,
  SHIPMENT_ACTIONS,
  SHIPMENT_DIRECTIONS,
  SHIPMENT_EVENT_SOURCES,
  SHIPMENT_STATUSES,
  SHIPPING_PROVIDER_DRIVERS,
} from '../enums';
import {
  isDateOnly,
  istDayStart,
  istInstantSchema,
  istLocalToInstant,
  istRangeEndSchema,
  istRangeStartSchema,
} from '../time';
import type {
  NdrActionResultDto,
  NdrAllowedAction,
  NdrRecordDto,
  ReturnAllowedAction,
  ReturnItemDto,
  ReturnRequestDto,
  ReturnShipmentDto,
  ShipmentDto,
} from '../types/fulfilment';

import { indianPhoneSchema, pincodeSchema, stateCodeSchema } from './cart';
import { booleanQuerySchema, idSchema, listQuerySchema, paiseSchema } from './common';

/**
 * R2 — nothing reaches a shipment, return, document or shipping-settings service without passing
 * through here.
 *
 * NOTE WHAT IS ABSENT: no schema accepts a shipping cost, a refund amount or an order total from
 * a client. Costs come from the provider, refunds come from the frozen order lines (Prompt 9A law
 * L2), and the only number a caller may choose is a QUANTITY.
 */

/* --------------------------------------------------------------- shipments */

export const shipmentLineSchema = z.object({
  orderItemId: idSchema,
  qty: z.number().int().min(1).max(999),
});

export const shipmentPackageSchema = z.object({
  weightGrams: z.number().int().min(1).max(5_000_000).optional(),
  lengthMm: z.number().int().min(1).max(10_000).optional(),
  widthMm: z.number().int().min(1).max(10_000).optional(),
  heightMm: z.number().int().min(1).max(10_000).optional(),
  packageCount: z.number().int().min(1).max(100).optional(),
  packagingType: z.enum(PACKAGING_TYPES).optional(),
});

/**
 * B4 (UX-46) - a docket or air waybill number as couriers print it, trimmed and upper-cased
 * (couriers read them without regard to case, and the same docket typed twice must compare equal):
 * a letter or a digit first, then letters, digits, spaces and `. / _ -`.
 */
export const awbNumberSchema = z
  .string()
  .trim()
  .toUpperCase()
  .min(3)
  .max(60)
  .regex(
    /^[A-Z0-9][A-Z0-9 ./_-]*$/,
    'An AWB is letters, digits, spaces and . / _ - only, starting with a letter or a digit',
  );

/** B4 - the page where the customer follows a hand-arranged parcel: an https link only. */
export const trackingUrlSchema = z
  .string()
  .trim()
  .max(500)
  .url()
  .refine((value) => /^https:\/\//i.test(value), 'A tracking link must start with https://');

/** B4 - the fields that book a manual parcel in the same call that drafts it. */
const ONE_STEP_BOOKING = ['courierName', 'awbNumber', 'trackingUrl'] as const;

export const shipmentCreateSchema = z
  .object({
    /** Omitted means "everything still unfulfilled". */
    items: z.array(shipmentLineSchema).min(1).max(200).optional(),
    providerCode: z.string().trim().toUpperCase().min(2).max(40).optional(),
    pickupLocationCode: z.string().trim().toUpperCase().min(2).max(40).optional(),
    package: shipmentPackageSchema.optional(),
    /** Skip the provider entirely and record a shipment somebody arranged by hand. */
    manual: z.boolean().default(false),
    /**
     * B4 (UX-46) - a manual parcel booked in the same call: the courier it went with and its docket
     * (both or neither), and optionally where the customer can follow it. The parcel is then
     * packed and booked at once (AWB_ASSIGNED); without them it stays a DRAFT for the AWB route.
     */
    courierName: z.string().trim().min(2).max(80).optional(),
    awbNumber: awbNumberSchema.optional(),
    trackingUrl: trackingUrlSchema.optional(),
    courierId: z.string().trim().max(60).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export type ShipmentCreateInput = z.infer<typeof shipmentCreateSchema>;

/**
 * B4 (UX-46) - what `POST /admin/orders/{orderNumber}/shipments` validates: the object above, and
 * the one-step booking's rule - `courierName` and `awbNumber` together (a `trackingUrl` with
 * them), and only on a manual shipment; each refusal names its field. Kept apart so
 * `shipmentCreateSchema` stays an object a form can extend.
 */
export const shipmentCreateBodySchema = shipmentCreateSchema.superRefine((value, ctx) => {
  const booking = ONE_STEP_BOOKING.filter((key) => value[key] !== undefined);
  if (booking.length === 0) return;

  if (!value.manual) {
    for (const key of booking) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: 'Only a manual shipment is booked here: a courier booking assigns its own AWB',
      });
    }
    return;
  }
  if (!value.courierName) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['courierName'],
      message: 'An AWB needs the courier it belongs to',
    });
  }
  if (!value.awbNumber) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['awbNumber'],
      message: 'A courier and a tracking link go with the AWB they belong to',
    });
  }
});

export const serviceabilityQuerySchema = z
  .object({
    deliveryPincode: pincodeSchema.optional(),
    pickupLocationCode: z.string().trim().toUpperCase().max(40).optional(),
    weightGrams: z.coerce.number().int().min(1).max(5_000_000).optional(),
    cod: booleanQuerySchema.optional(),
    declaredValuePaise: z.coerce.number().int().min(0).optional(),
    isReturn: booleanQuerySchema.optional(),
  })
  .strict();
export type ServiceabilityQuery = z.infer<typeof serviceabilityQuerySchema>;

export const assignAwbSchema = z
  .object({
    courierId: z.string().trim().min(1).max(60).optional(),
    /**
     * Recording an AWB that was arranged outside the system: trimmed and upper-cased, as the
     * one-step booking keeps it (B4).
     */
    manualAwb: awbNumberSchema.optional(),
    manualCourierName: z.string().trim().min(2).max(80).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.manualAwb && !value.manualCourierName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['manualCourierName'],
        message: 'A manually entered AWB needs the courier it belongs to',
      });
    }
  });
export type AssignAwbInput = z.infer<typeof assignAwbSchema>;

export const schedulePickupSchema = z
  .object({
    /** The pickup day: a date-only day is 00:00 IST that day, a time without a zone is IST. */
    pickupDate: istInstantSchema.optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export type SchedulePickupInput = z.infer<typeof schedulePickupSchema>;

export const shipmentCancelSchema = z
  .object({
    reason: z.string().trim().min(3).max(500),
    /** Cancel locally even if the provider refuses — recorded as CANCELLATION_REQUESTED. */
    force: z.boolean().default(false),
  })
  .strict();
export type ShipmentCancelInput = z.infer<typeof shipmentCancelSchema>;

/** Admin-entered progress for a manual shipment; provider shipments are driven by the provider. */
export const shipmentStatusSchema = z
  .object({
    status: z.enum(SHIPMENT_STATUSES),
    description: z.string().trim().max(500).optional(),
    location: z.string().trim().max(120).optional(),
    /**
     * When it happened (A-090): the parcel's dated column (`shippedAt`, `deliveredAt`,
     * `cancelledAt`) and its timeline take it. A date-time without a zone is IST, a date-only day
     * 00:00 IST; the route refuses a moment more than 5 minutes ahead of the server.
     */
    occurredAt: istInstantSchema.optional(),
    isCustomerVisible: z.boolean().default(true),
  })
  .strict();
export type ShipmentStatusInput = z.infer<typeof shipmentStatusSchema>;

export const adminShipmentListQuerySchema = listQuerySchema.extend({
  status: z.enum(SHIPMENT_STATUSES).optional(),
  providerCode: z.string().trim().max(40).optional(),
  direction: z.enum(['FORWARD', 'REVERSE']).optional(),
  courier: z.string().trim().max(80).optional(),
  orderNumber: z.string().trim().max(40).optional(),
  awb: z.string().trim().max(60).optional(),
  /** Created from 00:00 IST on a `YYYY-MM-DD` day, or an instant; `to` keeps its whole IST day. */
  from: istRangeStartSchema.optional(),
  to: istRangeEndSchema.optional(),
  q: z.string().trim().min(1).max(80).optional(),
});
export type AdminShipmentListQuery = z.infer<typeof adminShipmentListQuerySchema>;

export const shipmentNumberParamSchema = z.object({
  shipmentNumber: z
    .string()
    .trim()
    .toUpperCase()
    .min(4)
    .max(48)
    .regex(/^[A-Z0-9/-]+$/, 'invalid shipment number'),
});
export type ShipmentNumberParam = z.infer<typeof shipmentNumberParamSchema>;

/** `GET /track/shipments/{awb}`: a tracking number as a courier writes it, 3 to 60 characters. */
export const awbParamSchema = z.object({ awb: z.string().trim().min(3).max(60) });
export type AwbParam = z.infer<typeof awbParamSchema>;

const isoInstantSchema = z.string().datetime();

/**
 * BC-47 - `PublicShipmentTrackingDto` (`@shared/types/fulfilment`), what anyone holding a tracking
 * number is answered. Strict: nothing that identifies the buyer may appear in it.
 */
export const publicShipmentTrackingDtoSchema = z
  .object({
    awbNumber: z.string(),
    status: z.enum(SHIPMENT_STATUSES),
    courierName: z.string().nullable(),
    estimatedDeliveryAt: isoInstantSchema.nullable(),
    deliveredAt: isoInstantSchema.nullable(),
    trackingUrl: trackingUrlSchema.nullable(),
    timeline: z.array(
      z
        .object({
          status: z.enum(SHIPMENT_STATUSES).nullable(),
          description: z.string(),
          location: z.string().nullable(),
          occurredAt: isoInstantSchema,
        })
        .strict(),
    ),
  })
  .strict();

/**
 * BC-65 - the Zod twin of `ShipmentDto` (`@shared/types/fulfilment`): what every admin route that
 * answers a parcel answers - `GET /admin/shipments` and `/{shipmentNumber}`, each write (the draft
 * and the one-dialog booking, AWB, pickup, status, sync, cancel) and an order's parcels. Strict,
 * and it requires every field the type names, those the type keeps optional too: the admin routes
 * send them all.
 */
export const shipmentItemDtoSchema = z
  .object({
    id: idSchema,
    orderItemId: idSchema,
    sku: z.string(),
    productName: z.string(),
    variantName: z.string().nullable(),
    qty: z.number().int().min(1),
  })
  .strict();

export const shipmentEventDtoSchema = z
  .object({
    id: idSchema,
    status: z.enum(SHIPMENT_STATUSES).nullable(),
    providerStatus: z.string().nullable(),
    providerStatusCode: z.string().nullable(),
    description: z.string(),
    location: z.string().nullable(),
    source: z.enum(SHIPMENT_EVENT_SOURCES),
    occurredAt: isoInstantSchema,
    isCustomerVisible: z.boolean(),
  })
  .strict();

export const shipmentPackageDtoSchema = z
  .object({
    weightGrams: z.number().int().min(0),
    lengthMm: z.number().int().min(0),
    widthMm: z.number().int().min(0),
    heightMm: z.number().int().min(0),
    packageCount: z.number().int().min(0),
    packagingType: z.enum(PACKAGING_TYPES),
    declaredValuePaise: paiseSchema,
  })
  .strict();

export const shipmentAllowedActionSchema = z
  .object({
    action: z.enum(SHIPMENT_ACTIONS),
    toStatuses: z.array(z.enum(SHIPMENT_STATUSES)).optional(),
  })
  .strict();

export const shipmentDtoSchema = z
  .object({
    id: idSchema,
    shipmentNumber: z.string(),
    orderId: idSchema,
    orderNumber: z.string(),
    direction: z.enum(SHIPMENT_DIRECTIONS),
    status: z.enum(SHIPMENT_STATUSES),
    providerCode: z.string(),
    providerOrderId: z.string().nullable(),
    providerShipmentId: z.string().nullable(),
    providerCourierId: z.string().nullable(),
    providerCourierName: z.string().nullable(),
    awbNumber: z.string().nullable(),
    providerStatus: z.string().nullable(),
    providerStatusCode: z.string().nullable(),
    isCod: z.boolean(),
    codAmountPaise: paiseSchema,
    shippingCostPaise: paiseSchema,
    package: shipmentPackageDtoSchema,
    pickupLocationCode: z.string().nullable(),
    pickupScheduledAt: isoInstantSchema.nullable(),
    pickupTokenNumber: z.string().nullable(),
    estimatedDeliveryAt: isoInstantSchema.nullable(),
    shippedAt: isoInstantSchema.nullable(),
    deliveredAt: isoInstantSchema.nullable(),
    cancelledAt: isoInstantSchema.nullable(),
    cancelReason: z.string().nullable(),
    labelDocumentId: z.string().nullable(),
    manifestDocumentId: z.string().nullable(),
    lastSyncedAt: isoInstantSchema.nullable(),
    items: z.array(shipmentItemDtoSchema),
    events: z.array(shipmentEventDtoSchema),
    version: z.number().int().min(0),
    createdAt: isoInstantSchema,
    trackingUrl: trackingUrlSchema.nullable(),
    allowedActions: z.array(shipmentAllowedActionSchema),
    courierName: z.string().nullable(),
    weightGrams: z.number().int().min(0),
    packageCount: z.number().int().min(0),
    packagingType: z.enum(PACKAGING_TYPES),
    internalNote: z.string().nullable(),
    openNdrs: z.number().int().min(0),
  })
  .strict() satisfies z.ZodType<ShipmentDto>;

/* --------------------------------------------------------------------- NDR */

export const ndrListQuerySchema = listQuerySchema.extend({
  status: z.enum(['OPEN', 'ACTION_REQUESTED', 'RESOLVED', 'RTO', 'CLOSED']).optional(),
});
export type NdrListQuery = z.infer<typeof ndrListQuerySchema>;

/**
 * BC-72 (A-082 class) - a reattempt day as every admin date is read since A1 (`../time`): a
 * date-only `YYYY-MM-DD` is 00:00 IST that day and a date-time without a zone is IST wall-clock
 * time, whatever the server's zone. Additive: anything else it took before (an ISO instant with
 * its zone, an epoch, any form `Date` reads) is read as before.
 */
function reattemptDay(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (isDateOnly(text)) return istDayStart(text);
  return istLocalToInstant(text) ?? value;
}

export const ndrActionSchema = z
  .object({
    action: z.enum(NDR_ACTIONS),
    note: z.string().trim().max(500).optional(),
    /**
     * Only meaningful for REATTEMPT, and only the Shiprocket driver reads it (its `deferred_date`,
     * the IST day). BC-72: `"2026-12-12"` is 00:00 IST on 12 December.
     */
    reattemptDate: z.preprocess(reattemptDay, z.coerce.date()).optional(),
  })
  .strict();
export type NdrActionInput = z.infer<typeof ndrActionSchema>;

/** A-210 - one decision `NdrRecordDto.allowedActions` offers now. */
export const ndrAllowedActionSchema = z
  .object({ action: z.enum(NDR_ACTIONS) })
  .strict() satisfies z.ZodType<NdrAllowedAction>;

/**
 * BC-66 - the Zod twin of `NdrRecordDto` (`@shared/types/fulfilment`): one row of
 * `GET /admin/ndr`. Strict, and it requires every field the type names, those the type keeps
 * optional too: the route sends them all, the deprecated `shipment` included.
 */
export const ndrRecordDtoSchema = z
  .object({
    id: idSchema,
    shipmentId: idSchema,
    shipmentNumber: z.string(),
    orderNumber: z.string(),
    awbNumber: z.string().nullable(),
    reason: z.string(),
    reasonCode: z.string().nullable(),
    attemptCount: z.number().int().min(0),
    status: z.enum(NDR_STATUSES),
    actionTaken: z.enum(NDR_ACTIONS).nullable(),
    actionNote: z.string().nullable(),
    actedById: z.string().nullable(),
    actedAt: isoInstantSchema.nullable(),
    raisedAt: isoInstantSchema,
    orderId: idSchema,
    providerNdrId: z.string().nullable(),
    createdAt: isoInstantSchema,
    updatedAt: isoInstantSchema,
    shipment: z
      .object({ shipmentNumber: z.string(), awbNumber: z.string().nullable(), orderId: idSchema })
      .strict(),
    allowedActions: z.array(ndrAllowedActionSchema),
  })
  .strict() satisfies z.ZodType<NdrRecordDto>;

/** BC-66 - `NdrActionResultDto`: what `POST /admin/ndr/{id}/action` answers. */
export const ndrActionResultDtoSchema = ndrRecordDtoSchema
  .extend({ providerAccepted: z.boolean() })
  .strict() satisfies z.ZodType<NdrActionResultDto>;

/* ----------------------------------------------------------------- returns */

export const returnCreateSchema = z
  .object({
    orderNumber: z
      .string()
      .trim()
      .toUpperCase()
      .min(4)
      .max(40)
      .regex(/^[A-Z0-9/-]+$/, 'invalid order number'),
    reason: z.enum(RETURN_REASONS),
    reasonNote: z.string().trim().max(1000).optional(),
    /**
     * A-220: as staff's (`adminReturnCreateSchema`), no store credit: nothing issues it (lead
     * decision D2), so a shopper asking for it is 422 VALIDATION_ERROR naming `resolution`.
     */
    resolution: z.enum(RETURN_RESOLUTIONS).exclude(['STORE_CREDIT']).default('REFUND'),
    isExchange: z.boolean().default(false),
    items: z.array(shipmentLineSchema).min(1).max(200),
  })
  .strict();
export type ReturnCreateInput = z.infer<typeof returnCreateSchema>;

/**
 * A-047 (D2): `POST /admin/orders/{orderNumber}/returns` - staff raise a return for a customer who
 * called or wrote. No store credit: a return is refunded to the payment it came from, exchanged,
 * or neither. The return window binds staff too; `outsideWindow: true` raises a late return on
 * purpose (audited as a warning).
 */
export const adminReturnCreateSchema = z
  .object({
    reason: z.enum(RETURN_REASONS),
    reasonNote: z.string().trim().max(1000).optional(),
    resolution: z.enum(RETURN_RESOLUTIONS).exclude(['STORE_CREDIT']).default('REFUND'),
    items: z.array(shipmentLineSchema).min(1).max(200),
    outsideWindow: z.boolean().default(false),
  })
  .strict();
export type AdminReturnCreateInput = z.infer<typeof adminReturnCreateSchema>;

export const returnApproveSchema = z
  .object({
    /** Per-line approval: an admin may accept two of the three units a customer sent back. */
    items: z
      .array(z.object({ returnItemId: idSchema, qtyApproved: z.number().int().min(0).max(999) }))
      .min(1)
      .max(200)
      .optional(),
    schedulePickup: z.boolean().default(true),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export type ReturnApproveInput = z.infer<typeof returnApproveSchema>;

export const returnRejectSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
export type ReturnRejectInput = z.infer<typeof returnRejectSchema>;

/**
 * D2: `POST /admin/returns/{returnNumber}/cancel` - the customer no longer sends the goods; why,
 * for the return's history (its audit row), never shown to the shopper.
 */
export const returnCancelSchema = z
  .object({ note: z.string().trim().min(1).max(500).optional() })
  .strict();
export type ReturnCancelInput = z.infer<typeof returnCancelSchema>;

/**
 * D2 (A-047): `POST /admin/returns/{returnNumber}/pickup` - who collects the goods and when, as
 * staff arranged it outside the system: a courier's name or "our van", and a day (00:00 IST that
 * day) or an IST date-time. `null` clears one; at least one is given. Editable while the return is
 * open.
 */
export const returnPickupSchema = z
  .object({
    pickupBy: z.string().trim().min(1).max(120).nullable().optional(),
    pickupAt: istInstantSchema.nullable().optional(),
  })
  .strict()
  .refine((body) => body.pickupBy !== undefined || body.pickupAt !== undefined, {
    message: 'Say who collects the return, when, or both',
    path: ['pickupBy'],
  });
export type ReturnPickupInput = z.infer<typeof returnPickupSchema>;

export const returnInspectSchema = z
  .object({
    items: z
      .array(
        z.object({
          returnItemId: idSchema,
          qtyReceived: z.number().int().min(0).max(999),
          condition: z.enum(RETURN_ITEM_CONDITIONS),
          restock: z.boolean().default(false),
          note: z.string().trim().max(500).optional(),
        }),
      )
      .min(1)
      .max(200),
    /** Refund the inspected amount immediately, or leave it for a separate approval. */
    refundNow: z.boolean().default(false),
  })
  .strict();
export type ReturnInspectInput = z.infer<typeof returnInspectSchema>;

export const adminReturnListQuerySchema = listQuerySchema.extend({
  status: z.enum(RETURN_STATUSES).optional(),
  reason: z.enum(RETURN_REASONS).optional(),
  orderNumber: z.string().trim().max(40).optional(),
  q: z.string().trim().min(1).max(80).optional(),
});
export type AdminReturnListQuery = z.infer<typeof adminReturnListQuerySchema>;

export const returnNumberParamSchema = z.object({
  returnNumber: z
    .string()
    .trim()
    .toUpperCase()
    .min(4)
    .max(48)
    .regex(/^[A-Z0-9/-]+$/, 'invalid return number'),
});
export type ReturnNumberParam = z.infer<typeof returnNumberParamSchema>;

/**
 * BC-65 sibling - the Zod twin of `ReturnRequestDto` (`@shared/types/fulfilment`): what every admin
 * route that answers a return answers - `GET /admin/returns` and `/{returnNumber}`, the raise
 * (`POST /admin/orders/{orderNumber}/returns`) and each step (approve, reject, pickup, receive,
 * inspect, cancel, complete). Strict, and it requires every field the type names, those the type
 * keeps optional too: the admin routes send them all. An instant is an ISO 8601 string in UTC
 * (`isoInstantSchema`, as for parcels).
 */
export const returnItemDtoSchema = z
  .object({
    id: idSchema,
    orderItemId: idSchema,
    sku: z.string(),
    productName: z.string(),
    variantName: z.string().nullable(),
    qtyRequested: z.number().int().min(0),
    qtyApproved: z.number().int().min(0),
    qtyReceived: z.number().int().min(0),
    qtyRestocked: z.number().int().min(0),
    condition: z.enum(RETURN_ITEM_CONDITIONS),
    inspectionNote: z.string().nullable(),
    refundableAmountPaise: paiseSchema,
    refundableTaxPaise: paiseSchema,
  })
  .strict() satisfies z.ZodType<ReturnItemDto>;

export const returnShipmentDtoSchema = z
  .object({
    shipmentNumber: z.string(),
    status: z.enum(SHIPMENT_STATUSES),
    awbNumber: z.string().nullable(),
  })
  .strict() satisfies z.ZodType<ReturnShipmentDto>;

export const returnAllowedActionSchema = z
  .object({ action: z.enum(RETURN_ACTIONS) })
  .strict() satisfies z.ZodType<ReturnAllowedAction>;

export const returnRequestDtoSchema = z
  .object({
    id: idSchema,
    returnNumber: z.string(),
    orderId: idSchema,
    orderNumber: z.string(),
    customerId: idSchema.nullable(),
    status: z.enum(RETURN_STATUSES),
    reason: z.enum(RETURN_REASONS),
    reasonNote: z.string().nullable(),
    resolution: z.enum(RETURN_RESOLUTIONS),
    isExchange: z.boolean(),
    items: z.array(returnItemDtoSchema),
    shipmentId: idSchema.nullable(),
    shipmentNumber: z.string().nullable(),
    refundId: idSchema.nullable(),
    requestedAmountPaise: paiseSchema,
    approvedAmountPaise: paiseSchema,
    refundedAmountPaise: paiseSchema,
    requestedByType: z.string(),
    approvedById: idSchema.nullable(),
    approvedAt: isoInstantSchema.nullable(),
    rejectedReason: z.string().nullable(),
    receivedAt: isoInstantSchema.nullable(),
    inspectedAt: isoInstantSchema.nullable(),
    completedAt: isoInstantSchema.nullable(),
    createdAt: isoInstantSchema,
    version: z.number().int().min(0),
    pickupBy: z.string().nullable(),
    pickupAt: isoInstantSchema.nullable(),
    allowedActions: z.array(returnAllowedActionSchema),
    requestedAt: isoInstantSchema,
    shipments: z.array(returnShipmentDtoSchema),
  })
  .strict() satisfies z.ZodType<ReturnRequestDto>;

/* ----------------------------------------------------------------- refunds */

/**
 * A refund request, and the live preview that shows what it will cost.
 *
 * NOTE WHAT IS ABSENT: there is no `amountPaise`. The only number a human chooses is a QUANTITY;
 * the money is derived from the frozen order lines by `refundCalculator`. That is what makes
 * "an order is immutable money" survive a refund.
 */
export const refundLineSchema = z.object({
  orderItemId: idSchema,
  qty: z.number().int().min(1).max(999),
});

export const refundRequestSchema = z
  .object({
    /**
     * A-036: empty only to give back what is left of the order once every unit has gone back -
     * the delivery charge with its tax (`includeShipping`) and the rounding. While a unit remains,
     * the calculator refuses an empty list (422 REFUND_CALCULATION_INVALID).
     */
    lines: z.array(refundLineSchema).max(200),
    reason: z.enum(REFUND_REASONS).default('CUSTOMER_REQUEST'),
    note: z.string().trim().max(500).optional(),
    /** Whether the delivery charge goes back. Defaults to "only if the order closes out". */
    includeShipping: z.boolean().optional(),
    /** Put the units back on sale. Only ever true for goods inspected as RESELLABLE. */
    restock: z.boolean().default(false),
    reversalPolicy: z.enum(['PROPORTIONAL', 'PRIMARY_FIRST']).default('PROPORTIONAL'),
  })
  .strict();
export type RefundRequestInput = z.infer<typeof refundRequestSchema>;

/** Identical shape, no side effects — drives the admin's live refund preview. */
export const refundPreviewSchema = refundRequestSchema;
export type RefundPreviewInput = RefundRequestInput;

/**
 * The ONLY refund execution input. There is no `amountPaise` — the amount was already derived and
 * frozen when the refund was requested.
 */
export const refundExecuteSchema = z
  .object({
    note: z.string().trim().max(500).optional(),
    /** Reverse the Route transfers alongside the refund. Default matches the split policy. */
    reverseTransfers: z.boolean().optional(),
    speed: z.enum(['NORMAL', 'OPTIMUM']).default('NORMAL'),
    /**
     * A-038 (D3): a cash-on-delivery refund is paid by staff outside the system; this records how
     * and the payout's reference (the UTR). Required for COD refunds, refused for online ones.
     * The customer's bank details are never sent or stored.
     */
    payout: z
      .object({
        method: z.enum(COD_PAYOUT_METHODS),
        reference: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9-]{6,35}$/, 'a payout reference is 6 to 35 letters, digits or dashes'),
      })
      .strict()
      .optional(),
  })
  .strict();
export type RefundExecuteInput = z.infer<typeof refundExecuteSchema>;

export const refundApproveSchema = z
  .object({ note: z.string().trim().max(500).optional() })
  .strict();
export type RefundApproveInput = z.infer<typeof refundApproveSchema>;

/* --------------------------------------------------------------- documents */

export const documentTypeParamSchema = z.object({ type: z.enum(DOCUMENT_TYPES) });
export type DocumentTypeParam = z.infer<typeof documentTypeParamSchema>;

export const documentListQuerySchema = z
  .object({ type: z.enum(DOCUMENT_TYPES).optional() })
  .strict();
export type DocumentListQuery = z.infer<typeof documentListQuerySchema>;

/* ----------------------------------------------------- shipping settings */

/**
 * A-185 - `PUT /admin/shipping/settings`. Every field is read where it acts: the default courier is
 * the one a shipment uses when it names none, the default pickup point the one it leaves from, and
 * the return window the one the returns service enforces and the storefront shows. Cash on delivery
 * is the payment settings' (A-037); the courier automation (a strategy, a priority list, an NDR
 * policy, tracking polls, labels and manifests) arrives with Shiprocket in Phase 10, and nothing
 * would read it before then, so nothing here accepts it.
 */
export const shippingSettingsSchema = z
  .object({
    defaultProviderCode: z.string().trim().toUpperCase().min(2).max(40).optional(),
    defaultPickupLocationCode: z.string().trim().toUpperCase().min(2).max(40).optional(),
    returnWindowDays: z.number().int().min(0).max(365).optional(),
  })
  .strict();
export type ShippingSettingsInput = z.infer<typeof shippingSettingsSchema>;

export const providerUpsertSchema = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .min(2)
      .max(40)
      .regex(/^[A-Z][A-Z0-9_]*$/, 'A-Z, digits and underscores only'),
    name: z.string().trim().min(2).max(80),
    driver: z.enum(SHIPPING_PROVIDER_DRIVERS),
    isActive: z.boolean().default(false),
    isDefault: z.boolean().default(false),
    notes: z.string().trim().max(500).nullish(),
  })
  .strict();
export type ProviderUpsertInput = z.infer<typeof providerUpsertSchema>;

export const providerUpdateSchema = providerUpsertSchema
  .omit({ code: true, driver: true })
  .partial()
  .extend({ version: z.number().int().min(0).optional() })
  .strict();
export type ProviderUpdateInput = z.infer<typeof providerUpdateSchema>;

export const pickupLocationSchema = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .min(2)
      .max(40)
      .regex(/^[A-Z][A-Z0-9_]*$/, 'A-Z, digits and underscores only'),
    name: z.string().trim().min(2).max(80),
    providerCode: z.string().trim().toUpperCase().max(40).nullish(),
    providerLocationId: z.string().trim().max(64).nullish(),
    contactName: z.string().trim().min(2).max(80),
    phone: indianPhoneSchema,
    email: z.string().trim().toLowerCase().email().max(191).nullish(),
    line1: z.string().trim().min(3).max(200),
    line2: z.string().trim().max(200).nullish(),
    city: z.string().trim().min(2).max(80),
    state: z.string().trim().min(2).max(64),
    stateCode: stateCodeSchema,
    pincode: pincodeSchema,
    isActive: z.boolean().default(true),
    isDefault: z.boolean().default(false),
  })
  .strict();
export type PickupLocationInput = z.infer<typeof pickupLocationSchema>;

export const pickupLocationUpdateSchema = pickupLocationSchema
  .omit({ code: true })
  .partial()
  .extend({ version: z.number().int().min(0).optional() })
  .strict();
export type PickupLocationUpdateInput = z.infer<typeof pickupLocationUpdateSchema>;

/**
 * Secrets are write-only. They are accepted here, never returned by any read endpoint, and the
 * admin UI shows only whether something is configured.
 */
export const providerCredentialsSchema = z
  .object({
    email: z.string().trim().email().max(255).optional(),
    password: z.string().min(6).max(200).optional(),
    apiKey: z.string().min(6).max(400).optional(),
    webhookToken: z.string().min(6).max(400).optional(),
    baseUrl: z.string().url().max(300).optional(),
  })
  .strict()
  .refine(
    (value) => Object.values(value).some((entry) => entry !== undefined),
    'Provide at least one credential field',
  );
export type ProviderCredentialsInput = z.infer<typeof providerCredentialsSchema>;

/* ----------------------------------------------------------- notifications */

export const notificationTemplateSchema = z
  .object({
    event: z.enum(NOTIFICATION_EVENTS),
    channel: z.enum(NOTIFICATION_CHANNELS),
    subject: z.string().trim().max(200).nullish(),
    body: z.string().trim().min(1).max(20_000),
    isActive: z.boolean().default(true),
  })
  .strict();
export type NotificationTemplateInput = z.infer<typeof notificationTemplateSchema>;

export const notificationLogQuerySchema = listQuerySchema.extend({
  event: z.enum(NOTIFICATION_EVENTS).optional(),
  channel: z.enum(NOTIFICATION_CHANNELS).optional(),
  status: z.enum(['QUEUED', 'SENT', 'FAILED', 'SKIPPED']).optional(),
});
export type NotificationLogQuery = z.infer<typeof notificationLogQuerySchema>;

/* ---------------------------------------------------------------- reports */

export const REPORT_KINDS = [
  'SALES_SUMMARY',
  'GST_HSN_SUMMARY',
  'SPLIT_PAYOUT',
  'REFUND_SUMMARY',
  'TOP_PRODUCTS',
  'INVENTORY_MOVEMENT',
] as const;

/**
 * The range is REQUIRED and capped. An unbounded aggregate over every order ever placed is a
 * denial of service the operator inflicts on themselves, usually by accident, usually at
 * month end.
 *
 * A-082 - `from` and `to` are IST calendar days (`YYYY-MM-DD`): the report covers 00:00 IST on
 * `from` up to the end of `to`, a half-open range. An ISO 8601 instant is taken as given, and `to`
 * is then the first moment left out. The cap counts the days the range covers.
 */
export const reportQuerySchema = z
  .object({
    kind: z.enum(REPORT_KINDS),
    from: istRangeStartSchema,
    to: istRangeEndSchema,
    format: z.enum(['csv', 'json']).default('csv'),
  })
  .strict()
  .refine((query) => query.from <= query.to, {
    message: 'from must not be after to',
    path: ['from'],
  })
  .refine((query) => query.to.getTime() - query.from.getTime() <= 366 * 24 * 60 * 60 * 1000, {
    message: 'a report may not span more than 366 days',
    path: ['to'],
  });
export type ReportQuery = z.infer<typeof reportQuerySchema>;

/* ---------------------------------------------------------- reconciliation */

export const shipmentReconcileSchema = z
  .object({
    limit: z.number().int().min(1).max(500).optional(),
    providerCode: z.string().trim().toUpperCase().max(40).optional(),
    /** Apply the safe repairs rather than only reporting them. */
    repair: z.boolean().default(false),
  })
  .strict();
export type ShipmentReconcileInput = z.infer<typeof shipmentReconcileSchema>;

export const shippingReportQuerySchema = z
  .object({
    from: istRangeStartSchema.optional(),
    to: istRangeEndSchema.optional(),
    format: z.enum(['json', 'csv']).default('json'),
  })
  .strict();
export type ShippingReportQuery = z.infer<typeof shippingReportQuerySchema>;
