import { randomUUID } from 'node:crypto';

import type { WebhookStatus } from '@shared/enums';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { payment as paymentDriver } from '../../container';
import { runInTransaction } from '../../events/outbox';
import { orderRepository } from '../../repositories/order.repository';
import {
  paymentRepository,
  paymentTransferRepository,
  refundRepository,
  settlementRepository,
  webhookEventRepository,
} from '../../repositories/payment.repository';
import { rowLockRepository } from '../../repositories/rowLock.repository';
import {
  redactedJson,
  transferFromEntity,
  webhookEntity,
  webhookEntityKey,
  type ParsedWebhook,
} from '../../drivers/payment';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { refundStatusFromProvider } from '../payments/paymentStates';
import { refundService } from '../payments/refund/refund.service';
import { splitService } from '../payments/split/split.service';
import { AppError } from '../../utils/AppError';

import { checkoutService } from './checkout.service';
import { runFollowUpNow } from './orderFollowUp.service';
import { orderStateMachine } from './orderStateMachine';

/**
 * L3 — THE WEBHOOK IS THE SOURCE OF TRUTH.
 *
 * The browser's verify call is a nicety: it makes the confirmation page instant. Everything it
 * does is also reachable from here, so an order confirms correctly even if the shopper closes the
 * tab the moment they pay.
 *
 * FIVE RULES:
 *
 *  1. **Verify before parsing.** The HMAC is computed over the RAW body. Anything else would mean
 *     trusting JSON we have not authenticated yet. A bad signature is 400 and nothing is stored.
 *  2. **Store, answer, then act (A-033, M6).** The receiver stores the event (RECEIVED) and only
 *     then answers 200; it never calls a provider and never processes. An insert that fails, or
 *     does not finish within WEBHOOK_ACK_DEADLINE_MS, is answered 503 so Razorpay delivers the
 *     event again. The clearwood-worker's `webhook-processing` job does the work.
 *  3. **Once, and only once.** `providerEventId` is unique, and a second delivery is recorded as
 *     DUPLICATE and changes nothing - unless the stored event never finished, which the delivery
 *     makes due again. Processing takes a lease (`processingLockedAt` NULL or older than
 *     WEBHOOK_LEASE_MS) in one predicated write - the worker, the re-driver and a replay alike - so
 *     one processor at a time, and the event of a processor that died is taken over.
 *  4. **Nothing is dropped.** The re-driver takes events never processed, FAILED ones below
 *     WEBHOOK_MAX_ATTEMPTS once their backoff is over (1, 4, 16, 64 ... minutes, at most 6 hours),
 *     and ones whose processor stopped. An event accepted is always finished, whatever its age; one
 *     that runs out of attempts stays FAILED, with its reason, for staff to replay.
 *  5. **Late means read back.** A delivery accepted more than WEBHOOK_REPLAY_WINDOW_MINUTES after
 *     Razorpay created it (its `created_at`) is stored like any other and processed from the
 *     entity's current state read from Razorpay, never from the stored copy - so an old or replayed
 *     body can only ever apply what Razorpay says now. The window is judged once, on acceptance.
 *
 * WORST-CASE DELAY of a confirmation only a webhook brings (the shopper closed the tab before the
 * verify call): the job's interval plus its jitter, 15 seconds, while the worker is up; plus the
 * lease, 5 minutes, if the worker died holding the event; the backoff if processing fails. Apart
 * from webhooks, the reconciliation job asks Razorpay about every unpaid order past its hold every
 * 5 minutes, so a captured payment is confirmed within its hold plus about 5.5 minutes even if
 * every webhook is lost.
 */

export interface WebhookResult {
  status: WebhookStatus;
  eventId: string | null;
  handled: boolean;
  message?: string;
}

/** A-033 - one run of the worker's webhook step. */
export interface WebhookRun {
  checked: number;
  processed: number;
  ignored: number;
  failed: number;
  /** Taken meanwhile by another processor (a replay, say); it finishes them. */
  busy: number;
  /** Stopped part-way on every attempt it had: now FAILED and listed for staff. */
  abandoned: number;
  results: WebhookResult[];
}

