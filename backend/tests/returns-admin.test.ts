import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import type { ReturnReason } from '@shared/enums';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { passwordService } from '../src/modules/auth/password.service';
import { returnService } from '../src/modules/fulfilment/return.service';
import { orderStateMachine } from '../src/modules/orders/orderStateMachine';
import { orderRepository } from '../src/repositories/order.repository';
import { returnRepository } from '../src/repositories/return.repository';

import { placeAndPayOrder, type PaidOrderFixture } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * Returns as the admin queue sees them, and the return records no route reaches yet: an order's
 * and a customer's returns, the compare-and-set on a decision, a line update and the per-status
 * counts.
 *
 * There is no admin route that RAISES a return while customer returns are switched off (A-047), so
 * requests are raised through `returnService.create` as staff - the same call the fulfilment API
 * suite makes - and everything after that goes over HTTP where a route exists.
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_API = `${API}/admin`;
const payments = paymentDriver as MockPaymentDriver;
const SLUG = 'konark-storage-bench';
const TEST_PASSWORD = 'Rosewood-Teak-2026';
const STAFF = { actorType: 'ADMIN' as const, actorId: null };

interface Session {
  header: string;
  csrf: string;
}

interface ReturnDto {
  returnNumber: string;
  status: string;
  reason: string;
}

let admin: Session;

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

