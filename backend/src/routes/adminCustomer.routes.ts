import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import { ADDRESS_TYPES, ADDRESS_USAGES, CUSTOMER_STATUSES, PRINCIPAL_TYPES } from '@shared/enums';
import {
  adminCustomerAddressListQuerySchema,
  adminCustomerExportQuerySchema,
  adminCustomerGroupListQuerySchema,
  adminCustomerListQuerySchema,
  adminCustomerStatusHistoryQuerySchema,
  adminCustomerWishlistListQuerySchema,
  customerStatusChangeSchema,
  signInThrottleListQuerySchema,
} from '@shared/schemas/auth';
import { idParamSchema } from '@shared/schemas/common';

import { adminCustomerController } from '../controllers/adminCustomer.controller';
import { recordExportController } from '../controllers/recordExport.controller';
import {
  commonErrorResponses,
  csvDownloadResponses,
  errorBodySchema,
  jsonContent,
  RECORD_EXPORT,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import {
  asyncHandler,
  authenticate,
  authRateLimit,
  requireAllPermissions,
  requirePermission,
  requireRole,
  validate,
} from '../middleware';
import { csrfProtection } from '../modules/auth/csrf.service';
import { SUPER_ADMIN_ROLE } from '../modules/auth/rbac.service';

import {
  SIGN_IN_THROTTLES_CLEAR,
  SIGN_IN_THROTTLES_LIST,
  signInThrottleSchema,
  signInThrottlesClearedSchema,
} from './admin.routes';

/**
 * AG-1 - customers in the admin. Reading needs `order.customer.read`; blocking and unblocking need
 * `order.customer.block`, CSRF and the version last read, and are audited in their own transaction.
 * A-020 (ADM-45): their sign-in throttles are read with `order.customer.read` and cleared by a
 * SUPER_ADMIN. BC-45 (ADM-38): their status history, addresses, groups and wishlists, read with
 * `order.customer.read`. D7 (A-175): their CSV export needs `order.customer.export` as well.
 */

const ADMIN_PREFIX = `${API_PREFIX}/admin`;

export const adminCustomerRouter: Router = Router();

/* ----------------------------------------------------------- OpenAPI docs */

const customerSummarySchema = registry.register(
  'AdminCustomerSummary',
  z.object({
    id: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    status: z.enum(CUSTOMER_STATUSES),
    emailVerified: z.boolean(),
    phoneVerified: z.boolean(),
    lastLoginAt: z.string().nullable(),
    createdAt: z.string(),
  }),
);

const customerSchema = registry.register(
  'AdminCustomer',
  customerSummarySchema.extend({
    marketingOptIn: z.boolean(),
    acceptsWhatsapp: z.boolean(),
    lockedUntil: z
      .string()
      .nullable()
      .openapi({
        description:
          'A-020: when the latest sign-in cooldown on the account ends - on ONE browser or ' +
          'network, which may not be the customer\u2019s; null when none is running. The account ' +
          'is never locked: every other device signs in as usual (see /sign-in-throttles).',
      }),
    statusReason: z
      .string()
      .nullable()
      .openapi({
        description:
          'Why staff last blocked or unblocked the account; null once it is closed (A-232: the ' +
          'reason stays in the status history).',
      }),
    statusChangedAt: z.string().nullable(),
    closedAt: z.string().nullable().openapi({ description: 'Set when the customer closed it' }),
    version: z.number().int(),
  }),
);

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/customers`,
  tags: ['Admin customers'],
  summary: 'Admin: find customers',
  description:
    'AG-1, needs `order.customer.read`. `q` is the email from its start when it holds an @, the ' +
    'phone from its start when it is digits (with or without 91) - each on an index - else any ' +
    'part of the name (BC-61; a scan the page bounds) or the start of the email; results in that ' +
    'field\u2019s order unless `sort` says otherwise; with no `q`, newest first. Paginated (R5). ' +
    'CLOSED accounts are listed (their orders remain) with no name or contact.',
  security: [{ adminBearer: [] }],
  request: { query: adminCustomerListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(customerSummarySchema)), 'Customers (paginated)'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/customers/export`,
  tags: ['Admin customers'],
  summary: 'Admin: export customers as CSV',
  description:
    'D7 (A-175), needs `order.customer.read` and `order.customer.export`; the filters of ' +
    '`GET /admin/customers`. Columns: Customer ID, Name, Email, Phone, Status, Email verified, ' +
    'Phone verified, Joined (IST), Last signed in (IST); a CLOSED account has only its id, status ' +
    `and joining date. ${RECORD_EXPORT}`,
  security: [{ adminBearer: [] }],
  request: { query: adminCustomerExportQuerySchema },
  responses: {
    ...commonErrorResponses,
    ...csvDownloadResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/customers/{id}`,
  tags: ['Admin customers'],
  summary: 'Admin: one customer',
  description:
    'AG-1, needs `order.customer.read`. Their orders: `GET /admin/orders?customerId={id}`.',
  security: [{ adminBearer: [] }],
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(customerSchema), 'Customer'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/customers/{id}/status`,
  tags: ['Admin customers'],
  summary: 'Admin: block or unblock a customer',
  description:
    'AG-1, needs `order.customer.block`; CSRF; audited (CRITICAL when blocking) in the same ' +
    'transaction, so the status history (BC-45) lists every change. `version` is ' +
    'the one last read (409 STALE_RESOURCE otherwise). Blocking revokes every session of the ' +
    'account in the same transaction, and from then on every call with any of its tokens is ' +
    '401 ACCOUNT_DISABLED and a sign-in 403 ACCOUNT_DISABLED; unblocking lets them sign in ' +
    'again. A CLOSED account answers 409 CUSTOMER_CLOSED - also when it closed after `version` ' +
    'was read (a closing moves no version; A-212 class).',
  security: [{ adminBearer: [] }],
  request: { params: idParamSchema, body: jsonContent(customerStatusChangeSchema, 'New status') },
  responses: {
    200: jsonContent(successBodySchema(customerSchema), 'Customer'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    409: jsonContent(errorBodySchema, 'STALE_RESOURCE, CUSTOMER_CLOSED'),
    ...commonErrorResponses,
  },
});

/* BC-45 (ADM-38): `AdminCustomerStatusChangeDto` in @shared/types/auth. */
const statusChangeSchema = registry.register(
  'AdminCustomerStatusChange',
  z.object({
    id: z.string().openapi({ description: 'The audit row that records the change' }),
    from: z
      .enum(CUSTOMER_STATUSES)
      .nullable()
      .openapi({ description: 'Null for a closure recorded before the history existed' }),
    to: z.enum(CUSTOMER_STATUSES),
    reason: z.string().nullable().openapi({ description: 'Why staff blocked or unblocked it' }),
    actorType: z.enum(PRINCIPAL_TYPES),
    actorId: z.string().nullable(),
    actorName: z
      .string()
      .nullable()
      .openapi({ description: 'The staff member; null when the customer closed the account' }),
    at: z.string(),
  }),
);

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/customers/{id}/status-history`,
  tags: ['Admin customers'],
  summary: "Admin: a customer's status history",
  description:
    'BC-45 (ADM-38), needs `order.customer.read`. Every change of the status, newest first ' +
    '(`order=asc` for oldest), paginated (R5): a staff block or unblock with who made it, the ' +
    'status before and after and the reason given, and the customer closing the account ' +
    '(BC-29: CUSTOMER, no name kept). Read from the audit rows each change commits with.',
  security: [{ adminBearer: [] }],
  request: { params: idParamSchema, query: adminCustomerStatusHistoryQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(statusChangeSchema)), 'Status changes (paginated)'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    ...commonErrorResponses,
  },
});

/* BC-45 (ADM-38): the customer's own records. DTOs in @shared/types/auth. */
const customerAddressSchema = registry.register(
  'AdminCustomerAddress',
  z.object({
    id: z.string(),
    label: z.string().nullable(),
    type: z.enum(ADDRESS_TYPES),
    usage: z.enum(ADDRESS_USAGES),
    fullName: z.string(),
    phone: z.string(),
    altPhone: z.string().nullable(),
    line1: z.string(),
    line2: z.string().nullable(),
    landmark: z.string().nullable(),
    city: z.string(),
    state: z.string(),
    stateCode: z.string(),
    pincode: z.string(),
    country: z.string(),
    isDefaultShipping: z.boolean(),
    isDefaultBilling: z.boolean(),
    deliveryInstructions: z.string().nullable(),
    isVerified: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

const customerGroupSchema = registry.register(
  'AdminCustomerGroup',
  z.object({
    id: z.string().openapi({ description: 'The group' }),
    code: z.string(),
    name: z.string(),
    isActive: z.boolean(),
    isDefault: z.boolean(),
    priority: z.number().int(),
    discountBp: z.number().int().nullable(),
    assignedAt: z.string().openapi({ description: 'When the customer was added to it' }),
  }),
);

const customerWishlistSchema = registry.register(
  'AdminCustomerWishlist',
  z.object({
    id: z.string(),
    name: z.string(),
    isDefault: z.boolean(),
    isPublic: z.boolean().openapi({ description: 'Shared by a link (never shown)' }),
    itemCount: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
);

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/customers/{id}/addresses`,
  tags: ['Admin customers'],
  summary: "Admin: a customer's saved addresses",
  description:
    'BC-45 (ADM-38), needs `order.customer.read`. The address book as the customer keeps it - ' +
    'an address they deleted is not listed, and a closed account (BC-29) has none - the default ' +
    'shipping address first, then the newest (`sort` createdAt or updatedAt), paginated (R5). ' +
    "An order's own address is on the order.",
  security: [{ adminBearer: [] }],
  request: { params: idParamSchema, query: adminCustomerAddressListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(customerAddressSchema)), 'Addresses (paginated)'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/customers/{id}/groups`,
  tags: ['Admin customers'],
  summary: 'Admin: the customer groups a customer belongs to',
  description:
    'BC-45 (ADM-38), needs `order.customer.read`. Each group with its code, name, priority, ' +
    'blanket discount and whether it is active, and when the customer was added; a deleted ' +
    'group is not listed, and a closed account (BC-29) is in none (A-232). The highest priority ' +
    'first (`sort` priority or assignedAt), paginated (R5). Members are added and removed at ' +
    '/admin/pricing/customer-groups/{id}/members.',
  security: [{ adminBearer: [] }],
  request: { params: idParamSchema, query: adminCustomerGroupListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(customerGroupSchema)), 'Groups (paginated)'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/customers/{id}/wishlists`,
  tags: ['Admin customers'],
  summary: "Admin: a customer's wishlists",
  description:
    'BC-45 (ADM-38), needs `order.customer.read`. Each list by name with how many products it ' +
    'holds - never the items or their prices, nor a shared link; a deleted list is not listed and ' +
    'a closed account (BC-29) has none. The default list first, then the latest changed (`sort` ' +
    'createdAt, updatedAt or name), paginated (R5).',
  security: [{ adminBearer: [] }],
  request: { params: idParamSchema, query: adminCustomerWishlistListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(customerWishlistSchema)), 'Wishlists (paginated)'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/customers/{id}/sign-in-throttles`,
  tags: ['Admin customers'],
  summary: 'Admin: where a customer is cooling down after failed sign-ins',
  description: `Needs \`order.customer.read\`. ${SIGN_IN_THROTTLES_LIST}`,
  security: [{ adminBearer: [] }],
  request: { params: idParamSchema, query: signInThrottleListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(signInThrottleSchema)), 'Throttles (paginated)'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: `${ADMIN_PREFIX}/customers/{id}/sign-in-throttles`,
  tags: ['Admin customers'],
  summary: "Admin: clear a customer's sign-in cooldowns (SUPER_ADMIN)",
  description: SIGN_IN_THROTTLES_CLEAR,
  security: [{ adminBearer: [] }],
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(signInThrottlesClearedSchema), 'Cleared'),
    403: jsonContent(errorBodySchema, 'FORBIDDEN: only a SUPER_ADMIN clears them'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    ...commonErrorResponses,
  },
});

