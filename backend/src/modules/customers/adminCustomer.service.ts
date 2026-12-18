import type { Address, AuditLog, Customer } from '@prisma/client';
import type { Request } from 'express';

import {
  isCustomerStatus,
  type AddressType,
  type AddressUsage,
  type CustomerStatus,
  type PrincipalType,
} from '@shared/enums';
import type {
  AdminCustomerAddressListQuery,
  AdminCustomerGroupListQuery,
  AdminCustomerListQuery,
  AdminCustomerStatusHistoryQuery,
  AdminCustomerWishlistListQuery,
  CustomerStatusChangeInput,
  SignInThrottleListQuery,
} from '@shared/schemas/auth';
import type {
  AdminCustomerAddressDto,
  AdminCustomerDto,
  AdminCustomerGroupDto,
  AdminCustomerStatusChangeDto,
  AdminCustomerSummaryDto,
  AdminCustomerWishlistDto,
  SignInThrottleDto,
} from '@shared/types/auth';

import { adminCustomerRepository } from '../../repositories/adminCustomer.repository';
import type { PageResult } from '../../repositories/helpers';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import { auditService } from '../auth/audit.service';
import { signInThrottleService } from '../auth/signInThrottle.service';
import { maskRecipient } from '../notifications/maskRecipient';

/**
 * AG-1 - customers in the admin: find, view, block and unblock.
 *
 * Blocking takes effect at once: the auth guard refuses a BLOCKED account on every call (401
 * ACCOUNT_DISABLED) whatever token it holds, and the refresh tokens are revoked with the change.
 */

/** UX-76 - a customer in an audit row: their masked email, else their masked phone (A-231). */
function customerLabel(customer: Pick<Customer, 'email' | 'phone'>): string | null {
  const contact = customer.email ?? customer.phone;
  return contact ? maskRecipient(contact) : null;
}

function toSummary(customer: Customer): AdminCustomerSummaryDto {
  return {
    id: customer.id,
    name: customer.name,
    email: customer.email,
    phone: customer.phone,
    status: customer.status as CustomerStatus,
    emailVerified: customer.emailVerifiedAt !== null,
    phoneVerified: customer.phoneVerifiedAt !== null,
    lastLoginAt: customer.lastLoginAt?.toISOString() ?? null,
    createdAt: customer.createdAt.toISOString(),
  };
}

/**
 * A-020: `lockedUntil` is when the latest sign-in cooldown on the account ends - on one browser or
 * network; the account itself is never locked. The legacy column is no longer read.
 */
async function toDto(customer: Customer): Promise<AdminCustomerDto> {
  const cooldownEnd = await signInThrottleService.latestCooldownEnd('CUSTOMER', customer.id);
  return {
    ...toSummary(customer),
    marketingOptIn: customer.marketingOptIn,
    acceptsWhatsapp: customer.acceptsWhatsapp,
    lockedUntil: cooldownEnd?.toISOString() ?? null,
    statusReason: customer.statusReason,
    statusChangedAt: customer.statusChangedAt?.toISOString() ?? null,
    closedAt: customer.status === 'CLOSED' ? (customer.deletedAt?.toISOString() ?? null) : null,
    version: customer.version,
  };
}

async function loadOrThrow(id: string): Promise<Customer> {
  const customer = await adminCustomerRepository.findById(id);
  if (!customer) throw AppError.notFound('Customer not found', { id });
  return customer;
}

const changesColumn = jsonColumn<{
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}>(undefined, 'AuditLog.changesJson');
const metaColumn = jsonColumn<Record<string, unknown>>(undefined, 'AuditLog.meta');

/**
 * BC-45 - one status change as its audit row tells it: a staff block or unblock names the status
 * before and after and the reason in `meta`; a closure (BC-29) goes to CLOSED, and names the
 * status before since the history exists.
 */
function toStatusChange(row: AuditLog): AdminCustomerStatusChangeDto {
  const changes = changesColumn.parseOrNull(row.changesJson);
  const reason = metaColumn.parseOrNull(row.meta)?.reason;
  const from = changes?.before?.status;
  return {
    id: row.id,
    from: isCustomerStatus(from) ? from : null,
    to: row.action === 'DELETE' ? 'CLOSED' : (changes?.after?.status as CustomerStatus),
    reason: typeof reason === 'string' ? reason : null,
    actorType: row.actorType as PrincipalType,
    actorId: row.actorId,
    actorName: row.actorName,
    at: row.createdAt.toISOString(),
  };
}

