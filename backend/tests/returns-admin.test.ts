import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import type { ReturnReason } from '@shared/enums';
import { istDayStart, istLocalToInstant } from '@shared/time';

import { createApp } from '../src/app';
import { customerReturnsEnabled } from '../src/config/env';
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
 * Returns as the admin queue sees them, and the return records behind them: an order's and a
 * customer's returns, the compare-and-set on a decision, a line update and the per-status counts.
 *
 * A-047 - staff raise a return over HTTP (`POST /admin/orders/{orderNumber}/returns`) while
 * customer returns are switched off; the record tests raise through `returnService.create` as staff,
 * the call that route makes.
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

/* ------------------------------------------------- A-047: staff raise a return */

describe('staff raise a return from the order (A-047)', () => {
  function raise(orderNumber: string, body: Record<string, unknown>, key: string | null) {
    const req = request(app)
      .post(`${ADMIN_API}/orders/${enc(orderNumber)}/returns`)
      .set('Cookie', admin.header)
      .set('X-CSRF-Token', admin.csrf);
    return (key ? req.set('Idempotency-Key', key) : req).send(body);
  }

  const oneUnit = (order: PaidOrderFixture) => ({
    reason: 'DEFECTIVE',
    reasonNote: 'The customer rang: one leg wobbles',
    items: [{ orderItemId: order.itemId, qty: 1 }],
  });

  it('answers 201 with a REQUESTED return while customer returns are off', async () => {
    expect(customerReturnsEnabled, 'shoppers cannot raise one').toBe(false);
    const order = await deliveredOrder(2);

    const response = await raise(order.orderNumber, oneUnit(order), randomUUID());

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.data).toMatchObject({
      status: 'REQUESTED',
      resolution: 'REFUND',
      reason: 'DEFECTIVE',
      items: [{ orderItemId: order.itemId, qtyRequested: 1 }],
    });
    expect(response.body.data.requestedAmountPaise).toBeGreaterThan(0);
    expect(
      response.body.data.allowedActions.map((entry: { action: string }) => entry.action),
    ).toEqual(expect.arrayContaining(['APPROVE', 'REJECT']));

    // Written with the return: the order's move and the audit row naming the admin.
    expect((await orderRepository.findById(order.orderId))!.status).toBe('RETURN_REQUESTED');
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'ReturnRequest', entityId: response.body.data.id, action: 'CREATE' },
    });
    expect(audit).toMatchObject({ actorType: 'ADMIN_USER', actorName: 'Returns desk' });

    // The shopper's own route still does not exist.
    const mine = await request(app).get(`${API}/me/orders/${enc(order.orderNumber)}/returns`);
    expect(mine.status).toBe(404);
  });

  it('needs an Idempotency-Key, and answers a retried click with the return it raised', async () => {
    const order = await deliveredOrder(2);

    const unkeyed = await raise(order.orderNumber, oneUnit(order), null);
    expect(unkeyed.status).toBe(422);
    expect(unkeyed.body.error.code).toBe('VALIDATION_ERROR');

    const key = randomUUID();
    const first = await raise(order.orderNumber, oneUnit(order), key);
    const again = await raise(order.orderNumber, oneUnit(order), key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.body.data.returnNumber).toBe(first.body.data.returnNumber);
    expect(await prisma.returnRequest.count({ where: { orderId: order.orderId } })).toBe(1);
  });

  it('offers no store credit', async () => {
    const order = await deliveredOrder(1);

    const response = await raise(
      order.orderNumber,
      { ...oneUnit(order), resolution: 'STORE_CREDIT' },
      randomUUID(),
    );

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(response.body.error.details).toEqual([
      expect.objectContaining({ location: 'body', path: 'resolution' }),
    ]);
    expect(await prisma.returnRequest.count({ where: { orderId: order.orderId } })).toBe(0);
  });

  it('holds staff to the return window, unless they raise a late return on purpose', async () => {
    const order = await deliveredOrder(2);
    await prisma.orderStatusHistory.updateMany({
      where: { orderId: order.orderId, toStatus: 'DELIVERED' },
      data: { createdAt: new Date(Date.now() - 90 * 86_400_000) },
    });

    const refused = await raise(order.orderNumber, oneUnit(order), randomUUID());
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error.code).toBe('RETURN_WINDOW_CLOSED');
    expect(Date.parse(refused.body.error.details.closedAt)).toBeLessThan(Date.now());

    const late = await raise(
      order.orderNumber,
      { ...oneUnit(order), outsideWindow: true },
      randomUUID(),
    );
    expect(late.status, JSON.stringify(late.body)).toBe(201);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'ReturnRequest', entityId: late.body.data.id, action: 'CREATE' },
    });
    expect(audit.severity).toBe('WARNING');
    expect(JSON.parse(audit.meta!)).toMatchObject({ outsideWindow: true });
  });
});

