import { z } from 'zod';

import {
  ADMIN_ROLE_CODES,
  ADMIN_USER_STATUSES,
  AUDIT_ACTIONS,
  AUDIT_SEVERITIES,
  AUTH_REALMS,
  CUSTOMER_STATUSES,
  OTP_CHANNELS,
  OTP_PURPOSES,
  PERMISSION_CODES,
  PRINCIPAL_TYPES,
} from '../enums';
import { istRangeEndSchema, istRangeStartSchema } from '../time';

import { booleanQuerySchema, idSchema, largePageListQuerySchema, listQuerySchema } from './common';

/**
 * Single source of truth for auth validation: the backend validates with these, OpenAPI is
 * generated from them, and both frontends infer their types from them. Never redefine them.
 */

/* ------------------------------------------------------------ enum schemas */

export const authRealmSchema = z.enum(AUTH_REALMS);
export const principalTypeSchema = z.enum(PRINCIPAL_TYPES);
export const adminRoleCodeSchema = z.enum(ADMIN_ROLE_CODES);
export const adminUserStatusSchema = z.enum(ADMIN_USER_STATUSES);
export const customerStatusSchema = z.enum(CUSTOMER_STATUSES);
export const otpPurposeSchema = z.enum(OTP_PURPOSES);
export const otpChannelSchema = z.enum(OTP_CHANNELS);
export const auditActionSchema = z.enum(AUDIT_ACTIONS);
export const auditSeveritySchema = z.enum(AUDIT_SEVERITIES);
export const permissionSchema = z.enum(PERMISSION_CODES);

/* ------------------------------------------------------------- primitives */

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 200;

/** At most 191 characters, as every email column (`Customer.email`, `AdminUser.email`, ...). */
export const emailSchema = z.string().trim().toLowerCase().email().max(191);

/** Indian mobile numbers, stored in E.164 without the `+` (e.g. 919999999999). */
export const phoneSchema = z
  .string()
  .trim()
  .transform((value) => value.replace(/[\s()-]/g, '').replace(/^\+/, ''))
  .pipe(z.string().regex(/^[1-9][0-9]{7,14}$/, 'invalid phone number'));

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH);

export const otpCodeSchema = z
  .string()
  .trim()
  .regex(/^[0-9]{4,8}$/, 'invalid code');

/** Opaque, high-entropy token from a reset/verify email. */
export const opaqueTokenSchema = z
  .string()
  .trim()
  .min(20)
  .max(200)
  .regex(/^[A-Za-z0-9_-]+$/);

export const displayNameSchema = z.string().trim().min(2).max(120);

/** A seeded or custom role code; whether it exists, is active and may be granted is the service's call. */
export const roleCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .min(3)
  .max(40)
  .regex(/^[A-Z][A-Z0-9_]*$/, 'code must be UPPER_SNAKE_CASE');

/* ----------------------------------------------------------- admin realm */

/**
 * A-019 - every credential schema is `.strict()`: an unknown key is refused (422) rather than
 * stripped, so a decoy field can never steer anything keyed on the body.
 */
export const adminLoginSchema = z
  .object({
    email: emailSchema,
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    deviceLabel: z.string().trim().max(80).optional(),
  })
  .strict();
export type AdminLoginInput = z.infer<typeof adminLoginSchema>;

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    newPassword: passwordSchema,
  })
  .strict();
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/** BC-29: what a customer types to confirm closing their account (any case, spaces trimmed). */
export const ACCOUNT_CLOSE_CONFIRMATION = 'CLOSE MY ACCOUNT';

/**
 * BC-29: closing an account needs the typed confirmation and re-authentication - the password,
 * or a fresh one-time code (purpose `ACCOUNT_CLOSE`) with the account's own email or phone it was
 * sent to. Never both.
 */
export const closeAccountSchema = z
  .object({
    confirm: z
      .string()
      .trim()
      .max(40)
      .refine((value) => value.toUpperCase() === ACCOUNT_CLOSE_CONFIRMATION, {
        message: `Type ${ACCOUNT_CLOSE_CONFIRMATION} to confirm`,
      }),
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH).optional(),
    destination: z.string().trim().min(3).max(200).optional(),
    code: otpCodeSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.password === undefined && value.code === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['password'],
        message: 'Give your password, or a one-time code',
      });
    }
    if (value.password !== undefined && value.code !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['code'],
        message: 'Give your password or a one-time code, not both',
      });
    }
    if (value.code !== undefined && value.destination === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['destination'],
        message: 'Say which email address or phone number the code was sent to',
      });
    }
  });
