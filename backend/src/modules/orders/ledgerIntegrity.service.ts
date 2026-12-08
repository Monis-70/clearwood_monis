import type { LedgerCheckUnit, OrderStatus, ShipmentStatus, TransferStatus } from '@shared/enums';
import type { LedgerCheckDto } from '@shared/types/order';

import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { orderRepository, stockReservationRepository } from '../../repositories/order.repository';
import {
  paymentRepository,
  paymentTransferRepository,
  refundRepository,
  splitAllocationRepository,
} from '../../repositories/payment.repository';
import { AppError } from '../../utils/AppError';
import { COD_VOID_STATUSES, isDispatched, isVoid } from '../fulfilment/shipmentStateMachine';
import { RESERVED_REVERSAL_STATUSES } from '../payments/paymentStates';

import { COMMITTED_STATUSES } from './orderStateMachine';

/** Legs Razorpay paid out to the partner, whatever has been reversed since. */
const PAID_OUT: readonly TransferStatus[] = ['PROCESSED', 'PARTIALLY_REVERSED', 'REVERSED'];

/**
 * L4 — money movement is double-entry and replayable, so it must BALANCE.
 *
 * Every check below is a statement that should be true of any healthy order. If one fails, the
 * report says precisely which number disagreed with which, because "the ledger is broken" is not
 * something anyone can act on at 2am.
 *
 * This is deliberately a read-only verifier. It never repairs anything — a discrepancy is a
 * question for a human, and silently "fixing" money is how discrepancies become undetectable.
 */

interface Check {
  name: string;
  ok: boolean;
  expected: number;
  actual: number;
  message: string;
  unit: LedgerCheckUnit;
}

/** BC-42 - every check says what it counts: paise (`money`) or things (`count`). */
function check(
  unit: LedgerCheckUnit,
  name: string,
  expected: number,
  actual: number,
  message: string,
): Check {
  return { name, ok: expected === actual, expected, actual, message, unit };
}

/** A payment that took money, whatever has been refunded since. */
const CAPTURED_FAMILY = ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'];

/** A placement still in flight may hold stock on its DRAFT order for this long (A-003's lease). */
const DRAFT_HOLD_GRACE_MS = 120_000;

