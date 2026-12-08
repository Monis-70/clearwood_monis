import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { vi } from 'vitest';

import { payment as containerPayment } from '../../src/container';
import {
  fetchHttpClient,
  RazorpayPaymentDriver,
  type PaymentDriver,
  type PaymentHttpClient,
} from '../../src/drivers/payment';
import {
  razorpayShapes,
  type RazorpayEntity,
  type RazorpayOrderStatus,
  type RazorpayPaymentStatus,
  type RazorpayRefundStatus,
  type RazorpayTransferStatus,
} from '../../src/drivers/payment/razorpay.shapes';

/**
 * A fake Razorpay API for tests (AUDIT Phase 3 A1): a real HTTP server on 127.0.0.1, so the
 * driver's own `fetch` client meets real sockets, real resets and real timeouts. It keeps state
 * the way Razorpay does (orders, payment attempts, refunds, Route transfers, reversals), answers in
 * the shapes `razorpay.shapes.ts` builds - the ones `razorpay-contract.test.ts` holds against the
 * recorded fixtures - and signs webhook deliveries the way Razorpay does: HMAC-SHA256 of the raw
 * body, the event id in `x-razorpay-event-id`, no id in the body.
 *
 * FAULTS (`inject`) reproduce what the network does to a money call:
 *  - `reset-before-connect`  the connection is refused; the request never left (a genuine
 *                            ECONNREFUSED from `fetch`, against a closed port);
 *  - `reset-before-commit`   the socket dies after the request arrived, before anything happened;
 *  - `lost-after-commit`     Razorpay did the work, then the answer was lost (socket destroyed);
 *  - `status`                an answer such as a 502, with nothing done;
 *  - `refund-in-progress`    a refund already being processed under this key: 409, while the
 *                            earlier request completes (the refund exists);
 *  - `delay`                 the answer arrives after `ms` (a 6 s Razorpay).
 *
 * Nothing here reaches the internet.
 */

export type FakeFault =
  | { kind: 'reset-before-connect' }
  | { kind: 'reset-before-commit' }
  | { kind: 'lost-after-commit' }
  | { kind: 'status'; status: number; body?: RazorpayEntity }
  | { kind: 'refund-in-progress' }
  | { kind: 'delay'; ms: number };

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  /** What the client was told: a status code, the fault that answered instead, or pending. */
  outcome: number | FakeFault['kind'] | 'pending';
}

export interface FakeWebhook {
  event: string;
  eventId: string;
  body: Buffer;
  headers: Record<string, string>;
}

interface OrderRecord {
  id: string;
  amount: number;
  receipt: string;
  notes: Record<string, string>;
  createdAt: number;
  /** The order's `payment` capture settings, as sent (A-015). */
  capture: Record<string, unknown> | null;
}

interface PaymentRecord {
  id: string;
  orderId: string;
  amount: number;
  status: RazorpayPaymentStatus;
  refunded: number;
  createdAt: number;
  /** Ever captured: false for an authorisation Razorpay refunded uncaptured. */
  captured: boolean;
}

interface RefundRecord {
  id: string;
  paymentId: string;
  amount: number;
  status: RazorpayRefundStatus;
  notes: Record<string, string>;
  createdAt: number;
}

interface TransferRecord {
  id: string;
  paymentId: string;
  recipient: string;
  amount: number;
  status: RazorpayTransferStatus;
  reversed: number;
  notes: Record<string, string>;
  onHold: boolean;
  onHoldUntil: number | null;
  createdAt: number;
  failure: { code: string; description: string; reason: string } | null;
}

interface ReversalRecord {
  id: string;
  transferId: string;
  amount: number;
  notes: Record<string, string>;
  createdAt: number;
}

interface IdempotentRefund {
  bodyHash: string;
  refundId: string;
}

const seconds = () => Math.floor(Date.now() / 1000);
const newId = (prefix: string) => `${prefix}_${randomBytes(7).toString('hex')}`;

