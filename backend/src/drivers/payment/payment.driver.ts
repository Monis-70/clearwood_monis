import { createHash } from 'node:crypto';

import type { PaymentDriver as PaymentDriverName, ProviderOutcome } from '@shared/enums';

import { AppError } from '../../utils/AppError';

/**
 * The payment provider boundary.
 *
 * Everything the order module knows about money movement goes through this interface, which is why
 * `mock` can run the entire checkout, split, webhook and refund story offline while `razorpay`
 * talks to the real API with the same call sequence.
 *
 * TWO RULES THE IMPLEMENTATIONS MUST HOLD:
 *
 *  - **Amounts are integer paise, end to end.** Razorpay's API is already in paise, so there is no
 *    conversion anywhere in this layer. A driver that multiplies or divides by 100 is a bug.
 *  - **Signature checks are constant-time.** Both `verifyPaymentSignature` and
 *    `verifyWebhookSignature` compare with `timingSafeEqual`; neither may return early on the first
 *    differing byte.
 */

export interface PaymentDriverCapabilities {
  supportsSplit: boolean;
  supportsInstantRefund: boolean;
  supportsOnHoldTransfers: boolean;
  supportsPartialCapture: boolean;
  supportsSettlementFetch: boolean;
  /**
   * H5 - true when the provider reverses linked-account transfers as PART of the refund.
   * If it does, issuing our own reversals as well would take the money back twice.
   */
  reversesTransfersWithRefund: boolean;
  /** True when a client reference can be sent and later searched for, which is what makes H3 work. */
  supportsClientReference: boolean;
  supportsIdempotencyKey: boolean;
}

/**
 * H4 - a provider failure carrying the only thing that actually matters: whether we KNOW what
 * happened.
 *
 * A timeout is not a failure. The request may well have been received, processed and charged; all
 * that failed is our knowledge of it. Collapsing that into "failed" is how a customer gets refunded
 * twice.
 *
 * It is also an `AppError`, so a route that lets one through answers the shopper or the admin in the
 * envelope: 422 `PAYMENT_REQUEST_REJECTED` when the provider said no, 502
 * `PAYMENT_PROVIDER_UNAVAILABLE` otherwise; `details.outcome` says which of the three it was.
 */
export class ProviderCallError extends AppError {
  readonly outcome: ProviderOutcome;
  readonly providerCode: string | null;
  /** The provider's HTTP status, when it answered at all. */
  readonly status: number | null;

  constructor(
    outcome: ProviderOutcome,
    message: string,
    options: {
      providerCode?: string | null;
      status?: number | null;
      details?: Record<string, unknown>;
    } = {},
  ) {
    const terminal = outcome === 'TERMINAL';
    super(
      terminal ? 422 : 502,
      terminal ? 'PAYMENT_REQUEST_REJECTED' : 'PAYMENT_PROVIDER_UNAVAILABLE',
      message,
      {
        outcome,
        providerCode: options.providerCode ?? null,
        providerStatus: options.status ?? null,
        ...(options.details ?? {}),
      },
    );
    this.name = 'ProviderCallError';
    this.outcome = outcome;
    this.providerCode = options.providerCode ?? null;
    this.status = options.status ?? null;
  }
}

/**
 * Connection failures that happen BEFORE a request is sent: nothing can have reached the provider,
 * so these alone may be retried, even for a POST (M1, A-011). `fetch` (undici) puts the code on
 * `error.cause`.
 */
const PRE_CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function errorCodeOf(error: unknown): string | null {
  const candidate = error as { code?: unknown; cause?: { code?: unknown } } | null;
  if (!candidate || typeof candidate !== 'object') return null;
  if (typeof candidate.code === 'string') return candidate.code;
  if (candidate.cause && typeof candidate.cause.code === 'string') return candidate.cause.code;
  return null;
}

export function isPreConnectError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code !== null && PRE_CONNECT_CODES.has(code);
}

/**
 * Razorpay's refund idempotency key (`X-Refund-Idempotency`): at least 10 characters of letters,
 * digits, hyphens and underscores (Appendix I). Derived from the Refund row's id and the attempt
 * that sends it, so every send of one attempt carries the same key and no two refunds - or two
 * attempts of one refund, the first known to have created nothing - share one.
 */
export const REFUND_IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{10,}$/;

