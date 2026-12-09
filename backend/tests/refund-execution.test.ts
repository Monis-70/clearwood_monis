import type { OrderItem } from '@prisma/client';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { catalogOutbox } from '../src/events/catalogOutbox';
import { ledgerIntegrityService } from '../src/modules/orders/ledgerIntegrity.service';
import { orderService } from '../src/modules/orders/order.service';
import { reconciliationService } from '../src/modules/orders/reconciliation.service';
import {
  paymentAdminService,
  type AttentionViewer,
} from '../src/modules/payments/paymentAdmin.service';
import { refundService } from '../src/modules/payments/refund/refund.service';
import { refundRestock } from '../src/modules/payments/refund/refundRestock';
import { orderRepository } from '../src/repositories/order.repository';

import { expectNoInfrastructureFailures, runConcurrently } from './helpers/concurrency';
import { processFollowUps } from './helpers/followUps';
import { expectLedgerOk } from './helpers/ledger';
import { placeAndPayOrder } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * Prompt 9B — refund EXECUTION, the half 9A could only record.
 *
 * What these tests are actually guarding:
 *
 *  - a refund amount can never be supplied by a caller, only derived;
 *  - a provider failure leaves NOTHING applied — no stock, no reversal, no status change;
 *  - executing twice refunds once;
 *  - a partner's share comes back from the partner, to the paise;
 *  - restock is opt-in and goes through inventory.service, so it is ledgered.
 */

const app = createApp();
const API = '/api/v1';
const mock = paymentDriver as MockPaymentDriver;
/** A-020 - who reads the attention queue: staff who may read refunds. */
const REFUND_READER: AttentionViewer = { isSuperAdmin: false, permissions: ['order.refund.read'] };

const ADDRESS = {
  fullName: 'Refund Tester',
  phone: '919810000123',
  line1: '14 Residency Road',
  city: 'Bengaluru',
  state: 'Karnataka',
  stateCode: 'KA',
  pincode: '560025',
};

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

/** A guest shopper carrying its own cart cookie and CSRF token. */
class Shopper {
  private cookies = '';
  private csrf = '';

  private remember(response: request.Response): void {
    const jar = cookiesOf(response);
    if (jar.length === 0) return;

    this.cookies = jar.map((cookie) => cookie.split(';')[0]).join('; ');
    const token = jar
      .find((cookie) => cookie.startsWith('cw_csrf='))
      ?.split(';')[0]
      ?.split('=')[1];
    if (token) this.csrf = token;
  }

  async get(path: string): Promise<request.Response> {
    const response = await request(app).get(`${API}${path}`).set('Cookie', this.cookies);
    this.remember(response);
    return response;
  }

  async post(path: string, body: Record<string, unknown>): Promise<request.Response> {
    if (!this.csrf) await this.get('/cart');

    const response = await request(app)
      .post(`${API}${path}`)
      .set('Cookie', this.cookies)
      .set('x-csrf-token', this.csrf)
      .send(body);

    this.remember(response);
    return response;
  }
}

interface PaidOrder {
  orderId: string;
  orderNumber: string;
  amountPaise: number;
  itemId: string;
  itemQty: number;
}

/** Cart → checkout → pay, so the refund runs against a genuinely captured payment. */
async function placeAndPay(qty = 2): Promise<PaidOrder> {
  const shopper = new Shopper();

  const product = await prisma.product.findUniqueOrThrow({
    where: { slug: 'nilgiri-rocking-chair' },
    include: { variants: { where: { deletedAt: null }, take: 1 } },
  });

  await shopper.post('/cart/items', {
    productId: product.id,
    variantId: product.variants[0]?.id ?? null,
    qty,
  });

  const init = await shopper.post('/checkout/init', {
    contact: { email: 'refund.tester@example.com', phone: '919810000123' },
    shippingAddress: ADDRESS,
    sameAsShipping: true,
  });
  expect(init.status).toBe(201);

  const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
    paymentProvider: 'RAZORPAY',
  });
  expect(placed.status).toBe(201);

  const completed = mock.simulateCheckout(placed.body.data.providerOrderId);
  const verified = await shopper.post('/checkout/verify', completed);
  expect(verified.status).toBe(200);
  // The worker's next run: the Route transfers follow the confirmation (A-029).
  await processFollowUps();

  const order = await orderRepository.findByNumber(placed.body.data.orderNumber);
  expect(order?.paidPaise).toBeGreaterThan(0);

  return {
    orderId: order!.id,
    orderNumber: order!.orderNumber,
    amountPaise: order!.paidPaise,
    itemId: order!.items[0]!.id,
    itemQty: order!.items[0]!.qty,
  };
}