class HttpAnswer extends Error {
  constructor(
    readonly status: number,
    readonly body: RazorpayEntity,
  ) {
    super(`HTTP ${status}`);
  }
}

const badRequest = (description: string, field?: string) =>
  new HttpAnswer(400, {
    error: {
      code: 'BAD_REQUEST_ERROR',
      description,
      source: 'business',
      step: 'payment_initiation',
      reason: 'input_validation_failed',
      metadata: {},
      ...(field ? { field } : {}),
    },
  });

export class FakeRazorpay {
  readonly keyId = 'rzp_test_fakeRazorpay01';
  readonly keySecret = `fake_secret_${randomBytes(8).toString('hex')}`;
  readonly webhookSecret = `fake_webhook_${randomBytes(8).toString('hex')}`;

  readonly requests: RecordedRequest[] = [];
  /** Webhooks Razorpay would send for what happened here, in the order they were produced. */
  readonly outbox: FakeWebhook[] = [];

  /** How a new refund starts: Razorpay answers `processed` or `pending` (A-013). */
  refundStartsAs: RazorpayRefundStatus = 'processed';

  private server: Server | null = null;
  private closedPort = 1;
  private baseUrl = '';
  private faults: { method?: string; path: RegExp; fault: FakeFault; remaining: number }[] = [];

  private readonly orders = new Map<string, OrderRecord>();
  private readonly payments = new Map<string, PaymentRecord>();
  private readonly refunds = new Map<string, RefundRecord>();
  private readonly transfers = new Map<string, TransferRecord>();
  private readonly reversals = new Map<string, ReversalRecord>();
  private readonly refundKeys = new Map<string, IdempotentRefund>();

