import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import {
  CANCEL_BLOCKED_REASONS,
  CHECKOUT_UNAVAILABLE_CODES,
  COD_GUEST_VERIFICATION_MODES,
  PAYMENT_PROVIDERS,
  RETURN_RESOLUTIONS,
  RETURN_STATUSES,
  SHOPPER_REFUND_STATES,
} from '@shared/enums';
import { idParamSchema, largePageListQuerySchema } from '@shared/schemas/common';
import {
  adminOrderCancelSchema,
  adminOrderListQuerySchema,
  adminOrderStatusSchema,
  checkoutContactVerifySchema,
  codCollectedSchema,
  checkoutInitSchema,
  checkoutPatchSchema,
  checkoutSessionParamSchema,
  myOrderListQuerySchema,
  orderCancelSchema,
  orderNumberParamSchema,
  orderTrackSchema,
  paymentSettingsSchema,
  placeOrderSchema,
  reconcileSchema,
  splitAccountCreateSchema,
  splitAccountUpdateSchema,
  splitRuleCreateSchema,
  splitRuleListQuerySchema,
  splitRuleUpdateSchema,
  splitSimulateSchema,
  verifyPaymentSchema,
  webhookListQuerySchema,
} from '@shared/schemas/order';

import {
  adminOrderController,
  adminPaymentController,
  checkoutController,
  orderController,
  webhookController,
} from '../controllers/order.controller';
import {
  commonErrorResponses,
  errorBodySchema,
  IST_DATE_FILTERS,
  jsonContent,
  PAGED_LIST,
  pagedBodySchema,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import { otpDeliverable } from '../config/env';
import {
  asyncHandler,
  authRateLimit,
  authenticate,
  idempotency,
  optionalAuth,
  requireCapability,
  requirePermission,
  validate,
} from '../middleware';
import { csrfProtection } from '../modules/auth/csrf.service';

/**
 * Prompt 9A — checkout, orders, payments and the Route split.
 *
 * Guests check out too, so the customer-facing routes run behind `optionalAuth('CUSTOMER')`; the
 * `/me/*` routes additionally require a real session. The webhook route is signature-authenticated
 * only and is mounted on its own router so it can keep the RAW body.
 */

const ADMIN_PREFIX = `${API_PREFIX}/admin`;

const guestGuard = [optionalAuth('CUSTOMER'), csrfProtection('CUSTOMER')];
const customerGuard = [authenticate('CUSTOMER'), csrfProtection('CUSTOMER')];
const adminGuard = [authenticate('ADMIN'), csrfProtection('ADMIN')];

export const checkoutRouter: Router = Router();
export const webhookRouter: Router = Router();
export const adminOrderRouter: Router = Router();

/* ----------------------------------------------------------- OpenAPI docs */

const anyObject = z.record(z.any());

const checkoutSessionSchema = registry.register(
  'CheckoutSession',
  z
    .object({
      id: z.string(),
      step: z.string(),
      orderNumber: z
        .string()
        .nullable()
        .describe('BC-30: the number of the order this session placed; null until it places one'),
      customerNote: z
        .string()
        .nullable()
        .describe('BC-36: the note from init, PATCH or place; the order copies it'),
      breakdown: anyObject.describe(
        'A live quote — frozen onto the order only at placement. BC-78: each of its `lines` also ' +
          'says `manufacturedInHouse` (the piece is made in the shop’s own workshop).',
      ),
      quotedTotalPaise: z.number().int(),
      priceChanged: z
        .boolean()
        .describe('True when the live quote no longer matches the agreed one'),
      methods: z
        .array(
          z
            .object({
              provider: z.string(),
              label: z.string(),
              isAvailable: z.boolean(),
              unavailableReason: z.string().nullable(),
              unavailableCode: z
                .enum(CHECKOUT_UNAVAILABLE_CODES)
                .nullable()
                .describe(
                  'BC-37: DISABLED (switched off in the payment settings), PINCODE (not at this ' +
                    'pincode), LIMIT (above the COD limit), ONLINE_UNAVAILABLE (online payment is ' +
                    'not enabled on this server); A-026: OPEN_ORDER_LIMIT (the buyer already has ' +
                    'as many undelivered COD orders as allowed), CONTACT_UNVERIFIED (a guest must ' +
                    'confirm their mobile number first - POST .../contact/code, then ' +
                    '.../contact/verify); null when available',
                ),
              feePaise: z
                .number()
                .int()
                .describe(
                  "A-037: what this method adds - the payment settings' COD fee, 0 otherwise; " +
                    'charged with delivery (inside shippingPaise, taxed like it)',
                ),
              grandTotalPaise: z
                .number()
                .int()
                .describe('A-037: the order total when paid this way, fee and its tax included'),
            })
            .passthrough(),
        )
        .describe(
          'Every payment method, with why it is not offered when it is not. A-037: the admin ' +
            'payment settings decide (methods, COD switch, COD limit and fee), read on every quote',
        ),
      issues: z.array(anyObject),
      isCheckoutReady: z.boolean(),
      codAvailable: z.boolean(),
      contactPhoneVerified: z
        .boolean()
        .describe(
          'A-026: the session mobile number was confirmed by a one-time code (false again once ' +
            'the number changes)',
        ),
      expiresAt: z.string(),
    })
    .passthrough(),
);

/**
 * D2 - one return as its shopper reads it (the shared `ShopperReturnDto`): on the shopper's order
 * (`OrderDto.returns`) and on the shopper's own return routes (A-200's rule). Never a note, a
 * reason or a name staff typed.
 */
export const shopperReturnSchema = registry.register(
  'ShopperReturn',
  z.object({
    returnNumber: z.string().openapi({ example: 'CWR/2026-27/000001' }),
    status: z.enum(RETURN_STATUSES),
    resolution: z.enum(RETURN_RESOLUTIONS),
    requestedAt: z.string(),
    pickupAt: z.string().nullable(),
    completedAt: z.string().nullable(),
    items: z.array(
      z.object({
        orderItemId: z.string(),
        sku: z.string(),
        productName: z.string(),
        variantName: z.string().nullable(),
        qtyRequested: z.number().int(),
        qty: z
          .number()
          .int()
          .describe('Units it covers now: asked, then approved, then arrived; 0 once closed'),
      }),
    ),
    refund: z
      .object({
        state: z.enum(SHOPPER_REFUND_STATES),
        pendingPaise: z.number().int(),
        refundedPaise: z.number().int(),
        lastProcessedAt: z.string().nullable(),
      })
      .nullable(),
  }),
);

const orderSchema = registry.register(
  'Order',
  z
    .object({
      id: z.string(),
      orderNumber: z.string().openapi({ example: 'CW/2026-27/000001' }),
      status: z.string(),
      paymentStatus: z.string(),
      grandTotalPaise: z.number().int(),
      breakdown: anyObject.describe('The frozen PriceBreakdown — replayed, never re-quoted'),
      items: z.array(anyObject),
      cancelReason: z
        .string()
        .nullable()
        .describe(
          'Why the order was cancelled, once it is. A-200: a shopper reads it only when they ' +
            'cancelled it themselves or staff chose to show them why (null otherwise)',
        ),
      cancellable: z
        .boolean()
        .describe('BC-9: whether the cancel endpoint would accept this order now (a hint)'),
      cancelBlockedReason: z
        .enum(CANCEL_BLOCKED_REASONS)
        .nullable()
        .describe(
          'BC-9: why not, when `cancellable` is false. A-037: WINDOW_CLOSED - past the payment ' +
            "settings' cancellation window (the shopper's view only; staff may still cancel)",
        ),
      cancellableUntil: z
        .string()
        .nullable()
        .describe(
          "A-037: until when the shopper may cancel by themselves (the settings' window from " +
            'placedAt); null when no window applies or on the admin view',
        ),
      refund: z
        .object({
          state: z.enum(SHOPPER_REFUND_STATES),
          pendingPaise: z.number().int(),
          refundedPaise: z.number().int(),
          lastProcessedAt: z.string().nullable(),
        })
        .nullable()
        .describe(
          'Phase 3: the money going back on this order, as the shopper is told it (null when no ' +
            'refund was asked for). The least settled refund decides `state`: ATTENTION (our team ' +
            'is resolving it - promise no date), PROCESSING (at Razorpay), REQUESTED, PROCESSED',
        ),
      returns: z
        .array(shopperReturnSchema)
        .optional()
        .describe(
          'D2: the order\u2019s returns, newest first (only GET /me/orders/{orderNumber}): read-only, ' +
            'staff raise and run them. Never a note, a reason or a name staff typed; the refund ' +
            'is told as `refund` is (null until it is raised as the return is completed)',
        ),
    })
    .passthrough(),
);

/* A-200: one entry of an order's history, `OrderTimelineEntryDto` in @shared/types/order. */
const orderTimelineEntrySchema = registry.register(
  'OrderTimelineEntry',
  z.object({
    id: z.string(),
    fromStatus: z.string().nullable(),
    toStatus: z.string(),
    note: z
      .string()
      .nullable()
      .describe(
        'What the entry\u2019s writer noted; for a shopper, null unless noteIsCustomerVisible',
      ),
    actorType: z.string().describe('CUSTOMER, GUEST, ADMIN or SYSTEM'),
    actorName: z
      .string()
      .nullable()
      .describe(
        'Who wrote it; for a shopper, null on every entry the customer did not write, and on ' +
          '`POST /orders/track` null on every entry',
      ),
    isCustomerVisible: z.boolean().describe('Whether the entry is on the customer\u2019s timeline'),
    noteIsCustomerVisible: z
      .boolean()
      .optional()
      .describe(
        'Whether the customer reads `note`: the customer or the shop wrote it, or staff chose ' +
          'to show it (a note staff wrote is for the team unless they did; an unmarked ' +
          'cancellation only when the customer cancelled)',
      ),
    createdAt: z.string(),
  }),
);

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/checkout/init`,
  tags: ['Checkout'],
  summary: 'Open a checkout for the current cart',
  description:
    'Validates the cart with autoFix disabled and refuses on any BLOCKING issue, resolves and ' +
    'snapshots the addresses, checks serviceability, then quotes the cart and remembers the hash ' +
    'of that quote. NO AMOUNT IS ACCEPTED — every paise is computed server-side. A guest (no ' +
    'customer session) must give `contact.email` or `contact.phone` (an Indian mobile): neither ' +
    'is 422 CONTACT_REQUIRED with `details.field` (BC-31). The cart\u2019s open session is reused; ' +
    'if its order failed, expired or was cancelled, the session lets go of it (`orderId` and ' +
    '`orderNumber` null) so the shopper can place again (A-080). A shopper with no cart, or an ' +
    'empty one, is 422 CART_EMPTY, and no cart is opened for them (A-066 class). Two inits of one ' +
    'cart at once answer the same session; while that session\u2019s order is being placed an init ' +
    'is 409 CHECKOUT_PLACEMENT_IN_PROGRESS and changes nothing (A-096 class).',
  request: { body: { content: { 'application/json': { schema: checkoutInitSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(checkoutSessionSchema), 'Checkout session'),
    ...commonErrorResponses,
    409: jsonContent(
      errorBodySchema,
      'CHECKOUT_PLACEMENT_IN_PROGRESS: the cart\u2019s order is being placed now',
    ),
    422: jsonContent(
      errorBodySchema,
      'CART_EMPTY, CART_NOT_CHECKOUT_READY, NOT_SERVICEABLE or CONTACT_REQUIRED (a guest with no contact)',
    ),
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/checkout/{sessionId}`,
  tags: ['Checkout'],
  summary: 'The session, re-quoted (flags priceChanged)',
  request: { params: checkoutSessionParamSchema },
  responses: {
    200: jsonContent(successBodySchema(checkoutSessionSchema), 'Checkout session'),
    404: jsonContent(errorBodySchema, 'No such session'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: `${API_PREFIX}/checkout/{sessionId}`,
  tags: ['Checkout'],
  summary: 'Change the address, contact or payment method and re-quote',
  description:
    'A new delivery address the shop does not deliver to is refused here, as init refuses it: ' +
    '422 NOT_SERVICEABLE with `details.pincode`, and nothing changes (BC-33). An amendment is ' +
    'decided on the session as read and lands only on that version (A-092 class): of two sent at ' +
    'once (two tabs) both land, the later decided again on what the earlier wrote (after three ' +
    'tries 409 WRITE_CONFLICT: send it again); while the session\u2019s order is being placed it is ' +
    '409 CHECKOUT_PLACEMENT_IN_PROGRESS and changes nothing; once the order exists, 409 ' +
    'CHECKOUT_ALREADY_PLACED.',
  request: {
    params: checkoutSessionParamSchema,
    body: { content: { 'application/json': { schema: checkoutPatchSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(checkoutSessionSchema), 'Checkout session'),
    ...commonErrorResponses,
    409: jsonContent(
      errorBodySchema,
      'CHECKOUT_ALREADY_PLACED, CHECKOUT_PLACEMENT_IN_PROGRESS or WRITE_CONFLICT (send it again)',
    ),
    422: jsonContent(errorBodySchema, 'NOT_SERVICEABLE (`details.pincode`) or VALIDATION_ERROR'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/checkout/{sessionId}/place`,
  tags: ['Checkout'],
  summary: 'Create the order and the provider order',
  description:
    'Re-quotes and compares with the agreed hash; a difference is a 409 PRICE_CHANGED carrying ' +
    'the new breakdown rather than a silent charge. On success the order, its items, its address ' +
    'snapshots, its stock reservations and its split allocations are written in one transaction. ' +
    'One order per session, whatever the race: the session is claimed (status PLACING) before ' +
    'anything is created, and a concurrent or repeated submit answers with the same order, its ' +
    'real provider and providerOrderId, and the same `prefill`; `requiresPayment` is true only ' +
    'while that order can still be paid on that provider order (A-080). A session whose order ' +
    'failed, expired or was cancelled lets go of it, so the next place (or init, PATCH, or the ' +
    'contact-code routes) works on a new order rather than answering with the closed one. ' +
    '409 CHECKOUT_PLACEMENT_IN_PROGRESS means another submit ' +
    'is still placing it - read the session or the orders, do not place again. With an ' +
    'Idempotency-Key, a twin replays the first answer or gets 409 IDEMPOTENCY_IN_PROGRESS. The ' +
    'applied coupon is reserved under its row lock: 409 COUPON_EXHAUSTED when it is full, ' +
    'COUPON_NOT_ACTIVE when it was switched off or left its window, and COUPON_NOT_ELIGIBLE ' +
    '(details.rejectionCode CUSTOMER_LIMIT_REACHED or FIRST_ORDER_ONLY) when this buyer - the ' +
    "account, or a guest's checkout contact - may not use it again.",
  request: {
    params: checkoutSessionParamSchema,
    body: { content: { 'application/json': { schema: placeOrderSchema } } },
  },
  responses: {
    201: jsonContent(successBodySchema(anyObject), 'Order created'),
    409: jsonContent(
      errorBodySchema,
      'PRICE_CHANGED, CHECKOUT_PLACEMENT_IN_PROGRESS, IDEMPOTENCY_IN_PROGRESS, IDEMPOTENCY_KEY_REUSED, ' +
        'COUPON_EXHAUSTED, COUPON_NOT_ACTIVE, COUPON_NOT_ELIGIBLE',
    ),
    ...commonErrorResponses,
    422: jsonContent(
      errorBodySchema,
      'CART_NOT_CHECKOUT_READY, COD_LIMIT_EXCEEDED; COD_UNAVAILABLE with details.unavailableCode ' +
        '(DISABLED, PINCODE, OPEN_ORDER_LIMIT - counted again inside the placement, so racing ' +
        'placements cannot pass a cap - or CONTACT_UNVERIFIED); ONLINE_PAYMENT_UNAVAILABLE',
    ),
  },
});

const checkoutContactCodeSchema = registry.register(
  'CheckoutContactCode',
  z.object({
    destination: z.string().describe('The session mobile number, masked to its last four digits'),
    channel: z.literal('SMS'),
    expiresInSeconds: z.number().int(),
    resendAfterSeconds: z.number().int(),
    devCode: z.string().optional().describe('Development and test only: the code itself'),
  }),
);

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/checkout/{sessionId}/contact/code`,
  tags: ['Checkout'],
  summary: "Send a one-time code to the session's mobile number (A-026)",
  description:
    'Only while methods[] COD answers CONTACT_UNVERIFIED: the payment settings ask a guest to ' +
    'confirm their mobile number before paying on delivery. The code goes to the session ' +
    '`contactPhone` (PATCH the session to change it - a changed number must be confirmed again). ' +
    '409 CONTACT_CODE_NOT_NEEDED when this checkout needs no code (signed in, verification off, ' +
    'or already confirmed); 422 CONTACT_PHONE_REQUIRED without a number; 429 OTP_RESEND_TOO_SOON ' +
    '(details.resendAfterSeconds) or OTP_RATE_LIMITED. 404 CAPABILITY_OFF where no code can be ' +
    'delivered (production with OTP_DRIVER=log).',
  request: { params: checkoutSessionParamSchema },
  responses: {
    200: jsonContent(successBodySchema(checkoutContactCodeSchema), 'Where the code went'),
    ...commonErrorResponses,
    404: jsonContent(errorBodySchema, 'CAPABILITY_OFF, NOT_FOUND'),
    409: jsonContent(errorBodySchema, 'CONTACT_CODE_NOT_NEEDED, CHECKOUT_ALREADY_PLACED'),
    422: jsonContent(errorBodySchema, 'CONTACT_PHONE_REQUIRED'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/checkout/{sessionId}/contact/verify`,
  tags: ['Checkout'],
  summary: "Confirm the session's mobile number with its code (A-026)",
  description:
    'Answers the checkout session, `contactPhoneVerified` true and methods[] COD available (unless ' +
    'another reason applies). 400 OTP_INVALID (details.attemptsRemaining), 429 ' +
    'OTP_ATTEMPTS_EXCEEDED (ask for a new code). 404 CAPABILITY_OFF where no code can be delivered.',
  request: {
    params: checkoutSessionParamSchema,
    body: { content: { 'application/json': { schema: checkoutContactVerifySchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(checkoutSessionSchema), 'Checkout session'),
    ...commonErrorResponses,
    400: jsonContent(errorBodySchema, 'OTP_INVALID'),
    404: jsonContent(errorBodySchema, 'CAPABILITY_OFF, NOT_FOUND'),
    409: jsonContent(errorBodySchema, 'CHECKOUT_ALREADY_PLACED'),
    422: jsonContent(errorBodySchema, 'CONTACT_PHONE_REQUIRED'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/checkout/verify`,
  tags: ['Checkout'],
  summary: 'Verify a completed payment signature',
  description:
    'The optimistic path. Constant-time HMAC verification, then one bounded read of the payment ' +
    'from Razorpay (A-031): the order is confirmed only when Razorpay says the payment is ' +
    'captured. `outcome` says what to tell the shopper: CONFIRMED; PAYMENT_PENDING (authorised, ' +
    'or Razorpay could not be asked — never a 5xx; the webhook or the worker settles it, and ' +
    'verify may be called again, it is idempotent); PAYMENT_FAILED (this attempt failed, the ' +
    'order stays payable); REFUND_REQUESTED with `refundPaise` (the money arrived for an order ' +
    'that was closed or already paid, which it never revives: A-016).',
  request: { body: { content: { 'application/json': { schema: verifyPaymentSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Verification result'),
    400: jsonContent(errorBodySchema, 'INVALID_PAYMENT_SIGNATURE'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/checkout/{sessionId}/abandon`,
  tags: ['Checkout'],
  summary: 'Give up a checkout and release every hold',
  description:
    'Gives up an open session (or one a placement that died left behind) and fails its unpaid ' +
    'order, giving its holds back (`released`). A session that ended already keeps its status. ' +
    'While a placement holds the session (its order is being written and opened with the payment ' +
    'provider) the answer is 409 CHECKOUT_PLACEMENT_IN_PROGRESS and nothing changes: ask again ' +
    'once the placement has answered (S1).',
  request: { params: checkoutSessionParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Released'),
    409: jsonContent(errorBodySchema, 'CHECKOUT_PLACEMENT_IN_PROGRESS'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/orders`,
  tags: ['Orders'],
  summary: 'The signed-in customer’s orders',
  request: { query: myOrderListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(anyObject)), 'Orders'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/orders/{orderNumber}`,
  tags: ['Orders'],
  summary: 'One order, rendered from its frozen snapshot',
  description:
    'D2: with the order\u2019s `returns` (newest first), read-only - a return starts by contacting ' +
    'the store, and staff raise it.',
  request: { params: orderNumberParamSchema },
  responses: {
    200: jsonContent(successBodySchema(orderSchema), 'Order'),
    404: jsonContent(errorBodySchema, 'Not found — including somebody else’s order'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/me/orders/{orderNumber}/timeline`,
  tags: ['Orders'],
  summary: 'Customer-visible status history',
  description:
    'The entries marked customer-visible, oldest first. A-200: an entry the customer did not ' +
    'write never names who wrote it (`actorName` null; `actorType` stays), and its `note` is ' +
    'null unless `noteIsCustomerVisible`: the customer or the shop wrote it, or staff chose to ' +
    'show it.',
  request: { params: orderNumberParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(orderTimelineEntrySchema)), 'Timeline'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/me/orders/{orderNumber}/cancel`,
  tags: ['Orders'],
  summary: 'Cancel an order and release its holds',
  description:
    'Allowed only in PENDING_PAYMENT, CONFIRMED or PROCESSING with nothing handed to a courier ' +
    '(BC-9: the same rule as `OrderDto.cancellable`; otherwise 409 ORDER_NOT_CANCELLABLE with ' +
    '`details.reason`, a `cancelBlockedReason`), and while no money has gone back (A-078: ' +
    '`paymentStatus` PARTIALLY_REFUNDED or REFUNDED is reason REFUNDED, as the refunded statuses ' +
    'were). A confirmed order\u2019s sold units go back on ' +
    'sale with the status, once, with one CANCELLATION ledger row each (A-039). A paid order also ' +
    'gets a Refund row in REQUESTED for what is still refundable; executing that refund is Prompt ' +
    '9B. A-337: that refund is raised in the cancel\u2019s own transaction, so the cancel, its ' +
    'refund and their audit rows commit together or not at all: a 5xx changed nothing, and the ' +
    'same cancel may be sent again. The holds are given back after the commit; one that cannot ' +
    'be at once is left to reconciliation, and the cancel is still answered. ' +
    'A-036: that refund is built by the refund calculator from the units, the delivery charge ' +
    'and the rounding still refundable (refunds in flight keep what they claimed), so its credit ' +
    'note reverses the tax the invoice charged. The status moves before any hold is released: if ' +
    'a payment was captured for an unpaid order a moment earlier, the cancel answers 409 ' +
    'ORDER_CHANGED and can be repeated on the now-confirmed order; a payment captured after the ' +
    'cancel is refunded in full (A-016).',
  request: {
    params: orderNumberParamSchema,
    body: { content: { 'application/json': { schema: orderCancelSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(orderSchema), 'Cancelled order'),
    409: jsonContent(errorBodySchema, 'ORDER_NOT_CANCELLABLE, ORDER_CHANGED'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/orders/track`,
  tags: ['Orders'],
  summary: 'Public order tracking',
  description:
    'An order number plus the email or phone on the order. Returns a status, an ETA and a city — ' +
    'never an address, a breakdown or a contact detail. A wrong contact answers the same 404 as a ' +
    'number that does not exist. `timeline` is the customer-visible history, as ' +
    '`GET /me/orders/{orderNumber}/timeline` answers it (A-200: no staff note staff did not ' +
    'show), and it names nobody: `actorName` is null on every entry, the customer\u2019s own too.',
  request: { body: { content: { 'application/json': { schema: orderTrackSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Tracking'),
    404: jsonContent(errorBodySchema, 'No order matches those details'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/webhooks/razorpay',
  tags: ['Payments'],
  summary: 'Razorpay webhook (signature-authenticated, raw body)',
  description:
    'The source of truth. The HMAC is verified over the raw body BEFORE parsing (a bad signature ' +
    'is 400 and nothing is stored). The event is stored and answered at once — status RECEIVED ' +
    '(IGNORED for an event type the shop does not handle) — and the clearwood-worker processes ' +
    'it (A-033); this route never calls Razorpay. A delivery of an event already stored is ' +
    'recorded as DUPLICATE and changes nothing, except that an event that never finished is ' +
    'queued again. The event id is the `x-razorpay-event-id` header (Razorpay puts none in the ' +
    'body), else the SHA-256 of the raw body (A-012). 503 WEBHOOK_NOT_STORED when the event ' +
    'could not be stored within WEBHOOK_ACK_DEADLINE_MS, so Razorpay delivers it again. A ' +
    'delivery accepted more than WEBHOOK_REPLAY_WINDOW_MINUTES after Razorpay created it is ' +
    "processed from the entity's current state, read back from Razorpay first.",
  request: {
    headers: z.object({
      'x-razorpay-signature': z.string().describe('HMAC-SHA256 of the raw body, hex'),
      'x-razorpay-event-id': z
        .string()
        .optional()
        .describe('Razorpay event id; the de-duplication key'),
    }),
  },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Stored (RECEIVED, IGNORED or DUPLICATE)'),
    400: jsonContent(errorBodySchema, 'INVALID_WEBHOOK_SIGNATURE or INVALID_WEBHOOK_PAYLOAD'),
    503: jsonContent(errorBodySchema, 'WEBHOOK_NOT_STORED: deliver it again'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/orders`,
  tags: ['Orders'],
  summary: 'Admin: browse orders',
  description: `\`from\` and \`to\` filter on when the order was created. ${IST_DATE_FILTERS}`,
  request: { query: adminOrderListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(anyObject)), 'Orders'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/orders/{id}`,
  tags: ['Orders'],
  summary: 'Admin: one order with payments, transfers, allocations and the ledger check',
  description:
    'D10: `allowedActions`, what the order routes accept now. A-210: each of `refunds` carries ' +
    'its own `allowedActions` (REFUND_ACTIONS: APPROVE for a REQUESTED refund, EXECUTE for an ' +
    'APPROVED or a FAILED one; none while it is held for verification, executing, processed, ' +
    'rejected or cancelled), from the refund table the routes enforce.',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Order detail'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/orders/{id}/status`,
  tags: ['Orders'],
  summary: 'Admin: a guarded status transition along the fulfilment edges',
  description:
    'Cancelling, expiring, failing or refunding an order has its own route, which also moves the ' +
    'stock and the money (A-030). Asking for CANCELLED, EXPIRED, PAYMENT_FAILED, REFUNDED or ' +
    'PARTIALLY_REFUNDED answers 422 STATUS_REQUIRES_ACTION with details { from, to, action: ' +
    "CANCEL | REFUND, use: 'POST <route>', allowed }. So does RETURN_REQUESTED or RETURNED " +
    '(action RETURN, use: the raise-a-return route): only a return moves an order there (A-047). ' +
    'While one of its returns is open, an order is not moved by hand at all (A-048): 409 ' +
    'RETURN_OPEN, "Return {returnNumber} is open: cancel or reject it first.", details { from, ' +
    'to, returnId, returnNumber, allowed: [], field: "status" }; `allowedActions` then offers no ' +
    'CHANGE_STATUS. An order left RETURN_REQUESTED with no return open can still be set DELIVERED. ' +
    'The Part C sweep (class 1): while a live forward parcel (not CANCELLED, RTO_DELIVERED or ' +
    'LOST) carries the order, the order follows its parcels and is not moved by hand either: 409 ' +
    'ORDER_FOLLOWS_PARCELS, "This order follows its parcel {shipmentNumber}: move the parcel, and ' +
    'the order moves with it.", details { from, to, shipmentId, shipmentNumber, use: ' +
    '"POST /api/v1/admin/shipments/{shipmentNumber}/status", allowed: [], field: "status" }; ' +
    '`allowedActions` then offers no CHANGE_STATUS. Once none of its parcels is live, staff move ' +
    'it by hand again (goods delivered by hand). ' +
    'A refused step answers 409 ' +
    'INVALID_ORDER_TRANSITION whose details.allowed lists only what this endpoint can set. ' +
    'The steps back (READY_TO_SHIP, SHIPPED or OUT_FOR_DELIVERY to an earlier fulfilment status) ' +
    'are taken only by the parcels (A-043): an order follows a cancelled, returned-to-us or ' +
    're-attempted parcel by itself, and asked here such a step answers 409 INVALID_ORDER_TRANSITION. ' +
    'A-200: `isCustomerVisible` says who reads the change - omitted, the customer sees it on ' +
    'their timeline and the `note` is for the team; true, the customer reads the note too; ' +
    'false, the whole entry is the team\u2019s. The customer is never told who made it.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: adminOrderStatusSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(orderSchema), 'Order'),
    409: jsonContent(
      errorBodySchema,
      'INVALID_ORDER_TRANSITION, ORDER_CHANGED, RETURN_OPEN, ORDER_FOLLOWS_PARCELS',
    ),
    ...commonErrorResponses,
    422: jsonContent(errorBodySchema, 'VALIDATION_ERROR, STATUS_REQUIRES_ACTION'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/orders/{id}/cancel`,
  tags: ['Orders'],
  summary: 'Admin: cancel an order',
  description:
    'The same rule and effects as the customer\u2019s cancel, without the cancellation window. ' +
    'A-200: the cancellation is always on the customer\u2019s timeline, never naming who made it; ' +
    'its `reason` and `note` reach the customer (the entry\u2019s `note`, the order\u2019s ' +
    '`cancelReason`) only with `isCustomerVisible: true`. Either cancel takes with it, in its ' +
    'transaction, every parcel drafted for the order that no courier holds yet (DRAFT, or READY ' +
    'without a docket): each is CANCELLED with its `cancelReason` the cancel\u2019s `reason`, its ' +
    'timeline entry and its audit row (WARNING), so nobody books or ships it (the Part C sweep, ' +
    'class 1). A live parcel a courier holds answers 409 ORDER_NOT_CANCELLABLE, reason ' +
    'DISPATCHED, naming it (`shipmentId`, `shipmentNumber`), and nothing changes.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: adminOrderCancelSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(orderSchema), 'Order'),
    409: jsonContent(errorBodySchema, 'ORDER_NOT_CANCELLABLE, ORDER_CHANGED'),
    ...commonErrorResponses,
  },
});

const codCollectionSchema = registry.register(
  'CodCollection',
  z.object({
    orderId: z.string(),
    orderNumber: z.string(),
    paymentId: z.string(),
    amountPaise: z.number().int().describe('The amount that was due, now paid'),
    collectedAt: z.string(),
    collectedById: z.string().nullable(),
    reference: z.string().nullable(),
  }),
);

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/orders/{id}/cod-collected`,
  tags: ['Payments'],
  summary: 'Admin: record the cash collected on a cash-on-delivery order (A-038)',
  description:
    'Permission `payment.cod.collect`; an `Idempotency-Key` header is required (422 without one; a ' +
    'retry with the same key replays the answer). In ONE transaction the COD payment moves ' +
    'PENDING -> CAPTURED and the order takes `paidPaise` = the amount due (from 0), `duePaise` 0 ' +
    'and `paymentStatus` CAPTURED - each by a predicated write. Nothing else moves: no order ' +
    'status, no stock, no Route transfer, no refund. `amountPaise`, when sent, must equal the ' +
    'amount due (422 COD_AMOUNT_MISMATCH). 409 NOT_A_COD_ORDER, COD_ALREADY_COLLECTED (with ' +
    '`details.collectedAt`), COD_NOT_COLLECTABLE (the order is not out for delivery or ' +
    'delivered; `details.status`), COD_NOTHING_DUE, ORDER_CHANGED. Writes a CRITICAL audit row.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: codCollectedSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(codCollectionSchema), 'The cash recorded'),
    ...commonErrorResponses,
    409: jsonContent(
      errorBodySchema,
      'NOT_A_COD_ORDER, COD_ALREADY_COLLECTED, COD_NOT_COLLECTABLE, COD_NOTHING_DUE, ORDER_CHANGED',
    ),
    422: jsonContent(errorBodySchema, 'COD_AMOUNT_MISMATCH, VALIDATION_ERROR (no Idempotency-Key)'),
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/orders/{id}/split-preview`,
  tags: ['Payments'],
  summary: 'Admin: what the split would allocate for this order',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Allocation preview'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/orders/{id}/retry-transfers`,
  tags: ['Payments'],
  summary: 'Admin: retry only the failed payout legs',
  description:
    'Each FAILED leg is claimed (FAILED → RETRYING) before anything is sent, so two retries at once ' +
    'send it once, and Razorpay is read back first: a transfer an earlier attempt did make is ' +
    'adopted, never paid twice (A-018). `succeeded` counts legs Razorpay accepted (pending or ' +
    'processed). Send an `Idempotency-Key` to make a repeated click replay the first answer.',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Retry result'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/reversals/{id}/retry`,
  tags: ['Payments'],
  summary: 'Admin: retry a reversal Razorpay refused',
  description:
    'Only a FAILED reversal (409 REVERSAL_NOT_RETRYABLE otherwise; one awaiting verification is ' +
    'settled by reconciliation). Its amount is reserved on the transfer again (409 ' +
    'REVERSAL_EXCEEDS_TRANSFER when the transfer no longer holds it), Razorpay is read back first ' +
    'so a reversal it already made is recorded rather than made twice, and the answer is the ' +
    'reversal: PROCESSED, FAILED again with Razorpay’s reason, or PENDING_VERIFICATION (A-018). ' +
    'Send an `Idempotency-Key` to make a repeated click replay the first answer.',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'The reversal'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/orders/{id}/ledger-check`,
  tags: ['Payments'],
  summary: 'Admin: does this order’s money balance?',
  description:
    'Every check says what it compares: `unit` is `money` (paise) or `count` (BC-42). A-040 adds ' +
    'captured_payment_confirms_order, payment_status_matches_order, draft_order_holds_no_stock ' +
    'and per-line refund_lines_match_<sku> / refund_amounts_match_<sku>. A-036/A-075 add per-line ' +
    'refund_tax_heads_match_<sku>, refund_shipping_matches_order, refund_rounding_matches_order, ' +
    'refunded_cgst|sgst|igst_within_invoice and per-refund refund_parts_sum_to_amount_<number>.',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Ledger report'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/orders/reconcile`,
  tags: ['Payments'],
  summary: 'Admin: run the reconciliation sweep (deprecated: use the job form)',
  deprecated: true,
  description:
    '**Deprecated** (A-191, lead decision D12): use `POST /admin/jobs` with kind ' +
    '`orders.reconcile` (the same options); the job\u2019s `result` is this report. Run inside a ' +
    'request, a backlog reads Razorpay past the request deadline. This route keeps its 200, its ' +
    "report and its 409 until the admin's final pass (Phase 8), then goes.\n\n" +
    'Asks Razorpay about each PENDING_PAYMENT order past its hold (oldest check first) and decides ' +
    'by the one confirmation policy (A-015): an order with a captured payment is confirmed; one ' +
    'with an authorised payment waits (in MANUAL capture mode the authorised payment is captured ' +
    'first); one whose attempts failed waits until their capture window ends; only an order with ' +
    'no payment, or whose attempts have all ended, is expired and gives its holds back. A waiting ' +
    'order is asked about again after the hold minutes or when its window ends, whichever is ' +
    'sooner (`waiting`); one Razorpay could not be asked about is left as it is (`unreachable`). ' +
    'Also reports ledger anomalies, verifies refunds held for verification, and turns the stock ' +
    'hold of a confirmed order whose consume failed into its sale (A-010); a coupon slot a ' +
    'closed order still holds (its release failed) is given back (L5). A-040: orders closed ' +
    'while unpaid inside the capture window are asked about too (`closedChecked`), and money ' +
    'Razorpay captured for one is recorded and its refund asked for (`refundsRequested`); a ' +
    'captured payment whose split owes Route legs it does not have is listed ' +
    '(`capturedWithoutTransfers`) and has them made by the worker when this server can make them ' +
    '(`transfersRepaired`); a payment with nothing to transfer is never listed; ' +
    'each step is isolated, and one that failed is named in `stepsFailed` while the rest still ' +
    'run. Runs under the lease the worker uses: 409 RECONCILIATION_RUNNING while it is running.',
  request: { body: { content: { 'application/json': { schema: reconcileSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Reconciliation report'),
    409: jsonContent(errorBodySchema, 'RECONCILIATION_RUNNING'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/payments/split-rules`,
  tags: ['Payments'],
  summary: 'Admin: split rules',
  request: { query: splitRuleListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(anyObject)), 'Split rules'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/payments/split-rules`,
  tags: ['Payments'],
  summary: 'Admin: create a split rule',
  request: { body: { content: { 'application/json': { schema: splitRuleCreateSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(anyObject), 'Split rule'),
    409: jsonContent(errorBodySchema, 'DUPLICATE_REMAINDER_RULE'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: `${ADMIN_PREFIX}/payments/split-rules/{id}`,
  tags: ['Payments'],
  summary: 'Admin: update a split rule',
  description:
    'Send the `version` the edit was made from: it is claimed in the write (A-164), so of two ' +
    'edits from one version exactly one lands and the other answers 409 STALE_RESOURCE with ' +
    '`details { expected, actual }` - reload and edit again.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: splitRuleUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Split rule'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: `${ADMIN_PREFIX}/payments/split-rules/{id}`,
  tags: ['Payments'],
  summary: 'Admin: delete a split rule',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Deleted'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/payments/split-accounts`,
  tags: ['Payments'],
  summary: 'Admin: payout accounts, paged',
  description:
    'The primary first, then by key, unless `sort` (`key`, `name`, `createdAt`, `updatedAt`) ' +
    'says otherwise. ' +
    PAGED_LIST +
    ' The default `limit` is 100, so a caller that sends none keeps every account while there ' +
    'are at most 100 (A-115).',
  request: { query: largePageListQuerySchema },
  responses: {
    200: jsonContent(pagedBodySchema(anyObject), 'Split accounts (paged)'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/payments/split-accounts`,
  tags: ['Payments'],
  summary: 'Admin: add a payout account',
  request: { body: { content: { 'application/json': { schema: splitAccountCreateSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(anyObject), 'Split account'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: `${ADMIN_PREFIX}/payments/split-accounts/{id}`,
  tags: ['Payments'],
  summary: 'Admin: update a payout account',
  description:
    'Send the `version` the edit was made from: it is claimed in the write (A-164), so of two ' +
    'edits from one version exactly one lands and the other answers 409 STALE_RESOURCE with ' +
    '`details { expected, actual }` - reload and edit again.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: splitAccountUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Split account'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/payments/split-simulate`,
  tags: ['Payments'],
  summary: 'Admin: what would ₹x split into?',
  request: { body: { content: { 'application/json': { schema: splitSimulateSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Allocation preview'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/payments/attention`,
  tags: ['Admin payments'],
  summary: 'Admin: everything about money that needs an operator decision',
  description:
    'BC-40 — `PaymentAttentionDto` in @shared/types/order. Every entry carries `kind` ' +
    '(PAYMENT_ATTENTION_KINDS), its order (`orderId`, `orderNumber`; BC-41), staff words in ' +
    '`reason` and `canRetry`. `refunds` the provider never confirmed, refused, or processed without ' +
    'the order recording it, and money a closed order still holds (A-016); `reversals` never ' +
    'answered or refused; `stock` (A-010): holds a confirmed order never took off stock and holds ' +
    'marked consumed with no ledger row; `transfers` Razorpay refused, or sent with no answer for ' +
    'an hour (A-040); `webhooks` that failed on every attempt (A-033); `orders` whose follow-up ' +
    'steps keep failing (A-029); `cod` delivered cash-on-delivery orders whose cash is not ' +
    'recorded (A-038); `outbox` (A-129, OUTBOX_DEAD): background updates - search documents, ' +
    'cache drops, recounts, counters - that failed on every attempt, newest 100, with `topic`, ' +
    '`aggregateType`, `aggregateId`, `attempts`, `error`, `failedAt`; `signIns` (A-020, no ' +
    'order): accounts that saw failed sign-ins from more than `LOGIN_ALARM_CLIENTS` browsers or ' +
    'networks within `LOGIN_ALARM_WINDOW_MINUTES` (SIGN_IN_MANY_CLIENTS: `realm`, `accountId`, ' +
    '`account`, `clients`, `raisedAt`), listed for `LOGIN_THROTTLE_DECAY_HOURS` or until a super ' +
    'admin clears the account\u2019s sign-in blocks - an admin account\u2019s only to staff ' +
    'holding `system.user.read`, a customer\u2019s only to staff holding `order.customer.read`; ' +
    '`oneTimeCodes` (A-020, no order): numbers and addresses sent ' +
    '`OTP_DESTINATION_MAX_PER_HOUR` one-time codes in the last hour from every client together ' +
    '(OTP_CEILING_REACHED: `destination`, `sent`, `ceiling`), only to staff holding ' +
    '`order.customer.read`. `total` counts every entry the caller sees. A-210: each of ' +
    '`refunds` carries `allowedActions`, as the order detail\u2019s refunds do. A-318: ' +
    '`refunds`, `reversals`, `transfers`, `webhooks` and `orders` each carry their latest 200, ' +
    '`stock` the oldest 100 of each of its two kinds, `outbox` and `signIns` their latest 100 and ' +
    '`oneTimeCodes` the busiest 100; `counts` says beside each how many entries it has in all ' +
    '(`total`) and whether it is cut (`truncated`), and `total` counts the entries past a cap too.',
  security: [{ adminBearer: [] }],
  responses: {
    ...commonErrorResponses,
    200: jsonContent(successBodySchema(anyObject), 'Needs-attention queue'),
  },
});

const paymentSettingsDtoSchema = registry.register(
  'PaymentSettings',
  z
    .object({
      splitEnabled: z
        .boolean()
        .describe(
          'Split the online payments of orders placed from now on; orders placed while it was ' +
            'on keep their split. In effect only while availability.split is true',
        ),
      codEnabled: z.boolean(),
      codMaxOrderPaise: z
        .number()
        .int()
        .describe('The largest order, fee included, that may be paid on delivery'),
      codFeePaise: z
        .number()
        .int()
        .describe('Added to COD orders with delivery: part of shippingPaise, taxed like it'),
      methodsEnabled: z.array(z.enum(PAYMENT_PROVIDERS)),
      captureMode: z.enum(['AUTOMATIC', 'MANUAL']),
      captureWindowMinutes: z.number().int(),
      holdMinutes: z
        .number()
        .int()
        .describe('How long a checkout session and an unpaid order keep their holds'),
      cancellationWindowHours: z
        .number()
        .int()
        .describe(
          'Hours after placing in which a shopper may cancel a confirmed order; 0 = staff only',
        ),
      autoConfirmCod: z.boolean().describe('Always true: COD orders are confirmed when placed'),
      codMaxOpenPerPhone: z
        .number()
        .int()
        .describe('A-026: undelivered COD orders one phone number may have at once'),
      codMaxOpenPerEmail: z
        .number()
        .int()
        .describe('A-026: undelivered COD orders one email address may have at once'),
      codMaxOpenPerDevice: z
        .number()
        .int()
        .describe('A-026: undelivered COD orders one device (cart cookie) may have at once'),
      codMaxPerIpPerDay: z
        .number()
        .int()
        .describe(
          'A-026: undelivered COD orders one public address may place in 24 hours (private ' +
            'and loopback addresses are never counted)',
        ),
      codGuestVerification: z
        .enum(COD_GUEST_VERIFICATION_MODES)
        .describe(
          'A-026: OTP - a guest confirms their mobile number by a code before paying on ' +
            'delivery. Refused (422 SETTING_NOT_AVAILABLE) while availability.otpDelivery is false',
        ),
      availability: z.object({
        otpDelivery: z
          .boolean()
          .describe(
            'False while a one-time code cannot reach a shopper (OTP_DRIVER=log in production)',
          ),
        onlinePayments: z
          .boolean()
          .describe(
            'False while Razorpay is not enabled on this server: RAZORPAY is never offered',
          ),
        split: z
          .boolean()
          .describe('False while Route is not configured on this server: no order is split'),
      }),
    })
    .openapi({
      description:
        'A-037: every field is in effect - checkout, the split engine, cancellation and the worker ' +
        'read these, never the env. Cached at most 30 s; a change drops the cache at once.',
    }),
);

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/payments/settings`,
  tags: ['Payments'],
  summary: 'Admin: payment settings',
  responses: {
    200: jsonContent(successBodySchema(paymentSettingsDtoSchema), 'Payment settings'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'put',
  path: `${ADMIN_PREFIX}/payments/settings`,
  tags: ['Payments'],
  summary: 'Admin: update payment settings',
  description:
    'A-037: the fields sent are written together and take effect on the next checkout read (the ' +
    'settings cache is dropped at once). 422 SETTING_NOT_AVAILABLE for `autoConfirmCod: false`: ' +
    'COD orders are confirmed when placed, and no staff-confirmation hold exists.',
  request: { body: { content: { 'application/json': { schema: paymentSettingsSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(paymentSettingsDtoSchema), 'Payment settings, as now read'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/webhooks`,
  tags: ['Payments'],
  summary: 'Admin: stored provider events',
  request: { query: webhookListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(anyObject)), 'Webhook events'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/webhooks/{id}/replay`,
  tags: ['Payments'],
  summary: 'Admin: re-process a stored event',
  description:
    'Idempotent by construction — replaying a processed event changes nothing. Runs under the ' +
    'same lease as the worker (A-033): 409 WEBHOOK_BUSY while the event is being processed (the ' +
    'worker or another replay), 422 WEBHOOK_IS_DUPLICATE for a row that only records a repeated ' +
    'delivery (replay the original), 422 WEBHOOK_NOT_RAZORPAY for a courier event. A replayed ' +
    'event that fails is FAILED with its reason and its next attempt.',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(anyObject), 'Replay result'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    409: jsonContent(errorBodySchema, 'WEBHOOK_BUSY'),
    ...commonErrorResponses,
  },
});

/* ------------------------------------------------------------ customer */

checkoutRouter.post(
  '/checkout/init',
  ...guestGuard,
  authRateLimit('checkout'),
  validate({ body: checkoutInitSchema }),
  asyncHandler(checkoutController.init),
);

checkoutRouter.get(
  '/checkout/:sessionId',
  optionalAuth('CUSTOMER'),
  validate({ params: checkoutSessionParamSchema }),
  asyncHandler(checkoutController.get),
);

checkoutRouter.patch(
  '/checkout/:sessionId',
  ...guestGuard,
  validate({ params: checkoutSessionParamSchema, body: checkoutPatchSchema }),
  asyncHandler(checkoutController.patch),
);

checkoutRouter.post(
  '/checkout/:sessionId/place',
  ...guestGuard,
  authRateLimit('checkout-place'),
  // A twin of a placement waits for it (A-003): placing an order takes longer than a stock write.
  idempotency('checkout-place', { waitMs: 15_000 }),
  validate({ params: checkoutSessionParamSchema, body: placeOrderSchema }),
  asyncHandler(checkoutController.place),
);

// A-026 (D2): off where no code can be delivered, like every other one-time-code route (A-002).
const oneTimeCodes = requireCapability(otpDeliverable, 'One-time codes');

checkoutRouter.post(
  '/checkout/:sessionId/contact/code',
  ...guestGuard,
  oneTimeCodes,
  authRateLimit('checkout-contact-code'),
  validate({ params: checkoutSessionParamSchema }),
  asyncHandler(checkoutController.requestContactCode),
);

checkoutRouter.post(
  '/checkout/:sessionId/contact/verify',
  ...guestGuard,
  oneTimeCodes,
  authRateLimit('checkout-contact-verify'),
  validate({ params: checkoutSessionParamSchema, body: checkoutContactVerifySchema }),
  asyncHandler(checkoutController.verifyContact),
);

checkoutRouter.post(
  '/checkout/verify',
  ...guestGuard,
  authRateLimit('checkout-verify'),
  validate({ body: verifyPaymentSchema }),
  asyncHandler(checkoutController.verify),
);

checkoutRouter.post(
  '/checkout/:sessionId/abandon',
  ...guestGuard,
  validate({ params: checkoutSessionParamSchema }),
  asyncHandler(checkoutController.abandon),
);

checkoutRouter.get(
  '/me/orders',
  authenticate('CUSTOMER'),
  validate({ query: myOrderListQuerySchema }),
  asyncHandler(orderController.list),
);

checkoutRouter.get(
  '/me/orders/:orderNumber',
  authenticate('CUSTOMER'),
  validate({ params: orderNumberParamSchema }),
  asyncHandler(orderController.get),
);

checkoutRouter.get(
  '/me/orders/:orderNumber/timeline',
  authenticate('CUSTOMER'),
  validate({ params: orderNumberParamSchema }),
  asyncHandler(orderController.timeline),
);

checkoutRouter.post(
  '/me/orders/:orderNumber/cancel',
  ...customerGuard,
  validate({ params: orderNumberParamSchema, body: orderCancelSchema }),
  asyncHandler(orderController.cancel),
);

// Hard rate-limited on purpose: this is the one endpoint that takes an order number from anybody.
// A-019: per client alone - rotating the order number or the contact must not buy a fresh bucket.
checkoutRouter.post(
  '/orders/track',
  authRateLimit('order-track', { keyBy: 'ip' }),
  validate({ body: orderTrackSchema }),
  asyncHandler(orderController.track),
);

/* ------------------------------------------------------------- webhook */

webhookRouter.post('/razorpay', asyncHandler(webhookController.razorpay));

/* --------------------------------------------------------------- admin */

adminOrderRouter.get(
  '/orders',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ query: adminOrderListQuerySchema }),
  asyncHandler(adminOrderController.list),
);

// DEPRECATED (A-191, D12): `POST /admin/jobs` with kind `orders.reconcile` replaces it; it keeps its
// 200, its report and its 409 RECONCILIATION_RUNNING until the admin's final pass (Phase 8).
adminOrderRouter.post(
  '/orders/reconcile',
  ...adminGuard,
  requirePermission('order.order.update'),
  validate({ body: reconcileSchema }),
  asyncHandler(adminOrderController.reconcile),
);

adminOrderRouter.get(
  '/orders/:id',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminOrderController.detail),
);

adminOrderRouter.post(
  '/orders/:id/status',
  ...adminGuard,
  requirePermission('order.order.update'),
  validate({ params: idParamSchema, body: adminOrderStatusSchema }),
  asyncHandler(adminOrderController.setStatus),
);

adminOrderRouter.post(
  '/orders/:id/cancel',
  ...adminGuard,
  requirePermission('order.order.cancel'),
  validate({ params: idParamSchema, body: adminOrderCancelSchema }),
  asyncHandler(adminOrderController.cancel),
);

// A-038 (D3): records money, so a key is required - a retried click is a replay, never a second record.
adminOrderRouter.post(
  '/orders/:id/cod-collected',
  ...adminGuard,
  requirePermission('payment.cod.collect'),
  idempotency('cod-collected', { required: true }),
  validate({ params: idParamSchema, body: codCollectedSchema }),
  asyncHandler(adminOrderController.codCollected),
);

adminOrderRouter.get(
  '/orders/:id/split-preview',
  authenticate('ADMIN'),
  requirePermission('payment.split.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminOrderController.splitPreview),
);

adminOrderRouter.post(
  '/orders/:id/retry-transfers',
  ...adminGuard,
  requirePermission('payment.split.update'),
  idempotency('transfer-retry'),
  validate({ params: idParamSchema }),
  asyncHandler(adminOrderController.retryTransfers),
);

adminOrderRouter.post(
  '/reversals/:id/retry',
  ...adminGuard,
  requirePermission('payment.split.update'),
  idempotency('reversal-retry'),
  validate({ params: idParamSchema }),
  asyncHandler(adminOrderController.retryReversal),
);

adminOrderRouter.get(
  '/orders/:id/ledger-check',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminOrderController.ledgerCheck),
);

adminOrderRouter.get(
  '/payments/split-rules',
  authenticate('ADMIN'),
  requirePermission('payment.split.read'),
  validate({ query: splitRuleListQuerySchema }),
  asyncHandler(adminPaymentController.listRules),
);

adminOrderRouter.post(
  '/payments/split-rules',
  ...adminGuard,
  requirePermission('payment.split.update'),
  validate({ body: splitRuleCreateSchema }),
  asyncHandler(adminPaymentController.createRule),
);

adminOrderRouter.patch(
  '/payments/split-rules/:id',
  ...adminGuard,
  requirePermission('payment.split.update'),
  validate({ params: idParamSchema, body: splitRuleUpdateSchema }),
  asyncHandler(adminPaymentController.updateRule),
);

adminOrderRouter.delete(
  '/payments/split-rules/:id',
  ...adminGuard,
  requirePermission('payment.split.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminPaymentController.deleteRule),
);

adminOrderRouter.get(
  '/payments/split-accounts',
  authenticate('ADMIN'),
  requirePermission('payment.settings.read'),
  validate({ query: largePageListQuerySchema }),
  asyncHandler(adminPaymentController.listAccounts),
);

adminOrderRouter.post(
  '/payments/split-accounts',
  ...adminGuard,
  requirePermission('payment.settings.update'),
  validate({ body: splitAccountCreateSchema }),
  asyncHandler(adminPaymentController.createAccount),
);

adminOrderRouter.patch(
  '/payments/split-accounts/:id',
  ...adminGuard,
  requirePermission('payment.settings.update'),
  validate({ params: idParamSchema, body: splitAccountUpdateSchema }),
  asyncHandler(adminPaymentController.updateAccount),
);

adminOrderRouter.post(
  '/payments/split-simulate',
  ...adminGuard,
  requirePermission('payment.split.read'),
  validate({ body: splitSimulateSchema }),
  asyncHandler(adminPaymentController.simulate),
);

adminOrderRouter.get(
  '/payments/settings',
  authenticate('ADMIN'),
  requirePermission('payment.settings.read'),
  asyncHandler(adminPaymentController.readSettings),
);

adminOrderRouter.get(
  '/payments/attention',
  authenticate('ADMIN'),
  requirePermission('order.refund.read'),
  asyncHandler(adminPaymentController.attention),
);

adminOrderRouter.put(
  '/payments/settings',
  ...adminGuard,
  requirePermission('payment.settings.update'),
  validate({ body: paymentSettingsSchema }),
  asyncHandler(adminPaymentController.updateSettings),
);

adminOrderRouter.get(
  '/webhooks',
  authenticate('ADMIN'),
  requirePermission('order.order.read'),
  validate({ query: webhookListQuerySchema }),
  asyncHandler(adminPaymentController.listWebhooks),
);

adminOrderRouter.post(
  '/webhooks/:id/replay',
  ...adminGuard,
  requirePermission('order.order.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminPaymentController.replayWebhook),
);
