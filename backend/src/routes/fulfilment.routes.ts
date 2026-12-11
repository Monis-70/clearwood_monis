import { Router } from 'express';
import type { RequestHandler } from 'express';

import { API_PREFIX } from '@shared/constants';
import { SHIPMENT_STATUSES, SHIPPING_PROVIDER_DRIVERS } from '@shared/enums';
import { idParamSchema } from '@shared/schemas/common';
import {
  adminReturnCreateSchema,
  adminReturnListQuerySchema,
  adminShipmentListQuerySchema,
  assignAwbSchema,
  awbParamSchema,
  ndrActionResultDtoSchema,
  ndrActionSchema,
  ndrListQuerySchema,
  ndrRecordDtoSchema,
  publicShipmentTrackingDtoSchema,
  refundApproveSchema,
  refundExecuteSchema,
  refundPreviewSchema,
  refundRequestSchema,
  returnApproveSchema,
  returnCancelSchema,
  returnCreateSchema,
  returnInspectSchema,
  returnNumberParamSchema,
  returnPickupSchema,
  returnRejectSchema,
  returnRequestDtoSchema,
  schedulePickupSchema,
  serviceabilityQuerySchema,
  shipmentCancelSchema,
  shipmentCreateBodySchema,
  shipmentDtoSchema,
  shipmentNumberParamSchema,
  shipmentStatusSchema,
  shippingSettingsSchema,
} from '@shared/schemas/fulfilment';
import { orderNumberParamSchema } from '@shared/schemas/order';