export type CloseAccountInput = z.infer<typeof closeAccountSchema>;

/**
 * AG-1: the admin's customer directory, paginated (R5). `q` is the email from its start when it
 * holds an @, the phone from its start when it is digits (with or without 91), else any part of the
 * name (BC-61) or the start of the email. Results follow that field unless `sort` says otherwise;
 * with no `q`, newest first.
 */
export const adminCustomerListQuerySchema = listQuerySchema.extend({
  q: z.string().trim().min(2).max(120).optional(),
  status: z.enum(CUSTOMER_STATUSES).optional(),
  sort: z.enum(['createdAt', 'name', 'email', 'phone']).optional(),
});
export type AdminCustomerListQuery = z.infer<typeof adminCustomerListQuerySchema>;

/**
 * D7 (A-175): the customer export - the list's filters, unpaged: every customer they match, newest
 * first, refused above RECORD_EXPORT_MAX_ROWS (422 EXPORT_TOO_LARGE, `details { cap, matched }`).
 */
export const adminCustomerExportQuerySchema = adminCustomerListQuerySchema.omit({
  page: true,
  limit: true,
  sort: true,
  order: true,
});
export type AdminCustomerExportQuery = z.infer<typeof adminCustomerExportQuerySchema>;

/** AG-1: block or unblock. `version` is the one last read; a stale one is 409 STALE_RESOURCE. */
export const customerStatusChangeSchema = z
  .object({
    status: z.enum(['ACTIVE', 'BLOCKED']),
    reason: z.string().trim().min(3).max(500),
    version: z.number().int().min(0),
  })
  .strict();
export type CustomerStatusChangeInput = z.infer<typeof customerStatusChangeSchema>;

/**
 * BC-45: a customer's status history in the admin (`GET /admin/customers/{id}/status-history`),
 * paginated (R5), newest first unless `order` says otherwise.
 */
export const adminCustomerStatusHistoryQuerySchema = listQuerySchema.extend({
  sort: z.enum(['createdAt']).optional(),
});
export type AdminCustomerStatusHistoryQuery = z.infer<typeof adminCustomerStatusHistoryQuerySchema>;

/**
 * BC-45: a customer's saved addresses in the admin (`GET /admin/customers/{id}/addresses`),
 * paginated (R5): the default shipping address first, then the newest, unless `sort` says otherwise.
 */
export const adminCustomerAddressListQuerySchema = listQuerySchema.extend({
  sort: z.enum(['createdAt', 'updatedAt']).optional(),
});
export type AdminCustomerAddressListQuery = z.infer<typeof adminCustomerAddressListQuerySchema>;

/**
 * BC-45: the customer groups a customer belongs to (`GET /admin/customers/{id}/groups`), paginated
 * (R5): the highest priority first unless `sort` says otherwise.
 */
export const adminCustomerGroupListQuerySchema = listQuerySchema.extend({
  sort: z.enum(['priority', 'assignedAt']).optional(),
});
export type AdminCustomerGroupListQuery = z.infer<typeof adminCustomerGroupListQuerySchema>;

/**
 * BC-45: a customer's wishlists (`GET /admin/customers/{id}/wishlists`), paginated (R5): the
 * default list first, then the latest changed, unless `sort` says otherwise.
 */
export const adminCustomerWishlistListQuerySchema = listQuerySchema.extend({
  sort: z.enum(['createdAt', 'updatedAt', 'name']).optional(),
});
export type AdminCustomerWishlistListQuery = z.infer<typeof adminCustomerWishlistListQuerySchema>;

export const forgotPasswordSchema = z.object({ email: emailSchema }).strict();
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;

export const resetPasswordSchema = z
  .object({
    token: opaqueTokenSchema,
    newPassword: passwordSchema,
  })
  .strict();
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

/**
 * Browsers must use the httpOnly refresh cookie. The optional body field exists only for REST
 * Client / automated tests and is rejected outright in production.
 */
export const refreshSchema = z
  .object({
    refreshToken: z.string().trim().min(20).max(200).optional(),
  })
  .strict();
