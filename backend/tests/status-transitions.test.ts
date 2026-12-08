import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { passwordService } from '../src/modules/auth/password.service';
import { orderStateMachine } from '../src/modules/orders/orderStateMachine';
import { orderRepository } from '../src/repositories/order.repository';
import {
  pickupLocationRepository,
  shippingProviderRepository,
} from '../src/repositories/shipment.repository';

import { placeAndPayOrder } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * The transition tables (B1): one table per entity, and every status write a compare-and-set on
 * it, in one transaction with its history and audit rows (S1).
 */

const app = createApp();
const ADMIN_API = '/api/v1/admin';
const mock = paymentDriver as MockPaymentDriver;
const SLUG = 'konark-storage-bench';
const PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  cookie: string;
  csrf: string;
}

let admin: Session;

/** Signs in a SUPER_ADMIN, the way the other admin suites do. */
async function signIn(email: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: 'Transitions admin',
      passwordHash: await passwordService.hash(PASSWORD),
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
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const raw = login.headers['set-cookie'];
  const jar = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return {
    cookie: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

function post(path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return request(app)
    .post(`${ADMIN_API}${path}`)
    .set('Cookie', admin.cookie)
    .set('X-CSRF-Token', admin.csrf)
    .set(headers)
    .send(body);
}

function get(path: string) {
  return request(app).get(`${ADMIN_API}${path}`).set('Cookie', admin.cookie);
}

const enc = encodeURIComponent;

beforeAll(async () => {
  mock.setScenario('success');
  await setStockForProduct(SLUG, 900);
  admin = await signIn('transitions.admin@clearwood.local');

  if (!(await shippingProviderRepository.findByCode('MANUAL'))) {
    await shippingProviderRepository.create({
      code: 'MANUAL',
      name: 'Own truck',
      driver: 'manual',
      isActive: true,
      isDefault: true,
    });
  }
  if (!(await pickupLocationRepository.findByCode('MAIN'))) {
    await pickupLocationRepository.create({
      code: 'MAIN',
      name: 'Main warehouse',
      contactName: 'Dispatch',
      phone: '919810000010',
      line1: '1 Industrial Estate',
      city: 'Mumbai',
      state: 'Maharashtra',
      stateCode: 'MH',
      pincode: '400001',
      isActive: true,
      isDefault: true,
    });
  }
});

describe('an order status is set by its table and nothing else (A-077)', () => {
  it('writes the status the table checked, whatever the extra columns say', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const order = (await orderRepository.findById(paid.orderId))!;
    expect(order.status).toBe('CONFIRMED');

    // A caller that smuggles a status into the extra columns (the type refuses it; a cast does not).
    const moved = await orderStateMachine.transition(order, 'PROCESSING', {
      actorType: 'SYSTEM',
      data: { status: 'DELIVERED' } as never,
    });

    expect(moved.status).toBe('PROCESSING');
    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: { status: true } }))
        .status,
    ).toBe('PROCESSING');
    const last = await prisma.orderStatusHistory.findFirstOrThrow({
      where: { orderId: order.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(last).toMatchObject({ fromStatus: 'CONFIRMED', toStatus: 'PROCESSING' });
  });
});

/* ------------------------------------------- UX-45: the History lists every status change */

interface AuditRow {
  action: string;
  actorType: string;
  actorId: string | null;
  severity: string;
  requestId: string | null;
  meta: { from?: string; to?: string } | null;
  changes: { before: { status?: string }; after: { status?: string } } | null;
}

async function historyOf(entity: string, entityId: string): Promise<AuditRow[]> {
  const response = await get(
    `/audit-logs?entity=${entity}&entityId=${enc(entityId)}&limit=100&order=asc`,
  );
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.data as AuditRow[];
}