async function signIn(email: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: 'Returns desk',
      passwordHash: await passwordService.hash(TEST_PASSWORD),
      status: 'ACTIVE',
    },
  });

  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const login = await request(app)
    .post(`${ADMIN_API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);

  const jar = cookiesOf(login);
  return {
    header: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

const enc = (value: string): string => encodeURIComponent(value);

const tag = (): string => Math.random().toString(36).slice(2, 8).toLowerCase();

function post(path: string, body: Record<string, unknown> = {}) {
  return request(app)
    .post(`${ADMIN_API}${path}`)
    .set('Cookie', admin.header)
    .set('X-CSRF-Token', admin.csrf)
    .send(body);
}

function get(path: string) {
  return request(app).get(`${ADMIN_API}${path}`).set('Cookie', admin.header);
}

/** Walks a paid order to DELIVERED, the only state goods can come back from. */
async function deliveredOrder(qty = 2): Promise<PaidOrderFixture> {
  const order = await placeAndPayOrder({ qty, slug: SLUG });

  for (const status of ['PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED'] as const) {
    const current = await orderRepository.findById(order.orderId);
    await orderStateMachine.transition(current!, status, {
      actorType: 'SYSTEM',
      note: 'test fixture',
    });
  }

  return order;
}

function raise(order: PaidOrderFixture, qty: number, reason: ReturnReason = 'DEFECTIVE') {
  return returnService.create(
    order.orderNumber,
    {
      items: [{ orderItemId: order.itemId, qty }],
      reason,
      resolution: 'REFUND',
      isExchange: false,
    },
    STAFF,
  );
}

async function reject(returnNumber: string, reason: string): Promise<void> {
  const response = await post(`/returns/${enc(returnNumber)}/reject`, { reason });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.data.status).toBe('REJECTED');
}

/** The admin returns queue, reduced to the return numbers it answered with. */
async function queue(query: Record<string, string>): Promise<string[]> {
  const response = await get(`/returns?${new URLSearchParams(query).toString()}`);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.success).toBe(true);
  return (response.body.data as ReturnDto[]).map((entry) => entry.returnNumber);
}

beforeAll(async () => {
  payments.setScenario('success');
  admin = await signIn('returns.desk@clearwood.local');
  await setStockForProduct(SLUG, 500);
});

/* ------------------------------------------------------------- the queue */

describe('the admin returns queue', () => {
  it('finds a return by its own number or by its order number, and narrows by status and reason', async () => {
    const order = await deliveredOrder(3);
    const wrongItem = await raise(order, 1, 'WRONG_ITEM');
    const defective = await raise(order, 1, 'DEFECTIVE');
    await reject(defective.returnNumber, 'Damage not covered by the warranty');

    expect(await queue({ q: wrongItem.returnNumber })).toEqual([wrongItem.returnNumber]);
    expect((await queue({ q: order.orderNumber })).sort()).toEqual(
      [wrongItem.returnNumber, defective.returnNumber].sort(),
    );

    expect(await queue({ orderNumber: order.orderNumber, status: 'REJECTED' })).toEqual([
      defective.returnNumber,
    ]);
    expect(await queue({ orderNumber: order.orderNumber, reason: 'WRONG_ITEM' })).toEqual([
      wrongItem.returnNumber,
    ]);

    const ascending = [wrongItem.returnNumber, defective.returnNumber].sort();
    expect(
      await queue({ orderNumber: order.orderNumber, sort: 'returnNumber', order: 'asc' }),
    ).toEqual(ascending);
    expect(
      await queue({ orderNumber: order.orderNumber, sort: 'returnNumber', order: 'desc' }),
    ).toEqual([...ascending].reverse());

    // Only allow-listed columns can order the queue.
    const unsortable = await get('/returns?sort=status');
    expect(unsortable.status).toBe(422);
    expect(unsortable.body.error.code).toBe('VALIDATION_ERROR');
  });
});

/* ------------------------------------------------------- the return records */

describe('return records', () => {
  it("lists an order's returns newest first, each with its lines", async () => {
    const order = await deliveredOrder(2);
    const untouched = await deliveredOrder(1);

    const first = await raise(order, 1, 'WRONG_ITEM');
    await reject(first.returnNumber, 'Item matches the order');
    const second = await raise(order, 1, 'DEFECTIVE');

    const listed = await returnService.listForOrder(order.orderId);
    expect(listed.map((entry) => entry.returnNumber)).toEqual([
      second.returnNumber,
      first.returnNumber,
    ]);
    expect(listed.map((entry) => entry.status)).toEqual(['REQUESTED', 'REJECTED']);
    for (const entry of listed) {
      expect(entry.items).toHaveLength(1);
      expect(entry.items[0]).toMatchObject({ orderItemId: order.itemId, qtyRequested: 1 });
    }

    // An order nobody returned anything from has no returns.
    expect(await returnService.listForOrder(untouched.orderId)).toEqual([]);
  });

  it("lists a customer's returns across their orders, newest first, a page at a time", async () => {
    const run = tag();
    const customer = await prisma.customer.create({
      data: { email: `returner.${run}@example.com`, name: 'Repeat Returner', status: 'ACTIVE' },
    });
    const other = await prisma.customer.create({
      data: { email: `bystander.${run}@example.com`, name: 'Bystander', status: 'ACTIVE' },
    });

    const raised: string[] = [];
    for (const qty of [1, 2]) {
      const order = await deliveredOrder(qty);
      await prisma.order.update({
        where: { id: order.orderId },
        data: { customerId: customer.id, isGuest: false },
      });
      raised.push((await raise(order, 1)).returnNumber);
    }
    const [older, newer] = raised;

    const page = async (customerId: string, number: number) =>
      (await returnRepository.listForCustomer(customerId, { page: number, limit: 1 })).map(
        (entry) => entry.returnNumber,
      );

    expect(await page(customer.id, 1)).toEqual([newer]);
    expect(await page(customer.id, 2)).toEqual([older]);
    expect(await page(customer.id, 3)).toEqual([]);
    expect(await page(other.id, 1)).toEqual([]);

    const all = await returnRepository.listForCustomer(customer.id, { page: 1, limit: 10 });
    expect(all.every((entry) => entry.customerId === customer.id && entry.items.length === 1)).toBe(
      true,
    );
  });

  it('reads a return by id with its lines and pickups', async () => {
    const order = await deliveredOrder(1);
    const raised = await raise(order, 1);

    const found = await returnRepository.findById(raised.id);

    expect(found).toMatchObject({
      id: raised.id,
      returnNumber: raised.returnNumber,
      orderId: order.orderId,
      status: 'REQUESTED',
    });
    expect(found!.items).toHaveLength(1);
    expect(found!.items[0]!.refundableAmountPaise).toBeGreaterThan(0);
    expect(found!.shipments).toEqual([]);
    expect(await returnRepository.findById(`missing-${tag()}`)).toBeNull();
  });

  it('lets exactly one of two racing decisions on a return win (compare-and-set)', async () => {
    const order = await deliveredOrder(1);
    const raised = await raise(order, 1);
    const before = await prisma.returnRequest.findUniqueOrThrow({ where: { id: raised.id } });

    const [approved, rejected] = await Promise.all([
      returnRepository.transitionStatus(raised.id, 'REQUESTED', {
        status: 'APPROVED',
        approvedAt: new Date(),
      }),
      returnRepository.transitionStatus(raised.id, 'REQUESTED', {
        status: 'REJECTED',
        rejectedReason: 'raced',
      }),
    ]);

    expect([approved, rejected].filter(Boolean)).toHaveLength(1);
    const after = await prisma.returnRequest.findUniqueOrThrow({ where: { id: raised.id } });
    expect(after.status).toBe(approved ? 'APPROVED' : 'REJECTED');
    expect(after.version).toBe(before.version + 1);

    // A decision taken on the stale REQUESTED snapshot changes nothing.
    expect(
      await returnRepository.transitionStatus(raised.id, 'REQUESTED', { status: 'CANCELLED' }),
    ).toBe(false);
    expect(
      (await prisma.returnRequest.findUniqueOrThrow({ where: { id: raised.id } })).status,
    ).toBe(after.status);
  });

  it('updates one return line and nothing else on it', async () => {
    const order = await deliveredOrder(2);
    const raised = await raise(order, 2);
    const line = raised.items[0]!;

    const updated = await returnRepository.updateItem(line.id, {
      condition: 'DAMAGED',
      inspectionNote: 'Scratched leg',
    });

    expect(updated).toMatchObject({
      id: line.id,
      condition: 'DAMAGED',
      inspectionNote: 'Scratched leg',
      qtyRequested: 2,
      refundableAmountPaise: line.refundableAmountPaise,
    });
    expect(line.refundableAmountPaise).toBeGreaterThan(0);

    const reread = await returnRepository.findById(raised.id);
    expect(reread!.items[0]).toMatchObject({
      condition: 'DAMAGED',
      inspectionNote: 'Scratched leg',
    });
    expect(reread!.status).toBe('REQUESTED');

    // Inside a caller's transaction, the same write.
    await prisma.$transaction((tx) =>
      returnRepository.updateItem(line.id, { inspectionNote: 'Re-checked: scratch only' }, tx),
    );
    expect(
      (await prisma.returnItem.findUniqueOrThrow({ where: { id: line.id } })).inspectionNote,
    ).toBe('Re-checked: scratch only');
  });

  it('counts returns by status, moving a rejected request from one count to the other', async () => {
    const countOf = (rows: { status: string; count: number }[], status: string) =>
      rows.find((row) => row.status === status)?.count ?? 0;

    const before = await returnRepository.countsByStatus();
    const order = await deliveredOrder(1);
    const raised = await raise(order, 1);

    const requested = await returnRepository.countsByStatus();
    expect(countOf(requested, 'REQUESTED')).toBe(countOf(before, 'REQUESTED') + 1);

    await reject(raised.returnNumber, 'Outside the policy');

    const after = await returnRepository.countsByStatus();
    expect(countOf(after, 'REQUESTED')).toBe(countOf(before, 'REQUESTED'));
    expect(countOf(after, 'REJECTED')).toBe(countOf(before, 'REJECTED') + 1);
    expect(after.reduce((total, row) => total + row.count, 0)).toBe(
      await prisma.returnRequest.count(),
    );
  });
});