import {
  adminNdrController,
  adminRefundController,
  adminReturnController,
  adminShipmentController,
  adminShippingSettingsController,
  customerFulfilmentController,
} from '../controllers/fulfilment.controller';
import {
  commonErrorResponses,
  errorBodySchema,
  IST_DATE_FILTERS,
  jsonContent,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import {
  asyncHandler,
  authenticate,
  idempotency,
  requirePermission,
  validate,
} from '../middleware';
import { authRateLimit } from '../middleware/authRateLimit';
import { csrfProtection } from '../modules/auth/csrf.service';
import { customerReturnsEnabled } from '../config/env';
import { AppError } from '../utils/AppError';

import { shopperReturnSchema } from './order.routes';

/**
 * Prompt 9B — shipments, tracking, NDR, returns and refund execution.
 *
 * Permissions are the ones Prompt 3 already defines; none were invented. Shipping is a fulfilment
 * act (`order.order.fulfil`), returns are an order change plus a refund decision, and executing a
 * refund needs `order.refund.approve` because it moves real money.
 */

const ADMIN_PREFIX = `${API_PREFIX}/admin`;

const adminGuard = [authenticate('ADMIN'), csrfProtection('ADMIN')];
const customerGuard = [authenticate('CUSTOMER'), csrfProtection('CUSTOMER')];

export const fulfilmentRouter: Router = Router();
export const adminFulfilmentRouter: Router = Router();

/* ----------------------------------------------------------- OpenAPI docs */

const anyObject = z.record(z.any());

/* BC-65: exactly the shared `ShipmentDto`, by the shared schema. */
const shipmentSchema = registry.register(
  'Shipment',
  shipmentDtoSchema.openapi({
    description:
      'BC-65: `ShipmentDto` in @shared/types/fulfilment, what every admin route answering a ' +
      'parcel answers: the list, the read, each write (the draft and the one-dialog booking, AWB, ' +
      'pickup, status, sync, cancel) and an order\u2019s parcels. `events` is the timeline, ' +
      'oldest first. `trackingUrl` is the courier page staff gave for a hand-arranged parcel ' +
      '(B4). `allowedActions` is what staff can do to the parcel now (D10). `courierName` is ' +
      '`providerCourierName`; `weightGrams`, `packageCount` and `packagingType` are those of ' +
      '`package`; `openNdrs` counts the failed deliveries still waiting on a decision.',
  }),
);

/** BC-34: exactly the shared `ShipmentTrackingDto`, one per parcel. */
const shipmentTrackingSchema = registry.register(
  'ShipmentTracking',
  z.object({
    shipmentNumber: z.string().openapi({ example: 'CWS/2026-27/000001' }),
    status: z.enum(SHIPMENT_STATUSES),
    courierName: z.string().nullable(),
    awbNumber: z.string().nullable(),
    estimatedDeliveryAt: z.string().nullable(),
    shippedAt: z.string().nullable(),
    deliveredAt: z.string().nullable(),
    trackingUrl: z
      .string()
      .nullable()
      .describe(
        'B4: the courier page for a hand-arranged parcel (https); null when none was given',
      ),
    items: z.array(
      z.object({
        qty: z.number().int(),
        sku: z.string(),
        productName: z.string(),
        variantName: z.string().nullable(),
      }),
    ),
    timeline: z
      .array(
        z.object({
          status: z.enum(SHIPMENT_STATUSES).nullable(),
          description: z.string(),
          location: z.string().nullable(),
          occurredAt: z.string(),
        }),
      )
      .describe(
        'The customer-visible events only, oldest first. An entry staff or the system wrote says ' +
          'the standard words for its status and no location; a courier scan keeps its own.',
      ),
  }),
);

/* BC-65 sibling: exactly the shared `ReturnRequestDto`, by the shared schema. */
const returnSchema = registry.register(
  'ReturnRequest',
  returnRequestDtoSchema.openapi({
    description:
      'BC-65 sibling: `ReturnRequestDto` in @shared/types/fulfilment, what every admin route ' +
      'answering a return answers: the list, the read, the raise and each step (approve, reject, ' +
      'pickup, receive, inspect, cancel, complete). `requestedAt` is `createdAt`; `shipments` are ' +
      'the return\u2019s own parcels, oldest first, the latest being `shipmentId`/`shipmentNumber`; ' +
      '`pickupBy` and `pickupAt` say who collects the goods and when (D2); `allowedActions` is ' +
      'what staff can do to the return now (D10).',
  }),
);

const refundPreviewResponse = registry.register(
  'RefundPreview',
  z
    .object({
      computation: anyObject.describe('Derived from the FROZEN order lines — never re-priced'),
      reversalPlan: anyObject.describe('Which linked account gives back what, to the paise'),
      canExecute: z.boolean(),
      blockedReason: z.string().nullable(),
    })
    .passthrough(),
);

const shipmentNumberParam = { params: shipmentNumberParamSchema };
const returnNumberParam = { params: returnNumberParamSchema };
const orderNumberParam = { params: orderNumberParamSchema };

/* ---------------------------------------------------------- admin: shipments */

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/shipments`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: list shipments',
  description:
    `\`from\` and \`to\` filter on when the shipment was drafted. ${IST_DATE_FILTERS} \`awb\` ` +
    'and `q` find a docket typed in any case (dockets are stored upper-cased since B4), and one ' +
    'stored before B4 typed as it was stored.',
  security: [{ adminBearer: [] }],
  request: { query: adminShipmentListQuerySchema },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(z.array(shipmentSchema)), 'Shipments'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/shipments/{shipmentNumber}`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: one shipment with its full timeline',
  security: [{ adminBearer: [] }],
  request: shipmentNumberParam,
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(shipmentSchema), 'Shipment'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/orders/{orderNumber}/shipments`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: an order\u2019s shipments and what is still unshipped',
  description:
    '`shipments` are the order\u2019s parcels, oldest first, each the shared `ShipmentDto` ' +
    '(BC-65). Each `remaining[]` entry says, per line, what was ordered, `cancelled`, `withdrawn` (the ' +
    'units live refunds took off the shipping: A-078, before a parcel carried them; A-043, ' +
    'refunded while on a parcel that came back, was cancelled or was lost), `shipped` and ' +
    '`remaining` (what may still go in a parcel). A refund that failed or was cancelled gives its ' +
    'units back.',
  security: [{ adminBearer: [] }],
  request: orderNumberParam,
  responses: {
    ...commonErrorResponses,
    200: jsonContent(
      successBodySchema(
        z.object({ shipments: z.array(shipmentSchema), remaining: z.array(anyObject) }),
      ),
      'Shipments and remaining quantities',
    ),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/orders/{orderNumber}/shipments`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: draft a shipment for an order',
  description:
    'Needs an `Idempotency-Key` header (A-042; without one 422 VALIDATION_ERROR, `details.header`): ' +
    'a retried click with the same key and body answers the parcel it drafted, with ' +
    '`Idempotent-Replay: true`. ' +
    'Omitting `items` ships everything still unfulfilled. Over-shipping is REFUSED, not clamped: ' +
    'the remaining quantity is re-derived from the existing shipments on every call, and again ' +
    'under the order lock, so of two drafts at once only one takes a unit (422 ' +
    'SHIPMENT_OVER_QUANTITY). The order status is checked again under that lock too: an order ' +
    'cancelled meanwhile answers 422 ORDER_NOT_SHIPPABLE. Units a live refund took off the ' +
    'shipping are not remaining (A-078); units on a parcel that was cancelled, came back to us ' +
    '(RTO_DELIVERED) or was LOST are remaining again (A-043), so a new parcel ships them. ' +
    'An order may ship from CONFIRMED through DELIVERED (a unit owed again after its refund ' +
    'failed) and from PARTIALLY_REFUNDED (an order a refund stopped before Phase 3). On a COD ' +
    'order, `codAmountPaise` is decided under the order lock: the parcels still going to the ' +
    'customer collect exactly what is due, on one parcel (A-007). ' +
    'B4 (UX-46): with `manual: true`, `courierName` and `awbNumber` (both or neither) and an ' +
    'optional https `trackingUrl` book the parcel in the same call - drafted, packed and ' +
    'AWB_ASSIGNED in one transaction, the AWB trimmed and upper-cased. Those fields without ' +
    '`manual: true`, or one without the other, are 422 VALIDATION_ERROR naming the field. A ' +
    'docket another live parcel of the same courier carries is 409 AWB_TAKEN (details { field: ' +
    "'awbNumber', awbNumber, courierName, shipmentNumber, orderNumber }) and nothing is drafted.",
  security: [{ adminBearer: [] }],
  request: {
    ...orderNumberParam,
    body: { content: { 'application/json': { schema: shipmentCreateBodySchema } } },
  },
  responses: {
    ...commonErrorResponses,
    201: jsonContent(successBodySchema(shipmentSchema), 'Shipment drafted'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/orders/{orderNumber}/serviceability`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: courier options for an order',
  description: 'Read-only. Rates are returned in paise; the provider quotes rupees.',
  security: [{ adminBearer: [] }],
  request: { ...orderNumberParam, query: serviceabilityQuerySchema },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(z.array(anyObject)), 'Courier options, ranked'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/shipments/{shipmentNumber}/awb`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: assign an AWB',
  description:
    'Registers the shipment with the courier and books a tracking number. Supply `manualAwb` to ' +
    'record a docket arranged by hand (manual dispatch has no courier API; a manual parcel can ' +
    'also be booked when it is drafted, B4): it is trimmed and upper-cased, and refused with 409 ' +
    'AWB_TAKEN while another live parcel of the same courier carries it (details { field: ' +
    "'manualAwb', awbNumber, courierName, shipmentNumber, orderNumber }). A parcel that has an AWB " +
    'answers the same AWB again as a repeat, and another one with 409 AWB_ALREADY_ASSIGNED. ' +
    'AWB_ASSIGNED is set only here (A-041): a parcel left at AWB_ASSIGNED without a tracking ' +
    'number takes it here, and of two dockets sent for one parcel at once one is stored and the ' +
    "other answers 409 AWB_ALREADY_ASSIGNED (details { field: 'manualAwb', shipmentNumber, " +
    'awbNumber }, the stored one). ' +
    'On a COD order the first parcel handed to a courier takes everything still due, before the ' +
    'courier is told the amount (A-007).',
  security: [{ adminBearer: [] }],
  request: {
    ...shipmentNumberParam,
    body: { content: { 'application/json': { schema: assignAwbSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(shipmentSchema), 'AWB assigned'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/shipments/{shipmentNumber}/pickup`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: schedule a pickup',
  description:
    'PICKUP_SCHEDULED is set only here (A-041). A parcel registered with its courier books the ' +
    "courier's pickup; a hand-arranged parcel (MANUAL) with its docket records the day by hand. " +
    'Without either it answers 422 SHIPMENT_NOT_REGISTERED. Booking again from PICKUP_SCHEDULED ' +
    'with another day moves the pickup: the new day and token are stored, with a timeline entry ' +
    'and an audit row; the same booking again (same day, or none) is the courier call already ' +
    'made and answers 409 PROVIDER_OPERATION_DUPLICATE. ' +
    '`pickupDate`: a date-only day is 00:00 IST that day, a time without a zone is IST.',
  security: [{ adminBearer: [] }],
  request: {
    ...shipmentNumberParam,
    body: { content: { 'application/json': { schema: schedulePickupSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(shipmentSchema), 'Pickup scheduled'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/shipments/{shipmentNumber}/status`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: move a shipment by hand',
  description:
    'Goes through the same state machine as a courier update, so "by hand" does not mean ' +
    '"unchecked". Required for manual fulfilment and as an escape hatch when a feed breaks. A ' +
    'move decided on a status another move has changed since answers 409 SHIPMENT_CHANGED with ' +
    'details { shipmentNumber, from, to, actual } (A-041). `occurredAt` dates the step when it ' +
    'happened (A-090): the shippedAt, deliveredAt or cancelledAt of the parcel and its timeline take ' +
    'it, and the return window counts whole IST days from the delivery day. A date-only day is ' +
    '00:00 IST that day, a date-time without a zone is IST; a moment more than 5 minutes ahead ' +
    'of the server answers 422 VALIDATION_ERROR naming `occurredAt`. AWB_ASSIGNED and ' +
    'PICKUP_SCHEDULED are set only by their own routes (A-041): asked for here they answer 422 ' +
    'STATUS_REQUIRES_ACTION with details { from, to, action: ASSIGN_AWB | SCHEDULE_PICKUP, use, ' +
    'allowed }, and `allowedActions` never lists them under CHANGE_STATUS.',
  security: [{ adminBearer: [] }],
  request: {
    ...shipmentNumberParam,
    body: { content: { 'application/json': { schema: shipmentStatusSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(shipmentSchema), 'Shipment updated'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/shipments/{shipmentNumber}/sync`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: pull the current state from the courier',
  security: [{ adminBearer: [] }],
  request: shipmentNumberParam,
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(shipmentSchema), 'Shipment refreshed'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/shipments/{shipmentNumber}/cancel`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: cancel a shipment',
  description:
    'Before pickup this is ours to decide. After pickup the courier owns the parcel, so the ' +
    'shipment moves to CANCELLATION_REQUESTED and waits - in transit, out for delivery or after a ' +
    'failed attempt alike (A-087). A cancelled COD parcel collects nothing: ' +
    'its amount moves to a parcel still going to the customer, in the same transaction (A-007).',
  security: [{ adminBearer: [] }],
  request: {
    ...shipmentNumberParam,
    body: { content: { 'application/json': { schema: shipmentCancelSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(
      successBodySchema(shipmentSchema),
      'Shipment cancelled or cancellation requested',
    ),
  },
});

/* ---------------------------------------------------------------- admin: NDR */

/* BC-66: exactly the shared `NdrRecordDto` and `NdrActionResultDto`, by the shared schemas. */
const ndrRecordSchema = registry.register(
  'NdrRecord',
  ndrRecordDtoSchema.openapi({
    description:
      'BC-66: `NdrRecordDto` in @shared/types/fulfilment, one failed delivery: its parcel ' +
      '(`shipmentId`, `shipmentNumber`, `awbNumber`) and order (`orderId`, `orderNumber`), why ' +
      'it failed and how often, and the decision taken. `providerNdrId` is the courier\u2019s own ' +
      'id for it (null for one recorded here). `shipment` repeats the parcel as the list ' +
      'answered it before BC-66: deprecated until Phase 8. A-210: `allowedActions`, the ' +
      'decisions `POST /admin/ndr/{id}/action` accepts now - every NDR action while the NDR is ' +
      'OPEN, ACTION_REQUESTED or RTO and its parcel is UNDELIVERED, none otherwise.',
  }),
);

const ndrActionResultSchema = registry.register(
  'NdrActionResult',
  ndrActionResultDtoSchema.openapi({
    description:
      'BC-66: `NdrActionResultDto`, the record decided, and `providerAccepted`: whether the ' +
      'courier took the decision (false when it cannot act on one, or refused it; the decision ' +
      'is recorded all the same).',
  }),
);

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/ndr`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: failed deliveries awaiting a decision',
  description: 'Newest first; `status` filters. Each row is the shared `NdrRecordDto` (BC-66).',
  security: [{ adminBearer: [] }],
  request: { query: ndrListQuerySchema },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(z.array(ndrRecordSchema)), 'NDR records'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/ndr/{id}/action`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: reattempt delivery or send it back',
  description:
    'A decision for a parcel whose delivery failed and that still waits on one: the shipment must ' +
    'be UNDELIVERED, otherwise 422 NDR_NOT_ACTIONABLE with details { ndrId, shipmentNumber, ' +
    'shipmentStatus } and nothing is recorded or asked of the courier (A-088). An NDR is settled ' +
    'with its parcel: RESOLVED once the parcel is DELIVERED, CLOSED once it is back with us, ' +
    'cancelled or lost; acting on a settled one is 409 NDR_ALREADY_RESOLVED. The decision is ' +
    'written under the order lock, by compare-and-set on the NDR, with the RETURN parcel moved to ' +
    'RTO_INITIATED in the same transaction: a parcel that moved meanwhile answers 422 ' +
    'NDR_NOT_ACTIONABLE and keeps its settled NDR. The courier is asked only after the decision ' +
    'is written. A-210: the answer\u2019s `allowedActions` say what can be decided next (none ' +
    'after RETURN, whose parcel is then on its way back).',
  security: [{ adminBearer: [] }],
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: ndrActionSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(ndrActionResultSchema), 'Decision recorded'),
  },
});

/* ------------------------------------------------------------ admin: returns */

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/orders/{orderNumber}/returns`,
  tags: ['Admin returns'],
  summary: 'Admin: raise a return for the customer (A-047)',
  description:
    'Returns are staff-operated (PROJECT_CONTEXT \u00a722): the customer calls or writes, staff raise ' +
    'the return here, whether or not customer returns are switched on. Needs an Idempotency-Key ' +
    'header (422 VALIDATION_ERROR without one, `details.header`; a retried click with the same ' +
    'key answers the return it raised). Only delivered units still with the customer ' +
    'can come back (422 RETURN_OVER_QUANTITY naming `items.N.qty`; an order with nothing delivered ' +
    'or in a status that takes no returns is 422 ORDER_NOT_RETURNABLE). The return window binds ' +
    'staff too: once it has closed (422 RETURN_WINDOW_CLOSED with `closedAt`), `outsideWindow: ' +
    'true` raises a late return on purpose, audited as a warning. No store credit. The lines are ' +
    'priced by the refund calculator, as their refund will be (A-186), after what the order\u2019s ' +
    'other open returns hold (R-1: two returns of one line are each priced their own units, and ' +
    'the one taking the order\u2019s last units gives the rounding back). Written in one transaction ' +
    'under the order lock with its audit row and the order\u2019s move to RETURN_REQUESTED: of two ' +
    'raises of the last unit at once, one lands (A-081).',
  security: [{ adminBearer: [] }],
  request: {
    ...orderNumberParam,
    body: { content: { 'application/json': { schema: adminReturnCreateSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    201: jsonContent(successBodySchema(returnSchema), 'Return raised (REQUESTED)'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/returns`,
  tags: ['Admin returns'],
  summary: 'Admin: list return requests',
  security: [{ adminBearer: [] }],
  request: { query: adminReturnListQuerySchema },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(z.array(returnSchema)), 'Return requests'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/returns/{returnNumber}`,
  tags: ['Admin returns'],
  summary: 'Admin: one return request',
  security: [{ adminBearer: [] }],
  request: returnNumberParam,
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(returnSchema), 'Return request'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/returns/{returnNumber}/approve`,
  tags: ['Admin returns'],
  summary: 'Admin: approve a return, possibly for fewer units',
  security: [{ adminBearer: [] }],
  request: {
    ...returnNumberParam,
    body: { content: { 'application/json': { schema: returnApproveSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(returnSchema), 'Return approved'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/returns/{returnNumber}/reject`,
  tags: ['Admin returns'],
  summary: 'Admin: reject a return',
  description:
    'With the order\u2019s move it causes, in one transaction: back to DELIVERED when no other ' +
    'return is open, or RETURNED when one was completed. That move\u2019s timeline entry reads ' +
    '"{returnNumber} rejected" and is the team\u2019s, never shown to the shopper (A-048).',
  security: [{ adminBearer: [] }],
  request: {
    ...returnNumberParam,
    body: { content: { 'application/json': { schema: returnRejectSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(returnSchema), 'Return rejected'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/returns/{returnNumber}/receive`,
  tags: ['Admin returns'],
  summary: 'Admin: mark the goods as physically back',
  security: [{ adminBearer: [] }],
  request: returnNumberParam,
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(returnSchema), 'Return received'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/returns/{returnNumber}/pickup`,
  tags: ['Admin returns'],
  summary: 'Admin: record who collects the goods, and when (D2)',
  description:
    'Pickup is arranged by staff outside the system; the return records who collects (a ' +
    'courier\u2019s name, or our own van) and when (a date-only day is 00:00 IST, a date-time ' +
    'without a zone is IST). `null` clears a field, an absent one is kept. Changed while the ' +
    'return is open (UPDATE_PICKUP in its `allowedActions`); once it is closed or its completion ' +
    'is claimed, 409 RETURN_NOT_EDITABLE { returnNumber, status } and nothing changes. Each change ' +
    'is an audit row with what it was. The status does not move.',
  security: [{ adminBearer: [] }],
  request: {
    ...returnNumberParam,
    body: { content: { 'application/json': { schema: returnPickupSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(returnSchema), 'Pickup recorded'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/returns/{returnNumber}/inspect`,
  tags: ['Admin returns'],
  summary: 'Admin: record what was actually in the box',
  description:
    'Condition decides whether goods may be resold; `restock` decides whether they actually go ' +
    'back. BOTH must hold \u2014 a resellable but discontinued line can come back without re-entering stock.',
  security: [{ adminBearer: [] }],
  request: {
    ...returnNumberParam,
    body: { content: { 'application/json': { schema: returnInspectSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(returnSchema), 'Inspection recorded'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/returns/{returnNumber}/cancel`,
  tags: ['Admin returns'],
  summary: 'Admin: cancel a return the customer no longer sends (D2)',
  description:
    'Until the goods are received (CANCEL in its `allowedActions`: REQUESTED, APPROVED, ' +
    'PICKUP_SCHEDULED, IN_TRANSIT). Later, or twice, 409 RETURN_TRANSITION_INVALID; decided on a ' +
    'status someone changed since, 409 RETURN_CHANGED. In one transaction with its audit row ' +
    '(WARNING, with `note`) and the order\u2019s move: back to DELIVERED when no other return is ' +
    'open, or RETURNED when one was completed. That move\u2019s timeline entry reads ' +
    '"{returnNumber} cancelled" and is the team\u2019s, never shown to the shopper (A-048).',
  security: [{ adminBearer: [] }],
  request: {
    ...returnNumberParam,
    body: { content: { 'application/json': { schema: returnCancelSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(returnSchema), 'Return cancelled'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/returns/{returnNumber}/complete`,
  tags: ['Admin returns'],
  summary: 'Admin: close the return, restock and raise the refund',
  description:
    'Happens once (A-017): the return is claimed (INSPECTED \u2192 COMPLETING) before anything moves, so ' +
    'a second click answers 409 RETURN_ALREADY_COMPLETING. Each line restocks once and the refund ' +
    'carries the reference `{returnNumber}/REFUND`, so a completion a dead request left in ' +
    'COMPLETING is finished, not repeated, by calling this again after two minutes. The refund is ' +
    'priced as the return was (R-1, A-186), so it pays `approvedAmountPaise` whichever of the ' +
    'order\u2019s returns completes first. When it cannot (fewer units arrived than were approved, or ' +
    'the order\u2019s other returns or refunds changed after the approval) it is re-priced, never ' +
    'refused: it pays what is owed now, `refundedAmountPaise` says so beside the approved amount, ' +
    'and the refund\u2019s `reasonNote` and the completion\u2019s audit row (WARNING) say why. A ' +
    'line whose stock change fails does not stop the refund or the completion: the reconciliation ' +
    'run puts its resellable units back on sale later, each once, and its `qtyRestocked` then ' +
    'reaches `qtyReceived` (the Part C sweep, class 4).',
  security: [{ adminBearer: [] }],
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(returnSchema), 'Return completed'),
  },
  request: returnNumberParam,
});

/* ------------------------------------------------------------ admin: refunds */

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/orders/{orderNumber}/refunds/preview`,
  tags: ['Admin refunds'],
  summary: 'Admin: what this refund would cost, and who pays it',
  description:
    'NO SIDE EFFECTS, and no amount is accepted: quantities in, money out. Shows the per-line ' +
    'maths and the reversal plan for every linked account before anything is committed. A refund ' +
    'the calculator refuses (more units than remain, a line not on the order, nothing left) is ' +
    '422 REFUND_CALCULATION_INVALID, as when it is raised; a unit an open return holds is 409 ' +
    'REFUND_UNITS_IN_RETURN, as when it is raised (S-1).',
  security: [{ adminBearer: [] }],
  request: {
    ...orderNumberParam,
    body: { content: { 'application/json': { schema: refundPreviewSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(refundPreviewResponse), 'Refund preview'),
    409: jsonContent(errorBodySchema, 'REFUND_UNITS_IN_RETURN'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/orders/{orderNumber}/refunds`,
  tags: ['Admin refunds'],
  summary: 'Admin: raise a refund (records it; moves no money)',
  description:
    'The amount is derived from the frozen order lines and FROZEN on the refund, so the figures ' +
    'an approver sees are the figures that will be paid. Refunds still in flight (requested, ' +
    'approved, executing or unverified) already claim their units and money, so a unit is never ' +
    'claimed twice: 422 REFUND_CALCULATION_INVALID (A-017). A-036/A-075: each unit takes its ' +
    'share of what is left of its line, head by head (CGST, SGST, IGST frozen on each item); the ' +
    'tax charged on the line\u2019s share of the delivery goes back with the delivery charge, and ' +
    'the delivery and the rounding go back once each, claimed like the units. `lines` may be ' +
    'empty only once every unit has gone back, to return the delivery charge (with its tax) and ' +
    'the rounding left. A-078: a refund no longer changes the order\u2019s `status` - its ' +
    '`paymentStatus` becomes PARTIALLY_REFUNDED or REFUNDED when it is booked - and units not ' +
    'yet in a parcel are taken off the shipping with it (each item\u2019s `withdrawnQty`). S-1: a ' +
    'unit an open return holds is that return\u2019s to refund: asked for here, 409 ' +
    'REFUND_UNITS_IN_RETURN, "1 unit of {sku} is coming back in return {returnNumber}: refund it ' +
    'through that return, or cancel that return first. {available} can be refunded here.", ' +
    'details { orderItemId, sku, requested, available, held, returnId, returnNumber, ' +
    'returnNumbers, field: "lines.N.qty" }. The units no return holds are refunded, and priced, ' +
    'as the order stands: a held unit has not come back yet, so it never makes a refund the one ' +
    'that closes the order (its delivery charge and rounding).',
  security: [{ adminBearer: [] }],
  request: {
    ...orderNumberParam,
    body: { content: { 'application/json': { schema: refundRequestSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    201: jsonContent(successBodySchema(anyObject), 'Refund requested'),
    409: jsonContent(errorBodySchema, 'REFUND_UNITS_IN_RETURN'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/refunds/{id}/approve`,
  tags: ['Admin refunds'],
  summary: 'Admin: approve a refund',
  description:
    'A REQUESTED refund becomes APPROVED; approving an APPROVED one answers it as it is. Any ' +
    'other status is 409 REFUND_NOT_APPROVABLE (403 REFUND_AWAITING_VERIFICATION while it is held ' +
    'for verification). A-210: the refund answered carries `allowedActions` (APPROVE, EXECUTE), ' +
    'what the refund routes accept now, as the order detail\u2019s refunds do; the raise and ' +
    'the execution answer them too.',
  security: [{ adminBearer: [] }],
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: refundApproveSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(anyObject), 'Refund approved'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/refunds/{id}/execute`,
  tags: ['Admin refunds'],
  summary: 'Admin: send the refund to the provider',
  description:
    'Reserves the capacity, then calls the provider. A timeout is held as PENDING_VERIFICATION ' +
    'and can only be resolved by reconciliation \u2014 never retried from here. The refund\u2019s lines ' +
    'are checked again inside that reservation: a retried FAILED refund whose units another refund ' +
    'has taken since answers 409 REFUND_LINE_EXCEEDED and calls nobody (A-017); so does one whose ' +
    'tax, delivery charge or rounding another refund has taken since (A-036), and one whose units ' +
    'a parcel took while it was FAILED (A-078: the customer has those goods). A retried FAILED ' +
    'refund one of whose units an open return holds now (raised while it was FAILED) answers 409 ' +
    'REFUND_UNITS_IN_RETURN with the raise\u2019s words and details, but no `field`, and calls ' +
    'nobody: that unit is the return\u2019s to refund (the Part C sweep, A-219\u2019s class).',
  security: [{ adminBearer: [] }],
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: refundExecuteSchema } } },
  },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(anyObject), 'Refund executed'),
    409: jsonContent(errorBodySchema, 'REFUND_UNITS_IN_RETURN, REFUND_LINE_EXCEEDED'),
  },
});

/* ------------------------------------------------- admin: shipping settings */

const shippingSettingsDtoSchema = registry.register(
  'ShippingSettings',
  z
    .object({
      defaultProviderCode: z
        .string()
        .nullable()
        .describe(
          'The courier a shipment uses when it names none; null when no usable courier is the ' +
            'default (a shipment must then name one)',
        ),
      defaultPickupLocationCode: z
        .string()
        .nullable()
        .describe('The pickup point a shipment leaves from when it names none'),
      returnWindowDays: z
        .number()
        .int()
        .describe(
          'Days after delivery a customer may still return goods: what the returns service ' +
            'enforces and `GET /settings/public` shows as `fulfilment.return_window_days`',
        ),
      options: z.object({
        providers: z
          .array(
            z.object({
              code: z.string(),
              name: z.string(),
              driver: z.enum(SHIPPING_PROVIDER_DRIVERS),
            }),
          )
          .describe(
            'Couriers this server can use now: active, not on hold, never the demo courier in ' +
              'production (A-089)',
          ),
        pickupLocations: z
          .array(z.object({ code: z.string(), name: z.string(), city: z.string() }))
          .describe('Active pickup points'),
      }),
    })
    .openapi({
      description:
        'A-185: `ShippingSettingsDto` in @shared/types/fulfilment. Every value is the one the ' +
        'server acts on. Cash on delivery is the payment settings (A-037); the courier automation ' +
        '(strategy, NDR policy, tracking polls) arrives with Shiprocket in Phase 10.',
    }),
);

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/shipping/settings`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: shipping settings',
  description: 'Needs `system.setting.read`.',
  security: [{ adminBearer: [] }],
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(shippingSettingsDtoSchema), 'Shipping settings'),
  },
});

registry.registerPath({
  method: 'put',
  path: `${ADMIN_PREFIX}/shipping/settings`,
  tags: ['Admin fulfilment'],
  summary: 'Admin: update the shipping settings',
  description:
    'A-185: needs `system.setting.update`. The fields sent are checked first and written ' +
    'together; a refusal changes nothing, and names its field in `details.field`: 422 ' +
    '`SHIPPING_PROVIDER_UNKNOWN`, `SHIPPING_PROVIDER_DISABLED` (switched off, on hold, or the ' +
    'demo courier in production; `details.provider`), `PICKUP_LOCATION_UNKNOWN` and ' +
    '`PICKUP_LOCATION_INACTIVE` (`details.pickupLocation`). Any other field is 422 ' +
    '`VALIDATION_ERROR`. Each change is an audit row (`SETTING_CHANGED`, `ShippingSettings`).',
  security: [{ adminBearer: [] }],
  request: { body: { content: { 'application/json': { schema: shippingSettingsSchema } } } },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(
      successBodySchema(shippingSettingsDtoSchema),
      'Shipping settings, as shipments now read them',
    ),
  },
});

/* --------------------------------------------------------- customer surface */

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/orders/{orderNumber}/shipments`,
  tags: ['My orders'],
  summary: 'The shipment timeline for one of my orders',
  description:
    'One entry per parcel, typed by the shared `ShipmentTrackingDto` (BC-34). `timeline` holds ' +
    'only the events marked customer-visible, in the words of public tracking: an entry staff or ' +
    'the system wrote says the standard words for its status (IN_TRANSIT "Your parcel is on its ' +
    'way.") and no `location`, so a cancel reason, a manual description or place and an NDR note ' +
    'never reach the owner; a courier scan keeps the courier\u2019s own words and place. Cost, COD ' +
    'float and internal notes never appear. Staff tell the customer something in a ' +
    'customer-visible note on the order (`GET /me/orders/{orderNumber}/timeline`).',
  security: [{ customerBearer: [] }],
  request: orderNumberParam,
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(z.array(shipmentTrackingSchema)), 'Shipments'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/orders/{orderNumber}/returns`,
  tags: ['My orders'],
  summary: 'My return requests for an order',
  description:
    'FEATURE-FLAGGED (FEATURE_CUSTOMER_RETURNS, default off). Returns are normally raised by an ' +
    'admin on the customer\u2019s behalf; while the flag is off this answers 404. Each return as ' +
    'its shopper reads it, newest first (`ShopperReturn`, as `Order.returns`): never who collects ' +
    'it, a reason or a note staff typed (D2).',
  security: [{ customerBearer: [] }],
  request: orderNumberParam,
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(z.array(shopperReturnSchema)), 'Return requests'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/orders/{orderNumber}/returnable`,
  tags: ['My orders'],
  summary: 'What can still be returned, and whether the window is open',
  description: 'FEATURE-FLAGGED (FEATURE_CUSTOMER_RETURNS, default off).',
  security: [{ customerBearer: [] }],
  request: orderNumberParam,
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(anyObject), 'Returnable quantities'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/me/orders/{orderNumber}/returns`,
  tags: ['My orders'],
  summary: 'Request a return',
  description:
    'FEATURE-FLAGGED (FEATURE_CUSTOMER_RETURNS, default off). 201 with the return as its ' +
    'shopper reads it (`ShopperReturn`, D2). `resolution` is REFUND (the default), EXCHANGE or ' +
    'NONE, as staff raise one: there is no store credit (A-220: 422 VALIDATION_ERROR naming ' +
    '`resolution`).',
  security: [{ customerBearer: [] }],
  request: {
    ...orderNumberParam,
    body: {
      content: { 'application/json': { schema: returnCreateSchema.omit({ orderNumber: true }) } },
    },
  },
  responses: {
    ...commonErrorResponses,
    201: jsonContent(successBodySchema(shopperReturnSchema), 'Return requested'),
  },
});

/* BC-47: exactly the shared `PublicShipmentTrackingDto`, by the shared schema. */
const publicShipmentTrackingSchema = registry.register(
  'PublicShipmentTracking',
  publicShipmentTrackingDtoSchema.openapi({
    description:
      'BC-47: `PublicShipmentTrackingDto` in @shared/types/fulfilment. The parcel\u2019s progress ' +
      'and nothing that identifies the buyer: no shipment or order number, no items, no address, ' +
      'no name, no amount. `status` is any shipment status, the end states included: DELIVERED ' +
      '(`deliveredAt` set), RTO_INITIATED (coming back to us), RTO_DELIVERED (back with us), ' +
      'LOST, CANCELLATION_REQUESTED and CANCELLED. `trackingUrl` is the courier\u2019s own page ' +
      'for a hand-arranged parcel, an https link staff gave (B4), null when they gave none. ' +
      '`timeline` holds the customer-visible events, oldest first. An entry staff or the system ' +
      'wrote says the standard words for its status (IN_TRANSIT "Your parcel is on its way.") and ' +
      'no `location`: a cancel reason, a manual description or place and an NDR note never reach ' +
      'this page. A courier scan keeps the courier\u2019s own words and place.',
  }),
);

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/track/shipments/{awb}`,
  tags: ['Storefront'],
  summary: 'Public tracking by AWB',
  description:
    'The timeline only \u2014 no address, no total, nothing that identifies the buyer. Limited ' +
    'per client like order tracking (BC-32): past AUTH_RATE_LIMIT_MAX in a window, 429 ' +
    'RATE_LIMITED with draft-7 `RateLimit` and `RateLimit-Policy` headers; the limiter counts ' +
    'first. A tracking number outside 3 to 60 characters is 422 VALIDATION_ERROR (`details[]` ' +
    'names `params` `awb`); one nobody shipped under is 404. A number is found typed in any ' +
    'case and with spaces around it, as dockets are stored since B4 (trimmed, upper-cased); one ' +
    'stored before B4 is found typed as it was stored. Of the parcels a number names, the newest ' +
    'answers.',
  request: { params: awbParamSchema },
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(publicShipmentTrackingSchema), 'Tracking timeline'),
    404: jsonContent(errorBodySchema, 'No shipment with that tracking number'),
    429: jsonContent(errorBodySchema, 'RATE_LIMITED'),
  },
});

/* ------------------------------------------------------------------ routes */

adminFulfilmentRouter.get(
  '/shipments',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ query: adminShipmentListQuerySchema }),
  asyncHandler(adminShipmentController.list),
);

adminFulfilmentRouter.get(
  '/shipments/:shipmentNumber',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ params: shipmentNumberParamSchema }),
  asyncHandler(adminShipmentController.detail),
);

adminFulfilmentRouter.get(
  '/orders/:orderNumber/shipments',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ params: orderNumberParamSchema }),
  asyncHandler(adminShipmentController.forOrder),
);

adminFulfilmentRouter.post(
  '/orders/:orderNumber/shipments',
  ...adminGuard,
  requirePermission('order.order.fulfil'),
  // A-042: a parcel takes goods out of the warehouse, so a retried click must replay the parcel
  // it drafted, never draft a second one.
  idempotency('shipment-create', { required: true }),
  validate({ params: orderNumberParamSchema, body: shipmentCreateBodySchema }),
  asyncHandler(adminShipmentController.create),
);

adminFulfilmentRouter.get(
  '/orders/:orderNumber/serviceability',
  authenticate('ADMIN'),
  requirePermission('order.order.fulfil'),
  validate({ params: orderNumberParamSchema, query: serviceabilityQuerySchema }),
  asyncHandler(adminShipmentController.serviceability),
);

adminFulfilmentRouter.post(
  '/shipments/:shipmentNumber/awb',
  ...adminGuard,
  requirePermission('order.order.fulfil'),
  idempotency('shipment-awb'),
  validate({ params: shipmentNumberParamSchema, body: assignAwbSchema }),
  asyncHandler(adminShipmentController.assignAwb),
);

adminFulfilmentRouter.post(
  '/shipments/:shipmentNumber/pickup',
  ...adminGuard,
  requirePermission('order.order.fulfil'),
  validate({ params: shipmentNumberParamSchema, body: schedulePickupSchema }),
  asyncHandler(adminShipmentController.schedulePickup),
);

adminFulfilmentRouter.post(
  '/shipments/:shipmentNumber/status',
  ...adminGuard,
  requirePermission('order.order.fulfil'),
  validate({ params: shipmentNumberParamSchema, body: shipmentStatusSchema }),
  asyncHandler(adminShipmentController.setStatus),
);

adminFulfilmentRouter.post(
  '/shipments/:shipmentNumber/sync',
  ...adminGuard,
  requirePermission('order.order.fulfil'),
  validate({ params: shipmentNumberParamSchema }),
  asyncHandler(adminShipmentController.sync),
);

adminFulfilmentRouter.post(
  '/shipments/:shipmentNumber/cancel',
  ...adminGuard,
  requirePermission('order.order.fulfil'),
  validate({ params: shipmentNumberParamSchema, body: shipmentCancelSchema }),
  asyncHandler(adminShipmentController.cancel),
);

adminFulfilmentRouter.get(
  '/ndr',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ query: ndrListQuerySchema }),
  asyncHandler(adminNdrController.list),
);

adminFulfilmentRouter.post(
  '/ndr/:id/action',
  ...adminGuard,
  requirePermission('order.order.fulfil'),
  validate({ params: idParamSchema, body: ndrActionSchema }),
  asyncHandler(adminNdrController.act),
);

adminFulfilmentRouter.get(
  '/returns',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ query: adminReturnListQuerySchema }),
  asyncHandler(adminReturnController.list),
);

adminFulfilmentRouter.post(
  '/orders/:orderNumber/returns',
  ...adminGuard,
  requirePermission('order.order.update'),
  // A-047 - a return moves money and stock later, so a retried click answers the one it raised.
  idempotency('return-raise', { required: true }),
  validate({ params: orderNumberParamSchema, body: adminReturnCreateSchema }),
  asyncHandler(adminReturnController.raise),
);

adminFulfilmentRouter.get(
  '/returns/:returnNumber',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ params: returnNumberParamSchema }),
  asyncHandler(adminReturnController.detail),
);

adminFulfilmentRouter.post(
  '/returns/:returnNumber/approve',
  ...adminGuard,
  requirePermission('order.order.update'),
  validate({ params: returnNumberParamSchema, body: returnApproveSchema }),
  asyncHandler(adminReturnController.approve),
);

adminFulfilmentRouter.post(
  '/returns/:returnNumber/reject',
  ...adminGuard,
  requirePermission('order.order.update'),
  validate({ params: returnNumberParamSchema, body: returnRejectSchema }),
  asyncHandler(adminReturnController.reject),
);

adminFulfilmentRouter.post(
  '/returns/:returnNumber/receive',
  ...adminGuard,
  requirePermission('order.order.update'),
  validate({ params: returnNumberParamSchema }),
  asyncHandler(adminReturnController.receive),
);

adminFulfilmentRouter.post(
  '/returns/:returnNumber/pickup',
  ...adminGuard,
  requirePermission('order.order.update'),
  validate({ params: returnNumberParamSchema, body: returnPickupSchema }),
  asyncHandler(adminReturnController.updatePickup),
);

adminFulfilmentRouter.post(
  '/returns/:returnNumber/inspect',
  ...adminGuard,
  requirePermission('order.order.update'),
  validate({ params: returnNumberParamSchema, body: returnInspectSchema }),
  asyncHandler(adminReturnController.inspect),
);

adminFulfilmentRouter.post(
  '/returns/:returnNumber/cancel',
  ...adminGuard,
  requirePermission('order.order.update'),
  validate({ params: returnNumberParamSchema, body: returnCancelSchema }),
  asyncHandler(adminReturnController.cancel),
);

adminFulfilmentRouter.post(
  '/returns/:returnNumber/complete',
  ...adminGuard,
  requirePermission('order.refund.create'),
  validate({ params: returnNumberParamSchema }),
  asyncHandler(adminReturnController.complete),
);

adminFulfilmentRouter.post(
  '/orders/:orderNumber/refunds/preview',
  ...adminGuard,
  requirePermission('order.refund.read'),
  validate({ params: orderNumberParamSchema, body: refundPreviewSchema }),
  asyncHandler(adminRefundController.preview),
);

adminFulfilmentRouter.post(
  '/orders/:orderNumber/refunds',
  ...adminGuard,
  requirePermission('order.refund.create'),
  idempotency('refund-request'),
  validate({ params: orderNumberParamSchema, body: refundRequestSchema }),
  asyncHandler(adminRefundController.request),
);

adminFulfilmentRouter.post(
  '/refunds/:id/approve',
  ...adminGuard,
  requirePermission('order.refund.approve'),
  validate({ params: idParamSchema, body: refundApproveSchema }),
  asyncHandler(adminRefundController.approve),
);

adminFulfilmentRouter.post(
  '/refunds/:id/execute',
  ...adminGuard,
  // Executing moves real money, so it needs the approval permission, not merely create.
  requirePermission('order.refund.approve'),
  idempotency('refund-execute'),
  validate({ params: idParamSchema, body: refundExecuteSchema }),
  asyncHandler(adminRefundController.execute),
);

/* A-185: settings, so the settings permissions (as the content settings and templates use). */
adminFulfilmentRouter.get(
  '/shipping/settings',
  authenticate('ADMIN'),
  requirePermission('system.setting.read'),
  asyncHandler(adminShippingSettingsController.read),
);

adminFulfilmentRouter.put(
  '/shipping/settings',
  ...adminGuard,
  requirePermission('system.setting.update'),
  validate({ body: shippingSettingsSchema }),
  asyncHandler(adminShippingSettingsController.update),
);

/* ------------------------------------------------------ customer and public */

/**
 * Customer-initiated returns are FROZEN behind a flag, default off.
 *
 * Returns are an admin-operated process: a customer asks by phone or WhatsApp and an admin raises
 * it in the console. The endpoints below are built and tested, but until the flag is on they answer
 * 404 rather than 403 — the feature does not exist for customers, it is not merely forbidden to
 * them, and a 403 would tell them otherwise.
 *
 * The ADMIN return routes above are unaffected.
 */
const customerReturnsGate: RequestHandler = (_req, _res, next) => {
  if (!customerReturnsEnabled) {
    next(AppError.notFound('Route not found'));
    return;
  }

  next();
};

fulfilmentRouter.get(
  '/me/orders/:orderNumber/shipments',
  authenticate('CUSTOMER'),
  validate({ params: orderNumberParamSchema }),
  asyncHandler(customerFulfilmentController.shipments),
);

fulfilmentRouter.get(
  '/me/orders/:orderNumber/returns',
  customerReturnsGate,
  authenticate('CUSTOMER'),
  validate({ params: orderNumberParamSchema }),
  asyncHandler(customerFulfilmentController.returns),
);

fulfilmentRouter.get(
  '/me/orders/:orderNumber/returnable',
  customerReturnsGate,
  authenticate('CUSTOMER'),
  validate({ params: orderNumberParamSchema }),
  asyncHandler(customerFulfilmentController.returnable),
);

fulfilmentRouter.post(
  '/me/orders/:orderNumber/returns',
  customerReturnsGate,
  ...customerGuard,
  idempotency('return-create'),
  validate({
    params: orderNumberParamSchema,
    body: returnCreateSchema.omit({ orderNumber: true }),
  }),
  asyncHandler(customerFulfilmentController.requestReturn),
);

fulfilmentRouter.get(
  '/track/shipments/:awb',
  // BC-32: tracking numbers must not be enumerable at the global rate.
  authRateLimit('shipment-track', { keyBy: 'ip' }),
  validate({ params: awbParamSchema }),
  asyncHandler(customerFulfilmentController.trackByAwb),
);
