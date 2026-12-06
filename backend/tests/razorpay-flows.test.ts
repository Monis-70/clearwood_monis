import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';
import { refundIdempotencyKey } from '../src/drivers/payment';
import { reconciliationService } from '../src/modules/orders/reconciliation.service';
import { refundService } from '../src/modules/payments/refund/refund.service';

import { placeAndPayOrder } from './helpers/paidOrder';
import { FakeRazorpay, routeContainerTo } from './helpers/razorpayFake';
import { setStockForProduct } from './helpers/stock';

/**
 * Phase 3 - money through the live Razorpay driver.
 *
 * The application's payment driver is pointed at a `RazorpayPaymentDriver` talking to the fake
 * Razorpay over real sockets (`routeContainerTo`), so checkout, refunds, webhooks and
 * reconciliation run the production driver's code against Razorpay's documented behaviour,
 * including the network failures the fake injects. Nothing reaches the internet.
 */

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
    expect(sent[0]!.headers['x-refund-idempotency']).toBe(refundIdempotencyKey(refund.id));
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
