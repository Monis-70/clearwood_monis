import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  MockPaymentDriver,
  RazorpayPaymentDriver,
  type PaymentHttpClient,
} from '../src/drivers/payment';
import { razorpayShapes, type RazorpayEntity } from '../src/drivers/payment/razorpay.shapes';

import { FakeRazorpay } from './helpers/razorpayFake';

/**
 * M7 (Phase 3 A1) - the fakes speak Razorpay.
 *
 * `tests/fixtures/razorpay` holds the bodies Razorpay documents for every call and webhook the code
 * reads, each citing the page it came from. Every shape the mock driver emits and the fake Razorpay
 * serves is built by `razorpay.shapes.ts`, and this file holds those builders to the samples key by
 * key, in both directions: every documented key is built (with a compatible type), and nothing is
 * built that Razorpay never documents. A fake that invents a field - or misses one the code reads -
 * fails here before it can make a test pass that production would fail.
 */

interface Fixture {
  file: string;
  checked: string;
  source: string;
  request?: string;
  event?: string;
  status?: number;
  body: RazorpayEntity;
}

const ROOT = path.join(__dirname, 'fixtures', 'razorpay');

const fixtures: Fixture[] = ['api', 'webhooks'].flatMap((folder) =>
  readdirSync(path.join(ROOT, folder))
    .filter((name) => name.endsWith('.json'))
    .map((name) => ({
      file: `${folder}/${name}`,
      ...(JSON.parse(readFileSync(path.join(ROOT, folder, name), 'utf8')) as Omit<Fixture, 'file'>),
    })),
);

function fixture(file: string): Fixture {
  const found = fixtures.find((entry) => entry.file === file);
  if (!found) throw new Error(`no fixture ${file}`);
  return found;
}

const bodyOf = (file: string) => fixture(file).body;
const itemOf = (file: string, index = 0) =>
  (bodyOf(file).items as RazorpayEntity[])[index] as RazorpayEntity;
const entityOf = (file: string, key: string) =>
  (
    (bodyOf(file).payload as Record<string, { entity: RazorpayEntity }>)[key] as {
      entity: RazorpayEntity;
    }
  ).entity;

/* ------------------------------------------------------------- shape algebra */

type Kind = 'null' | 'array' | 'object' | 'string' | 'number' | 'boolean';

const kindOf = (value: unknown): Kind =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : (typeof value as Kind);

/**
 * Two values can stand in the same field. `null` is a documented value of most fields, and
 * Razorpay serialises an empty map as `[]` (an order's or payment's `notes`), so an empty array and
 * an object are the same field too.
 */
function compatible(a: unknown, b: unknown): boolean {
  const ka = kindOf(a);
  const kb = kindOf(b);
  if (ka === kb || ka === 'null' || kb === 'null') return true;
  const emptyArray = (value: unknown) => Array.isArray(value) && value.length === 0;
  return (ka === 'object' && emptyArray(b)) || (kb === 'object' && emptyArray(a));
}

/** Documented keys the built entity lacks, or carries with an incompatible type. */
function missing(sample: unknown, built: unknown, at = ''): string[] {
  if (kindOf(sample) !== 'object' || kindOf(built) !== 'object') return [];
  const problems: string[] = [];
  for (const [key, value] of Object.entries(sample as Record<string, unknown>)) {
    const here = at ? `${at}.${key}` : key;
    const record = built as Record<string, unknown>;
    if (!(key in record)) {
      problems.push(`missing ${here}`);
      continue;
    }
    if (!compatible(value, record[key])) {
      problems.push(`${here}: ${kindOf(value)} documented, ${kindOf(record[key])} built`);
      continue;
    }
    // What the bank or card network adds depends on the method; the mock and the fake pay by UPI.
    if (METHOD_SPECIFIC.has(key) || OPAQUE.has(key)) continue;
    problems.push(...missing(value, record[key], here));
  }
  return problems;
}

const METHOD_SPECIFIC = new Set(['acquirer_data', 'card', 'upi']);
/** The merchant's own key-value notes: their keys are data, not shape. */
const OPAQUE = new Set(['notes']);

/** Every key Razorpay documents for an entity (and its nested objects), across all samples. */
const documented = new Map<string, Set<string>>();

