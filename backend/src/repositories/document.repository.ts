import { randomBytes } from 'node:crypto';

import type { Prisma } from '@prisma/client';

import type { NotificationLogQuery } from '@shared/schemas/fulfilment';

import { prisma } from '../config/prisma';

import { orderBy, pageResult, skipTake } from './helpers';

/** R1 — documents, numbering and notification logs reach Prisma only through this file. */

/** H2 (A-106): what the notification log sorts by; otherwise the newest first. */
const NOTIFICATION_LOG_SORTS = ['createdAt', 'sentAt', 'event', 'channel', 'status'] as const;

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * A-079 - which of an order's tax invoices is ITS invoice: the keyed one (`taxInvoiceOrderId`),
 * else the earliest. Only an order two issues raced for before A-079 has more than one: the
 * backfill keys its earliest, the ledger checks it, and staff cancel the other by a credit note.
 */
const ITS_INVOICE_FIRST: Prisma.OrderDocumentOrderByWithRelationInput[] = [
  { taxInvoiceOrderId: { sort: 'desc', nulls: 'last' } },
  { issuedAt: 'asc' },
  { id: 'asc' },
];

/** A fence of `moveTaxInvoiceKey` found the key moved meanwhile: its transaction rolls back. */
class KeyMoveRefused extends Error {}

export const documentRepository = {
  findById(id: string) {
    return prisma.orderDocument.findUnique({ where: { id } });
  },

  findByNumber(documentNumber: string) {
    return prisma.orderDocument.findUnique({ where: { documentNumber } });
  },

  /**
   * A tax invoice is issued once and never regenerated — if the figures change, a credit note is
   * issued instead. So the existence check is the important half of this repository. Pass the
   * transaction to read what it sees under the order's lock (A-079).
   *
   * A-079 - the order's invoice is its keyed one, else its earliest (`ITS_INVOICE_FIRST`): what a
   * replay of the issue answers, the shopper downloads and a credit note is issued against.
   */
  findForOrder(orderId: string, type: string, db: Db = prisma) {
    return db.orderDocument.findFirst({
      where: { orderId, type },
      orderBy: ITS_INVOICE_FIRST,
    });
  },

  findForShipment(shipmentId: string, type: string) {
    return prisma.orderDocument.findFirst({
      where: { shipmentId, type },
      orderBy: { issuedAt: 'desc' },
    });
  },

  /** A refund's credit note: one per refund (`refundId` is unique). */
  findForRefund(refundId: string, db: Db = prisma) {
    return db.orderDocument.findUnique({ where: { refundId } });
  },

  listForOrder(orderId: string, type?: string) {
    return prisma.orderDocument.findMany({
      where: { orderId, ...(type ? { type } : {}) },
      orderBy: { issuedAt: 'desc' },
    });
  },

  create(data: Prisma.OrderDocumentUncheckedCreateInput, tx: Prisma.TransactionClient = prisma) {
    return tx.orderDocument.create({ data });
  },

  /**
   * A-079 - records the stored PDF of a document issued without it, fenced on `checksum IS NULL`:
   * only the first render to finish completes the row; false when another did first.
   */
  async completeRender(id: string, checksum: string, sizeBytes: number): Promise<boolean> {
    const { count } = await prisma.orderDocument.updateMany({
      where: { id, checksum: null },
      data: { checksum, sizeBytes },
    });
    return count === 1;
  },

  /**
   * A-079 - the orders, by id after `after`, that have a tax invoice carrying no
   * `taxInvoiceOrderId` (issued before A-079, or by the previous release while it deployed).
   */
  async ordersWithUnkeyedInvoices(limit: number, after?: string): Promise<string[]> {
    const rows = await prisma.orderDocument.groupBy({
      by: ['orderId'],
      where: {
        type: 'TAX_INVOICE',
        taxInvoiceOrderId: null,
        ...(after ? { orderId: { gt: after } } : {}),
      },
      orderBy: { orderId: 'asc' },
      take: limit,
    });
    return rows.map((row) => row.orderId);
  },

  /** An order's tax invoices, the earliest first (one, unless an old race issued two). */
  taxInvoicesOf(orderId: string) {
    return prisma.orderDocument.findMany({
      where: { orderId, type: 'TAX_INVOICE' },
      orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        documentNumber: true,
        taxInvoiceOrderId: true,
        order: { select: { orderNumber: true } },
      },
    });
  },

  /** A-079 - keys an order's tax invoice, fenced on it carrying no key yet; false when it did. */
  async keyTaxInvoice(id: string, orderId: string): Promise<boolean> {
    const { count } = await prisma.orderDocument.updateMany({
      where: { id, type: 'TAX_INVOICE', taxInvoiceOrderId: null },
      data: { taxInvoiceOrderId: orderId },
    });
    return count === 1;
  },

  /**
   * A-079 - moves an order's tax-invoice key from one of its invoices to another, in one
   * transaction fenced on both rows: the key still on `fromId`, none on `toId`. False, with nothing
   * changed, when either moved meanwhile. (The key is unique, so it must leave `fromId` first.)
   */
  async moveTaxInvoiceKey(fromId: string, toId: string, orderId: string): Promise<boolean> {
    try {
      await prisma.$transaction(async (tx) => {
        const off = await tx.orderDocument.updateMany({
          where: { id: fromId, orderId, type: 'TAX_INVOICE', taxInvoiceOrderId: { not: null } },
          data: { taxInvoiceOrderId: null },
        });
        if (off.count !== 1) throw new KeyMoveRefused();
        const on = await tx.orderDocument.updateMany({
          where: { id: toId, orderId, type: 'TAX_INVOICE', taxInvoiceOrderId: null },
          data: { taxInvoiceOrderId: orderId },
        });
        if (on.count !== 1) throw new KeyMoveRefused();
      });
      return true;
    } catch (error) {
      if (error instanceof KeyMoveRefused) return false;
      throw error;
    }
  },

  /** Every stored document's key, for the one-off `documents:privatise` audit. */
  async listStorageKeys(): Promise<string[]> {
    const rows = await prisma.orderDocument.findMany({
      select: { storageKey: true },
      orderBy: { issuedAt: 'asc' },
    });
    return rows.map((row) => row.storageKey);
  },
};

