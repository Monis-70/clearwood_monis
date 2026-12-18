import type { Prisma, SplitAccount } from '@prisma/client';

import type { PaymentStatus, RefundStatus, ReversalStatus, TransferStatus } from '@shared/enums';
import type { ListQuery } from '@shared/schemas/common';
import type { SplitRuleListQuery, WebhookListQuery } from '@shared/schemas/order';

import { prisma } from '../config/prisma';
import {
  LIVE_REFUND_STATUSES,
  PAYMENT_PREDECESSORS,
  REFUND_PREDECESSORS,
  REVERSAL_PREDECESSORS,
  TRANSFER_PREDECESSORS,
} from '../modules/payments/paymentStates';

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'P2002';
}

import { cappedRows, orderBy, pageResult, skipTake, type PageResult } from './helpers';

/** R1 — the payment ledger reaches Prisma only through this file. */

/** H2 (A-106): what the webhook list sorts by; otherwise the latest received first. */
const WEBHOOK_SORTS = ['receivedAt', 'processedAt', 'eventType', 'status', 'attempts'] as const;
/** H2 (A-115): what the split account list sorts by; otherwise the primary first, then by key. */
const SPLIT_ACCOUNT_SORTS = ['key', 'name', 'createdAt', 'updatedAt'] as const;

