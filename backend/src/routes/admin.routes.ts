import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import {
  adminLoginSchema,
  adminPasswordSetSchema,
  adminSessionListQuerySchema,
  adminUserCreateSchema,
  adminUserListQuerySchema,
  adminUserUpdateSchema,
  assignRolesSchema,
  auditLogExportQuerySchema,
  auditLogQuerySchema,
  changePasswordSchema,
  forgotPasswordSchema,
  refreshSchema,
  resetPasswordSchema,
  roleCreateSchema,
  roleUpdateSchema,
  signInThrottleListQuerySchema,
} from '@shared/schemas/auth';
import { idParamSchema, largePageListQuerySchema } from '@shared/schemas/common';

import {
  adminAuthController,
  adminManagementController,
} from '../controllers/adminAuth.controller';
import { recordExportController } from '../controllers/recordExport.controller';
import {
  commonErrorResponses,
  csvDownloadResponses,
  errorBodySchema,
  IST_DATE_FILTERS,
  jsonContent,
  PAGED_LIST,
  pagedBodySchema,
  RECORD_EXPORT,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import {
  asyncHandler,
  authenticate,
  authRateLimit,
  optionalAuth,
  requireAllPermissions,
  requirePermission,
  requireRole,
  validate,
} from '../middleware';
import { IDENTIFY } from '../middleware/authRateLimit';
import { csrfProtection } from '../modules/auth/csrf.service';
import { SUPER_ADMIN_ROLE } from '../modules/auth/rbac.service';

const ADMIN_PREFIX = `${API_PREFIX}/admin`;

const guard = [authenticate('ADMIN'), csrfProtection('ADMIN')];

/**
 * Self-service only: who am I, change my password, list or end my sessions. These are the routes an
 * admin who still has to replace their initial password may reach; every other admin route answers
 * 403 PASSWORD_CHANGE_REQUIRED until they do.
 */
const selfService = authenticate('ADMIN', { allowPendingPasswordChange: true });
const selfServiceGuard = [selfService, csrfProtection('ADMIN')];

const unauthorised = { 401: jsonContent(errorBodySchema, 'Not authenticated') };
const forbidden = {
  403: jsonContent(
    errorBodySchema,
    'Missing permission, CSRF token, or a password change is still pending',
  ),
};

const adminUserSchema = registry.register(
  'AdminUser',
  z.object({
    id: z.string(),
    email: z.string().email(),
    name: z.string(),
    phone: z.string().nullable(),
    status: z.string(),
    avatarMediaId: z.string().nullable(),
    mustChangePassword: z.boolean(),
    lastLoginAt: z.string().nullable(),
    createdAt: z.string(),
    roles: z.array(z.object({ id: z.string(), code: z.string(), name: z.string() })),
  }),
);

const tokensSchema = registry.register(
  'AuthTokens',
  z
    .object({
      accessToken: z.string(),
      expiresIn: z.number().int(),
      tokenType: z.literal('Bearer'),
    })
    .openapi({
      description:
        'The refresh token is NEVER in the body — it is set as an httpOnly cookie. Browsers must ' +
        'rely on that cookie; the body field on /refresh exists only for REST Client and tests.',
    }),
);

const adminMeSchema = registry.register(
  'AdminMe',
  z.object({
    user: adminUserSchema,
    roles: z.array(z.string()),
    permissions: z.array(z.string()),
    mustChangePassword: z.boolean(),
  }),
);

const adminSessionSchema = registry.register(
  'AdminSession',
  z.object({
    id: z.string(),
    familyId: z.string(),
    deviceLabel: z
      .string()
      .nullable()
      .describe(
        'The device in words, e.g. "Chrome on Windows": the label the client sent at sign-in, or one ' +
          'read from its User-Agent; null when neither says (UX-77).',
      ),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
    createdAt: z.string().describe('When the session signed in (A-178).'),
    expiresAt: z.string(),
    lastUsedAt: z
      .string()
      .nullable()
      .describe('Its latest renewal; null until it has renewed once (A-178).'),
    isCurrent: z.boolean(),
  }),
);

const roleSchema = registry.register(
  'Role',
  z.object({
    id: z.string(),
    code: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    isSystem: z.boolean(),
    position: z.number().int(),
    isActive: z.boolean(),
    permissionCount: z.number().int(),
    adminCount: z
      .number()
      .int()
      .describe(
        'How many admins hold the role (a deleted admin holds nothing). A role anyone holds cannot ' +
          'be deleted: 409 with `details.holders`, the same number (UX-75).',
      ),
    permissions: z.array(z.string()).optional(),
  }),
);

const auditLogSchema = registry.register(
  'AuditLogEntry',
  z.object({
    id: z.string(),
    actorType: z.string(),
    actorId: z.string().nullable(),
    actorName: z.string().nullable(),
    actorEmail: z.string().nullable(),
    realm: z.string().nullable(),
    action: z.string(),
    entity: z.string(),
    entityId: z.string().nullable(),
    entityLabel: z
      .string()
      .nullable()
      .describe(
        "UX-76 (BC-64): the record's name (a product's name, an order's number, a masked email) " +
          'as it was when the row was written, so a deleted record still reads by name. Null on ' +
          'rows written before it existed and on rows about no one record.',
      ),
    severity: z.string(),
    requestId: z.string().nullable(),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
    meta: z.any().nullable(),
    changes: z.any().nullable(),
    createdAt: z.string(),
  }),
);

const loginResponseSchema = adminMeSchema.extend({ tokens: tokensSchema });

/**
 * A-020 (lead decision D5): what a sign-in answers while this browser or network cools down on the
 * account - the account itself is never locked, and no session ends.
 */
const signInCooldown = {
  429: jsonContent(
    errorBodySchema,
    'SIGN_IN_COOLDOWN: this client is cooling down on the account - `Retry-After` and ' +
      '`details { retryAfterSeconds, until }` say when to try again (`SignInCooldownDetails`). ' +
      'RATE_LIMITED: a request limiter.',
  ),
};

/** A-020 - the throttle, as each credential route's description gives it. */
const THROTTLE_RULES =
  'A-020: every attempt is counted, before it is checked, per account and client (an IPv4 ' +
  'address, or an IPv6 /64). `LOGIN_MAX_ATTEMPTS` (5) failures cool THAT client down for ' +
  '`LOGIN_COOLDOWN_SECONDS` (60): 429 SIGN_IN_COOLDOWN, the right password included; each later ' +
  'cooldown is twice as long, at most `LOGIN_LOCK_MINUTES` (15); failures during one do not ' +
  'extend it; `LOGIN_THROTTLE_DECAY_HOURS` (24) without a failure start afresh, and a success ' +
  'or a new password does at once. Never an account-wide lock, and no session ends.';

/** A-020 (ADM-45): one browser or network's sign-in throttle on an account (`SignInThrottleDto`). */
export const signInThrottleSchema = registry.register(
  'SignInThrottle',
  z.object({
    id: z.string(),
    client: z
      .string()
      .describe('The browser or network: an IPv4 address, or an IPv6 /64 ("2001:db8:1:2::/64").'),
    failures: z
      .number()
      .int()
      .describe('Failed attempts counted since its last cooldown, up to `LOGIN_MAX_ATTEMPTS`.'),
    level: z
      .number()
      .int()
      .describe(
        'Cooldowns served since its last success or `LOGIN_THROTTLE_DECAY_HOURS` without a ' +
          'failure; the next one is `LOGIN_COOLDOWN_SECONDS` doubled this many times.',
      ),
    cooldownUntil: z
      .string()
      .nullable()
      .describe('When its running cooldown ends; null when none is running.'),
    lastFailureAt: z.string().nullable(),
  }),
);

/** A-020 (ADM-45): what clearing an account's sign-in throttles answers. */
export const signInThrottlesClearedSchema = z.object({
  cleared: z.number().int().describe('How many browsers or networks were cooling or counting.'),
});

/** A-020 (ADM-45): how the list and clear routes read, for both realms. */
export const SIGN_IN_THROTTLES_LIST =
  'A-020 (ADM-45): one entry per browser or network that failed to sign in to the account ' +
  '(an IPv4 address, or an IPv6 /64) - the account itself is never locked. Paginated (R5), the ' +
  'latest failure first unless `sort` (lastFailureAt, cooldownUntil, level). An entry idle ' +
  '`LOGIN_THROTTLE_DECAY_HOURS` with no cooldown running is deleted by the hourly retention ' +
  'purge. An unknown account: 404.';
export const SIGN_IN_THROTTLES_CLEAR =
  'A-020 (ADM-45): SUPER_ADMIN only (403 FORBIDDEN, `details.required: ["SUPER_ADMIN"]`); ' +
  'CSRF. Every browser or network cooling down on the account may sign in again at once, and ' +
  'its SIGN_IN_MANY_CLIENTS entry leaves the attention queue. Audited (SIGN_IN_THROTTLE_CLEARED, ' +
  'with the clients). An unknown account: 404. When no admin can sign in at all, the operator ' +
  'runs `npm run auth:clear-lock -- --email <address>` (or `--phone`, `--realm customer`) on ' +
  'the server.';

function path(suffix: string): string {
  return `${ADMIN_PREFIX}${suffix}`;
}

registry.registerPath({
  method: 'post',
  path: path('/auth/login'),
  tags: ['Admin auth'],
  summary: 'Sign in to the admin panel',
  description:
    'Sets cw_adm_at / cw_adm_rt (httpOnly) and cw_adm_csrf (readable) on the /api/v1/admin path. ' +
    'Responses are identical for unknown accounts and wrong passwords, the cooldown included. ' +
    THROTTLE_RULES,
  request: { body: { content: { 'application/json': { schema: adminLoginSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(loginResponseSchema), 'Signed in'),
    ...unauthorised,
    ...commonErrorResponses,
    ...signInCooldown,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/auth/refresh'),
  tags: ['Admin auth'],
  summary: 'Rotate the admin session',
  description:
    'Reads the httpOnly cw_adm_rt cookie. A used token revokes the entire family (401 TOKEN_REUSE). ' +
    'The optional body field is for REST Client/tests only and is rejected in production.',
  request: { body: { content: { 'application/json': { schema: refreshSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(loginResponseSchema), 'Rotated'),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/auth/me'),
  tags: ['Admin auth'],
  summary: 'The signed-in admin, their roles and effective permissions',
  responses: {
    200: jsonContent(successBodySchema(adminMeSchema), 'Current admin'),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/auth/change-password'),
  tags: ['Admin auth'],
  summary: 'Change the signed-in admin’s password',
  description:
    'Open while `mustChangePassword` is set, and clears it. Signs every other device out; this ' +
    'session keeps working. The new password must differ from the current one and can never be ' +
    'the published placeholder (422). A-019: limited per account, and the current password is ' +
    'checked like a sign-in: a wrong one (401 INVALID_CREDENTIALS) counts in the same throttle of ' +
    'the account and this client, and after `LOGIN_MAX_ATTEMPTS` of them this client answers 429 ' +
    'SIGN_IN_COOLDOWN here and at the sign-in form until the cooldown ends - the session itself ' +
    'keeps working (A-020). A new password lifts every cooldown on the account. The new password ' +
    'is written only over the one just proven: of two changes at once one lands and the other ' +
    'answers 401 INVALID_CREDENTIALS on `currentPassword`, not counted as a guess. Unknown body ' +
    'keys: 422.',
  request: { body: { content: { 'application/json': { schema: changePasswordSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(z.object({ changed: z.literal(true) })), 'Changed'),
    ...unauthorised,
    ...commonErrorResponses,
    ...signInCooldown,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/auth/forgot-password'),
  tags: ['Admin auth'],
  summary: 'Email a link to choose a new password',
  description:
    'Always 200 `{ sent: true }`, whether or not the address belongs to an admin. A-019: limited ' +
    'per client and address (trimmed, lower-cased); unknown body keys: 422.',
  request: { body: { content: { 'application/json': { schema: forgotPasswordSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(z.object({ sent: z.literal(true) })), 'Accepted'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/auth/reset-password'),
  tags: ['Admin auth'],
  summary: 'Choose a new password with an emailed reset or invitation token',
  description:
    'Clears any sign-in cooldown on the account (A-020) and `mustChangePassword`, activates an ' +
    'invited account and signs every session out. An unknown, used or expired token: 400 ' +
    'RESET_TOKEN_INVALID. The token is spent before it sets anything, so of two requests with one ' +
    'token at once one lands and the other answers that; an invitee disabled while the invite was ' +
    'being accepted stays disabled, and an account deleted while its link was used gets nothing ' +
    '(400 RESET_TOKEN_INVALID, A-212 class). A-019: limited per client and token; unknown body ' +
    'keys: 422.',
  request: { body: { content: { 'application/json': { schema: resetPasswordSchema } } } },
  responses: {
    200: jsonContent(successBodySchema(z.object({ reset: z.literal(true) })), 'Password reset'),
    400: jsonContent(errorBodySchema, 'RESET_TOKEN_INVALID'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/auth/sessions'),
  tags: ['Admin auth'],
  summary: 'Active sessions for the signed-in admin, paged',
  description:
    'The latest renewed first unless `sort=createdAt` (the sign-in); `includeExpired` keeps the ' +
    'lapsed ones. ' +
    PAGED_LIST +
    ' The default `limit` is 100 and `meta.total` says how many sessions there are (A-115, AG-6).',
  request: { query: adminSessionListQuerySchema },
  responses: {
    200: jsonContent(pagedBodySchema(adminSessionSchema), 'Sessions (paged)'),
    ...unauthorised,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/users'),
  tags: ['Admin management'],
  summary: 'List admin users',
  description: 'Requires `system.user.read`.',
  request: { query: adminUserListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(adminUserSchema)), 'Admin users (paginated)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/roles'),
  tags: ['Admin management'],
  summary: 'List roles, paged',
  description:
    'Requires `system.role.read`. By position, then name, unless `sort` (`code`, `name`, ' +
    '`position`, `createdAt`, `updatedAt`) says otherwise. ' +
    PAGED_LIST +
    ' The default `limit` is 100, so a caller that sends none keeps every role while there are ' +
    'at most 100 (A-115).',
  request: { query: largePageListQuerySchema },
  responses: {
    200: jsonContent(pagedBodySchema(roleSchema), 'Roles (paged)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/roles/{id}'),
  tags: ['Admin management'],
  summary: 'One role with the permission codes it grants',
  description: 'Requires `system.role.read`.',
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(roleSchema), 'Role, `permissions` included'),
    ...unauthorised,
    ...forbidden,
    404: jsonContent(errorBodySchema, 'No such role'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'post',
  path: path('/users/{id}/password'),
  tags: ['Admin management'],
  summary: "Set another admin's password",
  description:
    'Requires `system.user.update` and holding every permission the target holds (so only a ' +
    'SUPER_ADMIN can set a SUPER_ADMIN\u2019s password). Not for your own account \u2014 use ' +
    '/auth/change-password. Ends all of the target\u2019s sessions, lifts every sign-in cooldown ' +
    'on the account (A-020) and requires them to choose a new password at sign-in. The ' +
    'password, the end of the sessions and of every reset or invitation link mailed before it ' +
    'are one write (A-223 class). Audited as CRITICAL.',
  request: {
    params: idParamSchema,
    body: jsonContent(adminPasswordSetSchema, 'The new password (password policy applies)'),
  },
  responses: {
    200: jsonContent(successBodySchema(adminUserSchema), 'Updated admin user'),
    ...unauthorised,
    ...forbidden,
    404: jsonContent(errorBodySchema, 'No such admin user'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/permissions'),
  tags: ['Admin management'],
  summary: 'The permission registry, grouped for the UI',
  description: 'Requires `system.role.read`.',
  responses: {
    200: jsonContent(successBodySchema(z.record(z.any())), 'Permissions by group'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/users/{id}/sign-in-throttles'),
  tags: ['Admin management'],
  summary: 'Where an admin is cooling down after failed sign-ins',
  description: `Requires \`system.user.read\`. ${SIGN_IN_THROTTLES_LIST}`,
  request: { params: idParamSchema, query: signInThrottleListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(signInThrottleSchema)), 'Throttles (paginated)'),
    ...unauthorised,
    ...forbidden,
    404: jsonContent(errorBodySchema, 'No such admin user'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'delete',
  path: path('/users/{id}/sign-in-throttles'),
  tags: ['Admin management'],
  summary: "Clear an admin's sign-in cooldowns (SUPER_ADMIN)",
  description: SIGN_IN_THROTTLES_CLEAR,
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(signInThrottlesClearedSchema), 'Cleared'),
    ...unauthorised,
    ...forbidden,
    404: jsonContent(errorBodySchema, 'No such admin user'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/audit-logs'),
  tags: ['Admin management'],
  summary: 'Search the audit trail',
  description: `Requires \`system.audit.read\`. ${IST_DATE_FILTERS}`,
  request: { query: auditLogQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(auditLogSchema)), 'Audit entries (paginated)'),
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: path('/audit-logs/export'),
  tags: ['Admin management'],
  summary: 'Export the audit trail as CSV',
  description:
    'D7 (A-175), requires `system.audit.read` and `system.audit.export`; the filters of ' +
    '`GET /admin/audit-logs`. Columns: Time (IST), Action, Entity, Entity ID, Severity, Realm, ' +
    'Actor type, Actor ID, Actor name, Actor email, Request ID. A staff actor is named; a ' +
    'customer actor is its id alone. Never the address, the browser, `meta` or the changes: open ' +
    `the row in the trail for those. ${IST_DATE_FILTERS} ${RECORD_EXPORT}`,
  request: { query: auditLogExportQuerySchema },
  responses: {
    ...unauthorised,
    ...forbidden,
    ...commonErrorResponses,
    ...csvDownloadResponses,
  },
});

export const adminRouter: Router = Router();

/* ------------------------------------------------------------ public auth */

// A-019: credential limiters key on the validated, canonical identifier (see customerAuth.routes).
// A-020: per client and account only - one bucket per account from every client would let anyone
// keep the owner out of every browser; the sign-in throttle and its alarm take that place.
adminRouter.post(
  '/auth/login',
  validate({ body: adminLoginSchema }),
  authRateLimit('admin-login', { identify: IDENTIFY.email }),
  asyncHandler(adminAuthController.login),
);

// `/auth/refresh` is deliberately CSRF-exempt: SameSite=Lax already blocks a cross-site POST with
// cookies, the response is unreadable cross-origin, and a replayed token kills the whole family.
adminRouter.post(
  '/auth/refresh',
  authRateLimit('admin-refresh'),
  validate({ body: refreshSchema }),
  asyncHandler(adminAuthController.refresh),
);

adminRouter.post(
  '/auth/logout',
  optionalAuth('ADMIN'),
  csrfProtection('ADMIN'),
  asyncHandler(adminAuthController.logout),
);

adminRouter.post(
  '/auth/forgot-password',
  validate({ body: forgotPasswordSchema }),
  authRateLimit('admin-forgot', { identify: IDENTIFY.email }),
  asyncHandler(adminAuthController.forgotPassword),
);

adminRouter.post(
  '/auth/reset-password',
  validate({ body: resetPasswordSchema }),
  authRateLimit('admin-reset', { identify: IDENTIFY.token }),
  asyncHandler(adminAuthController.resetPassword),
);

/* --------------------------------------------------------- authenticated */

adminRouter.get('/auth/me', selfService, asyncHandler(adminAuthController.me));

adminRouter.post(
  '/auth/logout-all',
  ...selfServiceGuard,
  asyncHandler(adminAuthController.logoutAll),
);

adminRouter.post(
  '/auth/change-password',
  ...selfServiceGuard,
  // A-019: a hijacked session must not be able to guess the current password.
  authRateLimit('admin-change-password', { keyBy: 'principal' }),
  validate({ body: changePasswordSchema }),
  asyncHandler(adminAuthController.changePassword),
);

adminRouter.get(
  '/auth/sessions',
  selfService,
  validate({ query: adminSessionListQuerySchema }),
  asyncHandler(adminAuthController.listSessions),
);

adminRouter.delete(
  '/auth/sessions/:id',
  ...selfServiceGuard,
  validate({ params: idParamSchema }),
  asyncHandler(adminAuthController.revokeSession),
);

/* ------------------------------------------------------ user + role admin */

adminRouter.get(
  '/users',
  authenticate('ADMIN'),
  requirePermission('system.user.read'),
  validate({ query: adminUserListQuerySchema }),
  asyncHandler(adminManagementController.listUsers),
);

adminRouter.post(
  '/users',
  ...guard,
  requirePermission('system.user.create'),
  validate({ body: adminUserCreateSchema }),
  asyncHandler(adminManagementController.createUser),
);

adminRouter.patch(
  '/users/:id',
  ...guard,
  requirePermission('system.user.update'),
  validate({ params: idParamSchema, body: adminUserUpdateSchema }),
  asyncHandler(adminManagementController.updateUser),
);

adminRouter.delete(
  '/users/:id',
  ...guard,
  requirePermission('system.user.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminManagementController.deleteUser),
);

adminRouter.post(
  '/users/:id/roles',
  ...guard,
  requirePermission('system.user.update'),
  requirePermission('system.role.read'),
  validate({ params: idParamSchema, body: assignRolesSchema }),
  asyncHandler(adminManagementController.assignRoles),
);

adminRouter.post(
  '/users/:id/password',
  ...guard,
  requirePermission('system.user.update'),
  validate({ params: idParamSchema, body: adminPasswordSetSchema }),
  asyncHandler(adminManagementController.setPassword),
);

// A-020 (ADM-45): staff see where an admin is cooling down; only a SUPER_ADMIN clears it.
adminRouter.get(
  '/users/:id/sign-in-throttles',
  authenticate('ADMIN'),
  requirePermission('system.user.read'),
  validate({ params: idParamSchema, query: signInThrottleListQuerySchema }),
  asyncHandler(adminManagementController.listSignInThrottles),
);

adminRouter.delete(
  '/users/:id/sign-in-throttles',
  ...guard,
  requireRole(SUPER_ADMIN_ROLE),
  validate({ params: idParamSchema }),
  asyncHandler(adminManagementController.clearSignInThrottles),
);

adminRouter.get(
  '/roles',
  authenticate('ADMIN'),
  requirePermission('system.role.read'),
  validate({ query: largePageListQuerySchema }),
  asyncHandler(adminManagementController.listRoles),
);

adminRouter.get(
  '/roles/:id',
  authenticate('ADMIN'),
  requirePermission('system.role.read'),
  validate({ params: idParamSchema }),
  asyncHandler(adminManagementController.getRole),
);

adminRouter.post(
  '/roles',
  ...guard,
  requirePermission('system.role.create'),
  validate({ body: roleCreateSchema }),
  asyncHandler(adminManagementController.createRole),
);

adminRouter.patch(
  '/roles/:id',
  ...guard,
  requirePermission('system.role.update'),
  validate({ params: idParamSchema, body: roleUpdateSchema }),
  asyncHandler(adminManagementController.updateRole),
);

adminRouter.delete(
  '/roles/:id',
  ...guard,
  requirePermission('system.role.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(adminManagementController.deleteRole),
);

adminRouter.get(
  '/permissions',
  authenticate('ADMIN'),
  requirePermission('system.role.read'),
  asyncHandler(adminManagementController.listPermissions),
);

adminRouter.get(
  '/audit-logs',
  authenticate('ADMIN'),
  requirePermission('system.audit.read'),
  validate({ query: auditLogQuerySchema }),
  asyncHandler(adminManagementController.listAuditLogs),
);

adminRouter.get(
  '/audit-logs/export',
  authenticate('ADMIN'),
  requireAllPermissions(['system.audit.read', 'system.audit.export']),
  authRateLimit('audit-export', { keyBy: 'principal' }),
  validate({ query: auditLogExportQuerySchema }),
  asyncHandler(recordExportController.auditLog),
);