/** BC-45 - an address as staff read it: the book's fields, no delivery check, no edit version. */
function toAddress(row: Address): AdminCustomerAddressDto {
  return {
    id: row.id,
    label: row.label,
    type: row.type as AddressType,
    usage: row.usage as AddressUsage,
    fullName: row.fullName,
    phone: row.phone,
    altPhone: row.altPhone,
    line1: row.line1,
    line2: row.line2,
    landmark: row.landmark,
    city: row.city,
    state: row.state,
    stateCode: row.stateCode,
    pincode: row.pincode,
    country: row.country,
    isDefaultShipping: row.isDefaultShipping,
    isDefaultBilling: row.isDefaultBilling,
    deliveryInstructions: row.deliveryInstructions,
    isVerified: row.isVerified,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

type Membership = Awaited<ReturnType<typeof adminCustomerRepository.groups>>['items'][number];

function toGroup({ group, assignedAt }: Membership): AdminCustomerGroupDto {
  return {
    id: group.id,
    code: group.code,
    name: group.name,
    isActive: group.isActive,
    isDefault: group.isDefault,
    priority: group.priority,
    discountBp: group.discountBp,
    assignedAt: assignedAt.toISOString(),
  };
}

type CountedWishlist = Awaited<
  ReturnType<typeof adminCustomerRepository.wishlists>
>['items'][number];

/** BC-45 - a wishlist's name and how many products it holds: never the items or their prices. */
function toWishlist(row: CountedWishlist): AdminCustomerWishlistDto {
  return {
    id: row.id,
    name: row.name,
    isDefault: row.isDefault,
    isPublic: row.isPublic,
    itemCount: row._count.items,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const adminCustomerService = {
  async list(query: AdminCustomerListQuery): Promise<PageResult<AdminCustomerSummaryDto>> {
    const page = await adminCustomerRepository.list(query);
    return { ...page, items: page.items.map(toSummary) };
  },

  async get(id: string): Promise<AdminCustomerDto> {
    return toDto(await loadOrThrow(id));
  },

  /** BC-45: every change of the customer's status, newest first, paged (R5). */
  async statusHistory(
    id: string,
    query: AdminCustomerStatusHistoryQuery,
  ): Promise<PageResult<AdminCustomerStatusChangeDto>> {
    await loadOrThrow(id);
    const page = await adminCustomerRepository.statusChanges(id, query);
    return { ...page, items: page.items.map(toStatusChange) };
  },

  /** BC-45: the customer's saved addresses (a closed account has none), paged (R5). */
  async addresses(
    id: string,
    query: AdminCustomerAddressListQuery,
  ): Promise<PageResult<AdminCustomerAddressDto>> {
    await loadOrThrow(id);
    const page = await adminCustomerRepository.addresses(id, query);
    return { ...page, items: page.items.map(toAddress) };
  },

  /** BC-45: the customer groups the customer belongs to, paged (R5). */
  async groups(
    id: string,
    query: AdminCustomerGroupListQuery,
  ): Promise<PageResult<AdminCustomerGroupDto>> {
    await loadOrThrow(id);
    const page = await adminCustomerRepository.groups(id, query);
    return { ...page, items: page.items.map(toGroup) };
  },

  /** BC-45: the customer's wishlists, names and counts only (a closed account has none). */
  async wishlists(
    id: string,
    query: AdminCustomerWishlistListQuery,
  ): Promise<PageResult<AdminCustomerWishlistDto>> {
    await loadOrThrow(id);
    const page = await adminCustomerRepository.wishlists(id, query);
    return { ...page, items: page.items.map(toWishlist) };
  },

  /** A-020 (ADM-45): the customer's sign-in throttles, one per browser or network. */
  async signInThrottles(
    id: string,
    query: SignInThrottleListQuery,
  ): Promise<PageResult<SignInThrottleDto>> {
    await loadOrThrow(id);
    return signInThrottleService.list('CUSTOMER', id, query);
  },

  /**
   * A-020 (ADM-45): a SUPER_ADMIN (the route's guard) clears them, the many-clients alarm with
   * them. Audited.
   */
  async clearSignInThrottles(req: Request, id: string): Promise<number> {
    await loadOrThrow(id);
    return signInThrottleService.clearByStaff(req, 'CUSTOMER', id);
  },

  async setStatus(
    req: Request,
    id: string,
    input: CustomerStatusChangeInput,
  ): Promise<AdminCustomerDto> {
    const closed = () =>
      new AppError(409, 'CUSTOMER_CLOSED', 'A closed account cannot be blocked or unblocked', {
        id,
      });
    const before = await loadOrThrow(id);
    if (before.status === 'CLOSED') throw closed();

    // S1: the audit row commits with the change (the status history reads it, BC-45); a closure
    // that landed after the read above wins (A-212 class).
    const written = await adminCustomerRepository.setStatus(
      id,
      input,
      new Date(),
      (refreshTokensRevoked) =>
        auditService.rowFromRequest(req, {
          action: 'UPDATE',
          entity: 'Customer',
          entityId: id,
          // UX-76: the customer as the audit log shows people (A-231).
          entityLabel: customerLabel(before),
          severity: input.status === 'BLOCKED' ? 'CRITICAL' : 'NOTICE',
          changes: auditService.diff({ status: before.status }, { status: input.status }),
          meta: { reason: input.reason, refreshTokensRevoked },
        }),
    );
    if (written === null) throw closed();

    return toDto(await loadOrThrow(id));
  },
};