const PROVIDER = 'RAZORPAY';

const HANDLED_EVENTS = new Set([
  'payment.authorized',
  'payment.captured',
  'payment.failed',
  'order.paid',
  'refund.created',
  'refund.processed',
  'refund.failed',
  'transfer.processed',
  'transfer.failed',
  'settlement.processed',
]);

/** Where the worker takes an event from; a replay may also run a finished one again. */
const DUE_STATUSES = ['RECEIVED', 'FAILED', 'PROCESSING'] as const;
const REPLAYABLE_STATUSES = [...DUE_STATUSES, 'PROCESSED', 'IGNORED'] as const;

/**
 * A-033 - how long one processor may hold an event: longer than the provider calls one event can
 * make (a read-back, a transfer, a late capture's refund), so a live processor is never overtaken.
 */
export const WEBHOOK_LEASE_MS = Math.max(5 * 60_000, 6 * env.PAYMENT_HTTP_TIMEOUT_MS);

/** A-033 - the wait before a FAILED event is tried again: 1, 4, 16, 64 ... minutes, at most 6 h. */
export function webhookRetryDelayMs(attempts: number): number {
  return Math.min(60_000 * 4 ** Math.max(0, attempts - 1), 6 * 60 * 60_000);
}

/** Razorpay's `created_at` (seconds) as a date; null when the body carries none. */
function providerTime(value: unknown): Date | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? new Date(value * 1_000)
    : null;
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'P2002';
}

class StoreDeadlineError extends Error {}

/** What a Razorpay payment's current status means, as the event that would have said it. */
const PAYMENT_EVENT_BY_STATUS: Record<string, string> = {
  authorized: 'payment.authorized',
  captured: 'payment.captured',
  // Refunded after its capture: the capture stands, and the refund has events of its own.
  refunded: 'payment.captured',
  failed: 'payment.failed',
};

const LATE_NOTE = "delivered late: Razorpay's current state applied";

