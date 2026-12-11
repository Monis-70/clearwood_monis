import type { Prisma } from '@prisma/client';

import type { AdminReturnListQuery } from '@shared/schemas/fulfilment';

import { prisma } from '../config/prisma';

import { orderBy, pageResult, skipTake, type PageResult } from './helpers';

/** R1 — the returns side of Prompt 9B reaches Prisma only through this file. */

const withDetail = {
  items: true,
  // BC-65 sibling - what the admin's `ReturnRequestDto` names beside the return's own columns: its
  // parcels oldest first (the latest is `shipmentId`), and its order's number.
  shipments: { orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }] },
  order: { select: { orderNumber: true } },
} satisfies Prisma.ReturnRequestInclude;

export type ReturnWithDetail = Prisma.ReturnRequestGetPayload<{ include: typeof withDetail }>;

const RETURN_SORTABLE = ['createdAt', 'returnNumber', 'requestedAmountPaise'] as const;

/** A return in one of these is over: nothing more will come back through it. */
const CLOSED_STATUSES = ['REJECTED', 'CANCELLED', 'COMPLETED'];

export const returnRepository = {
  findById(id: string): Promise<ReturnWithDetail | null> {
    return prisma.returnRequest.findUnique({ where: { id }, include: withDetail });
  },

  findByNumber(returnNumber: string): Promise<ReturnWithDetail | null> {
    return prisma.returnRequest.findUnique({ where: { returnNumber }, include: withDetail });
  },

  listForOrder(orderId: string): Promise<ReturnWithDetail[]> {
    return prisma.returnRequest.findMany({
      where: { orderId },
      include: withDetail,
      orderBy: { createdAt: 'desc' },
    });
  },

  listForCustomer(customerId: string, query: { page: number; limit: number }) {
    return prisma.returnRequest.findMany({
      where: { customerId },
      include: withDetail,
      orderBy: { createdAt: 'desc' },
      ...skipTake(query),
    });
  },

  create(
    data: Prisma.ReturnRequestCreateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<ReturnWithDetail> {
    return tx.returnRequest.create({ data, include: withDetail }) as Promise<ReturnWithDetail>;
  },

  update(
    id: string,
    data: Prisma.ReturnRequestUpdateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<ReturnWithDetail> {
    return tx.returnRequest.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      include: withDetail,
    }) as Promise<ReturnWithDetail>;
  },

  /**
   * A-041 - the one status write of a return: a compare-and-set on the status the move was decided
   * from, in the caller's transaction, so two admins cannot both approve, or approve and reject,
   * one return. False when it had moved on: nothing was written.
   */
  async transitionStatus(
    id: string,
    fromStatus: string,
    data: Prisma.ReturnRequestUpdateManyMutationInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.returnRequest.updateMany({
      where: { id, status: fromStatus },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * A-017 — the completion claim: INSPECTED becomes COMPLETING for exactly one caller. A COMPLETING
   * return untouched since `staleBefore` belonged to a request that died, and may be taken over;
   * every step after the claim is idempotent, so finishing its work again is safe.
   */
  async claimCompletion(
    id: string,
    staleBefore: Date,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.returnRequest.updateMany({
      where: {
        id,
        OR: [{ status: 'INSPECTED' }, { status: 'COMPLETING', updatedAt: { lt: staleBefore } }],
      },
      data: { status: 'COMPLETING', updatedAt: new Date(), version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * S1 - how the order's returns stand, as the caller's transaction (holding the order lock) reads
   * them: how many are still open, and how many were completed.
   */
  async outcomesIn(
    tx: Prisma.TransactionClient,
    orderId: string,
  ): Promise<{ open: number; completed: number }> {
    const rows = await tx.returnRequest.groupBy({
      by: ['status'],
      where: { orderId },
      _count: { _all: true },
    });
    const count = (statuses: string[]) =>
      rows
        .filter((row) => statuses.includes(row.status))
        .reduce((total, row) => total + row._count._all, 0);

    return {
      open: rows.reduce((total, row) => total + row._count._all, 0) - count(CLOSED_STATUSES),
      completed: count(['COMPLETED']),
    };
  },

  /**
   * The order's returns still open, oldest first (in the order they were raised), with what each
   * line asked for, was approved and arrived (`unitsHeld` decides which one it holds). Read in the
   * caller's transaction, under the order's lock, by what must not contradict them: the order's
   * status set by hand (A-048) and the price of a return raised after them (A-186).
   */
  openForOrder(orderId: string, db: Prisma.TransactionClient = prisma) {
    return db.returnRequest.findMany({
      where: { orderId, status: { notIn: CLOSED_STATUSES } },
      orderBy: [{ createdAt: 'asc' }, { returnNumber: 'asc' }],
      select: {
        id: true,
        returnNumber: true,
        status: true,
        resolution: true,
        items: {
          select: { orderItemId: true, qtyRequested: true, qtyApproved: true, qtyReceived: true },
        },
      },
    });
  },

  /** A-043 - the refunds the order's returns raised: their units came back to us. */
  async refundIdsForOrder(orderId: string, tx: Prisma.TransactionClient): Promise<string[]> {
    const rows = await tx.returnRequest.findMany({
      where: { orderId, refundId: { not: null } },
      select: { refundId: true },
    });
    return rows.flatMap((row) => (row.refundId ? [row.refundId] : []));
  },

  /** The status a return has now, as the caller's transaction reads it. */
  async statusOf(id: string, tx: Prisma.TransactionClient = prisma): Promise<string | null> {
    const row = await tx.returnRequest.findUnique({ where: { id }, select: { status: true } });
    return row?.status ?? null;
  },

  /**
   * D2 - who collects the goods and when, written only while the return is still in one of
   * `statuses`: false when it had moved on (closed, or its completion claimed), nothing written.
   */
  async updatePickup(
    id: string,
    statuses: readonly string[],
    data: { pickupBy?: string | null; pickupAt?: Date | null },
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.returnRequest.updateMany({
      where: { id, status: { in: [...statuses] } },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  },

  updateItem(
    id: string,
    data: Prisma.ReturnItemUpdateInput,
    tx: Prisma.TransactionClient = prisma,
  ) {
    return tx.returnItem.update({ where: { id }, data });
  },

  /**
   * A-081 - what the order's returns hold of each line (`unitsHeld` decides from the status), and
   * the refund each raised, read in the caller's transaction (under the order lock).
   */
  unitsForOrder(orderId: string, db: Prisma.TransactionClient = prisma) {
    return db.returnRequest.findMany({
      where: { orderId },
      select: {
        returnNumber: true,
        status: true,
        refundId: true,
        items: {
          select: { orderItemId: true, qtyRequested: true, qtyApproved: true, qtyReceived: true },
        },
      },
    });
  },

  async listForAdmin(query: AdminReturnListQuery): Promise<PageResult<ReturnWithDetail>> {
    const where: Prisma.ReturnRequestWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.reason ? { reason: query.reason } : {}),
      ...(query.orderNumber ? { order: { orderNumber: { contains: query.orderNumber } } } : {}),
      ...(query.q
        ? {
            OR: [
              { returnNumber: { contains: query.q } },
              { order: { orderNumber: { contains: query.q } } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.returnRequest.findMany({
        where,
        include: withDetail,
        orderBy: orderBy(query.sort, query.order, RETURN_SORTABLE, [{ createdAt: 'desc' }]),
        ...skipTake(query),
      }),
      prisma.returnRequest.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  async countsByStatus(): Promise<{ status: string; count: number }[]> {
    const rows = await prisma.returnRequest.groupBy({ by: ['status'], _count: { _all: true } });
    return rows.map((row) => ({ status: row.status, count: row._count._all }));
  },

  /**
   * The Part C sweep (class 4, A-165's class) - completed returns with a line inspected resellable
   * and asked back in stock whose units did not all go back on sale (its stock change failed at the
   * completion): what the reconciliation run finishes. A made-to-order line has no stock to put
   * back. Oldest first, a bounded batch.
   */
  restockDue(limit = 100): Promise<{ returnNumber: string }[]> {
    return prisma.returnRequest.findMany({
      where: {
        status: 'COMPLETED',
        items: {
          some: {
            condition: 'RESELLABLE',
            restockRequested: true,
            qtyRestocked: { lt: prisma.returnItem.fields.qtyReceived },
            orderItem: { variantId: { not: null } },
          },
        },
      },
      select: { returnNumber: true },
      orderBy: [{ completedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  },
};