beforeAll(async () => {
  mock.setScenario('success');

  await setStockForProduct('nilgiri-rocking-chair', 500);
});

/* ------------------------------------------------------------------ preview */

describe('refund preview', () => {
  it('shows the line maths and the reversal plan without changing anything', async () => {
    const order = await placeAndPay();

    const preview = await refundService.preview(order.orderNumber, {
      lines: [{ orderItemId: order.itemId, qty: 1 }],
      reason: 'CUSTOMER_REQUEST',
      restock: false,
      reversalPolicy: 'PROPORTIONAL',
    });

    expect(preview.computation.totalPaise).toBeGreaterThan(0);
    expect(preview.computation.isFullRefund).toBe(false);
    expect(preview.canExecute).toBe(true);

    // The plan must always account for every paise of the refund.
    const planned = preview.reversalPlan.totalReversedPaise + preview.reversalPlan.shortfallPaise;
    expect(planned).toBe(preview.computation.totalPaise);

    const after = await orderRepository.findById(order.orderId);
    expect(after!.refundedPaise).toBe(0);
    expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(0);
  });

  it('refuses to preview more units than were bought', async () => {
    const order = await placeAndPay();

    await expect(
      refundService.preview(order.orderNumber, {
        lines: [{ orderItemId: order.itemId, qty: order.itemQty + 5 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      }),
    ).rejects.toThrow(/can still be refunded/);
  });
});

/* ---------------------------------------------------------------- execution */

describe('refund execution', () => {
  it('freezes the amount at request time and returns exactly that', async () => {
    const order = await placeAndPay();

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN', actorId: null },
    );

    expect(refund.status).toBe('REQUESTED');
    const frozen = refund.amountPaise;

    await refundService.approve(refund.id, { actorType: 'ADMIN' });
    const executed = await refundService.execute(refund.id);

    expect(executed!.amountPaise).toBe(frozen);
    expect(executed!.status).toBe('PROCESSED');
    expect(executed!.providerRefundId).toBeTruthy();

    const after = await orderRepository.findById(order.orderId);
    expect(after!.refundedPaise).toBe(frozen);
    // A-078 - the refund state is the payment's; the order keeps the status its parcels give it.
    expect(after).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'PARTIALLY_REFUNDED' });
  });

  it('a full refund closes the payment out, and the order keeps its status (A-078)', async () => {
    const order = await placeAndPay();

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: order.itemQty }],
        reason: 'CUSTOMER_REQUEST',
        includeShipping: true,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );

    await refundService.approve(refund.id, { actorType: 'ADMIN' });
    await refundService.execute(refund.id);

    const after = await orderRepository.findById(order.orderId);
    expect(after!.refundedPaise).toBe(after!.paidPaise);
    expect(after).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'REFUNDED' });
  });

  it('executing twice refunds once', async () => {
    const order = await placeAndPay();

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );

    await refundService.approve(refund.id, { actorType: 'ADMIN' });

    const first = await refundService.execute(refund.id);
    const second = await refundService.execute(refund.id);

    expect(second!.providerRefundId).toBe(first!.providerRefundId);

    const after = await orderRepository.findById(order.orderId);
    expect(after!.refundedPaise).toBe(refund.amountPaise);
  });

  it('two concurrent executions produce exactly one provider refund', async () => {
    const order = await placeAndPay();

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );

    await refundService.approve(refund.id, { actorType: 'ADMIN' });

    const results = await Promise.allSettled([
      refundService.execute(refund.id),
      refundService.execute(refund.id),
    ]);

    const succeeded = results.filter((result) => result.status === 'fulfilled');
    expect(succeeded.length).toBeGreaterThanOrEqual(1);

    const after = await orderRepository.findById(order.orderId);
    expect(after!.refundedPaise).toBe(refund.amountPaise);
  });

  it('applies NOTHING when the provider fails', async () => {
    const order = await placeAndPay();

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: true,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );

    await refundService.approve(refund.id, { actorType: 'ADMIN' });

    const variant = await prisma.orderItem.findUniqueOrThrow({ where: { id: order.itemId } });
    const stockBefore = variant.variantId
      ? (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.variantId } }))
          .stockQty
      : 0;

    mock.setScenario('refund-failure');

    await expect(refundService.execute(refund.id)).rejects.toThrow();

    mock.setScenario('success');

    const failed = await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });
    expect(failed.status).toBe('FAILED');
    expect(failed.providerRefundId).toBeNull();

    // The three things that must NOT have happened.
    const after = await orderRepository.findById(order.orderId);
    expect(after!.refundedPaise).toBe(0);
    expect(after!.status).not.toBe('PARTIALLY_REFUNDED');

    if (variant.variantId) {
      const stockAfter = (
        await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.variantId } })
      ).stockQty;
      expect(stockAfter).toBe(stockBefore);
    }

    // H3 records the INTENT before the provider call, so PENDING rows are expected and correct.
    // What must not exist is a reversal that actually moved money.
    expect(
      await prisma.transferReversal.count({
        where: { refundId: refund.id, status: 'PROCESSED' },
      }),
    ).toBe(0);
  });

  it('a failed refund can be retried and then succeeds', async () => {
    const order = await placeAndPay();

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );

    await refundService.approve(refund.id, { actorType: 'ADMIN' });

    mock.setScenario('refund-failure');
    await expect(refundService.execute(refund.id)).rejects.toThrow();

    mock.setScenario('success');
    const retried = await refundService.execute(refund.id);

    expect(retried!.status).toBe('PROCESSED');

    const after = await orderRepository.findById(order.orderId);
    expect(after!.refundedPaise).toBe(refund.amountPaise);
  });

  it('refuses to execute a refund that was never approved', async () => {
    const order = await placeAndPay();

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );

    await expect(refundService.execute(refund.id)).rejects.toThrow(/cannot be executed/);
  });

  it('cannot refund more than was paid, across several refunds', async () => {
    const order = await placeAndPay();

    const first = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: order.itemQty }],
        reason: 'CUSTOMER_REQUEST',
        includeShipping: true,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );

    await refundService.approve(first.id, { actorType: 'ADMIN' });
    await refundService.execute(first.id);

    // Everything is already back; a second refund has nothing left to give.
    await expect(
      refundService.request(
        order.orderNumber,
        {
          lines: [{ orderItemId: order.itemId, qty: 1 }],
          reason: 'CUSTOMER_REQUEST',
          restock: false,
          reversalPolicy: 'PROPORTIONAL',
        },
        { actorType: 'ADMIN' },
      ),
    ).rejects.toThrow();
  });
});

