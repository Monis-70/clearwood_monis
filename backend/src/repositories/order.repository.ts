import { Prisma } from '@prisma/client';

import type { AdminOrderListQuery, MyOrderListQuery } from '@shared/schemas/order';

import { prisma } from '../config/prisma';

import { cappedRows, orderBy, pageResult, skipTake, type PageResult } from './helpers';

/** R1 — Prompt 9A's order side reaches Prisma only through this file. */

const withDetail = {
  items: { orderBy: { position: 'asc' as const } },
  addresses: true,
  history: { orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.OrderInclude;

export type OrderWithDetail = Prisma.OrderGetPayload<{ include: typeof withDetail }>;

/** The statuses an unpaid order is closed in (A-016): its holds went back. */
const CLOSED_UNPAID = ['CANCELLED', 'EXPIRED', 'PAYMENT_FAILED'] as const;

/** A cancelled order's refund is keyed on the order: `<orderNumber>/CANCEL/REFUND` (A-016). */
export const CANCELLATION_REFUND_SUFFIX = '/CANCEL/REFUND';

/**
 * A-026 (D2) - a cash-on-delivery order is "open" until it is delivered or closed: placed, being
 * made, packed or on its way.
 */
const OPEN_COD_STATUSES = [
  'PENDING_PAYMENT',
  'CONFIRMED',
  'PROCESSING',
  'READY_TO_SHIP',
  'SHIPPED',
  'OUT_FOR_DELIVERY',
] as const;

/** What a guest COD cap counts by: each null when unknown (or, for `ip`, not a public address). */
export interface CodIdentityKeys {
  phone: string | null;
  email: string | null;
  deviceId: string | null;
  ip: string | null;
}

export interface OpenCodCounts {
  phone: number;
  email: number;
  device: number;
  /** Placed from the connection since the cut-off, still open. */
  ip: number;
}

type Db = Prisma.TransactionClient | typeof prisma;

/** What an order list sorts by, the admin's and the shopper's own (H2, A-106). */
const ADMIN_SORTABLE = ['createdAt', 'placedAt', 'grandTotalPaise', 'orderNumber'] as const;

export const orderRepository = {
  /** Pass the transaction to read the order as it sees it (under the order lock it holds). */
  findById(id: string, db: Db = prisma): Promise<OrderWithDetail | null> {
    return db.order.findUnique({ where: { id }, include: withDetail });
  },

  findByNumber(orderNumber: string): Promise<OrderWithDetail | null> {
    return prisma.order.findUnique({ where: { orderNumber }, include: withDetail });
  },

  findByCartId(cartId: string): Promise<OrderWithDetail | null> {
    return prisma.order.findFirst({
      where: { cartId, status: { notIn: ['CANCELLED', 'EXPIRED', 'PAYMENT_FAILED'] } },
      include: withDetail,
      orderBy: { createdAt: 'desc' },
    });
  },

  /**
   * A-038 (D3) - the order's side of "COD collected": its money moves once, from nothing paid to
   * the amount that was due, while its status is one cash is collected in. Status, stock and
   * transfers are not touched. False when it matched nothing (paid already, or not delivered).
   */
  async recordCodCollection(
    orderId: string,
    amountPaise: number,
    collectableStatuses: readonly string[],
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.order.updateMany({
      where: {
        id: orderId,
        paidPaise: 0,
        paymentStatus: 'PENDING',
        duePaise: amountPaise,
        status: { in: [...collectableStatuses] },
      },
      data: {
        paidPaise: amountPaise,
        duePaise: 0,
        paymentStatus: 'CAPTURED',
        version: { increment: 1 },
      },
    });
    return count === 1;
  },

  /**
   * A-038 (D3) - delivered cash-on-delivery orders whose cash nobody recorded as collected, delivered
   * before `deliveredBefore`: oldest first, a bounded batch (M8).
   */
  uncollectedCod(deliveredBefore: Date, statuses: readonly string[], limit = 100) {
    return prisma.order.findMany({
      where: {
        status: { in: [...statuses] },
        payments: { some: { provider: 'COD', status: 'PENDING' } },
        history: { some: { toStatus: 'DELIVERED', createdAt: { lt: deliveredBefore } } },
      },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        duePaise: true,
        history: {
          where: { toStatus: 'DELIVERED' },
          orderBy: { createdAt: 'asc' },
          take: 1,
          select: { createdAt: true },
        },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
  },

  /**
   * A-026 (D2) - the open cash-on-delivery orders sharing a phone number, an email address or a
   * device, and those placed from a connection since `ipSince`. A guest order carries its contact;
   * an order placed signed in carries the account, which owns the phone or email when it is the
   * account's (both are unique). A COD order is one with a COD payment, written in its placement's
   * transaction, so an order counts from the moment it exists.
   */
  async countOpenCod(
    identity: CodIdentityKeys,
    ipSince: Date,
    db: Db = prisma,
  ): Promise<OpenCodCounts> {
    const open: Prisma.OrderWhereInput = {
      status: { in: [...OPEN_COD_STATUSES] },
      payments: { some: { provider: 'COD' } },
    };
    const count = (where: Prisma.OrderWhereInput) =>
      db.order.count({ where: { AND: [open, where] } });
    const accountOf = async (where: Prisma.CustomerWhereUniqueInput) =>
      (await db.customer.findUnique({ where, select: { id: true } }))?.id ?? null;

    const phoneAccount = identity.phone ? await accountOf({ phone: identity.phone }) : null;
    const emailAccount = identity.email ? await accountOf({ email: identity.email }) : null;

    return {
      phone: identity.phone
        ? await count({
            OR: [
              { guestPhone: identity.phone },
              ...(phoneAccount ? [{ customerId: phoneAccount }] : []),
            ],
          })
        : 0,
      email: identity.email
        ? await count({
            OR: [
              { guestEmail: identity.email },
              ...(emailAccount ? [{ customerId: emailAccount }] : []),
            ],
          })
        : 0,
      device: identity.deviceId ? await count({ deviceId: identity.deviceId }) : 0,
      ip: identity.ip ? await count({ ipAddress: identity.ip, placedAt: { gte: ipSince } }) : 0,
    };
  },

  /**
   * The whole order is written in ONE transaction with its items, addresses and opening history
   * row, so a half-created order cannot exist for another request to find.
   */
  create(
    data: Prisma.OrderCreateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<OrderWithDetail> {
    return tx.order.create({ data, include: withDetail }) as Promise<OrderWithDetail>;
  },

  update(
    id: string,
    data: Prisma.OrderUpdateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<OrderWithDetail> {
    return tx.order.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      include: withDetail,
    }) as Promise<OrderWithDetail>;
  },

  /** Compare-and-set on status: the loser of a race sees zero rows and reloads. */
  async transitionStatus(
    id: string,
    fromStatus: string,
    data: Prisma.OrderUpdateManyMutationInput,
    expect: Prisma.OrderWhereInput = {},
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.order.updateMany({
      where: { ...expect, id, status: fromStatus },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  },

  /** A-016 — money captured for an order that did not take it: recorded, so the ledger sees it. */
  recordClosedCapture(
    orderId: string,
    capturedPaise: number,
    tx: Prisma.TransactionClient = prisma,
  ) {
    return tx.order.update({
      where: { id: orderId },
      data: {
        paidPaise: { increment: capturedPaise },
        paymentStatus: 'CAPTURED',
        version: { increment: 1 },
      },
    });
  },

  /**
   * Takes the order's row lock for the rest of the caller's transaction. Taken first by every
   * money transaction on an order (a confirmation, a refund request), so they queue on one lock in
   * one order and never deadlock on each other's rows.
   */
  async lockForUpdate(orderId: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${orderId} FOR UPDATE`;
  },

  /** The order's payment state as the caller's transaction sees it (under its lock). */
  paymentStateIn(tx: Prisma.TransactionClient, orderId: string) {
    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { status: true, paymentStatus: true, orderNumber: true },
    });
  },

  /** A-029 - the orders whose follow-up steps are due, the longest waiting first. */
  followUpsDue(now: Date, limit: number) {
    return prisma.order.findMany({
      where: { followUpAt: { lte: now } },
      orderBy: [{ followUpAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true },
    });
  },

  /**
   * A-029 - takes an order's follow-up steps for one runner, in one predicated write: only while
   * they are due, moving `followUpAt` to the end of the runner's lease. Returns the lease (the
   * token `completeFollowUp` and `failFollowUp` are predicated on), or null when they are not due
   * or another runner holds them.
   */
  async claimFollowUp(orderId: string, now: Date, leaseUntil: Date): Promise<Date | null> {
    const { count } = await prisma.order.updateMany({
      where: { id: orderId, followUpAt: { lte: now } },
      data: { followUpAt: leaseUntil, followUpAttempts: { increment: 1 } },
    });
    return count === 1 ? leaseUntil : null;
  },

  /** A-029 - every step ran: nothing is due any more. False when the lease was lost meanwhile. */
  async completeFollowUp(orderId: string, lease: Date): Promise<boolean> {
    const { count } = await prisma.order.updateMany({
      where: { id: orderId, followUpAt: lease },
      data: { followUpAt: null, followUpError: null },
    });
    return count === 1;
  },

  /** A-029 - a step failed: due again at `nextAt`, with the reason for staff. */
  async failFollowUp(orderId: string, lease: Date, nextAt: Date, error: string): Promise<boolean> {
    const { count } = await prisma.order.updateMany({
      where: { id: orderId, followUpAt: lease },
      data: { followUpAt: nextAt, followUpError: error.slice(0, 1_000) },
    });
    return count === 1;
  },

  recordHistory(
    entry: Prisma.OrderStatusHistoryUncheckedCreateInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<unknown> {
    return tx.orderStatusHistory.create({ data: entry });
  },

  history(orderId: string) {
    return prisma.orderStatusHistory.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
    });
  },

  /** Whether the order was ever moved to `status` (a history row says so), read in `tx`. */
  async hasReachedStatus(
    orderId: string,
    status: string,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const row = await tx.orderStatusHistory.findFirst({
      where: { orderId, toStatus: status },
      select: { id: true },
    });
    return row !== null;
  },

  /**
   * UX-54 - the order behind each stock-move reference: an ORDER ref is the order itself, a
   * ReturnRequest or Refund ref the order it belongs to. Keyed `refType:refId`; one query per kind
   * of reference, however many moves.
   */
  async ordersForRefs(
    refs: readonly { refType: string | null; refId: string | null }[],
  ): Promise<Map<string, { orderId: string; orderNumber: string }>> {
    const idsOf = (type: string) => [
      ...new Set(refs.flatMap((ref) => (ref.refType === type && ref.refId ? [ref.refId] : []))),
    ];
    const [orders, returns, refunds] = await Promise.all([
      idsOf('ORDER').length > 0
        ? prisma.order.findMany({
            where: { id: { in: idsOf('ORDER') } },
            select: { id: true, orderNumber: true },
          })
        : Promise.resolve([]),
      idsOf('ReturnRequest').length > 0
        ? prisma.returnRequest.findMany({
            where: { id: { in: idsOf('ReturnRequest') } },
            select: { id: true, order: { select: { id: true, orderNumber: true } } },
          })
        : Promise.resolve([]),
      idsOf('Refund').length > 0
        ? prisma.refund.findMany({
            where: { id: { in: idsOf('Refund') } },
            select: { id: true, order: { select: { id: true, orderNumber: true } } },
          })
        : Promise.resolve([]),
    ]);

    return new Map([
      ...orders.map(
        (row) => [`ORDER:${row.id}`, { orderId: row.id, orderNumber: row.orderNumber }] as const,
      ),
      ...returns.map(
        (row) =>
          [
            `ReturnRequest:${row.id}`,
            { orderId: row.order.id, orderNumber: row.order.orderNumber },
          ] as const,
      ),
      ...refunds.map(
        (row) =>
          [
            `Refund:${row.id}`,
            { orderId: row.order.id, orderNumber: row.order.orderNumber },
          ] as const,
      ),
    ]);
  },

  async listForCustomer(
    customerId: string,
    query: MyOrderListQuery,
  ): Promise<PageResult<OrderWithDetail>> {
    const where: Prisma.OrderWhereInput = {
      customerId,
      // A never-paid draft is not something a shopper should see in their order history.
      status: query.status ? query.status : { notIn: ['DRAFT'] },
    };

    const [items, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: withDetail,
        orderBy: orderBy(query.sort, query.order, ADMIN_SORTABLE, [{ createdAt: 'desc' }]),
        ...skipTake(query),
      }),
      prisma.order.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  async listForAdmin(query: AdminOrderListQuery): Promise<PageResult<OrderWithDetail>> {
    const where: Prisma.OrderWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.paymentStatus ? { paymentStatus: query.paymentStatus } : {}),
      ...(query.channel ? { channel: query.channel } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.couponCode ? { couponCode: query.couponCode } : {}),
      ...(query.from || query.to
        ? {
            createdAt: {
              ...(query.from ? { gte: query.from } : {}),
              // Half-open: `to` is the first instant left out (a date-only day ends there).
              ...(query.to ? { lt: query.to } : {}),
            },
          }
        : {}),
      ...(query.amountMin !== undefined || query.amountMax !== undefined
        ? {
            grandTotalPaise: {
              ...(query.amountMin !== undefined ? { gte: query.amountMin } : {}),
              ...(query.amountMax !== undefined ? { lte: query.amountMax } : {}),
            },
          }
        : {}),
      ...(query.hasFailedTransfer
        ? { payments: { some: { transfers: { some: { status: 'FAILED' } } } } }
        : {}),
      ...(query.q
        ? {
            OR: [
              { orderNumber: { contains: query.q } },
              { guestEmail: { contains: query.q } },
              { guestPhone: { contains: query.q } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: withDetail,
        orderBy: orderBy(query.sort, query.order, ADMIN_SORTABLE, [{ createdAt: 'desc' }]),
        ...skipTake(query),
      }),
      prisma.order.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  /**
   * Unpaid orders due a payment check - the reconciliation sweep's input (L5, A-015): those whose
   * hold lapsed (before `lapsedBefore`) and are not scheduled for later, and every order whose
   * scheduled check is due (A-031: verify schedules one for an authorised or unanswered payment
   * before the hold lapses). One never checked comes first, then the longest-waiting check, so
   * orders still waiting on Razorpay never crowd out the rest of a bounded batch.
   */
  findPaymentChecksDue(lapsedBefore: Date, now: Date, limit: number): Promise<OrderWithDetail[]> {
    return prisma.order.findMany({
      where: {
        status: 'PENDING_PAYMENT',
        OR: [
          { expiresAt: { lt: lapsedBefore }, paymentCheckAt: null },
          { paymentCheckAt: { lte: now } },
        ],
      },
      include: withDetail,
      orderBy: [{ paymentCheckAt: { sort: 'asc', nulls: 'first' } }, { expiresAt: 'asc' }],
      take: limit,
    });
  },

  /** A-027 - orders still DRAFT long after a placement would have finished: their placement died. */
  staleDrafts(createdBefore: Date, limit: number): Promise<OrderWithDetail[]> {
    return prisma.order.findMany({
      where: { status: 'DRAFT', createdAt: { lt: createdBefore } },
      include: withDetail,
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
  },

  /** A-015 - asks Razorpay about a still-unpaid order again at `at`; a no-op once it moved on. */
  async schedulePaymentCheck(orderId: string, at: Date): Promise<boolean> {
    const { count } = await prisma.order.updateMany({
      where: { id: orderId, status: 'PENDING_PAYMENT' },
      data: { paymentCheckAt: at },
    });
    return count === 1;
  },

  /**
   * A-040 - orders closed while unpaid that Razorpay may still capture money for (inside the
   * capture window, created after `createdAfter`) and that are due a look: a late approval's
   * money is found and asked back even when its webhook never came. Never looked at first.
   */
  findClosedChecksDue(createdAfter: Date, now: Date, limit: number): Promise<OrderWithDetail[]> {
    return prisma.order.findMany({
      where: {
        status: { in: [...CLOSED_UNPAID] },
        paymentStatus: { notIn: ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] },
        createdAt: { gte: createdAfter },
        payments: { some: { providerOrderId: { not: null } } },
        OR: [{ paymentCheckAt: null }, { paymentCheckAt: { lte: now } }],
      },
      include: withDetail,
      orderBy: [{ paymentCheckAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
      take: limit,
    });
  },

  /**
   * The Phase 3 sweep - cancelled orders that still hold money with no cancellation refund asked
   * for (cancelled since `cancelledAfter`), oldest first. Since A-337 a cancel raises its refund in
   * its own transaction; these are the orders an earlier release cancelled first and asked for the
   * refund after, whose request died in between.
   */
  cancelledWithoutRefund(cancelledAfter: Date, limit: number) {
    return prisma.order.findMany({
      where: {
        status: 'CANCELLED',
        paidPaise: { gt: 0 },
        cancelledAt: { gte: cancelledAfter },
        refunds: { none: { clientReference: { endsWith: CANCELLATION_REFUND_SUFFIX } } },
      },
      select: { id: true, orderNumber: true, cancelReason: true },
      orderBy: { cancelledAt: 'asc' },
      take: limit,
    });
  },

  /** A-040 - when a closed order is next asked about. A no-op unless it is still closed. */
  async scheduleClosedCheck(orderId: string, at: Date): Promise<boolean> {
    const { count } = await prisma.order.updateMany({
      where: { id: orderId, status: { in: [...CLOSED_UNPAID] } },
      data: { paymentCheckAt: at },
    });
    return count === 1;
  },

  /**
   * A-040 - a live order's captured payment with no Route legs: its follow-up steps are made due
   * so the worker makes them, from this payment. Only when the order is still live, nothing is
   * due already, and the payment is the one that confirmed it (or, for an order confirmed before
   * A-029, recorded as such now).
   */
  async scheduleTransferRepair(
    orderId: string,
    paymentId: string,
    liveStatuses: readonly string[],
    now: Date,
  ): Promise<boolean> {
    const { count } = await prisma.order.updateMany({
      where: {
        id: orderId,
        status: { in: [...liveStatuses] },
        followUpAt: null,
        OR: [{ confirmedPaymentId: paymentId }, { confirmedPaymentId: null }],
      },
      data: { confirmedPaymentId: paymentId, followUpAt: now },
    });
    return count === 1;
  },

  /**
   * A-040 - orders whose follow-up steps keep failing, for a person to look at. The latest changed
   * 200, and how many there are in all (A-318).
   */
  followUpsFailing(minAttempts: number) {
    const where: Prisma.OrderWhereInput = {
      followUpError: { not: null },
      followUpAttempts: { gte: minAttempts },
    };
    return cappedRows(
      prisma.order.findMany({
        where,
        select: {
          id: true,
          orderNumber: true,
          status: true,
          paymentStatus: true,
          followUpAttempts: true,
          followUpError: true,
        },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      }),
      prisma.order.count({ where }),
    );
  },

  /** Order numbers by id, for entries that only carry an id. */
  async numbersFor(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await prisma.order.findMany({
      where: { id: { in: ids } },
      select: { id: true, orderNumber: true },
    });
    return new Map(rows.map((row) => [row.id, row.orderNumber]));
  },

  async countsByStatus(): Promise<{ status: string; count: number }[]> {
    const rows = await prisma.order.groupBy({ by: ['status'], _count: { _all: true } });
    return rows.map((row) => ({ status: row.status, count: row._count._all }));
  },

  /** Guest tracking: the order number must be paired with a contact that is already on the order. */
  findForTracking(orderNumber: string): Promise<OrderWithDetail | null> {
    return prisma.order.findUnique({ where: { orderNumber }, include: withDetail });
  },

  itemsFor(orderId: string) {
    return prisma.orderItem.findMany({ where: { orderId }, orderBy: { position: 'asc' } });
  },

  updateItem(id: string, data: Prisma.OrderItemUpdateInput) {
    return prisma.orderItem.update({ where: { id }, data });
  },

  /**
   * Everything an OrderItem snapshots at placement. Read once, frozen forever — a later rename or
   * rebrand of the product must not rewrite what the customer bought (L2).
   */
  async productSnapshotFacts(ids: string[]) {
    if (ids.length === 0) return [];

    return prisma.product.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        sku: true,
        name: true,
        weightGrams: true,
        isMadeToOrder: true,
        leadTimeDays: true,
        brand: { select: { name: true } },
        categories: {
          where: { isPrimary: true },
          take: 1,
          select: { category: { select: { path: true } } },
        },
      },
    });
  },
};

/* ------------------------------------------------------------- sequences */

export const orderSequenceRepository = {
  /**
   * Allocates the next number for a financial year.
   *
   * Compare-and-set in a loop, exactly like inventory: read, then update WHERE lastNumber is still
   * what we read. Two concurrent checkouts cannot be handed the same number — the loser retries and
   * gets the next one.
   *
   * The retry budget is deliberately generous with a jittered backoff: under a burst of parallel
   * checkouts the losers must keep trying, because failing to allocate a number means failing a
   * sale somebody was willing to pay for.
   */
  async next(key: string, attempts = 250): Promise<number> {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const existing = await prisma.orderSequence.findUnique({ where: { key } });

      if (!existing) {
        try {
          const created = await prisma.orderSequence.create({ data: { key, lastNumber: 1 } });
          return created.lastNumber;
        } catch {
          // Somebody else created it first; fall through and take the update path.
          continue;
        }
      }

      const { count } = await prisma.orderSequence.updateMany({
        where: { key, lastNumber: existing.lastNumber },
        data: { lastNumber: existing.lastNumber + 1 },
      });

      if (count === 1) return existing.lastNumber + 1;

      // Jitter so a burst of losers does not re-collide in lockstep.
      await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 8)));
    }

    throw new Error(`could not allocate an order number for ${key} after ${attempts} attempts`);
  },

  peek(key: string) {
    return prisma.orderSequence.findUnique({ where: { key } });
  },
};

/* ------------------------------------------------------- stock reservations */

/** A-010 — the holds of orders in `statuses` (their stock never became a sale). */
const heldForOrdersWhere = (statuses: string[]): Prisma.StockReservationWhereInput => ({
  status: 'RESERVED',
  order: { status: { in: statuses } },
});

/** A-010 — consumptions that recorded no stock movement. */
const CONSUMED_WITHOUT_LEDGER: Prisma.StockReservationWhereInput = {
  status: 'CONSUMED',
  inventoryLedgerIdOnConsume: null,
};

export const stockReservationRepository = {
  createMany(
    rows: Prisma.StockReservationUncheckedCreateInput[],
    tx: Prisma.TransactionClient = prisma,
  ) {
    return tx.stockReservation.createMany({ data: rows });
  },

  forOrder(orderId: string) {
    return prisma.stockReservation.findMany({ where: { orderId } });
  },

  active(orderId: string) {
    return prisma.stockReservation.findMany({ where: { orderId, status: 'RESERVED' } });
  },

  /**
   * Holds kept by an order that holds nothing: a closed one, or a DRAFT whose placement died
   * (created before `staleDraftBefore`; A-027).
   */
  countOrphans(staleDraftBefore: Date = new Date(Date.now() - 120_000)): Promise<number> {
    return prisma.stockReservation.count({
      where: {
        status: 'RESERVED',
        OR: [
          { order: { status: { in: ['CANCELLED', 'EXPIRED', 'PAYMENT_FAILED', 'REFUNDED'] } } },
          { order: { status: 'DRAFT', createdAt: { lt: staleDraftBefore } } },
        ],
      },
    });
  },

  /**
   * A-027 - variants whose `reservedQty` is not the sum of their RESERVED holds: a hold taken or
   * given back without its row (or the reverse). Only variants holding something are read.
   */
  async reservedMismatches(): Promise<
    { variantId: string; sku: string; reservedQty: number; heldQty: number }[]
  > {
    const held = await prisma.stockReservation.groupBy({
      by: ['variantId'],
      where: { status: 'RESERVED' },
      _sum: { qty: true },
    });
    const heldBy = new Map(held.map((row) => [row.variantId, row._sum.qty ?? 0]));

    const variants = await prisma.productVariant.findMany({
      where: { OR: [{ reservedQty: { not: 0 } }, { id: { in: [...heldBy.keys()] } }] },
      select: { id: true, sku: true, reservedQty: true },
    });

    return variants
      .filter((variant) => variant.reservedQty !== (heldBy.get(variant.id) ?? 0))
      .map((variant) => ({
        variantId: variant.id,
        sku: variant.sku,
        reservedQty: variant.reservedQty,
        heldQty: heldBy.get(variant.id) ?? 0,
      }));
  },

  /** A-010 — holds an order in one of `statuses` still keeps: its stock never became a sale. */
  heldForOrdersIn(statuses: string[], limit = 100) {
    return prisma.stockReservation.findMany({
      where: heldForOrdersWhere(statuses),
      include: { order: { select: { orderNumber: true, status: true } } },
      orderBy: { reservedAt: 'asc' },
      take: limit,
    });
  },

  /** A-318's class - how many holds `heldForOrdersIn` would find, whatever its `limit`. */
  countHeldForOrdersIn(statuses: string[]): Promise<number> {
    return prisma.stockReservation.count({ where: heldForOrdersWhere(statuses) });
  },

  /** A-010 — consumptions that recorded no stock movement. */
  consumedWithoutLedger(limit = 100) {
    return prisma.stockReservation.findMany({
      where: CONSUMED_WITHOUT_LEDGER,
      include: { order: { select: { orderNumber: true, status: true } } },
      orderBy: { reservedAt: 'asc' },
      take: limit,
    });
  },

  /** A-318's class - how many consumptions `consumedWithoutLedger` would find, whatever its `limit`. */
  countConsumedWithoutLedger(): Promise<number> {
    return prisma.stockReservation.count({ where: CONSUMED_WITHOUT_LEDGER });
  },

  /**
   * L5 - coupon slots still RESERVED by an order closed in one of `statuses`: its release failed
   * after the close. Oldest first, a bounded batch; what reconciliation gives back.
   */
  couponHoldsOfClosedOrders(
    statuses: readonly string[],
    limit = 100,
  ): Promise<{ id: string; orderId: string }[]> {
    return prisma.$queryRaw<{ id: string; orderId: string }[]>`
      SELECT r.id AS id, r.orderId AS orderId
      FROM CouponRedemption r JOIN \`Order\` o ON o.id = r.orderId
      WHERE r.status = 'RESERVED' AND o.status IN (${Prisma.join([...statuses])})
      ORDER BY r.reservedAt ASC
      LIMIT ${limit}`;
  },
};

/* --------------------------------------------------------- checkout sessions */

export const checkoutSessionRepository = {
  findById(id: string) {
    return prisma.checkoutSession.findUnique({ where: { id } });
  },

  findActiveForCart(cartId: string) {
    return prisma.checkoutSession.findFirst({
      where: { cartId, status: 'ACTIVE', expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
  },

  /**
   * A-096's class - the cart's open session, ACTIVE or being placed, read in the caller's
   * transaction under the cart's row lock (`cartRepository.lockRow`).
   */
  findOpenForCart(cartId: string, tx: Prisma.TransactionClient) {
    return tx.checkoutSession.findFirst({
      where: { cartId, status: { in: ['ACTIVE', 'PLACING'] }, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
  },

  create(
    data: Prisma.CheckoutSessionUncheckedCreateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.checkoutSession.create({ data });
  },

  update(
    id: string,
    data: Prisma.CheckoutSessionUpdateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.checkoutSession.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  },

  /**
   * A-092's class - a change decided on the session as it was read at `version`: it lands only on
   * that version, so a change another request made meanwhile (an amendment, a placement's claim) is
   * never overwritten. False when the version moved first.
   */
  async updateFromVersion(
    id: string,
    version: number,
    data: Prisma.CheckoutSessionUpdateManyMutationInput,
  ): Promise<boolean> {
    const { count } = await prisma.checkoutSession.updateMany({
      where: { id, version },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * A-003 — the one writer that may place this session's order. A conditional update on the row's
   * own columns, so of N simultaneous submits exactly one matches; a claim older than
   * `staleBefore` belonged to a request that died and may be taken over.
   */
  async claimForPlacement(id: string, staleBefore: Date): Promise<boolean> {
    const { count } = await prisma.checkoutSession.updateMany({
      where: {
        id,
        orderId: null,
        OR: [{ status: 'ACTIVE' }, { status: 'PLACING', updatedAt: { lt: staleBefore } }],
      },
      data: { status: 'PLACING', version: { increment: 1 } },
    });
    return count === 1;
  },

  /** The first order linked wins; a second placement that outlived its claim gets false. */
  async linkOrder(
    id: string,
    orderId: string,
    orderNumber: string,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.checkoutSession.updateMany({
      where: { id, orderId: null },
      data: { orderId, orderNumber, step: 'PAYMENT', version: { increment: 1 } },
    });
    return count === 1;
  },

  /** Ends a claim: back to ACTIVE, unless the placement already completed the session. */
  releasePlacementClaim(id: string) {
    return prisma.checkoutSession.updateMany({
      where: { id, status: 'PLACING' },
      data: { status: 'ACTIVE', version: { increment: 1 } },
    });
  },

  /**
   * S1 - gives up a session nobody is placing, by compare-and-set: ACTIVE, or PLACING past the
   * lease of a placement that died (as `claimForPlacement` takes it over). False: a placement holds
   * it, or it ended already (abandoned, expired, completed), and then nothing is written.
   */
  async abandon(id: string, staleBefore: Date): Promise<boolean> {
    const { count } = await prisma.checkoutSession.updateMany({
      where: {
        id,
        OR: [{ status: 'ACTIVE' }, { status: 'PLACING', updatedAt: { lt: staleBefore } }],
      },
      data: { status: 'ABANDONED', version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * A-080 - unpins an ACTIVE session from an order that can no longer be paid (failed, expired or
   * cancelled), so the shopper can place again from the same cart. Predicated on that order: a
   * placement that has linked a new one since is left alone.
   */
  async releaseClosedOrder(id: string, orderId: string): Promise<boolean> {
    const { count } = await prisma.checkoutSession.updateMany({
      where: { id, orderId, status: 'ACTIVE' },
      data: { orderId: null, orderNumber: null, step: 'REVIEW', version: { increment: 1 } },
    });
    return count === 1;
  },

  /** Sessions past their expiry end, oldest first and a bounded batch at a time (M8). */
  async expireStale(now: Date, limit = 1_000) {
    const stale = await prisma.checkoutSession.findMany({
      where: { status: 'ACTIVE', expiresAt: { lt: now } },
      select: { id: true },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
    if (stale.length === 0) return { count: 0 };
    return prisma.checkoutSession.updateMany({
      where: { id: { in: stale.map((session) => session.id) }, status: 'ACTIVE' },
      data: { status: 'EXPIRED' },
    });
  },
};

/**
 * A-026 (D2) - the rows a cash-on-delivery placement locks, one per key its caps count by, so two
 * placements for the same phone, email, device or connection count one after the other (M3).
 */
export const codGuardRepository = {
  /**
   * Every key has its row before a transaction locks it, and a key that has one is marked used
   * now, in the same statement: the retention purge deletes only rows long unused (A-114), so it
   * can never take the row of a placement about to lock it. Keys in order, like `lockIn`.
   */
  async ensure(keyHashes: readonly string[]): Promise<void> {
    if (keyHashes.length === 0) return;
    const now = new Date();
    const rows = [...keyHashes]
      .sort()
      .map((keyHash) => Prisma.sql`(REPLACE(UUID(), '-', ''), ${keyHash}, ${now}, ${now})`);
    await prisma.$executeRaw`
      INSERT INTO CodGuard (id, keyHash, createdAt, updatedAt)
      VALUES ${Prisma.join(rows)}
      ON DUPLICATE KEY UPDATE updatedAt = ${now}`;
  },

  /**
   * Locks the keys' rows until `tx` ends, one point update each in key order, so placements that
   * share keys always take them in the same order and never deadlock on one another.
   */
  async lockIn(tx: Prisma.TransactionClient, keyHashes: readonly string[]): Promise<void> {
    for (const keyHash of [...keyHashes].sort()) {
      await tx.codGuard.updateMany({ where: { keyHash }, data: { updatedAt: new Date() } });
    }
  },
};
