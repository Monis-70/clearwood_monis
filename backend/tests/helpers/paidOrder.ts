import request from 'supertest';

import { createApp } from '../../src/app';
import { prisma } from '../../src/config/prisma';
import { payment as paymentDriver } from '../../src/container';
import type { MockPaymentDriver } from '../../src/drivers/payment';
import { orderRepository } from '../../src/repositories/order.repository';

import { processFollowUps } from './followUps';

/** Cart to captured payment, the way a real shopper gets there. Shared by the refund test files. */

const app = createApp();
const API = '/api/v1';
const mock = paymentDriver as MockPaymentDriver;

const DEFAULT_ADDRESS = {
  fullName: 'Fixture Buyer',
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

/** A guest browser that carries its signed cart cookie and CSRF token forward by hand. */
export class Shopper {
  private cookies = '';
  private csrf = '';
  /** Sent with every request, as a browser sends its own User-Agent and Referer. */
  private readonly headers: Record<string, string>;

  constructor(headers: Record<string, string> = {}) {
    this.headers = headers;
  }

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
    const response = await request(app)
      .get(`${API}${path}`)
      .set(this.headers)
      .set('Cookie', this.cookies);
    this.remember(response);
    return response;
  }

  async post(path: string, body: Record<string, unknown>): Promise<request.Response> {
    if (!this.csrf) await this.get('/cart');

    const response = await request(app)
      .post(`${API}${path}`)
      .set(this.headers)
      .set('Cookie', this.cookies)
      .set('x-csrf-token', this.csrf)
      .send(body);

    this.remember(response);
    return response;
  }
}

export interface PaidOrderFixture {
  orderId: string;
  orderNumber: string;
  paidPaise: number;
  itemId: string;
  itemQty: number;
}

/**
 * Approved refunds recorded the way the cancel path records one: an amount and no lines.
 *
 * `refundService.request` refuses an over-claim up front since A-017, by units and by money, so
 * this is how an over-claim can still reach execution, where the capacity reservation has to hold
 * on its own.
 */
export async function recordAmountOnlyRefunds(
  order: { orderId: string; orderNumber: string },
  count: number,
  amountPaise: number,
): Promise<{ id: string }[]> {
  const captured = await prisma.payment.findFirstOrThrow({
    where: { orderId: order.orderId, status: 'CAPTURED' },
  });

  const refunds: { id: string }[] = [];
  for (let index = 1; index <= count; index += 1) {
    const reference = `${order.orderNumber}/X${String(index).padStart(2, '0')}`;
    refunds.push(
      await prisma.refund.create({
        data: {
          orderId: order.orderId,
          paymentId: captured.id,
          refundNumber: reference,
          clientReference: reference,
          amountPaise,
          status: 'APPROVED',
          approvedAt: new Date(),
          reason: 'CUSTOMER_REQUEST',
          requestedByType: 'ADMIN',
          restockRequested: false,
        },
      }),
    );
  }

  return refunds;
}

/** What the checkout widget hands back after the shopper pays a provider order. */
export type PayProviderOrder = (providerOrderId: string) => {
  providerOrderId: string;
  providerPaymentId: string;
  signature: string;
};

export interface PlacedOnlineOrder {
  shopper: Shopper;
  orderId: string;
  orderNumber: string;
  providerOrderId: string;
  amountPaise: number;
}

/** Cart to a placed, unpaid online order, the way a shopper gets there. */
export async function placeOnlineOrder(
  options: {
    qty?: number;
    slug?: string;
    address?: Partial<typeof DEFAULT_ADDRESS>;
    /** The browser's own headers, sent with every request (A-023). */
    headers?: Record<string, string>;
  } = {},
): Promise<PlacedOnlineOrder> {
  const shopper = new Shopper(options.headers);
  const slug = options.slug ?? 'nilgiri-rocking-chair';

  const product = await prisma.product.findUniqueOrThrow({
    where: { slug },
    include: { variants: { where: { deletedAt: null }, take: 1 } },
  });

  await shopper.post('/cart/items', {
    productId: product.id,
    variantId: product.variants[0]?.id ?? null,
    qty: options.qty ?? 2,
  });

  const init = await shopper.post('/checkout/init', {
    contact: { email: 'fixture.buyer@example.com', phone: DEFAULT_ADDRESS.phone },
    shippingAddress: { ...DEFAULT_ADDRESS, ...options.address },
    sameAsShipping: true,
  });

  if (init.status !== 201) {
    throw new Error(`checkout/init failed: ${init.status} ${JSON.stringify(init.body)}`);
  }

  const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
    paymentProvider: 'RAZORPAY',
  });

  if (placed.status !== 201) {
    throw new Error(`checkout/place failed: ${placed.status} ${JSON.stringify(placed.body)}`);
  }

  return {
    shopper,
    orderId: placed.body.data.orderId,
    orderNumber: placed.body.data.orderNumber,
    providerOrderId: placed.body.data.providerOrderId,
    amountPaise: placed.body.data.amountPaise,
  };
}

export async function placeAndPayOrder(
  options: {
    qty?: number;
    slug?: string;
    pay?: PayProviderOrder;
    address?: Partial<typeof DEFAULT_ADDRESS>;
  } = {},
): Promise<PaidOrderFixture> {
  const placed = await placeOnlineOrder(options);

  const pay = options.pay ?? ((providerOrderId: string) => mock.simulateCheckout(providerOrderId));
  const completed = pay(placed.providerOrderId);
  const verified = await placed.shopper.post('/checkout/verify', completed);

  if (verified.status !== 200) {
    throw new Error(`checkout/verify failed: ${verified.status} ${JSON.stringify(verified.body)}`);
  }
  // The worker's next run: the transfers and the confirmation email follow the confirmation.
  await processFollowUps();

  const order = await orderRepository.findByNumber(placed.orderNumber);
  if (!order) throw new Error('order not found after payment');

  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    paidPaise: order.paidPaise,
    itemId: order.items[0]!.id,
    itemQty: order.items[0]!.qty,
  };
}