/* ------------------------------------------------------------- numbering */

/** A cuid-shaped id for a series row this repository creates (Prisma makes the others). */
function seriesRowId(): string {
  return `c${Date.now().toString(36)}${randomBytes(8).toString('hex')}`;
}

export const documentSequenceRepository = {
  /**
   * A-079 - creates a series that does not exist yet, at 0 (its first number is 1), committed on
   * its own; a series that exists is left as it is. Call it BEFORE the transaction that allocates
   * from the series: a series row created inside a transaction that rolls back takes with it the
   * locks of the allocations waiting for it, which InnoDB hands them back as gap locks, and they
   * deadlock each other inserting the row again. A row that exists only queues them.
   */
  async ensure(key: string, prefix: string): Promise<void> {
    const existing = await prisma.documentSequence.findUnique({
      where: { key },
      select: { id: true },
    });
    if (existing) return;

    await prisma.$executeRaw`
      INSERT INTO DocumentSequence (id, \`key\`, prefix, lastNumber, updatedAt)
      VALUES (${seriesRowId()}, ${key}, ${prefix}, 0, ${new Date()})
      ON DUPLICATE KEY UPDATE lastNumber = lastNumber`;
  },

  /**
   * A-079 - the next number of a series, gapless and never repeated, allocated INSIDE the caller's
   * transaction: one atomic statement (`INSERT … ON DUPLICATE KEY UPDATE lastNumber + 1`, which
   * also creates a new series at 1) takes the series row's lock and holds it to the caller's
   * commit, so concurrent allocations queue on it, and one whose transaction rolls back gives its
   * number back. The read that follows sees the caller's own increment. A compare-and-set loop
   * cannot do this: inside a REPEATABLE READ transaction its re-read sees its own snapshot. The
   * caller creates a new series first (`ensure`), outside its transaction.
   *
   * Without a transaction (shipment and return numbers), a short one of its own.
   */
  async next(key: string, prefix: string, tx?: Prisma.TransactionClient): Promise<number> {
    if (!tx) return prisma.$transaction((own) => this.next(key, prefix, own));

    const now = new Date();
    await tx.$executeRaw`
      INSERT INTO DocumentSequence (id, \`key\`, prefix, lastNumber, updatedAt)
      VALUES (${seriesRowId()}, ${key}, ${prefix}, 1, ${now})
      ON DUPLICATE KEY UPDATE lastNumber = lastNumber + 1, updatedAt = ${now}`;

    const { lastNumber } = await tx.documentSequence.findUniqueOrThrow({
      where: { key },
      select: { lastNumber: true },
    });
    return lastNumber;
  },
};