  get url(): string {
    return this.baseUrl;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;

    // A port that refuses connections, for `reset-before-connect`.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    this.closedPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return this;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  /** Answers the next `times` matching requests with `fault` instead of normally. */
  inject(match: { method?: 'GET' | 'POST'; path: RegExp }, fault: FakeFault, times = 1): void {
    this.faults.push({ ...match, fault, remaining: times });
  }

  /** The HTTP client to give the driver: the real `fetch` client, plus refused connections. */
  client(): PaymentHttpClient {
    return {
      request: async (init) => {
        const path = init.url.slice(this.baseUrl.length);
        const fault = this.takeFault(init.method, path.split('?')[0]!, 'reset-before-connect');
        if (fault) {
          this.record(init.method, path, init.headers, init.body, 'reset-before-connect');
          // A genuine refusal from the same client, so its error is exactly what production sees.
          return fetchHttpClient.request({
            ...init,
            url: `http://127.0.0.1:${this.closedPort}${path}`,
          });
        }
        return fetchHttpClient.request(init);
      },
    };
  }

  /** The live driver, pointed at this fake through `client()`. */
  driver(
    options: { timeoutMs?: number; preConnectRetries?: number; budgetMs?: number } = {},
  ): RazorpayPaymentDriver {
    return new RazorpayPaymentDriver(this.client(), {
      keyId: this.keyId,
      keySecret: this.keySecret,
      webhookSecret: this.webhookSecret,
      baseUrl: this.url,
      timeoutMs: options.timeoutMs ?? 5_000,
      preConnectRetries: options.preConnectRetries ?? 2,
      ...(options.budgetMs === undefined ? {} : { budgetMs: options.budgetMs }),
    });
  }

  /** Requests the fake received (or refused), optionally filtered. */
  calls(method?: string, path?: RegExp): RecordedRequest[] {
    return this.requests.filter(
      (entry) => (!method || entry.method === method) && (!path || path.test(entry.path)),
    );
  }

  /* --------------------------------------------- what the shopper and Razorpay do */

  /**
   * A payment attempt on a provider order, as the checkout widget makes it. Returns what the
   * browser hands back (with the checkout signature) and queues the webhooks Razorpay sends.
   */
  pay(
    providerOrderId: string,
    outcome: 'captured' | 'authorized' | 'failed' = 'captured',
  ): { providerOrderId: string; providerPaymentId: string; signature: string } {
    const order = this.orders.get(providerOrderId);
    if (!order) throw new Error(`fake: no order ${providerOrderId}`);

    const payment: PaymentRecord = {
      id: newId('pay'),
      orderId: order.id,
      amount: order.amount,
      status: outcome === 'failed' ? 'failed' : 'authorized',
      refunded: 0,
      createdAt: seconds(),
      captured: false,
    };
    this.payments.set(payment.id, payment);

    if (outcome === 'failed') {
      this.queue('payment.failed', { payment: this.paymentEntity(payment) });
    } else {
      this.queue('payment.authorized', { payment: this.paymentEntity(payment) });
      if (outcome === 'captured') this.capture(payment);
    }

    return {
      providerOrderId,
      providerPaymentId: payment.id,
      signature: createHmac('sha256', this.keySecret)
        .update(`${providerOrderId}|${payment.id}`)
        .digest('hex'),
    };
  }

  /** Razorpay auto-captures an authorised payment (or the merchant's capture call did). */
  capturePayment(providerPaymentId: string): void {
    const payment = this.payments.get(providerPaymentId);
    if (!payment) throw new Error(`fake: no payment ${providerPaymentId}`);
    this.capture(payment);
  }

  /** A late authorisation of a failed attempt: the same payment id is captured after all. */
  lateCapture(providerPaymentId: string): void {
    const payment = this.payments.get(providerPaymentId);
    if (!payment) throw new Error(`fake: no payment ${providerPaymentId}`);
    payment.status = 'authorized';
    this.capture(payment);
  }

  /** Makes an attempt `minutes` older, as if the shopper had paid that long ago. */
  age(providerPaymentId: string, minutes: number): void {
    const payment = this.payments.get(providerPaymentId);
    if (!payment) throw new Error(`fake: no payment ${providerPaymentId}`);
    payment.createdAt -= minutes * 60;
  }

  /** The capture window ended with the payment still authorised: Razorpay refunds it uncaptured. */
  endAuthorization(providerPaymentId: string): void {
    const payment = this.payments.get(providerPaymentId);
    if (!payment) throw new Error(`fake: no payment ${providerPaymentId}`);
    if (payment.status !== 'authorized')
      throw new Error(`fake: ${providerPaymentId} not authorized`);
    payment.status = 'refunded';
    payment.refunded = payment.amount;
  }

  /** The capture settings an order was created with (its `payment` field), or null. */
  captureSettingsOf(providerOrderId: string): Record<string, unknown> | null {
    const order = this.orders.get(providerOrderId);
    if (!order) throw new Error(`fake: no order ${providerOrderId}`);
    return order.capture;
  }

  /** Moves pending transfers to a final state, as Razorpay does later, and queues the events. */
  settleTransfers(
    status: 'processed' | 'failed',
    filter: (transfer: { id: string; recipient: string }) => boolean = () => true,
  ): void {
    for (const transfer of this.transfers.values()) {
      if (transfer.status !== 'pending' && transfer.status !== 'created') continue;
      if (!filter(transfer)) continue;

      transfer.status = status;
      transfer.failure =
        status === 'failed'
          ? {
              code: 'BAD_REQUEST_TRANSFER_INSUFFICIENT_BALANCE',
              description: 'Transfer failed due to insufficient balance',
              reason: 'insufficient_balance',
            }
          : null;
      this.queue(`transfer.${status}`, { transfer: this.transferEntity(transfer, 'webhook') });
    }
  }

  /** A refund Razorpay answered `pending` reaches its final state. */
  settleRefund(providerRefundId: string, status: 'processed' | 'failed'): void {
    const refund = this.refunds.get(providerRefundId);
    if (!refund) throw new Error(`fake: no refund ${providerRefundId}`);
    refund.status = status;
    const payment = this.payments.get(refund.paymentId)!;
    if (status === 'failed') payment.refunded -= refund.amount;
    this.queue(`refund.${status}`, {
      refund: this.refundEntity(refund),
      payment: this.paymentEntity(payment),
    });
  }

  /* ------------------------------------------------------------------- webhooks */

  /** A signed delivery of any event, as Razorpay sends it. */
  webhook(
    name: string,
    entities: Parameters<typeof razorpayShapes.event>[1],
    options: { eventId?: string; createdAt?: number } = {},
  ): FakeWebhook {
    const body = Buffer.from(
      JSON.stringify(razorpayShapes.event(name, entities, options.createdAt)),
    );
    const eventId = options.eventId ?? newId('evt');
    return {
      event: name,
      eventId,
      body,
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': createHmac('sha256', this.webhookSecret).update(body).digest('hex'),
        'X-Razorpay-Event-Id': eventId,
      },
    };
  }

