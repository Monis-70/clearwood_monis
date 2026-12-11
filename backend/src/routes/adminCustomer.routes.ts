import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import { CUSTOMER_STATUSES } from '@shared/enums';
import {
  adminCustomerListQuerySchema,
  customerStatusChangeSchema,
  signInThrottleListQuerySchema,
} from '@shared/schemas/auth';
import { idParamSchema } from '@shared/schemas/common';

import { adminCustomerController } from '../controllers/adminCustomer.controller';
import {
  commonErrorResponses,
  errorBodySchema,
  jsonContent,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import {
  asyncHandler,
  authenticate,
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
 * `order.customer.block`, CSRF and the version last read, and are audited. A-020 (ADM-45): their
 * sign-in throttles are read with `order.customer.read` and cleared by a SUPER_ADMIN.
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
    statusReason: z.string().nullable(),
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
    'AG-1, needs `order.customer.block`; CSRF; audited (CRITICAL when blocking). `version` is ' +
    'the one last read (409 STALE_RESOURCE otherwise). Blocking revokes every session of the ' +
    'account in the same transaction, and from then on every call with any of its tokens is ' +
    '401 ACCOUNT_DISABLED and a sign-in 403 ACCOUNT_DISABLED; unblocking lets them sign in ' +
    'again. A CLOSED account answers 409 CUSTOMER_CLOSED.',
  security: [{ adminBearer: [] }],
  request: { params: idParamSchema, body: jsonContent(customerStatusChangeSchema, 'New status') },
  responses: {
    200: jsonContent(successBodySchema(customerSchema), 'Customer'),
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    409: jsonContent(errorBodySchema, 'STALE_RESOURCE, CUSTOMER_CLOSED'),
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
