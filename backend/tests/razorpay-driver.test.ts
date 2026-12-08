import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  ProviderCallError,
  REFUND_IDEMPOTENCY_KEY,
  refundIdempotencyKey,
  type RazorpayPaymentDriver,
} from '../src/drivers/payment';
import { ClientClosedError, openDeadline, withDeadline } from '../src/utils/deadline';

import { FakeRazorpay } from './helpers/razorpayFake';

/**
 * A-011 (Phase 3 A2, M1) - the live Razorpay driver sends a request once.
 *
 * Only a connection refused before anything was sent is tried again. Every other failure leaves
 * us not knowing whether Razorpay acted, so it is UNKNOWN and nothing is sent again: the caller
 * reads Razorpay back. Refunds carry Razorpay's own `X-Refund-Idempotency`; no other header is
 * invented. Driven against the fake Razorpay over real sockets, so the real `fetch` client's
 * errors are the ones classified.
 */

const fake = new FakeRazorpay();
let driver: RazorpayPaymentDriver;

beforeAll(async () => {
  await fake.start();
  // Windows takes up to ~2 s to refuse a closed port; the budget must outlast that.
  driver = fake.driver({ timeoutMs: 5_000, preConnectRetries: 2 });
});
afterAll(() => fake.stop());
afterEach(() => {
  fake.outbox.splice(0);
});

let receipt = 0;
async function capturedPayment(amountPaise = 100_000) {
  receipt += 1;
  const order = await driver.createOrder({ amountPaise, receipt: `CW/DRIVER/${receipt}` });
  return fake.pay(order.providerOrderId, 'captured');
}

async function failureOf(promise: Promise<unknown>): Promise<ProviderCallError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ProviderCallError);
  return error as ProviderCallError;
}

describe("a refund is sent once, with Razorpay's idempotency key (A-011)", () => {
  it('reports UNKNOWN, and sends nothing again, when Razorpay committed it and the answer was lost', async () => {
    const paid = await capturedPayment();
    const key = refundIdempotencyKey('cm4refund0000000000000001', 1);
    const before = fake.calls('POST', /\/refund$/).length;

    fake.inject({ method: 'POST', path: /\/refund$/ }, { kind: 'lost-after-commit' });
    const failure = await failureOf(
      driver.createRefund(paid.providerPaymentId, {
        amountPaise: 40_000,
        clientReference: 'CW-DRIVER-R01',
        idempotencyKey: key,
      }),
    );

    expect(failure.outcome).toBe('UNKNOWN');
    const sent = fake.calls('POST', /\/refund$/).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers['x-refund-idempotency']).toBe(key);
    expect(sent[0]!.headers['x-refund-idempotency']).toMatch(/^[A-Za-z0-9_-]{10,}$/);

    // Razorpay did refund it; reading back finds it, once.
    const atRazorpay = await driver.fetchRefundsForPayment(paid.providerPaymentId);
    expect(atRazorpay.map((refund) => refund.clientReference)).toEqual(['CW-DRIVER-R01']);
  });

  it('answers the original refund when the same key is sent again, and refuses a changed body', async () => {
    const paid = await capturedPayment();
    const key = refundIdempotencyKey('cm4refund0000000000000002', 1);
    const first = await driver.createRefund(paid.providerPaymentId, {
      amountPaise: 10_000,
      idempotencyKey: key,
    });
    const again = await driver.createRefund(paid.providerPaymentId, {
      amountPaise: 10_000,
      idempotencyKey: key,
    });
    expect(again.providerRefundId).toBe(first.providerRefundId);

    const changed = await failureOf(
      driver.createRefund(paid.providerPaymentId, { amountPaise: 20_000, idempotencyKey: key }),
    );
    expect(changed.outcome).toBe('TERMINAL');
  });

  it('treats 409 - an earlier request with this key still being processed - as UNKNOWN', async () => {
    const paid = await capturedPayment();
    fake.inject({ method: 'POST', path: /\/refund$/ }, { kind: 'refund-in-progress' });

    const failure = await failureOf(
      driver.createRefund(paid.providerPaymentId, {
        amountPaise: 10_000,
        idempotencyKey: refundIdempotencyKey('cm4refund0000000000000003', 1),
      }),
    );
    expect(failure.outcome).toBe('UNKNOWN');
    expect(failure.status).toBe(409);
  });

  it('builds a key Razorpay accepts from any refund id, and never sends an invalid one', async () => {
    expect(refundIdempotencyKey('cm4a1b2c3d4e5f6g7h8i9j0k1', 1)).toMatch(REFUND_IDEMPOTENCY_KEY);
    expect(refundIdempotencyKey('CW/2026-27/000123/R01', 1)).toBe(
      'cw-refund-CW_2026-27_000123_R01-1',
    );
    expect(refundIdempotencyKey('x', 1)).toMatch(REFUND_IDEMPOTENCY_KEY);

    const paid = await capturedPayment();
    await expect(
      driver.createRefund(paid.providerPaymentId, { amountPaise: 1_000, idempotencyKey: 'short' }),
    ).rejects.toThrow(/X-Refund-Idempotency/);
  });
});