  /**
   * Delivers the queued webhooks through `send` (a supertest POST, say), in the order asked for:
   * as produced, reversed, or each one twice (Razorpay delivers at least once and in no fixed
   * order). The outbox is emptied.
   */
  async deliver<T>(
    send: (hook: FakeWebhook) => Promise<T>,
    options: { order?: 'as-produced' | 'reversed'; duplicate?: boolean } = {},
  ): Promise<T[]> {
    const hooks = this.outbox.splice(0);
    if (options.order === 'reversed') hooks.reverse();

    const answers: T[] = [];
    for (const hook of hooks) {
      answers.push(await send(hook));
      if (options.duplicate) answers.push(await send(hook));
    }
    return answers;
  }

  /* ------------------------------------------------------------------ entities */

  paymentEntity(payment: PaymentRecord): RazorpayEntity {
    return razorpayShapes.payment({
      id: payment.id,
      orderId: payment.orderId,
      amount: payment.amount,
      status: payment.status,
      amountRefunded: payment.refunded,
      captured: payment.captured,
      fee: Math.round(payment.amount * 0.02),
      tax: Math.round(payment.amount * 0.02 * 0.18),
      error:
        payment.status === 'failed'
          ? {
              code: 'BAD_REQUEST_ERROR',
              description: 'Payment failed',
              source: 'issuer',
              step: 'payment_authorization',
              reason: 'payment_failed',
            }
          : null,
      createdAt: payment.createdAt,
    });
  }

  payment(providerPaymentId: string): RazorpayEntity {
    const payment = this.payments.get(providerPaymentId);
    if (!payment) throw new Error(`fake: no payment ${providerPaymentId}`);
    return this.paymentEntity(payment);
  }

  /** A payment entity for any ids, holding no state - for hand-built deliveries. */
  paymentEntityFor(
    id: string,
    orderId: string,
    amount: number,
    status: RazorpayPaymentStatus = 'captured',
  ): RazorpayEntity {
    return this.paymentEntity({
      id,
      orderId,
      amount,
      status,
      refunded: 0,
      createdAt: seconds(),
      captured: status === 'captured' || status === 'refunded',
    });
  }

  private orderEntity(order: OrderRecord): RazorpayEntity {
    const attempts = [...this.payments.values()].filter((entry) => entry.orderId === order.id);
    // Razorpay: an order is paid once a payment is captured, and stays paid after a refund.
    const paid = attempts.some((entry) => entry.captured);
    const status: RazorpayOrderStatus = paid
      ? 'paid'
      : attempts.length > 0
        ? 'attempted'
        : 'created';

    return razorpayShapes.order({
      id: order.id,
      amount: order.amount,
      receipt: order.receipt,
      status,
      attempts: attempts.length,
      notes: order.notes,
      createdAt: order.createdAt,
    });
  }

  private refundEntity(refund: RefundRecord): RazorpayEntity {
    return razorpayShapes.refund({
      id: refund.id,
      paymentId: refund.paymentId,
      amount: refund.amount,
      status: refund.status,
      notes: refund.notes,
      createdAt: refund.createdAt,
    });
  }

