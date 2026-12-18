import type {
  AdminUserStatus,
  AuditAction,
  AuditSeverity,
  AuthRealm,
  CustomerStatus,
  Permission,
  PrincipalType,
} from '../enums';
import type { AddressDto, CartMergeReportDto } from './cart';

/** Auth DTOs — the exact shapes the API returns and both frontends consume. */

export interface PermissionDto {
  id: string;
  code: string;
  name: string;
  group: string;
  description: string | null;
  isDangerous: boolean;
}

export interface RoleDto {
  id: string;
  code: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  position: number;
  isActive: boolean;
  permissionCount: number;
  /**
   * UX-75 - how many admins hold the role (a deleted admin holds nothing). A role held by anyone
   * cannot be deleted: 409 with `details.holders`, the same number.
   */
  adminCount?: number;
  permissions?: string[];
}

export interface AdminUserDto {
  id: string;
  email: string;
  name: string;
  phone: string | null;
  status: AdminUserStatus;
  avatarMediaId: string | null;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  roles: { id: string; code: string; name: string }[];
}

export interface AdminMeDto {
  user: AdminUserDto;
  roles: string[];
  /** Effective union across every assigned role; SUPER_ADMIN receives the full list. */
  permissions: Permission[];
  mustChangePassword: boolean;
}

export interface CustomerDto {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  status: CustomerStatus;
  emailVerified: boolean;
  phoneVerified: boolean;
  marketingOptIn: boolean;
  acceptsWhatsapp: boolean;
  avatarMediaId: string | null;
  referralCode: string | null;
  createdAt: string;
  /**
   * BC-43 - whether the account has a password. False for an account made by a one-time code:
   * offer "Set a password", and close the account by the way that works for it.
   */
  hasPassword: boolean;
}

export interface CustomerMeDto {
  customer: CustomerDto;
}