/* ------------------------------------- D2: who collects a return, and when */

describe('staff record who collects a return and when (D2)', () => {
  const pickup = (returnNumber: string, body: Record<string, unknown>) =>
    post(`/returns/${enc(returnNumber)}/pickup`, body);

  it('records the collector and the IST day, and changes them while the return is open', async () => {
    const order = await deliveredOrder(1);
    const raised = await raise(order, 1);

    const first = await pickup(raised.returnNumber, {
      pickupBy: ' Our van ',
      pickupAt: '2026-12-12',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({
      status: 'REQUESTED',
      pickupBy: 'Our van',
      // A date-only day is 00:00 IST that day.
      pickupAt: istDayStart('2026-12-12').toISOString(),
    });
    expect(
      first.body.data.allowedActions.map((entry: { action: string }) => entry.action),
    ).toContain('UPDATE_PICKUP');

    await post(`/returns/${enc(raised.returnNumber)}/approve`, {});
    const moved = await pickup(raised.returnNumber, {
      pickupBy: 'Safexpress',
      pickupAt: '2026-12-13T15:30',
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data).toMatchObject({
      status: 'APPROVED',
      pickupBy: 'Safexpress',
      pickupAt: istLocalToInstant('2026-12-13T15:30')!.toISOString(),
    });

    // Each change is an audit row saying what it was before.
    const rows = await prisma.auditLog.findMany({
      where: { entity: 'ReturnRequest', entityId: raised.id, action: 'UPDATE' },
      orderBy: { createdAt: 'asc' },
    });
    const changes = rows
      .map((row) => JSON.parse(row.changesJson ?? 'null'))
      .filter((change) => change && 'pickupBy' in change.after);
    expect(changes).toEqual([
      {
        before: { pickupBy: null, pickupAt: null },
        after: { pickupBy: 'Our van', pickupAt: istDayStart('2026-12-12').toISOString() },
      },
      {
        before: { pickupBy: 'Our van', pickupAt: istDayStart('2026-12-12').toISOString() },
        after: {
          pickupBy: 'Safexpress',
          pickupAt: istLocalToInstant('2026-12-13T15:30')!.toISOString(),
        },
      },
    ]);

    // `null` clears one, and leaves the other.
    const cleared = await pickup(raised.returnNumber, { pickupAt: null });
    expect(cleared.body.data).toMatchObject({ pickupBy: 'Safexpress', pickupAt: null });
  });

  it('refuses a change once the return is closed, and a body that says nothing', async () => {
    const order = await deliveredOrder(1);
    const raised = await raise(order, 1);

    const empty = await pickup(raised.returnNumber, {});
    expect(empty.status).toBe(422);
    expect(empty.body.error.code).toBe('VALIDATION_ERROR');

    const long = await pickup(raised.returnNumber, { pickupBy: 'x'.repeat(121) });
    expect(long.status).toBe(422);

    await reject(raised.returnNumber, 'The customer kept it');
    const closed = await pickup(raised.returnNumber, { pickupBy: 'Our van' });
    expect(closed.status, JSON.stringify(closed.body)).toBe(409);
    expect(closed.body.error).toMatchObject({
      code: 'RETURN_NOT_EDITABLE',
      details: { returnNumber: raised.returnNumber, status: 'REJECTED' },
    });
    expect((await returnRepository.findById(raised.id))!.pickupBy).toBeNull();
  });
});

/* -------------------------------------------------- D2: staff cancel a return */

describe('staff cancel a return the customer no longer sends (D2)', () => {
  it('cancels an approved return, audited with the note, and the order is delivered again', async () => {
    const order = await deliveredOrder(1);
    const raised = await raise(order, 1);
    await post(`/returns/${enc(raised.returnNumber)}/approve`, {});

    const cancelled = await post(`/returns/${enc(raised.returnNumber)}/cancel`, {
      note: 'The customer rang: keeping the bench after all',
    });

    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data.status).toBe('CANCELLED');
    expect(cancelled.body.data.allowedActions).toEqual([]);
    expect((await orderRepository.findById(order.orderId))!.status).toBe('DELIVERED');

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'ReturnRequest', entityId: raised.id, action: 'UPDATE' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.severity).toBe('WARNING');
    expect(JSON.parse(audit.changesJson!)).toMatchObject({
      before: { status: 'APPROVED' },
      after: { status: 'CANCELLED', note: 'The customer rang: keeping the bench after all' },
    });
  });

  it('refuses to cancel a return whose goods are back with us', async () => {
    const order = await deliveredOrder(1);
    const raised = await raise(order, 1);
    await post(`/returns/${enc(raised.returnNumber)}/approve`, {});
    await post(`/returns/${enc(raised.returnNumber)}/receive`, {});

    const refused = await post(`/returns/${enc(raised.returnNumber)}/cancel`, {});

    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'RETURN_TRANSITION_INVALID',
      details: { from: 'RECEIVED', to: 'CANCELLED' },
    });
    expect((await returnRepository.findById(raised.id))!.status).toBe('RECEIVED');
  });
});

