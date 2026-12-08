import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PAYMENT_ATTENTION_KINDS } from '@shared/enums';

import { createApp } from '../src/app';

import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { orderFollowUpJob, webhookProcessingJob } from '../src/jobs/definitions';
import { runJob } from '../src/jobs/jobRunner';
import { orderRepository } from '../src/repositories/order.repository';
import { refundRepository, webhookEventRepository } from '../src/repositories/payment.repository';
import { refundIdempotencyKey } from '../src/drivers/payment';
import { razorpayShapes } from '../src/drivers/payment/razorpay.shapes';
import { checkoutService } from '../src/modules/orders/checkout.service';
import { ledgerIntegrityService } from '../src/modules/orders/ledgerIntegrity.service';
import { orderService } from '../src/modules/orders/order.service';
import { reconciliationService } from '../src/modules/orders/reconciliation.service';
import { WEBHOOK_LEASE_MS, webhookService } from '../src/modules/orders/webhook.service';
import {
  DEFAULT_CAPTURE_WINDOW_MINUTES,
  paymentAdminService,
  type AttentionViewer,
} from '../src/modules/payments/paymentAdmin.service';
import { refundService } from '../src/modules/payments/refund/refund.service';
import { splitService } from '../src/modules/payments/split/split.service';

import { expectLedgerOk } from './helpers/ledger';
import { processFollowUps } from './helpers/followUps';
import { placeAndPayOrder, placeOnlineOrder } from './helpers/paidOrder';
import { FakeRazorpay, routeContainerTo, type FakeWebhook } from './helpers/razorpayFake';
import { setStockForProduct } from './helpers/stock';
import { processWebhooks } from './helpers/webhooks';

/**
 * Phase 3 - money through the live Razorpay driver.
 *
 * The application's payment driver is pointed at a `RazorpayPaymentDriver` talking to the fake
 * Razorpay over real sockets (`routeContainerTo`), so checkout, refunds, webhooks and
 * reconciliation run the production driver's code against Razorpay's documented behaviour,
 * including the network failures the fake injects. Nothing reaches the internet.
 */

const app = createApp();
const fake = new FakeRazorpay();
let undo: () => void;

const SLUG = 'nilgiri-rocking-chair';
const ADMIN = { actorType: 'ADMIN' as const };
/** Staff who may read the attention queue (`order.refund.read`), and nothing more. */
const REFUND_READER: AttentionViewer = { isSuperAdmin: false, permissions: ['order.refund.read'] };

beforeAll(async () => {
  await fake.start();
  undo = routeContainerTo(fake.driver());
  await setStockForProduct(SLUG, 500);
});

afterAll(async () => {
  undo();
  await fake.stop();
});

function payAtRazorpay(providerOrderId: string) {
  return fake.pay(providerOrderId, 'captured');
}

async function approvedRefundOfOneUnit(paid: { orderNumber: string; itemId: string }) {
  const refund = await refundService.request(
    paid.orderNumber,
    {
      lines: [{ orderItemId: paid.itemId, qty: 1 }],
      reason: 'CUSTOMER_REQUEST',
      restock: false,
      reversalPolicy: 'PROPORTIONAL',
    },
    ADMIN,
  );
  await refundService.approve(refund.id, ADMIN);
  return refund;
}

function moneyOf(orderId: string) {
  return prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { refundedPaise: true, refundReservedPaise: true },
  });
}

describe('a refund whose answer is lost is verified, never paid twice (A-011)', () => {
  it('sends one POST with X-Refund-Idempotency, holds the capacity, and reconciliation books the one refund', async () => {
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 2, pay: payAtRazorpay });
    const refund = await approvedRefundOfOneUnit(paid);
    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: paid.orderId, status: 'CAPTURED' },
    });
    const before = fake.calls('POST', /\/refund$/).length;

    // Razorpay refunds it, and the answer never arrives.
    fake.inject({ method: 'POST', path: /\/refund$/ }, { kind: 'lost-after-commit' });
    await expect(refundService.execute(refund.id)).rejects.toMatchObject({
      code: 'REFUND_PENDING_VERIFICATION',
    });

    const sent = fake.calls('POST', /\/refund$/).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers['x-refund-idempotency']).toBe(refundIdempotencyKey(refund.id, 1));
    expect(sent[0]!.headers['x-refund-idempotency']).toMatch(/^[A-Za-z0-9_-]{10,}$/);
    expect(await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
      status: 'PENDING_VERIFICATION',
      capacityReserved: true,
      capacityConfirmed: false,
    });
    expect(await moneyOf(paid.orderId)).toEqual({
      refundedPaise: 0,
      refundReservedPaise: refund.amountPaise,
    });

    // Reading Razorpay back finds the refund it made and books it, once.
    await reconciliationService.verifyPendingRefunds();

    const atRazorpay = await fake.driver().fetchRefundsForPayment(payment.providerPaymentId!);
    expect(atRazorpay).toHaveLength(1);
    expect(await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
      status: 'PROCESSED',
      providerRefundId: atRazorpay[0]!.providerRefundId,
      capacityConfirmed: true,
    });
    expect(await moneyOf(paid.orderId)).toEqual({
      refundedPaise: refund.amountPaise,
      refundReservedPaise: 0,
    });
    fake.outbox.splice(0);
  });
});

/** Only the delivery, exactly as Razorpay makes it: the route stores the event and answers. */
function store(hook: FakeWebhook) {
  return request(app)
    .post('/api/v1/webhooks/razorpay')
    .set(hook.headers)
    .send(hook.body.toString('utf8'));
}

/** A delivery, then the clearwood-worker's next run, which processes it (A-033). */
async function deliver(hook: FakeWebhook) {
  const answer = await store(hook);
  await processWebhooks();
  return answer;
}

/** The stored event a delivery was answered about, as the worker left it. */
function eventOf(answer: request.Response) {
  return prisma.webhookEvent.findUniqueOrThrow({
    where: { id: (answer.body as { data: { eventId: string } }).data.eventId },
  });
}

function orderStatus(orderId: string) {
  return prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { status: true, paymentStatus: true },
  });
}

/** A placed order paid at the fake; its capture webhook, held back from delivery. */
async function capturedAtRazorpay() {
  const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
  fake.outbox.splice(0);
  const paid = fake.pay(placed.providerOrderId, 'captured');
  const captured = fake.outbox.splice(0).find((hook) => hook.event === 'payment.captured')!;
  return { placed, paid, captured };
}