/** AG-1: one row of the admin's customer directory. A CLOSED account has no name or contact. */
export interface AdminCustomerSummaryDto {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  status: CustomerStatus;
  emailVerified: boolean;
  phoneVerified: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

/**
 * AG-1: one customer as the admin sees them. Their orders are `GET /admin/orders?customerId={id}`;
 * `version` goes back with a status change.
 */
export interface AdminCustomerDto extends AdminCustomerSummaryDto {
  marketingOptIn: boolean;
  acceptsWhatsapp: boolean;
  /**
   * A-020: when the latest sign-in cooldown on this account ends - on ONE browser or network,
   * which may not be the customer's; null when none is running. The account itself is never
   * locked: every other device signs in as usual. Each cooldown is in
   * `GET /admin/customers/{id}/sign-in-throttles`.
   */
  lockedUntil: string | null;
  /** Why an admin last blocked or unblocked the account, and when. */
  statusReason: string | null;
  statusChangedAt: string | null;
  /** When the customer closed the account (status CLOSED, BC-29). */
  closedAt: string | null;
  version: number;
}

/**
 * BC-45: one change of a customer's status (`GET /admin/customers/{id}/status-history`), as the
 * audit row written with it tells it: a staff block or unblock, with the reason they gave, or the
 * customer closing the account (BC-29).
 */
export interface AdminCustomerStatusChangeDto {
  /** The audit row's id. */
  id: string;
  /** The status before; null for a closure recorded before the history existed. */
  from: CustomerStatus | null;
  to: CustomerStatus;
  /** Why staff blocked or unblocked the account; null for a closure. */
  reason: string | null;
  /** ADMIN_USER for staff; CUSTOMER when the customer closed the account. */
  actorType: PrincipalType;
  actorId: string | null;
  /** The staff member's name; null for the customer (a closed account keeps no name). */
  actorName: string | null;
  at: string;
}

/**
 * BC-45: one of a customer's saved addresses as staff read it (`GET /admin/customers/{id}/addresses`):
 * the address book's own fields, without the live delivery check or the edit version. An address
 * the customer deleted is not listed; a closed account has none (BC-29).
 */
export interface AdminCustomerAddressDto extends Omit<AddressDto, 'serviceability' | 'version'> {
  createdAt: string;
  updatedAt: string;
}

/**
 * BC-45: a customer group the customer belongs to (`GET /admin/customers/{id}/groups`). A deleted
 * group is not listed.
 */
export interface AdminCustomerGroupDto {
  /** The group's id. */
  id: string;
  code: string;
  name: string;
  isActive: boolean;
  isDefault: boolean;
  priority: number;
  /** The group's blanket discount in basis points; null for none. */
  discountBp: number | null;
  /** When the customer was added to the group. */
  assignedAt: string;
}

/**
 * BC-45: one of a customer's wishlists (`GET /admin/customers/{id}/wishlists`): its name and how
 * many products it holds - never the items or their prices. A deleted list is not listed.
 */
export interface AdminCustomerWishlistDto {
  id: string;
  name: string;
  isDefault: boolean;
  /** Shared by a link; the link itself is never shown. */
  isPublic: boolean;
  itemCount: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * One signed-in device: a refresh-token family (`id` = `familyId`). For the customer's own list
 * (BC-27): `createdAt` is the sign-in, `lastUsedAt` the session's latest renewal (null until it has
 * renewed once), `expiresAt` when it ends unless it renews again, and ip / userAgent / deviceLabel
 * are from the latest renewal. The admin list still reports the latest renewal as `createdAt` and
 * `lastUsedAt` as null (AUDIT A-178).
 *
 * Ending a session (`DELETE /auth/sessions/{id}`, `POST /auth/sessions/revoke-others`, logout)
 * revokes its refresh token at once, so it can never renew; an access token it already holds stays
 * valid until it expires (`CUSTOMER_ACCESS_TOKEN_TTL` / `ADMIN_ACCESS_TOKEN_TTL`, 15 minutes by
 * default). That is AUDIT A-061, Phase 7.
 */
export interface SessionDto {
  id: string;
  familyId: string;
  deviceLabel: string | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  isCurrent: boolean;
}

/** BC-27: `POST /auth/sessions/revoke-others` - how many other sessions were ended. */
export interface SessionsRevokedDto {
  sessionsRevoked: number;
}

export interface AuditLogDto {
  id: string;
  actorType: PrincipalType;
  actorId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  realm: AuthRealm | null;
  action: AuditAction;
  entity: string;
  entityId: string | null;
  /**
   * UX-76 (BC-64): the record's name (a product's name, an order's number, a masked email) as it
   * was when the row was written, so a deleted record's History still says what it was. Null on
   * rows written before it existed and on rows about no one record.
   */
  entityLabel: string | null;
  severity: AuditSeverity;
  requestId: string | null;
  ip: string | null;
  userAgent: string | null;
  meta: unknown | null;
  changes: unknown | null;
  createdAt: string;
}

/** Returned by every login/refresh. The refresh token itself is NEVER in the body. */
export interface AuthTokensDto {
  accessToken: string;
  expiresIn: number;
  tokenType: 'Bearer';
}

export interface AdminLoginResponse extends AdminMeDto {
  tokens: AuthTokensDto;
}

export interface CustomerLoginResponse extends CustomerMeDto {
  tokens: AuthTokensDto;
  isNewAccount?: boolean;
  /**
   * OTP sign-in only: true when this code was the first proof of anything on the account, so every
   * other session was signed out and the password and any unproven contact detail were removed.
   */
  claimed?: boolean;
}

/**
 * BC-26: what `POST /auth/login`, `POST /auth/register` and `POST /auth/otp/verify` answer. The
 * refresh answer is a `CustomerLoginResponse` without the report.
 */
export interface CustomerSignInResponse extends CustomerLoginResponse {
  /**
   * What became of the guest cart the request's cart cookie named (that cookie is then cleared).
   * Null when no guest cart cookie was sent, or when the merge could not run: the sign-in succeeds
   * either way, and that guest cart stays on its cookie for the next sign-in.
   */
  mergeReport: CartMergeReportDto | null;
}

export interface OtpRequestResponse {
  destination: string;
  channel: string;
  expiresInSeconds: number;
  resendAfterSeconds: number;
  /** Development convenience only — never present when NODE_ENV=production. */
  devCode?: string;
}

/**
 * A-020 (lead decision D5): the `details` of 429 SIGN_IN_COOLDOWN. A sign-in (both realms), a
 * one-time-code sign-in and the password check of change-password and close-account answer it
 * while this browser or network is cooling down on the account - never the account itself, which
 * signs in as usual from anywhere else. `Retry-After` carries the same seconds.
 */
export interface SignInCooldownDetails {
  retryAfterSeconds: number;
  /** When the cooldown ends (ISO 8601). */
  until: string;
}

/**
 * A-020 (ADM-45): one browser or network's sign-in throttle on an account
 * (`GET /admin/users/{id}/sign-in-throttles`, `GET /admin/customers/{id}/sign-in-throttles`).
 */
export interface SignInThrottleDto {
  id: string;
  /** The client: an IPv4 address, or an IPv6 /64 such as `2001:db8:1:2::/64`. */
  client: string;
  /** Failed attempts counted since its last cooldown (up to `LOGIN_MAX_ATTEMPTS`). */
  failures: number;
  /** Cooldowns served since its last success or 24 quiet hours; the next is 2^level minutes. */
  level: number;
  /** When its running cooldown ends; null when none is running. */
  cooldownUntil: string | null;
  lastFailureAt: string | null;
}

/** A-020: `DELETE /admin/{users|customers}/{id}/sign-in-throttles` - how many were cleared. */
export interface SignInThrottlesClearedDto {
  cleared: number;
}
