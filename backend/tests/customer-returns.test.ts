import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import type * as envModule from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { passwordService } from '../src/modules/auth/password.service';
import { returnService } from '../src/modules/fulfilment/return.service';
import { orderStateMachine } from '../src/modules/orders/orderStateMachine';
import { orderRepository } from '../src/repositories/order.repository';

import { placeAndPayOrder } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * D2 (A-200's rule) with customer returns switched on: the shopper's own return routes answer what
 * a shopper may read of a return - the shared `ShopperReturnDto`, as `OrderDto.returns` does -
 * never who collects it, why it was rejected or what the inspector wrote. FEATURE_CUSTOMER_RETURNS
 * is the server's (an env flag, default off), so it is forced on for this file alone.
 */
vi.mock('../src/config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof envModule>()),
  customerReturnsEnabled: true,
}));

const app = createApp();
const API = '/api/v1';
const SLUG = 'konark-storage-bench';
const PASSWORD = 'ReturnShopper@2026';
const mock = paymentDriver as MockPaymentDriver;

/** `ShopperReturnDto` and its lines (`shared/src/types/order.ts`), key by key. */
const RETURN_KEYS = [
  'completedAt',
  'items',
  'pickupAt',
  'refund',
  'requestedAt',
  'resolution',
  'returnNumber',
  'status',
];
const ITEM_KEYS = ['orderItemId', 'productName', 'qty', 'qtyRequested', 'sku', 'variantName'];

interface Session {
  header: string;
  csrf: string;
  id: string;
}

async function shopper(email: string): Promise<Session> {
  const row = await prisma.customer.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: 'Return Shopper',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(PASSWORD),
      emailVerifiedAt: new Date(),
      phone: `9198200${Math.floor(Math.random() * 90_000 + 10_000)}`,
    },
  });
  const login = await request(app)
    .post(`${API}/auth/login`)
    .send({ identifier: email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);

  const raw = login.headers['set-cookie'];
  const jar = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return {
    header: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_cus_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
    id: row.id,
  };
}

const keys = (value: object): string[] => Object.keys(value).sort();

/** A paid order of the shopper's, delivered (moved along the order table, as a fixture). */
async function deliveredOrderOf(customerId: string) {
  const order = await placeAndPayOrder({ qty: 3, slug: SLUG });
  await prisma.order.update({
    where: { id: order.orderId },
    data: { customerId, isGuest: false },
  });
  for (const status of ['PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED'] as const) {
    const row = (await orderRepository.findById(order.orderId))!;
    await orderStateMachine.transition(row, status, { actorType: 'SYSTEM', note: 'fixture' });
  }
  return order;
}

beforeAll(async () => {
  mock.setScenario('success');
  await setStockForProduct(SLUG, 200);
});