/* ------------------------------------------------------------------ restock */

describe('a unit is refunded once, however many refunds ask for it (A-017)', () => {
  const ADMIN = { actorType: 'ADMIN' as const };
  const STOOL = 'mahseer-counter-stool';

  beforeAll(async () => {
    await setStockForProduct(STOOL, 500);
  });

  /** Line A, a ₹7,499 stool, and line B, a ₹18,999 chair: one unit each, paid online. */
  async function twoLineOrder() {
    const shopper = new Shopper();

    for (const slug of [STOOL, 'nilgiri-rocking-chair']) {
      const product = await prisma.product.findUniqueOrThrow({
        where: { slug },
        include: { variants: { where: { deletedAt: null }, take: 1 } },
      });
      const added = await shopper.post('/cart/items', {
        productId: product.id,
        variantId: product.variants[0]?.id ?? null,
        qty: 1,
      });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
    }

    const init = await shopper.post('/checkout/init', {
      contact: { email: 'a017.refunds@example.com', phone: '919810000123' },
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);

    const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'RAZORPAY',
    });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const verified = await shopper.post(
      '/checkout/verify',
      mock.simulateCheckout(placed.body.data.providerOrderId),
    );
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);

    const order = (await orderRepository.findByNumber(placed.body.data.orderNumber))!;
    const stoolProduct = await prisma.product.findUniqueOrThrow({ where: { slug: STOOL } });
    const stool = order.items.find((item) => item.productId === stoolProduct.id)!;
    expect(order.items).toHaveLength(2);
    // G1: the order total covers the stool twice, so only the line rule can stop a double refund.
    expect(order.paidPaise).toBeGreaterThan(2 * stool.lineTotalPaise);

    return { orderNumber: order.orderNumber, stool };
  }

  const refundOneStool = (orderNumber: string, orderItemId: string) =>
    refundService.request(
      orderNumber,
      {
        lines: [{ orderItemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        includeShipping: false,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      ADMIN,
    );

  const refundedFor = async (orderItemId: string) =>
    (
      await prisma.refundItem.aggregate({
        where: { orderItemId, refund: { status: 'PROCESSED' } },
        _sum: { amountPaise: true },
      })
    )._sum.amountPaise ?? 0;

  it('refuses a second refund of a unit an unexecuted refund already claims', async () => {
    const { orderNumber, stool } = await twoLineOrder();

    // Only requested: no money has moved yet, but the unit is spoken for.
    const first = await refundOneStool(orderNumber, stool.id);
    await expect(refundOneStool(orderNumber, stool.id)).rejects.toMatchObject({
      statusCode: 422,
      code: 'REFUND_CALCULATION_INVALID',
    });

    await refundService.approve(first.id, ADMIN);
    await refundService.execute(first.id);
    // Once: what the one refund of the whole line returned (its goods and their tax, A-036).
    expect(first.items[0]!.amountPaise).toBeGreaterThan(0);
    expect(await refundedFor(stool.id)).toBe(first.items[0]!.amountPaise);
  });

  it('lets exactly one of several simultaneous requests claim the unit', async () => {
    const { orderNumber, stool } = await twoLineOrder();

    const result = await runConcurrently(4, () => refundOneStool(orderNumber, stool.id));

    expectNoInfrastructureFailures(result);
    expect(result.ok).toBe(1);
    expect(result.reasons).toEqual(['AppError REFUND_CALCULATION_INVALID']);
    expect(await prisma.refund.count({ where: { order: { orderNumber } } })).toBe(1);
  });

  it('checks the lines again before the provider call when a failed refund is retried', async () => {
    const { orderNumber, stool } = await twoLineOrder();

    const first = await refundOneStool(orderNumber, stool.id);
    await refundService.approve(first.id, ADMIN);
    mock.setScenario('refund-failure');
    try {
      await expect(refundService.execute(first.id)).rejects.toThrow();
    } finally {
      mock.setScenario('success');
    }

    // FAILED gave its claim back, so another refund may take the unit...
    const second = await refundOneStool(orderNumber, stool.id);
    await refundService.approve(second.id, ADMIN);
    await refundService.execute(second.id);

    // ...and the first, retried, must not pay for it again.
    await expect(refundService.execute(first.id)).rejects.toMatchObject({
      statusCode: 409,
      code: 'REFUND_LINE_EXCEEDED',
    });
    expect(await refundedFor(stool.id)).toBe(second.items[0]!.amountPaise);
  });
});

describe('refunds waiting to execute claim their tax, delivery and rounding (A-036, A-075)', () => {
  const ADMIN = { actorType: 'ADMIN' as const };
  const STOOL = 'mahseer-counter-stool';

  beforeAll(async () => {
    await setStockForProduct(STOOL, 500);
  });

  const refundUnits = (
    orderNumber: string,
    orderItemId: string,
    qty: number,
    includeShipping: boolean,
  ) =>
    refundService.request(
      orderNumber,
      {
        lines: [{ orderItemId, qty }],
        reason: 'CUSTOMER_REQUEST',
        includeShipping,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      ADMIN,
    );

  const execute = async (refundId: string) => {
    await refundService.approve(refundId, ADMIN);
    await refundService.execute(refundId);
  };

  it('gives each head of tax back exactly once when three waiting unit refunds run out of order', async () => {
    // Three stools below the free-delivery threshold: the line's tax includes the delivery's.
    const paid = await placeAndPayOrder({ qty: 3, slug: STOOL });
    const order = await prisma.order.findUniqueOrThrow({ where: { id: paid.orderId } });
    expect(order.shippingPaise).toBeGreaterThan(0);

    const units = [];
    for (let unit = 0; unit < 3; unit += 1) {
      units.push(await refundUnits(paid.orderNumber, paid.itemId, 1, false));
    }
    for (const index of [2, 0, 1]) await execute(units[index]!.id);

    // With every unit back, only the delivery and its tax are left: refunded once, with no line.
    const delivery = await refundService.request(
      paid.orderNumber,
      {
        lines: [],
        reason: 'CUSTOMER_REQUEST',
        includeShipping: true,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      ADMIN,
    );
    expect(delivery.items).toEqual([]);
    expect(delivery.shippingPaise).toBe(order.shippingPaise);
    await execute(delivery.id);

    const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: paid.itemId } });
    const after = await prisma.order.findUniqueOrThrow({ where: { id: paid.orderId } });
    const refunds = await prisma.refund.findMany({
      where: { orderId: paid.orderId },
      include: { items: true },
    });
    const sum = (pick: (refund: (typeof refunds)[number]) => number) =>
      refunds.reduce((total, refund) => total + pick(refund), 0);

    expect(after.refundedPaise).toBe(order.paidPaise);
    expect(line.refundedQty).toBe(3);
    // Head by head, the goods' tax and the delivery's together are exactly what was charged.
    for (const head of ['cgstPaise', 'sgstPaise', 'igstPaise'] as const) {
      const shippingHead = `shipping${head[0]!.toUpperCase()}${head.slice(1)}` as
        'shippingCgstPaise' | 'shippingSgstPaise' | 'shippingIgstPaise';
      expect(
        sum((refund) => refund.items.reduce((total, item) => total + item[head], 0)) +
          sum((refund) => refund[shippingHead]),
        head,
      ).toBe(order[head]);
    }
    expect(line.refundedIgstPaise + line.refundedCgstPaise + line.refundedSgstPaise).toBe(
      sum((refund) => refund.items.reduce((total, item) => total + item.taxPaise, 0)),
    );
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(paid.orderId), {
      mustInclude: [
        'refund_tax_heads_match_',
        'refunded_igst_within_invoice',
        'refund_parts_sum_to_amount_',
      ],
    });
  });

  it('a cancellation after an earlier delivery refund gives back the rest, and the delivery once', async () => {
    const paid = await placeAndPayOrder({ qty: 3, slug: STOOL });
    const order = await prisma.order.findUniqueOrThrow({ where: { id: paid.orderId } });
    expect(order.shippingPaise).toBeGreaterThan(0);

    // One unit and the delivery, refunded early and still waiting when the order is cancelled.
    const early = await refundUnits(paid.orderNumber, paid.itemId, 1, true);
    expect(early.shippingPaise).toBe(order.shippingPaise);

    await orderService.cancelForCustomer(null, paid.orderNumber, { reason: 'CUSTOMER_REQUEST' });
    const cancellation = await prisma.refund.findUniqueOrThrow({
      where: { clientReference: `${paid.orderNumber}/CANCEL/REFUND` },
      include: { items: true },
    });

    // The two units left and the rounding: never the delivery again, never more than was paid.
    expect(cancellation.items).toEqual([
      expect.objectContaining({ orderItemId: paid.itemId, qty: 2 }),
    ]);
    expect(cancellation.shippingPaise).toBe(0);
    expect(cancellation.roundingPaise).toBe(order.roundingPaise);
    expect(early.amountPaise + cancellation.amountPaise).toBe(order.paidPaise);

    await execute(cancellation.id);
    await execute(early.id);

    const after = await prisma.order.findUniqueOrThrow({ where: { id: paid.orderId } });
    expect(after.refundedPaise).toBe(order.paidPaise);
    expect(after.refundedShippingPaise).toBe(order.shippingPaise);
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(paid.orderId), {
      mustInclude: ['refund_shipping_matches_order', 'refund_rounding_matches_order'],
    });
  });
});