export const ledgerIntegrityService = {
  async verifyOrder(orderId: string): Promise<LedgerCheckDto> {
    const order = await orderRepository.findById(orderId);
    if (!order) throw AppError.notFound('Order not found', { orderId });

    const [payments, transfers, allocations, refundSum, reservations] = await Promise.all([
      paymentRepository.forOrder(order.id),
      paymentTransferRepository.forOrder(order.id),
      splitAllocationRepository.forOrder(order.id),
      refundRepository.sumProcessed(order.id),
      stockReservationRepository.forOrder(order.id),
    ]);

    const checks: Check[] = [];

    /* 1. The order's own arithmetic: lines plus cart-level components equal the grand total. */
    const lineTotal = order.items.reduce((sum, item) => sum + item.lineTotalPaise, 0);
    const cartLevel = order.shippingPaise + order.roundingPaise;
    checks.push(
      check(
        'money',
        'lines_sum_to_grand_total',
        order.grandTotalPaise,
        lineTotal + cartLevel,
        'sum(OrderItem.lineTotalPaise) + shipping + rounding must equal Order.grandTotalPaise',
      ),
    );

    /* 2. The frozen breakdown still says what the columns say (L2 has not been violated). */
    const frozen = JSON.parse(order.breakdownJson) as { grandTotalPaise?: number };
    checks.push(
      check(
        'money',
        'frozen_breakdown_matches_columns',
        order.grandTotalPaise,
        frozen.grandTotalPaise ?? -1,
        'breakdownJson.grandTotalPaise must equal Order.grandTotalPaise',
      ),
    );

    /* 3. What the order says it took equals what was actually captured.

       NOTE: refunds do NOT reduce `paidPaise`. They accumulate in `refundedPaise`, so the net is
       `paidPaise - refundedPaise`. This check originally subtracted refunds and passed only
       because Prompt 9A could never process one; executing refunds exposed it. */
    const captured = payments.reduce((sum, row) => sum + row.capturedPaise, 0);
    const refunded = refundSum._sum.amountPaise ?? 0;
    checks.push(
      check(
        'money',
        'paid_equals_captured',
        order.paidPaise,
        captured,
        'sum(Payment.capturedPaise) must equal Order.paidPaise',
      ),
    );

    /* 3b. And nothing may be refunded that was never taken. */
    checks.push(
      check(
        'money',
        'refunded_within_paid',
        Math.min(refunded, order.paidPaise),
        refunded,
        'Order.refundedPaise must never exceed Order.paidPaise',
      ),
    );

    /* 4. At most one captured payment. Two would mean the customer paid twice. */
    const capturedCount = payments.filter((row) => row.status === 'CAPTURED').length;
    checks.push(
      check(
        'count',
        'at_most_one_captured_payment',
        Math.min(capturedCount, 1),
        capturedCount,
        'an order may have at most one CAPTURED payment',
      ),
    );

    /* 4b. A-029 - money taken confirms the order: an order still DRAFT or waiting for payment
           holds no captured payment (a confirmation that stopped between its writes did). */
    const paidPayments = payments.filter((row) => CAPTURED_FAMILY.includes(row.status)).length;
    if (order.status === 'DRAFT' || order.status === 'PENDING_PAYMENT') {
      checks.push(
        check(
          'count',
          'captured_payment_confirms_order',
          0,
          paidPayments,
          'an order still waiting for its payment must not hold a captured one',
        ),
      );
    }

    /* 4c. A-032 - the order's payment status says captured exactly when a payment took money. */
    if (order.grandTotalPaise > 0) {
      checks.push(
        check(
          'count',
          'payment_status_matches_order',
          paidPayments > 0 ? 1 : 0,
          CAPTURED_FAMILY.includes(order.paymentStatus) ? 1 : 0,
          'Order.paymentStatus must read captured (or refunded) exactly when a payment took money',
        ),
      );
    }

    /* 5. Transfers equal the transferable amount of the captured payment. */
    const capturedPayment = payments.find((row) => row.status === 'CAPTURED');
    const transferred = transfers
      .filter((row) => row.status !== 'FAILED')
      .reduce((sum, row) => sum + row.amountPaise, 0);

    if (capturedPayment && capturedPayment.isTransferable && transfers.length > 0) {
      checks.push(
        check(
          'money',
          'transfers_equal_transferable',
          capturedPayment.capturedPaise,
          transferred +
            transfers.filter((r) => r.status === 'FAILED').reduce((s, r) => s + r.amountPaise, 0),
          'sum(PaymentTransfer.amountPaise) must equal the captured amount',
        ),
      );
    }

    /* 6. Allocations and transfers tell the same story. */
    if (transfers.length > 0) {
      const allocated = allocations
        .filter((row) => row.amountPaise > 0)
        .reduce((sum, row) => sum + row.amountPaise, 0);
      const transferRows = transfers.reduce((sum, row) => sum + row.amountPaise, 0);

      checks.push(
        check(
          'money',
          'allocations_match_transfers',
          allocated,
          transferRows,
          'sum(SplitAllocation) must equal sum(PaymentTransfer) for the payable allocations',
        ),
      );
    }

    /* 7. A finished order holds nothing (L5). */
    const terminal = ['CANCELLED', 'EXPIRED', 'PAYMENT_FAILED', 'REFUNDED'].includes(order.status);
    if (terminal) {
      const stillHeld = reservations.filter((row) => row.status === 'RESERVED').length;
      checks.push(
        check(
          'count',
          'no_orphan_reservations',
          0,
          stillHeld,
          'a terminal order must not be holding any stock',
        ),
      );
    }

    /* 7b. A-010 — a consumed hold moved stock: it points at the ledger row that took it off. */
    checks.push(
      check(
        'count',
        'consumed_reservations_have_ledger_rows',
        0,
        reservations.filter((row) => row.status === 'CONSUMED' && !row.inventoryLedgerIdOnConsume)
          .length,
        'a CONSUMED stock reservation must point at the ORDER_FULFILLED ledger row it wrote',
      ),
    );

    /* 7c. A-010 — a confirmed order has turned every hold into a sale. */
    if (!terminal && COMMITTED_STATUSES.includes(order.status as OrderStatus)) {
      checks.push(
        check(
          'count',
          'committed_order_consumed_its_stock',
          0,
          reservations.filter((row) => row.status === 'RESERVED').length,
          'a confirmed order must not still be holding stock it never took off',
        ),
      );
    }

    /* 7d. A-016 — a closed order keeps no money: whatever was captured for it goes back. */
    if (['CANCELLED', 'EXPIRED', 'PAYMENT_FAILED'].includes(order.status)) {
      checks.push(
        check(
          'money',
          'closed_order_holds_no_money',
          0,
          Math.max(order.paidPaise - order.refundedPaise, 0),
          'a cancelled, expired or failed order must refund everything captured for it',
        ),
      );
    }

    /* 7e. A-027 - a DRAFT order is a placement in flight: one older than a placement's lease
           died, and must not be holding stock. */
    if (order.status === 'DRAFT' && order.createdAt.getTime() < Date.now() - DRAFT_HOLD_GRACE_MS) {
      checks.push(
        check(
          'count',
          'draft_order_holds_no_stock',
          0,
          reservations.filter((row) => row.status === 'RESERVED').length,
          'a DRAFT order whose placement died must not be holding stock',
        ),
      );
    }

    /* ---- H6: every new money path introduced by refund execution ---- */

    /* 8. The refunds that actually processed are exactly what the order claims to have returned. */
    checks.push(
      check(
        'money',
        'processed_refunds_equal_order_refunded',
        order.refundedPaise,
        refunded,
        'sum(Refund.amountPaise where PROCESSED) must equal Order.refundedPaise',
      ),
    );

    /* 8b. A-017 - each line's refund counters are what the booked refunds' items add up to. */
    const bookedItems = await prisma.refundItem.findMany({
      where: { refund: { orderId: order.id, status: 'PROCESSED', capacityConfirmed: true } },
      select: {
        orderItemId: true,
        qty: true,
        amountPaise: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
      },
    });
    for (const item of order.items) {
      const lines = bookedItems.filter((line) => line.orderItemId === item.id);
      const booked = (pick: (line: (typeof lines)[number]) => number) =>
        lines.reduce((sum, line) => sum + pick(line), 0);
      checks.push(
        check(
          'count',
          `refund_lines_match_${item.sku}`,
          booked((line) => line.qty),
          item.refundedQty,
          'OrderItem.refundedQty must equal the units of its booked refunds',
        ),
        check(
          'money',
          `refund_amounts_match_${item.sku}`,
          booked((line) => line.amountPaise),
          item.refundedAmountPaise,
          'OrderItem.refundedAmountPaise must equal the amounts of its booked refunds',
        ),
        /* 8c. A-075 - and so is its tax refunded, head by head: the paise they are apart. */
        check(
          'money',
          `refund_tax_heads_match_${item.sku}`,
          0,
          Math.abs(booked((line) => line.cgstPaise) - item.refundedCgstPaise) +
            Math.abs(booked((line) => line.sgstPaise) - item.refundedSgstPaise) +
            Math.abs(booked((line) => line.igstPaise) - item.refundedIgstPaise),
          'OrderItem.refundedCgst/Sgst/IgstPaise must each equal the tax of its booked refunds',
        ),
      );
    }

    /* 8d. A-036 - the delivery charge and the rounding go back once, as the booked refunds say,
           and no head of tax goes back beyond what the invoice charged: the booked items' tax and
           the booked delivery charges' tax, head by head, against the order's. */
    const bookedRefunds = await prisma.refund.findMany({
      where: { orderId: order.id, status: 'PROCESSED', capacityConfirmed: true },
      select: {
        shippingPaise: true,
        shippingCgstPaise: true,
        shippingSgstPaise: true,
        shippingIgstPaise: true,
        roundingPaise: true,
      },
    });
    const bookedSum = (pick: (refund: (typeof bookedRefunds)[number]) => number) =>
      bookedRefunds.reduce((sum, refund) => sum + pick(refund), 0);
    checks.push(
      check(
        'money',
        'refund_shipping_matches_order',
        bookedSum((refund) => refund.shippingPaise),
        order.refundedShippingPaise,
        'Order.refundedShippingPaise must equal the shipping of its booked refunds',
      ),
      check(
        'money',
        'refund_rounding_matches_order',
        bookedSum((refund) => refund.roundingPaise),
        order.refundedRoundingPaise,
        'Order.refundedRoundingPaise must equal the rounding of its booked refunds',
      ),
    );
    const heads = [
      ['cgst', 'CGST', order.cgstPaise, (line: (typeof bookedItems)[number]) => line.cgstPaise],
      ['sgst', 'SGST', order.sgstPaise, (line: (typeof bookedItems)[number]) => line.sgstPaise],
      ['igst', 'IGST', order.igstPaise, (line: (typeof bookedItems)[number]) => line.igstPaise],
    ] as const;
    const shippingHead = {
      cgst: bookedSum((refund) => refund.shippingCgstPaise),
      sgst: bookedSum((refund) => refund.shippingSgstPaise),
      igst: bookedSum((refund) => refund.shippingIgstPaise),
    };
    for (const [key, label, charged, pick] of heads) {
      const refundedHead =
        bookedItems.reduce((sum, line) => sum + pick(line), 0) + shippingHead[key];
      checks.push(
        check(
          'money',
          `refunded_${key}_within_invoice`,
          Math.min(refundedHead, charged),
          refundedHead,
          `the ${label} booked refunds give back must never exceed the order's ${label}`,
        ),
      );
    }

    /* 8e. A-036 - every refund's parts add up to its amount: items, delivery charge, its tax and
           the rounding. A refund of money the order did not take (A-016) has no parts to add. */
    const refundParts = await prisma.refund.findMany({
      where: { orderId: order.id },
      select: {
        refundNumber: true,
        amountPaise: true,
        shippingPaise: true,
        shippingCgstPaise: true,
        shippingSgstPaise: true,
        shippingIgstPaise: true,
        roundingPaise: true,
        items: { select: { amountPaise: true } },
      },
    });
    for (const refund of refundParts) {
      const parts =
        refund.items.reduce((sum, item) => sum + item.amountPaise, 0) +
        refund.shippingPaise +
        refund.shippingCgstPaise +
        refund.shippingSgstPaise +
        refund.shippingIgstPaise +
        refund.roundingPaise;
      if (refund.items.length === 0 && parts === 0) continue;

      checks.push(
        check(
          'money',
          `refund_parts_sum_to_amount_${refund.refundNumber}`,
          refund.amountPaise,
          parts,
          'a refund’s items, shipping, shipping tax and rounding must add up to Refund.amountPaise',
        ),
      );
    }

    /* 9. Each transfer's reversed total is what its PROCESSED reversals add up to, and no more
          than the transfer itself ever held. One grouped read covers every leg (M8): a query per
          leg would grow with the split. */
    const reversalTotals =
      transfers.length === 0
        ? []
        : await prisma.transferReversal.groupBy({
            by: ['paymentTransferId', 'status'],
            where: { paymentTransferId: { in: transfers.map((transfer) => transfer.id) } },
            _sum: { amountPaise: true },
          });
    const reversedOn = (transferId: string, statuses: readonly string[]): number =>
      reversalTotals
        .filter((row) => row.paymentTransferId === transferId && statuses.includes(row.status))
        .reduce((sum, row) => sum + (row._sum.amountPaise ?? 0), 0);

    for (const transfer of transfers) {
      const reversedSum = reversedOn(transfer.id, ['PROCESSED']);

      checks.push(
        check(
          'money',
          `reversals_match_transfer_${transfer.id.slice(-6)}`,
          transfer.reversedPaise,
          reversedSum,
          'sum(TransferReversal PROCESSED) must equal PaymentTransfer.reversedPaise',
        ),
      );

      checks.push(
        check(
          'money',
          `reversal_within_transfer_${transfer.id.slice(-6)}`,
          Math.min(transfer.reversedPaise, transfer.amountPaise),
          transfer.reversedPaise,
          'PaymentTransfer.reversedPaise must never exceed its amountPaise',
        ),
      );

      /* 9b. A-018 - what a leg holds reserved belongs to reversals still pending on it: every
             terminal reversal outcome confirmed or released its share. */
      checks.push(
        check(
          'money',
          `reversal_reservation_owned_${transfer.id.slice(-6)}`,
          reversedOn(transfer.id, RESERVED_REVERSAL_STATUSES),
          transfer.reversalReservedPaise,
          'PaymentTransfer.reversalReservedPaise must equal the reversals still pending on it',
        ),
      );
    }

    /* 10. A refund never reverses more than its own value.
           NOT equality: when several refunds hit the same order, an earlier one can exhaust the
           transfers and leave a later one with nothing to reverse. That shortfall is the platform's
           to absorb and is legitimate — reversing MORE than the refund never is. */
    const orderRefunds = await prisma.refund.findMany({
      where: { orderId: order.id, status: 'PROCESSED' },
      include: { reversals: { where: { status: 'PROCESSED' } } },
    });

    const hasTransfers = transfers.some((row) => PAID_OUT.includes(row.status as TransferStatus));

    for (const refund of orderRefunds) {
      const reversedForRefund = refund.reversals.reduce((sum, row) => sum + row.amountPaise, 0);

      checks.push(
        check(
          'money',
          `refund_reversals_within_amount_${refund.refundNumber}`,
          Math.min(reversedForRefund, refund.amountPaise),
          reversedForRefund,
          'a refund must never reverse more than its own amount',
        ),
      );

      // With no transferable money there is nothing to reverse, so there must be nothing.
      if (!hasTransfers) {
        checks.push(
          check(
            'money',
            `refund_no_reversals_${refund.refundNumber}`,
            0,
            reversedForRefund,
            'a refund with no transfers must not have reversals',
          ),
        );
      }
    }

    /* 10b. Across the whole order, reversals never exceed what was transferred out. */
    const transferredOut = transfers
      .filter((row) => PAID_OUT.includes(row.status as TransferStatus))
      .reduce((sum, row) => sum + row.amountPaise, 0);
    const reversedTotal = transfers.reduce((sum, row) => sum + row.reversedPaise, 0);

    checks.push(
      check(
        'money',
        'reversed_within_transferred',
        Math.min(reversedTotal, transferredOut),
        reversedTotal,
        'total reversed must never exceed total transferred',
      ),
    );

    /* 11. Nothing is stuck. A refund held for verification, or locked past the timeout, must be
           visible in the needs-attention queue rather than sitting silently. */
    const stuckCutoff = new Date(Date.now() - env.REFUND_LOCK_TIMEOUT_MINUTES * 60_000);
    const stuck = await prisma.refund.count({
      where: {
        orderId: order.id,
        OR: [
          { status: 'PENDING_VERIFICATION', updatedAt: { lt: stuckCutoff } },
          { status: 'PROCESSING', executionLockedAt: { lt: stuckCutoff } },
        ],
      },
    });

    checks.push(
      check(
        'count',
        'no_silently_stuck_refunds',
        0,
        stuck,
        'a refund left PROCESSING or PENDING_VERIFICATION past the lock timeout needs an operator',
      ),
    );

    /* ---- H7: reserved capacity is part of the ceiling, not outside it ---- */

    /* 12. Settled plus reserved never exceeds what was paid. This is the invariant the whole
           reservation mechanism exists to keep, so it is asserted unconditionally. */
    checks.push(
      check(
        'money',
        'refunded_plus_reserved_within_paid',
        Math.min(order.refundedPaise + order.refundReservedPaise, order.paidPaise),
        order.refundedPaise + order.refundReservedPaise,
        'Order.refundedPaise + refundReservedPaise must never exceed paidPaise',
      ),
    );

    /* 13. The same, per transfer. */
    for (const transfer of transfers) {
      checks.push(
        check(
          'money',
          `reversed_plus_reserved_within_transfer_${transfer.id.slice(-6)}`,
          Math.min(transfer.reversedPaise + transfer.reversalReservedPaise, transfer.amountPaise),
          transfer.reversedPaise + transfer.reversalReservedPaise,
          'PaymentTransfer.reversedPaise + reversalReservedPaise must never exceed amountPaise',
        ),
      );
    }

    /* 14. Reserved capacity belongs to a refund that is actually in flight. A reservation with no
           owner is capacity nobody will ever release. */
    if (order.refundReservedPaise > 0) {
      const inFlight = await prisma.refund.count({
        where: {
          orderId: order.id,
          status: { in: ['PROCESSING', 'PENDING_VERIFICATION'] },
          capacityReserved: true,
        },
      });

      checks.push(
        check(
          'count',
          'reservation_is_not_orphaned',
          1,
          inFlight > 0 ? 1 : 0,
          'reserved refund capacity must belong to a refund in PROCESSING or PENDING_VERIFICATION',
        ),
      );
    }

    /* ---- Slice A: fulfilment. Goods rather than money, but the same discipline ---- */

    const shipments = await prisma.shipment.findMany({
      where: { orderId: order.id },
      include: { items: true },
    });

    const liveShipments = shipments.filter((shipment) => shipment.status !== 'CANCELLED');
    // A-043 - what counts against the ordered quantity: forward parcels that are not void
    // (cancelled, back with us, lost), exactly as `shipmentService.remainingQuantities` counts.
    const parcelling = shipments.filter(
      (shipment) => shipment.direction === 'FORWARD' && !isVoid(shipment.status),
    );

    /* 15. A shipment may never carry an item belonging to another order. That would put one
           customer's goods on another customer's parcel. */
    const orderItemIds = new Set(order.items.map((item) => item.id));
    const foreign = shipments
      .flatMap((shipment) => shipment.items)
      .filter((item) => !orderItemIds.has(item.orderItemId)).length;

    checks.push(
      check(
        'count',
        'no_foreign_shipment_items',
        0,
        foreign,
        'every ShipmentItem must reference an OrderItem on this order',
      ),
    );

    // A-078 - units a live refund took off the shipping are owed to nobody.
    const withdrawnByItem = await refundRepository.withdrawnByOrderItem(order.id);

    for (const item of order.items) {
      const shippable = Math.max(
        item.qty - item.cancelledQty - (withdrawnByItem.get(item.id) ?? 0),
        0,
      );

      /* 16. Never ship more than was ordered. */
      const shipped = parcelling
        .flatMap((shipment) => shipment.items)
        .filter((line) => line.orderItemId === item.id)
        .reduce((sum, line) => sum + line.qty, 0);

      checks.push(
        check(
          'count',
          `shipped_within_ordered_${item.sku}`,
          Math.min(shipped, shippable),
          shipped,
          'sum(ShipmentItem.qty) of forward parcels not cancelled, returned or lost must never exceed ordered minus cancelled minus refunded before a parcel took them',
        ),
      );

      /* 17. fulfilledQty is exactly the DISPATCHED sum — not the drafted sum, and not a counter
             that drifts. */
      const dispatched = liveShipments
        .filter((shipment) => shipment.direction === 'FORWARD' && isDispatched(shipment.status))
        .flatMap((shipment) => shipment.items)
        .filter((line) => line.orderItemId === item.id)
        .reduce((sum, line) => sum + line.qty, 0);

      checks.push(
        check(
          'count',
          `fulfilled_matches_dispatched_${item.sku}`,
          Math.min(dispatched, shippable),
          item.fulfilledQty,
          'OrderItem.fulfilledQty must equal the dispatched shipment quantity',
        ),
      );
    }

    /* 17b. A-007 — COD is collected once: the parcels going to the customer carry exactly what
            the order has due, not nothing and not twice. A-038 - cash recorded as collected is no
            longer due, and the parcel that collected it still says so: the parcels carry what is
            due plus what the COD payment has already taken. */
    if (payments.some((row) => row.provider === 'COD')) {
      const collecting = shipments.filter(
        (shipment) =>
          shipment.direction === 'FORWARD' &&
          !COD_VOID_STATUSES.includes(shipment.status as ShipmentStatus),
      );
      const collected = payments
        .filter((row) => row.provider === 'COD')
        .reduce((sum, row) => sum + row.capturedPaise, 0);

      if (collecting.length > 0) {
        checks.push(
          check(
            'money',
            'cod_allocated_equals_due',
            order.duePaise + collected,
            collecting.reduce((sum, shipment) => sum + shipment.codAmountPaise, 0),
            'sum(Shipment.codAmountPaise) of live forward parcels must equal Order.duePaise plus the COD already collected',
          ),
        );
      }
    }

    /* 18. Nothing can come back that never went out. */
    const returns = await prisma.returnRequest.findMany({
      where: { orderId: order.id, status: { notIn: ['REJECTED', 'CANCELLED'] } },
      include: { items: true },
    });

    const deliveredByItem = new Map<string, number>();
    for (const shipment of liveShipments) {
      if (shipment.direction !== 'FORWARD' || shipment.status !== 'DELIVERED') continue;

      for (const line of shipment.items) {
        deliveredByItem.set(
          line.orderItemId,
          (deliveredByItem.get(line.orderItemId) ?? 0) + line.qty,
        );
      }
    }

    for (const item of order.items) {
      const returned = returns
        .flatMap((request) => request.items)
        .filter((line) => line.orderItemId === item.id)
        .reduce((sum, line) => sum + line.qtyRequested, 0);

      if (returned === 0) continue;

      const delivered = deliveredByItem.get(item.id) ?? 0;

      // Staff may accept a return on goods our records never marked delivered (a manual handover),
      // so this only binds once a delivery IS recorded.
      if (delivered === 0) continue;

      checks.push(
        check(
          'count',
          `returned_within_delivered_${item.sku}`,
          Math.min(returned, delivered),
          returned,
          'returned quantity must never exceed delivered quantity',
        ),
      );
    }

    /* ---- Slice B: documents. A tax invoice is a legal statement of the order ---- */

    const documents = await prisma.orderDocument.findMany({
      where: { orderId: order.id },
      orderBy: { issuedAt: 'asc' },
    });

    const invoices = documents.filter((document) => document.type === 'TAX_INVOICE');

    /* 19. The invoice states the order's own total, exactly. A document that disagrees with the
           frozen snapshot is a GST exposure, not a display bug. */
    const invoice = invoices[0];

    if (invoice) {
      checks.push(
        check(
          'money',
          'invoice_total_matches_order',
          order.grandTotalPaise,
          invoice.totalPaise,
          'the tax invoice total must equal Order.grandTotalPaise',
        ),
      );

      checks.push(
        check(
          'money',
          'invoice_tax_matches_order',
          order.cgstPaise + order.sgstPaise + order.igstPaise,
          invoice.taxPaise,
          'the tax invoice tax must equal the order tax',
        ),
      );

      /* 20. One invoice per order. Two would be two demands for the same money. */
      checks.push(
        check(
          'count',
          'one_invoice_per_order',
          1,
          invoices.length,
          'an order may have exactly one tax invoice',
        ),
      );
    }

    /* 21. Each credit note equals the refund it reverses. */
    for (const note of documents.filter((document) => document.type === 'CREDIT_NOTE')) {
      if (!note.refundId) continue;

      const noteRefund = await prisma.refund.findUnique({ where: { id: note.refundId } });
      if (!noteRefund) continue;

      checks.push(
        check(
          'money',
          `credit_note_matches_refund_${noteRefund.refundNumber}`,
          noteRefund.amountPaise,
          note.totalPaise,
          'a credit note must equal the refund it reverses',
        ),
      );
    }

    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      ok: checks.every((entry) => entry.ok),
      checks,
    };
  },

  /** Sweeps a window of orders. Used by the tests and by the admin reconciliation report. */
  async verifyAll(options: { from?: Date; to?: Date; limit?: number } = {}): Promise<{
    checked: number;
    failed: LedgerCheckDto[];
  }> {
    const orders = await prisma.order.findMany({
      where: {
        ...(options.from || options.to
          ? {
              createdAt: {
                ...(options.from ? { gte: options.from } : {}),
                ...(options.to ? { lte: options.to } : {}),
              },
            }
          : {}),
      },
      select: { id: true },
      take: options.limit ?? 200,
      orderBy: { createdAt: 'desc' },
    });

    const failed: LedgerCheckDto[] = [];
    for (const order of orders) {
      const report = await this.verifyOrder(order.id);
      if (!report.ok) failed.push(report);
    }

    return { checked: orders.length, failed };
  },
};