describe('two captures in the same second are two events (A-012)', () => {
  it('confirms both orders, and records two redeliveries in one millisecond as two rows', async () => {
    const first = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    const second = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    const paidFirst = fake.pay(first.providerOrderId, 'captured');
    const paidSecond = fake.pay(second.providerOrderId, 'captured');
    fake.outbox.splice(0);

    // Razorpay's bodies carry no event id; these two share the event type and the second.
    const at = Math.floor(Date.now() / 1000);
    const captureOf = (providerPaymentId: string) =>
      fake.webhook(
        'payment.captured',
        { payment: fake.payment(providerPaymentId) },
        { createdAt: at },
      );
    const hookFirst = captureOf(paidFirst.providerPaymentId);
    const hookSecond = captureOf(paidSecond.providerPaymentId);

    for (const hook of [hookFirst, hookSecond]) {
      const answer = await deliver(hook);
      expect(answer.status).toBe(200);
      expect(answer.body.data.status).toBe('RECEIVED');
      expect(await eventOf(answer)).toMatchObject({ status: 'PROCESSED' });
    }
    expect(await orderStatus(first.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(await orderStatus(second.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });

    // Two redeliveries of the first, both inside one millisecond.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const answers = await Promise.all([deliver(hookFirst), deliver(hookFirst)]);
      expect(answers.map((answer) => answer.body.data.status)).toEqual(['DUPLICATE', 'DUPLICATE']);
    } finally {
      now.mockRestore();
    }
    expect(
      await prisma.webhookEvent.count({
        where: {
          providerEventId: { startsWith: `${hookFirst.eventId}:dup:` },
          status: 'DUPLICATE',
        },
      }),
    ).toBe(2);
  });
});

describe('a refund is booked only when Razorpay says processed (A-013)', () => {
  async function refundRow(id: string) {
    return prisma.refund.findUniqueOrThrow({ where: { id }, include: { items: true } });
  }

  it('waits while Razorpay says pending, books it on refund.processed, and ignores a late refund.created', async () => {
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 2, pay: payAtRazorpay });
    const refund = await approvedRefundOfOneUnit(paid);
    fake.outbox.splice(0);

    fake.refundStartsAs = 'pending';
    try {
      await refundService.execute(refund.id);
    } finally {
      fake.refundStartsAs = 'processed';
    }

    // Razorpay holds it; nothing is booked and the capacity stays reserved.
    const waiting = await refundRow(refund.id);
    expect(waiting).toMatchObject({
      status: 'PROCESSING',
      capacityReserved: true,
      capacityConfirmed: false,
      executionLockedAt: null,
    });
    expect(waiting.providerRefundId).toEqual(expect.any(String));
    expect(await moneyOf(paid.orderId)).toEqual({
      refundedPaise: 0,
      refundReservedPaise: refund.amountPaise,
    });
    const [created] = fake.outbox.splice(0);
    expect(created!.event).toBe('refund.created');

    // Razorpay finishes it: the event carries the refund AND its payment.
    fake.settleRefund(waiting.providerRefundId!, 'processed');
    const [processed] = fake.outbox.splice(0);
    expect(JSON.parse(processed!.body.toString('utf8')).contains).toEqual(['refund', 'payment']);
    expect(await eventOf(await deliver(processed!))).toMatchObject({
      status: 'PROCESSED',
      relatedEntityType: 'Refund',
    });

    expect(await refundRow(refund.id)).toMatchObject({
      status: 'PROCESSED',
      capacityConfirmed: true,
    });
    expect(await moneyOf(paid.orderId)).toEqual({
      refundedPaise: refund.amountPaise,
      refundReservedPaise: 0,
    });

    // The earlier refund.created, delivered late, moves nothing back.
    await deliver(created!);
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'PROCESSED',
      capacityConfirmed: true,
    });
  });

  it('un-books a refund Razorpay reports failed after it was booked, and lists it for staff', async () => {
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 2, pay: payAtRazorpay });
    const refund = await approvedRefundOfOneUnit(paid);
    await refundService.execute(refund.id);
    const booked = await refundRow(refund.id);
    expect(booked).toMatchObject({ status: 'PROCESSED', capacityConfirmed: true });
    expect((await moneyOf(paid.orderId)).refundedPaise).toBe(refund.amountPaise);
    fake.outbox.splice(0);

    fake.settleRefund(booked.providerRefundId!, 'failed');
    const [failed] = fake.outbox.splice(0);
    expect(failed!.event).toBe('refund.failed');
    expect(await eventOf(await deliver(failed!))).toMatchObject({
      status: 'PROCESSED',
      relatedEntityType: 'Refund',
    });

    expect(await refundRow(refund.id)).toMatchObject({
      status: 'FAILED',
      capacityConfirmed: false,
    });
    expect(await moneyOf(paid.orderId)).toEqual({ refundedPaise: 0, refundReservedPaise: 0 });
    expect(
      await prisma.orderItem.findUniqueOrThrow({
        where: { id: paid.itemId },
        select: { refundedQty: true, refundedAmountPaise: true },
      }),
    ).toEqual({ refundedQty: 0, refundedAmountPaise: 0 });

    const queue = await paymentAdminService.needsAttention(REFUND_READER);
    const listed = queue.refunds.find((entry) => entry.id === refund.id);
    expect(listed).toMatchObject({ status: 'FAILED', canRetry: true });
    expect(listed!.reason).toContain('put back');
  });
});

describe('a failed attempt fails only itself; the order stays payable (A-014)', () => {
  function paymentsOf(orderId: string) {
    return prisma.payment.findMany({
      where: { orderId },
      select: { providerPaymentId: true, status: true },
      orderBy: { attemptNumber: 'asc' },
    });
  }

  function holdsOf(orderId: string) {
    return prisma.stockReservation.findMany({ where: { orderId }, select: { status: true } });
  }

  it('confirms the order when a second attempt is captured after the first failed', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    fake.outbox.splice(0);

    const declined = fake.pay(placed.providerOrderId, 'failed');
    const paid = fake.pay(placed.providerOrderId, 'captured');
    const answers = await fake.deliver(deliver);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200]);

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(await paymentsOf(placed.orderId)).toEqual([
      { providerPaymentId: declined.providerPaymentId, status: 'FAILED' },
      { providerPaymentId: paid.providerPaymentId, status: 'CAPTURED' },
    ]);
    expect(await holdsOf(placed.orderId)).toEqual([{ status: 'CONSUMED' }]);
  });

  it('keeps the holds after a failure, and confirms when Razorpay captures that same payment late', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    fake.outbox.splice(0);

    const attempt = fake.pay(placed.providerOrderId, 'failed');
    await fake.deliver(deliver);
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });
    expect(await holdsOf(placed.orderId)).toEqual([{ status: 'RESERVED' }]);

    fake.lateCapture(attempt.providerPaymentId);
    await fake.deliver(deliver);

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(await paymentsOf(placed.orderId)).toEqual([
      { providerPaymentId: attempt.providerPaymentId, status: 'CAPTURED' },
    ]);
  });
});

describe('reconciliation asks Razorpay for every payment on an order before giving it up (A-015)', () => {
  /** The hold lapsed `ms` ago; a test cannot wait out the hold minutes. */
  function lapse(orderId: string, ms = 60_000) {
    return prisma.order.update({
      where: { id: orderId },
      data: { expiresAt: new Date(Date.now() - ms) },
    });
  }

  /** The next payment check is due now. */
  function dueNow(orderId: string) {
    return prisma.order.update({
      where: { id: orderId },
      data: { paymentCheckAt: new Date(Date.now() - 1_000) },
    });
  }

  function heldUnits(orderId: string) {
    return prisma.stockReservation.count({ where: { orderId, status: 'RESERVED' } });
  }

  function nextCheckOf(orderId: string) {
    return prisma.order
      .findUniqueOrThrow({ where: { id: orderId }, select: { paymentCheckAt: true } })
      .then((row) => row.paymentCheckAt);
  }

  it('creates every Razorpay order with its capture mode and window', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });

    expect(fake.captureSettingsOf(placed.providerOrderId)).toEqual({
      capture: 'automatic',
      capture_options: {
        automatic_expiry_period: DEFAULT_CAPTURE_WINDOW_MINUTES,
        manual_expiry_period: DEFAULT_CAPTURE_WINDOW_MINUTES,
        refund_speed: 'normal',
      },
    });
  });

  it('confirms an order Razorpay reports paid when no webhook and no verify named the payment', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    const paid = fake.pay(placed.providerOrderId, 'captured');
    fake.outbox.splice(0); // every webhook is lost
    await lapse(placed.orderId);

    const report = await reconciliationService.run();

    expect(report.confirmed).toBeGreaterThanOrEqual(1);
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(
      await prisma.payment.findFirstOrThrow({
        where: { orderId: placed.orderId, status: 'CAPTURED' },
      }),
    ).toMatchObject({ providerPaymentId: paid.providerPaymentId });
    expect(await heldUnits(placed.orderId)).toBe(0);
    expect(
      await prisma.inventoryLedger.count({
        where: { refType: 'ORDER', refId: placed.orderId, reason: 'ORDER_FULFILLED' },
      }),
    ).toBe(1);
  });

  it('keeps an order whose payment is authorised, with its hold, and confirms it once Razorpay captures', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    const attempt = fake.pay(placed.providerOrderId, 'authorized');
    fake.outbox.splice(0);
    await lapse(placed.orderId);

    const first = await reconciliationService.run();

    expect(first.waiting).toBeGreaterThanOrEqual(1);
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });
    expect(await heldUnits(placed.orderId)).toBe(1);
    expect(
      await prisma.payment.findFirstOrThrow({
        where: { providerPaymentId: attempt.providerPaymentId },
      }),
    ).toMatchObject({ status: 'AUTHORIZED' });
    // Asked about again later, not on every run.
    expect((await nextCheckOf(placed.orderId))!.getTime()).toBeGreaterThan(Date.now());

    fake.capturePayment(attempt.providerPaymentId);
    fake.outbox.splice(0);
    await dueNow(placed.orderId);
    await reconciliationService.run();

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
  });

  it('keeps an order whose attempt failed until that attempt can no longer be captured', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    const attempt = fake.pay(placed.providerOrderId, 'failed');
    await fake.deliver(deliver);
    await lapse(placed.orderId);

    await reconciliationService.run();

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });
    expect(await heldUnits(placed.orderId)).toBe(1);

    // Its capture window is over: Razorpay would refund a late authorisation now, not capture it.
    fake.age(attempt.providerPaymentId, DEFAULT_CAPTURE_WINDOW_MINUTES + 1);
    await dueNow(placed.orderId);
    const report = await reconciliationService.run();

    expect(report.expired).toBeGreaterThanOrEqual(1);
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'EXPIRED',
      paymentStatus: 'EXPIRED',
    });
    expect(await heldUnits(placed.orderId)).toBe(0);
  });

  it('gives an order up once Razorpay ends an authorisation nobody captured', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    const attempt = fake.pay(placed.providerOrderId, 'authorized');
    fake.outbox.splice(0);
    await lapse(placed.orderId);

    await reconciliationService.run();
    expect(await orderStatus(placed.orderId)).toMatchObject({ status: 'PENDING_PAYMENT' });

    fake.endAuthorization(attempt.providerPaymentId);
    await dueNow(placed.orderId);
    await reconciliationService.run();

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'EXPIRED',
      paymentStatus: 'EXPIRED',
    });
    expect(await heldUnits(placed.orderId)).toBe(0);
  });

  it('in MANUAL capture mode, captures an authorised payment once and then confirms', async () => {
    await paymentAdminService.updateSettings({ captureMode: 'MANUAL' });
    try {
      const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
      expect(fake.captureSettingsOf(placed.providerOrderId)).toEqual({
        capture: 'manual',
        capture_options: {
          manual_expiry_period: DEFAULT_CAPTURE_WINDOW_MINUTES,
          refund_speed: 'normal',
        },
      });
      const attempt = fake.pay(placed.providerOrderId, 'authorized');
      fake.outbox.splice(0);
      await lapse(placed.orderId);
      const before = fake.calls('POST', /\/capture$/).length;

      await reconciliationService.run();
      await reconciliationService.run();

      const captures = fake.calls('POST', /\/capture$/).slice(before);
      expect(captures.map((call) => call.path)).toEqual([
        `/v1/payments/${attempt.providerPaymentId}/capture`,
      ]);
      expect(captures[0]!.body).toMatchObject({ amount: placed.amountPaise });
      expect(await orderStatus(placed.orderId)).toEqual({
        status: 'CONFIRMED',
        paymentStatus: 'CAPTURED',
      });
    } finally {
      await paymentAdminService.updateSettings({ captureMode: 'AUTOMATIC' });
    }
  });

  it('asks about a waiting order once, then again only later, so the orders behind it are reached', async () => {
    const waiting = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    fake.pay(waiting.providerOrderId, 'failed');
    const paid = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    fake.pay(paid.providerOrderId, 'captured');
    fake.outbox.splice(0);
    // The waiting order lapsed first, so it is asked about before the paid one.
    await lapse(waiting.orderId, 120_000);
    await lapse(paid.orderId, 60_000);
    const askedAbout = (providerOrderId: string) =>
      fake.calls('GET', new RegExp(`/v1/orders/${providerOrderId}$`)).length;

    // One order per run, as a busy shop's bounded batch would reach them.
    for (let run = 0; run < 10; run += 1) {
      if ((await orderStatus(paid.orderId)).status === 'CONFIRMED') break;
      await reconciliationService.run({ limit: 1 });
    }

    expect(await orderStatus(paid.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(await orderStatus(waiting.orderId)).toMatchObject({ status: 'PENDING_PAYMENT' });
    expect(askedAbout(waiting.providerOrderId)).toBe(1);
  });
});