  private transferEntity(transfer: TransferRecord, view: 'create' | 'fetch' | 'webhook') {
    return razorpayShapes.transfer({
      id: transfer.id,
      source: transfer.paymentId,
      recipient: transfer.recipient,
      amount: transfer.amount,
      status: transfer.status,
      amountReversed: transfer.reversed,
      notes: transfer.notes,
      onHold: transfer.onHold,
      onHoldUntil: transfer.onHoldUntil,
      error: transfer.failure,
      createdAt: transfer.createdAt,
      view,
    });
  }

  /* ------------------------------------------------------------------- the API */

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await new Promise<string>((resolve) => {
      let text = '';
      req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
      req.on('end', () => resolve(text));
    });
    const url = new URL(req.url ?? '/', 'http://fake');
    const method = req.method ?? 'GET';
    const headers = Object.fromEntries(
      Object.entries(req.headers).map(([key, value]) => [key, String(value)]),
    );
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;

    // Recorded on arrival; the outcome is filled in when it is known.
    const entry = this.record(method, url.pathname + url.search, headers, raw, 'pending');
    const answer = (status: number, payload: unknown) => {
      entry.outcome = status;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    const expected = `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64')}`;
    if (headers.authorization !== expected) {
      answer(401, razorpayShapes.error({ description: 'The api key provided is invalid' }));
      return;
    }

    const fault = this.takeFault(method, url.pathname);
    if (fault && fault.kind !== 'delay') {
      if (fault.kind === 'reset-before-commit') {
        entry.outcome = fault.kind;
        req.socket.destroy();
        return;
      }
      if (fault.kind === 'status') {
        answer(
          fault.status,
          fault.body ?? razorpayShapes.error({ code: 'SERVER_ERROR', description: 'Bad gateway' }),
        );
        return;
      }
      if (fault.kind === 'refund-in-progress') {
        // The earlier request under this key completes; this one is told it is still running.
        try {
          this.route(method, url, headers, body);
        } catch {
          // Whatever the earlier request met, this answer is the 409.
        }
        answer(
          409,
          razorpayShapes.error({
            description: 'A request with the same idempotency key is already being processed',
          }),
        );
        return;
      }
      if (fault.kind === 'lost-after-commit') {
        entry.outcome = fault.kind;
        try {
          this.route(method, url, headers, body);
        } finally {
          req.socket.destroy();
        }
        return;
      }
    }
    if (fault?.kind === 'delay') await new Promise((resolve) => setTimeout(resolve, fault.ms));

    try {
      answer(200, this.route(method, url, headers, body));
    } catch (error) {
      if (error instanceof HttpAnswer) answer(error.status, error.body);
      else answer(500, razorpayShapes.error({ code: 'SERVER_ERROR', description: String(error) }));
    }
  }
  private route(
    method: string,
    url: URL,
    headers: Record<string, string>,
    body: Record<string, unknown> | null,
  ): RazorpayEntity {
    const path = url.pathname;
    let match: RegExpMatchArray | null;

    if (method === 'POST' && path === '/v1/orders') return this.createOrder(body ?? {});
    if (method === 'GET' && path === '/v1/orders') {
      const receipt = url.searchParams.get('receipt');
      return razorpayShapes.collection(
        [...this.orders.values()]
          .filter((order) => receipt === null || order.receipt === receipt)
          .map((order) => this.orderEntity(order)),
      );
    }
    if ((match = path.match(/^\/v1\/orders\/([^/]+)\/payments$/)) && method === 'GET') {
      this.mustFind(this.orders, match[1]!, 'order');
      return razorpayShapes.collection(
        [...this.payments.values()]
          .filter((payment) => payment.orderId === match![1])
          .map((payment) => this.paymentEntity(payment)),
      );
    }
    if ((match = path.match(/^\/v1\/orders\/([^/]+)$/)) && method === 'GET') {
      return this.orderEntity(this.mustFind(this.orders, match[1]!, 'order'));
    }
    if ((match = path.match(/^\/v1\/payments\/([^/]+)\/capture$/)) && method === 'POST') {
      const payment = this.mustFind(this.payments, match[1]!, 'payment');
      if (payment.status === 'captured') throw badRequest('This payment has already been captured');
      if (payment.status !== 'authorized') {
        throw badRequest(
          'Only payments which have been authorized and not yet captured can be captured',
        );
      }
      if (Number(body?.amount) !== payment.amount) {
        throw badRequest('Capture amount must be equal to the amount authorized', 'amount');
      }
      this.capture(payment);
      return this.paymentEntity(payment);
    }
    if ((match = path.match(/^\/v1\/payments\/([^/]+)\/refund$/)) && method === 'POST') {
      return this.createRefund(match[1]!, headers['x-refund-idempotency'] ?? null, body ?? {});
    }
    if ((match = path.match(/^\/v1\/payments\/([^/]+)\/refunds$/)) && method === 'GET') {
      this.mustFind(this.payments, match[1]!, 'payment');
      return razorpayShapes.collection(
        [...this.refunds.values()]
          .filter((refund) => refund.paymentId === match![1])
          .map((refund) => this.refundEntity(refund)),
      );
    }
    if ((match = path.match(/^\/v1\/payments\/([^/]+)\/transfers$/))) {
      const payment = this.mustFind(this.payments, match[1]!, 'payment');
      if (method === 'POST') return this.createTransfers(payment, body ?? {});
      return razorpayShapes.collection(
        [...this.transfers.values()]
          .filter((transfer) => transfer.paymentId === payment.id)
          .map((transfer) => this.transferEntity(transfer, 'fetch')),
      );
    }
    if ((match = path.match(/^\/v1\/payments\/([^/]+)$/)) && method === 'GET') {
      return this.paymentEntity(this.mustFind(this.payments, match[1]!, 'payment'));
    }
    if ((match = path.match(/^\/v1\/refunds\/([^/]+)$/)) && method === 'GET') {
      return this.refundEntity(this.mustFind(this.refunds, match[1]!, 'refund'));
    }
    if ((match = path.match(/^\/v1\/transfers\/([^/]+)\/reversals$/))) {
      const transfer = this.mustFind(this.transfers, match[1]!, 'transfer');
      if (method === 'POST') return this.reverse(transfer, body ?? {});
      return razorpayShapes.collection(
        [...this.reversals.values()]
          .filter((reversal) => reversal.transferId === transfer.id)
          .map((reversal) =>
            razorpayShapes.reversal({ ...reversal, transferId: reversal.transferId, listed: true }),
          ),
      );
    }
    if ((match = path.match(/^\/v1\/transfers\/([^/]+)$/)) && method === 'GET') {
      return this.transferEntity(this.mustFind(this.transfers, match[1]!, 'transfer'), 'fetch');
    }
    if (method === 'GET' && path === '/v1/settlements') return razorpayShapes.collection([]);

    throw new HttpAnswer(
      400,
      razorpayShapes.error({
        description: 'The requested URL was not found on the server.',
      }),
    );
  }

