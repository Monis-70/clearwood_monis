import type { ReconciliationReportDto } from '@shared/types/order';

import { logger } from '../../config/logger';
import { env, splitEnabled } from '../../config/env';
import { payment as paymentDriver } from '../../container';
import type { OrderCapturePolicy, ProviderPayment } from '../../drivers/payment/payment.driver';
import { JobLeaseLostError, JobTimeoutError } from '../../jobs/jobRunner';
import { discountRuleRedemptionRepository } from '../../repositories/discountRuleRedemption.repository';
import {
  CANCELLATION_REFUND_SUFFIX,
  orderRepository,
  stockReservationRepository,
  type OrderWithDetail,
} from '../../repositories/order.repository';
import {
  paymentRepository,
  paymentTransferRepository,
  refundRepository,
  splitAllocationRepository,
} from '../../repositories/payment.repository';
import { returnRepository } from '../../repositories/return.repository';
import { inventoryService } from '../catalog-admin/inventory.service';
import {
  decideOrderPayment,
  isCaptured,
  type OrderPaymentDecision,
} from '../payments/confirmationPolicy';
import { paymentAdminService } from '../payments/paymentAdmin.service';
import { refundStatusFromProvider } from '../payments/paymentStates';
import { splitService } from '../payments/split/split.service';
import { couponRedemptionService } from '../pricing/coupon.redemption.service';
import { discountRuleRedemptionService } from '../pricing/discountRuleRedemption.service';

import { checkoutService, type ConfirmationOutcome } from './checkout.service';
import { runFollowUpNow } from './orderFollowUp.service';
import { COMMITTED_STATUSES, isTerminal, RELEASING_STATUSES } from './orderStateMachine';

/**
 * The safety net.
 *
 * Distributed payment flows fail in the middle: a customer pays and the browser dies before the
 * verify call, the webhook is delayed past our hold window, a transfer request times out after the
 * provider accepted it. Every one of those leaves local state disagreeing with the provider, and
 * the only honest fix is to go and ask.
 *
 * So for each order stuck in PENDING_PAYMENT past its expiry we FETCH THE PROVIDER'S TRUTH FIRST -
 * the Razorpay order and every payment made on it - and decide by the one confirmation policy
 * (`confirmationPolicy`, A-015): confirm it with a captured payment, capture an authorised one in
 * MANUAL mode, keep it while a payment may still be captured, and release it only when none can.
 * Expiring a paid order because our webhook was slow would be the worst possible outcome.
 *
 * Runs every 5 minutes in the clearwood-worker (`payment-reconciliation`, A-028), and on demand
 * from `/admin/orders/reconcile` under the same lease.
 */

type OrderOutcome = 'CONFIRMED' | 'EXPIRED' | 'WAITING' | 'UNREACHABLE' | 'UNCHANGED';

/**
 * A-040 - how often a closed order is asked about again while Razorpay can still capture a
 * payment for it (its capture window, 3 days by default): a dozen looks at most.
 */
const CLOSED_RECHECK_MS = 6 * 60 * 60_000;

/** A-027 - a DRAFT order older than a placement's lease belongs to a placement that died. */
const STALE_DRAFT_MS = 120_000;

/** How far back a cancelled order is looked at for a refund its cancel never asked for. */
const CANCELLED_REFUND_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

interface SweepContext {
  policy: OrderCapturePolicy;
  now: Date;
  /** How soon a waiting order is asked about again, at the latest. */
  recheckMs: number;
}

const EXPIRY_NOTES: Record<Extract<OrderPaymentDecision, { action: 'EXPIRE' }>['reason'], string> =
  {
    NO_PAYMENT: 'reconciliation: Razorpay has no payment for this order',
    ATTEMPTS_ENDED: 'reconciliation: every payment attempt ended and none can be captured any more',
  };

function attemptOf(orderId: string, providerOrderId: string, payment: ProviderPayment) {
  return {
    orderId,
    providerOrderId,
    providerPaymentId: payment.providerPaymentId,
    amountPaise: payment.amountPaise,
  };
}

