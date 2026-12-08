import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import type { PaymentDriver as PaymentDriverName } from '@shared/enums';

import { env } from '../../config/env';
import { AppError } from '../../utils/AppError';
import { currentDeadline, pause } from '../../utils/deadline';

import type {
  CreateOrderInput,
  CreateRefundInput,
  ParsedWebhook,
  PaymentDriver,
  PaymentDriverCapabilities,
  ProviderOrder,
  ProviderPayment,
  ProviderRefund,
  ProviderReversal,
  ProviderSettlement,
  ProviderTransfer,
  ProviderTransferRequest,
} from './payment.driver';
import { ProviderCallError, webhookEntity, webhookEventId } from './payment.driver';
import { MOCK_KEY_ID, MOCK_KEY_SECRET, MOCK_WEBHOOK_SECRET } from './mock.credentials';
import {
  razorpayShapes,
  type RazorpayOrderStatus,
  type RazorpayPaymentStatus,
} from './razorpay.shapes';

/**
 * A complete offline payment provider.
 *
 * This is not a set of stubs returning `{}`. It models orders, authorisation, capture, Route
 * transfers (including on-hold), partial and full refunds, transfer reversals and settlements, and
 * it can emit webhook payloads on demand — so the entire Prompt 9A flow, webhook path included, is
 * exercisable with no network at all.
 *
 * WHY THE SIGNATURES ARE REAL: the mock signs with genuine HMAC-SHA256 over exactly the strings
 * Razorpay signs (`${order_id}|${payment_id}` for checkout, the raw body for webhooks). That means
 * the verification code path under test is the same code path that runs in production — only the
 * secret differs. A mock that returned `true` would leave the most security-sensitive branch in the
 * system completely untested.
 *
 * SCENARIOS steer the simulator without a network. They are selected by `setScenario()` (used by
 * tests) or by the last three digits of the amount, so a fixture can ask for a failure simply by
 * ordering ₹x.99 — see `scenarioForAmount`.
 */

export { MOCK_KEY_ID, MOCK_KEY_SECRET, MOCK_WEBHOOK_SECRET } from './mock.credentials';

export type MockScenario =
  | 'success'
  | 'failure'
  | 'timeout'
  | 'signature-mismatch'
  | 'transfer-failure'
  /** The provider considers the refund and rejects it. TERMINAL: retrying changes nothing. */
  | 'refund-failure'
  /** The refund call never lands. RETRYABLE: nothing happened at the provider. */
  | 'refund-unreachable'
  /** The refund call times out AFTER the provider received it. UNKNOWN: it may have succeeded. */
  | 'refund-timeout'
  /** A reversal times out ambiguously. */
  | 'reversal-timeout'
  /**
   * A-132 - the provider never answers: every call waits until its budget or the request's
   * deadline ends it, then fails as the live driver's would (UNKNOWN for a write, RETRYABLE for a
   * read).
   */
  | 'unresponsive';

interface MockOrderRecord {
  providerOrderId: string;
  amountPaise: number;
  currency: string;
  receipt: string;
  status: string;
  notes: Record<string, string>;
  /** As the order asked (A-015): in `manual` a completed checkout stays `authorized`. */
  capture: 'automatic' | 'manual';
}

interface MockPaymentRecord {
  providerPaymentId: string;
  providerOrderId: string;
  amountPaise: number;
  capturedPaise: number;
  refundedPaise: number;
  status: string;
  method: string;
  scenario: MockScenario;
  /** Unix milliseconds. */
  createdAt: number;
}

/** Deterministic ids: the same seed always produces the same id, so fixtures are stable. */
function stableId(prefix: string, seed: string): string {
  return `${prefix}_${createHash('sha256').update(seed).digest('hex').slice(0, 14)}`;
}

export class MockPaymentDriver implements PaymentDriver {
  readonly name: PaymentDriverName = 'mock';

  readonly keyId = MOCK_KEY_ID;
  readonly keySecret = MOCK_KEY_SECRET;
  readonly webhookSecret = MOCK_WEBHOOK_SECRET;