describe('Route transfers and reversals move only as Razorpay says (A-018, A-163)', () => {
  const TRANSFER_POSTS = /\/v1\/payments\/[^/]+\/transfers$/;
  const REVERSAL_POSTS = /\/v1\/transfers\/[^/]+\/reversals$/;

  function legsOf(orderId: string) {
    return prisma.paymentTransfer.findMany({
      where: { payment: { orderId } },
      orderBy: { createdAt: 'asc' },
    });
  }

  function reversalsOf(refundId: string) {
    return prisma.transferReversal.findMany({ where: { refundId }, orderBy: { createdAt: 'asc' } });
  }

  async function ledgerOf(orderId: string) {
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(orderId), {
      mustInclude: ['reversal_reservation_owned_'],
    });
  }

  /** Paid at the fake, with its transfers processed there and the webhooks delivered. */
  async function paidWithProcessedTransfers(qty = 2) {
    const paid = await placeAndPayOrder({ slug: SLUG, qty, pay: payAtRazorpay });
    fake.outbox.splice(0);
    fake.settleTransfers('processed');
    await fake.deliver(deliver);
    expect((await legsOf(paid.orderId)).map((leg) => leg.status)).toEqual(
      expect.arrayContaining(['PROCESSED']),
    );
    return paid;
  }

  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

  it('keeps a transfer Razorpay answers pending, leaves the refund share waiting on it, and takes it back once processed', async () => {
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 2, pay: payAtRazorpay });
    fake.outbox.splice(0);

    const legs = await legsOf(paid.orderId);
    expect(legs.length).toBeGreaterThan(1);
    for (const leg of legs) {
      expect(leg).toMatchObject({ status: 'PENDING', providerTransferId: expect.any(String) });
    }

    const refund = await approvedRefundOfOneUnit(paid);
    // Only this order's transfers: settling the fake settles every order's, and theirs too.
    const reversalsSent = () =>
      fake
        .calls('POST', REVERSAL_POSTS)
        .filter((call) => legs.some((leg) => call.path.includes(String(leg.providerTransferId))))
        .length;
    await refundService.execute(refund.id);

    // Razorpay can only reverse a processed transfer: nothing is sent, the shares wait.
    expect(reversalsSent()).toBe(0);
    const owed = await reversalsOf(refund.id);
    expect(owed.length).toBeGreaterThan(0);
    expect(owed.map((row) => row.status)).toEqual(owed.map(() => 'AWAITING_TRANSFER'));
    await ledgerOf(paid.orderId);

    fake.settleTransfers('processed');
    await fake.deliver(deliver);

    const taken = await reversalsOf(refund.id);
    expect(taken.map((row) => row.status)).toEqual(owed.map(() => 'PROCESSED'));
    expect(reversalsSent()).toBe(owed.length);
    const settled = await legsOf(paid.orderId);
    expect(sum(settled.map((leg) => leg.reversedPaise))).toBe(
      sum(owed.map((row) => row.amountPaise)),
    );
    expect(settled.map((leg) => leg.reversalReservedPaise)).toEqual(settled.map(() => 0));
    await ledgerOf(paid.orderId);
  });

  it('leaves a leg FAILED when a redelivered transfer.processed arrives after transfer.failed', async () => {
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 1, pay: payAtRazorpay });
    fake.outbox.splice(0);

    fake.settleTransfers('failed');
    const failedHooks = [...fake.outbox];
    await fake.deliver(deliver);
    const legs = await legsOf(paid.orderId);
    expect(legs.map((leg) => leg.status)).toEqual(legs.map(() => 'FAILED'));

    const entity = (
      JSON.parse(failedHooks[0]!.body.toString('utf8')) as {
        payload: { transfer: { entity: Record<string, unknown> } };
      }
    ).payload.transfer.entity;
    const late = fake.webhook('transfer.processed', {
      transfer: { ...entity, status: 'processed' },
    });
    expect((await deliver(late)).status).toBe(200);

    const leg = await prisma.paymentTransfer.findUniqueOrThrow({
      where: { providerTransferId: String(entity.id) },
    });
    expect(leg.status).toBe('FAILED');
  });

  it('reads a transfer request whose answer was lost back by its notes, and never sends it again', async () => {
    fake.inject({ method: 'POST', path: TRANSFER_POSTS }, { kind: 'lost-after-commit' });
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 1, pay: payAtRazorpay });
    fake.outbox.splice(0);

    const legs = await legsOf(paid.orderId);
    for (const leg of legs) {
      expect(leg).toMatchObject({ status: 'PENDING', providerTransferId: null });
      expect(leg.sentAt).not.toBeNull();
    }
    const posts = fake.calls('POST', TRANSFER_POSTS).length;

    // Razorpay processed them meanwhile, and their webhooks were lost; the answer is overdue.
    fake.settleTransfers('processed');
    fake.outbox.splice(0);
    await prisma.paymentTransfer.updateMany({
      where: { payment: { orderId: paid.orderId } },
      data: { sentAt: new Date(Date.now() - 11 * 60_000) },
    });
    await reconciliationService.run();

    const after = await legsOf(paid.orderId);
    for (const leg of after) {
      expect(leg).toMatchObject({ status: 'PROCESSED', providerTransferId: expect.any(String) });
    }
    expect(fake.calls('POST', TRANSFER_POSTS)).toHaveLength(posts);
    await ledgerOf(paid.orderId);
  });

  it('sends each failed leg once however many retries run at the same time', async () => {
    fake.inject(
      { method: 'POST', path: TRANSFER_POSTS },
      {
        kind: 'status',
        status: 400,
        body: razorpayShapes.error({ description: 'The linked account is not activated' }),
      },
    );
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 1, pay: payAtRazorpay });
    fake.outbox.splice(0);
    const legs = await legsOf(paid.orderId);
    for (const leg of legs) {
      expect(leg).toMatchObject({ status: 'FAILED', errorCode: 'TRANSFER_REQUEST_REJECTED' });
    }
    const before = fake.calls('POST', TRANSFER_POSTS).length;

    const results = await Promise.all([
      splitService.retryTransfers(paid.orderId),
      splitService.retryTransfers(paid.orderId),
    ]);

    const sent = fake
      .calls('POST', TRANSFER_POSTS)
      .slice(before)
      .flatMap((call) => (call.body?.transfers as { notes: { allocationId: string } }[]) ?? [])
      .map((transfer) => transfer.notes.allocationId);
    expect([...sent].sort()).toEqual(legs.map((leg) => leg.splitAllocationId).sort());
    expect(sum(results.map((result) => result.retried))).toBe(legs.length);
    for (const leg of await legsOf(paid.orderId)) {
      expect(leg).toMatchObject({ status: 'PENDING', attempt: 2 });
    }
  });

  it('gives a reversal Razorpay refuses its reservation back, so a later refund still executes', async () => {
    const paid = await paidWithProcessedTransfers();
    const legs = await legsOf(paid.orderId);
    const first = await approvedRefundOfOneUnit(paid);
    fake.inject(
      { method: 'POST', path: REVERSAL_POSTS },
      {
        kind: 'status',
        status: 400,
        body: razorpayShapes.error({ description: 'The linked account balance is too low' }),
      },
      legs.length,
    );
    await refundService.execute(first.id);

    const refused = await reversalsOf(first.id);
    expect(refused.map((row) => row.status)).toEqual(refused.map(() => 'FAILED'));
    const held = await legsOf(paid.orderId);
    expect(held.map((leg) => leg.reversalReservedPaise)).toEqual(held.map(() => 0));
    await ledgerOf(paid.orderId);

    const second = await approvedRefundOfOneUnit(paid);
    expect(await refundService.execute(second.id)).toMatchObject({ status: 'PROCESSED' });
    const taken = await reversalsOf(second.id);
    expect(taken.map((row) => row.status)).toEqual(taken.map(() => 'PROCESSED'));
    await ledgerOf(paid.orderId);
  });

  it('settles a reversal whose answer was lost by reading Razorpay back, never by sending it again', async () => {
    const paid = await paidWithProcessedTransfers();
    const legs = await legsOf(paid.orderId);
    const refund = await approvedRefundOfOneUnit(paid);
    fake.inject(
      { method: 'POST', path: REVERSAL_POSTS },
      { kind: 'lost-after-commit' },
      legs.length,
    );
    await refundService.execute(refund.id);

    const unanswered = await reversalsOf(refund.id);
    expect(unanswered.map((row) => row.status)).toEqual(
      unanswered.map(() => 'PENDING_VERIFICATION'),
    );
    await expect(refundService.retryReversal(unanswered[0]!.id)).rejects.toMatchObject({
      code: 'REVERSAL_NOT_RETRYABLE',
    });
    const posts = fake.calls('POST', REVERSAL_POSTS).length;

    await prisma.transferReversal.updateMany({
      where: { refundId: refund.id },
      data: { attemptedAt: new Date(Date.now() - 11 * 60_000) },
    });
    await reconciliationService.run();

    const read = await reversalsOf(refund.id);
    for (const row of read) {
      expect(row).toMatchObject({ status: 'PROCESSED', providerReversalId: expect.any(String) });
    }
    expect(fake.calls('POST', REVERSAL_POSTS)).toHaveLength(posts);
    await ledgerOf(paid.orderId);
  });

  it('a staff retry of a failed reversal reads Razorpay back first and records one it already made', async () => {
    const paid = await paidWithProcessedTransfers();
    const legs = await legsOf(paid.orderId);
    const refund = await approvedRefundOfOneUnit(paid);
    fake.inject(
      { method: 'POST', path: REVERSAL_POSTS },
      { kind: 'lost-after-commit' },
      legs.length,
    );
    await refundService.execute(refund.id);
    const [row] = await reversalsOf(refund.id);

    // Recorded FAILED although Razorpay made it (its answer was lost), its capacity released.
    await prisma.$transaction([
      prisma.transferReversal.update({ where: { id: row!.id }, data: { status: 'FAILED' } }),
      prisma.paymentTransfer.update({
        where: { id: row!.paymentTransferId },
        data: { reversalReservedPaise: { decrement: row!.amountPaise } },
      }),
    ]);
    const posts = fake.calls('POST', REVERSAL_POSTS).length;
    const reads = fake.calls('GET', REVERSAL_POSTS).length;

    const retried = await refundService.retryReversal(row!.id);

    expect(retried).toMatchObject({ status: 'PROCESSED', providerReversalId: expect.any(String) });
    expect(fake.calls('GET', REVERSAL_POSTS).length).toBeGreaterThan(reads);
    expect(fake.calls('POST', REVERSAL_POSTS)).toHaveLength(posts);
  });

  it('takes the partner shares back when a refund whose answer was lost is read back', async () => {
    const paid = await paidWithProcessedTransfers();
    const refund = await approvedRefundOfOneUnit(paid);
    fake.inject({ method: 'POST', path: /\/refund$/ }, { kind: 'lost-after-commit' });
    await expect(refundService.execute(refund.id)).rejects.toMatchObject({
      code: 'REFUND_PENDING_VERIFICATION',
    });
    const planned = await reversalsOf(refund.id);
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.map((row) => row.status)).toEqual(planned.map(() => 'PENDING'));

    await reconciliationService.verifyPendingRefunds();

    const taken = await reversalsOf(refund.id);
    expect(taken.map((row) => row.status)).toEqual(planned.map(() => 'PROCESSED'));
    await ledgerOf(paid.orderId);
  });
  it('never sends a leg the refunds took back in full before it went out', async () => {
    // Nothing reaches Razorpay: the legs stay intents.
    fake.inject({ method: 'POST', path: TRANSFER_POSTS }, { kind: 'reset-before-connect' }, 3);
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 1, pay: payAtRazorpay });
    fake.outbox.splice(0);
    const legs = await legsOf(paid.orderId);
    for (const leg of legs) expect(leg).toMatchObject({ status: 'PENDING', sentAt: null });

    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: paid.orderId, status: 'CAPTURED' },
    });
    const refund = await refundService.recordAmountRefund(paid.orderId, {
      paymentId: payment.id,
      amountPaise: paid.paidPaise,
      reason: 'CUSTOMER_REQUEST',
      note: null,
      requestedByType: 'ADMIN',
    });
    await refundService.approve(refund.id, ADMIN);
    await refundService.execute(refund.id);
    const posts = fake.calls('POST', TRANSFER_POSTS).length;

    await reconciliationService.run();

    expect(fake.calls('POST', TRANSFER_POSTS)).toHaveLength(posts);
    const after = await legsOf(paid.orderId);
    expect(after.map((leg) => leg.status)).toEqual(after.map(() => 'CANCELLED'));
    expect(after.map((leg) => leg.reversalReservedPaise)).toEqual(after.map(() => 0));
    const owed = await reversalsOf(refund.id);
    expect(owed.map((row) => row.status)).toEqual(owed.map(() => 'CANCELLED'));
    await ledgerOf(paid.orderId);
  });
});

