import { randomUUID } from 'node:crypto';

import type { WebhookStatus } from '@shared/enums';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { payment as paymentDriver } from '../../container';
import { orderRepository } from '../../repositories/order.repository';
import {
  paymentRepository,
  paymentTransferRepository,
  refundRepository,
  settlementRepository,
  webhookEventRepository,
} from '../../repositories/payment.repository';
import { redactedJson, transferFromEntity, webhookEntity } from '../../drivers/payment';
import { refundStatusFromProvider } from '../payments/paymentStates';
import { refundService } from '../payments/refund/refund.service';
import { splitService } from '../payments/split/split.service';
import { AppError } from '../../utils/AppError';

import { checkoutService } from './checkout.service';
import { orderStateMachine } from './orderStateMachine';

/**
 * L3 — THE WEBHOOK IS THE SOURCE OF TRUTH.
 *
 * The browser's verify call is a nicety: it makes the confirmation page instant. Everything it
 * does is also reachable from here, so an order confirms correctly even if the shopper closes the
 * tab the moment they pay.
 *
 * FOUR RULES:
 *
 *  1. **Verify before parsing.** The HMAC is computed over the RAW body. Anything else would mean
 *     trusting JSON we have not authenticated yet.
 *  2. **Persist before acting.** A `WebhookEvent` row is written first, so an event that crashes
 *     mid-processing is still on record and replayable.
 *  3. **Once, and only once.** `providerEventId` is unique, and a second delivery is recorded as
 *     DUPLICATE and answered 200. Processing takes a compare-and-set lock, so five simultaneous
 *     deliveries produce exactly one state change.
 *  4. **Always 200 for a validly signed event.** Razorpay retries anything non-2xx, and a bug in
 *     our handler must not turn into a retry storm. A processing failure is surfaced as
 *     `status=FAILED` with an attempt count and replayed deliberately from the admin, which is
 *     visible and controllable in a way a provider's retry schedule is not.
 */

export interface WebhookResult {
  status: WebhookStatus;
  eventId: string | null;
  handled: boolean;
  message?: string;
}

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

export const webhookService = {
  /**
   * Entry point for `POST /webhooks/razorpay`.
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

    let parsed;
    try {
      // A-012 - the event id is Razorpay's `x-razorpay-event-id`, else the hash of the raw body.
      parsed = paymentDriver.parseWebhook(rawBody, eventId);
    } catch (error) {
      logger.warn({ err: error }, 'webhook rejected: unparseable body');
      throw new AppError(400, 'INVALID_WEBHOOK_PAYLOAD', 'The webhook body could not be read');
    }

    const existing = await webhookEventRepository.findByProviderEventId(
      provider,
      parsed.providerEventId,
    );

    if (existing) {
      // A duplicate is normal - providers retry. It is recorded, not acted on. The suffix is
      // random, so two redeliveries in one millisecond are two rows (A-012), and a failed insert
      // is not swallowed: the delivery is answered 5xx and Razorpay sends it again.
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

      return { status: 'DUPLICATE', eventId: existing.id, handled: false };
    }

    const event = await webhookEventRepository
      .create({
        provider,
        providerEventId: parsed.providerEventId,
        eventType: parsed.eventType,
        signatureValid: true,
        status: 'RECEIVED',
        payloadJson: redactedJson(parsed.payload),
      })
      .catch(async () => {
        // Lost the insert race: somebody else persisted this exact event first.
        const row = await webhookEventRepository.findByProviderEventId(
          provider,
          parsed.providerEventId,
        );
        return row;
      });

    if (!event) return { status: 'DUPLICATE', eventId: null, handled: false };

    return this.process(event.id, parsed.eventType, parsed.entity);
  },

  /** Replays a stored event. Used by the admin route and by the tests. */
  async replay(eventId: string): Promise<WebhookResult> {
    const event = await webhookEventRepository.findById(eventId);
    if (!event) throw AppError.notFound('No such webhook event', { eventId });

    const payload = JSON.parse(event.payloadJson) as Record<string, unknown>;
    // A-013 - the same entity the live delivery chose: by the event's family.
    const entity = webhookEntity(event.eventType, payload);

    // Replay clears the terminal status so `claim` can take the lock again.
    await webhookEventRepository.update(eventId, { status: 'RECEIVED', processingLockedAt: null });

    return this.process(eventId, event.eventType, entity);
  },

  async process(
    eventId: string,
    eventType: string,
    entity: Record<string, unknown> | null,
  ): Promise<WebhookResult> {
    if (!HANDLED_EVENTS.has(eventType)) {
      await webhookEventRepository.release(eventId, 'IGNORED', `unhandled event ${eventType}`);
      return { status: 'IGNORED', eventId, handled: false, message: 'event not handled' };
    }

    // Exactly one caller gets the lock; concurrent deliveries stop here.
    const claimed = await webhookEventRepository.claim(eventId);
    if (!claimed) {
      return { status: 'DUPLICATE', eventId, handled: false, message: 'already being processed' };
    }

    try {
      const outcome = await this.dispatch(eventType, entity ?? {});

      await webhookEventRepository.update(eventId, {
        relatedEntityType: outcome.entityType,
        relatedEntityId: outcome.entityId,
      });
      await webhookEventRepository.release(eventId, outcome.handled ? 'PROCESSED' : 'IGNORED');

      return {
        status: outcome.handled ? 'PROCESSED' : 'IGNORED',
        eventId,
        handled: outcome.handled,
        ...(outcome.message ? { message: outcome.message } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      logger.error({ err: error, eventId, eventType }, 'webhook processing failed');

      const event = await webhookEventRepository.findById(eventId);
      const exhausted = (event?.attempts ?? 0) >= env.WEBHOOK_MAX_ATTEMPTS;

      await webhookEventRepository.release(eventId, 'FAILED', message);

      // Still a 200 to the provider: see rule 4 above.
      return {
        status: 'FAILED',
        eventId,
        handled: false,
        message: exhausted ? `${message} (retry limit reached)` : message,
      };
    }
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
        return { handled: false, entityType: null, entityId: null };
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

    // A replay of a capture this attempt already recorded changes nothing. Keyed on the ATTEMPT,
    // not the order: a second payment captured for an order another one already paid must still
    // reach confirmPayment, which refunds it (A-016).
    if (attempt.status === 'CAPTURED') {
      return {
        handled: true,
        entityType: 'Order',
        entityId: order.id,
        message: 'already captured — no change',
      };
    }

    await checkoutService.confirmPayment({
      orderId: order.id,
      paymentId: attempt.id,
      providerPaymentId,
      method: typeof entity.method === 'string' ? entity.method : null,
      // Razorpay captures the whole amount; there is no amount_captured field.
      capturedPaise: typeof entity.amount === 'number' ? entity.amount : undefined,
      feePaise: typeof entity.fee === 'number' ? entity.fee : null,
      source: 'WEBHOOK',
    });

    return { handled: true, entityType: 'Order', entityId: order.id };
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
      settledAt: new Date(),
      rawResponseJson: redactedJson(entity),
    });

    return { handled: true, entityType: 'Settlement', entityId: settlement.id };
  },

  /** Exposed so the state machine stays the only writer of order status. */
  stateMachine: orderStateMachine,
};