  /**
   * The secrets above are public, so anybody can produce a "valid" mock signature. Where that
   * matters - production - every signature is refused instead, so a forged checkout or webhook can
   * never confirm an order that nobody paid for.
   */
  private readonly refuseSignatures: boolean;
  /** A-132 - one call's budget (`PAYMENT_PROVIDER_BUDGET_MS`), as the live driver has. */
  private readonly defaultBudgetMs: number;
  private budgetMs: number;

  constructor(options: { refuseSignatures?: boolean; budgetMs?: number } = {}) {
    this.refuseSignatures = options.refuseSignatures ?? false;
    this.defaultBudgetMs = options.budgetMs ?? env.PAYMENT_PROVIDER_BUDGET_MS;
    this.budgetMs = this.defaultBudgetMs;
  }

  private scenario: MockScenario = 'success';
  private providerReverses = false;
  private transfersPending = false;
  private permissiveRefunds = false;
  private reversalNonce = 0;
  private readonly orders = new Map<string, MockOrderRecord>();
  private readonly payments = new Map<string, MockPaymentRecord>();
  private readonly transfers = new Map<string, ProviderTransfer[]>();
  private readonly reversals = new Map<string, ProviderReversal[]>();
  private readonly refunds = new Map<string, ProviderRefund>();
  private readonly refundKeys = new Map<string, { refundId: string; amountPaise: number }>();

  /** Tests drive the simulator through this rather than through magic amounts. */
  setScenario(scenario: MockScenario): void {
    this.scenario = scenario;
  }

  /** Test seam (A-132): one call's budget; `null` puts back the configured one. */
  setBudgetMs(budgetMs: number | null): void {
    this.budgetMs = budgetMs ?? this.defaultBudgetMs;
  }

  /**
   * A-132 - what reaching the provider costs a call: nothing, unless the request it runs in is out
   * of time or gone (never sent: RETRYABLE), or the provider is `unresponsive` (the call waits for
   * its budget or the request's deadline, then fails as the live driver's does).
   */
  private async network(operation: string, write: boolean): Promise<void> {
    const deadline = currentDeadline();

    if (this.scenario === 'unresponsive') {
      const waitMs = Math.min(this.budgetMs, deadline?.remainingMs() ?? this.budgetMs);
      await pause(waitMs, deadline?.signal);
      throw new ProviderCallError(
        write ? 'UNKNOWN' : 'RETRYABLE',
        write
          ? 'The payment provider did not confirm this request'
          : 'The payment provider could not be read',
        { details: { operation } },
      );
    }

    if (deadline?.signal.aborted) {
      throw new ProviderCallError(
        'RETRYABLE',
        'The payment provider could not be reached in time',
        {
          details: { operation },
        },
      );
    }
  }

  reset(): void {
    this.scenario = 'success';
    this.budgetMs = this.defaultBudgetMs;
    this.providerReverses = false;
    this.transfersPending = false;
    this.permissiveRefunds = false;
    this.orders.clear();
    this.payments.clear();
    this.transfers.clear();
    this.reversals.clear();
    this.refunds.clear();
    this.refundKeys.clear();
  }

  /** ₹x.97/.98/.99 endings pick a scenario, so seeds and .http files can too. */
  private scenarioForAmount(amountPaise: number): MockScenario {
    if (this.scenario !== 'success') return this.scenario;
    switch (amountPaise % 100) {
      case 99:
        return 'failure';
      case 98:
        return 'timeout';
      case 97:
        return 'transfer-failure';
      default:
        return 'success';
    }
  }

  capabilities(): PaymentDriverCapabilities {
    return {
      supportsSplit: true,
      supportsInstantRefund: true,
      supportsOnHoldTransfers: true,
      supportsPartialCapture: false,
      supportsSettlementFetch: true,
      // Flipped by `setReversesTransfersWithRefund` so both H5 shapes are testable.
      reversesTransfersWithRefund: this.providerReverses,
      supportsClientReference: true,
      supportsIdempotencyKey: true,
    };
  }