export function refundIdempotencyKey(refundId: string, attempt: number): string {
  const key = `cw-refund-${refundId.replace(/[^A-Za-z0-9_-]/g, '_')}-${attempt}`;
  if (!REFUND_IDEMPOTENCY_KEY.test(key)) {
    throw new Error(`cannot build a refund idempotency key from ${JSON.stringify(refundId)}`);
  }
  return key;
}

/** What an `x-razorpay-event-id` may look like; anything else is not trusted as an id. */
const WEBHOOK_EVENT_ID = /^[A-Za-z0-9_.:-]{1,150}$/;

export type WebhookEntityKey = 'payment' | 'refund' | 'transfer' | 'settlement';

/**
 * A-013 - which entity an event is about, by its family. A `refund.*` event carries the refund AND
 * its payment, and an `order.paid` the payment and the order, so taking "the first entity present"
 * read refund events as payments. The driver, the mock and replay all ask this.
 */
export function webhookEntityKey(eventType: string): WebhookEntityKey | null {
  const family = eventType.split('.')[0];
  if (family === 'refund' || family === 'transfer' || family === 'settlement') return family;
  if (family === 'payment' || eventType === 'order.paid') return 'payment';
  return null;
}

export function webhookEntity(
  eventType: string,
  body: Record<string, unknown>,
): Record<string, unknown> | null {
  const key = webhookEntityKey(eventType);
  if (!key) return null;
  const container = (body.payload ?? {}) as Record<string, { entity?: unknown } | undefined>;
  const entity = container[key]?.entity;
  return entity !== null && typeof entity === 'object' ? (entity as Record<string, unknown>) : null;
}

/**
 * A-012 - the identity of a webhook delivery. Razorpay sends the event id in the
 * `x-razorpay-event-id` header and none in the body; without it (or with one that is not an id)
 * the SHA-256 of the raw body stands in, so two different events can never share an id the way
 * `event:created_at` made two captures in one second share one. A redelivery of the same event
 * keeps its id either way.
 */
export function webhookEventId(rawBody: Buffer, header: string | null | undefined): string {
  const given = header?.trim();
  if (given && WEBHOOK_EVENT_ID.test(given)) return given;
  return `sha256:${createHash('sha256').update(rawBody).digest('hex')}`;
}

/** Razorpay's `notes`: an object of strings, or `[]` when there are none. */
export function notesOf(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => typeof entry === 'string' || typeof entry === 'number')
      .map(([key, entry]) => [key, String(entry)]),
  );
}

const intOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const textOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

/**
 * A Razorpay transfer entity (an API answer or a `transfer.*` webhook's) as the code reads it: one
 * reading, so the driver, the webhooks and reconciliation cannot drift apart (A-163).
 */
export function transferFromEntity(raw: Record<string, unknown>): ProviderTransfer {
  const error = (raw.error ?? {}) as Record<string, unknown>;
  return {
    providerTransferId: String(raw.id),
    providerRecipientId: String(raw.recipient ?? ''),
    amountPaise: Number(raw.amount ?? 0),
    feePaise: intOrNull(raw.fees),
    taxPaise: intOrNull(raw.tax),
    status: String(raw.status ?? 'pending'),
    onHold: raw.on_hold === true || raw.on_hold === 1,
    settlementStatus: textOrNull(raw.settlement_status),
    errorCode: textOrNull(error.code),
    errorDescription: textOrNull(error.description),
    notes: notesOf(raw.notes),
    raw: redactProviderPayload(raw) as Record<string, unknown>,
  };
}

/**
 * A Razorpay reversal entity. The documented answer carries no status: "if an id is generated, the
 * reversal succeeded", so one with an id is `processed`.
 */
export function reversalFromEntity(
  raw: Record<string, unknown>,
  providerTransferId: string,
): ProviderReversal {
  return {
    providerReversalId: String(raw.id),
    providerTransferId: typeof raw.transfer_id === 'string' ? raw.transfer_id : providerTransferId,
    amountPaise: Number(raw.amount ?? 0),
    status: typeof raw.status === 'string' ? raw.status : 'processed',
    notes: notesOf(raw.notes),
    raw: redactProviderPayload(raw) as Record<string, unknown>,
  };
}

export interface ProviderTransferRequest {
  /** The provider's linked-account id (`acc_...`), resolved from SplitAccount.providerAccountId. */
  account: string;
  amountPaise: number;
  currency?: string;
  notes?: Record<string, string>;
  onHold?: boolean;
  onHoldUntil?: Date | null;
}

export interface ProviderOrder {
  providerOrderId: string;
  amountPaise: number;
  currency: string;
  status: string;
  receipt?: string;
  raw: Record<string, unknown>;
}