describe('every other write is sent once too (A-011)', () => {
  it('retries a request whose connection was refused before it was sent, and nothing else', async () => {
    const before = fake.calls('POST', /^\/v1\/orders$/).length;
    fake.inject({ method: 'POST', path: /^\/v1\/orders$/ }, { kind: 'reset-before-connect' });

    const order = await driver.createOrder({ amountPaise: 50_000, receipt: 'CW/DRIVER/REFUSED' });

    const calls = fake.calls('POST', /^\/v1\/orders$/).slice(before);
    expect(calls.map((call) => call.outcome)).toEqual(['reset-before-connect', 200]);
    expect(order.status).toBe('created');
  });

  it.each([
    ['a 5xx', { kind: 'status', status: 502 }],
    ['a reset after the request arrived', { kind: 'reset-before-commit' }],
    ['an answer lost after Razorpay acted', { kind: 'lost-after-commit' }],
    ['an answer slower than the budget', { kind: 'delay', ms: 2_500 }],
  ] as const)('reports %s on a write as UNKNOWN and sends it once', async (_label, fault) => {
    const paid = await capturedPayment();
    const before = fake.calls('POST', /\/transfers$/).length;
    fake.inject({ method: 'POST', path: /\/transfers$/ }, fault);
    // A short budget, so the slow answer outlasts it.
    const budgeted = fake.driver({ timeoutMs: 1_000 });

    const failure = await failureOf(
      budgeted.createTransfers(paid.providerPaymentId, [
        { account: 'acc_PartnerA0000001', amountPaise: 10_000, notes: { allocationId: 'alloc_x' } },
      ]),
    );

    expect(failure.outcome).toBe('UNKNOWN');
    expect(fake.calls('POST', /\/transfers$/).slice(before)).toHaveLength(1);
  });

  it('reports a 4xx - Razorpay considered it and said no - as TERMINAL', async () => {
    const paid = await capturedPayment(10_000);
    const failure = await failureOf(
      driver.createRefund(paid.providerPaymentId, {
        amountPaise: 50_000,
        idempotencyKey: refundIdempotencyKey('cm4refund0000000000000004', 1),
      }),
    );
    expect(failure.outcome).toBe('TERMINAL');
    expect(failure.message).toBe('The refund amount provided is greater than amount captured.');
  });

  it('reports a failed read as RETRYABLE without reading again', async () => {
    const paid = await capturedPayment();
    const before = fake.calls('GET', /^\/v1\/payments\/[^/]+$/).length;
    fake.inject(
      { method: 'GET', path: /^\/v1\/payments\/[^/]+$/ },
      { kind: 'status', status: 503 },
    );

    const failure = await failureOf(driver.fetchPayment(paid.providerPaymentId));
    expect(failure.outcome).toBe('RETRYABLE');
    expect(fake.calls('GET', /^\/v1\/payments\/[^/]+$/).slice(before)).toHaveLength(1);
  });

  it('sends no header Razorpay does not document', () => {
    expect(fake.requests.length).toBeGreaterThan(10);
    for (const call of fake.requests) {
      expect(Object.keys(call.headers)).not.toContain('x-razorpay-idempotency');
      if (!call.path.endsWith('/refund')) {
        expect(Object.keys(call.headers)).not.toContain('x-refund-idempotency');
      }
    }
  });
});

/**
 * A-132 - one provider call, attempts and back-off included, ends within its budget
 * (PAYMENT_PROVIDER_BUDGET_MS) and within the deadline of the request it runs in, whichever comes
 * first. Cut short after the request may have left, a write is UNKNOWN (read back, never resent)
 * and a read RETRYABLE, exactly as A-011 classifies a timeout; cut short before anything was sent,
 * it is RETRYABLE.
 */