/* ------------------------------------------------------------------ restock */

describe('refund restock', () => {
  it('does not touch stock unless restock was asked for', async () => {
    const order = await placeAndPay();
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: order.itemId } });
    if (!item.variantId) return;

    const before = (
      await prisma.productVariant.findUniqueOrThrow({ where: { id: item.variantId } })
    ).stockQty;

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );

    await refundService.approve(refund.id, { actorType: 'ADMIN' });
    await refundService.execute(refund.id);

    const after = (await prisma.productVariant.findUniqueOrThrow({ where: { id: item.variantId } }))
      .stockQty;

    expect(after).toBe(before);
  });

  it('restocks through inventory.service, leaving a ledger entry', async () => {
    const order = await placeAndPay();
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: order.itemId } });
    if (!item.variantId) return;

    const before = (
      await prisma.productVariant.findUniqueOrThrow({ where: { id: item.variantId } })
    ).stockQty;

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'DAMAGED',
        restock: true,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );

    await refundService.approve(refund.id, { actorType: 'ADMIN' });
    await refundService.execute(refund.id);

    const after = (await prisma.productVariant.findUniqueOrThrow({ where: { id: item.variantId } }))
      .stockQty;
    expect(after).toBe(before + 1);

    // The point of routing through inventory.service: the movement is auditable.
    const ledger = await prisma.inventoryLedger.findFirst({
      where: { refType: 'Refund', refId: refund.id },
    });
    expect(ledger).not.toBeNull();
    expect(ledger!.delta).toBe(1);
  });

  it('restocking is not repeated when execute is called again', async () => {
    const order = await placeAndPay();
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: order.itemId } });
    if (!item.variantId) return;

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: true,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );

    await refundService.approve(refund.id, { actorType: 'ADMIN' });
    await refundService.execute(refund.id);

    const afterFirst = (
      await prisma.productVariant.findUniqueOrThrow({ where: { id: item.variantId } })
    ).stockQty;

    await refundService.execute(refund.id);

    const afterSecond = (
      await prisma.productVariant.findUniqueOrThrow({ where: { id: item.variantId } })
    ).stockQty;

    expect(afterSecond).toBe(afterFirst);
  });

  /** A paid order of one rocking chair and one bench: two lines, each with its own stock. */
  async function placeAndPayTwoLines() {
    const shopper = new Shopper();
    for (const slug of ['nilgiri-rocking-chair', 'konark-storage-bench']) {
      const product = await prisma.product.findUniqueOrThrow({
        where: { slug },
        include: { variants: { where: { deletedAt: null }, take: 1 } },
      });
      await shopper.post('/cart/items', {
        productId: product.id,
        variantId: product.variants[0]!.id,
        qty: 1,
      });
    }
    const init = await shopper.post('/checkout/init', {
      contact: { email: 'refund.tester@example.com', phone: '919810000123' },
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });
    expect(init.status).toBe(201);
    const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'RAZORPAY',
    });
    expect(placed.status).toBe(201);
    const verified = await shopper.post(
      '/checkout/verify',
      mock.simulateCheckout(placed.body.data.providerOrderId),
    );
    expect(verified.status).toBe(200);
    await processFollowUps();

    const order = (await orderRepository.findByNumber(placed.body.data.orderNumber))!;
    expect(order.items).toHaveLength(2);
    return order;
  }

  it('leaves a partly restocked refund unrestocked, on the attention queue, until it is finished (A-165)', async () => {
    await setStockForProduct('konark-storage-bench', 500);
    const order = await placeAndPayTwoLines();
    const [chair, bench] = order.items as [OrderItem, OrderItem];
    const stockOf = async (variantId: string | null) =>
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId! } })).stockQty;
    const chairBefore = await stockOf(chair.variantId);
    const benchBefore = await stockOf(bench.variantId);

    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [
          { orderItemId: chair.id, qty: 1 },
          { orderItemId: bench.id, qty: 1 },
        ],
        reason: 'DAMAGED',
        restock: true,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'ADMIN' },
    );
    await refundService.approve(refund.id, { actorType: 'ADMIN' });

    // The bench's stock change fails; the chair's goes through.
    const real = catalogOutbox.inventory.bind(catalogOutbox);
    const failing = vi
      .spyOn(catalogOutbox, 'inventory')
      .mockImplementation(async (tx, productId, variantId) => {
        if (variantId === bench.variantId) throw new Error('the bench could not be restocked');
        return real(tx, productId, variantId);
      });
    await refundService.execute(refund.id);
    failing.mockRestore();

    const executed = await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });
    expect(executed.status).toBe('PROCESSED');
    expect(executed.restockedAt, 'not every unit went back').toBeNull();
    expect([await stockOf(chair.variantId), await stockOf(bench.variantId)]).toEqual([
      chairBefore + 1,
      benchBefore,
    ]);

    // Staff see it on the attention queue, and on the order's refund, as partly restocked.
    const queue = await paymentAdminService.needsAttention(REFUND_READER);
    const entry = queue.refunds.find((candidate) => candidate.id === refund.id);
    expect(entry).toMatchObject({
      kind: 'REFUND_NOT_RESTOCKED',
      orderNumber: order.orderNumber,
      restock: { units: 2, restockedUnits: 1, restockedAt: null, incomplete: true },
      canRetry: false,
    });
    const detail = await orderService.detailForAdmin(order.id);
    expect(detail.refunds.find((row) => row.id === refund.id)?.restock).toEqual({
      units: 2,
      restockedUnits: 1,
      restockedAt: null,
      incomplete: true,
    });

    // Reconciliation finishes it: the bench goes back once, the chair is not touched again.
    await reconciliationService.run({ limit: 50 });
    expect([await stockOf(chair.variantId), await stockOf(bench.variantId)]).toEqual([
      chairBefore + 1,
      benchBefore + 1,
    ]);
    expect(
      (await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).restockedAt,
    ).not.toBeNull();
    expect(
      (await paymentAdminService.needsAttention(REFUND_READER)).refunds.some(
        (candidate) => candidate.id === refund.id,
      ),
    ).toBe(false);
  });

  it('counts every unit of a refund marked restocked as back, whichever release marked it (A-165)', () => {
    // The release before A-165 set restockedAt without counting units per line: a refund it
    // restocks while this one rolls out has every unit back and 0 recorded on each line.
    expect(
      refundRestock({
        status: 'PROCESSED',
        capacityConfirmed: true,
        restockRequested: true,
        restockedAt: new Date('2026-12-09T10:00:00.000Z'),
        items: [
          { qty: 2, restockedQty: 0, hasStock: true },
          { qty: 1, restockedQty: 0, hasStock: false },
        ],
      }),
    ).toEqual({
      units: 2,
      restockedUnits: 2,
      restockedAt: '2026-12-09T10:00:00.000Z',
      incomplete: false,
    });
  });
});
