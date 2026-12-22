import type {
  Address,
  AuditLog,
  Customer,
  CustomerGroup,
  CustomerGroupMember,
  Prisma,
  Wishlist,
} from '@prisma/client';

import type {
  AdminCustomerAddressListQuery,
  AdminCustomerExportQuery,
  AdminCustomerGroupListQuery,
  AdminCustomerListQuery,
  AdminCustomerStatusHistoryQuery,
  AdminCustomerWishlistListQuery,
  CustomerStatusChangeInput,
} from '@shared/schemas/auth';

import { prisma } from '../config/prisma';

import { auditLogRepository } from './auditLog.repository';
import { batchAfter, notDeleted, pageResult, skipTake, type PageResult } from './helpers';
import { refuseVersionMiss } from './versioned';

/**
 * AG-1 - the admin's customer directory. R1: the only place it talks to Prisma.
 *
 * An email or a phone search is a prefix match on its unique index, and the unfiltered list walks
 * `Customer_createdAt_idx` backwards (EXPLAIN in docs/DB_MIGRATION_PLAN.md section 4k). A name
 * search matches anywhere in the name (BC-61): a leading-wildcard LIKE, which no index serves, so it
 * reads the table; the page bounds what it answers (R5), and an index for it is Phase 6's.
 */

type SearchField = 'email' | 'phone' | 'name';

/**
 * What `q` is: an email when it holds an @, a phone when it is only digits, else a part of a name
 * (anywhere in it, BC-61) or the start of an email. Parameterised by Prisma, like every value.
 */
export function customerSearch(q: string | undefined): {
  field: SearchField | null;
  where: Prisma.CustomerWhereInput;
} {
  const value = q?.trim();
  if (!value) return { field: null, where: {} };

  if (value.includes('@')) {
    return { field: 'email', where: { email: { startsWith: value.toLowerCase() } } };
  }

  const digits = value.replace(/[\s()+-]/g, '');
  if (/^[0-9]{2,15}$/.test(digits)) {
    // Stored as typed at sign-up, with or without the country code; ten digits or fewer may be a
    // number without it (even one that itself starts with 91), so both readings are searched.
    return {
      field: 'phone',
      where:
        digits.length > 10 && digits.startsWith('91')
          ? { phone: { startsWith: digits } }
          : { OR: [{ phone: { startsWith: digits } }, { phone: { startsWith: `91${digits}` } }] },
    };
  }

  return {
    field: 'name',
    where: {
      OR: [{ name: { contains: value } }, { email: { startsWith: value.toLowerCase() } }],
    },
  };
}

/**
 * The tiebreak runs in the sort's own direction, so `createdAt DESC, id DESC` is one backward walk
 * of `Customer_createdAt_idx` (which ends in the primary key) instead of a filesort.
 */
function ordering(
  query: AdminCustomerListQuery,
  field: SearchField | null,
): Prisma.CustomerOrderByWithRelationInput[] {
  const [sort, direction] = query.sort
    ? [query.sort, query.order]
    : field
      ? [field, 'asc' as const]
      : ['createdAt' as const, 'desc' as const];
  return [{ [sort]: direction }, { id: direction }];
}

/** The customers the list's filters match; the export (D7) filters the same way. */
function customerWhere(
  query: Pick<AdminCustomerListQuery, 'q' | 'status'>,
): Prisma.CustomerWhereInput {
  return {
    ...customerSearch(query.q).where,
    ...(query.status ? { status: query.status } : {}),
  };
}

/** D7 (A-175): what a customer export reads of each account - what the list shows, nothing else. */
const CUSTOMER_EXPORT_COLUMNS = {
  id: true,
  name: true,
  email: true,
  phone: true,
  status: true,
  emailVerifiedAt: true,
  phoneVerifiedAt: true,
  lastLoginAt: true,
  createdAt: true,
} as const satisfies Prisma.CustomerSelect;

export type CustomerExportRow = Prisma.CustomerGetPayload<{
  select: typeof CUSTOMER_EXPORT_COLUMNS;
}>;

/**
 * BC-45 - how a status change's audit row is told from the customer's other rows: a staff block or
 * unblock is an UPDATE whose changes name `status` (a bare quote before the colon is only ever a
 * key: a value's quotes are escaped in JSON), and the closure is the DELETE of scope
 * ACCOUNT_CLOSED (BC-29).
 */
const STATUS_CHANGED = '"status":';
const ACCOUNT_CLOSED = '"scope":"ACCOUNT_CLOSED"';