export interface ProviderPayment {
  providerPaymentId: string;
  providerOrderId: string | null;
  status: string;
  amountPaise: number;
  capturedPaise: number;
  currency: string;
  method: string | null;
  methodDetail: string | null;
  feePaise: number | null;
  taxPaise: number | null;
  errorCode: string | null;
  errorDescription: string | null;
  errorSource: string | null;
  errorStep: string | null;
  errorReason: string | null;
  /** When Razorpay created the attempt (its `created_at`); its capture window counts from here. */
  createdAt: Date | null;
  raw: Record<string, unknown>;
}

export interface ProviderTransfer {
  providerTransferId: string;
  providerRecipientId: string;
  amountPaise: number;
  feePaise: number | null;
  taxPaise: number | null;
  status: string;
  onHold: boolean;
  settlementStatus: string | null;
  errorCode: string | null;
  errorDescription: string | null;
  /** Ours, echoed back: `allocationId` and `attempt` tie it to the leg that asked for it. */
  notes: Record<string, string>;
  raw: Record<string, unknown>;
}

export interface ProviderReversal {
  providerReversalId: string;
  providerTransferId: string;
  amountPaise: number;
  status: string;
  /** Ours, echoed back: `reversalId` ties it to the TransferReversal row that asked for it. */
  notes: Record<string, string>;
  raw: Record<string, unknown>;
}

export interface ProviderRefund {
  providerRefundId: string;
  providerPaymentId: string;
  amountPaise: number;
  status: string;
  speed: string;
  errorCode: string | null;
  errorDescription: string | null;
  /** Our own reference, echoed back by the provider. Null when the provider did not keep it. */
  clientReference: string | null;
  /** Reversals the provider performed itself as part of this refund (H5). */
  reversals: ProviderReversal[];
  raw: Record<string, unknown>;
}

export interface ProviderSettlement {
  providerSettlementId: string;
  amountPaise: number;
  feePaise: number;
  taxPaise: number;
  utr: string | null;
  status: string;
  settledAt: string | null;
  raw: Record<string, unknown>;
}

export interface ParsedWebhook {
  providerEventId: string;
  eventType: string;
  /** The primary entity the event is about — a payment, refund, transfer or settlement. */
  entity: Record<string, unknown> | null;
  payload: Record<string, unknown>;
}

export interface CreateOrderInput {
  amountPaise: number;
  currency?: string;
  receipt: string;
  notes?: Record<string, string>;
  /** Route transfers attached at order time; we attach ours after capture instead. */
  transfers?: ProviderTransferRequest[];
  /**
   * A-015 - how this order's payments are captured, sent with the order so Razorpay and the
   * reconciliation sweep work to the same window (it overrides the Dashboard's capture settings).
   */
  capture?: OrderCapturePolicy;
}

/**
 * Who captures an authorised payment, and for how long after a payment is created it can still
 * be captured: Razorpay auto-captures (AUTOMATIC) or we must (MANUAL) within `windowMinutes`;
 * after that Razorpay refunds the authorisation instead.
 */
export interface OrderCapturePolicy {
  mode: 'AUTOMATIC' | 'MANUAL';
  windowMinutes: number;
}

export interface CreateRefundInput {
  amountPaise: number;
  speed?: 'NORMAL' | 'OPTIMUM';
  notes?: Record<string, string>;
  reverseAllTransfers?: boolean;
  /** Deterministic per refund. Sent to the provider so a retry can find the original (H3). */
  clientReference?: string;
  /** Provider idempotency header value, when `capabilities().supportsIdempotencyKey`. */
  idempotencyKey?: string;
}

export interface PaymentDriver {
  readonly name: PaymentDriverName;

  createOrder(input: CreateOrderInput): Promise<ProviderOrder>;
  fetchOrder(providerOrderId: string): Promise<ProviderOrder>;
  /** A-015 - every payment attempt made on a provider order, whatever became of it. */
  fetchOrderPayments(providerOrderId: string): Promise<ProviderPayment[]>;

  /** HMAC-SHA256 of `${providerOrderId}|${providerPaymentId}`, compared in constant time. */
  verifyPaymentSignature(input: {
    providerOrderId: string;
    providerPaymentId: string;
    signature: string;
  }): boolean;

  fetchPayment(providerPaymentId: string): Promise<ProviderPayment>;
  capturePayment(
    providerPaymentId: string,
    amountPaise: number,
    currency?: string,
  ): Promise<ProviderPayment>;