describe('a payment never moves backwards (A-032)', () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => (resolve = done));
    return { promise, resolve };
  }

  it('keeps a payment CAPTURED when its authorisation is written after the capture', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    fake.outbox.splice(0);
    const paid = fake.pay(placed.providerOrderId, 'captured');
    const hooks = fake.outbox.splice(0);
    const authorized = hooks.find((hook) => hook.event === 'payment.authorized')!;
    const captured = hooks.find((hook) => hook.event === 'payment.captured')!;

    // The authorisation is read first, then held until the capture has been recorded.
    const read = deferred();
    const release = deferred();
    const attemptOf = webhookService.attemptOf.bind(webhookService);
    const spy = vi.spyOn(webhookService, 'attemptOf').mockImplementationOnce(async (entity) => {
      const row = await attemptOf(entity);
      read.resolve();
      await release.promise;
      return row;
    });

    try {
      // Both are stored; the race is between two processors of them (the worker and a replay).
      const authorizedEvent = (await store(authorized)).body.data.eventId as string;
      const capturedEvent = (await store(captured)).body.data.eventId as string;
      const slow = webhookService.processStored(authorizedEvent);
      await read.promise;
      expect(await webhookService.processStored(capturedEvent)).toMatchObject({
        status: 'PROCESSED',
      });
      release.resolve();
      expect(await slow).toMatchObject({ status: 'PROCESSED' });
    } finally {
      spy.mockRestore();
    }

    expect(
      await prisma.payment.findFirstOrThrow({
        where: { providerPaymentId: paid.providerPaymentId },
      }),
    ).toMatchObject({ status: 'CAPTURED' });
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
  });
});