export const webhookService = {
  /**
   * Entry point for `POST /webhooks/razorpay`: authenticates, stores and answers. Nothing here
   * acts on the event (rule 2).
   *
   * @param rawBody the untouched request body — this route uses `express.raw`, not the JSON parser.
   */
  async receive(
    provider: string,
    rawBody: Buffer,
    signature: string | undefined,
    eventId: string | null = null,
  ): Promise<WebhookResult> {
    if (!signature || !paymentDriver.verifyWebhookSignature(rawBody, signature)) {
      // Not persisted: an unauthenticated body is not evidence of anything and storing it would
      // hand an attacker a free write to our database.
      logger.warn({ provider, bytes: rawBody.length }, 'webhook rejected: bad signature');
      throw new AppError(400, 'INVALID_WEBHOOK_SIGNATURE', 'Signature verification failed');
    }

    let parsed: ParsedWebhook;
    try {
      // A-012 - the event id is Razorpay's `x-razorpay-event-id`, else the hash of the raw body.
      parsed = paymentDriver.parseWebhook(rawBody, eventId);
    } catch (error) {
      logger.warn({ err: error }, 'webhook rejected: unparseable body');
      throw new AppError(400, 'INVALID_WEBHOOK_PAYLOAD', 'The webhook body could not be read');
    }

    const stored = this.store(provider, parsed, new Date());
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StoreDeadlineError()), env.WEBHOOK_ACK_DEADLINE_MS);
    });

    try {
      return await Promise.race([stored, deadline]);
    } catch (error) {
      const late = error instanceof StoreDeadlineError;
      if (late) {
        // The insert carries on: a row it writes is found by Razorpay's redelivery (DUPLICATE)
        // and processed by the worker, so nothing is lost or done twice either way.
        stored.then(
          () => logger.warn({ eventType: parsed.eventType }, 'webhook stored after its deadline'),
          (lateError: unknown) =>
            logger.error({ err: lateError, eventType: parsed.eventType }, 'webhook not stored'),
        );
      }
      logger.error(
        { err: late ? undefined : error, provider, eventType: parsed.eventType },
        late ? 'webhook not stored within its deadline' : 'webhook could not be stored',
      );
      // A-033 - a 5xx makes Razorpay deliver it again; a 200 here would lose the event.
      throw new AppError(
        503,
        'WEBHOOK_NOT_STORED',
        'The event could not be stored. Deliver it again.',
        { eventType: parsed.eventType },
      );
    } finally {
      clearTimeout(timer);
    }
  },

  /** Stores a delivery: a new event, or the record of a repeated one (rule 3). */
  async store(provider: string, parsed: ParsedWebhook, receivedAt: Date): Promise<WebhookResult> {
    const existing = await webhookEventRepository.findByProviderEventId(
      provider,
      parsed.providerEventId,
    );
    if (existing) return this.recordRedelivery(provider, parsed, existing);

    const handled = HANDLED_EVENTS.has(parsed.eventType);
    const providerCreatedAt = providerTime(parsed.payload.created_at);
    // Rule 5 - judged once, now, on acceptance; re-drives and replays never judge it again.
    const readBackFirst =
      handled &&
      providerCreatedAt !== null &&
      receivedAt.getTime() - providerCreatedAt.getTime() >
        env.WEBHOOK_REPLAY_WINDOW_MINUTES * 60_000;

    try {
      const event = await webhookEventRepository.create({
        provider,
        providerEventId: parsed.providerEventId,
        eventType: parsed.eventType,
        signatureValid: true,
        // An event nobody handles is finished on arrival; there is nothing to process.
        status: handled ? 'RECEIVED' : 'IGNORED',
        errorMessage: handled ? null : `unhandled event ${parsed.eventType}`,
        payloadJson: redactedJson(parsed.payload),
        receivedAt,
        providerCreatedAt,
        readBackFirst,
      });

      return handled
        ? { status: 'RECEIVED', eventId: event.id, handled: false }
        : { status: 'IGNORED', eventId: event.id, handled: false, message: 'event not handled' };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // A simultaneous delivery of the same event stored it first: this one is its repeat.
      const winner = await webhookEventRepository.findByProviderEventId(
        provider,
        parsed.providerEventId,
      );
      if (!winner) throw error;
      return this.recordRedelivery(provider, parsed, winner);
    }
  },

  /**
   * A repeated delivery is recorded, never acted on twice. The suffix is random, so two in one
   * millisecond are two rows (A-012), and a failed insert is not swallowed: the delivery is
   * answered 5xx and Razorpay sends it again. A-033 - an event that never finished is processed:
   * a FAILED one is due again at once, whatever its attempts; a RECEIVED one is queued already,
   * and a PROCESSING one is taken over once its processor's lease runs out.
   */
  async recordRedelivery(
    provider: string,
    parsed: ParsedWebhook,
    existing: {
      id: string;
      status: string;
      relatedEntityType: string | null;
      relatedEntityId: string | null;
    },
  ): Promise<WebhookResult> {
    await webhookEventRepository.create({
      provider,
      providerEventId: `${parsed.providerEventId}:dup:${randomUUID()}`,
      eventType: parsed.eventType,
      signatureValid: true,
      status: 'DUPLICATE',
      payloadJson: redactedJson(parsed.payload),
      relatedEntityType: existing.relatedEntityType,
      relatedEntityId: existing.relatedEntityId,
    });

    const finished = existing.status === 'PROCESSED' || existing.status === 'IGNORED';
    if (existing.status === 'FAILED') await webhookEventRepository.rearm(existing.id);

    return {
      status: 'DUPLICATE',
      eventId: existing.id,
      handled: false,
      ...(finished ? {} : { message: 'not finished yet: queued for processing' }),
    };
  },

  /**
   * The worker's webhook step (the `webhook-processing` job): every stored Razorpay event that is
   * due, oldest first, each on its own lease and isolated from the others (rule 4).
   */
  async processDue(
    options: { limit: number; keepAlive?: () => Promise<void>; now?: Date } = { limit: 50 },
  ): Promise<WebhookRun> {
    const now = options.now ?? new Date();
    const run: WebhookRun = {
      checked: 0,
      processed: 0,
      ignored: 0,
      failed: 0,
      busy: 0,
      abandoned: 0,
      results: [],
    };

    run.abandoned = await webhookEventRepository.failAbandoned({
      provider: PROVIDER,
      now,
      leaseMs: WEBHOOK_LEASE_MS,
      maxAttempts: env.WEBHOOK_MAX_ATTEMPTS,
      errorMessage: `processing stopped before it finished on all ${env.WEBHOOK_MAX_ATTEMPTS} attempts; replay it once the cause is fixed`,
    });

    const due = await webhookEventRepository.due({
      provider: PROVIDER,
      now,
      leaseMs: WEBHOOK_LEASE_MS,
      maxAttempts: env.WEBHOOK_MAX_ATTEMPTS,
      limit: options.limit,
    });

    for (const { id } of due) {
      await options.keepAlive?.();
      run.checked += 1;
      try {
        const result = await this.processStored(id, { now: new Date() });
        run.results.push(result);
        if (result.status === 'PROCESSED') run.processed += 1;
        else if (result.status === 'IGNORED') run.ignored += 1;
        else if (result.status === 'FAILED') run.failed += 1;
        else run.busy += 1;
      } catch (error) {
        // M4 - isolated, counted and logged: only the lease's own writes throw here. The event
        // is still due, or its lease runs out, so the next run takes it again.
        run.failed += 1;
        logger.error({ err: error, eventId: id }, 'webhook could not be processed');
      }
    }

    return run;
  },

  /**
   * Replays a stored event (the admin's button): under the same lease as the worker (rule 3). The
   * lease is taken with the replay's audit row, naming `actor` (A-128).
   */
  async replay(eventId: string, actor: StatusActor = SYSTEM_ACTOR): Promise<WebhookResult> {
    const event = await webhookEventRepository.findById(eventId);
    if (!event) throw AppError.notFound('No such webhook event', { eventId });

    if (event.provider !== PROVIDER) {
      throw new AppError(
        422,
        'WEBHOOK_NOT_RAZORPAY',
        'This is not a Razorpay event. Replay it from the courier events instead.',
        { eventId, provider: event.provider },
      );
    }
    if (event.status === 'DUPLICATE') {
      throw new AppError(
        422,
        'WEBHOOK_IS_DUPLICATE',
        'This row only records a repeated delivery. Replay the original event instead.',
        { eventId, providerEventId: event.providerEventId.split(':dup:')[0] ?? null },
      );
    }

    const result = await this.processStored(eventId, { replay: true, actor });
    if (result.status === 'PROCESSING') {
      throw new AppError(
        409,
        'WEBHOOK_BUSY',
        'This event is being processed right now. Look again in a few minutes.',
        { eventId },
      );
    }
    return result;
  },

  /**
   * Processes one stored event on its lease. Answers PROCESSING without doing anything when
   * another processor holds the lease; a failure is recorded on the row (FAILED, its reason and
   * when it is tried again), never thrown. `actor`: the staff member replaying it, whose audit row
   * commits with the lease (`claimAudited`).
   */
  async processStored(
    eventId: string,
    options: { replay?: boolean; now?: Date; actor?: StatusActor } = {},
  ): Promise<WebhookResult> {
    const claim = {
      now: options.now ?? new Date(),
      leaseMs: WEBHOOK_LEASE_MS,
      statuses: options.replay ? REPLAYABLE_STATUSES : DUE_STATUSES,
    };
    const lockedAt = options.actor
      ? await this.claimAudited(eventId, claim, options.actor)
      : await webhookEventRepository.claimLease(eventId, claim);
    if (!lockedAt) {
      return { status: 'PROCESSING', eventId, handled: false, message: 'already being processed' };
    }

    // Read after the claim, so its attempt count includes this attempt.
    const event = await webhookEventRepository.findById(eventId);
    if (!event) throw AppError.notFound('No such webhook event', { eventId });

    try {
      const payload = JSON.parse(event.payloadJson) as Record<string, unknown>;
      // A-013 - the entity of the event's family, exactly as the live delivery chose it.
      const stored = {
        eventType: event.eventType,
        entity: webhookEntity(event.eventType, payload),
      };
      const current = event.readBackFirst
        ? await this.readBack(stored.eventType, stored.entity ?? {})
        : { eventType: stored.eventType, entity: stored.entity ?? {}, note: null, skip: null };

      const outcome = current.skip
        ? { handled: false, entityType: null, entityId: null, message: current.skip }
        : await this.dispatch(current.eventType, current.entity);
      const status = outcome.handled ? 'PROCESSED' : 'IGNORED';
      const message = [current.note, outcome.message].filter(Boolean).join('; ') || undefined;

      const kept = await webhookEventRepository.releaseLease(eventId, lockedAt, {
        status,
        // Why an event changed nothing is kept for staff; a processed one has no error.
        errorMessage: outcome.handled ? null : (message ?? null),
        relatedEntityType: outcome.entityType,
        relatedEntityId: outcome.entityId,
      });
      if (!kept) logger.warn({ eventId }, 'webhook finished after its lease was taken over');

      return { status, eventId, handled: outcome.handled, ...(message ? { message } : {}) };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      const exhausted = event.attempts >= env.WEBHOOK_MAX_ATTEMPTS;
      logger.error(
        { err: error, eventId, eventType: event.eventType, attempts: event.attempts },
        'webhook processing failed',
      );

      await webhookEventRepository.releaseLease(eventId, lockedAt, {
        status: 'FAILED',
        errorMessage: message,
        nextAttemptAt: exhausted
          ? null
          : new Date(Date.now() + webhookRetryDelayMs(event.attempts)),
      });

      // Razorpay already has its 200 (rule 2): the worker tries again, then staff replay it.
      return {
        status: 'FAILED',
        eventId,
        handled: false,
        message: exhausted ? `${message} (retry limit reached)` : message,
      };
    }
  },

  /**
   * A-128 - a replay's lease and its audit row, in one transaction: the event as it stood (read
   * under its row lock) and the claim commit together or not at all. A busy event writes neither.
   */
  async claimAudited(
    eventId: string,
    claim: { now: Date; leaseMs: number; statuses: readonly string[] },
    actor: StatusActor,
  ): Promise<Date | null> {
    return runInTransaction(async (tx) => {
      await rowLockRepository.lock(tx, 'WebhookEvent', eventId);
      const before = await webhookEventRepository.findById(eventId, tx);
      if (!before) throw AppError.notFound('No such webhook event', { eventId });

      const lockedAt = await webhookEventRepository.claimLease(eventId, claim, tx);
      if (!lockedAt) return null;

      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'WebhookEvent',
        entityId: eventId,
        entityLabel: `${before.eventType} ${before.providerEventId}`,
        actor,
        changes: {
          before: { status: before.status, attempts: before.attempts },
          after: { status: 'PROCESSING', attempts: before.attempts + 1 },
        },
        meta: { replay: true, provider: before.provider },
      });
      return lockedAt;
    });
  },

  /**
   * Rule 5 - the entity as Razorpay holds it now, and the event that state amounts to: a late
   * `payment.failed` for a payment captured since is processed as its capture. A settlement is
   * final once processed, so its copy stands. One read, through the driver's timeout.
   */
  async readBack(
    eventType: string,
    entity: Record<string, unknown>,
  ): Promise<{
    eventType: string;
    entity: Record<string, unknown>;
    note: string | null;
    skip: string | null;
  }> {
    const id = typeof entity.id === 'string' ? entity.id : null;
    const family = webhookEntityKey(eventType);
    if (!id || family === 'settlement' || family === null) {
      return { eventType, entity, note: null, skip: null };
    }

    if (family === 'payment') {
      const payment = await paymentDriver.fetchPayment(id);
      const now = PAYMENT_EVENT_BY_STATUS[payment.status];
      return now
        ? { eventType: now, entity: payment.raw, note: LATE_NOTE, skip: null }
        : {
            eventType,
            entity: payment.raw,
            note: LATE_NOTE,
            skip: `Razorpay reports this payment ${payment.status}: nothing to apply yet`,
          };
    }

    if (family === 'refund') {
      const refund = await paymentDriver.fetchRefund(id);
      const now =
        refund.status === 'processed'
          ? 'refund.processed'
          : refund.status === 'failed'
            ? 'refund.failed'
            : 'refund.created';
      return { eventType: now, entity: refund.raw, note: LATE_NOTE, skip: null };
    }

    // A transfer is listed under the payment it was made from (its `source`).
    const source = typeof entity.source === 'string' ? entity.source : null;
    if (!source) return { eventType, entity, note: null, skip: null };
    const transfer = (await paymentDriver.fetchTransfers(source)).find(
      (candidate) => candidate.providerTransferId === id,
    );
    if (!transfer) {
      throw new Error(`Razorpay does not list transfer ${id} under payment ${source}`);
    }
    return {
      eventType: `transfer.${transfer.status}`,
      entity: transfer.raw,
      note: LATE_NOTE,
      skip: null,
    };
  },

  async dispatch(
    eventType: string,
    entity: Record<string, unknown>,
  ): Promise<{
    handled: boolean;
    entityType: string | null;
    entityId: string | null;
    message?: string;
  }> {
    switch (eventType) {
      case 'payment.captured':
      case 'order.paid':
        return this.onPaymentCaptured(entity);
      case 'payment.authorized':
        return this.onPaymentAuthorized(entity);
      case 'payment.failed':
        return this.onPaymentFailed(entity);
      case 'refund.created':
      case 'refund.processed':
      case 'refund.failed':
        return this.onRefund(eventType, entity);
      case 'transfer.processed':
      case 'transfer.failed':
        return this.onTransfer(eventType, entity);
      case 'settlement.processed':
        return this.onSettlement(entity);
      default:
        // A transfer read back from Razorpay (rule 5) can be in any of its states.
        if (eventType.startsWith('transfer.')) return this.onTransfer(eventType, entity);
        return {
          handled: false,
          entityType: null,
          entityId: null,
          message: `unhandled event ${eventType}`,
        };
    }
  },

  /* ----------------------------------------------------------- handlers */

  /**
   * A-014 - the row of the attempt an event is about, by its Razorpay payment id: the row that
   * carries it, else one found or made for it on the order's Razorpay order. Null when the event
   * cannot be tied to one of our orders.
   */
  async attemptOf(entity: Record<string, unknown>) {
    const providerPaymentId = typeof entity.id === 'string' ? entity.id : '';
    const providerOrderId = typeof entity.order_id === 'string' ? entity.order_id : '';
    if (!providerPaymentId) return null;

    const known = await paymentRepository.findByProviderPaymentId('RAZORPAY', providerPaymentId);
    if (known) return known;
    if (!providerOrderId) return null;

    const anchor = await paymentRepository.findByProviderOrderId(providerOrderId);
    if (!anchor) return null;

    return paymentRepository.attemptFor({
      orderId: anchor.orderId,
      providerOrderId,
      providerPaymentId,
      amountPaise: typeof entity.amount === 'number' ? entity.amount : anchor.amountPaise,
    });
  },

  /**
   * The important one. A capture arriving BEFORE the browser's verify call must confirm the order
   * entirely on its own — and a capture arriving after it must change nothing.
   */
  async onPaymentCaptured(entity: Record<string, unknown>) {
    const providerPaymentId = String(entity.id ?? '');
    const attempt = await this.attemptOf(entity);

    if (!attempt) {
      return {
        handled: false,
        entityType: 'Payment',
        entityId: providerPaymentId,
        message: 'no matching payment — ignored',
      };
    }

    const order = await orderRepository.findById(attempt.orderId);
    if (!order) {
      return { handled: false, entityType: 'Order', entityId: attempt.orderId };
    }

    // A-029 - always asked, even for an attempt already CAPTURED: a confirmation that stopped
    // after capturing it and before the order moved is finished here; otherwise it changes nothing
    // (and a second payment for an order another one paid is refunded, A-016).
    const { outcome } = await checkoutService.confirmPayment({
      orderId: order.id,
      paymentId: attempt.id,
      providerPaymentId,
      method: typeof entity.method === 'string' ? entity.method : null,
      // Razorpay captures the whole amount; there is no amount_captured field.
      capturedPaise: typeof entity.amount === 'number' ? entity.amount : undefined,
      feePaise: typeof entity.fee === 'number' ? entity.fee : null,
      source: 'WEBHOOK',
    });

    // This runs in the worker, so what follows the confirmation runs now rather than next run.
    if (outcome === 'CONFIRMED') await runFollowUpNow(order.id);

    return {
      handled: true,
      entityType: 'Order',
      entityId: order.id,
      ...(outcome === 'UNCHANGED' ? { message: 'already captured — no change' } : {}),
      ...(outcome === 'REFUND_REQUESTED'
        ? { message: 'the order did not take this payment — its refund is requested' }
        : {}),
    };
  },

  async onPaymentAuthorized(entity: Record<string, unknown>) {
    const providerPaymentId = String(entity.id ?? '');
    const attempt = await this.attemptOf(entity);

    if (!attempt) {
      return { handled: false, entityType: 'Payment', entityId: providerPaymentId };
    }

    // A-032 - forward only, in one predicated write: Razorpay does not order its deliveries, and
    // an authorisation arriving after the capture matches nothing and changes nothing.
    const moved = await paymentRepository.advance(attempt.id, 'AUTHORIZED', {
      authorizedAt: new Date(),
    });

    return {
      handled: true,
      entityType: 'Payment',
      entityId: attempt.id,
      ...(moved ? {} : { message: 'payment already past authorisation — no change' }),
    };
  },

  /**
   * A-014 - one attempt failed, and only that attempt is marked. Razorpay lets the shopper pay the
   * same order again (another method, or the same UPI payment completed later), so the order keeps
   * its holds until it is paid, abandoned or expires.
   */
  async onPaymentFailed(entity: Record<string, unknown>) {
    const attempt = await this.attemptOf(entity);
    if (!attempt) return { handled: false, entityType: 'Payment', entityId: null };

    const order = await orderRepository.findById(attempt.orderId);
    if (!order) return { handled: false, entityType: 'Order', entityId: attempt.orderId };

    const text = (key: string) =>
      typeof entity[key] === 'string' ? (entity[key] as string) : null;
    const moved = await paymentRepository.advance(attempt.id, 'FAILED', {
      failedAt: new Date(),
      errorCode: text('error_code'),
      errorDescription: text('error_description'),
      errorSource: text('error_source'),
      errorStep: text('error_step'),
      errorReason: text('error_reason'),
    });

    if (order.paymentStatus === 'CAPTURED') {
      return {
        handled: true,
        entityType: 'Order',
        entityId: order.id,
        message: 'order already paid — failure ignored',
      };
    }

    return {
      handled: true,
      entityType: 'Payment',
      entityId: attempt.id,
      message: moved
        ? 'attempt failed — the order stays payable'
        : 'attempt already settled — no change',
    };
  },
  async onRefund(eventType: string, entity: Record<string, unknown>) {
    const providerRefundId = typeof entity.id === 'string' ? entity.id : '';
    const notes = (entity.notes ?? {}) as Record<string, unknown>;
    const clientReference =
      typeof notes.clientReference === 'string' ? notes.clientReference : null;

    // A refund whose POST answer was lost is found by the reference it carries in its notes.
    const row =
      (providerRefundId ? await refundRepository.findByProviderRefundId(providerRefundId) : null) ??
      (clientReference ? await refundRepository.findByClientReference(clientReference) : null);

    if (!row) {
      return {
        handled: false,
        entityType: 'Refund',
        entityId: providerRefundId,
        message: 'no matching refund row — recorded only',
      };
    }

    if (!row.providerRefundId && providerRefundId) {
      await refundRepository.adoptProviderId(row.id, providerRefundId);
    }

    // A-013 - forward only: the event names the final state, else the refund entity does
    // (Razorpay's own refund.created can already say `processed`); `pending` changes nothing.
    const outcome =
      eventType === 'refund.processed'
        ? 'PROCESSED'
        : eventType === 'refund.failed'
          ? 'FAILED'
          : refundStatusFromProvider(entity.status);

    if (outcome === 'PROCESSED') await refundService.settleProcessed(row.id);
    if (outcome === 'FAILED') {
      await refundService.settleFailed(row.id, 'Razorpay reports that this refund failed.');
    }

    return {
      handled: true,
      entityType: 'Refund',
      entityId: row.id,
      ...(outcome ? {} : { message: 'still pending at Razorpay — no change' }),
    };
  },

  /**
   * A-163 - a transfer moves only forward, through the one mapping `createTransfers` and
   * reconciliation use: a redelivered `transfer.processed` cannot revive a FAILED leg, nor a late
   * `transfer.failed` undo a PROCESSED one. A-018 - a leg whose send had no answer is found by the
   * notes the transfer carries, and adopts it.
   */
  async onTransfer(eventType: string, entity: Record<string, unknown>) {
    const transfer = transferFromEntity(entity);
    const attempt = Number(transfer.notes.attempt ?? '1');
    const leg =
      (await paymentTransferRepository.findByProviderTransferId(transfer.providerTransferId)) ??
      (transfer.notes.allocationId
        ? await paymentTransferRepository.findUnanswered(transfer.notes.allocationId, attempt)
        : null);

    if (!leg) {
      return {
        handled: false,
        entityType: 'PaymentTransfer',
        entityId: transfer.providerTransferId,
      };
    }

    // The event names what happened; the entity's own status is read only for anything else.
    const status =
      eventType === 'transfer.processed'
        ? 'processed'
        : eventType === 'transfer.failed'
          ? 'failed'
          : transfer.status;
    const before = leg.status;
    const after = await splitService.recordProviderTransfer(leg, { ...transfer, status });

    return {
      handled: true,
      entityType: 'PaymentTransfer',
      entityId: leg.id,
      ...(after === before ? { message: `transfer already ${before} — no change` } : {}),
    };
  },

  async onSettlement(entity: Record<string, unknown>) {
    const providerSettlementId = String(entity.id ?? '');

    const settlement = await settlementRepository.upsert({
      provider: 'RAZORPAY',
      providerSettlementId,
      amountPaise: Number(entity.amount ?? 0),
      feePaise: Number(entity.fees ?? 0),
      taxPaise: Number(entity.tax ?? 0),
      utr: typeof entity.utr === 'string' ? entity.utr : null,
      status: 'SETTLED',
      // A-033 - when Razorpay settled it, as it says; never when we happened to process the event.
      // Unknown stays unknown (and a stored time is never overwritten with nothing).
      settledAt: providerTime(entity.created_at) ?? undefined,
      rawResponseJson: redactedJson(entity),
    });

    return { handled: true, entityType: 'Settlement', entityId: settlement.id };
  },

  /** Exposed so the state machine stays the only writer of order status. */
  stateMachine: orderStateMachine,
};