export const reconciliationService = {
  async run(
    options: {
      olderThanMinutes?: number;
      limit?: number;
      /** The job runner's: renews its lease, and stops a run past its time (A-028). */
      keepAlive?: () => Promise<void>;
    } = {},
  ): Promise<ReconciliationReportDto> {
    const keepAlive = options.keepAlive ?? (async () => undefined);
    const limit = options.limit ?? 100;
    const now = new Date();
    const lapsedBefore = new Date(now.getTime() - (options.olderThanMinutes ?? 0) * 60_000);
    const settings = await paymentAdminService.readSettings();
    const context: SweepContext = {
      policy: { mode: settings.captureMode, windowMinutes: settings.captureWindowMinutes },
      now,
      recheckMs: settings.holdMinutes * 60_000,
    };
    const due = await orderRepository.findPaymentChecksDue(lapsedBefore, now, limit);

    const report: ReconciliationReportDto = {
      scanned: due.length,
      confirmed: 0,
      released: 0,
      expired: 0,
      waiting: 0,
      unreachable: 0,
      capturedWithoutTransfers: [],
      allocationMismatches: [],
      orphanReservations: 0,
      closedChecked: 0,
      refundsRequested: 0,
      transfersRepaired: 0,
      stepsFailed: [],
      draftsExpired: 0,
      reservedMismatches: [],
    };

    /**
     * A-040 - each step is isolated: one that fails is named in the report and logged, and the
     * rest still run. Only the runner's own stop (its timeout, a lost lease) ends the run.
     */
    const step = async (name: string, work: () => Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        if (error instanceof JobTimeoutError || error instanceof JobLeaseLostError) throw error;
        report.stepsFailed.push(name);
        logger.error(
          { err: error, step: name },
          'a reconciliation step failed; the rest still ran',
        );
      }
    };

    for (const order of due) {
      await keepAlive();
      let outcome: OrderOutcome;
      try {
        outcome = await this.reconcileOrder(order, context);
      } catch (error) {
        // M8 - one order never stops the sweep. Every step below is predicated and re-runnable,
        // so an order a step failed on is left consistent and is asked about again next run.
        logger.error(
          { err: error, orderId: order.id },
          'reconciliation could not settle an order — left for the next run',
        );
        await this.askAgainNextRun(order.id, context).catch((scheduleError: unknown) =>
          // Safe to drop: without a new check time the order is simply first again next run.
          logger.warn({ err: scheduleError, orderId: order.id }, 'could not reschedule a check'),
        );
        outcome = 'UNREACHABLE';
      }

      if (outcome === 'CONFIRMED') report.confirmed += 1;
      if (outcome === 'WAITING') report.waiting += 1;
      if (outcome === 'UNREACHABLE') report.unreachable += 1;
      if (outcome === 'EXPIRED') {
        report.expired += 1;
        report.released += 1;
      }
    }

    // A-040 - orders closed while unpaid, inside the capture window: money Razorpay captured after
    // we closed one (a late approval) is found and asked back even when its webhook never came.
    await step('closed orders', async () => {
      const createdAfter = new Date(now.getTime() - context.policy.windowMinutes * 60_000);
      for (const order of await orderRepository.findClosedChecksDue(createdAfter, now, limit)) {
        await keepAlive();
        report.closedChecked += 1;
        try {
          report.refundsRequested += await this.reconcileClosedOrder(order, context);
        } catch (error) {
          logger.error(
            { err: error, orderId: order.id },
            'reconciliation could not ask about a closed order — asked again next run',
          );
        }
      }
    });

    // The Phase 3 sweep - before A-337 a cancel committed its status, then asked for its refund: one
    // that died in between left a cancelled order holding money with nothing to send it back. A
    // cancel now raises its refund in its own transaction; the orders an earlier release cancelled
    // that way are asked for here. The request is keyed on the order and takes only what is still
    // held, so it is made once.
    await step('cancellation refunds', async () => {
      const since = new Date(now.getTime() - CANCELLED_REFUND_LOOKBACK_MS);
      const { refundService } = await import('../payments/refund/refund.service');
      for (const order of await orderRepository.cancelledWithoutRefund(since, limit)) {
        await keepAlive();
        try {
          const captured = await paymentRepository.capturedFor(order.id);
          if (!captured) continue;
          const refund = await refundService.requestCancellationRefund(order.id, {
            paymentId: captured.id,
            reason: order.cancelReason ?? 'CUSTOMER_REQUEST',
            note: 'Asked for by reconciliation: the cancel did not get to it.',
            requestedByType: 'SYSTEM',
            clientReference: `${order.orderNumber}${CANCELLATION_REFUND_SUFFIX}`,
          });
          if (refund) report.refundsRequested += 1;
        } catch (error) {
          logger.error(
            { err: error, orderId: order.id },
            'could not ask for a cancelled order’s refund — asked again next run',
          );
        }
      }
    });

    /* Ledger anomalies that need a human even when no order was swept. */

    await step('transfers', async () => {
      const capturedWithoutTransfers = await paymentRepository.capturedWithoutTransfers();
      report.capturedWithoutTransfers = capturedWithoutTransfers.map((row) => row.orderId);
      const live = COMMITTED_STATUSES.filter((status) => !isTerminal(status));
      // What `splitService.createTransfers` needs before it makes any leg.
      const canTransfer = splitEnabled && paymentDriver.capabilities().supportsSplit;

      for (const row of capturedWithoutTransfers) {
        const allocations = await splitAllocationRepository.sumForOrder(row.orderId);
        const transfers = await paymentTransferRepository.sumForPayment(row.id);

        if ((allocations._sum.amountPaise ?? 0) !== (transfers._sum.amountPaise ?? 0)) {
          report.allocationMismatches.push(row.orderId);
        }

        // A-040 - repaired, not only reported: the confirming payment's follow-up steps make its
        // legs. An order with more than one captured payment is left to a person, and so is one
        // whose legs this server cannot make (Route off here, or a driver with no split): made due
        // for them, its steps would run again on every pass and make nothing.
        const captured = (await paymentRepository.forOrder(row.orderId)).filter(
          (payment) => payment.status === 'CAPTURED',
        );
        if (
          canTransfer &&
          captured.length === 1 &&
          (await orderRepository.scheduleTransferRepair(row.orderId, row.id, live, now))
        ) {
          report.transfersRepaired += 1;
        }
      }
    });

    await step('orphan reservations', async () => {
      // The Phase 3 sweep - a hold a closed order still keeps (its release failed, or the process
      // died between the close and the release) is given back here, not only counted.
      const closed = ['CANCELLED', 'EXPIRED', 'PAYMENT_FAILED', 'REFUNDED'];
      for (const hold of await stockReservationRepository.heldForOrdersIn(closed, limit)) {
        await keepAlive();
        await inventoryService
          .releaseHold(hold, 'RELEASED', 'RECONCILED_ORPHAN')
          .catch((error: unknown) =>
            logger.error(
              { err: error, reservationId: hold.id, variantId: hold.variantId },
              'an orphan hold could not be given back; it is counted, and tried again next run',
            ),
          );
      }
      report.orphanReservations = await stockReservationRepository.countOrphans(
        new Date(now.getTime() - STALE_DRAFT_MS),
      );

      // L5 - a coupon slot a closed order still holds (its release failed after the close) goes
      // back too: nothing else ever releases it, and a limited coupon would lose the use for good.
      for (const hold of await stockReservationRepository.couponHoldsOfClosedOrders(
        RELEASING_STATUSES,
        limit,
      )) {
        await keepAlive();
        await couponRedemptionService
          .release(hold.id)
          .catch((error: unknown) =>
            logger.error(
              { err: error, redemptionId: hold.id, orderId: hold.orderId },
              'a coupon slot a closed order holds could not be given back; tried again next run',
            ),
          );
      }

      // A-276 - and so do the uses of discount rules a closed order still holds (F2): each goes
      // back once, through the RESERVED → RELEASED write, so a limited rule never loses a use.
      for (const orderId of await discountRuleRedemptionRepository.ordersHoldingUsesIn(
        RELEASING_STATUSES,
        limit,
      )) {
        await keepAlive();
        await discountRuleRedemptionService
          .release(orderId)
          .catch((error: unknown) =>
            logger.error(
              { err: error, orderId },
              'the discount rule uses a closed order holds could not be given back; tried again next run',
            ),
          );
      }
    });

    // A-027 - a DRAFT order is a placement in flight; one this old died before it finished (only
    // possible before placement became one transaction). It expires and gives its holds back.
    await step('stale drafts', async () => {
      const before = new Date(now.getTime() - STALE_DRAFT_MS);
      for (const draft of await orderRepository.staleDrafts(before, limit)) {
        await keepAlive();
        const closed = await checkoutService.closeUnpaid(draft, 'EXPIRED', {
          note: 'reconciliation: a placement that never finished',
          actorType: 'SYSTEM',
          data: { paymentStatus: 'EXPIRED' },
        });
        if (!closed) continue;
        await checkoutService.releaseHolds(closed, 'PLACEMENT_DIED');
        report.draftsExpired += 1;
      }
    });

    await step('reserved stock', async () => {
      report.reservedMismatches = await stockReservationRepository.reservedMismatches();
    });

    // A-010 - a confirmed order whose hold never became a sale (its consume failed) is retried
    // here; whatever still fails stays in the needs-attention queue. A terminal order's leftover
    // hold is an orphan for a person, never a sale to record now.
    await step('holds', async () => {
      const consuming = COMMITTED_STATUSES.filter((status) => !isTerminal(status));
      for (const hold of await stockReservationRepository.heldForOrdersIn(consuming)) {
        await inventoryService
          .consume(hold, {
            refType: 'ORDER',
            refId: hold.orderId,
            note: `order ${hold.order.orderNumber} (reconciliation)`,
          })
          .catch((error: unknown) =>
            logger.error(
              { err: error, reservationId: hold.id, variantId: hold.variantId },
              'a confirmed order still could not consume its stock reservation',
            ),
          );
      }
    });

    // H4 - the only thing allowed to resolve an unverified refund.
    await step('refunds', async () => {
      await this.verifyPendingRefunds({ limit, keepAlive });
    });

    // A-165 - a booked refund whose units did not all go back on sale is finished here: each line
    // goes back once, so the retry never adds a unit twice. What still fails stays on the
    // attention queue (REFUND_NOT_RESTOCKED). The Part C sweep (class 4) - and so is a completed
    // return's, whose resellable units' stock change failed at its completion (only logged then).
    await step('restocks', async () => {
      const { refundService } = await import('../payments/refund/refund.service');
      for (const due of await refundRepository.restockDue(limit)) {
        await keepAlive();
        await refundService.restock(due.id, { actorType: 'SYSTEM' });
      }
      const { returnService } = await import('../fulfilment/return.service');
      for (const due of await returnRepository.restockDue(limit)) {
        await keepAlive();
        await returnService.restock(await returnService.getByNumber(due.returnNumber), {
          actorType: 'SYSTEM',
        });
      }
    });

    // A-018 - transfer legs not settled, and reversals with no answer, settled with Razorpay.
    await step('transfer legs', async () => {
      await splitService.reconcileTransfers({ now, limit });
    });
    await step('reversals', async () => {
      const { refundService } = await import('../payments/refund/refund.service');
      await refundService.verifyPendingReversals(now, { limit, keepAlive });
    });

    return report;
  },

  /**
   * A-040 - a closed order Razorpay may still have taken money for: every payment it reports
   * captured is recorded on the order and its refund asked for (A-016, through confirmPayment);
   * an authorised one is left for Razorpay to capture (then its capture is found here, or comes
   * by webhook) or to let lapse. Asked again later until the capture window ends. Returns how
   * many refunds this asked for.
   */
  async reconcileClosedOrder(order: OrderWithDetail, context: SweepContext): Promise<number> {
    // Asked again later whatever happens below, so a failing order never blocks the batch.
    await orderRepository.scheduleClosedCheck(
      order.id,
      new Date(context.now.getTime() + CLOSED_RECHECK_MS),
    );

    const attempts = await paymentRepository.forOrder(order.id);
    const providerOrderId = attempts.find((row) => row.providerOrderId)?.providerOrderId ?? null;
    if (!providerOrderId) return 0;

    const providerOrder = await paymentDriver.fetchOrder(providerOrderId);
    if (providerOrder.status === 'created') return 0;

    let requested = 0;
    for (const payment of await paymentDriver.fetchOrderPayments(providerOrderId)) {
      if (!isCaptured(payment)) continue;
      if ((await this.confirmWith(order, providerOrderId, payment)) === 'REFUND_REQUESTED') {
        requested += 1;
      }
    }
    return requested;
  },
  /** One order, decided by the confirmation policy from what Razorpay reports (A-015). */
  async reconcileOrder(order: OrderWithDetail, context: SweepContext): Promise<OrderOutcome> {
    const attempts = await paymentRepository.forOrder(order.id);
    const providerOrderId = attempts.find((row) => row.providerOrderId)?.providerOrderId ?? null;

    // Razorpay was never given this order, so nobody can have paid it.
    if (!providerOrderId) {
      return this.expire(order, 'reconciliation: no Razorpay order was made for this order');
    }

    let payments: ProviderPayment[];
    let decision: OrderPaymentDecision;
    try {
      const providerOrder = await paymentDriver.fetchOrder(providerOrderId);
      payments =
        providerOrder.status === 'created'
          ? []
          : await paymentDriver.fetchOrderPayments(providerOrderId);
      decision = decideOrderPayment({
        providerOrderStatus: providerOrder.status,
        payments,
        policy: context.policy,
        placedAt: order.placedAt ?? order.createdAt,
        now: context.now,
      });
    } catch (error) {
      // If Razorpay cannot be asked we leave the order alone rather than guess.
      logger.warn(
        { err: error, orderId: order.id },
        'could not reach the provider during reconciliation — order left untouched',
      );
      await this.askAgainNextRun(order.id, context);
      return 'UNREACHABLE';
    }

    switch (decision.action) {
      case 'CONFIRM': {
        // A-029 - counted only when this run confirmed it; a second captured payment is refunded.
        let confirmed = false;
        for (const payment of decision.captured) {
          if ((await this.confirmWith(order, providerOrderId, payment)) === 'CONFIRMED') {
            confirmed = true;
          }
        }
        return confirmed ? 'CONFIRMED' : 'UNCHANGED';
      }
      case 'CAPTURE':
        return this.captureAndConfirm(order, providerOrderId, decision.payment, context);
      case 'WAIT':
        // Recorded, so staff see a payment authorised and waiting for its capture.
        for (const payment of payments.filter((entry) => entry.status === 'authorized')) {
          const row = await paymentRepository.attemptFor(
            attemptOf(order.id, providerOrderId, payment),
          );
          await paymentRepository.advance(row.id, 'AUTHORIZED', { authorizedAt: context.now });
        }
        await this.recheckLater(order.id, decision.until, context);
        return 'WAITING';
      case 'EXPIRE':
        // A-031 - an order verify asked about early is never given up before its hold lapses.
        if (order.expiresAt && order.expiresAt > context.now) {
          await orderRepository.schedulePaymentCheck(order.id, order.expiresAt);
          return 'WAITING';
        }
        return this.expire(order, EXPIRY_NOTES[decision.reason]);
    }
  },

  /**
   * Confirms with a captured Razorpay payment; confirmPayment refunds a second one (A-016). This
   * runs in the worker, so what follows a confirmation runs now (A-029).
   */
  async confirmWith(
    order: OrderWithDetail,
    providerOrderId: string,
    payment: ProviderPayment,
  ): Promise<ConfirmationOutcome> {
    const row = await paymentRepository.attemptFor(attemptOf(order.id, providerOrderId, payment));
    const { outcome } = await checkoutService.confirmPayment({
      orderId: order.id,
      paymentId: row.id,
      providerPaymentId: payment.providerPaymentId,
      method: payment.method,
      methodDetail: payment.methodDetail,
      // Razorpay captures the whole authorised amount or nothing.
      capturedPaise: payment.amountPaise,
      feePaise: payment.feePaise,
      source: 'RECONCILIATION',
    });
    if (outcome === 'CONFIRMED') await runFollowUpNow(order.id);
    return outcome;
  },

  /**
   * MANUAL capture mode: captures an authorised payment, then confirms with it. The attempt is
   * recorded AUTHORIZED first. A capture whose outcome is unknown is never re-sent blind (M1): the
   * next run lists the order's payments again, confirms if Razorpay did capture it, and asks for
   * the capture again only while Razorpay still reports the payment `authorized`.
   */
  async captureAndConfirm(
    order: OrderWithDetail,
    providerOrderId: string,
    payment: ProviderPayment,
    context: SweepContext,
  ): Promise<OrderOutcome> {
    const row = await paymentRepository.attemptFor(attemptOf(order.id, providerOrderId, payment));
    await paymentRepository.advance(row.id, 'AUTHORIZED', { authorizedAt: context.now });

    let captured: ProviderPayment;
    try {
      captured = await paymentDriver.capturePayment(payment.providerPaymentId, payment.amountPaise);
    } catch (error) {
      logger.warn(
        { err: error, orderId: order.id, providerPaymentId: payment.providerPaymentId },
        'capturing an authorised payment failed — Razorpay is asked again on the next run',
      );
      await this.askAgainNextRun(order.id, context);
      return 'UNREACHABLE';
    }

    if (!isCaptured(captured)) {
      await this.recheckLater(order.id, null, context);
      return 'WAITING';
    }
    return (await this.confirmWith(order, providerOrderId, captured)) === 'CONFIRMED'
      ? 'CONFIRMED'
      : 'UNCHANGED';
  },

  async expire(order: OrderWithDetail, note: string): Promise<OrderOutcome> {
    // A-016 — closed first; a payment captured in the meantime keeps the order and its holds.
    const closed = await checkoutService.closeUnpaid(order, 'EXPIRED', {
      note,
      actorType: 'SYSTEM',
      data: { paymentStatus: 'EXPIRED' },
    });
    if (!closed) return 'UNCHANGED';

    await checkoutService.releaseHolds(closed, 'RECONCILED_EXPIRED');
    // Razorpay was asked just now: the closed-order sweep looks again later, not this run.
    await orderRepository.scheduleClosedCheck(order.id, new Date(Date.now() + CLOSED_RECHECK_MS));
    return 'EXPIRED';
  },

  /** A waiting order is asked about again when its window ends or after the hold, if sooner. */
  async recheckLater(orderId: string, until: Date | null, context: SweepContext): Promise<void> {
    const soonest = context.now.getTime() + context.recheckMs;
    const at = until ? Math.min(until.getTime(), soonest) : soonest;
    await orderRepository.schedulePaymentCheck(orderId, new Date(at));
  },

  /**
   * Asked about again on the next run, but behind every order not yet asked about (those sort
   * first), so an order Razorpay keeps failing on never holds up the rest of a bounded batch.
   */
  async askAgainNextRun(orderId: string, context: SweepContext): Promise<void> {
    await orderRepository.schedulePaymentCheck(orderId, context.now);
  },

  /**
   * H4 - asks the provider what actually happened to refunds we could not confirm.
   *
   * A PENDING_VERIFICATION refund is money in limbo: the call may have succeeded, may not have.
   * Nothing else in the system may touch it — not the API, not the admin UI, not a retry button —
   * because every one of those would be guessing. This asks, and converges to the truth.
   *
   * Stale execution locks are reclaimed here for the same reason: a worker that died holding a lock
   * leaves a refund that looks busy forever, and only something that can verify provider state is
   * entitled to decide the lock is dead.
   */
  async verifyPendingRefunds(
    options: { limit?: number; keepAlive?: () => Promise<void> } = {},
  ): Promise<{ checked: number; resolved: number }> {
    const cutoff = new Date(Date.now() - env.REFUND_LOCK_TIMEOUT_MINUTES * 60_000);
    const candidates = await refundRepository.reclaimStaleLocks(cutoff, options.limit ?? 100);
    const { refundService } = await import('../payments/refund/refund.service');

    let resolved = 0;

    for (const refund of candidates) {
      await options.keepAlive?.();
      const payment = await paymentRepository.findById(refund.paymentId);

      // A-038 (D3) - a cash-on-delivery refund is paid by staff, never by a provider, and its claim
      // recorded the payout: one a crash left PROCESSING is finished from that record.
      if (payment?.provider === 'COD') {
        const claimedAt = new Date();
        if (!(await refundRepository.claimForVerification(refund, claimedAt))) continue;
        try {
          if (refund.payoutReference) {
            await refundService.settleProcessed(refund.id);
          } else {
            await refundService.settleFailed(
              refund.id,
              'No payout was recorded for this cash-on-delivery refund: pay the customer, then ' +
                'record the payout reference.',
            );
          }
          resolved += 1;
        } finally {
          await refundRepository.releaseVerification(refund.id, claimedAt);
        }
        continue;
      }

      if (!payment?.providerPaymentId) continue;

      // A-034 - claimed first: of two runs that read this refund, only one asks and decides.
      const claimedAt = new Date();
      if (!(await refundRepository.claimForVerification(refund, claimedAt))) continue;

      try {
        const reference = refund.clientReference ?? refund.refundNumber;
        // The id when Razorpay gave us one; otherwise our reference, which rides in its notes.
        const match = refund.providerRefundId
          ? await paymentDriver.fetchRefund(refund.providerRefundId)
          : ((await paymentDriver.fetchRefundsForPayment(payment.providerPaymentId)).find(
              (entry) => entry.clientReference === reference,
            ) ?? null);

        if (!match) {
          /**
           * H7 - the provider has no such refund, so nothing moved and the held capacity goes
           * back. This is the ONLY place a held reservation may be released without the
           * provider's answer, because it is the only place that has asked the provider.
           */
          await refundService.settleFailed(
            refund.id,
            'Verified with the provider: no refund was created',
          );
          logger.info(
            { refundNumber: refund.refundNumber },
            'reconciliation verified a pending refund as never created — capacity released',
          );
          resolved += 1;
          continue;
        }

        if (!refund.providerRefundId) {
          await refundRepository.adoptProviderId(refund.id, match.providerRefundId);
        }

        // A-013 - booked only when processed; a failed one is never adopted as paid.
        const outcome = refundStatusFromProvider(match.status);
        if (outcome === 'PROCESSED') {
          await refundService.settleProcessed(refund.id);
          resolved += 1;
        } else if (outcome === 'FAILED') {
          await refundService.settleFailed(refund.id, 'Verified with Razorpay: the refund failed.');
          resolved += 1;
        } else if (refund.status === 'PENDING_VERIFICATION') {
          // Razorpay holds it and is still processing it: known to exist, it waits like any
          // refund Razorpay answered `pending`, its capacity still held.
          await refundRepository.advance(refund.id, 'PROCESSING', { executionLockedAt: null });
        }

        logger.info(
          { refundNumber: refund.refundNumber, providerRefundId: match.providerRefundId, outcome },
          'reconciliation verified a refund with the provider',
        );
      } catch (error) {
        // Still cannot reach the provider: leave it exactly as it is. Guessing is the one thing
        // that must not happen here.
        logger.warn(
          { refundNumber: refund.refundNumber, err: error },
          'could not verify a pending refund — left for the next sweep',
        );
      } finally {
        // The claim goes back whatever happened; the settle paths cleared it already, and then
        // this matches nothing.
        await refundRepository.releaseVerification(refund.id, claimedAt);
      }
    }

    return { checked: candidates.length, resolved };
  },
};