  /** Test seam: simulate a provider that reverses linked-account transfers itself. */
  setReversesTransfersWithRefund(value: boolean): void {
    this.providerReverses = value;
  }

  /**
   * Test seam (A-163): answer new transfers `pending`, as Razorpay does, instead of settling them
   * at once. They then move only through `transfer.*` events or reconciliation.
   */
  setTransfersAnswerPending(value: boolean): void {
    this.transfersPending = value;
  }

  /**
   * Test seam: a provider that will refund anything you ask for.
   *
   * Used to prove our own guard is what stops an over-refund, rather than the provider's.
   */
  setPermissiveRefunds(value: boolean): void {
    this.permissiveRefunds = value;
  }

  /* ------------------------------------------------------------- orders */

  async createOrder(input: CreateOrderInput): Promise<ProviderOrder> {
    await this.network('createOrder', true);
    const scenario = this.scenarioForAmount(input.amountPaise);
    if (scenario === 'timeout') {
      throw new AppError(504, 'PAYMENT_PROVIDER_TIMEOUT', 'The payment provider did not respond');
    }

    const providerOrderId = stableId('order_mock', `${input.receipt}:${input.amountPaise}`);
    const record: MockOrderRecord = {
      providerOrderId,
      amountPaise: input.amountPaise,
      currency: input.currency ?? 'INR',
      receipt: input.receipt,
      status: 'created',
      notes: input.notes ?? {},
      capture: input.capture?.mode === 'MANUAL' ? 'manual' : 'automatic',
    };
    this.orders.set(providerOrderId, record);

    return { ...record, raw: this.orderEntity(record) };
  }

  async fetchOrder(providerOrderId: string): Promise<ProviderOrder> {
    await this.network('fetchOrder', false);
    const record = this.orders.get(providerOrderId);
    if (!record) throw AppError.notFound('No such provider order', { providerOrderId });
    return { ...record, raw: this.orderEntity(record) };
  }

  async fetchOrderPayments(providerOrderId: string): Promise<ProviderPayment[]> {
    await this.network('fetchOrderPayments', false);
    if (!this.orders.has(providerOrderId)) {
      throw AppError.notFound('No such provider order', { providerOrderId });
    }
    return [...this.payments.values()]
      .filter((record) => record.providerOrderId === providerOrderId)
      .map((record) => this.toProviderPayment(record));
  }

  /** M7 - the order the way Razorpay reports it (`razorpay.shapes`). */
  private orderEntity(record: MockOrderRecord): Record<string, unknown> {
    return razorpayShapes.order({
      id: record.providerOrderId,
      amount: record.amountPaise,
      receipt: record.receipt,
      status: record.status as RazorpayOrderStatus,
      notes: record.notes,
    });
  }

  /* ----------------------------------------------------------- payments */