export const paymentRepository = {
  findById(id: string) {
    return prisma.payment.findUnique({ where: { id }, include: { transfers: true } });
  },

  findByProviderPaymentId(provider: string, providerPaymentId: string) {
    return prisma.payment.findUnique({
      where: { provider_providerPaymentId: { provider, providerPaymentId } },
      include: { transfers: true },
    });
  },

  findByProviderOrderId(providerOrderId: string) {
    return prisma.payment.findFirst({
      where: { providerOrderId },
      include: { transfers: true },
      orderBy: { attemptNumber: 'desc' },
    });
  },

  forOrder(orderId: string) {
    return prisma.payment.findMany({
      where: { orderId },
      include: { transfers: true },
      orderBy: { attemptNumber: 'asc' },
    });
  },

  /**
   * The single CAPTURED payment for an order, if there is one. `client`: the caller's transaction
   * (A-337: a cancel raises its refund in its own).
   */
  capturedFor(orderId: string, client: Prisma.TransactionClient = prisma) {
    return client.payment.findFirst({
      where: { orderId, status: 'CAPTURED' },
      include: { transfers: true },
    });
  },

  countAttempts(orderId: string) {
    return prisma.payment.count({ where: { orderId } });
  },

  /**
   * A-014 - the row of one Razorpay payment attempt, found or made in one predicated path: the
   * row that already carries this payment id; else the placement's intent row, claimed for it
   * while it has no payment id yet (`providerPaymentId IS NULL`, so of two attempts only one can
   * take it); else a row of its own. Two events for one new attempt cannot make two rows: the
   * loser of the `(provider, providerPaymentId)` unique key reads the winner's.
   */
  async attemptFor(input: {
    orderId: string;
    providerOrderId: string;
    providerPaymentId: string;
    amountPaise: number;
  }) {
    const find = () => this.findByProviderPaymentId('RAZORPAY', input.providerPaymentId);

    const existing = await find();
    if (existing) return existing;

    const claimed = await prisma.payment.updateMany({
      where: {
        orderId: input.orderId,
        provider: 'RAZORPAY',
        providerOrderId: input.providerOrderId,
        providerPaymentId: null,
      },
      data: { providerPaymentId: input.providerPaymentId, version: { increment: 1 } },
    });
    if (claimed.count === 1) return (await find())!;

    try {
      await prisma.payment.create({
        data: {
          orderId: input.orderId,
          provider: 'RAZORPAY',
          status: 'PENDING',
          attemptNumber: (await this.countAttempts(input.orderId)) + 1,
          amountPaise: input.amountPaise,
          providerOrderId: input.providerOrderId,
          providerPaymentId: input.providerPaymentId,
        },
      });
    } catch (error) {
      // Another event for this attempt made the row first; it is read below.
      if (!isUniqueViolation(error)) throw error;
    }
    return (await find())!;
  },

  /**
   * M2 - moves a payment to `to` only from a status `PAYMENT_PREDECESSORS` allows, in one
   * predicated write. False: it was not in such a status, and nothing changed.
   */
  async advance(
    id: string,
    to: PaymentStatus,
    data: Prisma.PaymentUpdateManyMutationInput = {},
  ): Promise<boolean> {
    const { count } = await prisma.payment.updateMany({
      where: { id, status: { in: [...PAYMENT_PREDECESSORS[to]] } },
      data: { ...data, status: to, version: { increment: 1 } },
    });
    return count === 1;
  },

  create(data: Prisma.PaymentUncheckedCreateInput, tx: Prisma.TransactionClient = prisma) {
    return tx.payment.create({ data });
  },

  /**
   * Compare-and-set into CAPTURED. This is what makes "at most one CAPTURED payment per order"
   * hold under a webhook and a verify call arriving at the same moment: the second one matches
   * zero rows and is told the work is already done.
   */
  async markCaptured(
    id: string,
    data: Prisma.PaymentUpdateManyMutationInput,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.payment.updateMany({
      // A-014 - a payment Razorpay reported failed may be captured after all (late authorisation).
      where: { id, status: { in: [...PAYMENT_PREDECESSORS.CAPTURED] } },
      data: { ...data, status: 'CAPTURED', capturedAt: new Date(), version: { increment: 1 } },
    });
    return count === 1;
  },

  async statusOf(id: string, tx: Prisma.TransactionClient = prisma): Promise<string | null> {
    const row = await tx.payment.findUnique({ where: { id }, select: { status: true } });
    return row?.status ?? null;
  },

  /** A-038 - the cash-on-delivery payment of an order, if it was placed for cash on delivery. */
  codPaymentFor(orderId: string, tx: Prisma.TransactionClient = prisma) {
    return tx.payment.findFirst({
      where: { orderId, provider: 'COD' },
      orderBy: { attemptNumber: 'asc' },
    });
  },

  /**
   * A-038 (D3) - the cash collected on delivery, recorded once: a COD payment moves PENDING ->
   * CAPTURED only from PENDING and only while it is COD, never through the online capture claim.
   * False when it matched nothing (collected already, or not a COD payment).
   */
  async markCodCollected(
    id: string,
    data: {
      capturedPaise: number;
      collectedById: string | null;
      collectionReference: string | null;
    },
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.payment.updateMany({
      where: { id, provider: 'COD', status: 'PENDING' },
      data: { ...data, status: 'CAPTURED', capturedAt: new Date(), version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * Captured payments whose order is owed Route legs it does not have: a payable split allocation
   * and no transfer. A-029 - an order whose follow-up steps are still due is not one yet: the
   * worker makes its transfers. An order with nothing to transfer (placed while the split was off,
   * or a split that pays a linked account nothing) never has legs, and is never one (A-205 class:
   * made due on every run, it re-sent its confirmation once the email's log was purged).
   */
  capturedWithoutTransfers() {
    return prisma.payment.findMany({
      where: {
        status: 'CAPTURED',
        isTransferable: true,
        transfers: { none: {} },
        order: { followUpAt: null, allocations: { some: { amountPaise: { gt: 0 } } } },
      },
      select: { id: true, orderId: true, capturedPaise: true },
    });
  },
};

export const paymentTransferRepository = {
  create(data: Prisma.PaymentTransferUncheckedCreateInput) {
    return prisma.paymentTransfer.create({ data });
  },

  update(id: string, data: Prisma.PaymentTransferUpdateInput) {
    return prisma.paymentTransfer.update({ where: { id }, data });
  },

  findById(id: string) {
    return prisma.paymentTransfer.findUnique({ where: { id } });
  },

  /** Razorpay's id and facts for a leg; never over another transfer's id. */
  adoptProviderTransfer(id: string, data: Prisma.PaymentTransferUncheckedUpdateManyInput) {
    return prisma.paymentTransfer.updateMany({
      where: {
        id,
        OR: [
          { providerTransferId: null },
          { providerTransferId: data.providerTransferId as string },
        ],
      },
      data,
    });
  },

  findByProviderTransferId(providerTransferId: string) {
    return prisma.paymentTransfer.findUnique({ where: { providerTransferId } });
  },

  forPayment(paymentId: string) {
    return prisma.paymentTransfer.findMany({
      where: { paymentId },
      include: { account: true },
      orderBy: { createdAt: 'asc' },
    });
  },

  forOrder(orderId: string) {
    return prisma.paymentTransfer.findMany({
      where: { payment: { orderId } },
      include: { account: true },
      orderBy: { createdAt: 'asc' },
    });
  },

  failedForOrder(orderId: string) {
    return prisma.paymentTransfer.count({
      where: { payment: { orderId }, status: 'FAILED' },
    });
  },

  sumForPayment(paymentId: string) {
    return prisma.paymentTransfer.aggregate({
      where: { paymentId, status: { not: 'FAILED' } },
      _sum: { amountPaise: true },
    });
  },

  /**
   * A-018 - the intent, on record before Razorpay is asked: one PENDING leg per payable
   * allocation, made once (the allocation is unique on the leg, so a re-run adds nothing).
   */
  recordIntents(
    paymentId: string,
    allocations: {
      id: string;
      splitAccountId: string;
      amountPaise: number;
      account: { providerAccountId: string };
    }[],
  ) {
    return prisma.paymentTransfer.createMany({
      data: allocations.map((allocation) => ({
        paymentId,
        splitAllocationId: allocation.id,
        splitAccountId: allocation.splitAccountId,
        providerRecipientId: allocation.account.providerAccountId,
        amountPaise: allocation.amountPaise,
        status: 'PENDING',
      })),
      skipDuplicates: true,
    });
  },

  /** Legs on record and not sent yet: a new intent, or a retry claimed and not sent. */
  unsent(paymentId: string) {
    return prisma.paymentTransfer.findMany({
      where: { paymentId, status: { in: ['PENDING', 'RETRYING'] }, sentAt: null },
      include: { account: true },
      orderBy: { createdAt: 'asc' },
    });
  },

  /** The send claim: of two senders, only the one that sets `sentAt` sends the leg. */
  async claimSend(id: string, at: Date): Promise<boolean> {
    const { count } = await prisma.paymentTransfer.updateMany({
      where: { id, status: { in: ['PENDING', 'RETRYING'] }, sentAt: null },
      data: { sentAt: at },
    });
    return count === 1;
  },

  /** Nothing reached Razorpay (a refused connection): the legs are intents again. */
  unclaimSend(ids: string[]) {
    return prisma.paymentTransfer.updateMany({
      where: { id: { in: ids }, providerTransferId: null, status: { in: ['PENDING', 'RETRYING'] } },
      data: { sentAt: null },
    });
  },

  /** A leg never sent, given up because refunds took back all it would pay. */
  async cancelUnsent(id: string): Promise<boolean> {
    const { count } = await prisma.paymentTransfer.updateMany({
      where: { id, status: { in: [...TRANSFER_PREDECESSORS.CANCELLED] }, sentAt: null },
      data: { status: 'CANCELLED' },
    });
    return count === 1;
  },

  /**
   * The retry claim (A-018): FAILED → RETRYING, as a fresh intent of the next attempt. Of two
   * admins pressing retry at once, only one wins the leg; the other sends nothing.
   */
  async claimRetry(id: string): Promise<boolean> {
    const { count } = await prisma.paymentTransfer.updateMany({
      where: { id, status: { in: [...TRANSFER_PREDECESSORS.RETRYING] } },
      data: {
        status: 'RETRYING',
        attempt: { increment: 1 },
        sentAt: null,
        providerTransferId: null,
        failedAt: null,
        errorCode: null,
        errorDescription: null,
      },
    });
    return count === 1;
  },

  /** M2 - moves a leg to `to` only from a status TRANSFER_PREDECESSORS allows. */
  async advance(
    id: string,
    to: TransferStatus,
    data: Prisma.PaymentTransferUncheckedUpdateManyInput = {},
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.paymentTransfer.updateMany({
      where: { id, status: { in: [...TRANSFER_PREDECESSORS[to]] } },
      data: { ...data, status: to },
    });
    return count === 1;
  },

  /** A sent leg with no answer, by the notes it was sent with (a webhook names them). */
  findUnanswered(splitAllocationId: string, attempt: number) {
    return prisma.paymentTransfer.findFirst({
      where: {
        splitAllocationId,
        attempt,
        providerTransferId: null,
        status: { in: ['PENDING', 'RETRYING'] },
      },
    });
  },

  /**
   * Legs not settled yet, with their payment: the reconciliation sweep's input. Least recently
   * looked at first, and bounded, so a leg Razorpay keeps pending never crowds out the rest.
   */
  unsettled(limit: number) {
    return prisma.paymentTransfer.findMany({
      where: { status: { in: ['PENDING', 'RETRYING'] } },
      include: { payment: { select: { id: true, orderId: true, providerPaymentId: true } } },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  },

  /** Marks legs as looked at, so the next sweep starts with others. */
  touch(ids: string[]) {
    return prisma.paymentTransfer.updateMany({
      where: { id: { in: ids } },
      data: { updatedAt: new Date() },
    });
  },

  /**
   * A-040 - legs for a person: refused by Razorpay (FAILED), and sent with no answer that
   * Razorpay has not reported since `silentSince` (ambiguous; reconciliation keeps reading them).
   * The latest changed 200, and how many there are in all (A-318).
   */
  needsAttention(silentSince: Date) {
    const where: Prisma.PaymentTransferWhereInput = {
      OR: [
        { status: 'FAILED' },
        { status: 'PENDING', providerTransferId: null, sentAt: { lt: silentSince } },
      ],
    };
    return cappedRows(
      prisma.paymentTransfer.findMany({
        where,
        include: {
          payment: { select: { orderId: true, order: { select: { orderNumber: true } } } },
          account: { select: { key: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      }),
      prisma.paymentTransfer.count({ where }),
    );
  },
};

export const splitAccountRepository = {
  list(activeOnly = false) {
    return prisma.splitAccount.findMany({
      where: activeOnly ? { isActive: true } : {},
      orderBy: [{ isPrimary: 'desc' }, { key: 'asc' }],
    });
  },

  /** A-115: every account, paged (R5): the primary first, then by key, unless `sort` says so. */
  async page(query: ListQuery): Promise<PageResult<SplitAccount>> {
    const [items, total] = await Promise.all([
      prisma.splitAccount.findMany({
        orderBy: orderBy<(typeof SPLIT_ACCOUNT_SORTS)[number] | 'isPrimary'>(
          query.sort,
          query.order,
          SPLIT_ACCOUNT_SORTS,
          [{ isPrimary: 'desc' }, { key: 'asc' }],
        ),
        ...skipTake(query),
      }),
      prisma.splitAccount.count(),
    ]);
    return pageResult(items, total, query);
  },

  findByKey(key: string) {
    return prisma.splitAccount.findUnique({ where: { key } });
  },

  findById(id: string, client: Prisma.TransactionClient = prisma) {
    return client.splitAccount.findUnique({ where: { id } });
  },

  /** `client`: the write's own transaction, which also stores its audit row (A-128). */
  create(data: Prisma.SplitAccountUncheckedCreateInput, client: Prisma.TransactionClient = prisma) {
    return client.splitAccount.create({ data });
  },

  update(
    id: string,
    data: Prisma.SplitAccountUpdateInput,
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.splitAccount.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  },

  /**
   * A-164 - an edit claims the version it was made from in the write itself, so of two edits from
   * one version exactly one lands; false when the row moved on first.
   */
  async updateFromVersion(
    id: string,
    version: number,
    data: Prisma.SplitAccountUpdateManyMutationInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await client.splitAccount.updateMany({
      where: { id, version },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * Only one account may be primary; demoting the others is part of the same write (`client`: the
   * caller's transaction, else one of its own).
   */
  async setPrimary(id: string, client?: Prisma.TransactionClient): Promise<void> {
    if (client) {
      await client.splitAccount.updateMany({
        where: { isPrimary: true, id: { not: id } },
        data: { isPrimary: false },
      });
      await client.splitAccount.update({ where: { id }, data: { isPrimary: true } });
      return;
    }
    await prisma.$transaction([
      prisma.splitAccount.updateMany({
        where: { isPrimary: true, id: { not: id } },
        data: { isPrimary: false },
      }),
      prisma.splitAccount.update({ where: { id }, data: { isPrimary: true } }),
    ]);
  },

  countActive() {
    return prisma.splitAccount.count({ where: { isActive: true } });
  },
};

export const splitRuleRepository = {
  findById(id: string, client: Prisma.TransactionClient = prisma) {
    return client.splitRule.findUnique({ where: { id } });
  },

  findByCode(code: string) {
    return prisma.splitRule.findUnique({ where: { code } });
  },

  /** Everything currently in force, in evaluation order. The engine does the final ordering. */
  activeAt(now: Date) {
    return prisma.splitRule.findMany({
      where: {
        isActive: true,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
        ],
      },
      orderBy: [{ priority: 'asc' }, { id: 'asc' }],
    });
  },

  async list(query: SplitRuleListQuery): Promise<PageResult<Prisma.SplitRuleGetPayload<object>>> {
    const where: Prisma.SplitRuleWhereInput = {
      ...(query.scope ? { scope: query.scope } : {}),
      ...(query.isActive === undefined ? {} : { isActive: query.isActive }),
    };

    const [items, total] = await Promise.all([
      prisma.splitRule.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, ['priority', 'code', 'createdAt'] as const, [
          { priority: 'asc' },
        ]),
        ...skipTake(query),
      }),
      prisma.splitRule.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  /** `client`: the write's own transaction, which also stores its audit row (A-128). */
  create(data: Prisma.SplitRuleUncheckedCreateInput, client: Prisma.TransactionClient = prisma) {
    return client.splitRule.create({ data });
  },

  update(id: string, data: Prisma.SplitRuleUpdateInput, client: Prisma.TransactionClient = prisma) {
    return client.splitRule.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  },

  /** A-164 - as `splitAccountRepository.updateFromVersion`: the edit claims its version. */
  async updateFromVersion(
    id: string,
    version: number,
    data: Prisma.SplitRuleUpdateManyMutationInput,
    client: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await client.splitRule.updateMany({
      where: { id, version },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  },

  remove(id: string, client: Prisma.TransactionClient = prisma) {
    return client.splitRule.delete({ where: { id } });
  },

  /** At most one active REMAINDER rule may exist per scope chain. */
  countActiveRemainders(excludeId?: string) {
    return prisma.splitRule.count({
      where: {
        mode: 'REMAINDER',
        isActive: true,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
    });
  },
};

export const splitAllocationRepository = {
  createMany(
    rows: Prisma.SplitAllocationUncheckedCreateInput[],
    tx: Prisma.TransactionClient = prisma,
  ) {
    return tx.splitAllocation.createMany({ data: rows });
  },

  forOrder(orderId: string) {
    return prisma.splitAllocation.findMany({
      where: { orderId },
      include: { account: true, rule: true },
      orderBy: { sequence: 'asc' },
    });
  },

  attachPayment(orderId: string, paymentId: string) {
    return prisma.splitAllocation.updateMany({
      where: { orderId, paymentId: null },
      data: { paymentId },
    });
  },

  sumForOrder(orderId: string) {
    return prisma.splitAllocation.aggregate({
      where: { orderId },
      _sum: { amountPaise: true },
    });
  },

  deleteForOrder(orderId: string, tx: Prisma.TransactionClient = prisma) {
    return tx.splitAllocation.deleteMany({ where: { orderId } });
  },
};

export const refundRepository = {
  create(data: Prisma.RefundUncheckedCreateInput) {
    return prisma.refund.create({ data });
  },
  update(id: string, data: Prisma.RefundUpdateInput) {
    return prisma.refund.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  },

  /**
   * A-078 - the units of each line that live refunds (requested through processed) took off the
   * shipping before a parcel carried them, or (A-043) while on a parcel that came back, was
   * cancelled or was lost. A failed or rejected refund withdraws nothing.
   */
  async withdrawnByOrderItem(
    orderId: string,
    tx: Prisma.TransactionClient = prisma,
    exceptRefundId?: string,
  ): Promise<Map<string, number>> {
    const rows = await tx.refundItem.groupBy({
      by: ['orderItemId'],
      where: {
        refund: {
          orderId,
          status: { in: [...LIVE_REFUND_STATUSES] },
          ...(exceptRefundId ? { id: { not: exceptRefundId } } : {}),
        },
      },
      _sum: { withdrawnQty: true },
    });

    return new Map(rows.map((row) => [row.orderItemId, row._sum.withdrawnQty ?? 0]));
  },

  /**
   * A-043 - per line, what live refunds (requested through processed) claim of the goods: the
   * units they refund, and those they took off the shipping (`withdrawnQty`).
   */
  async liveRefundUnitsByOrderItem(
    orderId: string,
    tx: Prisma.TransactionClient,
  ): Promise<Map<string, { refunded: number; withdrawn: number }>> {
    const rows = await tx.refundItem.groupBy({
      by: ['orderItemId'],
      where: { refund: { orderId, status: { in: [...LIVE_REFUND_STATUSES] } } },
      _sum: { qty: true, withdrawnQty: true },
    });

    return new Map(
      rows.map((row) => [
        row.orderItemId,
        { refunded: row._sum.qty ?? 0, withdrawn: row._sum.withdrawnQty ?? 0 },
      ]),
    );
  },

  /**
   * A-043 - takes `units` of a line off the shipping for the live refunds that paid them back,
   * newest refund first, each up to the units it refunds; a return's refund (`exceptRefundIds`)
   * takes none, its units came back. The only write of `withdrawnQty` after a refund is created,
   * made by the move that voided the parcel, in its transaction (under the order's lock).
   */
  async withdrawUnitsIn(
    tx: Prisma.TransactionClient,
    line: { orderId: string; orderItemId: string; units: number; exceptRefundIds: string[] },
  ): Promise<void> {
    const items = await tx.refundItem.findMany({
      where: {
        orderItemId: line.orderItemId,
        refund: {
          orderId: line.orderId,
          status: { in: [...LIVE_REFUND_STATUSES] },
          ...(line.exceptRefundIds.length > 0 ? { id: { notIn: line.exceptRefundIds } } : {}),
        },
      },
      orderBy: [{ refund: { createdAt: 'desc' } }, { id: 'desc' }],
      select: { id: true, qty: true, withdrawnQty: true },
    });

    let left = line.units;
    for (const item of items) {
      if (left <= 0) break;
      const taken = Math.min(item.qty - item.withdrawnQty, left);
      if (taken <= 0) continue;
      await tx.refundItem.update({
        where: { id: item.id },
        data: { withdrawnQty: { increment: taken } },
      });
      left -= taken;
    }
  },

  /**
   * A-081 - the order's refunds that still hold what they took (requested through processed),
   * with the units each refunds and those it took off the shipping, read in the caller's
   * transaction: what a return may not take back again.
   */
  liveUnitsForOrder(orderId: string, db: Prisma.TransactionClient = prisma) {
    return db.refund.findMany({
      where: { orderId, status: { in: [...LIVE_REFUND_STATUSES] } },
      select: {
        id: true,
        clientReference: true,
        items: { select: { orderItemId: true, qty: true, withdrawnQty: true } },
      },
    });
  },

  /**
   * A-017 — refunds that still claim money and order lines: requested, approved, executing or
   * unverified, and not yet applied to the order. An applied refund is already counted in
   * `OrderItem.refundedQty`; a failed, rejected or cancelled one claims nothing. A-036/A-075 -
   * each claims its tax per head, its shipping and its rounding as well.
   */
  openClaims(orderId: string, tx: Prisma.TransactionClient = prisma, exceptRefundId?: string) {
    return tx.refund.findMany({
      where: {
        orderId,
        ...(exceptRefundId ? { id: { not: exceptRefundId } } : {}),
        status: { in: [...LIVE_REFUND_STATUSES] },
        capacityConfirmed: false,
      },
      select: {
        amountPaise: true,
        capacityReserved: true,
        shippingPaise: true,
        roundingPaise: true,
        items: {
          select: {
            orderItemId: true,
            qty: true,
            amountPaise: true,
            cgstPaise: true,
            sgstPaise: true,
            igstPaise: true,
          },
        },
      },
    });
  },

  findById(id: string) {
    return prisma.refund.findUnique({ where: { id }, include: { items: true } });
  },

  /**
   * R-1 (A-186) - which of `references` the order's refunds already carry, whatever their status,
   * read in the caller's transaction: a return being completed whose refund was raised under its
   * reference holds nothing more itself.
   */
  async referencesIn(
    tx: Prisma.TransactionClient,
    orderId: string,
    references: string[],
  ): Promise<Set<string>> {
    if (references.length === 0) return new Set();
    const rows = await tx.refund.findMany({
      where: { orderId, clientReference: { in: references } },
      select: { clientReference: true },
    });
    return new Set(rows.flatMap((row) => (row.clientReference ? [row.clientReference] : [])));
  },

  /** Compare-and-set on status: two admins executing the same refund produce one provider call. */
  async transitionStatus(
    id: string,
    fromStatus: string,
    data: Prisma.RefundUpdateManyMutationInput,
  ): Promise<boolean> {
    const { count } = await prisma.refund.updateMany({
      where: { id, status: fromStatus },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * H1 - the execution claim.
   *
   * A single conditional UPDATE decides the winner across every PM2 worker. The `executionLockedAt:
   * null` predicate is what makes it a claim: a refund already being executed has a lock, so the
   * second caller's WHERE matches nothing and it is told so. `at` is the claim's own mark, which
   * `releaseExecution` matches.
   */
  async claimForExecution(id: string, fromStatus: string, at = new Date()): Promise<boolean> {
    const { count } = await prisma.refund.updateMany({
      where: { id, status: fromStatus, executionLockedAt: null },
      data: {
        status: 'PROCESSING',
        executionLockedAt: at,
        executionAttempt: { increment: 1 },
        version: { increment: 1 },
      },
    });
    return count === 1;
  },

  /**
   * Gives back an execution claim that sent nothing: the refund returns to the status it was
   * claimed from (APPROVED, or FAILED for a retry, which keeps it on the attention queue). Not a
   * move in REFUND_PREDECESSORS but the undoing of a claim, so it is predicated on the claim
   * itself - still PROCESSING under this claim's mark, with no provider refund - and false when
   * anything else has taken the refund since.
   */
  async releaseExecution(
    id: string,
    claimedAt: Date,
    backTo: 'APPROVED' | 'FAILED',
    data: Prisma.RefundUpdateManyMutationInput = {},
  ): Promise<boolean> {
    const { count } = await prisma.refund.updateMany({
      where: { id, status: 'PROCESSING', executionLockedAt: claimedAt, providerRefundId: null },
      data: { ...data, status: backTo, executionLockedAt: null, version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * A-038 (D3) - claims a cash-on-delivery refund for execution and records how staff paid it in
   * the same predicated write, so a refund a crash leaves PROCESSING still says it was paid (and
   * how), and verification can finish it from that record.
   */
  async claimOffline(
    id: string,
    fromStatus: string,
    payout: { method: string; reference: string },
  ): Promise<boolean> {
    const { count } = await prisma.refund.updateMany({
      where: { id, status: fromStatus, executionLockedAt: null, providerRefundId: null },
      data: {
        status: 'PROCESSING',
        executionLockedAt: new Date(),
        executionAttempt: { increment: 1 },
        payoutMethod: payout.method,
        payoutReference: payout.reference,
        version: { increment: 1 },
      },
    });
    return count === 1;
  },

  /**
   * Refunds that only reconciliation may resolve.
   *
   * Two populations: anything held for verification (we do not know whether it moved money), and
   * anything left PROCESSING by a worker that died holding the lock. A user action must never
   * touch either, which is why this lives here and not behind a route.
   */
  async reclaimStaleLocks(olderThan: Date, limit = 100) {
    return prisma.refund.findMany({
      where: {
        OR: [
          { status: 'PENDING_VERIFICATION' },
          { status: 'PROCESSING', executionLockedAt: { lt: olderThan } },
          // A-013 - Razorpay answered `pending`: no lock is held, and only Razorpay can finish it.
          {
            status: 'PROCESSING',
            executionLockedAt: null,
            providerRefundId: { not: null },
            updatedAt: { lt: olderThan },
          },
        ],
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  },

  /**
   * A-034 - a verification claims the refund before it asks Razorpay or writes anything: a
   * compare-and-set on the lock as it was read, so of two runs that read the same refund only one
   * verifies it. The settle paths clear the lock; `releaseVerification` clears it otherwise.
   */
  async claimForVerification(
    refund: { id: string; status: string; executionLockedAt: Date | null },
    at: Date,
  ): Promise<boolean> {
    const { count } = await prisma.refund.updateMany({
      where: {
        id: refund.id,
        status: refund.status,
        executionLockedAt: refund.executionLockedAt,
      },
      data: { executionLockedAt: at },
    });
    return count === 1;
  },

  /** Ends a verification's claim when it left the refund as it was. */
  releaseVerification(id: string, claimedAt: Date) {
    return prisma.refund.updateMany({
      where: { id, executionLockedAt: claimedAt },
      data: { executionLockedAt: null },
    });
  },

  /**
   * H6 - refunds an operator has to look at, because no automated path can resolve them. The
   * latest changed 200, and how many there are in all (A-318).
   */
  needsAttention(olderThan: Date) {
    const where: Prisma.RefundWhereInput = {
      OR: [
        { status: 'PENDING_VERIFICATION' },
        { status: 'PROCESSING', executionLockedAt: { lt: olderThan } },
        // A-013 - Razorpay has held this refund `pending` for longer than a lock lasts.
        {
          status: 'PROCESSING',
          executionLockedAt: null,
          providerRefundId: { not: null },
          updatedAt: { lt: olderThan },
        },
        // A-013 - Razorpay processed it, and the order could not take it.
        { status: 'PROCESSED', capacityConfirmed: false, updatedAt: { lt: olderThan } },
        // A-040 - the booking was refused, and why is on record: listed at once.
        { status: 'PROCESSED', capacityConfirmed: false, errorDescription: { not: null } },
        { status: 'FAILED' },
        // A-016 - money a closed order still holds, waiting for somebody to send it back.
        {
          status: { in: ['REQUESTED', 'APPROVED'] },
          order: { status: { in: ['CANCELLED', 'EXPIRED', 'PAYMENT_FAILED'] } },
        },
        // A-165 - booked, and not every unit staff asked to put back on sale went back.
        {
          status: 'PROCESSED',
          capacityConfirmed: true,
          restockRequested: true,
          restockedAt: null,
        },
      ],
    };
    return cappedRows(
      prisma.refund.findMany({
        where,
        include: {
          order: { select: { id: true, orderNumber: true, status: true } },
          items: {
            select: { qty: true, restockedQty: true, orderItem: { select: { variantId: true } } },
          },
        },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      }),
      prisma.refund.count({ where }),
    );
  },

  findByProviderRefundId(providerRefundId: string) {
    return prisma.refund.findUnique({ where: { providerRefundId } });
  },

  /** Our reference rides in the provider refund's notes; a lost answer is matched back by it. */
  findByClientReference(clientReference: string) {
    return prisma.refund.findUnique({ where: { clientReference } });
  },

  /** A refund learns its provider id once; a second id for one refund changes nothing. */
  async adoptProviderId(id: string, providerRefundId: string): Promise<boolean> {
    const { count } = await prisma.refund.updateMany({
      where: { id, providerRefundId: null },
      data: { providerRefundId, version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * M2 - moves a refund to `to` only from a status `REFUND_PREDECESSORS` allows, in one predicated
   * write (in the caller's transaction when it passes one, A-209). False means it was not in such
   * a status (a late or repeated event): nothing changed.
   */
  async advance(
    id: string,
    to: RefundStatus,
    data: Prisma.RefundUpdateManyMutationInput = {},
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.refund.updateMany({
      where: { id, status: { in: [...REFUND_PREDECESSORS[to]] } },
      data: { ...data, status: to, version: { increment: 1 } },
    });
    return count === 1;
  },

  /** A-209 - the refund's version as the caller's transaction sees it, after its own write. */
  async versionIn(tx: Prisma.TransactionClient, id: string): Promise<number> {
    const { version } = await tx.refund.findUniqueOrThrow({
      where: { id },
      select: { version: true },
    });
    return version;
  },

  forOrder(orderId: string) {
    return prisma.refund.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } });
  },

  /**
   * The Phase 3 sweep - a cancel puts every sold unit back on sale itself (A-039), so the order's
   * refunds still due to restock are marked restocked in the cancel's transaction: their units are
   * already back, and none may put them back a second time. Their `restockRequested` stays as
   * staff asked. A-165 - each of their lines with stock is recorded as back too.
   */
  async markRestockedByCancel(orderId: string, tx: Prisma.TransactionClient): Promise<number> {
    const due = { orderId, restockRequested: true, restockedAt: null };
    const lines = await tx.refundItem.findMany({
      where: { refund: due, orderItem: { variantId: { not: null } } },
      select: { id: true, qty: true },
    });
    for (const line of lines) {
      await tx.refundItem.update({ where: { id: line.id }, data: { restockedQty: line.qty } });
    }

    const { count } = await tx.refund.updateMany({
      where: due,
      data: { restockedAt: new Date(), version: { increment: 1 } },
    });
    return count;
  },

  /**
   * A-165 - a refund is restocked once every unit of its lines with stock went back (a
   * made-to-order line has none to put back): `restockedAt` is set then, and only then. False
   * while one has not, or when it was set already.
   */
  async markRestockedIfComplete(id: string): Promise<boolean> {
    const { count } = await prisma.refund.updateMany({
      where: {
        id,
        restockRequested: true,
        restockedAt: null,
        items: {
          none: {
            restockedQty: { lt: prisma.refundItem.fields.qty },
            orderItem: { variantId: { not: null } },
          },
        },
      },
      data: { restockedAt: new Date(), version: { increment: 1 } },
    });
    return count === 1;
  },

  /**
   * A-165 - booked refunds staff asked to restock whose units are not all back on sale: what the
   * reconciliation run finishes. Oldest first, a bounded batch.
   */
  restockDue(limit = 100) {
    return prisma.refund.findMany({
      where: {
        status: 'PROCESSED',
        capacityConfirmed: true,
        restockRequested: true,
        restockedAt: null,
      },
      select: { id: true },
      orderBy: [{ processedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  },

  /** An order's refunds with their lines (A-165: what each put back on sale). */
  forOrderWithItems(orderId: string) {
    return prisma.refund.findMany({
      where: { orderId },
      include: { items: true },
      orderBy: { createdAt: 'asc' },
    });
  },

  countForOrder(orderId: string) {
    return prisma.refund.count({ where: { orderId } });
  },

  sumProcessed(orderId: string) {
    return prisma.refund.aggregate({
      where: { orderId, status: 'PROCESSED' },
      _sum: { amountPaise: true },
    });
  },
};

export const webhookEventRepository = {
  findByProviderEventId(provider: string, providerEventId: string) {
    return prisma.webhookEvent.findUnique({
      where: { provider_providerEventId: { provider, providerEventId } },
    });
  },

  findById(id: string, client: Prisma.TransactionClient = prisma) {
    return client.webhookEvent.findUnique({ where: { id } });
  },

  create(data: Prisma.WebhookEventUncheckedCreateInput) {
    return prisma.webhookEvent.create({ data });
  },

  update(id: string, data: Prisma.WebhookEventUpdateInput) {
    return prisma.webhookEvent.update({ where: { id }, data });
  },

  /**
   * Takes the processing lock. Only the caller that flips RECEIVED/FAILED -> PROCESSING gets to
   * act; concurrent deliveries of the same event see zero rows and stop. Courier events only;
   * Razorpay's are processed under a lease (`claimLease`, A-033).
   */
  async claim(id: string): Promise<boolean> {
    const { count } = await prisma.webhookEvent.updateMany({
      where: { id, status: { in: ['RECEIVED', 'FAILED'] }, processingLockedAt: null },
      data: { status: 'PROCESSING', processingLockedAt: new Date(), attempts: { increment: 1 } },
    });
    return count === 1;
  },

  release(id: string, status: string, errorMessage?: string | null) {
    return prisma.webhookEvent.update({
      where: { id },
      data: {
        status,
        processingLockedAt: null,
        processedAt: status === 'PROCESSED' ? new Date() : null,
        errorMessage: errorMessage ?? null,
      },
    });
  },

  /**
   * A-033 - takes an event's processing lease, in one predicated write: from one of `statuses`,
   * when nobody holds it or the holder's lease (`leaseMs`) has run out. Returns the lease's token
   * (its start, which `releaseLease` is predicated on), or null when another processor holds it.
   */
  async claimLease(
    id: string,
    options: { now: Date; leaseMs: number; statuses: readonly string[] },
    client: Prisma.TransactionClient = prisma,
  ): Promise<Date | null> {
    const lockedAt = options.now;
    const { count } = await client.webhookEvent.updateMany({
      where: {
        id,
        status: { in: [...options.statuses] },
        OR: [
          { processingLockedAt: null },
          { processingLockedAt: { lt: new Date(lockedAt.getTime() - options.leaseMs) } },
        ],
      },
      data: {
        status: 'PROCESSING',
        processingLockedAt: lockedAt,
        nextAttemptAt: null,
        attempts: { increment: 1 },
      },
    });
    return count === 1 ? lockedAt : null;
  },

  /**
   * A-033 - ends a lease with the event's outcome. Predicated on the lease's token: a processor
   * whose lease ran out and was taken over writes nothing (false), and the new holder's outcome
   * stands.
   */
  async releaseLease(
    id: string,
    lockedAt: Date,
    data: {
      status: string;
      errorMessage?: string | null;
      nextAttemptAt?: Date | null;
      relatedEntityType?: string | null;
      relatedEntityId?: string | null;
    },
  ): Promise<boolean> {
    const { count } = await prisma.webhookEvent.updateMany({
      where: { id, status: 'PROCESSING', processingLockedAt: lockedAt },
      data: {
        status: data.status,
        processingLockedAt: null,
        processedAt: data.status === 'PROCESSED' ? new Date() : null,
        errorMessage: data.errorMessage ? data.errorMessage.slice(0, 1_000) : null,
        nextAttemptAt: data.nextAttemptAt ?? null,
        ...(data.relatedEntityType === undefined
          ? {}
          : { relatedEntityType: data.relatedEntityType }),
        ...(data.relatedEntityId === undefined ? {} : { relatedEntityId: data.relatedEntityId }),
      },
    });
    return count === 1;
  },

  /**
   * A-033 - the re-driver's batch, oldest first: events never processed, FAILED ones below the
   * attempt limit whose next attempt is due, and PROCESSING ones whose processor stopped (lease
   * run out) with attempts left.
   */
  due(options: {
    provider: string;
    now: Date;
    leaseMs: number;
    maxAttempts: number;
    limit: number;
  }) {
    const staleBefore = new Date(options.now.getTime() - options.leaseMs);
    return prisma.webhookEvent.findMany({
      where: {
        provider: options.provider,
        OR: [
          { status: 'RECEIVED' },
          {
            status: 'FAILED',
            attempts: { lt: options.maxAttempts },
            OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: options.now } }],
          },
          {
            status: 'PROCESSING',
            attempts: { lt: options.maxAttempts },
            processingLockedAt: { lt: staleBefore },
          },
        ],
      },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
      take: options.limit,
      select: { id: true },
    });
  },

  /**
   * A-033 - an event whose processing stopped part-way as many times as it may be tried becomes
   * FAILED with the reason, so it is listed for staff instead of being taken over forever.
   */
  async failAbandoned(options: {
    provider: string;
    now: Date;
    leaseMs: number;
    maxAttempts: number;
    errorMessage: string;
  }): Promise<number> {
    const { count } = await prisma.webhookEvent.updateMany({
      where: {
        provider: options.provider,
        status: 'PROCESSING',
        attempts: { gte: options.maxAttempts },
        processingLockedAt: { lt: new Date(options.now.getTime() - options.leaseMs) },
      },
      data: {
        status: 'FAILED',
        processingLockedAt: null,
        nextAttemptAt: null,
        errorMessage: options.errorMessage.slice(0, 1_000),
      },
    });
    return count;
  },

  /**
   * A-033 - Razorpay delivered a FAILED event again: it is due at once, whatever its attempts.
   * Predicated on FAILED, so it never disturbs an event being processed or already finished.
   */
  async rearm(id: string): Promise<boolean> {
    const { count } = await prisma.webhookEvent.updateMany({
      where: { id, status: 'FAILED' },
      data: { status: 'RECEIVED', nextAttemptAt: null },
    });
    return count === 1;
  },

  /**
   * A-040 - Razorpay events that failed on every attempt they had: for a person to replay. The
   * latest received 200, and how many there are in all (A-318).
   */
  exhausted(provider: string, maxAttempts: number) {
    const where: Prisma.WebhookEventWhereInput = {
      provider,
      status: 'FAILED',
      attempts: { gte: maxAttempts },
    };
    return cappedRows(
      prisma.webhookEvent.findMany({ where, orderBy: { receivedAt: 'desc' }, take: 200 }),
      prisma.webhookEvent.count({ where }),
    );
  },

  async list(query: WebhookListQuery) {
    const where: Prisma.WebhookEventWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.eventType ? { eventType: query.eventType } : {}),
    };

    const [items, total] = await Promise.all([
      prisma.webhookEvent.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, WEBHOOK_SORTS, [{ receivedAt: 'desc' }]),
        ...skipTake(query),
      }),
      prisma.webhookEvent.count({ where }),
    ]);

    return pageResult(items, total, query);
  },
};

export const settlementRepository = {
  upsert(data: Prisma.SettlementUncheckedCreateInput) {
    return prisma.settlement.upsert({
      where: { providerSettlementId: data.providerSettlementId },
      update: { status: data.status, settledAt: data.settledAt, utr: data.utr },
      create: data,
    });
  },

  addEntry(data: Prisma.SettlementEntryUncheckedCreateInput) {
    return prisma.settlementEntry.create({ data });
  },
};

export const transferReversalRepository = {
  create(data: Prisma.TransferReversalUncheckedCreateInput) {
    return prisma.transferReversal.create({ data });
  },

  /** UX-76 - a reversal's name in its audit rows: the number of the refund it is for, if any. */
  async refundNumberOf(id: string): Promise<string | null> {
    const row = await prisma.transferReversal.findUnique({
      where: { id },
      select: { refund: { select: { refundNumber: true } } },
    });
    return row?.refund?.refundNumber ?? null;
  },

  forTransfer(paymentTransferId: string) {
    return prisma.transferReversal.findMany({ where: { paymentTransferId } });
  },

  /** M2 - moves a reversal to `to` only from a status REVERSAL_PREDECESSORS allows. */
  async advance(
    id: string,
    to: ReversalStatus,
    data: Prisma.TransferReversalUncheckedUpdateManyInput = {},
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.transferReversal.updateMany({
      where: { id, status: { in: [...REVERSAL_PREDECESSORS[to]] } },
      data: { ...data, status: to },
    });
    return count === 1;
  },

  /**
   * H5 - Razorpay reversed a leg with the refund itself. Its reversal is recorded on the row an
   * earlier attempt planned for that leg (one row per refund and leg), but only on a row that
   * holds nothing and will never be sent: CANCELLED (that attempt sent nothing) or FAILED with no
   * reversal of ours behind it. False when the row is anything else, or moved meanwhile.
   */
  async adoptProviderReversal(
    id: string,
    data: { providerReversalId: string; amountPaise: number; processedAt: Date },
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.transferReversal.updateMany({
      where: { id, status: { in: ['CANCELLED', 'FAILED'] }, providerReversalId: null },
      data: { ...data, status: 'PROCESSED' },
    });
    return count === 1;
  },

  /**
   * A-040 - reversals for a person: never answered, or refused by Razorpay. The latest 200, and
   * how many there are in all (A-318).
   */
  needsAttention() {
    const where: Prisma.TransferReversalWhereInput = {
      status: { in: ['PENDING_VERIFICATION', 'FAILED'] },
    };
    return cappedRows(
      prisma.transferReversal.findMany({
        where,
        include: {
          refund: {
            select: {
              refundNumber: true,
              orderId: true,
              order: { select: { orderNumber: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      prisma.transferReversal.count({ where }),
    );
  },
};

/**
 * Everything the split matcher needs to decide which rules touch which lines.
 *
 * Categories are returned WITH THEIR ANCESTORS, resolved from the materialised path, so a rule
 * scoped to "Sofas" also matches a line that only lists "Fabric Sofas".
 */
export interface ProductSplitFacts {
  productId: string;
  brandId: string | null;
  categoryIds: string[];
  collectionIds: string[];
}

export const splitFactsRepository = {
  async forProducts(productIds: string[]): Promise<ProductSplitFacts[]> {
    if (productIds.length === 0) return [];

    const [products, categoryLinks, collectionLinks] = await Promise.all([
      prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, brandId: true },
      }),
      prisma.productCategory.findMany({
        where: { productId: { in: productIds } },
        select: { productId: true, category: { select: { id: true, path: true } } },
      }),
      prisma.collectionProduct.findMany({
        where: { productId: { in: productIds } },
        select: { productId: true, collectionId: true },
      }),
    ]);

    const ancestorSlugs = new Set<string>();
    for (const link of categoryLinks) {
      for (const slug of link.category.path.split('/')) if (slug) ancestorSlugs.add(slug);
    }

    const ancestors = await prisma.category.findMany({
      where: { slug: { in: [...ancestorSlugs] } },
      select: { id: true, slug: true },
    });
    const idBySlug = new Map(ancestors.map((row) => [row.slug, row.id]));

    return products.map((product) => {
      const categoryIds = new Set<string>();

      for (const link of categoryLinks.filter((entry) => entry.productId === product.id)) {
        categoryIds.add(link.category.id);
        for (const slug of link.category.path.split('/')) {
          const id = idBySlug.get(slug);
          if (id) categoryIds.add(id);
        }
      }

      return {
        productId: product.id,
        brandId: product.brandId,
        categoryIds: [...categoryIds],
        collectionIds: collectionLinks
          .filter((entry) => entry.productId === product.id)
          .map((entry) => entry.collectionId),
      };
    });
  },
};