describe('a webhook is stored and answered at once, then processed by the worker (A-033)', () => {
  const TRANSFER_POSTS = /\/v1\/payments\/[^/]+\/transfers$/;

  function eventRow(id: string) {
    return prisma.webhookEvent.findUniqueOrThrow({ where: { id } });
  }

  /** The event stored as a processor left it, without any delivery of ours. */
  function storedAs(hook: FakeWebhook, data: Record<string, unknown>) {
    return prisma.webhookEvent.create({
      data: {
        provider: 'RAZORPAY',
        providerEventId: hook.eventId,
        eventType: hook.event,
        signatureValid: true,
        payloadJson: hook.body.toString('utf8'),
        status: 'RECEIVED',
        ...data,
      },
    });
  }

  it('answers a capture whose transfer call takes 6 s within 1 s, and the worker confirms the order and sends it', async () => {
    const { placed, captured } = await capturedAtRazorpay();
    fake.inject({ method: 'POST', path: TRANSFER_POSTS }, { kind: 'delay', ms: 6_000 });
    const posts = fake.calls('POST', TRANSFER_POSTS).length;

    const started = Date.now();
    const answer = await store(captured);
    const took = Date.now() - started;

    expect(answer.status).toBe(200);
    expect(answer.body.data).toMatchObject({ status: 'RECEIVED', handled: false });
    expect(took).toBeLessThan(1_000);
    // Stored and answered; nobody was called and nothing moved yet.
    expect(fake.calls('POST', TRANSFER_POSTS)).toHaveLength(posts);
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });

    expect((await runJob(webhookProcessingJob, { force: true })).ran).toBe(true);

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(fake.calls('POST', TRANSFER_POSTS)).toHaveLength(posts + 1);
    expect(await eventRow(answer.body.data.eventId)).toMatchObject({
      status: 'PROCESSED',
      attempts: 1,
      processingLockedAt: null,
    });
  });

  it('takes over an event whose processor stopped an hour ago, once Razorpay delivers it again', async () => {
    const { placed, captured } = await capturedAtRazorpay();
    // Stored, and its processor died mid-way an hour ago: PROCESSING, its lock never released.
    const stuck = await storedAs(captured, {
      status: 'PROCESSING',
      attempts: 1,
      processingLockedAt: new Date(Date.now() - 60 * 60_000),
      receivedAt: new Date(Date.now() - 61 * 60_000),
    });

    const answer = await store(captured);
    expect(answer.status).toBe(200);
    expect(answer.body.data).toMatchObject({ status: 'DUPLICATE', eventId: stuck.id });

    await runJob(webhookProcessingJob, { force: true });

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(await eventRow(stuck.id)).toMatchObject({
      status: 'PROCESSED',
      attempts: 2,
      processingLockedAt: null,
    });
  });

  it('answers 503 when the event cannot be stored, or not in time, and processes the delivery Razorpay sends again once', async () => {
    const { placed, captured } = await capturedAtRazorpay();
    const rows = () => prisma.webhookEvent.count({ where: { providerEventId: captured.eventId } });

    // The insert fails: a 200 now would lose the event for good.
    const failing = vi
      .spyOn(webhookEventRepository, 'create')
      .mockRejectedValueOnce(new Error('Connection lost'));
    try {
      const refused = await store(captured);
      expect(refused.status).toBe(503);
      expect(refused.body.error).toMatchObject({ code: 'WEBHOOK_NOT_STORED' });
    } finally {
      failing.mockRestore();
    }
    expect(await rows()).toBe(0);

    // Razorpay delivers it again, and this time the insert outlasts the deadline.
    const create = webhookEventRepository.create.bind(webhookEventRepository);
    const slowInsert = async (data: Parameters<typeof create>[0]) => {
      await new Promise((resolve) => setTimeout(resolve, env.WEBHOOK_ACK_DEADLINE_MS + 300));
      return create(data);
    };
    const slow = vi
      .spyOn(webhookEventRepository, 'create')
      .mockImplementationOnce(slowInsert as unknown as typeof create);
    try {
      const late = await store(captured);
      expect(late.status).toBe(503);
      expect(late.body.error).toMatchObject({ code: 'WEBHOOK_NOT_STORED' });
    } finally {
      slow.mockRestore();
    }
    // The slow insert lands after all.
    await vi.waitFor(async () => expect(await rows()).toBe(1), { timeout: 3_000 });

    // The next delivery is a repeat of the stored event: answered 200, and it is processed once.
    const again = await store(captured);
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ status: 'DUPLICATE' });
    await processWebhooks();

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(
      await prisma.orderStatusHistory.count({
        where: { orderId: placed.orderId, toStatus: 'CONFIRMED' },
      }),
    ).toBe(1);
  });

  it('retries a failed event after its backoff, and processes it again when Razorpay redelivers it past the attempt limit', async () => {
    const { placed, captured } = await capturedAtRazorpay();
    const confirm = vi
      .spyOn(checkoutService, 'confirmPayment')
      .mockRejectedValue(new Error('Deadlock found when trying to get lock'));
    let id = '';
    try {
      id = (await store(captured)).body.data.eventId as string;
      await processWebhooks();
      const first = await eventRow(id);
      expect(first).toMatchObject({
        status: 'FAILED',
        attempts: 1,
        errorMessage: 'Deadlock found when trying to get lock',
      });
      // Not before its next attempt, a minute on.
      expect(first.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 50_000);
      await processWebhooks();
      expect((await eventRow(id)).attempts).toBe(1);

      // Then once each time its next attempt is due, waiting longer each time, until the limit.
      for (let attempt = 2; attempt <= env.WEBHOOK_MAX_ATTEMPTS; attempt += 1) {
        await prisma.webhookEvent.update({
          where: { id },
          data: { nextAttemptAt: new Date(Date.now() - 1_000) },
        });
        await processWebhooks();
        const row = await eventRow(id);
        expect(row.attempts).toBe(attempt);
        if (attempt === 2) {
          expect(row.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 3 * 60_000);
        }
      }
      const exhausted = await eventRow(id);
      expect(exhausted).toMatchObject({ status: 'FAILED', nextAttemptAt: null });
      await processWebhooks();
      expect((await eventRow(id)).attempts).toBe(env.WEBHOOK_MAX_ATTEMPTS);
    } finally {
      confirm.mockRestore();
    }
    expect(await orderStatus(placed.orderId)).toMatchObject({ status: 'PENDING_PAYMENT' });

    // Razorpay delivers it again: an event that never finished is processed, whatever its count.
    const again = await store(captured);
    expect(again.body.data).toMatchObject({ status: 'DUPLICATE', eventId: id });
    expect(again.body.data.message).toMatch(/queued/);
    await processWebhooks();

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(await eventRow(id)).toMatchObject({ status: 'PROCESSED', errorMessage: null });
  });

  it('gives up on an event whose processing stopped part-way on every attempt, and keeps it for staff', async () => {
    const { placed, captured } = await capturedAtRazorpay();
    const stuck = await storedAs(captured, {
      status: 'PROCESSING',
      attempts: env.WEBHOOK_MAX_ATTEMPTS,
      processingLockedAt: new Date(Date.now() - WEBHOOK_LEASE_MS - 60_000),
    });

    await processWebhooks();

    const row = await eventRow(stuck.id);
    expect(row).toMatchObject({ status: 'FAILED', processingLockedAt: null, nextAttemptAt: null });
    expect(row.errorMessage).toMatch(/stopped before it finished/);
    expect(await orderStatus(placed.orderId)).toMatchObject({ status: 'PENDING_PAYMENT' });

    // Staff replay it once the cause is fixed.
    expect(await webhookService.replay(stuck.id)).toMatchObject({ status: 'PROCESSED' });
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
  });

  it('lets a replay take an event only when no live processor holds it', async () => {
    const { placed, captured } = await capturedAtRazorpay();
    const eventId = (await store(captured)).body.data.eventId as string;
    // A processor is working on it right now.
    await prisma.webhookEvent.update({
      where: { id: eventId },
      data: { status: 'PROCESSING', processingLockedAt: new Date(), attempts: 1 },
    });

    await expect(webhookService.replay(eventId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'WEBHOOK_BUSY',
    });
    expect(await orderStatus(placed.orderId)).toMatchObject({ status: 'PENDING_PAYMENT' });

    // Its processor died: once the lease has run out, a replay takes it over.
    await prisma.webhookEvent.update({
      where: { id: eventId },
      data: { processingLockedAt: new Date(Date.now() - WEBHOOK_LEASE_MS - 1_000) },
    });
    expect(await webhookService.replay(eventId)).toMatchObject({
      status: 'PROCESSED',
      handled: true,
    });
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });

    // A row that only records a repeated delivery is not an event to replay.
    const duplicate = (await store(captured)).body.data.eventId as string;
    const repeat = await prisma.webhookEvent.findFirstOrThrow({
      where: { providerEventId: { startsWith: `${captured.eventId}:dup:` } },
    });
    expect(duplicate).toBe(eventId);
    await expect(webhookService.replay(repeat.id)).rejects.toMatchObject({
      code: 'WEBHOOK_IS_DUPLICATE',
    });
  });

  it('processes a delivery accepted after the replay window from what Razorpay says now', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    fake.outbox.splice(0);
    const attempt = fake.pay(placed.providerOrderId, 'failed');
    const failedHook = fake.outbox.splice(0).find((hook) => hook.event === 'payment.failed')!;
    // Razorpay captured that same payment later (a late UPI approval); those webhooks were lost.
    fake.lateCapture(attempt.providerPaymentId);
    fake.outbox.splice(0);

    // The failure, created two hours ago, reaches us only now.
    const createdAt = Math.floor(Date.now() / 1_000) - 2 * 60 * 60;
    const entity = (
      JSON.parse(failedHook.body.toString('utf8')) as {
        payload: { payment: { entity: Record<string, unknown> } };
      }
    ).payload.payment.entity;
    const late = fake.webhook('payment.failed', { payment: entity }, { createdAt });
    const reads = () =>
      fake.calls('GET', new RegExp(`/v1/payments/${attempt.providerPaymentId}$`)).length;
    const before = reads();

    const answer = await store(late);
    expect(answer.body.data).toMatchObject({ status: 'RECEIVED' });
    const stored = await eventOf(answer);
    expect(stored.readBackFirst).toBe(true);
    expect(stored.providerCreatedAt!.getTime()).toBe(createdAt * 1_000);

    await processWebhooks();

    // Razorpay was asked first, and what it says now was applied, not the stored failure.
    expect(reads()).toBeGreaterThan(before);
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    const processed = await eventOf(answer);
    expect(processed).toMatchObject({ status: 'PROCESSED', relatedEntityType: 'Order' });
  });
});