  private createOrder(body: Record<string, unknown>): RazorpayEntity {
    const amount = Number(body.amount);
    const receipt = String(body.receipt ?? '');
    if (!Number.isInteger(amount) || amount < 100) {
      throw badRequest('The amount must be at least INR 1.00', 'amount');
    }
    if (receipt.length > 40) throw badRequest('receipt: the length must not exceed 40', 'receipt');
    const capture = (body.payment as Record<string, unknown> | undefined) ?? null;
    if (capture) this.checkCaptureSettings(capture);

    const order: OrderRecord = {
      id: newId('order'),
      amount,
      receipt,
      notes: (body.notes as Record<string, string> | undefined) ?? {},
      createdAt: seconds(),
      capture,
    };
    this.orders.set(order.id, order);
    return this.orderEntity(order);
  }

  /** The documented rules for an order's capture settings (payments/capture-settings/api). */
  private checkCaptureSettings(payment: Record<string, unknown>): void {
    const options = (payment.capture_options ?? {}) as Record<string, unknown>;
    const automatic = options.automatic_expiry_period;
    const manual = options.manual_expiry_period ?? 7200;
    if (payment.capture !== 'automatic' && payment.capture !== 'manual') {
      throw badRequest('capture must be automatic or manual', 'capture');
    }
    if (options.refund_speed !== 'normal' && options.refund_speed !== 'optimum') {
      throw badRequest('refund_speed is required', 'refund_speed');
    }
    if (payment.capture === 'automatic' && !(Number(automatic) >= 12)) {
      throw badRequest('automatic_expiry_period must be at least 12', 'automatic_expiry_period');
    }
    if (Number(manual) > 7200 || (automatic !== undefined && Number(manual) < Number(automatic))) {
      throw badRequest(
        'manual_expiry_period must be at most 7200 and not below automatic_expiry_period',
        'manual_expiry_period',
      );
    }
  }

