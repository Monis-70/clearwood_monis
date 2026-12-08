import { createHmac, timingSafeEqual } from 'node:crypto';

import type { PaymentDriver as PaymentDriverName } from '@shared/enums';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { currentDeadline, pause, timeoutSignal, untilAborted } from '../../utils/deadline';

import {
  isPreConnectError,
  ProviderCallError,
  redactProviderPayload,
  REFUND_IDEMPOTENCY_KEY,
  reversalFromEntity,
  transferFromEntity,
  webhookEntity,
  webhookEventId,
} from './payment.driver';
import type {
  CreateOrderInput,
  CreateRefundInput,
  OrderCapturePolicy,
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

/**
 * Razorpay, including Route split payments.
 *
 * FOUR THINGS THIS FILE IS CAREFUL ABOUT:
 *
 *  1. **No amount conversion.** Razorpay's API speaks integer paise and so do we, so an amount
 *     crosses this boundary untouched. There is deliberately not a single `* 100` in this file.
 *  2. **A request is sent once (M1, A-011).** Only a connection refused before anything was sent
 *     is tried again. Every other failure - a timeout, a reset after connecting, a 5xx, a 409, an
 *     unreadable answer - leaves us not knowing whether Razorpay acted, so it surfaces as an
 *     UNKNOWN `ProviderCallError` and the caller settles it by READING Razorpay back (refunds by
 *     payment, transfers by `notes.allocationId`, an order by its receipt), never by sending again.
 *     Refunds carry Razorpay's documented `X-Refund-Idempotency` key; no other header is invented.
 *  3. **Constant-time signatures.** Both verifications use `timingSafeEqual`.
 *  4. **The key secret never escapes.** It is used to build an Authorization header and to sign,
 *     and it is never logged, never put in an error and never stored — responses go through
 *     `redactProviderPayload` before they are returned.
 *  5. **A call is bounded (A-132).** Attempts and back-off together end within the call's budget
 *     (`PAYMENT_PROVIDER_BUDGET_MS`) and within the deadline of the request it runs in, which also
 *     ends it when the client goes away. Cut short after the request may have left, it is a
 *     timeout like any other (UNKNOWN for a write, RETRYABLE for a read); before anything was
 *     sent, RETRYABLE.
 *
 * The HTTP client is injected so tests can drive every branch without a network.
 */

export type HttpResponse = { status: number; body: unknown };

export interface PaymentHttpClient {
  request(init: {
    method: 'GET' | 'POST';
    url: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    /** A-132 - ends the request early: the call's budget or the request's deadline ran out. */
    signal?: AbortSignal;
  }): Promise<HttpResponse>;
}

/** The default client. `fetch` is global on Node 18+, so there is no dependency to add. */
export const fetchHttpClient: PaymentHttpClient = {
  async request({ method, url, headers, body, timeoutMs, signal }) {
    const response = await fetch(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal: timeoutSignal(timeoutMs, signal),
    });

    const text = await response.text();
    return {
      status: response.status,
      body: text ? (JSON.parse(text) as unknown) : null,
    };
  },
};

interface RazorpayErrorBody {
  error?: { code?: string; description?: string; reason?: string; step?: string; source?: string };
}