describe('verify confirms only what Razorpay says is captured (A-031)', () => {
  const PAYMENT_READ = (providerPaymentId: string) =>
    new RegExp(`/v1/payments/${providerPaymentId}$`);

  function attemptOf(providerPaymentId: string) {
    return prisma.payment.findFirstOrThrow({ where: { providerPaymentId } });
  }

  function heldUnits(orderId: string) {
    return prisma.stockReservation.count({ where: { orderId, status: 'RESERVED' } });
  }

  it('leaves an authorised payment AUTHORIZED with the order waiting, and confirms once Razorpay captures it', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    const completed = fake.pay(placed.providerOrderId, 'authorized');
    fake.outbox.splice(0);

    const answer = await placed.shopper.post('/checkout/verify', completed);

    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.data).toMatchObject({
      outcome: 'PAYMENT_PENDING',
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      refundPaise: null,
    });
    expect(fake.calls('GET', PAYMENT_READ(completed.providerPaymentId))).toHaveLength(1);
    expect(await attemptOf(completed.providerPaymentId)).toMatchObject({ status: 'AUTHORIZED' });
    expect(await heldUnits(placed.orderId)).toBe(1);

    // Razorpay captures it (AUTOMATIC) and its webhook confirms the order.
    fake.capturePayment(completed.providerPaymentId);
    await fake.deliver(deliver);
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });

    const again = await placed.shopper.post('/checkout/verify', completed);
    expect(again.body.data).toMatchObject({ outcome: 'CONFIRMED', alreadyConfirmed: true });
  });

  it('in MANUAL capture mode, the worker captures what verify found authorised, without waiting for the hold', async () => {
    await paymentAdminService.updateSettings({ captureMode: 'MANUAL' });
    try {
      const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
      const completed = fake.pay(placed.providerOrderId, 'authorized');
      fake.outbox.splice(0);

      const answer = await placed.shopper.post('/checkout/verify', completed);
      expect(answer.body.data).toMatchObject({ outcome: 'PAYMENT_PENDING' });
      const captures = fake.calls('POST', /\/capture$/).length;

      // The hold has not lapsed; verify asked the worker to look now.
      await reconciliationService.run();

      expect(
        fake
          .calls('POST', /\/capture$/)
          .slice(captures)
          .map((call) => call.path),
      ).toEqual([`/v1/payments/${completed.providerPaymentId}/capture`]);
      expect(await orderStatus(placed.orderId)).toEqual({
        status: 'CONFIRMED',
        paymentStatus: 'CAPTURED',
      });
    } finally {
      await paymentAdminService.updateSettings({ captureMode: 'AUTOMATIC' });
    }
  });

  it('answers pending, never a 5xx, when Razorpay cannot be asked, and the webhook confirms it later', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    const completed = fake.pay(placed.providerOrderId, 'captured');
    const hooks = fake.outbox.splice(0);
    fake.inject(
      { method: 'GET', path: PAYMENT_READ(completed.providerPaymentId) },
      { kind: 'status', status: 503 },
    );

    const answer = await placed.shopper.post('/checkout/verify', completed);

    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.data).toMatchObject({
      outcome: 'PAYMENT_PENDING',
      status: 'PENDING_PAYMENT',
    });
    expect(await heldUnits(placed.orderId)).toBe(1);

    fake.outbox.push(...hooks);
    await fake.deliver(deliver);
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    const again = await placed.shopper.post('/checkout/verify', completed);
    expect(again.body.data).toMatchObject({ outcome: 'CONFIRMED' });
  });

  it('tells the shopper a payment for an order closed first is being returned, and how much', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    // The shopper approves the payment only after the order was cancelled.
    await orderService.cancelForCustomer(null, placed.orderNumber, { reason: 'CUSTOMER_REQUEST' });
    const completed = fake.pay(placed.providerOrderId, 'captured');
    fake.outbox.splice(0);

    const answer = await placed.shopper.post('/checkout/verify', completed);

    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.data).toMatchObject({
      outcome: 'REFUND_REQUESTED',
      refundPaise: placed.amountPaise,
      status: 'CANCELLED',
      paymentStatus: 'CAPTURED',
    });
    // Asked again, the same answer and no second refund.
    const again = await placed.shopper.post('/checkout/verify', completed);
    expect(again.body.data).toMatchObject({ outcome: 'REFUND_REQUESTED' });
    expect(await prisma.refund.count({ where: { orderId: placed.orderId } })).toBe(1);
  });

  it('records a failed attempt and keeps the order payable', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    const completed = fake.pay(placed.providerOrderId, 'failed');
    fake.outbox.splice(0);

    const answer = await placed.shopper.post('/checkout/verify', completed);

    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body.data).toMatchObject({
      outcome: 'PAYMENT_FAILED',
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });
    expect(await attemptOf(completed.providerPaymentId)).toMatchObject({ status: 'FAILED' });
    expect(await heldUnits(placed.orderId)).toBe(1);
  });
});