export type RefreshInput = z.infer<typeof refreshSchema>;

/* ------------------------------------------------ admin user + role admin */

export const adminUserCreateSchema = z.object({
  email: emailSchema,
  name: displayNameSchema,
  phone: phoneSchema.optional(),
  /** Omitted => the user is INVITED and receives a set-password link. */
  password: passwordSchema.optional(),
  roleCodes: z.array(roleCodeSchema).min(1),
});
export type AdminUserCreateInput = z.infer<typeof adminUserCreateSchema>;

export const adminUserUpdateSchema = z
  .object({
    name: displayNameSchema.optional(),
    phone: phoneSchema.nullish(),
    status: adminUserStatusSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'nothing to update');
export type AdminUserUpdateInput = z.infer<typeof adminUserUpdateSchema>;

export const adminUserListQuerySchema = listQuerySchema.extend({
  status: adminUserStatusSchema.optional(),
  search: z.string().trim().max(120).optional(),
});
export type AdminUserListQuery = z.infer<typeof adminUserListQuerySchema>;

export const assignRolesSchema = z.object({ roleCodes: z.array(roleCodeSchema).min(1) });
export type AssignRolesInput = z.infer<typeof assignRolesSchema>;

/** Another admin's password, set by someone allowed to manage them; they must change it at sign-in. */
export const adminPasswordSetSchema = z.object({ newPassword: passwordSchema });
export type AdminPasswordSetInput = z.infer<typeof adminPasswordSetSchema>;

export const roleCreateSchema = z.object({
  code: roleCodeSchema,
  name: displayNameSchema,
  description: z.string().trim().max(400).optional(),
  position: z.number().int().min(0).max(999).optional(),
  permissions: z.array(permissionSchema).default([]),
});
export type RoleCreateInput = z.infer<typeof roleCreateSchema>;

export const roleUpdateSchema = z
  .object({
    name: displayNameSchema.optional(),
    description: z.string().trim().max(400).nullish(),
    position: z.number().int().min(0).max(999).optional(),
    isActive: z.boolean().optional(),
    permissions: z.array(permissionSchema).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'nothing to update');
export type RoleUpdateInput = z.infer<typeof roleUpdateSchema>;

/* ----------------------------------------------------------- audit search */

export const auditLogQuerySchema = listQuerySchema.extend({
  actorId: idSchema.optional(),
  actorType: principalTypeSchema.optional(),
  action: auditActionSchema.optional(),
  entity: z.string().trim().max(80).optional(),
  entityId: idSchema.optional(),
  severity: auditSeveritySchema.optional(),
  realm: authRealmSchema.optional(),
  /** Written from 00:00 IST on a `YYYY-MM-DD` day, or an instant; `to` keeps its whole IST day. */
  from: istRangeStartSchema.optional(),
  to: istRangeEndSchema.optional(),
});
export type AuditLogQuery = z.infer<typeof auditLogQuerySchema>;

/**
 * D7 (A-175): the audit-log export - the trail's filters, unpaged: every row they match, newest
 * first, refused above RECORD_EXPORT_MAX_ROWS (422 EXPORT_TOO_LARGE, `details { cap, matched }`).
 */
export const auditLogExportQuerySchema = auditLogQuerySchema.omit({
  page: true,
  limit: true,
  sort: true,
  order: true,
});
export type AuditLogExportQuery = z.infer<typeof auditLogExportQuerySchema>;

/* -------------------------------------------------------- customer realm */

export const customerRegisterSchema = z
  .object({
    name: displayNameSchema,
    email: emailSchema.optional(),
    phone: phoneSchema.optional(),
    password: passwordSchema.optional(),
    marketingOptIn: z.boolean().default(false),
    acceptsWhatsapp: z.boolean().default(true),
  })
  .strict()
  .refine((value) => Boolean(value.email ?? value.phone), {
    message: 'an email address or a phone number is required',
    path: ['email'],
  })
  .refine((value) => !value.password || Boolean(value.email), {
    message: 'a password login needs an email address',
    path: ['password'],
  });
export type CustomerRegisterInput = z.infer<typeof customerRegisterSchema>;

/** Email or phone — the service resolves which. */
export const customerLoginSchema = z
  .object({
    identifier: z.string().trim().min(3).max(200),
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    deviceLabel: z.string().trim().max(80).optional(),
  })
  .strict();
export type CustomerLoginInput = z.infer<typeof customerLoginSchema>;

export const otpRequestSchema = z
  .object({
    email: emailSchema.optional(),
    phone: phoneSchema.optional(),
    purpose: otpPurposeSchema.default('LOGIN'),
    channel: otpChannelSchema.optional(),
  })
  .strict()
  .refine((value) => Boolean(value.email ?? value.phone), {
    message: 'an email address or a phone number is required',
    path: ['phone'],
  });
export type OtpRequestInput = z.infer<typeof otpRequestSchema>;

export const otpVerifySchema = z
  .object({
    destination: z.string().trim().min(3).max(200),
    code: otpCodeSchema,
    purpose: otpPurposeSchema.default('LOGIN'),
    name: displayNameSchema.optional(),
    deviceLabel: z.string().trim().max(80).optional(),
  })
  .strict();
export type OtpVerifyInput = z.infer<typeof otpVerifySchema>;

export const customerProfileUpdateSchema = z
  .object({
    name: displayNameSchema.optional(),
    email: emailSchema.optional(),
    phone: phoneSchema.optional(),
    /** A `CONTACT_CHANGE` code sent to a NEW email; an unchanged email needs none. */
    emailCode: otpCodeSchema.optional(),
    /** A `CONTACT_CHANGE` code sent to a NEW phone number; an unchanged one needs none. */
    phoneCode: otpCodeSchema.optional(),
    marketingOptIn: z.boolean().optional(),
    acceptsWhatsapp: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'nothing to update');
export type CustomerProfileUpdateInput = z.infer<typeof customerProfileUpdateSchema>;

/**
 * BC-76: the customer's change-password. An account without a password (`hasPassword: false`, made
 * by a one-time code) sets its first one with `newPassword` alone, and a `currentPassword` sent for
 * it is ignored; an account with a password must give it - without one the answer is the same 401
 * INVALID_CREDENTIALS on `currentPassword` as a wrong one. The admin's form keeps
 * `changePasswordSchema`: staff accounts always have a password.
 */
export const customerChangePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH).optional(),
    newPassword: passwordSchema,
  })
  .strict();