function learn(value: unknown, scope: string | null): void {
  if (Array.isArray(value)) {
    for (const entry of value) learn(entry, scope);
    return;
  }
  if (kindOf(value) !== 'object') return;
  const record = value as Record<string, unknown>;
  const own =
    typeof record.entity === 'string'
      ? record.entity
      : 'error' in record
        ? 'error-envelope'
        : scope;
  if (own === null) return;

  const keys = documented.get(own) ?? new Set<string>();
  for (const key of Object.keys(record)) keys.add(key);
  documented.set(own, keys);

  for (const [key, child] of Object.entries(record)) learn(child, `${own}.${key}`);
}

for (const entry of fixtures) learn(entry.body, null);

/** Keys the built entity carries that no documented sample of that entity has. */
function invented(built: unknown, scope: string, at = ''): string[] {
  if (Array.isArray(built)) return built.flatMap((entry) => invented(entry, scope, at));
  if (kindOf(built) !== 'object') return [];
  const record = built as Record<string, unknown>;
  const own = typeof record.entity === 'string' ? record.entity : scope;
  const known = documented.get(own);
  if (!known) return [`${at || own}: no documented sample of ${own}`];

  return Object.entries(record).flatMap(([key, child]) => {
    const here = at ? `${at}.${key}` : key;
    if (!known.has(key)) return [`invented ${here}`];
    if (OPAQUE.has(key)) return [];
    return invented(child, `${own}.${key}`, here);
  });
}

function expectSameShape(sample: RazorpayEntity, built: RazorpayEntity, scope: string): void {
  expect({ missing: missing(sample, built), invented: invented(built, scope) }).toEqual({
    missing: [],
    invented: [],
  });
}

/* ------------------------------------------------------------------- fixtures */

