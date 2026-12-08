import { prisma } from '../config/prisma';

/**
 * R1 — the reports module reaches Prisma only through this file.
 *
 * Reports READ; nothing here writes. Every query is bounded by a date range supplied by the
 * caller and validated at the boundary, because an unbounded aggregate over the order table is a
 * denial of service you write yourself.
 */

/** Half-open (A-082): `from` is the first instant counted, `to` the first one left out. */
export interface ReportRange {
  from: Date;
  to: Date;
}

const within = ({ from, to }: ReportRange) => ({ gte: from, lt: to });

/** Orders that count as revenue: money was actually captured. Drafts and failures are not sales. */
const SOLD = { paymentStatus: { in: ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] } };

export const reportRepository = {
  salesOrders(range: ReportRange) {
    return prisma.order.findMany({
      where: { ...SOLD, placedAt: within(range) },
      select: {
        orderNumber: true,
        placedAt: true,
        status: true,
        paymentStatus: true,
        channel: true,
        placeOfSupply: true,
        subtotalPaise: true,
        discountPaise: true,
        shippingPaise: true,
        taxPaise: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
        roundingPaise: true,
        grandTotalPaise: true,
        paidPaise: true,
        refundedPaise: true,
      },
      orderBy: { placedAt: 'asc' },
    });
  },

  /** Per-line tax, for the HSN summary and for reconciling the order-level tax columns. */
  soldItems(range: ReportRange) {
    return prisma.orderItem.findMany({
      where: { order: { ...SOLD, placedAt: within(range) } },
      select: {
        sku: true,
        productName: true,
        hsnCode: true,
        qty: true,
        taxRateBp: true,
        taxablePaise: true,
        taxPaise: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
        lineTotalPaise: true,
        order: { select: { orderNumber: true, placedAt: true } },
      },
      orderBy: { id: 'asc' },
    });
  },

  transfers(range: ReportRange) {
    return prisma.paymentTransfer.findMany({
      where: { createdAt: within(range) },
      select: {
        id: true,
        amountPaise: true,
        reversedPaise: true,
        reversalReservedPaise: true,
        status: true,
        settlementStatus: true,
        createdAt: true,
        account: { select: { key: true, name: true } },
        payment: { select: { order: { select: { orderNumber: true } } } },
      },
      orderBy: { createdAt: 'asc' },
    });
  },

  /** The reversal rows themselves, so a payout figure can be reconciled without trusting a counter. */
  reversals(range: ReportRange) {
    return prisma.transferReversal.findMany({
      where: { createdAt: within(range), status: 'PROCESSED' },
      select: { amountPaise: true, paymentTransferId: true },
    });
  },

  refunds(range: ReportRange) {
    return prisma.refund.findMany({
      where: { createdAt: within(range) },
      select: {
        refundNumber: true,
        amountPaise: true,
        status: true,
        reason: true,
        speed: true,
        isFullRefund: true,
        createdAt: true,
        processedAt: true,
        order: { select: { orderNumber: true, grandTotalPaise: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  },

  inventoryMovements(range: ReportRange) {
    return prisma.inventoryLedger.findMany({
      where: { createdAt: within(range) },
      select: {
        createdAt: true,
        delta: true,
        balanceAfter: true,
        reason: true,
        refType: true,
        refId: true,
        actorType: true,
        variant: {
          select: { sku: true, product: { select: { name: true } } },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
  },
};
