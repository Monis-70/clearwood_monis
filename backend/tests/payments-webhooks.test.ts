import { createHmac, randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import { MOCK_WEBHOOK_SECRET, type MockPaymentDriver } from '../src/drivers/payment';
import { passwordService } from '../src/modules/auth/password.service';
import { checkoutService } from '../src/modules/orders/checkout.service';

import { Shopper, placeAndPayOrder, type PaidOrderFixture } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';
import { processWebhooks } from './helpers/webhooks';

/**
 * The Razorpay webhook as the provider and the admin console use it.
 *
 * Every event family the handler knows (payment, refund, transfer, settlement), the ones it does
 * not, a processing failure that is still answered 200 and replayed from the admin, and the stored
 * event console. Deliveries go through `POST /api/v1/webhooks/razorpay` signed with the mock
 * driver's webhook secret, so the HMAC path under test is the production one. No real provider is
 * ever called.
 *
 * Open findings this file deliberately does not pin (docs/AUDIT.md, all fixed in Phase 3):
 *  - A-012: de-duplication is only exercised with a byte-identical redelivery of one event.
 *  - A-013: refund events carry only the refund entity and only move a refund forwards; nothing is
 *    asserted about the order's refund counters after the provider answered `pending` or `failed`.
 *  - A-014: `payment.failed` is asserted to record the failed attempt, never what it does to the
 *    order.
 *  - A-029: the injected processing failure happens before the payment is captured, never after.
 *  - A-032: a late `payment.authorized` is only delivered after the capture has completed.
 *
 * Deliveries are stored and answered; the worker's step (`processWebhooks`) processes them
 * (A-033, whose lease, re-drive and late-delivery cases are in razorpay-flows.test.ts).
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const TAG = randomBytes(4).toString('hex');
const mock = paymentDriver as MockPaymentDriver;
const realCreateRefund = mock.createRefund.bind(mock);

const UNPAID_SLUG = 'coorg-outdoor-lounger';
const PAID_SLUG = 'konark-storage-bench';

const ADDRESS = {
  fullName: 'Webhook Buyer',
  phone: '919810000321',
  line1: '3 Cunningham Road',
  city: 'Bengaluru',
  state: 'Karnataka',
  stateCode: 'KA',
  pincode: '560052',
};

interface AdminSession {
  cookie: string;
  csrf: string;
}

interface WebhookResult {
  status: string;
  eventId: string | null;
  handled: boolean;
  message?: string;
}

interface PlacedOrder {
  orderId: string;
  orderNumber: string;
  providerOrderId: string;
  amountPaise: number;
}

interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
}

interface StoredEvent {
  id: string;
  eventType: string;
  status: string;
}

let superAdmin: AdminSession;
let orderManager: AdminSession;
let catalogManager: AdminSession;

/* ------------------------------------------------------------------ helpers */

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

async function signIn(roleCode: string): Promise<AdminSession> {
  const email = `payments.webhooks.${roleCode.toLowerCase()}.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: `Webhook ${roleCode}`,
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
    },
  });
  await prisma.adminUserRole.create({ data: { adminUserId: user.id, roleId: role.id } });

  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);

  const cookies = cookiesOf(login);
  return {
    cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

function as(session: AdminSession) {
  return {
    get: (path: string) => request(app).get(`${API}/admin${path}`).set('Cookie', session.cookie),
    post: (path: string, body: object = {}) =>
      request(app)
        .post(`${API}/admin${path}`)
        .set('Cookie', session.cookie)
        .set('X-CSRF-Token', session.csrf)
        .send(body),
  };
}

/** R3 - asserts the success envelope and hands back `data`. */
function dataOf<T>(response: request.Response, status = 200): T {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.body).toMatchObject({ success: true });
  return (response.body as { data: T }).data;
}

/** R3 - asserts the error envelope, code and trace id. */
function expectError(response: request.Response, status: number, code: string): void {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  expect(response.body).toMatchObject({ success: false, error: { code } });
  expect((response.body as { error: { traceId: unknown } }).error.traceId).toEqual(
    expect.any(String),
  );
}

function sign(body: Buffer): string {
  return createHmac('sha256', MOCK_WEBHOOK_SECRET).update(body).digest('hex');
}

/** Sent as a string so supertest writes exactly the bytes the signature was computed over. */
function deliver(body: Buffer, signature = sign(body), eventId?: string) {
  const call = request(app)
    .post(`${API}/webhooks/razorpay`)
    .set('Content-Type', 'application/json')
    .set('X-Razorpay-Signature', signature);
  // Razorpay sends the event id in a header; without it the body's hash identifies the event.
  return (eventId ? call.set('X-Razorpay-Event-Id', eventId) : call).send(body.toString('utf8'));
}

let eventSequence = 0;

/** A signed event with an id nobody else uses, nested the Razorpay way: payload.<key>.entity. */
function eventFor(eventType: string, entity: Record<string, unknown>) {
  eventSequence += 1;
  return mock.buildWebhook(eventType, entity, { eventId: `evt_${TAG}_${eventSequence}` });
}

async function send(
  eventType: string,
  entity: Record<string, unknown>,
): Promise<{ eventId: string; result: WebhookResult }> {
  const hook = eventFor(eventType, entity);
  const ack = dataOf<WebhookResult>(await deliver(hook.body, hook.signature, hook.eventId));
  expect(ack.eventId).toEqual(expect.any(String));
  // A-033 - the route stores and answers; the worker's next run processes it. An event type the
  // shop does not handle is finished on arrival, so its answer is its outcome.
  const result = (await processWebhooks()).get(ack.eventId!) ?? ack;
  return { eventId: ack.eventId!, result };
}

function storedEvent(id: string) {
  return prisma.webhookEvent.findUniqueOrThrow({ where: { id } });
}

/** Cart to an unpaid RAZORPAY order, the way a shopper gets there; nothing is paid yet. */
async function placeOrder(slug: string): Promise<PlacedOrder> {
  const shopper = new Shopper();
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug },
    include: { variants: { where: { deletedAt: null }, take: 1 } },
  });

  const added = await shopper.post('/cart/items', {
    productId: product.id,
    variantId: product.variants[0]?.id ?? null,
    qty: 1,
  });
  expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);

  const init = await shopper.post('/checkout/init', {
    contact: { email: `webhook.buyer.${TAG}@example.com`, phone: ADDRESS.phone },
    shippingAddress: ADDRESS,
    sameAsShipping: true,
  });
  const session = dataOf<{ id: string }>(init, 201);

  const placed = await shopper.post(`/checkout/${session.id}/place`, {
    paymentProvider: 'RAZORPAY',
  });
  const order = dataOf<PlacedOrder>(placed, 201);
  expect(order.providerOrderId).toEqual(expect.any(String));

  return order;
}

function capturedPaymentOf(orderId: string) {
  return prisma.payment.findFirstOrThrow({ where: { orderId, status: 'CAPTURED' } });
}

/** Refund one unit through the admin API: requested, approved, and executed. */
async function refundOneUnit(order: PaidOrderFixture): Promise<{ id: string; status: string }> {
  const requested = await as(superAdmin).post(
    `/orders/${encodeURIComponent(order.orderNumber)}/refunds`,
    { lines: [{ orderItemId: order.itemId, qty: 1 }], reason: 'CUSTOMER_REQUEST' },
  );
  const refund = dataOf<{ id: string }>(requested, 201);

  dataOf(await as(superAdmin).post(`/refunds/${refund.id}/approve`, {}));
  return dataOf<{ id: string; status: string }>(
    await as(superAdmin).post(`/refunds/${refund.id}/execute`, {}),
  );
}

/** The provider accepts the next refund but has not settled it yet: Razorpay's `pending`. */
function providerAnswersPending(): void {
  vi.spyOn(mock, 'createRefund').mockImplementationOnce(async (providerPaymentId, input) => ({
    ...(await realCreateRefund(providerPaymentId, input)),
    status: 'pending',
  }));
}

beforeAll(async () => {
  mock.setScenario('success');
  mock.setReversesTransfersWithRefund(false);

  superAdmin = await signIn('SUPER_ADMIN');
  orderManager = await signIn('ORDER_MANAGER');
  catalogManager = await signIn('CATALOG_MANAGER');

  await setStockForProduct(UNPAID_SLUG, 300);
  await setStockForProduct(PAID_SLUG, 300);
});

afterEach(() => {
  vi.restoreAllMocks();
  mock.setScenario('success');
});

/* ---------------------------------------------------------------- delivery */

describe('a webhook delivery is authenticated, parsed and stored once', () => {
  it('refuses a correctly signed body that is not JSON, and stores nothing', async () => {
    const before = await prisma.webhookEvent.count();
    const body = Buffer.from(`{"event": "payment.captured", truncated ${TAG}`);

    expectError(await deliver(body), 400, 'INVALID_WEBHOOK_PAYLOAD');
    expect(await prisma.webhookEvent.count()).toBe(before);
  });

  it('acknowledges an event type it does not handle and records it as IGNORED', async () => {
    const { eventId, result } = await send('payment.dispute.created', {
      id: `disp_${TAG}`,
      entity: 'dispute',
    });

    expect(result).toMatchObject({ status: 'IGNORED', handled: false });

    const stored = await storedEvent(eventId);
    expect(stored).toMatchObject({
      status: 'IGNORED',
      eventType: 'payment.dispute.created',
      signatureValid: true,
      processedAt: null,
      processingLockedAt: null,
    });
    expect(stored.errorMessage).toContain('payment.dispute.created');
  });

  it('answers a redelivery of a processed event DUPLICATE and acts on it only once', async () => {
    const order = await placeOrder(UNPAID_SLUG);
    const { providerPaymentId } = mock.simulateCheckout(order.providerOrderId);
    const hook = eventFor('payment.captured', mock.paymentEntity(providerPaymentId));

    const first = dataOf<WebhookResult>(await deliver(hook.body, hook.signature));
    expect(first).toMatchObject({ status: 'RECEIVED', handled: false });
    expect((await processWebhooks()).get(first.eventId!)).toMatchObject({
      status: 'PROCESSED',
      handled: true,
    });
    const history = await prisma.orderStatusHistory.count({ where: { orderId: order.orderId } });

    // Razorpay retries anything it is unsure we received: the very same bytes, later.
    const second = dataOf<WebhookResult>(await deliver(hook.body, hook.signature));
    expect(second).toMatchObject({ status: 'DUPLICATE', handled: false, eventId: first.eventId });
    expect(second.message).toBeUndefined();
    expect((await processWebhooks()).get(first.eventId!)).toBeUndefined();

    expect(await prisma.orderStatusHistory.count({ where: { orderId: order.orderId } })).toBe(
      history,
    );
    expect(
      await prisma.payment.count({ where: { orderId: order.orderId, status: 'CAPTURED' } }),
    ).toBe(1);

    // The redelivery is on record, linked to what the original was about.
    const recorded = await prisma.webhookEvent.findMany({
      where: { status: 'DUPLICATE', relatedEntityId: order.orderId },
    });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      eventType: 'payment.captured',
      relatedEntityType: 'Order',
    });
  });
});

/* ---------------------------------------------------------- payment events */

describe('payment events', () => {
  it('confirms an order from a capture that carries only the amount, before any verify call', async () => {
    const order = await placeOrder(UNPAID_SLUG);
    const { providerPaymentId } = mock.simulateCheckout(order.providerOrderId);

    // Razorpay's payment entity: the captured amount is `amount`, with the fee alongside it.
    const { eventId, result } = await send('payment.captured', {
      id: providerPaymentId,
      entity: 'payment',
      order_id: order.providerOrderId,
      amount: order.amountPaise,
      currency: 'INR',
      status: 'captured',
      method: 'card',
      fee: 2_360,
    });
    expect(result).toMatchObject({ status: 'PROCESSED', handled: true });

    const confirmed = await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } });
    expect(confirmed).toMatchObject({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
      paidPaise: order.amountPaise,
    });

    expect(await capturedPaymentOf(order.orderId)).toMatchObject({
      providerPaymentId,
      method: 'card',
      feePaise: 2_360,
      capturedPaise: order.amountPaise,
    });

    const stored = await storedEvent(eventId);
    expect(stored).toMatchObject({
      status: 'PROCESSED',
      attempts: 1,
      relatedEntityType: 'Order',
      relatedEntityId: order.orderId,
    });
    expect(stored.processedAt).not.toBeNull();
  });

  it('changes nothing when a capture arrives for a payment it already captured', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: PAID_SLUG });
    const payment = await capturedPaymentOf(paid.orderId);
    const history = await prisma.orderStatusHistory.count({ where: { orderId: paid.orderId } });

    const { result } = await send(
      'payment.captured',
      mock.paymentEntity(payment.providerPaymentId!),
    );

    expect(result).toMatchObject({ status: 'PROCESSED', handled: true });
    expect(result.message).toMatch(/already captured/);

    expect(await prisma.orderStatusHistory.count({ where: { orderId: paid.orderId } })).toBe(
      history,
    );
    expect(await capturedPaymentOf(paid.orderId)).toMatchObject({
      id: payment.id,
      version: payment.version,
    });
    // The same payment seen twice is not a second payment: nothing is sent back.
    expect(await prisma.refund.count({ where: { orderId: paid.orderId } })).toBe(0);
  });

  it('ignores a capture for a payment it has never seen', async () => {
    const unknown = `pay_unknown_${TAG}`;
    const { eventId, result } = await send('payment.captured', { id: unknown, amount: 10_000 });

    expect(result).toMatchObject({ status: 'IGNORED', handled: false });
    expect(result.message).toMatch(/no matching payment/);
    expect(await storedEvent(eventId)).toMatchObject({
      status: 'IGNORED',
      relatedEntityType: 'Payment',
      relatedEntityId: unknown,
    });
  });

  it('records an authorisation without confirming, then confirms once the capture arrives', async () => {
    const order = await placeOrder(UNPAID_SLUG);
    const { providerPaymentId } = mock.simulateCheckout(order.providerOrderId);
    const pending = await prisma.payment.findFirstOrThrow({ where: { orderId: order.orderId } });

    const authorised = await send('payment.authorized', {
      id: providerPaymentId,
      entity: 'payment',
      order_id: order.providerOrderId,
      amount: order.amountPaise,
      status: 'authorized',
      method: 'upi',
    });
    expect(authorised.result).toMatchObject({ status: 'PROCESSED', handled: true });
    expect(await storedEvent(authorised.eventId)).toMatchObject({
      relatedEntityType: 'Payment',
      relatedEntityId: pending.id,
    });

    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: pending.id } });
    expect(payment).toMatchObject({ status: 'AUTHORIZED', providerPaymentId });
    expect(payment.authorizedAt).not.toBeNull();

    // An authorisation is not money: the order still waits.
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).toMatchObject({
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      paidPaise: 0,
    });

    const captured = await send('payment.captured', mock.paymentEntity(providerPaymentId));
    expect(captured.result).toMatchObject({ status: 'PROCESSED', handled: true });

    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).toMatchObject({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
      paidPaise: order.amountPaise,
    });
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({
      status: 'CAPTURED',
    });
  });

  it('leaves a captured payment captured when its authorisation arrives late', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: PAID_SLUG });
    const payment = await capturedPaymentOf(paid.orderId);

    const { result } = await send('payment.authorized', {
      id: payment.providerPaymentId,
      entity: 'payment',
      order_id: payment.providerOrderId,
      status: 'authorized',
    });

    expect(result).toMatchObject({ status: 'PROCESSED', handled: true });
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({
      status: 'CAPTURED',
      version: payment.version,
      authorizedAt: payment.authorizedAt,
    });
    expect(await prisma.order.findUniqueOrThrow({ where: { id: paid.orderId } })).toMatchObject({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
  });

  it('ignores an authorisation or a failure it cannot tie to one of its orders', async () => {
    const unknownOrder = await send('payment.authorized', {
      id: `pay_${TAG}_a`,
      order_id: `order_unknown_${TAG}`,
    });
    expect(unknownOrder.result).toMatchObject({ status: 'IGNORED', handled: false });
    expect(await storedEvent(unknownOrder.eventId)).toMatchObject({
      relatedEntityType: 'Payment',
      relatedEntityId: `pay_${TAG}_a`,
    });

    const noOrder = await send('payment.authorized', { id: `pay_${TAG}_b` });
    expect(noOrder.result).toMatchObject({ status: 'IGNORED', handled: false });

    const failedNoOrder = await send('payment.failed', { id: `pay_${TAG}_c`, status: 'failed' });
    expect(failedNoOrder.result).toMatchObject({ status: 'IGNORED', handled: false });
    expect(await storedEvent(failedNoOrder.eventId)).toMatchObject({
      status: 'IGNORED',
      relatedEntityType: 'Payment',
      relatedEntityId: null,
    });
  });

  it("records the provider's reason on a failed payment attempt", async () => {
    const order = await placeOrder(UNPAID_SLUG);

    const { result } = await send('payment.failed', {
      id: `pay_${TAG}_declined`,
      entity: 'payment',
      order_id: order.providerOrderId,
      amount: order.amountPaise,
      status: 'failed',
      error_code: 'BAD_REQUEST_ERROR',
      error_description: 'Payment was declined by the issuing bank',
    });
    expect(result).toMatchObject({ status: 'PROCESSED', handled: true });

    // Only the attempt is asserted: what a failed attempt does to the ORDER is A-014 (Phase 3).
    const attempt = await prisma.payment.findFirstOrThrow({
      where: { orderId: order.orderId, status: 'FAILED' },
    });
    expect(attempt).toMatchObject({
      errorCode: 'BAD_REQUEST_ERROR',
      errorDescription: 'Payment was declined by the issuing bank',
    });
    expect(attempt.failedAt).not.toBeNull();
  });
});

/* --------------------------------------------- refund, transfer, settlement */

describe('refund, transfer and settlement events', () => {
  it('settles a refund the provider had only accepted when refund.processed arrives', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: PAID_SLUG });

    providerAnswersPending();
    const executed = await refundOneUnit(paid);
    expect(executed.status).toBe('PROCESSING');

    const accepted = await prisma.refund.findUniqueOrThrow({ where: { id: executed.id } });
    expect(accepted.providerRefundId).toEqual(expect.any(String));
    expect(accepted.processedAt).toBeNull();

    const refundEntity = {
      id: accepted.providerRefundId,
      entity: 'refund',
      amount: accepted.amountPaise,
      currency: 'INR',
      payment_id: (await capturedPaymentOf(paid.orderId)).providerPaymentId,
    };

    // A late `refund.created` for a refund still in flight leaves it in flight.
    const created = await send('refund.created', { ...refundEntity, status: 'pending' });
    expect(created.result).toMatchObject({ status: 'PROCESSED', handled: true });
    expect(await prisma.refund.findUniqueOrThrow({ where: { id: accepted.id } })).toMatchObject({
      status: 'PROCESSING',
      processedAt: null,
    });

    const processed = await send('refund.processed', { ...refundEntity, status: 'processed' });
    expect(processed.result).toMatchObject({ status: 'PROCESSED', handled: true });
    expect(await storedEvent(processed.eventId)).toMatchObject({
      relatedEntityType: 'Refund',
      relatedEntityId: accepted.id,
    });

    const settled = await prisma.refund.findUniqueOrThrow({ where: { id: accepted.id } });
    expect(settled.status).toBe('PROCESSED');
    expect(settled.processedAt).not.toBeNull();
    expect(settled.version).toBeGreaterThan(accepted.version);
  });

  it('marks a refund the provider failed as FAILED', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: PAID_SLUG });

    providerAnswersPending();
    const executed = await refundOneUnit(paid);
    const accepted = await prisma.refund.findUniqueOrThrow({ where: { id: executed.id } });
    expect(accepted.status).toBe('PROCESSING');

    // Only the refund's own status is asserted; compensating the order is A-013 (Phase 3).
    const { result } = await send('refund.failed', {
      id: accepted.providerRefundId,
      entity: 'refund',
      amount: accepted.amountPaise,
      status: 'failed',
    });
    expect(result).toMatchObject({ status: 'PROCESSED', handled: true });

    const failed = await prisma.refund.findUniqueOrThrow({ where: { id: accepted.id } });
    expect(failed.status).toBe('FAILED');
    expect(failed.failedAt).not.toBeNull();
  });

  it('records a refund event for a refund it never issued without touching any refund', async () => {
    const before = await prisma.refund.findMany({ select: { id: true, version: true } });

    const unknown = `rfnd_unknown_${TAG}`;
    const { eventId, result } = await send('refund.processed', {
      id: unknown,
      entity: 'refund',
      status: 'processed',
    });

    expect(result).toMatchObject({ status: 'IGNORED', handled: false });
    expect(await storedEvent(eventId)).toMatchObject({
      relatedEntityType: 'Refund',
      relatedEntityId: unknown,
    });
    expect(await prisma.refund.findMany({ select: { id: true, version: true } })).toEqual(before);
  });

  it('tracks each Route transfer as the provider reports it, and surfaces a failed one', async () => {
    // Razorpay answers a new transfer pending (A-163); its events then settle each leg.
    mock.setTransfersAnswerPending(true);
    const paid = await placeAndPayOrder({ qty: 1, slug: PAID_SLUG }).finally(() =>
      mock.setTransfersAnswerPending(false),
    );
    const transfers = await prisma.paymentTransfer.findMany({
      where: { payment: { orderId: paid.orderId } },
      include: { account: true },
    });
    const primary = transfers.find((transfer) => transfer.account.key === 'PRIMARY');
    const partner = transfers.find((transfer) => transfer.account.key === 'PARTNER_A');
    expect(primary?.providerTransferId).toEqual(expect.any(String));
    expect(partner?.providerTransferId).toEqual(expect.any(String));
    expect([primary?.status, partner?.status]).toEqual(['PENDING', 'PENDING']);

    const processed = await send('transfer.processed', {
      id: primary!.providerTransferId,
      entity: 'transfer',
      amount: primary!.amountPaise,
      settlement_status: 'settled',
    });
    expect(processed.result).toMatchObject({ status: 'PROCESSED', handled: true });
    expect(await storedEvent(processed.eventId)).toMatchObject({
      relatedEntityType: 'PaymentTransfer',
      relatedEntityId: primary!.id,
    });
    expect(
      await prisma.paymentTransfer.findUniqueOrThrow({ where: { id: primary!.id } }),
    ).toMatchObject({ status: 'PROCESSED', settlementStatus: 'settled', failedAt: null });

    // Accepted pending at creation, failed later: the leg must become visible and retryable.
    const failed = await send('transfer.failed', {
      id: partner!.providerTransferId,
      entity: 'transfer',
      amount: partner!.amountPaise,
    });
    expect(failed.result).toMatchObject({ status: 'PROCESSED', handled: true });

    const failedLeg = await prisma.paymentTransfer.findUniqueOrThrow({
      where: { id: partner!.id },
    });
    expect(failedLeg).toMatchObject({ status: 'FAILED', settlementStatus: null });
    expect(failedLeg.failedAt).not.toBeNull();

    const listed = await as(superAdmin).get('/orders?hasFailedTransfer=true&limit=100');
    expect(dataOf<{ id: string }[]>(listed).map((row) => row.id)).toContain(paid.orderId);

    const unknown = await send('transfer.processed', { id: `trf_unknown_${TAG}` });
    expect(unknown.result).toMatchObject({ status: 'IGNORED', handled: false });
  });

  it('records a settlement once, at the time Razorpay settled it, and fills in its UTR when reported again', async () => {
    const providerSettlementId = `setl_${TAG}`;
    // Razorpay's settlement time: never the moment the event happened to be processed (A-033).
    const settledAt = Math.floor(Date.UTC(2026, 11, 5, 9, 30) / 1_000);
    const entity = {
      id: providerSettlementId,
      entity: 'settlement',
      amount: 590_000,
      fees: 11_800,
      tax: 1_800,
      status: 'processed',
      created_at: settledAt,
    };

    const first = await send('settlement.processed', entity);
    expect(first.result).toMatchObject({ status: 'PROCESSED', handled: true });

    const recorded = await prisma.settlement.findUniqueOrThrow({ where: { providerSettlementId } });
    expect(recorded).toMatchObject({
      provider: 'RAZORPAY',
      amountPaise: 590_000,
      feePaise: 11_800,
      taxPaise: 1_800,
      utr: null,
      status: 'SETTLED',
      settledAt: new Date(settledAt * 1_000),
    });
    expect(await storedEvent(first.eventId)).toMatchObject({
      relatedEntityType: 'Settlement',
      relatedEntityId: recorded.id,
    });

    const second = await send('settlement.processed', { ...entity, utr: `UTR${TAG}` });
    expect(second.result).toMatchObject({ status: 'PROCESSED', handled: true });

    const rows = await prisma.settlement.findMany({ where: { providerSettlementId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: recorded.id, utr: `UTR${TAG}`, amountPaise: 590_000 });
  });
});

/* --------------------------------------------------------- admin console */

describe('the admin webhook console', () => {
  it('lists stored events a page at a time, filtered by status and event type', async () => {
    const eventType = `dispute.${TAG}`;
    const delivered = [
      (await send(eventType, { id: `disp_${TAG}_1` })).eventId,
      (await send(eventType, { id: `disp_${TAG}_2` })).eventId,
    ];

    const pageOne = await as(orderManager).get(
      `/webhooks?status=IGNORED&eventType=${eventType}&limit=1`,
    );
    const firstItems = dataOf<StoredEvent[]>(pageOne);
    expect((pageOne.body as { meta: PageMeta }).meta).toEqual({
      page: 1,
      limit: 1,
      total: 2,
      totalPages: 2,
      hasNext: true,
    });

    const pageTwo = await as(orderManager).get(
      `/webhooks?status=IGNORED&eventType=${eventType}&limit=1&page=2`,
    );
    const secondItems = dataOf<StoredEvent[]>(pageTwo);
    expect((pageTwo.body as { meta: PageMeta }).meta).toMatchObject({ page: 2, hasNext: false });

    const listed = [...firstItems, ...secondItems];
    expect(listed.map((row) => row.id).sort()).toEqual([...delivered].sort());
    expect(listed.every((row) => row.eventType === eventType && row.status === 'IGNORED')).toBe(
      true,
    );

    const none = await as(orderManager).get(`/webhooks?status=PROCESSED&eventType=${eventType}`);
    expect(dataOf<StoredEvent[]>(none)).toEqual([]);
    expect((none.body as { meta: PageMeta }).meta).toMatchObject({ total: 0, hasNext: false });

    expectError(await as(orderManager).get('/webhooks?status=SHREDDED'), 422, 'VALIDATION_ERROR');
    expectError(await as(catalogManager).get('/webhooks'), 403, 'FORBIDDEN');
    expectError(await request(app).get(`${API}/admin/webhooks`), 401, 'NOT_AUTHENTICATED');
  });

  it('answers 200 to a delivery it failed to process, and a replay from the admin completes it', async () => {
    const order = await placeOrder(UNPAID_SLUG);
    const { providerPaymentId } = mock.simulateCheckout(order.providerOrderId);

    // The handler fails before anything is written: the provider must still get its 200.
    vi.spyOn(checkoutService, 'confirmPayment').mockRejectedValueOnce(
      new Error(`lock wait timeout exceeded ${TAG}`),
    );
    const { eventId, result } = await send(
      'payment.captured',
      mock.paymentEntity(providerPaymentId),
    );

    expect(result).toMatchObject({ status: 'FAILED', handled: false });
    expect(result.message).toContain(`lock wait timeout exceeded ${TAG}`);
    expect(await storedEvent(eventId)).toMatchObject({
      status: 'FAILED',
      attempts: 1,
      processingLockedAt: null,
      errorMessage: `lock wait timeout exceeded ${TAG}`,
    });
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).toMatchObject({
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });

    const failedList = await as(orderManager).get('/webhooks?status=FAILED&limit=100');
    expect(dataOf<StoredEvent[]>(failedList).map((row) => row.id)).toContain(eventId);

    const replayed = dataOf<WebhookResult>(
      await as(orderManager).post(`/webhooks/${eventId}/replay`),
    );
    expect(replayed).toMatchObject({ status: 'PROCESSED', handled: true, eventId });

    const stored = await storedEvent(eventId);
    expect(stored).toMatchObject({
      status: 'PROCESSED',
      attempts: 2,
      errorMessage: null,
      relatedEntityType: 'Order',
      relatedEntityId: order.orderId,
    });
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).toMatchObject({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
      paidPaise: order.amountPaise,
    });
    expect(
      await prisma.auditLog.count({ where: { entity: 'WebhookEvent', entityId: eventId } }),
    ).toBe(1);

    // Replaying what is already done is harmless: same answer, no second confirmation.
    const history = await prisma.orderStatusHistory.count({ where: { orderId: order.orderId } });
    const again = dataOf<WebhookResult>(await as(orderManager).post(`/webhooks/${eventId}/replay`));
    expect(again).toMatchObject({ status: 'PROCESSED', handled: true });
    expect(again.message).toMatch(/already captured/);
    expect(await prisma.orderStatusHistory.count({ where: { orderId: order.orderId } })).toBe(
      history,
    );
  });

  it('answers 404 when asked to replay an event it never stored', async () => {
    expectError(
      await as(orderManager).post(`/webhooks/evt_missing_${TAG}/replay`),
      404,
      'NOT_FOUND',
    );
  });
});