describe('the recorded Razorpay samples', () => {
  it('cite an official Razorpay page and the day they were checked', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(30);
    for (const entry of fixtures) {
      expect(entry.source, entry.file).toMatch(/^https:\/\/razorpay\.com\/docs\//);
      expect(entry.checked, entry.file).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('cover every event the webhook handler is subscribed to, none with an id in the body', () => {
    const events = fixtures.filter((entry) => entry.event).map((entry) => entry.event);
    expect(events.sort()).toEqual(
      [
        'order.paid',
        'payment.authorized',
        'payment.captured',
        'payment.failed',
        'refund.created',
        'refund.failed',
        'refund.processed',
        'settlement.processed',
        'transfer.failed',
        'transfer.processed',
        'transfer.reversed',
      ].sort(),
    );
    for (const entry of fixtures.filter((item) => item.event)) {
      expect(entry.body, entry.file).not.toHaveProperty('id');
      expect(entry.body.entity).toBe('event');
    }
  });

  it('carry both the refund and the payment on every refund event', () => {
    for (const name of ['refund.created', 'refund.processed', 'refund.failed']) {
      expect(bodyOf(`webhooks/${name}.json`).contains).toEqual(['refund', 'payment']);
    }
  });
});

/* ------------------------------------------------------------- the builders */

describe('razorpay.shapes builds what Razorpay documents', () => {
  const at = 1_700_000_000;

  it.each([
    ['api/orders.create.json', 'created'],
    ['api/orders.fetch.attempted.json', 'attempted'],
    ['api/orders.fetch.paid.json', 'paid'],
  ] as const)('an order: %s', (file, status) => {
    expectSameShape(
      bodyOf(file),
      razorpayShapes.order({ id: 'order_1', amount: 100, receipt: 'r', status, createdAt: at }),
      'order',
    );
  });

  it.each([
    ['api/payments.fetch.authorized.json', 'authorized'],
    ['api/payments.fetch.captured.json', 'captured'],
    ['api/payments.capture.json', 'captured'],
  ] as const)('a payment: %s', (file, status) => {
    expectSameShape(
      bodyOf(file),
      razorpayShapes.payment({
        id: 'pay_1',
        orderId: 'order_1',
        amount: 100,
        status,
        fee: 2,
        tax: 0,
      }),
      'payment',
    );
  });

  it('a failed payment, with its error fields', () => {
    expectSameShape(
      bodyOf('api/payments.fetch.failed.json'),
      razorpayShapes.payment({
        id: 'pay_1',
        orderId: 'order_1',
        amount: 100,
        status: 'failed',
        error: {
          code: 'BAD_REQUEST_ERROR',
          description: 'Payment failed',
          source: 'issuer',
          step: 'payment_authorization',
          reason: 'payment_failed',
        },
      }),
      'payment',
    );
  });

  it.each([
    ['api/refunds.create.processed.json', 'processed'],
    ['api/refunds.create.pending.json', 'pending'],
    ['api/refunds.fetch.failed.json', 'failed'],
  ] as const)('a refund: %s', (file, status) => {
    expectSameShape(
      bodyOf(file),
      razorpayShapes.refund({ id: 'rfnd_1', paymentId: 'pay_1', amount: 100, status, notes: {} }),
      'refund',
    );
  });

  it('a transfer as created, fetched, and in each transfer event', () => {
    const transfer = (
      view: 'create' | 'fetch' | 'webhook',
      status: 'pending' | 'processed' | 'failed',
    ) =>
      razorpayShapes.transfer({
        id: 'trf_1',
        source: 'pay_1',
        recipient: 'acc_1',
        amount: 100,
        status,
        onHold: true,
        onHoldUntil: at,
        view,
      });

    expectSameShape(
      itemOf('api/transfers.create-from-payment.json'),
      transfer('create', 'pending'),
      'transfer',
    );
    expectSameShape(
      itemOf('api/transfers.list-for-payment.json'),
      transfer('fetch', 'processed'),
      'transfer',
    );
    expectSameShape(
      bodyOf('api/transfers.fetch.reversed.json'),
      transfer('fetch', 'processed'),
      'transfer',
    );
    expectSameShape(
      entityOf('webhooks/transfer.processed.json', 'transfer'),
      transfer('webhook', 'processed'),
      'transfer',
    );
    expectSameShape(
      entityOf('webhooks/transfer.failed.json', 'transfer'),
      transfer('webhook', 'failed'),
      'transfer',
    );
  });

  it('a reversal, as created and as listed', () => {
    expectSameShape(
      bodyOf('api/reversals.create.json'),
      razorpayShapes.reversal({ id: 'rvrsl_1', transferId: 'trf_1', amount: 100 }),
      'reversal',
    );
    expectSameShape(
      itemOf('api/reversals.list-for-transfer.json'),
      razorpayShapes.reversal({ id: 'rvrsl_1', transferId: 'trf_1', amount: 100, listed: true }),
      'reversal',
    );
  });

  it('a settlement, a collection and an error', () => {
    expectSameShape(
      entityOf('webhooks/settlement.processed.json', 'settlement'),
      razorpayShapes.settlement({
        id: 'setl_1',
        amount: 1524,
        fees: 0,
        tax: 0,
        utr: 'U',
        createdAt: at,
      }),
      'settlement',
    );
    expectSameShape(
      bodyOf('api/orders.list-by-receipt.json'),
      razorpayShapes.collection([
        razorpayShapes.order({ id: 'order_1', amount: 100, receipt: 'r', status: 'created' }),
      ]),
      'collection',
    );
    expectSameShape(
      bodyOf('api/refunds.create.409-in-progress.json'),
      razorpayShapes.error({ description: 'in progress' }),
      'error-envelope',
    );
  });

  it('every webhook envelope, with no id in the body', () => {
    for (const entry of fixtures.filter((item) => item.event)) {
      const payload = entry.body.payload as Record<string, unknown>;
      const built = razorpayShapes.event(
        entry.event!,
        Object.fromEntries(Object.keys(payload).map((key) => [key, { entity: key }])) as Parameters<
          typeof razorpayShapes.event
        >[1],
        at,
      );
      expect(Object.keys(built).sort(), entry.file).toEqual(Object.keys(entry.body).sort());
      expect(built.contains, entry.file).toEqual(entry.body.contains);
    }
  });
});

/* ------------------------------------------------------- the mock and the fake */

describe('the mock driver and the fake Razorpay emit those shapes', () => {
  it('the mock reports a payment the way Razorpay does', async () => {
    const mock = new MockPaymentDriver();
    const order = await mock.createOrder({ amountPaise: 150_000, receipt: 'CW/2026-27/000001' });
    const { providerPaymentId } = mock.simulateCheckout(order.providerOrderId);

    expectSameShape(
      bodyOf('api/payments.fetch.captured.json'),
      mock.paymentEntity(providerPaymentId),
      'payment',
    );
  });

  it('the mock settles what it captured, the way Razorpay reports a settlement', async () => {
    const mock = new MockPaymentDriver();
    const from = new Date('2026-12-01T00:00:00Z');
    const to = new Date('2026-12-02T00:00:00Z');
    // G1: nothing captured, nothing settled.
    expect(await mock.fetchSettlements(from, to)).toEqual([]);

    const order = await mock.createOrder({ amountPaise: 150_000, receipt: 'CW/2026-27/000002' });
    mock.simulateCheckout(order.providerOrderId);
    const [settlement] = await mock.fetchSettlements(from, to);

    expectSameShape(
      entityOf('webhooks/settlement.processed.json', 'settlement'),
      settlement!.raw as RazorpayEntity,
      'settlement',
    );
    // M5: what is paid out and the fee kept add back up to every captured paisa.
    expect(settlement!.amountPaise + settlement!.feePaise).toBe(150_000);
  });

  describe('the fake, through the real driver and the real fetch client', () => {
    const fake = new FakeRazorpay();
    let driver: RazorpayPaymentDriver;

    beforeAll(async () => {
      await fake.start();
      driver = new RazorpayPaymentDriver(fake.client(), {
        keyId: fake.keyId,
        keySecret: fake.keySecret,
        webhookSecret: fake.webhookSecret,
        baseUrl: fake.url,
      });
    });
    afterAll(() => fake.stop());

    it('keeps an order, its attempts, its refunds and its Route transfers the way Razorpay does', async () => {
      const order = await driver.createOrder({
        amountPaise: 250_000,
        receipt: 'CW/2026-27/000002',
      });
      expect(order.status).toBe('created');

      const failed = fake.pay(order.providerOrderId, 'failed');
      expect((await driver.fetchOrder(order.providerOrderId)).status).toBe('attempted');

      const paid = fake.pay(order.providerOrderId, 'captured');
      expect(driver.verifyPaymentSignature(paid)).toBe(true);
      expect((await driver.fetchOrder(order.providerOrderId)).status).toBe('paid');
      expect(await driver.fetchPayment(failed.providerPaymentId)).toMatchObject({
        status: 'failed',
        capturedPaise: 0,
        errorReason: 'payment_failed',
      });
      expect(await driver.fetchPayment(paid.providerPaymentId)).toMatchObject({
        status: 'captured',
        capturedPaise: 250_000,
        providerOrderId: order.providerOrderId,
      });

      const transfers = await driver.createTransfers(paid.providerPaymentId, [
        {
          account: 'acc_PartnerA0000001',
          amountPaise: 100_000,
          notes: { allocationId: 'alloc_1' },
        },
      ]);
      // Razorpay answers a new transfer pending; processed comes later.
      expect(transfers.map((entry) => entry.status)).toEqual(['pending']);

      fake.settleTransfers('processed');
      const [settled] = await driver.fetchTransfers(paid.providerPaymentId);
      expect(settled).toMatchObject({ status: 'processed', amountPaise: 100_000 });

      const reversal = await driver.reverseTransfer(settled!.providerTransferId, 40_000);
      expect(reversal).toMatchObject({
        amountPaise: 40_000,
        providerTransferId: settled!.providerTransferId,
      });

      const refund = await driver.createRefund(paid.providerPaymentId, {
        amountPaise: 40_000,
        clientReference: 'CW-2026-27-000002-R01',
      });
      expect(refund).toMatchObject({
        status: 'processed',
        clientReference: 'CW-2026-27-000002-R01',
      });
      expect(
        (await driver.fetchRefundsForPayment(paid.providerPaymentId)).map(
          (entry) => entry.providerRefundId,
        ),
      ).toEqual([refund.providerRefundId]);

      // Everything that happened produced the webhooks Razorpay would send, in order.
      expect(fake.outbox.map((hook) => hook.event)).toEqual([
        'payment.failed',
        'payment.authorized',
        'payment.captured',
        'order.paid',
        'transfer.processed',
        'refund.created',
        'refund.processed',
      ]);
      for (const hook of fake.outbox) {
        expectSameShape(
          bodyOf(`webhooks/${hook.event}.json`),
          JSON.parse(hook.body.toString('utf8')) as RazorpayEntity,
          'event',
        );
        expect(
          driver.verifyWebhookSignature(hook.body, hook.headers['X-Razorpay-Signature']!),
        ).toBe(true);
        expect(hook.headers['X-Razorpay-Event-Id']).toMatch(/^evt_[0-9a-f]+$/);
      }
      fake.outbox.splice(0);
    });

    const raw = (
      client: PaymentHttpClient,
      method: 'GET' | 'POST',
      route: string,
      body?: unknown,
    ) =>
      client.request({
        method,
        url: `${fake.url}${route}`,
        headers: {
          Authorization: `Basic ${Buffer.from(`${fake.keyId}:${fake.keySecret}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // Windows takes a moment to refuse a closed port; the refusal must not race the timer.
        timeoutMs: 10_000,
      });

    it('refuses a connection outright, the way a refused connect looks to fetch', async () => {
      fake.inject({ method: 'POST', path: /^\/v1\/orders$/ }, { kind: 'reset-before-connect' });
      const failure = await raw(fake.client(), 'POST', '/v1/orders', {
        amount: 10_000,
        receipt: 'x',
      }).catch((error: unknown) => error);
      expect((failure as { cause?: { code?: string } }).cause?.code).toBe('ECONNREFUSED');
    });

    it('commits, then loses the answer', async () => {
      fake.inject({ method: 'POST', path: /^\/v1\/orders$/ }, { kind: 'lost-after-commit' });
      const failure = await raw(fake.client(), 'POST', '/v1/orders', {
        amount: 10_000,
        receipt: 'CW/lost',
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);

      // Razorpay has the order all the same; only reading back can tell.
      const listed = await raw(fake.client(), 'GET', '/v1/orders?receipt=CW%2Flost');
      expect((listed.body as { count: number }).count).toBe(1);
    });

    it('answers 5xx doing nothing, a slow answer late, and 409 while a refund is in flight', async () => {
      const order = await driver.createOrder({ amountPaise: 10_000, receipt: 'CW/2026-27/000003' });
      const paid = fake.pay(order.providerOrderId, 'captured');

      fake.inject({ path: /\/refund$/ }, { kind: 'status', status: 502 });
      expect(
        (
          await raw(fake.client(), 'POST', `/v1/payments/${paid.providerPaymentId}/refund`, {
            amount: 1_000,
          })
        ).status,
      ).toBe(502);
      expect(
        (
          (await raw(fake.client(), 'GET', `/v1/payments/${paid.providerPaymentId}/refunds`))
            .body as { count: number }
        ).count,
      ).toBe(0);

      fake.inject({ path: /\/refund$/ }, { kind: 'refund-in-progress' });
      expect(
        (
          await raw(fake.client(), 'POST', `/v1/payments/${paid.providerPaymentId}/refund`, {
            amount: 1_000,
          })
        ).status,
      ).toBe(409);
      // The earlier request it was told about did complete.
      expect(
        (
          (await raw(fake.client(), 'GET', `/v1/payments/${paid.providerPaymentId}/refunds`))
            .body as { count: number }
        ).count,
      ).toBe(1);

      fake.inject({ path: /^\/v1\/payments\/[^/]+$/ }, { kind: 'delay', ms: 300 });
      const started = Date.now();
      expect(
        (await raw(fake.client(), 'GET', `/v1/payments/${paid.providerPaymentId}`)).status,
      ).toBe(200);
      expect(Date.now() - started).toBeGreaterThanOrEqual(290);
      fake.outbox.splice(0);
    });

    it('replays one X-Refund-Idempotency key to one refund, and refuses a changed body', async () => {
      const order = await driver.createOrder({ amountPaise: 10_000, receipt: 'CW/2026-27/000004' });
      const paid = fake.pay(order.providerOrderId, 'captured');
      const send = (amount: number) =>
        fake.client().request({
          method: 'POST',
          url: `${fake.url}/v1/payments/${paid.providerPaymentId}/refund`,
          headers: {
            Authorization: `Basic ${Buffer.from(`${fake.keyId}:${fake.keySecret}`).toString('base64')}`,
            'Content-Type': 'application/json',
            'X-Refund-Idempotency': 'CW-2026-27-000004-R01',
          },
          body: JSON.stringify({ amount }),
          timeoutMs: 2_000,
        });

      const first = await send(1_000);
      const again = await send(1_000);
      expect((again.body as { id: string }).id).toBe((first.body as { id: string }).id);
      expect((await send(2_000)).status).toBe(400);
      fake.outbox.splice(0);
    });
  });
});