describe('the ledger, reconciliation and the attention queue see every money failure (A-040, BC-40 – BC-42)', () => {
  const TRANSFER_POSTS = /\/v1\/payments\/[^/]+\/transfers$/;

  async function failingChecks(orderId: string): Promise<string[]> {
    const report = await ledgerIntegrityService.verifyOrder(orderId);
    return report.checks.filter((entry) => !entry.ok).map((entry) => entry.name);
  }

  function legsOf(orderId: string) {
    return prisma.paymentTransfer.findMany({ where: { payment: { orderId } } });
  }

  it('fails a check for each end state A-040 lists, and says what every check counts', async () => {
    const healthy = await placeAndPayOrder({ slug: SLUG, qty: 2, pay: payAtRazorpay });
    const sku = (await prisma.orderItem.findUniqueOrThrow({ where: { id: healthy.itemId } })).sku;
    const report = await ledgerIntegrityService.verifyOrder(healthy.orderId);
    expect(report.ok).toBe(true);
    for (const entry of report.checks) expect(['money', 'count']).toContain(entry.unit);
    const unitOf = (name: string) => report.checks.find((entry) => entry.name === name)?.unit;
    expect(unitOf('paid_equals_captured')).toBe('money');
    expect(unitOf('at_most_one_captured_payment')).toBe('count');
    expect(unitOf('payment_status_matches_order')).toBe('count');
    expect(unitOf(`refund_lines_match_${sku}`)).toBe('count');
    expect(unitOf(`refund_amounts_match_${sku}`)).toBe('money');

    // A-029 - a confirmation stopped between its writes: the payment captured, the order waiting.
    const stuck = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    await prisma.payment.updateMany({
      where: { orderId: stuck.orderId },
      data: { status: 'CAPTURED', capturedPaise: stuck.amountPaise },
    });
    expect(await failingChecks(stuck.orderId)).toEqual(
      expect.arrayContaining(['captured_payment_confirms_order', 'payment_status_matches_order']),
    );

    // A-032 - a confirmed order whose payment reads authorised again.
    const downgraded = await placeAndPayOrder({ slug: SLUG, qty: 1, pay: payAtRazorpay });
    await prisma.payment.updateMany({
      where: { orderId: downgraded.orderId, status: 'CAPTURED' },
      data: { status: 'AUTHORIZED' },
    });
    expect(await failingChecks(downgraded.orderId)).toContain('payment_status_matches_order');

    // A-027 - a placement that died, its DRAFT order still holding stock.
    const draft = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    await prisma.order.update({
      where: { id: draft.orderId },
      data: { status: 'DRAFT', createdAt: new Date(Date.now() - 10 * 60_000) },
    });
    expect(await failingChecks(draft.orderId)).toContain('draft_order_holds_no_stock');

    // A-017 - a booked refund whose line never counted it.
    const refund = await approvedRefundOfOneUnit(healthy);
    await refundService.execute(refund.id);
    fake.outbox.splice(0);
    expect(await failingChecks(healthy.orderId)).toEqual([]);
    await prisma.orderItem.update({
      where: { id: healthy.itemId },
      data: { refundedQty: 0, refundedAmountPaise: 0 },
    });
    expect(await failingChecks(healthy.orderId)).toEqual(
      expect.arrayContaining([`refund_lines_match_${sku}`, `refund_amounts_match_${sku}`]),
    );
    // Four orders, two paid through the fake Razorpay: well past 30 s when the whole suite runs.
  }, 90_000);

  it('finds money Razorpay captured for an order it had closed, and asks for it back once', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    // The shopper cancelled; their UPI approval went through later, and every webhook was lost.
    await orderService.cancelForCustomer(null, placed.orderNumber, { reason: 'CUSTOMER_REQUEST' });
    fake.pay(placed.providerOrderId, 'captured');
    fake.outbox.splice(0);

    const report = await reconciliationService.run();

    expect(report.closedChecked).toBeGreaterThanOrEqual(1);
    expect(report.refundsRequested).toBeGreaterThanOrEqual(1);
    expect(
      await prisma.order.findUniqueOrThrow({
        where: { id: placed.orderId },
        select: { status: true, paidPaise: true },
      }),
    ).toEqual({ status: 'CANCELLED', paidPaise: placed.amountPaise });
    const refunds = await prisma.refund.findMany({ where: { orderId: placed.orderId } });
    expect(refunds.map((row) => [row.amountPaise, row.status])).toEqual([
      [placed.amountPaise, 'REQUESTED'],
    ]);
    const queue = await paymentAdminService.needsAttention(REFUND_READER);
    expect(queue.refunds).toContainEqual(
      expect.objectContaining({
        kind: 'CAPTURE_ON_CLOSED_ORDER',
        orderId: placed.orderId,
        orderNumber: placed.orderNumber,
      }),
    );

    await reconciliationService.run();
    expect(await prisma.refund.count({ where: { orderId: placed.orderId } })).toBe(1);
  });

  it('has the worker make the transfers a captured payment never got, and finishes a run past a step that fails', async () => {
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 1, pay: payAtRazorpay });
    // Confirmed before A-029, its transfers never made: no legs, nothing due.
    await prisma.paymentTransfer.deleteMany({ where: { payment: { orderId: paid.orderId } } });
    await prisma.order.update({
      where: { id: paid.orderId },
      data: { confirmedPaymentId: null, followUpAt: null },
    });

    const legSweep = vi
      .spyOn(splitService, 'reconcileTransfers')
      .mockRejectedValueOnce(new Error('Lock wait timeout exceeded; try restarting transaction'));
    const reversals = vi.spyOn(refundService, 'verifyPendingReversals');
    let report: Awaited<ReturnType<typeof reconciliationService.run>>;
    try {
      report = await reconciliationService.run();
      expect(reversals).toHaveBeenCalled();
    } finally {
      legSweep.mockRestore();
      reversals.mockRestore();
    }

    expect(report.stepsFailed).toEqual(['transfer legs']);
    expect(report.capturedWithoutTransfers).toContain(paid.orderId);
    expect(report.transfersRepaired).toBeGreaterThanOrEqual(1);

    await processFollowUps();
    expect((await legsOf(paid.orderId)).length).toBeGreaterThan(0);
  });

  it('lists every failure for a person with its kind and its order, and a refund the order could not record at once', async () => {
    // A Route transfer Razorpay refused.
    fake.inject(
      { method: 'POST', path: TRANSFER_POSTS },
      {
        kind: 'status',
        status: 400,
        body: razorpayShapes.error({ description: 'The linked account is not activated' }),
      },
    );
    const refused = await placeAndPayOrder({ slug: SLUG, qty: 1, pay: payAtRazorpay });
    // One sent with no answer, never reported since.
    fake.inject({ method: 'POST', path: TRANSFER_POSTS }, { kind: 'lost-after-commit' });
    const silent = await placeAndPayOrder({ slug: SLUG, qty: 1, pay: payAtRazorpay });
    await prisma.paymentTransfer.updateMany({
      where: { payment: { orderId: silent.orderId } },
      data: { sentAt: new Date(Date.now() - 2 * 60 * 60_000) },
    });
    // A Razorpay event that failed on every attempt it had.
    const { placed, captured } = await capturedAtRazorpay();
    const event = await prisma.webhookEvent.create({
      data: {
        provider: 'RAZORPAY',
        providerEventId: captured.eventId,
        eventType: 'payment.captured',
        signatureValid: true,
        payloadJson: captured.body.toString('utf8'),
        status: 'FAILED',
        attempts: env.WEBHOOK_MAX_ATTEMPTS,
        errorMessage: 'Deadlock found when trying to get lock',
        relatedEntityType: 'Order',
        relatedEntityId: placed.orderId,
      },
    });
    // An order whose follow-up steps keep failing.
    await prisma.order.update({
      where: { id: silent.orderId },
      data: {
        followUpAt: new Date(Date.now() + 60 * 60_000),
        followUpAttempts: 3,
        followUpError: 'Deadlock found when trying to get lock',
      },
    });
    // A refund Razorpay processed that one of its lines cannot take (A-040: never only logged).
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 2, pay: payAtRazorpay });
    const refund = await approvedRefundOfOneUnit(paid);
    fake.refundStartsAs = 'pending';
    try {
      await refundService.execute(refund.id);
    } finally {
      fake.refundStartsAs = 'processed';
    }
    fake.outbox.splice(0);
    await prisma.orderItem.update({ where: { id: paid.itemId }, data: { refundedQty: 2 } });
    const waiting = await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });
    fake.settleRefund(waiting.providerRefundId!, 'processed');
    await fake.deliver(deliver);

    expect(await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
      status: 'PROCESSED',
      capacityConfirmed: false,
    });

    const queue = await paymentAdminService.needsAttention(REFUND_READER);

    expect(queue.transfers).toContainEqual(
      expect.objectContaining({
        kind: 'TRANSFER_FAILED',
        orderId: refused.orderId,
        orderNumber: refused.orderNumber,
        canRetry: true,
      }),
    );
    expect(queue.transfers).toContainEqual(
      expect.objectContaining({
        kind: 'TRANSFER_AMBIGUOUS',
        orderId: silent.orderId,
        canRetry: false,
      }),
    );
    expect(queue.webhooks).toContainEqual(
      expect.objectContaining({
        kind: 'WEBHOOK_FAILED',
        id: event.id,
        orderId: placed.orderId,
        orderNumber: placed.orderNumber,
        canRetry: true,
      }),
    );
    expect(queue.orders).toContainEqual(
      expect.objectContaining({
        kind: 'FOLLOW_UP_FAILING',
        orderId: silent.orderId,
        followUpAttempts: 3,
      }),
    );
    const unbooked = queue.refunds.find((entry) => entry.id === refund.id);
    expect(unbooked).toMatchObject({ kind: 'REFUND_NOT_BOOKED', orderId: paid.orderId });
    expect(unbooked!.reason).toContain('beyond what was ordered');

    const entries = [
      ...queue.refunds,
      ...queue.reversals,
      ...queue.stock,
      ...queue.transfers,
      ...queue.webhooks,
      ...queue.orders,
    ];
    expect(queue.total).toBe(entries.length);
    for (const entry of entries) {
      expect(PAYMENT_ATTENTION_KINDS).toContain(entry.kind);
      expect(entry.reason.length).toBeGreaterThan(0);
      if (entry.kind !== 'WEBHOOK_FAILED') expect(entry.orderId).toEqual(expect.any(String));
    }
  }, 90_000);
});

