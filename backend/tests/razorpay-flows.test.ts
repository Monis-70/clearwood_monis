import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';

import { prisma } from '../src/config/prisma';
import { refundIdempotencyKey } from '../src/drivers/payment';
import { reconciliationService } from '../src/modules/orders/reconciliation.service';
import { paymentAdminService } from '../src/modules/payments/paymentAdmin.service';
import { refundService } from '../src/modules/payments/refund/refund.service';

import { placeAndPayOrder, placeOnlineOrder } from './helpers/paidOrder';
import { FakeRazorpay, routeContainerTo, type FakeWebhook } from './helpers/razorpayFake';
import { setStockForProduct } from './helpers/stock';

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

/** A delivery exactly as Razorpay makes it: the raw bytes, the signature and the event id. */
function deliver(hook: FakeWebhook) {
  return request(app)
    .post('/api/v1/webhooks/razorpay')
    .set(hook.headers)
    .send(hook.body.toString('utf8'));
}

function orderStatus(orderId: string) {
  return prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { status: true, paymentStatus: true },
  });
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
      expect(answer.body.data.status).toBe('PROCESSED');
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
    expect((await deliver(processed!)).body.data).toMatchObject({
      status: 'PROCESSED',
      handled: true,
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
    expect((await deliver(failed!)).body.data).toMatchObject({
      status: 'PROCESSED',
      handled: true,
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

    const queue = await paymentAdminService.needsAttention();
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