/* ------------------------------------------------------------------ routes */

adminCustomerRouter.get(
  '/customers',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ query: adminCustomerListQuerySchema }),
  asyncHandler(adminCustomerController.list),
);

// D7 (A-175): before `/customers/:id`, which would otherwise take `export` for an id.
adminCustomerRouter.get(
  '/customers/export',
  authenticate('ADMIN'),
  requireAllPermissions(['order.customer.read', 'order.customer.export']),
  authRateLimit('customer-export', { keyBy: 'principal' }),
  validate({ query: adminCustomerExportQuerySchema }),
  asyncHandler(recordExportController.customers),
);

adminCustomerRouter.get(
  '/customers/:id',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminCustomerController.get),
);

adminCustomerRouter.post(
  '/customers/:id/status',
  authenticate('ADMIN'),
  csrfProtection('ADMIN'),
  requirePermission('order.customer.block'),
  validate({ params: idParamSchema, body: customerStatusChangeSchema }),
  asyncHandler(adminCustomerController.setStatus),
);

adminCustomerRouter.get(
  '/customers/:id/status-history',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ params: idParamSchema, query: adminCustomerStatusHistoryQuerySchema }),
  asyncHandler(adminCustomerController.statusHistory),
);

adminCustomerRouter.get(
  '/customers/:id/addresses',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ params: idParamSchema, query: adminCustomerAddressListQuerySchema }),
  asyncHandler(adminCustomerController.addresses),
);

adminCustomerRouter.get(
  '/customers/:id/groups',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ params: idParamSchema, query: adminCustomerGroupListQuerySchema }),
  asyncHandler(adminCustomerController.groups),
);

adminCustomerRouter.get(
  '/customers/:id/wishlists',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ params: idParamSchema, query: adminCustomerWishlistListQuerySchema }),
  asyncHandler(adminCustomerController.wishlists),
);

adminCustomerRouter.get(
  '/customers/:id/sign-in-throttles',
  authenticate('ADMIN'),
  requirePermission('order.customer.read'),
  validate({ params: idParamSchema, query: signInThrottleListQuerySchema }),
  asyncHandler(adminCustomerController.listSignInThrottles),
);

adminCustomerRouter.delete(
  '/customers/:id/sign-in-throttles',
  authenticate('ADMIN'),
  csrfProtection('ADMIN'),
  requireRole(SUPER_ADMIN_ROLE),
  validate({ params: idParamSchema }),
  asyncHandler(adminCustomerController.clearSignInThrottles),
);
