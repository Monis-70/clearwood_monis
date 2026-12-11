import type { AuditLog, Customer } from '@prisma/client';
import type { Request } from 'express';

import { isCustomerStatus, type CustomerStatus, type PrincipalType } from '@shared/enums';
import type {
  AdminCustomerListQuery,
  AdminCustomerStatusHistoryQuery,
  CustomerStatusChangeInput,
  SignInThrottleListQuery,
} from '@shared/schemas/auth';
import type {
  AdminCustomerDto,
  AdminCustomerStatusChangeDto,
  AdminCustomerSummaryDto,
  SignInThrottleDto,
} from '@shared/types/auth';

import { adminCustomerRepository } from '../../repositories/adminCustomer.repository';
import type { PageResult } from '../../repositories/helpers';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import { auditService } from '../auth/audit.service';
import { signInThrottleService } from '../auth/signInThrottle.service';

/**
 * AG-1 - customers in the admin: find, view, block and unblock.
 *
 * Blocking takes effect at once: the auth guard refuses a BLOCKED account on every call (401
 * ACCOUNT_DISABLED) whatever token it holds, and the refresh tokens are revoked with the change.
 */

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
    const before = await loadOrThrow(id);
    if (before.status === 'CLOSED') {
      throw new AppError(
        409,
        'CUSTOMER_CLOSED',
        'A closed account cannot be blocked or unblocked',
        {
          id,
        },
      );
    }

    // S1: the audit row commits with the change (the status history reads it, BC-45).
    await adminCustomerRepository.setStatus(id, input, new Date(), (refreshTokensRevoked) =>
      auditService.rowFromRequest(req, {
        action: 'UPDATE',
        entity: 'Customer',
        entityId: id,
        severity: input.status === 'BLOCKED' ? 'CRITICAL' : 'NOTICE',
        changes: auditService.diff({ status: before.status }, { status: input.status }),
        meta: { reason: input.reason, refreshTokensRevoked },
      }),
    );

    return toDto(await loadOrThrow(id));
  },
};