/* ------------------------------- A-048: the order's timeline says what a step did */

describe("the order's timeline says what each return step did (A-048)", () => {
  /** Approve, receive, inspect and complete every unit of a return. */
  async function completeAll(returnNumber: string) {
    const approved = await returnService.approve(returnNumber, { schedulePickup: false }, STAFF);
    await returnService.markReceived(returnNumber, STAFF);
    await returnService.inspect(
      returnNumber,
      {
        refundNow: false,
        items: approved.items.map((item) => ({
          returnItemId: item.id,
          qtyReceived: item.qtyApproved,
          condition: 'RESELLABLE' as const,
          restock: false,
        })),
      },
      STAFF,
    );
    return returnService.complete(returnNumber, STAFF);
  }

  /** The order's moves its returns made, oldest first, as its timeline holds them. */
  async function returnMoves(orderId: string) {
    const rows = await prisma.orderStatusHistory.findMany({
      where: { orderId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { fromStatus: true, toStatus: true, note: true, isCustomerVisible: true },
    });
    return rows.slice(rows.findIndex((row) => row.toStatus === 'RETURN_REQUESTED'));
  }

  for (const close of ['rejected', 'cancelled'] as const) {
    it(`tells the shopper a return was completed only when it was, never when another is ${close}`, async () => {
      const order = await deliveredOrder(3);
      const first = await raise(order, 1);
      await completeAll(first.returnNumber);
      const second = await raise(order, 1);

      const closed =
        close === 'rejected'
          ? await post(`/returns/${enc(second.returnNumber)}/reject`, { reason: 'Not ours' })
          : await post(`/returns/${enc(second.returnNumber)}/cancel`, {});
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect((await orderRepository.findById(order.orderId))!.status).toBe('RETURNED');

      expect(await returnMoves(order.orderId)).toEqual([
        {
          fromStatus: 'DELIVERED',
          toStatus: 'RETURN_REQUESTED',
          note: `${first.returnNumber} raised`,
          isCustomerVisible: true,
        },
        {
          fromStatus: 'RETURN_REQUESTED',
          toStatus: 'RETURNED',
          note: `${first.returnNumber} completed`,
          isCustomerVisible: true,
        },
        {
          fromStatus: 'RETURNED',
          toStatus: 'RETURN_REQUESTED',
          note: `${second.returnNumber} raised`,
          isCustomerVisible: true,
        },
        // The order is RETURNED again because the first came back: the second's end is the team's
        // to read here, and the shopper's returns list says it in its own words.
        {
          fromStatus: 'RETURN_REQUESTED',
          toStatus: 'RETURNED',
          note: `${second.returnNumber} ${close}`,
          isCustomerVisible: false,
        },
      ]);
    });
  }

  it('says which return was rejected when the order is delivered again', async () => {
    const order = await deliveredOrder(1);
    const raised = await raise(order, 1);
    await reject(raised.returnNumber, 'Outside the policy');

    expect(await returnMoves(order.orderId)).toEqual([
      {
        fromStatus: 'DELIVERED',
        toStatus: 'RETURN_REQUESTED',
        note: `${raised.returnNumber} raised`,
        isCustomerVisible: true,
      },
      {
        fromStatus: 'RETURN_REQUESTED',
        toStatus: 'DELIVERED',
        note: `${raised.returnNumber} rejected`,
        isCustomerVisible: false,
      },
    ]);
  });
});
