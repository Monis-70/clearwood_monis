import type { OrderStatus } from '@shared/enums';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { notificationRepository } from '../../repositories/document.repository';
import { orderRepository, type OrderWithDetail } from '../../repositories/order.repository';
import { paymentRepository } from '../../repositories/payment.repository';
import { notificationService } from '../notifications/notification.service';
import { splitService } from '../payments/split/split.service';

import { checkoutService } from './checkout.service';
import { COMMITTED_STATUSES, isTerminal } from './orderStateMachine';

/**
 * A-029 - what follows a confirmation, as steps keyed on the order's state, each safe to run again
 * (any of them may have run before a crash):
 *
 *  1. the holds become the sale, the coupon is spent and the cart converted (A-010) - only while
 *     the order is live; whatever closed it gave its holds back;
 *  2. the Route transfers of the payment that confirmed it (`confirmedPaymentId`): intents first,
 *     each leg sent once, never a share a refund has taken back since (A-018);
 *  3. the confirmation email, once: a NotificationLog row for it means it was sent, tried or
 *     skipped, and it is never sent for an order closed meanwhile.
 *
 * `Order.followUpAt` says they are due. The confirmation sets it in its own transaction, so a
 * process that dies after confirming leaves them due; the clearwood-worker's `order-follow-up`
 * job runs them, and the worker's own callers (webhooks, reconciliation) run them at once. A runner
 * takes an order's steps on a lease; a failure makes them due again after a backoff, with its
 * reason kept on the order.
 */

/** How long one runner holds an order's steps: longer than their provider calls can take. */
export const FOLLOW_UP_LEASE_MS = Math.max(5 * 60_000, 4 * env.PAYMENT_HTTP_TIMEOUT_MS);

/** The wait before failed steps run again: 1, 4, 16, 64 ... minutes, at most 6 hours. */
export function followUpRetryDelayMs(attempts: number): number {
  return Math.min(60_000 * 4 ** Math.max(0, attempts - 1), 6 * 60 * 60_000);
}

export type FollowUpOutcome = 'DONE' | 'FAILED' | 'NOT_DUE';

export interface FollowUpRun {
  checked: number;
  done: number;
  failed: number;
  /** Taken meanwhile by another runner, or no longer due. */
  skipped: number;
}

export const orderFollowUpService = {
  /** The `order-follow-up` job: every order whose steps are due, each isolated from the rest. */
  async runDue(options: {
    limit: number;
    keepAlive?: () => Promise<void>;
    now?: Date;
  }): Promise<FollowUpRun> {
    const due = await orderRepository.followUpsDue(options.now ?? new Date(), options.limit);
    const run: FollowUpRun = { checked: 0, done: 0, failed: 0, skipped: 0 };

    for (const { id } of due) {
      await options.keepAlive?.();
      run.checked += 1;
      try {
        const outcome = await this.runFor(id);
        if (outcome === 'DONE') run.done += 1;
        else if (outcome === 'FAILED') run.failed += 1;
        else run.skipped += 1;
      } catch (error) {
        // M4 - isolated, counted and logged: only the lease's own writes throw here. The steps are
        // still due, or their lease runs out, so a later run takes them again.
        run.failed += 1;
        logger.error({ err: error, orderId: id }, 'order follow-up could not run');
      }
    }

    return run;
  },

  /** Runs an order's due steps on a lease. NOT_DUE: nothing due, or another runner holds them. */
  async runFor(orderId: string, now = new Date()): Promise<FollowUpOutcome> {
    const lease = await orderRepository.claimFollowUp(
      orderId,
      now,
      new Date(now.getTime() + FOLLOW_UP_LEASE_MS),
    );
    if (!lease) return 'NOT_DUE';

    // Read after the claim, so its attempt count includes this attempt.
    const order = await orderRepository.findById(orderId);
    if (!order) return 'NOT_DUE';

    try {
      await this.steps(order);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      logger.error(
        { err: error, orderId, attempts: order.followUpAttempts },
        'order follow-up failed; it runs again later',
      );
      await orderRepository.failFollowUp(
        orderId,
        lease,
        new Date(Date.now() + followUpRetryDelayMs(order.followUpAttempts)),
        message,
      );
      return 'FAILED';
    }

    if (!(await orderRepository.completeFollowUp(orderId, lease))) {
      logger.warn({ orderId }, 'order follow-up finished after its lease ran out');
    }
    return 'DONE';
  },

  async steps(order: OrderWithDetail): Promise<void> {
    const status = order.status as OrderStatus;
    const live = COMMITTED_STATUSES.includes(status) && !isTerminal(status);

    if (live) await checkoutService.commitHolds(order);

    if (order.confirmedPaymentId) {
      const payment = await paymentRepository.findById(order.confirmedPaymentId);
      if (payment?.isTransferable && payment.providerPaymentId) {
        await splitService.createTransfers(order.id, payment.id, payment.providerPaymentId);
      }
    }

    // The confirmation email, once. A paid order's says the money arrived; a cash-on-delivery
    // order, confirmed with nothing paid, gets its own, naming the amount due at the door (A-183).
    // Either one sent, tried or skipped means no other is ever sent for the order.
    if (live) {
      const event = order.confirmedPaymentId
        ? 'ORDER_CONFIRMED'
        : (await paymentRepository.codPaymentFor(order.id))
          ? 'ORDER_CONFIRMED_COD'
          : null;
      if (
        event &&
        !(await notificationRepository.hasLogFor('ORDER_CONFIRMED', order.id)) &&
        !(await notificationRepository.hasLogFor('ORDER_CONFIRMED_COD', order.id))
      ) {
        await notificationService.dispatch(event, { orderId: order.id });
      }
    }
  },
};

/**
 * The steps of an order just confirmed by a caller already in the worker (a webhook, a
 * reconciliation run). Safe to drop a failure here (M4): it is kept on the order and the steps
 * stay due for the `order-follow-up` job; the caller's confirmation stands either way.
 */
export async function runFollowUpNow(orderId: string): Promise<void> {
  await orderFollowUpService
    .runFor(orderId)
    .catch((error: unknown) =>
      logger.warn({ err: error, orderId }, 'follow-up steps left for the order-follow-up job'),
    );
}