export type CustomerChangePasswordInput = z.infer<typeof customerChangePasswordSchema>;

export const customerForgotPasswordSchema = z.object({ email: emailSchema }).strict();

export const emailVerifyRequestSchema = z.object({ email: emailSchema.optional() });
export const emailVerifySchema = z.object({ token: opaqueTokenSchema }).strict();

export const sessionListQuerySchema = z.object({
  includeExpired: booleanQuerySchema.default(false),
});
export type SessionListQuery = z.infer<typeof sessionListQuerySchema>;

/**
 * BC-27: the customer's own sessions, paginated (R5). Sorted by the latest renewal
 * (`lastUsedAt`, a session that never renewed counts from its sign-in) unless `sort=createdAt`.
 */
export const customerSessionListQuerySchema = listQuerySchema.extend({
  sort: z.enum(['lastUsedAt', 'createdAt']).optional(),
  includeExpired: booleanQuerySchema.default(false),
});
export type CustomerSessionListQuery = z.infer<typeof customerSessionListQuerySchema>;

/**
 * A-115 (AG-6): the signed-in admin's own sessions, paginated (R5) as the customer's are: the
 * latest renewed first unless `sort=createdAt`. The default page is the largest, so a caller that
 * sends no `limit` keeps the whole list while there are at most 100.
 */
export const adminSessionListQuerySchema = largePageListQuerySchema.extend({
  sort: z.enum(['lastUsedAt', 'createdAt']).optional(),
  includeExpired: booleanQuerySchema.default(false),
});
export type AdminSessionListQuery = z.infer<typeof adminSessionListQuerySchema>;

/**
 * A-020 (ADM-45): an account's sign-in throttles, one per browser or network, paginated (R5).
 * The latest failure first unless `sort` says otherwise.
 */
export const signInThrottleListQuerySchema = listQuerySchema.extend({
  sort: z.enum(['lastFailureAt', 'cooldownUntil', 'level']).optional(),
});
export type SignInThrottleListQuery = z.infer<typeof signInThrottleListQuerySchema>;