  private capture(payment: PaymentRecord): void {
    payment.status = 'captured';
    payment.captured = true;
    this.queue('payment.captured', { payment: this.paymentEntity(payment) });
    const order = this.orders.get(payment.orderId)!;
    this.queue('order.paid', {
      payment: this.paymentEntity(payment),
      order: this.orderEntity(order),
    });
  }

  private createRefund(
    paymentId: string,
    key: string | null,
    body: Record<string, unknown>,
  ): RazorpayEntity {
    const bodyHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');

    if (key !== null) {
      // X-Refund-Idempotency: at least 10 characters of letters, digits, hyphens and underscores.
      if (!/^[A-Za-z0-9_-]{10,}$/.test(key)) {
        throw badRequest('The idempotency key is invalid');
      }
      const seen = this.refundKeys.get(key);
      if (seen) {
        if (seen.bodyHash !== bodyHash) {
          throw badRequest('The request body differs from the earlier request with this key');
        }
        return this.refundEntity(this.refunds.get(seen.refundId)!);
      }
    }

    const payment = this.mustFind(this.payments, paymentId, 'payment');
    if (!payment.captured) {
      throw badRequest('The payment has not been captured');
    }
    const amount =
      body.amount === undefined ? payment.amount - payment.refunded : Number(body.amount);
    if (amount > payment.amount - payment.refunded) {
      throw badRequest('The refund amount provided is greater than amount captured.', 'amount');
    }

    const refund: RefundRecord = {
      id: newId('rfnd'),
      paymentId,
      amount,
      status: this.refundStartsAs,
      notes: (body.notes as Record<string, string> | undefined) ?? {},
      createdAt: seconds(),
    };
    this.refunds.set(refund.id, refund);
    if (key !== null) this.refundKeys.set(key, { bodyHash, refundId: refund.id });
    payment.refunded += amount;

    this.queue('refund.created', {
      refund: this.refundEntity(refund),
      payment: this.paymentEntity(payment),
    });
    if (refund.status !== 'pending') {
      this.queue(`refund.${refund.status}`, {
        refund: this.refundEntity(refund),
        payment: this.paymentEntity(payment),
      });
    }
    return this.refundEntity(refund);
  }

  private createTransfers(payment: PaymentRecord, body: Record<string, unknown>): RazorpayEntity {
    if (payment.status !== 'captured') throw badRequest('The payment has not been captured');
    const requested = (body.transfers as Record<string, unknown>[] | undefined) ?? [];
    const already = [...this.transfers.values()]
      .filter((transfer) => transfer.paymentId === payment.id)
      .reduce((sum, transfer) => sum + transfer.amount, 0);
    const total = requested.reduce((sum, entry) => sum + Number(entry.amount), 0);
    if (already + total > payment.amount) {
      throw badRequest(
        'The sum of amount requested for transfer is greater than the captured amount',
      );
    }

    const created = requested.map((entry) => {
      const transfer: TransferRecord = {
        id: newId('trf'),
        paymentId: payment.id,
        recipient: String(entry.account),
        amount: Number(entry.amount),
        status: 'pending',
        reversed: 0,
        notes: (entry.notes as Record<string, string> | undefined) ?? {},
        onHold: entry.on_hold === true || entry.on_hold === 1,
        onHoldUntil: typeof entry.on_hold_until === 'number' ? entry.on_hold_until : null,
        createdAt: seconds(),
        failure: null,
      };
      this.transfers.set(transfer.id, transfer);
      return this.transferEntity(transfer, 'create');
    });

    return razorpayShapes.collection(created);
  }