function asRecord(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The order's `payment` capture settings (docs: payments/payments/capture-settings/api). In
 * AUTOMATIC mode Razorpay captures what is authorised within the window; in MANUAL mode we must
 * capture it within the window. Either way an authorisation still uncaptured when the window ends
 * is refunded by Razorpay, so nothing can be captured after it (A-015).
 */
export function captureSettings(policy: OrderCapturePolicy): Record<string, unknown> {
  const window = policy.windowMinutes;
  return policy.mode === 'MANUAL'
    ? {
        capture: 'manual',
        capture_options: { manual_expiry_period: window, refund_speed: 'normal' },
      }
    : {
        capture: 'automatic',
        capture_options: {
          automatic_expiry_period: window,
          manual_expiry_period: window,
          refund_speed: 'normal',
        },
      };
}

export class RazorpayPaymentDriver implements PaymentDriver {
  readonly name: PaymentDriverName = 'razorpay';

  private readonly keyId: string;
  private readonly keySecret: string;
  private readonly webhookSecret: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly preConnectRetries: number;
  private readonly budgetMs: number;

  constructor(
    private readonly http: PaymentHttpClient = fetchHttpClient,
    options: {
      keyId?: string;
      keySecret?: string;
      webhookSecret?: string;
      baseUrl?: string;
      /** Per request (`PAYMENT_HTTP_TIMEOUT_MS`). */
      timeoutMs?: number;
      /** Retries of a request whose connection was refused before it was sent (`PAYMENT_MAX_RETRIES`). */
      preConnectRetries?: number;
      /** A-132 - one call, every attempt and back-off included (`PAYMENT_PROVIDER_BUDGET_MS`). */
      budgetMs?: number;
    } = {},
  ) {
    // env already refuses to boot with PAYMENT_DRIVER=razorpay and any of these missing.
    this.keyId = options.keyId ?? env.RAZORPAY_KEY_ID ?? '';
    this.keySecret = options.keySecret ?? env.RAZORPAY_KEY_SECRET ?? '';
    this.webhookSecret = options.webhookSecret ?? env.RAZORPAY_WEBHOOK_SECRET ?? '';
    this.baseUrl = (options.baseUrl ?? env.RAZORPAY_API_BASE).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? env.PAYMENT_HTTP_TIMEOUT_MS;
    this.preConnectRetries = options.preConnectRetries ?? env.PAYMENT_MAX_RETRIES;
    this.budgetMs = options.budgetMs ?? env.PAYMENT_PROVIDER_BUDGET_MS;
  }

  capabilities(): PaymentDriverCapabilities {
    return {
      supportsSplit: true,
      supportsInstantRefund: true,
      supportsOnHoldTransfers: true,
      // Razorpay's capture must equal the authorised amount.
      supportsPartialCapture: false,
      supportsSettlementFetch: true,
      /**
       * Razorpay CAN reverse linked-account transfers via `reverse_all`, but we do not use it: we
       * plan reversals ourselves so each one is recorded against the transfer it undoes and the
       * ledger can be verified. Advertising false here is what keeps H5's single decision honest.
       */
      reversesTransfersWithRefund: false,
      supportsClientReference: true,
      supportsIdempotencyKey: true,
    };
  }

  /* --------------------------------------------------------------- http */

  private authHeader(): string {
    return `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64')}`;
  }

  /**
   * One request. A connection refused before anything was sent is the only failure tried again
   * (nothing can have reached Razorpay); everything else ends the call at once, because sending a
   * POST again after an ambiguous outcome is how one refund becomes two. A 4xx can therefore never
   * follow an ambiguous attempt inside one call. A failed read is RETRYABLE (a read changes
   * nothing); a failed write is UNKNOWN unless Razorpay answered it with a 4xx (TERMINAL) - and a
   * 409 means an earlier request with the same key is still being processed, so it is UNKNOWN too.
   *
   * A-132 - the call ends by its budget, or the request's deadline when that comes first: each
   * attempt's timeout is cut to what is left, and the request's signal (its deadline, or its client
   * gone) ends an attempt in flight. Out of time before an attempt is sent - nothing has left in
   * this call, since only refused connections loop - it is RETRYABLE.
   */
  private async call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    options: { refundIdempotencyKey?: string } = {},
  ): Promise<Record<string, unknown>> {
    const url = `${this.baseUrl}${path}`;
    const write = method === 'POST';

    const headers: Record<string, string> = {
      Authorization: this.authHeader(),
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.refundIdempotencyKey !== undefined) {
      if (!REFUND_IDEMPOTENCY_KEY.test(options.refundIdempotencyKey)) {
        throw new Error('X-Refund-Idempotency needs at least 10 characters of [A-Za-z0-9_-]');
      }
      headers['X-Refund-Idempotency'] = options.refundIdempotencyKey;
    }

    const deadline = currentDeadline();
    const endsAt = Math.min(Date.now() + this.budgetMs, deadline?.at ?? Number.POSITIVE_INFINITY);

    for (let attempt = 0; ; attempt += 1) {
      const left = endsAt - Date.now();
      if (left <= 0 || deadline?.signal.aborted) {
        logger.warn(
          { method, path, attempts: attempt, budgetMs: this.budgetMs },
          'razorpay call out of time before it was sent',
        );
        throw new ProviderCallError(
          'RETRYABLE',
          'The payment provider could not be reached in time',
          { details: { method, path } },
        );
      }

      const timeoutMs = Math.min(this.timeoutMs, left);
      const signal = timeoutSignal(timeoutMs, deadline?.signal);
      let response: HttpResponse;
      try {
        response = await untilAborted(
          this.http.request({
            method,
            url,
            headers,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            timeoutMs,
            signal,
          }),
          signal,
        );
      } catch (error) {
        if (isPreConnectError(error)) {
          if (attempt < this.preConnectRetries) {
            await this.backoff(attempt, endsAt, deadline?.signal);
            continue;
          }
          throw new ProviderCallError('RETRYABLE', 'The payment provider could not be reached', {
            details: { method, path },
          });
        }

        logger.warn(
          { method, path, err: error },
          write
            ? 'razorpay write ended without an answer - outcome unknown, to be read back'
            : 'razorpay read failed',
        );
        throw new ProviderCallError(
          write ? 'UNKNOWN' : 'RETRYABLE',
          write
            ? 'The payment provider did not confirm this request'
            : 'The payment provider could not be read',
          { details: { method, path } },
        );
      }

      if (response.status >= 200 && response.status < 300) return asRecord(response.body);
      throw this.toProviderError(method, path, response);
    }
  }

  /**
   * Exponential with full jitter, so a provider blip does not turn into a thundering herd; never
   * past the call's end, and cut short when the request's signal aborts.
   */
  private async backoff(attempt: number, endsAt: number, signal?: AbortSignal): Promise<void> {
    const ceiling = Math.min(500 * 2 ** attempt, 4_000);
    const delay = Math.min(Math.floor(Math.random() * ceiling), endsAt - Date.now());
    await pause(delay, signal);
  }

  private toProviderError(
    method: 'GET' | 'POST',
    path: string,
    response: HttpResponse,
  ): ProviderCallError {
    const error = (response.body as RazorpayErrorBody | null)?.error ?? {};
    const considered = response.status >= 400 && response.status < 500 && response.status !== 409;
    const outcome = considered ? 'TERMINAL' : method === 'POST' ? 'UNKNOWN' : 'RETRYABLE';

    // The description is the provider's own words; the secret is never part of it.
    return new ProviderCallError(
      outcome,
      error.description ??
        (response.status === 409
          ? 'The payment provider is still processing an earlier request with this key'
          : 'The payment provider rejected the request'),
      {
        providerCode: error.code ?? null,
        status: response.status,
        details: {
          method,
          path,
          reason: error.reason ?? null,
          step: error.step ?? null,
          source: error.source ?? null,
        },
      },
    );
  }
  /* ------------------------------------------------------------- orders */

  async createOrder(input: CreateOrderInput): Promise<ProviderOrder> {
    const raw = await this.call('POST', '/v1/orders', {
      // Already paise on both sides — no conversion, deliberately.
      amount: input.amountPaise,
      currency: input.currency ?? 'INR',
      receipt: input.receipt,
      notes: input.notes ?? {},
      ...(input.capture ? { payment: captureSettings(input.capture) } : {}),
      ...(input.transfers?.length
        ? {
            transfers: input.transfers.map((transfer) => ({
              account: transfer.account,
              amount: transfer.amountPaise,
              currency: transfer.currency ?? 'INR',
              notes: transfer.notes ?? {},
              on_hold: transfer.onHold ? 1 : 0,
            })),
          }
        : {}),
    });

    return {
      providerOrderId: String(raw.id),
      amountPaise: Number(raw.amount ?? input.amountPaise),
      currency: String(raw.currency ?? 'INR'),
      status: String(raw.status ?? 'created'),
      receipt: String(raw.receipt ?? input.receipt),
      raw: redactProviderPayload(raw) as Record<string, unknown>,
    };
  }

  async fetchOrder(providerOrderId: string): Promise<ProviderOrder> {
    const raw = await this.call('GET', `/v1/orders/${encodeURIComponent(providerOrderId)}`);

    return {
      providerOrderId: String(raw.id),
      amountPaise: Number(raw.amount ?? 0),
      currency: String(raw.currency ?? 'INR'),
      status: String(raw.status ?? 'created'),
      receipt: String(raw.receipt ?? ''),
      raw: redactProviderPayload(raw) as Record<string, unknown>,
    };
  }

  /* ----------------------------------------------------------- payments */

  verifyPaymentSignature(input: {
    providerOrderId: string;
    providerPaymentId: string;
    signature: string;
  }): boolean {
    const expected = Buffer.from(
      createHmac('sha256', this.keySecret)
        .update(`${input.providerOrderId}|${input.providerPaymentId}`)
        .digest('hex'),
    );
    const provided = Buffer.from(input.signature ?? '');

    if (expected.length !== provided.length) return false;
    return timingSafeEqual(expected, provided);
  }

  private toPayment(raw: Record<string, unknown>): ProviderPayment {
    const error = asRecord(raw);

    return {
      providerPaymentId: String(raw.id),
      providerOrderId: stringOrNull(raw.order_id),
      status: String(raw.status ?? 'created'),
      amountPaise: Number(raw.amount ?? 0),
      // Razorpay reports a capture as captured: true; it captures the whole amount or nothing.
      capturedPaise: raw.captured === true ? Number(raw.amount ?? 0) : 0,
      currency: String(raw.currency ?? 'INR'),
      method: stringOrNull(raw.method),
      methodDetail: stringOrNull(raw.vpa) ?? stringOrNull(raw.bank) ?? stringOrNull(raw.wallet),
      feePaise: intOrNull(raw.fee),
      taxPaise: intOrNull(raw.tax),
      errorCode: stringOrNull(error.error_code),
      errorDescription: stringOrNull(error.error_description),
      errorSource: stringOrNull(error.error_source),
      errorStep: stringOrNull(error.error_step),
      errorReason: stringOrNull(error.error_reason),
      createdAt: typeof raw.created_at === 'number' ? new Date(raw.created_at * 1000) : null,
      raw: redactProviderPayload(raw) as Record<string, unknown>,
    };
  }

  async fetchPayment(providerPaymentId: string): Promise<ProviderPayment> {
    return this.toPayment(
      await this.call('GET', `/v1/payments/${encodeURIComponent(providerPaymentId)}`),
    );
  }

  async fetchOrderPayments(providerOrderId: string): Promise<ProviderPayment[]> {
    const raw = await this.call(
      'GET',
      `/v1/orders/${encodeURIComponent(providerOrderId)}/payments`,
    );

    const items = Array.isArray(raw.items) ? (raw.items as Record<string, unknown>[]) : [];
    return items.map((item) => this.toPayment(item));
  }

  async capturePayment(
    providerPaymentId: string,
    amountPaise: number,
    currency = 'INR',
  ): Promise<ProviderPayment> {
    return this.toPayment(
      await this.call('POST', `/v1/payments/${encodeURIComponent(providerPaymentId)}/capture`, {
        amount: amountPaise,
        currency,
      }),
    );
  }

  /* ---------------------------------------------------------- transfers */

  private toTransfer(raw: Record<string, unknown>): ProviderTransfer {
    return transferFromEntity(raw);
  }

  async createTransfers(
    providerPaymentId: string,
    transfers: ProviderTransferRequest[],
  ): Promise<ProviderTransfer[]> {
    const raw = await this.call(
      'POST',
      `/v1/payments/${encodeURIComponent(providerPaymentId)}/transfers`,
      {
        transfers: transfers.map((transfer) => ({
          account: transfer.account,
          amount: transfer.amountPaise,
          currency: transfer.currency ?? 'INR',
          notes: transfer.notes ?? {},
          on_hold: transfer.onHold ? 1 : 0,
          ...(transfer.onHoldUntil
            ? { on_hold_until: Math.floor(transfer.onHoldUntil.getTime() / 1000) }
            : {}),
        })),
      },
    );

    const items = Array.isArray(raw.items) ? raw.items : [];
    return items.map((item) => this.toTransfer(asRecord(item)));
  }

  async fetchTransfers(providerPaymentId: string): Promise<ProviderTransfer[]> {
    const raw = await this.call(
      'GET',
      `/v1/payments/${encodeURIComponent(providerPaymentId)}/transfers`,
    );
    const items = Array.isArray(raw.items) ? raw.items : [];
    return items.map((item) => this.toTransfer(asRecord(item)));
  }

  async reverseTransfer(
    providerTransferId: string,
    amountPaise: number,
    notes: Record<string, string> = {},
  ): Promise<ProviderReversal> {
    const raw = await this.call(
      'POST',
      `/v1/transfers/${encodeURIComponent(providerTransferId)}/reversals`,
      { amount: amountPaise, notes },
    );

    return reversalFromEntity(raw, providerTransferId);
  }

  async fetchReversals(providerTransferId: string): Promise<ProviderReversal[]> {
    const raw = await this.call(
      'GET',
      `/v1/transfers/${encodeURIComponent(providerTransferId)}/reversals`,
    );
    const items = Array.isArray(raw.items) ? raw.items : [];
    return items.map((item) => reversalFromEntity(asRecord(item), providerTransferId));
  }

  /* ------------------------------------------------------------ refunds */

  private toRefund(raw: Record<string, unknown>): ProviderRefund {
    const notes = asRecord(raw.notes);

    return {
      providerRefundId: String(raw.id),
      providerPaymentId: String(raw.payment_id ?? ''),
      amountPaise: Number(raw.amount ?? 0),
      status: String(raw.status ?? 'pending'),
      speed: String(raw.speed_processed ?? raw.speed_requested ?? 'normal').toUpperCase(),
      errorCode: stringOrNull(asRecord(raw.error).code),
      errorDescription: stringOrNull(asRecord(raw.error).description),
      // Razorpay has no first-class client reference, so ours rides in `notes` and comes back here.
      clientReference: stringOrNull(notes.clientReference),
      // Razorpay does not enumerate reversals on the refund body; they are fetched separately.
      reversals: [],
      raw: redactProviderPayload(raw) as Record<string, unknown>,
    };
  }

  async createRefund(providerPaymentId: string, input: CreateRefundInput): Promise<ProviderRefund> {
    const raw = await this.call(
      'POST',
      `/v1/payments/${encodeURIComponent(providerPaymentId)}/refund`,
      {
        amount: input.amountPaise,
        speed: (input.speed ?? 'NORMAL').toLowerCase(),
        notes: {
          ...(input.notes ?? {}),
          // H3 - deterministic, so a retry after a timeout can find this exact refund.
          ...(input.clientReference ? { clientReference: input.clientReference } : {}),
        },
        ...(input.reverseAllTransfers ? { reverse_all: 1 } : {}),
      },
      input.idempotencyKey === undefined ? {} : { refundIdempotencyKey: input.idempotencyKey },
    );

    return this.toRefund(raw);
  }

  async fetchRefund(providerRefundId: string): Promise<ProviderRefund> {
    return this.toRefund(
      await this.call('GET', `/v1/refunds/${encodeURIComponent(providerRefundId)}`),
    );
  }

  async fetchRefundsForPayment(providerPaymentId: string): Promise<ProviderRefund[]> {
    const raw = await this.call(
      'GET',
      `/v1/payments/${encodeURIComponent(providerPaymentId)}/refunds?count=100`,
    );

    const items = Array.isArray(raw.items) ? (raw.items as Record<string, unknown>[]) : [];
    return items.map((item) => this.toRefund(item));
  }

  /* -------------------------------------------------------- settlements */

  async fetchSettlements(from: Date, to: Date): Promise<ProviderSettlement[]> {
    const params = new URLSearchParams({
      from: String(Math.floor(from.getTime() / 1000)),
      to: String(Math.floor(to.getTime() / 1000)),
      count: '100',
    });

    const raw = await this.call('GET', `/v1/settlements?${params.toString()}`);
    const items = Array.isArray(raw.items) ? raw.items : [];

    return items.map((item) => {
      const entry = asRecord(item);
      return {
        providerSettlementId: String(entry.id),
        amountPaise: Number(entry.amount ?? 0),
        feePaise: Number(entry.fees ?? 0),
        taxPaise: Number(entry.tax ?? 0),
        utr: stringOrNull(entry.utr),
        status: String(entry.status ?? 'created'),
        settledAt:
          typeof entry.created_at === 'number'
            ? new Date(entry.created_at * 1000).toISOString()
            : null,
        raw: redactProviderPayload(entry) as Record<string, unknown>,
      };
    });
  }

  /* ----------------------------------------------------------- webhooks */

  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string): boolean {
    const expected = Buffer.from(
      createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex'),
    );
    const provided = Buffer.from(signatureHeader ?? '');

    if (expected.length !== provided.length) return false;
    return timingSafeEqual(expected, provided);
  }

  parseWebhook(rawBody: Buffer, eventId?: string | null): ParsedWebhook {
    const payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    const eventType = String(payload.event ?? 'unknown');

    return {
      // A-012 - the header's id, else the body's hash; never `event:created_at`.
      providerEventId: webhookEventId(rawBody, eventId),
      eventType,
      // A-013 - the entity of the event's family: a refund.* event is about its refund.
      entity: webhookEntity(eventType, payload),
      payload: redactProviderPayload(payload) as Record<string, unknown>,
    };
  }
}