  createTransfers(
    providerPaymentId: string,
    transfers: ProviderTransferRequest[],
  ): Promise<ProviderTransfer[]>;
  fetchTransfers(providerPaymentId: string): Promise<ProviderTransfer[]>;
  reverseTransfer(
    providerTransferId: string,
    amountPaise: number,
    notes?: Record<string, string>,
  ): Promise<ProviderReversal>;
  /** A-018 - every reversal Razorpay made of a transfer, so an unanswered one is read back. */
  fetchReversals(providerTransferId: string): Promise<ProviderReversal[]>;

  createRefund(providerPaymentId: string, input: CreateRefundInput): Promise<ProviderRefund>;
  fetchRefund(providerRefundId: string): Promise<ProviderRefund>;
  /**
   * H3 - every refund the provider holds against a payment.
   *
   * This is what turns an ambiguous timeout into a decidable question: we sent a deterministic
   * `clientReference`, so we can ask whether the provider already has a refund carrying it rather
   * than guessing and issuing a second one.
   */
  fetchRefundsForPayment(providerPaymentId: string): Promise<ProviderRefund[]>;

  fetchSettlements(from: Date, to: Date): Promise<ProviderSettlement[]>;

  /** HMAC-SHA256 of the RAW request body, compared in constant time. */
  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string): boolean;
  /**
   * `eventId` is the `x-razorpay-event-id` header: Razorpay's body carries no event id (A-012).
   * Without one, the event is identified by the SHA-256 of its raw body (`webhookEventId`).
   */
  parseWebhook(rawBody: Buffer, eventId?: string | null): ParsedWebhook;

  capabilities(): PaymentDriverCapabilities;
}

/**
 * H4 - the single place a provider failure is classified.
 *
 * THE DEFAULT IS `UNKNOWN`, deliberately. When something fails in a way we have not explicitly
 * reasoned about, the honest answer about somebody's money is "we do not know", and the expensive
 * mistake is assuming otherwise. Only a failure we can positively identify as a business rejection
 * (the provider read it and said no) or as never-sent is allowed to be anything else.
 */
export function classifyProviderError(error: unknown): ProviderOutcome {
  if (error instanceof ProviderCallError) return error.outcome;

  const candidate = error as { name?: string; code?: string; statusCode?: number };

  // An aborted request: the provider may have received and processed it regardless.
  if (candidate.name === 'AbortError' || candidate.name === 'TimeoutError') return 'UNKNOWN';

  // Never established a connection, so nothing can have been received.
  if (isPreConnectError(error)) return 'RETRYABLE';

  // Reset mid-flight (`ECONNRESET`, `EPIPE`, undici's `UND_ERR_SOCKET`): the request may have been
  // fully delivered before the socket died. The default below says so.

  if (typeof candidate.statusCode === 'number') {
    // 409: Razorpay is still processing an earlier request with this key - verify later.
    if (candidate.statusCode === 409) return 'UNKNOWN';
    // The provider considered it and rejected it. Retrying cannot change the answer.
    if (candidate.statusCode >= 400 && candidate.statusCode < 500) return 'TERMINAL';
  }

  return 'UNKNOWN';
}

/**
 * Keys whose values must never reach a log line, an error body or `rawResponseJson`.
 * `redactProviderPayload` is the single place that enforces it.
 */
const REDACTED_KEYS = new Set([
  'key_secret',
  'keysecret',
  'secret',
  'password',
  'token',
  'authorization',
  'card_number',
  'cardnumber',
  'number',
  'cvv',
  'expiry_month',
  'expiry_year',
  'pin',
  'signature',
  'webhook_secret',
]);

const KEEP_LAST_4 = new Set(['last4', 'card_last4']);

export const REDACTED = '[REDACTED]';

/** Deep-clones a provider payload with every secret-ish value replaced. Cycles are cut, not thrown. */
export function redactProviderPayload(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value as object)) return '[CIRCULAR]';
  seen.add(value as object);

  if (Array.isArray(value)) return value.map((entry) => redactProviderPayload(entry, seen));

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();

    if (KEEP_LAST_4.has(lower)) {
      out[key] = entry;
    } else if (REDACTED_KEYS.has(lower)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactProviderPayload(entry, seen);
    }
  }
  return out;
}

/** What actually gets written to a `rawResponseJson` column. */
export function redactedJson(value: unknown): string {
  return JSON.stringify(redactProviderPayload(value));
}