  /**
   * Test-only: pretend the shopper completed the checkout widget. Returns exactly what the browser
   * would hand back, signature included.
   */
  simulateCheckout(providerOrderId: string): {
    providerOrderId: string;
    providerPaymentId: string;
    signature: string;
  } {
    const order = this.orders.get(providerOrderId);
    if (!order) throw AppError.notFound('No such provider order', { providerOrderId });

    const providerPaymentId = stableId('pay_mock', providerOrderId);
    const scenario = this.scenarioForAmount(order.amountPaise);
    // In manual capture the money is only authorised until somebody captures it.
    const settled =
      scenario === 'failure' ? 'failed' : order.capture === 'manual' ? 'authorized' : 'captured';

    this.payments.set(providerPaymentId, {
      providerPaymentId,
      providerOrderId,
      amountPaise: order.amountPaise,
      capturedPaise: settled === 'captured' ? order.amountPaise : 0,
      refundedPaise: 0,
      status: settled,
      method: 'upi',
      scenario,
      createdAt: Date.now(),
    });

    order.status = settled === 'captured' ? 'paid' : 'attempted';

    const signature =
      scenario === 'signature-mismatch'
        ? randomBytes(32).toString('hex')
        : this.sign(`${providerOrderId}|${providerPaymentId}`);

    return { providerOrderId, providerPaymentId, signature };
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.keySecret).update(payload).digest('hex');
  }

  verifyPaymentSignature(input: {
    providerOrderId: string;
    providerPaymentId: string;
    signature: string;
  }): boolean {
    if (this.refuseSignatures) return false;

    const expected = Buffer.from(this.sign(`${input.providerOrderId}|${input.providerPaymentId}`));
    const provided = Buffer.from(input.signature ?? '');

    // Length is not a secret, and timingSafeEqual throws on a mismatch.
    if (expected.length !== provided.length) return false;
    return timingSafeEqual(expected, provided);
  }

  async fetchPayment(providerPaymentId: string): Promise<ProviderPayment> {
    await this.network('fetchPayment', false);
    const record = this.payments.get(providerPaymentId);
    if (!record) throw AppError.notFound('No such payment', { providerPaymentId });
    return this.toProviderPayment(record);
  }

  async capturePayment(
    providerPaymentId: string,
    amountPaise: number,
    currency = 'INR',
  ): Promise<ProviderPayment> {
    await this.network('capturePayment', true);
    const record = this.payments.get(providerPaymentId);
    if (!record) throw AppError.notFound('No such payment', { providerPaymentId });

    if (record.scenario === 'failure') {
      throw new AppError(402, 'PAYMENT_FAILED', 'The payment was declined');
    }

    // Razorpay captures exactly the authorised amount; there is no partial capture.
    record.capturedPaise = amountPaise;
    record.status = 'captured';
    const order = this.orders.get(record.providerOrderId);
    if (order) order.status = 'paid';

    return { ...this.toProviderPayment(record), currency };
  }

  private toProviderPayment(record: MockPaymentRecord): ProviderPayment {
    const failed = record.status === 'failed';
    return {
      providerPaymentId: record.providerPaymentId,
      providerOrderId: record.providerOrderId,
      status: record.status,
      amountPaise: record.amountPaise,
      capturedPaise: record.capturedPaise,
      currency: 'INR',
      method: record.method,
      methodDetail: record.method === 'upi' ? 'mock@upi' : null,
      // 2% + 18% GST, the shape of a real Razorpay fee, so fee handling is exercised.
      feePaise: Math.round(record.capturedPaise * 0.02),
      taxPaise: Math.round(record.capturedPaise * 0.02 * 0.18),
      errorCode: failed ? 'BAD_REQUEST_ERROR' : null,
      errorDescription: failed ? 'Payment failed in the mock simulator' : null,
      errorSource: failed ? 'customer' : null,
      errorStep: failed ? 'payment_authentication' : null,
      errorReason: failed ? 'payment_failed' : null,
      createdAt: new Date(record.createdAt),
      raw: this.paymentEntity(record.providerPaymentId),
    };
  }

  /* ---------------------------------------------------------- transfers */

  async createTransfers(
    providerPaymentId: string,
    requests: ProviderTransferRequest[],
  ): Promise<ProviderTransfer[]> {
    await this.network('createTransfers', true);
    const record = this.payments.get(providerPaymentId);
    if (!record) throw AppError.notFound('No such payment', { providerPaymentId });

    const created = requests.map((request, index): ProviderTransfer => {
      // Read from the CURRENT scenario, not the one frozen at payment time, so a retry after the
      // provider recovers behaves like a retry after the provider recovers. Only the FIRST leg
      // fails, because a partial failure is the case worth being able to reproduce.
      const failed = this.scenario === 'transfer-failure' && index === 0;
      // The mock settles a transfer at once unless told to answer as Razorpay does (`pending`).
      const status = failed ? 'failed' : this.transfersPending ? 'pending' : 'processed';

      const providerTransferId = stableId(
        'trf_mock',
        `${providerPaymentId}:${request.account}:${index}`,
      );

      return {
        providerTransferId,
        providerRecipientId: request.account,
        amountPaise: request.amountPaise,
        feePaise: 0,
        taxPaise: 0,
        status,
        onHold: request.onHold ?? false,
        settlementStatus: failed ? null : 'pending',
        errorCode: failed ? 'SERVER_ERROR' : null,
        errorDescription: failed ? 'Transfer rejected by the mock simulator' : null,
        notes: request.notes ?? {},
        raw: razorpayShapes.transfer({
          id: providerTransferId,
          source: providerPaymentId,
          recipient: request.account,
          amount: request.amountPaise,
          status,
          notes: request.notes ?? {},
          onHold: request.onHold ?? false,
          error: failed
            ? {
                code: 'SERVER_ERROR',
                description: 'Transfer rejected by the mock simulator',
                reason: 'server_error',
              }
            : null,
          view: 'create',
        }),
      };
    });

    this.transfers.set(providerPaymentId, [
      ...(this.transfers.get(providerPaymentId) ?? []).filter(
        (existing) =>
          !created.some((entry) => entry.providerTransferId === existing.providerTransferId),
      ),
      ...created,
    ]);

    return created;
  }

  async fetchTransfers(providerPaymentId: string): Promise<ProviderTransfer[]> {
    await this.network('fetchTransfers', false);
    return this.transfers.get(providerPaymentId) ?? [];
  }

  async reverseTransfer(
    providerTransferId: string,
    amountPaise: number,
    notes: Record<string, string> = {},
  ): Promise<ProviderReversal> {
    await this.network('reverseTransfer', true);
    for (const list of this.transfers.values()) {
      const transfer = list.find((entry) => entry.providerTransferId === providerTransferId);
      if (!transfer) continue;

      // Same three-way classification as refunds: a reversal we cannot confirm must not be retried.
      if (this.scenario === 'reversal-timeout') {
        throw new ProviderCallError('UNKNOWN', 'Simulated timeout during reversal');
      }

      // Unique per call: a real provider never reuses a reversal id, and our schema enforces it.
      const providerReversalId = stableId(
        'rvrsl_mock',
        `${providerTransferId}:${amountPaise}:${this.reversalNonce++}`,
      );

      const reversal: ProviderReversal = {
        providerReversalId,
        providerTransferId,
        amountPaise,
        status: 'processed',
        notes,
        raw: razorpayShapes.reversal({
          id: providerReversalId,
          transferId: providerTransferId,
          amount: amountPaise,
          notes,
        }),
      };
      this.reversals.set(providerTransferId, [
        ...(this.reversals.get(providerTransferId) ?? []),
        reversal,
      ]);
      return reversal;
    }
    throw AppError.notFound('No such transfer', { providerTransferId });
  }

  async fetchReversals(providerTransferId: string): Promise<ProviderReversal[]> {
    await this.network('fetchReversals', false);
    return this.reversals.get(providerTransferId) ?? [];
  }

  /* ------------------------------------------------------------ refunds */

  async createRefund(providerPaymentId: string, input: CreateRefundInput): Promise<ProviderRefund> {
    await this.network('createRefund', true);
    const record = this.payments.get(providerPaymentId);
    if (!record) throw AppError.notFound('No such payment', { providerPaymentId });

    // M7 - Razorpay de-duplicates a refund by its `X-Refund-Idempotency` key: the same key and
    // body answer the original refund; the same key with another body is a BAD_REQUEST. It never
    // de-duplicates by notes, so neither does this.
    if (input.idempotencyKey) {
      const seen = this.refundKeys.get(input.idempotencyKey);
      if (seen) {
        if (seen.amountPaise !== input.amountPaise) {
          throw new ProviderCallError(
            'TERMINAL',
            'The request body differs from the earlier request with this key',
            { status: 400, providerCode: 'BAD_REQUEST_ERROR' },
          );
        }
        return this.refunds.get(seen.refundId)!;
      }
    }

    // The provider considered the request and said no. Nothing moved.
    if (this.scenario === 'refund-failure') {
      throw new ProviderCallError('TERMINAL', 'Simulated refund rejection', { status: 422 });
    }

    // The request never landed. Safe to retry.
    if (this.scenario === 'refund-unreachable') {
      throw new ProviderCallError('RETRYABLE', 'Simulated network failure before send');
    }

    const refundable = record.capturedPaise - record.refundedPaise;
    if (input.amountPaise > refundable) {
      /**
       * H7 - defence in depth ONLY, and deliberately permissive when asked to be.
       *
       * A remote system's validation can never be load-bearing for a local invariant: it may be
       * relaxed, versioned, or simply absent. `setPermissiveRefunds(true)` proves the LOCAL
       * reservation rejects an over-refund even when the provider would happily allow it.
       */
      if (!this.permissiveRefunds) {
        throw new ProviderCallError('TERMINAL', 'Refund is larger than the captured amount', {
          status: 422,
          details: { refundable, requested: input.amountPaise },
        });
      }
    }

    record.refundedPaise += input.amountPaise;

    const reversals: ProviderReversal[] =
      this.providerReverses && input.reverseAllTransfers
        ? (this.transfers.get(providerPaymentId) ?? []).map((transfer) => ({
            providerReversalId: stableId('rvsl_mock', `${transfer.providerTransferId}:auto`),
            providerTransferId: transfer.providerTransferId,
            // The provider reverses each transfer's share of the refund.
            amountPaise: Math.round(
              (transfer.amountPaise * input.amountPaise) / record.capturedPaise,
            ),
            status: 'processed',
            notes: {},
            raw: { entity: 'reversal', auto: true },
          }))
        : [];

    const providerRefundId = stableId('rfnd_mock', `${providerPaymentId}:${record.refundedPaise}`);
    const refund: ProviderRefund = {
      providerRefundId,
      providerPaymentId,
      amountPaise: input.amountPaise,
      status: 'processed',
      speed: input.speed ?? 'NORMAL',
      errorCode: null,
      errorDescription: null,
      clientReference: input.clientReference ?? null,
      reversals,
      raw: razorpayShapes.refund({
        id: providerRefundId,
        paymentId: providerPaymentId,
        amount: input.amountPaise,
        status: 'processed',
        notes: {
          ...(input.notes ?? {}),
          ...(input.clientReference ? { clientReference: input.clientReference } : {}),
        },
      }),
    };

    this.refunds.set(refund.providerRefundId, refund);
    if (input.idempotencyKey) {
      this.refundKeys.set(input.idempotencyKey, {
        refundId: refund.providerRefundId,
        amountPaise: input.amountPaise,
      });
    }

    // THE DANGEROUS CASE: the provider has recorded the refund, and then the answer is lost. We
    // must not know whether it worked.
    if (this.scenario === 'refund-timeout') {
      throw new ProviderCallError('UNKNOWN', 'Simulated timeout after the provider accepted it');
    }

    return refund;
  }

  async fetchRefund(providerRefundId: string): Promise<ProviderRefund> {
    await this.network('fetchRefund', false);
    const refund = this.refunds.get(providerRefundId);
    if (!refund) throw AppError.notFound('No such refund', { providerRefundId });
    return refund;
  }

  /** H3 - lets a retry discover a refund the provider already holds for our client reference. */
  async fetchRefundsForPayment(providerPaymentId: string): Promise<ProviderRefund[]> {
    await this.network('fetchRefundsForPayment', false);
    return [...this.refunds.values()].filter(
      (refund) => refund.providerPaymentId === providerPaymentId,
    );
  }

  /* -------------------------------------------------------- settlements */

  async fetchSettlements(from: Date, to: Date): Promise<ProviderSettlement[]> {
    await this.network('fetchSettlements', false);
    const captured = [...this.payments.values()].filter((entry) => entry.status === 'captured');
    if (captured.length === 0) return [];

    const amountPaise = captured.reduce((sum, entry) => sum + entry.capturedPaise, 0);
    const feePaise = Math.round(amountPaise * 0.02);
    const providerSettlementId = stableId('setl_mock', `${from.toISOString()}:${to.toISOString()}`);
    const taxPaise = Math.round(feePaise * 0.18);

    return [
      {
        providerSettlementId,
        amountPaise: amountPaise - feePaise,
        feePaise,
        taxPaise,
        utr: 'MOCKUTR0000001',
        status: 'processed',
        settledAt: to.toISOString(),
        raw: razorpayShapes.settlement({
          id: providerSettlementId,
          amount: amountPaise - feePaise,
          fees: feePaise,
          tax: taxPaise,
          utr: 'MOCKUTR0000001',
          createdAt: Math.floor(to.getTime() / 1000),
        }),
      },
    ];
  }

  /* ----------------------------------------------------------- webhooks */

  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string): boolean {
    if (this.refuseSignatures) return false;

    const expected = Buffer.from(
      createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex'),
    );
    const provided = Buffer.from(signatureHeader ?? '');

    if (expected.length !== provided.length) return false;
    return timingSafeEqual(expected, provided);
  }

  parseWebhook(rawBody: Buffer, eventId?: string | null): ParsedWebhook {
    const payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    const event = String(payload.event ?? 'unknown');

    return {
      // A-012 - as Razorpay: the header's id, else the body's hash.
      providerEventId: webhookEventId(rawBody, eventId),
      eventType: event,
      // A-013 - the entity of the event's family, exactly as the live driver chooses it.
      entity: webhookEntity(event, payload),
      payload,
    };
  }

  /**
   * Test-only: a signed delivery of an event, as Razorpay sends it (M7): the documented envelope
   * with no id in the body, the event id in `x-razorpay-event-id`, the HMAC of the raw body in
   * `x-razorpay-signature`. `order.paid` carries the payment by default, like Razorpay's.
   */
  buildWebhook(
    eventType: string,
    entity: Record<string, unknown>,
    options: { eventId?: string; entityKey?: string } = {},
  ): { body: Buffer; signature: string; eventId: string; headers: Record<string, string> } {
    const entityKey =
      options.entityKey ?? (eventType === 'order.paid' ? 'payment' : eventType.split('.')[0]!);
    const eventId =
      options.eventId ?? stableId('evt_mock', `${eventType}:${JSON.stringify(entity)}`);

    const body = Buffer.from(
      JSON.stringify(
        razorpayShapes.event(eventType, {
          [entityKey]: entity,
        } as Parameters<typeof razorpayShapes.event>[1]),
      ),
    );
    const signature = createHmac('sha256', this.webhookSecret).update(body).digest('hex');

    return {
      body,
      signature,
      eventId,
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': signature,
        'X-Razorpay-Event-Id': eventId,
      },
    };
  }
  /**
   * Test-only: the payment as Razorpay reports it (M7: `razorpay.shapes`, the documented fields and
   * nothing else - Razorpay has no `amount_captured`; a captured payment is `captured: true`).
   */
  paymentEntity(providerPaymentId: string): Record<string, unknown> {
    const record = this.payments.get(providerPaymentId);
    if (!record) throw AppError.notFound('No such payment', { providerPaymentId });

    const failed = record.status === 'failed';
    return razorpayShapes.payment({
      id: record.providerPaymentId,
      orderId: record.providerOrderId,
      amount: record.amountPaise,
      status: record.status as RazorpayPaymentStatus,
      amountRefunded: record.refundedPaise,
      fee: Math.round(record.capturedPaise * 0.02),
      tax: Math.round(record.capturedPaise * 0.02 * 0.18),
      error: failed
        ? {
            code: 'BAD_REQUEST_ERROR',
            description: 'Payment failed in the mock simulator',
            source: 'customer',
            step: 'payment_authentication',
            reason: 'payment_failed',
          }
        : null,
      createdAt: Math.floor(record.createdAt / 1000),
    });
  }
}
