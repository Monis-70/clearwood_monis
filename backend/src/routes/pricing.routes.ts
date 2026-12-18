import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import { CUSTOMER_STATUSES } from '@shared/enums';
import {
  couponBulkGenerateSchema,
  couponCreateSchema,
  couponListQuerySchema,
  couponUpdateSchema,
  customerGroupCreateSchema,
  customerGroupMembersSchema,
  customerGroupUpdateSchema,
  discountRuleCreateSchema,
  discountRuleListQuerySchema,
  discountRuleUpdateSchema,
  pincodeParamSchema,
  priceListCreateSchema,
  priceListItemsSchema,
  priceListUpdateSchema,
  pricingSettingsUpdateSchema,
  productPriceQuerySchema,
  quoteRequestSchema,
  shippingPincodeCreateSchema,
  shippingPincodeListQuerySchema,
  shippingPincodeRangeCreateSchema,
  shippingPincodeRangeListQuerySchema,
  shippingPincodeRangeUpdateSchema,
  shippingRateCreateSchema,
  shippingRateListQuerySchema,
  shippingRateUpdateSchema,
  shippingZoneCreateSchema,
  shippingZoneUpdateSchema,
  simulateSchema,
  tierPriceCreateSchema,
  tierPriceListQuerySchema,
  tierPriceUpdateSchema,
  validateCouponSchema,
} from '@shared/schemas/pricing';
import {
  idParamSchema,
  largePageListQuerySchema,
  listQuerySchema,
  slugParamSchema,
} from '@shared/schemas/common';