describe('a confirmation is one transaction, and what follows it runs in the worker (A-029)', () => {
  function legsOf(orderId: string) {
    return prisma.paymentTransfer.findMany({ where: { payment: { orderId } } });
  }

  function confirmationEmails(orderId: string) {
    return prisma.notificationLog.count({ where: { orderId, event: 'ORDER_CONFIRMED' } });
  }

  function confirmations(orderId: string) {
    return prisma.orderStatusHistory.count({ where: { orderId, toStatus: 'CONFIRMED' } });
  }

  it('leaves nothing half-done when a confirmation fails part-way, and its replay confirms the order once', async () => {
    const { placed, paid, captured } = await capturedAtRazorpay();

    // The confirmation fails after the payment's compare-and-set, before it finishes.
    const history = vi
      .spyOn(orderRepository, 'recordHistory')
      .mockRejectedValueOnce(new Error('Lock wait timeout exceeded; try restarting transaction'));
    try {
      await deliver(captured);
    } finally {
      history.mockRestore();
    }

    const event = await prisma.webhookEvent.findFirstOrThrow({
      where: { providerEventId: captured.eventId },
    });
    expect(event.status).toBe('FAILED');
    // All or nothing: the payment is not CAPTURED on our side either, so nothing is stuck.
    const attempt = await prisma.payment.findFirstOrThrow({
      where: { providerPaymentId: paid.providerPaymentId },
    });
    expect(attempt.status).not.toBe('CAPTURED');
    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });

    expect(await webhookService.replay(event.id)).toMatchObject({ status: 'PROCESSED' });

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(await confirmations(placed.orderId)).toBe(1);
    // The worker confirmed it, so what follows ran at once: the transfers and one email.
    expect((await legsOf(placed.orderId)).length).toBeGreaterThan(0);
    expect(await confirmationEmails(placed.orderId)).toBe(1);
    expect(
      await prisma.order.findUniqueOrThrow({
        where: { id: placed.orderId },
        select: { followUpAt: true, confirmedPaymentId: true },
      }),
    ).toEqual({ followUpAt: null, confirmedPaymentId: attempt.id });
  });

  it('confirms an order a crash left waiting with its payment captured, when the capture comes again', async () => {
    const { placed, paid, captured } = await capturedAtRazorpay();
    // What a confirmation that died between its writes left before A-029: the payment CAPTURED,
    // the order still waiting for it.
    const anchor = await prisma.payment.findFirstOrThrow({ where: { orderId: placed.orderId } });
    await prisma.payment.update({
      where: { id: anchor.id },
      data: {
        status: 'CAPTURED',
        providerPaymentId: paid.providerPaymentId,
        capturedPaise: placed.amountPaise,
        capturedAt: new Date(),
      },
    });

    await deliver(captured);

    expect(await orderStatus(placed.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
    });
    expect(
      await prisma.order.findUniqueOrThrow({
        where: { id: placed.orderId },
        select: { paidPaise: true, confirmedPaymentId: true },
      }),
    ).toEqual({ paidPaise: placed.amountPaise, confirmedPaymentId: anchor.id });
    expect(await confirmations(placed.orderId)).toBe(1);
    expect(await prisma.refund.count({ where: { orderId: placed.orderId } })).toBe(0);

    // A repeat now changes nothing.
    const repeat = fake.webhook('payment.captured', {
      payment: fake.payment(paid.providerPaymentId),
    });
    await deliver(repeat);
    expect(await confirmations(placed.orderId)).toBe(1);
    expect(await prisma.refund.count({ where: { orderId: placed.orderId } })).toBe(0);
  });

  it('answers verify without the transfers or the email, which the worker then runs once, and again after a failure', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    const completed = payAtRazorpay(placed.providerOrderId);
    fake.outbox.splice(0);
    const posts = fake.calls('POST', /\/v1\/payments\/[^/]+\/transfers$/).length;

    const verified = await placed.shopper.post('/checkout/verify', completed);
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.data).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'CAPTURED' });

    // Verify called Razorpay for nothing more and sent no mail; the holds became the sale.
    expect(fake.calls('POST', /\/v1\/payments\/[^/]+\/transfers$/)).toHaveLength(posts);
    expect(await legsOf(placed.orderId)).toEqual([]);
    expect(await confirmationEmails(placed.orderId)).toBe(0);
    expect(
      (await prisma.stockReservation.findMany({ where: { orderId: placed.orderId } })).map(
        (hold) => hold.status,
      ),
    ).toEqual(['CONSUMED']);
    const due = await prisma.order.findUniqueOrThrow({ where: { id: placed.orderId } });
    expect(due.followUpAt).not.toBeNull();
    expect(due.confirmedPaymentId).toEqual(expect.any(String));

    // The worker's first run fails part-way: the steps wait for their next attempt, with why.
    const transfers = vi
      .spyOn(splitService, 'createTransfers')
      .mockRejectedValueOnce(new Error('Deadlock found when trying to get lock'));
    try {
      await runJob(orderFollowUpJob, { force: true });
    } finally {
      transfers.mockRestore();
    }
    const waiting = await prisma.order.findUniqueOrThrow({ where: { id: placed.orderId } });
    expect(waiting).toMatchObject({
      followUpAttempts: 1,
      followUpError: 'Deadlock found when trying to get lock',
    });
    expect(waiting.followUpAt!.getTime()).toBeGreaterThan(Date.now() + 50_000);
    expect(await confirmationEmails(placed.orderId)).toBe(0);

    // Due again: every step runs; a further run repeats none of them.
    await prisma.order.update({
      where: { id: placed.orderId },
      data: { followUpAt: new Date(Date.now() - 1_000) },
    });
    await runJob(orderFollowUpJob, { force: true });
    await runJob(orderFollowUpJob, { force: true });

    expect(
      await prisma.order.findUniqueOrThrow({
        where: { id: placed.orderId },
        select: { followUpAt: true, followUpError: true },
      }),
    ).toEqual({ followUpAt: null, followUpError: null });
    const legs = await legsOf(placed.orderId);
    expect(legs.length).toBeGreaterThan(0);
    expect(fake.calls('POST', /\/v1\/payments\/[^/]+\/transfers$/)).toHaveLength(posts + 1);
    expect(await confirmationEmails(placed.orderId)).toBe(1);
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(placed.orderId));
  });
});

describe('a refund is verified, and booked, once however many runs overlap (A-034)', () => {
  const REFUND_READS = /\/v1\/payments\/[^/]+\/refunds/;

  /** A refund Razorpay holds as pending: executed, its capacity reserved, not booked. */
  async function refundPendingAtRazorpay(paid: { orderNumber: string; itemId: string }) {
    fake.refundStartsAs = 'pending';
    try {
      const refund = await approvedRefundOfOneUnit(paid);
      await refundService.execute(refund.id);
      return refund;
    } finally {
      fake.refundStartsAs = 'processed';
    }
  }

  it('lets one of two overlapping verifications ask Razorpay and book the refund', async () => {
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 2, pay: payAtRazorpay });
    const lost = await approvedRefundOfOneUnit(paid);
    fake.inject({ method: 'POST', path: /\/refund$/ }, { kind: 'lost-after-commit' });
    await expect(refundService.execute(lost.id)).rejects.toMatchObject({
      code: 'REFUND_PENDING_VERIFICATION',
    });
    const waiting = await refundPendingAtRazorpay(paid);
    expect(await moneyOf(paid.orderId)).toEqual({
      refundedPaise: 0,
      refundReservedPaise: lost.amountPaise + waiting.amountPaise,
    });
    const reads = fake.calls('GET', REFUND_READS).length;

    await Promise.all([
      reconciliationService.verifyPendingRefunds(),
      reconciliationService.verifyPendingRefunds(),
    ]);

    expect(fake.calls('GET', REFUND_READS)).toHaveLength(reads + 1);
    expect(await moneyOf(paid.orderId)).toEqual({
      refundedPaise: lost.amountPaise,
      refundReservedPaise: waiting.amountPaise,
    });
    expect(await prisma.refund.findUniqueOrThrow({ where: { id: lost.id } })).toMatchObject({
      status: 'PROCESSED',
      executionLockedAt: null,
    });
    fake.outbox.splice(0);
  });

  it('books a processed refund once when two settle it at the same moment', async () => {
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 2, pay: payAtRazorpay });
    const first = await refundPendingAtRazorpay(paid);
    const second = await refundPendingAtRazorpay(paid);

    // Razorpay processed the first; two settlements of it race to book it.
    expect(await refundRepository.advance(first.id, 'PROCESSED')).toBe(true);
    const order = (await orderRepository.findById(paid.orderId))!;
    await Promise.all([
      refundService.applyToOrder(order, first.id),
      refundService.applyToOrder(order, first.id),
    ]);

    expect(await moneyOf(paid.orderId)).toEqual({
      refundedPaise: first.amountPaise,
      refundReservedPaise: second.amountPaise,
    });
    fake.outbox.splice(0);
  });
});