describe("the shopper's return routes, with customer returns switched on (D2)", () => {
  it('answer what the shopper may read of each return, never who collects it or what staff wrote', async () => {
    const session = await shopper(`returns.flag.${Date.now()}@example.com`);
    const order = await placeAndPayOrder({ qty: 3, slug: SLUG });
    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: session.id, isGuest: false },
    });
    for (const status of ['PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED'] as const) {
      const row = (await orderRepository.findById(order.orderId))!;
      await orderStateMachine.transition(row, status, { actorType: 'SYSTEM', note: 'fixture' });
    }
    const path = `${API}/me/orders/${encodeURIComponent(order.orderNumber)}/returns`;

    // The shopper asks for one bench back: the answer is the shopper's view of it.
    const raised = await request(app)
      .post(path)
      .set('Cookie', session.header)
      .set('X-CSRF-Token', session.csrf)
      .set('Idempotency-Key', randomUUID())
      .send({ reason: 'DEFECTIVE', items: [{ orderItemId: order.itemId, qty: 1 }] });
    expect(raised.status, JSON.stringify(raised.body)).toBe(201);
    expect(keys(raised.body.data)).toEqual(RETURN_KEYS);
    expect(raised.body.data).toMatchObject({
      status: 'REQUESTED',
      resolution: 'REFUND',
      pickupAt: null,
      refund: null,
    });
    expect(raised.body.data.items).toHaveLength(1);
    expect(keys(raised.body.data.items[0])).toEqual(ITEM_KEYS);
    expect(raised.body.data.items[0]).toMatchObject({
      orderItemId: order.itemId,
      qtyRequested: 1,
      qty: 1,
    });
    const returnNumber = raised.body.data.returnNumber as string;

    // Everything staff type on the way, on that return and on one they raise and reject.
    const staff = {
      actorType: 'ADMIN' as const,
      actorId: null,
      actorName: 'Priya Returnsdesk',
      actorEmail: 'priya.returnsdesk@clearwood.local',
    };
    const typed = [
      'Ramesh Vandriver',
      'STAFF-INSPECTION-NOTE',
      'STAFF-REASON-NOTE',
      'STAFF-REJECTION-REASON',
    ];
    const first = await returnService.approve(returnNumber, { schedulePickup: false }, staff);
    await returnService.updatePickup(
      returnNumber,
      { pickupBy: `${typed[0]} (our van)`, pickupAt: new Date('2026-12-12T05:00:00.000Z') },
      staff,
    );
    await returnService.markReceived(returnNumber, staff);
    await returnService.inspect(
      returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: first.items[0]!.id,
            qtyReceived: 1,
            condition: 'DAMAGED',
            restock: false,
            note: typed[1],
          },
        ],
      },
      staff,
    );
    const second = await returnService.create(
      order.orderNumber,
      {
        reason: 'CHANGED_MIND',
        reasonNote: typed[2],
        resolution: 'REFUND',
        items: [{ orderItemId: order.itemId, qty: 1 }],
      },
      staff,
    );
    await returnService.reject(second.returnNumber, { reason: typed[3] }, staff);

    // G1: staff's own view holds every one of them.
    const staffView = JSON.stringify(
      (await returnService.listForOrder(order.orderId)).map((entry) => returnService.toDto(entry)),
    );
    for (const text of typed) expect(staffView, text).toContain(text);

    const read = await request(app).get(path).set('Cookie', session.header);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    const returns = read.body.data as Record<string, unknown>[];
    expect(returns.map((entry) => [entry.returnNumber, entry.status])).toEqual([
      [second.returnNumber, 'REJECTED'],
      [returnNumber, 'INSPECTED'],
    ]);
    for (const entry of returns) {
      expect(keys(entry)).toEqual(RETURN_KEYS);
      for (const item of entry.items as object[]) expect(keys(item)).toEqual(ITEM_KEYS);
    }
    // The day they collect it is the shopper's to know; who collects it is not.
    expect(returns[1]).toMatchObject({ pickupAt: '2026-12-12T05:00:00.000Z', refund: null });

    const shown = JSON.stringify(read.body);
    for (const text of typed) expect(shown, text).not.toContain(text);
  });

  it('refuses store credit, which nothing gives, naming the resolution (A-220)', async () => {
    const session = await shopper(`returns.credit.${Date.now()}@example.com`);
    const order = await deliveredOrderOf(session.id);
    const ask = (resolution: string) =>
      request(app)
        .post(`${API}/me/orders/${encodeURIComponent(order.orderNumber)}/returns`)
        .set('Cookie', session.header)
        .set('X-CSRF-Token', session.csrf)
        .set('Idempotency-Key', randomUUID())
        .send({ reason: 'DEFECTIVE', resolution, items: [{ orderItemId: order.itemId, qty: 1 }] });

    const refused = await ask('STORE_CREDIT');
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error.code).toBe('VALIDATION_ERROR');
    expect(refused.body.error.details).toEqual([
      expect.objectContaining({ location: 'body', path: 'resolution' }),
    ]);
    expect(await prisma.returnRequest.count({ where: { orderId: order.orderId } })).toBe(0);

    // What staff may raise, the shopper may ask for: an exchange is taken as before.
    const exchange = await ask('EXCHANGE');
    expect(exchange.status, JSON.stringify(exchange.body)).toBe(201);
    expect(exchange.body.data.resolution).toBe('EXCHANGE');
  });
});