import {
  adminCouponController,
  adminCustomerGroupController,
  adminDiscountRuleController,
  adminPriceListController,
  adminPricingController,
  adminShippingController,
  adminTierPriceController,
  pricingController,
} from '../controllers/pricing.controller';
import {
  commonErrorResponses,
  errorBodySchema,
  jsonContent,
  PAGED_LIST,
  pagedBodySchema,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import {
  asyncHandler,
  authRateLimit,
  authenticate,
  idempotency,
  optionalAuth,
  requirePermission,
  validate,
} from '../middleware';
import { uploadMiddleware } from '../middleware/upload';
import { csrfProtection } from '../modules/auth/csrf.service';

const ADMIN_PREFIX = `${API_PREFIX}/admin`;
const guard = [authenticate('ADMIN'), csrfProtection('ADMIN')];

const unauthorised = { 401: jsonContent(errorBodySchema, 'Not authenticated') };
const forbidden = { 403: jsonContent(errorBodySchema, 'Missing permission or CSRF token') };
const notFound = { 404: jsonContent(errorBodySchema, 'No such record') };

export const pricingRouter: Router = Router();
export const adminPricingRouter: Router = Router();

/* ----------------------------------------------------------- OpenAPI docs */

const priceComponentSchema = registry.register(
  'PriceComponent',
  z.object({
    code: z.string(),
    label: z.string(),
    kind: z.enum(['BASE', 'ADJUSTMENT', 'DISCOUNT', 'COUPON', 'SHIPPING', 'TAX', 'ROUNDING']),
    amountPaise: z.number().int(),
    sourceType: z.string(),
    sourceId: z.string().optional(),
    meta: z.record(z.any()).optional(),
  }),
);

const priceBreakdownSchema = registry.register(
  'PriceBreakdown',
  z.object({
    currency: z.literal('INR'),
    lines: z.array(
      z.object({
        lineId: z.string(),
        productId: z.string(),
        variantId: z.string().nullable(),
        qty: z.number().int(),
        baseUnitPaise: z.number().int(),
        unitPricePaise: z.number().int(),
        components: z
          .array(priceComponentSchema)
          .describe(
            'Sums to totalPaise. A-167: an automatic CART-scope rule takes its share of a line ' +
              'as a DISCOUNT component `RULE_<code>` with `meta` `{ allocated: true, scope: "CART" }`',
          ),
        subtotalPaise: z.number().int(),
        discountPaise: z.number().int(),
        taxablePaise: z.number().int(),
        taxPaise: z.number().int(),
        taxRateBp: z.number().int(),
        taxSplit: z.object({
          cgstPaise: z.number().int(),
          sgstPaise: z.number().int(),
          igstPaise: z.number().int(),
        }),
        totalPaise: z.number().int(),
        savingsPaise: z.number().int(),
      }),
    ),
    components: z
      .array(priceComponentSchema)
      .describe(
        'Cart-level components. BC-44: when delivery is free, a zero-amount SHIPPING component ' +
          '(`SHIP_<method>`, `meta.free` THRESHOLD, COUPON, RULE or RATE) says so; there is none when ' +
          'there is no delivery at all (no rate for the address, or SELF_PICKUP)',
      ),
    subtotalPaise: z.number().int(),
    discountPaise: z.number().int(),
    shippingPaise: z.number().int(),
    taxPaise: z.number().int(),
    roundingPaise: z.number().int(),
    grandTotalPaise: z.number().int(),
    appliedCouponCode: z.string().optional(),
    appliedCouponAutomatic: z
      .boolean()
      .optional()
      .describe(
        'F1: true when `appliedCouponCode` is an automatic coupon: no code was entered, and of ' +
          'the live automatic coupons this buyer may use it charges least. Absent otherwise; a ' +
          'code the shopper enters takes its place',
      ),
    appliedRuleIds: z
      .array(z.string())
      .describe(
        'A-167: the automatic discount rules, and the coupon, that changed this price: a ' +
          'discount taken or delivery made free. A rule that did not match, or gave nothing, ' +
          'is not listed',
      ),
    engineVersion: z.number().int(),
    contextHash: z.string(),
  }),
);

const serviceabilitySchema = registry.register(
  'Serviceability',
  z.object({
    pincode: z.string(),
    isServiceable: z.boolean(),
    codAvailable: z.boolean(),
    zoneCode: z.string().nullable(),
    etaMinDays: z.number().int().nullable(),
    etaMaxDays: z.number().int().nullable(),
    matchedBy: z.enum(['PINCODE', 'RANGE', 'DEFAULT', 'NONE']),
  }),
);

const pricingSettingsDtoSchema = registry.register(
  'PricingSettings',
  z.object({
    pricesIncludeTax: z.boolean(),
    sellerStateCode: z.string(),
    defaultPlaceOfSupply: z.string(),
    shippingTaxable: z.boolean(),
    shippingTaxRateBp: z.number().int(),
    shippingTaxClassCode: z
      .string()
      .describe('A-171: the tax class shipping is taxed at; its rate is shippingTaxRateBp'),
    roundTotalToRupee: z.boolean(),
    freeShippingThresholdPaise: z.number().int(),
    showSavingsBadge: z.boolean(),
    minOrderValuePaise: z.number().int(),
  }),
);

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/catalog/products/{slug}/price`,
  tags: ['Pricing'],
  summary: 'Resolved price for one product, with options, quantity, pincode and coupon',
  description:
    'Runs the single pricing engine. Every component in the response sums exactly to ' +
    '`grandTotalPaise`; `contextHash` identifies the inputs that produced it.',
  request: { params: slugParamSchema, query: productPriceQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(priceBreakdownSchema), 'Price breakdown'),
    ...notFound,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/pricing/quote`,
  tags: ['Pricing'],
  summary: 'Price a whole cart',
  request: { body: { content: { 'application/json': { schema: quoteRequestSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(priceBreakdownSchema), 'Price breakdown'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${API_PREFIX}/pricing/validate-coupon`,
  tags: ['Pricing'],
  summary: 'Check a coupon against a cart; returns the discount or a specific rejection code',
  request: { body: { content: { 'application/json': { schema: validateCouponSchema } } } },
  responses: {
    200: jsonContent(
      successBodySchema(
        z.object({
          valid: z.boolean(),
          code: z.string(),
          rejectionCode: z.string().optional(),
          message: z.string().optional(),
          discountPaise: z.number().int().optional(),
          freeShipping: z.boolean().optional(),
        }),
      ),
      'Coupon verdict',
    ),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/shipping/serviceability/{pincode}`,
  tags: ['Pricing'],
  summary: 'Is this pincode serviceable, and how fast?',
  request: { params: pincodeParamSchema },
  responses: {
    200: jsonContent(successBodySchema(serviceabilitySchema), 'Serviceability'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/pricing/simulate`,
  tags: ['Pricing'],
  summary: 'Price a hypothetical cart and return the full rule trace',
  description:
    'The testing endpoint: every candidate rule, whether it matched, why it did not, and the ' +
    'running total after each step. Supports a date override and a forced customer group.',
  request: { body: { content: { 'application/json': { schema: simulateSchema } } } },
  responses: {
    200: jsonContent(
      successBodySchema(
        z.object({ breakdown: priceBreakdownSchema, trace: z.array(z.record(z.any())) }),
      ),
      'Breakdown plus trace',
    ),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/explain/{id}`,
  tags: ['Pricing'],
  summary: 'Every rule that could ever touch this product',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'Applicable rules'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/settings`,
  tags: ['Pricing'],
  summary: 'Read the pricing and GST settings',
  description:
    'What `PUT /admin/pricing/settings` stores, as checkout reads it. A-171: ' +
    '`shippingTaxClassCode` is the tax class shipping is taxed at (the code PUT takes) and ' +
    '`shippingTaxRateBp` its rate.',
  responses: {
    200: jsonContent(successBodySchema(pricingSettingsDtoSchema), 'Pricing settings'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/pricing/coupons`,
  tags: ['Pricing'],
  summary: 'Create a coupon',
  request: { body: { content: { 'application/json': { schema: couponCreateSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(z.record(z.any())), 'Created'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

/* A-152: delivery areas. `ShippingPincodeRangeDto` in @shared/types/pricing. */
const shippingPincodeRangeSchema = registry.register(
  'ShippingPincodeRange',
  z.object({
    id: z.string(),
    zoneId: z.string(),
    zoneCode: z.string(),
    zoneName: z.string(),
    fromPincode: z.string(),
    toPincode: z.string(),
    stateCode: z.string().nullable(),
    version: z.number().int().describe('Send it back with an edit: a stale one is 409'),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/pricing/shipping-pincode-ranges`,
  tags: ['Pricing'],
  summary: 'Admin: add a pincode range (a delivery area)',
  description:
    'A-152: the pincodes `fromPincode` to `toPincode` (both included) belong to the zone, ' +
    'answered as it is stored (`version` 0). A range may overlap others: where a pincode has no ' +
    'row of its own, the narrowest range that holds it decides its zone, the newest of equal ' +
    'widths. A range ending before it starts is 422 VALIDATION_ERROR on `toPincode`; a zone that ' +
    'does not exist, or was deleted, is 422 SHIPPING_ZONE_UNKNOWN (`details.field` zoneId). ' +
    'Serviceability follows at once; one audit row. Needs `pricing.tax.update`.',
  request: {
    body: { content: { 'application/json': { schema: shippingPincodeRangeCreateSchema } } },
  },
  responses: {
    201: jsonContent(successBodySchema(shippingPincodeRangeSchema), 'The range, as stored'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/shipping-pincode-ranges`,
  tags: ['Pricing'],
  summary: 'Admin: pincode ranges (delivery areas)',
  description:
    'A-152: paged (R5), by `zoneId`, sortable by `fromPincode`, `toPincode`, `createdAt`, ' +
    '`updatedAt`. `pincode` lists the ranges that hold it, in the order serviceability tries ' +
    'them (unless `sort` is given): where a pincode has no row of its own, the narrowest range ' +
    'that holds it decides its zone, the newest of equal widths. Needs `pricing.tax.read`.',
  request: { query: shippingPincodeRangeListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(shippingPincodeRangeSchema)), 'Pincode ranges'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: `${ADMIN_PREFIX}/pricing/shipping-pincode-ranges/{id}`,
  tags: ['Pricing'],
  summary: 'Admin: edit a pincode range',
  description:
    'A-152: names the `version` it was made from (409 STALE_RESOURCE when another edit landed ' +
    'first). A range that would end before it starts is 422 VALIDATION_ERROR naming the bound ' +
    'sent (`details.field`); a zone that does not exist is 422 SHIPPING_ZONE_UNKNOWN ' +
    '(`details.field` zoneId). Serviceability follows at once. Needs `pricing.tax.update`.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: shippingPincodeRangeUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(shippingPincodeRangeSchema), 'The range, as now stored'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: `${ADMIN_PREFIX}/pricing/shipping-pincode-ranges/{id}`,
  tags: ['Pricing'],
  summary: 'Admin: delete a pincode range',
  description:
    'A-152: removed for good, as pincodes are; the audit row keeps what it was. Its pincodes ' +
    'fall back to the next range that holds them, or to the default zone. Needs ' +
    '`pricing.tax.update`.',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.object({ deleted: z.literal(true) })), 'Deleted'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...commonErrorResponses,
  },
});

/* BC-50 (UX-15): a customer group's members, each with who it is. `CustomerGroupMemberDto`. */
const customerGroupMemberSchema = registry.register(
  'CustomerGroupMember',
  z.object({
    id: z.string().describe('The membership'),
    customerId: z.string(),
    groupId: z.string(),
    assignedAt: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    status: z.enum(CUSTOMER_STATUSES).nullable().describe('Null when no account has `customerId`'),
  }),
);

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/customer-groups/{id}/members`,
  tags: ['Pricing'],
  summary: "Admin: a customer group's members, paged",
  description:
    'The newest first unless `sort=assignedAt` with `order` says otherwise. BC-50 (UX-15): each ' +
    'carries the name, email, phone and status the customer list (`GET /admin/customers`) shows, ' +
    'read in one query for the page; a closed account (BC-29) has no name or contact, and an id ' +
    'no account has answers all four as null. Needs `order.customer.read`. ' +
    PAGED_LIST +
    ' The default `limit` is 100; before A-115 this answered the newest 500 and no more.',
  request: { params: idParamSchema, query: largePageListQuerySchema },
  responses: {
    200: jsonContent(pagedBodySchema(customerGroupMemberSchema), 'Members (paged)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/coupons/{id}/redemptions`,
  tags: ['Pricing'],
  summary: "Admin: a coupon's redemptions, paged",
  description:
    'The latest reserved first unless `sort` (`reservedAt`, `confirmedAt`, `releasedAt`, ' +
    '`amountPaise`, `status`) says otherwise. Each row names its customer (`customerName`, ' +
    '`customerEmail`: null for a guest or a closed account) and its order (`orderNumber`) beside ' +
    'their ids (BC-50, A-151). Needs `pricing.coupon.read`; the customer\u2019s name and email ' +
    'go only to staff who also hold `order.customer.read` (the Part H sweep, class 5): to anyone ' +
    'else they are null, `customerId` stays. ' +
    PAGED_LIST +
    ' The default `limit` is 100; before A-115 this answered the latest 200 and no more.',
  request: { params: idParamSchema, query: largePageListQuerySchema },
  responses: {
    200: jsonContent(
      pagedBodySchema(
        z.object({
          id: z.string(),
          couponId: z.string(),
          customerId: z.string().nullable(),
          orderId: z.string().nullable(),
          amountPaise: z.number().int(),
          status: z.enum(['RESERVED', 'CONFIRMED', 'RELEASED']),
          reservedAt: z.string(),
          confirmedAt: z.string().nullable(),
          releasedAt: z.string().nullable(),
          customerName: z.string().nullable(),
          customerEmail: z.string().nullable(),
          orderNumber: z.string().nullable(),
        }),
      ),
      'Redemptions (paged)',
    ),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

const deliveryListResponses = (item: z.ZodTypeAny, what: string) => ({
  200: jsonContent(pagedBodySchema(item), `${what} (paged)`),
  ...unauthorised,
  ...forbidden,
  ...commonErrorResponses,
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/shipping-zones`,
  tags: ['Pricing'],
  summary: 'Admin: the delivery zones, paged',
  description:
    'By priority, then code, unless `sort` (`code`, `name`, `priority`, `createdAt`, ' +
    '`updatedAt`) says otherwise. Needs `pricing.tax.read`. ' +
    PAGED_LIST +
    ' The default `limit` is 100 (A-115).',
  request: { query: largePageListQuerySchema },
  responses: deliveryListResponses(z.record(z.any()), 'Zones'),
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/shipping-rates`,
  tags: ['Pricing'],
  summary: 'Admin: the delivery rates, paged',
  description:
    "`zoneId` narrows them to one zone's. By zone, then priority, unless `sort` (`name`, " +
    '`method`, `priority`, `basePaise`, `createdAt`, `updatedAt`) says otherwise. Needs ' +
    '`pricing.tax.read`. ' +
    PAGED_LIST +
    ' The default `limit` is 100 (A-115).',
  request: { query: shippingRateListQuerySchema },
  responses: deliveryListResponses(z.record(z.any()), 'Rates'),
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/shipping-pincodes`,
  tags: ['Pricing'],
  summary: 'Admin: the delivery pincodes, paged',
  description:
    "`zoneId` narrows them to one zone's. By pincode unless `sort` (`pincode`, `city`, `state`, " +
    '`createdAt`, `updatedAt`) says otherwise. Needs `pricing.tax.read`. ' +
    PAGED_LIST +
    ' The default `limit` is 100; before A-115 this answered the first 1,000 and no more.',
  request: { query: shippingPincodeListQuerySchema },
  responses: deliveryListResponses(z.record(z.any()), 'Pincodes'),
});

/* --------------------------------------------------------- public routes */

pricingRouter.get(
  '/catalog/products/:slug/price',
  optionalAuth('CUSTOMER'),
  validate({ params: slugParamSchema, query: productPriceQuerySchema }),
  asyncHandler(pricingController.productPrice),
);

pricingRouter.post(
  '/pricing/quote',
  optionalAuth('CUSTOMER'),
  validate({ body: quoteRequestSchema }),
  asyncHandler(pricingController.quote),
);

pricingRouter.post(
  '/pricing/validate-coupon',
  optionalAuth('CUSTOMER'),
  authRateLimit('coupon-validate'),
  validate({ body: validateCouponSchema }),
  asyncHandler(pricingController.validateCoupon),
);

pricingRouter.get(
  '/shipping/serviceability/:pincode',
  validate({ params: pincodeParamSchema }),
  asyncHandler(pricingController.serviceability),
);

/* ---------------------------------------------------------- admin routes */

adminPricingRouter.post(
  '/pricing/simulate',
  ...guard,
  requirePermission('pricing.adjustment.read'),
  validate({ body: simulateSchema }),
  asyncHandler(adminPricingController.simulate),
);

adminPricingRouter.get(
  '/pricing/explain/:id',
  authenticate('ADMIN'),
  requirePermission('pricing.adjustment.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminPricingController.explain),
);

adminPricingRouter.get(
  '/pricing/settings',
  authenticate('ADMIN'),
  requirePermission('pricing.tax.read'),
  asyncHandler(adminPricingController.readSettings),
);

adminPricingRouter.put(
  '/pricing/settings',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ body: pricingSettingsUpdateSchema }),
  asyncHandler(adminPricingController.updateSettings),
);

/* customer groups */
adminPricingRouter.get(
  '/pricing/customer-groups',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ query: listQuerySchema }),
  asyncHandler(adminCustomerGroupController.list),
);

adminPricingRouter.post(
  '/pricing/customer-groups',
  ...guard,
  requirePermission('order.customer.update'),
  idempotency('customer-group-create'),
  validate({ body: customerGroupCreateSchema }),
  asyncHandler(adminCustomerGroupController.create),
);

adminPricingRouter.patch(
  '/pricing/customer-groups/:id',
  ...guard,
  requirePermission('order.customer.update'),
  validate({ params: idParamSchema, body: customerGroupUpdateSchema }),
  asyncHandler(adminCustomerGroupController.update),
);

adminPricingRouter.delete(
  '/pricing/customer-groups/:id',
  ...guard,
  requirePermission('order.customer.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCustomerGroupController.remove),
);

adminPricingRouter.get(
  '/pricing/customer-groups/:id/members',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ params: idParamSchema, query: largePageListQuerySchema }),
  asyncHandler(adminCustomerGroupController.members),
);

adminPricingRouter.post(
  '/pricing/customer-groups/:id/members',
  ...guard,
  requirePermission('order.customer.update'),
  validate({ params: idParamSchema, body: customerGroupMembersSchema }),
  asyncHandler(adminCustomerGroupController.addMembers),
);

adminPricingRouter.delete(
  '/pricing/customer-groups/:id/members',
  ...guard,
  requirePermission('order.customer.update'),
  validate({ params: idParamSchema, body: customerGroupMembersSchema }),
  asyncHandler(adminCustomerGroupController.removeMembers),
);

/* price lists */
adminPricingRouter.get(
  '/pricing/price-lists',
  authenticate('ADMIN'),
  requirePermission('pricing.adjustment.read'),
  validate({ query: listQuerySchema }),
  asyncHandler(adminPriceListController.list),
);

adminPricingRouter.post(
  '/pricing/price-lists',
  ...guard,
  requirePermission('pricing.adjustment.create'),
  idempotency('price-list-create'),
  validate({ body: priceListCreateSchema }),
  asyncHandler(adminPriceListController.create),
);

adminPricingRouter.patch(
  '/pricing/price-lists/:id',
  ...guard,
  requirePermission('pricing.adjustment.update'),
  validate({ params: idParamSchema, body: priceListUpdateSchema }),
  asyncHandler(adminPriceListController.update),
);

adminPricingRouter.delete(
  '/pricing/price-lists/:id',
  ...guard,
  requirePermission('pricing.adjustment.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminPriceListController.remove),
);

adminPricingRouter.get(
  '/pricing/price-lists/:id/items',
  authenticate('ADMIN'),
  requirePermission('pricing.adjustment.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminPriceListController.items),
);

adminPricingRouter.put(
  '/pricing/price-lists/:id/items',
  ...guard,
  requirePermission('pricing.adjustment.update'),
  validate({ params: idParamSchema, body: priceListItemsSchema }),
  asyncHandler(adminPriceListController.setItems),
);

/* tier prices */
adminPricingRouter.get(
  '/pricing/tier-prices',
  authenticate('ADMIN'),
  requirePermission('pricing.adjustment.read'),
  validate({ query: tierPriceListQuerySchema }),
  asyncHandler(adminTierPriceController.list),
);

adminPricingRouter.post(
  '/pricing/tier-prices',
  ...guard,
  requirePermission('pricing.adjustment.create'),
  validate({ body: tierPriceCreateSchema }),
  asyncHandler(adminTierPriceController.create),
);

adminPricingRouter.patch(
  '/pricing/tier-prices/:id',
  ...guard,
  requirePermission('pricing.adjustment.update'),
  validate({ params: idParamSchema, body: tierPriceUpdateSchema }),
  asyncHandler(adminTierPriceController.update),
);

adminPricingRouter.delete(
  '/pricing/tier-prices/:id',
  ...guard,
  requirePermission('pricing.adjustment.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminTierPriceController.remove),
);

/* coupons */
adminPricingRouter.get(
  '/pricing/coupons',
  authenticate('ADMIN'),
  requirePermission('pricing.coupon.read'),
  validate({ query: couponListQuerySchema }),
  asyncHandler(adminCouponController.list),
);

adminPricingRouter.post(
  '/pricing/coupons/bulk-generate',
  ...guard,
  requirePermission('pricing.coupon.create'),
  authRateLimit('coupon-bulk'),
  idempotency('coupon-bulk-generate'),
  validate({ body: couponBulkGenerateSchema }),
  asyncHandler(adminCouponController.bulkGenerate),
);

adminPricingRouter.post(
  '/pricing/coupons',
  ...guard,
  requirePermission('pricing.coupon.create'),
  idempotency('coupon-create'),
  validate({ body: couponCreateSchema }),
  asyncHandler(adminCouponController.create),
);

adminPricingRouter.get(
  '/pricing/coupons/:id',
  authenticate('ADMIN'),
  requirePermission('pricing.coupon.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCouponController.get),
);

adminPricingRouter.get(
  '/pricing/coupons/:id/redemptions',
  authenticate('ADMIN'),
  requirePermission('pricing.coupon.read'),
  validate({ params: idParamSchema, query: largePageListQuerySchema }),
  asyncHandler(adminCouponController.redemptions),
);

adminPricingRouter.patch(
  '/pricing/coupons/:id',
  ...guard,
  requirePermission('pricing.coupon.update'),
  validate({ params: idParamSchema, body: couponUpdateSchema }),
  asyncHandler(adminCouponController.update),
);

adminPricingRouter.delete(
  '/pricing/coupons/:id',
  ...guard,
  requirePermission('pricing.coupon.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCouponController.remove),
);

/* discount rules */
adminPricingRouter.get(
  '/pricing/discount-rules',
  authenticate('ADMIN'),
  requirePermission('pricing.adjustment.read'),
  validate({ query: discountRuleListQuerySchema }),
  asyncHandler(adminDiscountRuleController.list),
);

adminPricingRouter.post(
  '/pricing/discount-rules/evaluate',
  ...guard,
  requirePermission('pricing.adjustment.read'),
  validate({ body: simulateSchema }),
  asyncHandler(adminDiscountRuleController.evaluate),
);

adminPricingRouter.post(
  '/pricing/discount-rules',
  ...guard,
  requirePermission('pricing.adjustment.create'),
  validate({ body: discountRuleCreateSchema }),
  asyncHandler(adminDiscountRuleController.create),
);

adminPricingRouter.patch(
  '/pricing/discount-rules/:id',
  ...guard,
  requirePermission('pricing.adjustment.update'),
  validate({ params: idParamSchema, body: discountRuleUpdateSchema }),
  asyncHandler(adminDiscountRuleController.update),
);

adminPricingRouter.delete(
  '/pricing/discount-rules/:id',
  ...guard,
  requirePermission('pricing.adjustment.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminDiscountRuleController.remove),
);

/* shipping */
adminPricingRouter.get(
  '/pricing/shipping-zones',
  authenticate('ADMIN'),
  requirePermission('pricing.tax.read'),
  validate({ query: largePageListQuerySchema }),
  asyncHandler(adminShippingController.zones),
);

adminPricingRouter.post(
  '/pricing/shipping-zones',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ body: shippingZoneCreateSchema }),
  asyncHandler(adminShippingController.createZone),
);

adminPricingRouter.patch(
  '/pricing/shipping-zones/:id',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ params: idParamSchema, body: shippingZoneUpdateSchema }),
  asyncHandler(adminShippingController.updateZone),
);

adminPricingRouter.delete(
  '/pricing/shipping-zones/:id',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminShippingController.removeZone),
);

adminPricingRouter.post(
  '/pricing/shipping-zones/:id/pincodes/import',
  ...guard,
  requirePermission('pricing.tax.update'),
  authRateLimit('pincode-import'),
  uploadMiddleware.array('files'),
  validate({ params: idParamSchema }),
  asyncHandler(adminShippingController.importPincodes),
);

adminPricingRouter.get(
  '/pricing/shipping-rates',
  authenticate('ADMIN'),
  requirePermission('pricing.tax.read'),
  validate({ query: shippingRateListQuerySchema }),
  asyncHandler(adminShippingController.rates),
);

adminPricingRouter.post(
  '/pricing/shipping-rates',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ body: shippingRateCreateSchema }),
  asyncHandler(adminShippingController.createRate),
);

adminPricingRouter.patch(
  '/pricing/shipping-rates/:id',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ params: idParamSchema, body: shippingRateUpdateSchema }),
  asyncHandler(adminShippingController.updateRate),
);

adminPricingRouter.delete(
  '/pricing/shipping-rates/:id',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminShippingController.removeRate),
);

adminPricingRouter.get(
  '/pricing/shipping-pincodes',
  authenticate('ADMIN'),
  requirePermission('pricing.tax.read'),
  validate({ query: shippingPincodeListQuerySchema }),
  asyncHandler(adminShippingController.pincodes),
);

adminPricingRouter.post(
  '/pricing/shipping-pincodes',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ body: shippingPincodeCreateSchema }),
  asyncHandler(adminShippingController.createPincode),
);

adminPricingRouter.delete(
  '/pricing/shipping-pincodes/:id',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminShippingController.removePincode),
);

adminPricingRouter.post(
  '/pricing/shipping-pincode-ranges',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ body: shippingPincodeRangeCreateSchema }),
  asyncHandler(adminShippingController.createRange),
);

adminPricingRouter.get(
  '/pricing/shipping-pincode-ranges',
  authenticate('ADMIN'),
  requirePermission('pricing.tax.read'),
  validate({ query: shippingPincodeRangeListQuerySchema }),
  asyncHandler(adminShippingController.ranges),
);

adminPricingRouter.patch(
  '/pricing/shipping-pincode-ranges/:id',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ params: idParamSchema, body: shippingPincodeRangeUpdateSchema }),
  asyncHandler(adminShippingController.updateRange),
);

adminPricingRouter.delete(
  '/pricing/shipping-pincode-ranges/:id',
  ...guard,
  requirePermission('pricing.tax.update'),
  validate({ params: idParamSchema }),
  asyncHandler(adminShippingController.removeRange),
);

/* ------------------------------------------------------------------------------------------
 * Registered in Phases 4-5 (F3, F5, F7 and the lead's F1-F6) and struck from
 * docs/openapi-debt.json: the admin pricing routes those items changed.
 * ---------------------------------------------------------------------------------------- */

const productLabels = {
  productName: z
    .string()
    .nullable()
    .describe('UX-71: the product the row is for, by name; null when it has none or it is gone'),
  productSku: z.string().nullable(),
  variantSku: z.string().nullable().describe("UX-71: a variant row's SKU"),
};

const stale = { 409: jsonContent(errorBodySchema, 'STALE_RESOURCE: changed since it was read') };
const windowRefusal =
  '422 VALIDATION_ERROR with `details.field` `endsAt` for a window that ends at or before it ' +
  'starts; a change is judged against the end it leaves as stored.';

const discountRuleSchema = registry.register(
  'DiscountRule',
  z.object({
    id: z.string(),
    code: z.string(),
    name: z.string(),
    scope: z.enum(['LINE', 'CART']),
    priority: z.number().int(),
    stopFurtherRules: z.boolean(),
    conditionsJson: z.string(),
    actionsJson: z.string(),
    startsAt: z.string().nullable(),
    endsAt: z.string().nullable(),
    isActive: z.boolean(),
    usageLimit: z.number().int().nullable(),
    usedCount: z
      .number()
      .int()
      .describe(
        'F2: the orders holding one of its uses - claimed when an order is placed, kept when it ' +
          'is confirmed, handed back when it is cancelled or expires unpaid',
      ),
    version: z.number().int(),
  }),
);

const tierPriceSchema = registry.register(
  'TierPrice',
  z.object({
    id: z.string(),
    productId: z.string().nullable(),
    variantId: z.string().nullable(),
    customerGroupId: z.string().nullable(),
    minQty: z.number().int(),
    pricePaise: z.number().int().nullable(),
    discountBp: z.number().int().nullable(),
    isActive: z.boolean(),
    version: z.number().int().describe('F6: send it back with a change'),
    ...productLabels,
  }),
);

const priceListItemSchema = registry.register(
  'PriceListItem',
  z
    .object({
      id: z.string(),
      priceListId: z.string(),
      productId: z.string().nullable(),
      variantId: z.string().nullable(),
      ...productLabels,
    })
    .passthrough(),
);

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/discount-rules`,
  tags: ['Pricing'],
  summary: 'List the automatic discount rules (filtered, paged)',
  description:
    'UX-71 (BC-62): `q` matches the code or the name; `status` is the rule state now (ACTIVE, ' +
    'SCHEDULED, ENDED, OFF, USED_UP); `scope` LINE or CART; `action` keeps the rules with an ' +
    'action of that type; `activeFrom` / `activeTo` keep the rules whose window overlaps that ' +
    'range (a rule without a window always does). Paged (R5).',
  request: { query: discountRuleListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(discountRuleSchema)), 'Rules (paginated)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/pricing/discount-rules`,
  tags: ['Pricing'],
  summary: 'Create an automatic discount rule',
  description:
    'A-167 (lead decision D6): CART rules apply after the line rules, spread over the lines ' +
    'their conditions hold for; FREE_SHIPPING makes delivery free. A rule the engine cannot ' +
    'apply is refused: a LINE rule with FREE_SHIPPING is 422 `DISCOUNT_RULE_UNSUPPORTED` ' +
    '(`details.field` scope). ' +
    windowRefusal +
    ' F2: `usageLimit` counts orders (`usedCount`).',
  request: { body: { content: { 'application/json': { schema: discountRuleCreateSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(discountRuleSchema), 'Created'),
    ...unauthorised,
    ...forbidden,
    409: jsonContent(errorBodySchema, 'The code is in use'),
    ...commonErrorResponses,
    422: jsonContent(errorBodySchema, 'DISCOUNT_RULE_UNSUPPORTED, or VALIDATION_ERROR'),
  },
});

registry.registerPath({
  method: 'patch',
  path: `${ADMIN_PREFIX}/pricing/discount-rules/{id}`,
  tags: ['Pricing'],
  summary: 'Change an automatic discount rule (optimistic locking via `version`)',
  description:
    'The scope and actions a change leaves are judged as on create (422 ' +
    '`DISCOUNT_RULE_UNSUPPORTED`); a change touching neither is not. ' +
    windowRefusal,
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: discountRuleUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(discountRuleSchema), 'Updated'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...stale,
    ...commonErrorResponses,
    422: jsonContent(errorBodySchema, 'DISCOUNT_RULE_UNSUPPORTED, or VALIDATION_ERROR'),
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/pricing/discount-rules/evaluate`,
  tags: ['Pricing'],
  summary: 'Test the automatic discount rules on a sample cart',
  description:
    'Prices the cart with the same engine as checkout (A-167): `appliedRuleIds` names only the ' +
    'rules that changed the price, and `trace` their steps (`<line>:discountRule` for a line ' +
    'rule, `cart:discountRule` for a CART rule).',
  request: { body: { content: { 'application/json': { schema: simulateSchema } } } },
  responses: {
    200: jsonContent(
      successBodySchema(
        z.object({
          appliedRuleIds: z.array(z.string()),
          discountPaise: z.number().int(),
          trace: z.array(z.record(z.any())),
        }),
      ),
      'The rules that applied',
    ),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/price-lists/{id}/items`,
  tags: ['Pricing'],
  summary: "A price list's items, each naming its product (UX-71)",
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(priceListItemSchema)), 'Items'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/pricing/price-lists`,
  tags: ['Pricing'],
  summary: 'Create a price list',
  description: windowRefusal,
  request: { body: { content: { 'application/json': { schema: priceListCreateSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(z.record(z.any())), 'Created'),
    ...unauthorised,
    ...forbidden,
    409: jsonContent(errorBodySchema, 'The code is in use'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: `${ADMIN_PREFIX}/pricing/price-lists/{id}`,
  tags: ['Pricing'],
  summary: 'Change a price list (optimistic locking via `version`)',
  description: windowRefusal,
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: priceListUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'Updated'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...stale,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/pricing/tier-prices`,
  tags: ['Pricing'],
  summary: 'List tier prices, each naming its product (UX-71)',
  request: { query: tierPriceListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(tierPriceSchema)), 'Tier prices (paginated)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: `${ADMIN_PREFIX}/pricing/tier-prices/{id}`,
  tags: ['Pricing'],
  summary: 'Change a tier price',
  description:
    'F6: send the `version` you read - another change made since answers 409 STALE_RESOURCE ' +
    "(optional until the admin's final pass, Phase 8; every change moves it). A tier replaces the " +
    'price or discounts it: exactly one of `pricePaise` and `discountBp` on the row the change ' +
    'leaves, else 422 VALIDATION_ERROR with `details.field` pricePaise.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: tierPriceUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(tierPriceSchema), 'Updated'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...stale,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'patch',
  path: `${ADMIN_PREFIX}/pricing/coupons/{id}`,
  tags: ['Pricing'],
  summary: 'Change a coupon (optimistic locking via `version`)',
  description:
    windowRefusal +
    ' The coupon a change leaves keeps its value, as on create: a PERCENT coupon needs `valueBp` ' +
    'and a FIXED one `valuePaise` (422 VALIDATION_ERROR naming it in `details.field`).' +
    ' F1: `isAutoApply` coupons apply on their own to a quote with no code entered, the one ' +
    'that charges least of those the buyer may use.',
  request: {
    params: idParamSchema,
    body: { content: { 'application/json': { schema: couponUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'Updated'),
    ...unauthorised,
    ...forbidden,
    ...notFound,
    ...stale,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/pricing/coupons/bulk-generate`,
  tags: ['Pricing'],
  summary: 'Generate single-use style coupon codes from a template',
  description:
    `Rate-limited; optional \`Idempotency-Key\`. The template's window: ${windowRefusal}` +
    " The template's value, as on create: a PERCENT template needs `valueBp` and a FIXED one " +
    '`valuePaise` (422 VALIDATION_ERROR naming it in `details.field`; nothing generated).',
  request: { body: { content: { 'application/json': { schema: couponBulkGenerateSchema } } } },
  responses: {
    201: jsonContent(successBodySchema(z.object({ codes: z.array(z.string()) })), 'Generated'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'put',
  path: `${ADMIN_PREFIX}/pricing/settings`,
  tags: ['Pricing'],
  summary: 'Change the pricing and GST settings',
  description:
    'Partial: the fields sent change. A-171: `shippingTaxClassCode` must name a tax class (422 ' +
    '`TAX_CLASS_UNKNOWN`, `details.field` shippingTaxClassCode; nothing is stored). A-146: the ' +
    'rows and the outbox work that drops the public settings and tells the storefront commit ' +
    'together.',
  request: {
    body: { content: { 'application/json': { schema: pricingSettingsUpdateSchema } } },
  },
  responses: {
    200: jsonContent(successBodySchema(pricingSettingsDtoSchema), 'Pricing settings'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
    422: jsonContent(errorBodySchema, 'TAX_CLASS_UNKNOWN, or VALIDATION_ERROR'),
  },
});