/* --------------------------------------------------------- notifications */

export const notificationRepository = {
  findTemplate(event: string, channel: string) {
    return prisma.notificationTemplate.findUnique({
      where: { event_channel: { event, channel } },
    });
  },

  listTemplates() {
    return prisma.notificationTemplate.findMany({
      orderBy: [{ event: 'asc' }, { channel: 'asc' }],
    });
  },

  /**
   * `client`: the save's own transaction, which also stores its audit row (A-128). The template as
   * it stands is read first under its row's lock (`findTemplateForUpdate`).
   */
  upsertTemplate(
    event: string,
    channel: string,
    data: { subject?: string | null; body: string; isActive: boolean },
    client: Prisma.TransactionClient = prisma,
  ) {
    return client.notificationTemplate.upsert({
      where: { event_channel: { event, channel } },
      create: { event, channel, ...data },
      update: { ...data, version: { increment: 1 } },
    });
  },

  /** A-128 (S3) - a template, read under its row's lock in the caller's transaction. */
  async findTemplateForUpdate(event: string, channel: string, tx: Prisma.TransactionClient) {
    await tx.$queryRaw`
      SELECT id FROM NotificationTemplate WHERE event = ${event} AND channel = ${channel} FOR UPDATE`;
    return tx.notificationTemplate.findUnique({ where: { event_channel: { event, channel } } });
  },

  log(data: Prisma.NotificationLogUncheckedCreateInput) {
    return prisma.notificationLog.create({ data });
  },

  /** A-029 - whether an order's event was ever dispatched (sent, failed or skipped). */
  async hasLogFor(event: string, orderId: string): Promise<boolean> {
    return (await prisma.notificationLog.count({ where: { event, orderId } })) > 0;
  },

  markSent(id: string) {
    return prisma.notificationLog.update({
      where: { id },
      data: { status: 'SENT', sentAt: new Date() },
    });
  },

  markFailed(id: string, error: string) {
    return prisma.notificationLog.update({
      where: { id },
      data: { status: 'FAILED', error: error.slice(0, 500) },
    });
  },

  async listLogs(query: NotificationLogQuery) {
    const where: Prisma.NotificationLogWhereInput = {
      ...(query.event ? { event: query.event } : {}),
      ...(query.channel ? { channel: query.channel } : {}),
      ...(query.status ? { status: query.status } : {}),
    };

    const [items, total] = await Promise.all([
      prisma.notificationLog.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, NOTIFICATION_LOG_SORTS, [{ createdAt: 'desc' }]),
        ...skipTake(query),
      }),
      prisma.notificationLog.count({ where }),
    ]);

    return pageResult(items, total, query);
  },
};

/* ------------------------------------------------------------ order notes */

export const orderNoteRepository = {
  listFor(orderId: string, customerVisibleOnly = false) {
    return prisma.orderNote.findMany({
      where: { orderId, ...(customerVisibleOnly ? { isCustomerVisible: true } : {}) },
      orderBy: { createdAt: 'desc' },
    });
  },

  create(data: Prisma.OrderNoteUncheckedCreateInput) {
    return prisma.orderNote.create({ data });
  },
};