  private reverse(transfer: TransferRecord, body: Record<string, unknown>): RazorpayEntity {
    if (transfer.status !== 'processed' && transfer.status !== 'partially_reversed') {
      throw badRequest('Only a processed transfer can be reversed');
    }
    const amount =
      body.amount === undefined ? transfer.amount - transfer.reversed : Number(body.amount);
    if (amount > transfer.amount - transfer.reversed) {
      throw badRequest(
        'The reversal amount is greater than the amount left on the transfer',
        'amount',
      );
    }

    const reversal: ReversalRecord = {
      id: newId('rvrsl'),
      transferId: transfer.id,
      amount,
      notes: (body.notes as Record<string, string> | undefined) ?? {},
      createdAt: seconds(),
    };
    this.reversals.set(reversal.id, reversal);
    transfer.reversed += amount;
    transfer.status = transfer.reversed >= transfer.amount ? 'reversed' : 'partially_reversed';
    return razorpayShapes.reversal({ ...reversal, transferId: transfer.id });
  }

  /* ------------------------------------------------------------------- helpers */

  private queue(event: string, entities: Parameters<typeof razorpayShapes.event>[1]): void {
    this.outbox.push(this.webhook(event, entities));
  }

  private mustFind<T>(map: Map<string, T>, id: string, what: string): T {
    const found = map.get(id);
    if (!found) {
      throw badRequest(`The id provided does not exist`, `${what}_id`);
    }
    return found;
  }

  private takeFault(method: string, path: string, only?: FakeFault['kind']): FakeFault | null {
    const index = this.faults.findIndex(
      (entry) =>
        (!entry.method || entry.method === method) &&
        entry.path.test(path) &&
        (only ? entry.fault.kind === only : entry.fault.kind !== 'reset-before-connect'),
    );
    if (index < 0) return null;

    const entry = this.faults[index]!;
    entry.remaining -= 1;
    if (entry.remaining <= 0) this.faults.splice(index, 1);
    return entry.fault;
  }

  private record(
    method: string,
    path: string,
    headers: Record<string, string>,
    raw: string | undefined,
    outcome: RecordedRequest['outcome'],
  ): RecordedRequest {
    const entry: RecordedRequest = {
      method,
      path,
      headers: Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
      ),
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null,
      outcome,
    };
    this.requests.push(entry);
    return entry;
  }
}

const DRIVER_METHODS = [
  'createOrder',
  'fetchOrder',
  'fetchOrderPayments',
  'verifyPaymentSignature',
  'fetchPayment',
  'capturePayment',
  'createTransfers',
  'fetchTransfers',
  'reverseTransfer',
  'fetchReversals',
  'createRefund',
  'fetchRefund',
  'fetchRefundsForPayment',
  'fetchSettlements',
  'verifyWebhookSignature',
  'parseWebhook',
  'capabilities',
] as const satisfies readonly (keyof PaymentDriver)[];

/**
 * Points the application's payment driver (the container's single instance) at `target` - a
 * `RazorpayPaymentDriver` aimed at a `FakeRazorpay`, say - so checkout, webhooks, refunds and
 * reconciliation run the live driver's code end to end. Test-only, by spies: production code has
 * no seam for it. Returns the undo.
 */
export function routeContainerTo(target: PaymentDriver): () => void {
  const spies = DRIVER_METHODS.map((name) =>
    vi
      .spyOn(containerPayment, name)
      .mockImplementation(((...args: unknown[]) =>
        (target[name] as (...values: unknown[]) => unknown).apply(target, args)) as never),
  );
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}