/** The status changes an order's timeline shows: every entry that moved it somewhere else. */
async function timelineMoves(orderId: string): Promise<string[]> {
  const rows = await prisma.orderStatusHistory.findMany({
    where: { orderId },
    orderBy: { createdAt: 'asc' },
  });
  return rows
    .filter((row) => row.fromStatus !== null && row.fromStatus !== row.toStatus)
    .map((row) => `${row.fromStatus}->${row.toStatus}`);
}

describe('every order status change is an audit row of the order (UX-45, BC-54)', () => {
  it('lists each move the timeline shows, whoever made it', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });

    // A person: the admin's status route, from a request the row must name.
    const requestId = `ux45-${Date.now()}`;
    const moved = await post(
      `/orders/${paid.orderId}/status`,
      { status: 'PROCESSING', isCustomerVisible: true },
      { 'X-Request-Id': requestId },
    );
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);

    // The parcels: the order follows them by itself (SYSTEM moves, and the admin's own).
    const drafted = await post(
      `/orders/${enc(paid.orderNumber)}/shipments`,
      { manual: true },
      { 'Idempotency-Key': `ux45-ship-${paid.orderId}` },
    );
    expect(drafted.status, JSON.stringify(drafted.body)).toBe(201);
    const shipmentNumber = drafted.body.data.shipmentNumber as string;
    const awb = await post(`/shipments/${enc(shipmentNumber)}/awb`, {
      manualAwb: `UX45-${Date.now()}`,
      manualCourierName: 'Own truck',
    });
    expect(awb.status, JSON.stringify(awb.body)).toBe(200);
    for (const status of ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
      const step = await post(`/shipments/${enc(shipmentNumber)}/status`, {
        status,
        isCustomerVisible: true,
      });
      expect(step.status, `${status}: ${JSON.stringify(step.body)}`).toBe(200);
    }

    const timeline = await timelineMoves(paid.orderId);
    // G1: the order really travelled - placed, paid, worked on, packed, shipped, out, delivered.
    expect(timeline).toEqual([
      'DRAFT->PENDING_PAYMENT',
      'PENDING_PAYMENT->CONFIRMED',
      'CONFIRMED->PROCESSING',
      'PROCESSING->READY_TO_SHIP',
      'READY_TO_SHIP->SHIPPED',
      'SHIPPED->OUT_FOR_DELIVERY',
      'OUT_FOR_DELIVERY->DELIVERED',
    ]);

    const statusRows = (await historyOf('Order', paid.orderId)).filter(
      (row) => row.changes?.after.status !== undefined,
    );
    // Rows of one millisecond may tie in the list's order; the set of moves must be the same.
    expect(
      statusRows.map((row) => `${row.changes!.before.status}->${row.changes!.after.status}`).sort(),
    ).toEqual([...timeline].sort());
    for (const row of statusRows) {
      expect(row.meta).toMatchObject({
        from: row.changes!.before.status,
        to: row.changes!.after.status,
      });
    }

    // The admin's change names the admin and the request; nobody else's is theirs.
    const byAdmin = statusRows.find((row) => row.meta?.to === 'PROCESSING')!;
    expect(byAdmin).toMatchObject({ actorType: 'ADMIN_USER', requestId });
    expect(byAdmin.actorId).toBeTruthy();
    expect(statusRows.find((row) => row.meta?.to === 'CONFIRMED')).toMatchObject({
      actorType: 'SYSTEM',
      actorId: null,
    });
  });

  it('records an admin cancel once, as the admin, at WARNING', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const requestId = `ux45-cancel-${Date.now()}`;

    const cancelled = await post(
      `/orders/${paid.orderId}/cancel`,
      { reason: 'CUSTOMER_REQUEST' },
      { 'X-Request-Id': requestId },
    );
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);

    const rows = (await historyOf('Order', paid.orderId)).filter(
      (row) => row.meta?.to === 'CANCELLED',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'ADMIN_USER',
      severity: 'WARNING',
      requestId,
      changes: { before: { status: 'CONFIRMED' }, after: { status: 'CANCELLED' } },
    });
  });
});