export const adminCustomerRepository = {
  async list(query: AdminCustomerListQuery): Promise<PageResult<Customer>> {
    const search = customerSearch(query.q);
    const where = customerWhere(query);

    const [items, total] = await Promise.all([
      prisma.customer.findMany({
        where,
        orderBy: ordering(query, search.field),
        ...skipTake(query),
      }),
      prisma.customer.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  /** D7 (A-175): how many customers the export's filters (the list's) match. */
  countForExport(query: AdminCustomerExportQuery): Promise<number> {
    return prisma.customer.count({ where: customerWhere(query) });
  },

  /** D7 (A-175): one batch of the export, newest first, with only the columns the list shows. */
  exportBatch(
    query: AdminCustomerExportQuery,
    after: string | null,
    take: number,
  ): Promise<CustomerExportRow[]> {
    return prisma.customer.findMany({
      where: customerWhere(query),
      select: CUSTOMER_EXPORT_COLUMNS,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...batchAfter(after, take),
    });
  },

  /** Closed (soft-deleted) accounts included: the admin still sees whose orders they were. */
  findById(id: string): Promise<Customer | null> {
    return prisma.customer.findUnique({ where: { id } });
  },

  /**
   * BC-50 - who these ids are, in one query: the name, email, phone and status the directory shows,
   * closed accounts included (they answer no name or contact). An id no account has is left out.
   */
  findContacts(
    ids: readonly string[],
  ): Promise<Pick<Customer, 'id' | 'name' | 'email' | 'phone' | 'status'>[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.customer.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true, email: true, phone: true, status: true },
    });
  },

  /**
   * BC-45 - the audit rows that record a change of this customer's status, newest first unless
   * asked otherwise; through `AuditLog(entity, entityId)`, so one customer's rows, never the trail.
   */
  async statusChanges(
    id: string,
    query: AdminCustomerStatusHistoryQuery,
  ): Promise<PageResult<AuditLog>> {
    const where: Prisma.AuditLogWhereInput = {
      entity: 'Customer',
      entityId: id,
      OR: [
        { action: 'UPDATE', changesJson: { contains: STATUS_CHANGED } },
        { action: 'DELETE', meta: { contains: ACCOUNT_CLOSED } },
      ],
    };

    const [items, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        orderBy: [{ createdAt: query.order }, { id: query.order }],
        ...skipTake(query),
      }),
      prisma.auditLog.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  /**
   * BC-45 - the addresses the customer has not deleted: the default shipping one first, then the
   * newest (or as `sort` says); through `Address(customerId)`.
   */
  async addresses(id: string, query: AdminCustomerAddressListQuery): Promise<PageResult<Address>> {
    const where: Prisma.AddressWhereInput = { customerId: id, ...notDeleted };
    const orderBy: Prisma.AddressOrderByWithRelationInput[] = query.sort
      ? [{ [query.sort]: query.order }, { id: query.order }]
      : [{ isDefaultShipping: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }];

    const [items, total] = await Promise.all([
      prisma.address.findMany({ where, orderBy, ...skipTake(query) }),
      prisma.address.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  /**
   * BC-45 - the groups the customer belongs to, a deleted group left out: the highest priority
   * first (or as `sort` says); through the membership's `(customerId, groupId)` key. A tie goes to
   * the older group, as pricing breaks it (A-228), so the first active one is the one that prices.
   */
  async groups(
    id: string,
    query: AdminCustomerGroupListQuery,
  ): Promise<PageResult<CustomerGroupMember & { group: CustomerGroup }>> {
    const where: Prisma.CustomerGroupMemberWhereInput = {
      customerId: id,
      group: { ...notDeleted },
    };
    const orderBy: Prisma.CustomerGroupMemberOrderByWithRelationInput[] =
      query.sort === 'assignedAt'
        ? [{ assignedAt: query.order }, { id: query.order }]
        : [
            { group: { priority: query.sort ? query.order : 'desc' } },
            { group: { createdAt: 'asc' } },
            { group: { id: 'asc' } },
          ];

    const [items, total] = await Promise.all([
      prisma.customerGroupMember.findMany({
        where,
        include: { group: true },
        orderBy,
        ...skipTake(query),
      }),
      prisma.customerGroupMember.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  /**
   * BC-45 - the customer's wishlists, a deleted one left out, each with how many items it holds
   * (counted, as the storefront's list counts them): the default first, then the latest changed
   * (or as `sort` says); through `Wishlist(customerId, updatedAt)`.
   */
  async wishlists(
    id: string,
    query: AdminCustomerWishlistListQuery,
  ): Promise<PageResult<Wishlist & { _count: { items: number } }>> {
    const where: Prisma.WishlistWhereInput = { customerId: id, ...notDeleted };
    const orderBy: Prisma.WishlistOrderByWithRelationInput[] = query.sort
      ? [{ [query.sort]: query.order }, { id: query.order }]
      : [{ isDefault: 'desc' }, { updatedAt: 'desc' }, { id: 'desc' }];

    const [items, total] = await Promise.all([
      prisma.wishlist.findMany({
        where,
        include: { _count: { select: { items: true } } },
        orderBy,
        ...skipTake(query),
      }),
      prisma.wishlist.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  /**
   * Version-checked, in one transaction with its consequence and its audit row (S1): blocking
   * revokes every refresh token of the account, and the change commits with the row that records
   * it (who, from what to what, why) or not at all - the customer's status history (BC-45) reads
   * those rows. Answers how many tokens were revoked; null when the account was closed (BC-29)
   * after staff read it, and nothing was written (A-212 class: the closure moves no version, so
   * the compare-and-set also names the status it may not be).
   */
  setStatus(
    id: string,
    input: CustomerStatusChangeInput,
    now: Date,
    audit: (refreshTokensRevoked: number) => Prisma.AuditLogUncheckedCreateInput,
  ): Promise<number | null> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.customer.updateMany({
        where: { id, version: input.version, status: { not: 'CLOSED' }, deletedAt: null },
        data: {
          status: input.status,
          statusReason: input.reason,
          statusChangedAt: now,
          version: { increment: 1 },
        },
      });
      if (count === 0) {
        const current = await tx.customer.findUnique({
          where: { id },
          select: { status: true, deletedAt: true },
        });
        if (current && (current.status === 'CLOSED' || current.deletedAt !== null)) return null;
        return refuseVersionMiss(tx.customer, 'Customer', id, input.version);
      }

      const revoked =
        input.status === 'BLOCKED'
          ? (
              await tx.refreshToken.updateMany({
                where: { principalType: 'CUSTOMER', principalId: id, revokedAt: null },
                data: { revokedAt: now, revokedReason: 'ACCOUNT_BLOCKED' },
              })
            ).count
          : 0;

      await auditLogRepository.create(audit(revoked), tx);
      return revoked;
    });
  },
};