describe('a provider call ends within its budget and the request deadline (A-132)', () => {
  const transfer = { account: 'acc_PartnerA0000001', amountPaise: 10_000, notes: {} };

  async function elapsed<T>(work: () => Promise<T>): Promise<{ result: T; ms: number }> {
    const started = Date.now();
    const result = await work();
    return { result, ms: Date.now() - started };
  }

  it('ends a write Razorpay never answers at the budget, as UNKNOWN, sent once', async () => {
    const paid = await capturedPayment();
    const before = fake.calls('POST', /\/transfers$/).length;
    fake.inject({ method: 'POST', path: /\/transfers$/ }, { kind: 'delay', ms: 10_000 });
    const budgeted = fake.driver({ timeoutMs: 5_000, budgetMs: 1_000 });

    const { result: failure, ms } = await elapsed(() =>
      failureOf(budgeted.createTransfers(paid.providerPaymentId, [transfer])),
    );

    expect(failure.outcome).toBe('UNKNOWN');
    expect(ms).toBeGreaterThanOrEqual(900);
    expect(ms).toBeLessThan(2_500);
    expect(fake.calls('POST', /\/transfers$/).slice(before)).toHaveLength(1);
  });

  it('stops retrying a refused connection once the budget is spent', async () => {
    const before = fake.calls('GET', /^\/v1\/payments\/pay_Refused/).length;
    fake.inject(
      { method: 'GET', path: /^\/v1\/payments\/pay_Refused/ },
      { kind: 'reset-before-connect' },
      50,
    );
    const budgeted = fake.driver({ timeoutMs: 5_000, preConnectRetries: 50, budgetMs: 2_000 });

    const { result: failure, ms } = await elapsed(() =>
      failureOf(budgeted.fetchPayment('pay_Refused000001')),
    );

    expect(failure.outcome).toBe('RETRYABLE');
    expect(ms).toBeLessThan(4_500);
    const tried = fake.calls('GET', /^\/v1\/payments\/pay_Refused/).slice(before).length;
    expect(tried).toBeGreaterThanOrEqual(1);
    expect(tried).toBeLessThan(51);
  });

  it("ends a call at the request's deadline when that comes first", async () => {
    const paid = await capturedPayment();
    const before = fake.calls('POST', /\/transfers$/).length;
    fake.inject({ method: 'POST', path: /\/transfers$/ }, { kind: 'delay', ms: 10_000 });
    const budgeted = fake.driver({ timeoutMs: 5_000, budgetMs: 8_000 });

    const { result: failure, ms } = await elapsed(() =>
      withDeadline(300, () =>
        failureOf(budgeted.createTransfers(paid.providerPaymentId, [transfer])),
      ),
    );

    expect(failure.outcome).toBe('UNKNOWN');
    expect(ms).toBeLessThan(2_000);
    expect(fake.calls('POST', /\/transfers$/).slice(before)).toHaveLength(1);
  });

  it('sends nothing once the deadline has passed, and says the provider can be asked again', async () => {
    const paid = await capturedPayment();
    const before = fake.requests.length;
    const budgeted = fake.driver({ timeoutMs: 5_000, budgetMs: 8_000 });

    const failure = await withDeadline(20, async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return failureOf(budgeted.createTransfers(paid.providerPaymentId, [transfer]));
    });

    expect(failure.outcome).toBe('RETRYABLE');
    expect(fake.requests.slice(before)).toHaveLength(0);
  });

  it('ends a write whose client went away as UNKNOWN', async () => {
    const paid = await capturedPayment();
    fake.inject({ method: 'POST', path: /\/transfers$/ }, { kind: 'delay', ms: 10_000 });
    const budgeted = fake.driver({ timeoutMs: 5_000, budgetMs: 8_000 });
    const request = openDeadline(10_000);

    const { result: failure, ms } = await elapsed(async () => {
      const pending = request.run(() =>
        failureOf(budgeted.createTransfers(paid.providerPaymentId, [transfer])),
      );
      setTimeout(() => request.abort(new ClientClosedError()), 150);
      return pending;
    });

    expect(failure.outcome).toBe('UNKNOWN');
    expect(ms).toBeLessThan(2_000);
  });
});

describe("an event is identified by Razorpay's event id, never by its type and second (A-012)", () => {
  const capture = (paymentId: string) =>
    fake.webhook(
      'payment.captured',
      { payment: fake.paymentEntityFor(paymentId, 'order_SameSecond01', 150_000) },
      { createdAt: 1_796_000_000, eventId: `evt_${paymentId}` },
    );

  it('takes the x-razorpay-event-id header, else the hash of the raw body', () => {
    const one = capture('pay_SameSecond0001');
    const two = capture('pay_SameSecond0002');

    // Same event type, same created_at, no id in either body: two different events.
    expect(JSON.parse(one.body.toString('utf8'))).not.toHaveProperty('id');
    expect(driver.parseWebhook(one.body).providerEventId).not.toBe(
      driver.parseWebhook(two.body).providerEventId,
    );
    expect(driver.parseWebhook(one.body).providerEventId).toMatch(/^sha256:[0-9a-f]{64}$/);

    // The header is the id; a redelivery without it keeps the body's hash.
    expect(driver.parseWebhook(one.body, one.eventId).providerEventId).toBe(
      'evt_pay_SameSecond0001',
    );
    expect(driver.parseWebhook(one.body, null).providerEventId).toBe(
      driver.parseWebhook(Buffer.from(one.body)).providerEventId,
    );
    // Something that is not an id is not trusted as one.
    expect(driver.parseWebhook(one.body, 'not an id; drop table').providerEventId).toMatch(
      /^sha256:/,
    );
  });
});
