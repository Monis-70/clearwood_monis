import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { ShipmentTrackingDto } from '@shared/types/fulfilment';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { outbox } from '../src/events/outbox';
import { deliver } from '../src/events/outboxDelivery';
import { passwordService } from '../src/modules/auth/password.service';
import { shipmentService } from '../src/modules/fulfilment/shipment.service';
import { ledgerIntegrityService } from '../src/modules/orders/ledgerIntegrity.service';
import { refundService } from '../src/modules/payments/refund/refund.service';
import { orderRepository } from '../src/repositories/order.repository';
import {
  pickupLocationRepository,
  shippingProviderRepository,
} from '../src/repositories/shipment.repository';

import { placeAndPayOrder, Shopper, type PaidOrderFixture } from './helpers/paidOrder';
import { processFollowUps } from './helpers/followUps';
import { expectLedgerOk } from './helpers/ledger';
import { setStockForProduct } from './helpers/stock';

/**
 * Slice A - fulfilment over HTTP.
 *
 * The services were fully unit-tested and completely unreachable: no route mounted them. These
 * tests drive shipments, tracking, NDR, returns and refunds through the real Express stack, with
 * real permissions, so "tests pass but the feature cannot be used" cannot happen again.
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_API = `${API}/admin`;
const mock = paymentDriver as MockPaymentDriver;
const SLUG = 'coorg-outdoor-lounger';
const TEST_PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  header: string;
  csrf: string;
}

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

/** Signs in an admin with a named role, the way the other admin suites do. */
async function admin(email: string, roleCode: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });

  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Fulfilment ${roleCode}`,
      passwordHash: await passwordService.hash(TEST_PASSWORD),
      status: 'ACTIVE',
    },
  });

  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const response = await request(app)
    .post(`${ADMIN_API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });

  expect(response.status, JSON.stringify(response.body)).toBe(200);

  const jar = cookiesOf(response);
  return {
    header: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

/** Order and shipment numbers contain slashes, so they must be encoded into a single segment. */
function enc(value: string): string {
  return encodeURIComponent(value);
}

/** A-042: drafting a parcel needs an Idempotency-Key; every call here is a fresh click. */
const DRAFT_ROUTE = /^\/orders\/[^/]+\/shipments$/;

function post(session: Session, path: string, body: Record<string, unknown> = {}) {
  const req = request(app)
    .post(`${ADMIN_API}${path}`)
    .set('Cookie', session.header)
    .set('X-CSRF-Token', session.csrf);
  return (DRAFT_ROUTE.test(path) ? req.set('Idempotency-Key', randomUUID()) : req).send(body);
}

function get(session: Session, path: string) {
  return request(app).get(`${ADMIN_API}${path}`).set('Cookie', session.header);
}

let superAdmin: Session;
let readOnly: Session;

/** An order confirmed and ready to ship. */
async function shippableOrder(qty = 3): Promise<PaidOrderFixture> {
  return placeAndPayOrder({ qty, slug: SLUG });
}

async function deliverFully(
  order: Pick<PaidOrderFixture, 'orderNumber'>,
  items?: { orderItemId: string; qty: number }[],
): Promise<string> {
  const created = await post(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`, {
    manual: true,
    ...(items ? { items } : {}),
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);

  const shipmentNumber = created.body.data.shipmentNumber as string;

  expect(
    (
      await post(superAdmin, `/shipments/${enc(shipmentNumber)}/awb`, {
        manualAwb: `DOC-${Date.now()}`,
        manualCourierName: 'Own truck',
      })
    ).status,
  ).toBe(200);

  for (const status of ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
    const moved = await post(superAdmin, `/shipments/${enc(shipmentNumber)}/status`, {
      status,
      isCustomerVisible: true,
    });
    expect(moved.status, `${status}: ${JSON.stringify(moved.body)}`).toBe(200);
  }

  return shipmentNumber;
}

beforeAll(async () => {
  mock.setScenario('success');
  mock.setReversesTransfersWithRefund(false);

  superAdmin = await admin('fulfil.super@clearwood.local', 'SUPER_ADMIN');
  readOnly = await admin('fulfil.readonly@clearwood.local', 'CATALOG_MANAGER');

  await setStockForProduct(SLUG, 600);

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

/* ------------------------------------------------------------- reachability */

describe('fulfilment routes are mounted', () => {
  it('serves the admin shipment list', async () => {
    const response = await get(superAdmin, '/shipments');

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(Array.isArray(response.body.data)).toBe(true);
    expect(response.body.meta).toHaveProperty('total');
  });

  it('serves the returns and NDR queues', async () => {
    expect((await get(superAdmin, '/returns')).status).toBe(200);
    expect((await get(superAdmin, '/ndr')).status).toBe(200);
  });

  it('refuses an anonymous caller', async () => {
    const response = await request(app).get(`${ADMIN_API}/shipments`);
    expect([401, 403]).toContain(response.status);
  });

  it('refuses an admin without the fulfilment permission', async () => {
    const order = await shippableOrder(1);
    const response = await post(readOnly, `/orders/${enc(order.orderNumber)}/shipments`, {
      manual: true,
    });

    expect(response.status).toBe(403);
  });
});

/* ---------------------------------------------------------------- shipping */

describe('shipping an order over HTTP', () => {
  it('drafts, dispatches and delivers', async () => {
    const order = await shippableOrder(2);
    const shipmentNumber = await deliverFully(order);

    const detail = await get(superAdmin, `/shipments/${enc(shipmentNumber)}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.status).toBe('DELIVERED');
    expect(detail.body.data.awbNumber).toBeTruthy();

    // The timeline is the evidence a customer would be shown.
    const statuses = detail.body.data.events.map((event: { status: string }) => event.status);
    expect(statuses).toContain('PICKED_UP');
    expect(statuses).toContain('DELIVERED');

    const after = await orderRepository.findById(order.orderId);
    expect(after!.fulfillmentStatus).toBe('FULFILLED');
  });

  it('refuses to ship more than was ordered', async () => {
    const order = await shippableOrder(1);

    const response = await post(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`, {
      manual: true,
      items: [{ orderItemId: order.itemId, qty: 5 }],
    });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('SHIPMENT_OVER_QUANTITY');
    expect(response.body.error.details).toMatchObject({ field: 'items.0.qty' });
  });

  it('reports what is still unshipped', async () => {
    const order = await shippableOrder(3);

    await post(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`, {
      manual: true,
      items: [{ orderItemId: order.itemId, qty: 1 }],
    });

    const response = await get(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`);

    expect(response.status).toBe(200);
    expect(response.body.data.shipments).toHaveLength(1);
    expect(response.body.data.remaining[0].remaining).toBe(2);
  });

  it('counts only parcels going out: a unit coming back leaves the unit never sent still owed', async () => {
    // The Phase 3 sweep. Return parcels arrive with reverse pickups (Phase 4); the row stands in.
    const order = await shippableOrder(2);
    const shipmentNumber = await deliverFully(order, [{ orderItemId: order.itemId, qty: 1 }]);
    const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: order.itemId } });
    await prisma.shipment.create({
      data: {
        shipmentNumber: `${shipmentNumber}-RET`,
        orderId: order.orderId,
        direction: 'REVERSE',
        status: 'IN_TRANSIT',
        items: {
          create: [{ orderItemId: line.id, qty: 1, sku: line.sku, productName: line.productName }],
        },
      },
    });

    const response = await get(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`);

    expect(response.status).toBe(200);
    expect(response.body.data.remaining[0]).toMatchObject({ shipped: 1, remaining: 1 });
  });

  it('refuses an illegal status jump', async () => {
    const order = await shippableOrder(1);
    const created = await post(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`, {
      manual: true,
    });

    const response = await post(
      superAdmin,
      `/shipments/${enc(created.body.data.shipmentNumber)}/status`,
      { status: 'DELIVERED', isCustomerVisible: true },
    );

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SHIPMENT_TRANSITION_INVALID');
  });
});

/* ----------------------------------------------------------------- returns */

describe('returns over HTTP', () => {
  it('runs the whole return and refund flow', async () => {
    const order = await shippableOrder(2);
    await deliverFully(order);

    const raised = await post(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`, {
      manual: true,
    }).catch(() => null);
    void raised;

    // Raise through the admin surface by creating the request as staff.
    const { returnService } = await import('../src/modules/fulfilment/return.service');
    const created = await returnService.create(
      order.orderNumber,
      {
        items: [{ orderItemId: order.itemId, qty: 1 }],
        reason: 'DEFECTIVE',
        resolution: 'REFUND',
        isExchange: false,
      },
      { actorType: 'ADMIN', actorId: null },
    );

    const returnNumber = created.returnNumber;

    expect(
      (
        await post(superAdmin, `/returns/${enc(returnNumber)}/approve`, {
          schedulePickup: false,
        })
      ).status,
    ).toBe(200);

    expect((await post(superAdmin, `/returns/${enc(returnNumber)}/receive`)).status).toBe(200);

    const inspected = await post(superAdmin, `/returns/${enc(returnNumber)}/inspect`, {
      refundNow: false,
      items: [
        {
          returnItemId: created.items[0]!.id,
          qtyReceived: 1,
          condition: 'RESELLABLE',
          restock: true,
        },
      ],
    });
    expect(inspected.status).toBe(200);

    const completed = await post(superAdmin, `/returns/${enc(returnNumber)}/complete`);
    expect(completed.status).toBe(200);
    expect(completed.body.data.refundId).toBeTruthy();

    const refundId = completed.body.data.refundId as string;

    expect((await post(superAdmin, `/refunds/${refundId}/approve`, {})).status).toBe(200);

    const executed = await post(superAdmin, `/refunds/${refundId}/execute`, { speed: 'NORMAL' });
    expect(executed.status, JSON.stringify(executed.body)).toBe(200);
    expect(executed.body.data.status).toBe('PROCESSED');

    expectLedgerOk(await ledgerIntegrityService.verifyOrder(order.orderId), { minChecks: 10 });
  });
});

/* ----------------------------------------------------------------- refunds */

describe('refund preview over HTTP', () => {
  it('shows the line maths and the reversal plan without committing', async () => {
    const order = await shippableOrder(2);

    const response = await post(superAdmin, `/orders/${enc(order.orderNumber)}/refunds/preview`, {
      lines: [{ orderItemId: order.itemId, qty: 1 }],
      reason: 'CUSTOMER_REQUEST',
      restock: false,
      reversalPolicy: 'PROPORTIONAL',
    });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.computation.totalPaise).toBeGreaterThan(0);
    expect(response.body.data.canExecute).toBe(true);

    // The plan must account for every paise of the refund.
    const plan = response.body.data.reversalPlan;
    expect(plan.totalReversedPaise + plan.shortfallPaise).toBe(
      response.body.data.computation.totalPaise,
    );

    // Nothing was committed.
    const after = await orderRepository.findById(order.orderId);
    expect(after!.refundedPaise).toBe(0);
  });

  it('rejects a body that tries to name its own amount', async () => {
    const order = await shippableOrder(1);

    const response = await post(superAdmin, `/orders/${enc(order.orderNumber)}/refunds/preview`, {
      lines: [{ orderItemId: order.itemId, qty: 1 }],
      amountPaise: 1,
      reason: 'CUSTOMER_REQUEST',
      restock: false,
      reversalPolicy: 'PROPORTIONAL',
    });

    expect(response.status).toBe(422);
  });

  it('answers 422, never 500, for a refund the calculator refuses', async () => {
    const order = await shippableOrder(1);
    const line = { orderItemId: order.itemId, qty: 1 };

    // More units than remain, a line listed twice, and no unit named while units remain - each
    // naming the line and key it refuses (UX-58).
    const refusals: Array<[(typeof line)[], string]> = [
      [[{ ...line, qty: 2 }], 'lines.0.qty'],
      [[line, line], 'lines.1.orderItemId'],
      [[], 'lines'],
    ];
    for (const [lines, field] of refusals) {
      const response = await post(superAdmin, `/orders/${enc(order.orderNumber)}/refunds/preview`, {
        lines,
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      });

      expect(response.status, JSON.stringify(response.body)).toBe(422);
      expect(response.body.error.code).toBe('REFUND_CALCULATION_INVALID');
      expect(response.body.error.details).toMatchObject({ field });
    }
  });

  it('gives the delivery charge back alone once every unit went back without it (A-036)', async () => {
    const ADMIN = { actorType: 'ADMIN' as const };
    // Below the free-delivery threshold, so the order carries a delivery charge and its tax.
    const STOOL = 'mahseer-counter-stool';
    await setStockForProduct(STOOL, 100);
    const paid = await placeAndPayOrder({ qty: 1, slug: STOOL });
    const order = await prisma.order.findUniqueOrThrow({ where: { id: paid.orderId } });
    expect(order.shippingPaise).toBeGreaterThan(0);

    // A return's refund: the unit and the rounding, never the delivery.
    const unit = await refundService.request(
      paid.orderNumber,
      {
        lines: [{ orderItemId: paid.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        includeShipping: false,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      ADMIN,
    );
    await refundService.approve(unit.id, ADMIN);
    await refundService.execute(unit.id);

    const body = {
      lines: [],
      reason: 'CUSTOMER_REQUEST',
      includeShipping: true,
      restock: false,
      reversalPolicy: 'PROPORTIONAL',
    };
    const path = `/orders/${enc(paid.orderNumber)}/refunds`;

    const preview = await post(superAdmin, `${path}/preview`, body);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.data.computation).toMatchObject({
      lines: [],
      shippingPaise: order.shippingPaise,
      roundingPaise: 0,
      totalPaise: order.paidPaise - unit.amountPaise,
    });

    const raised = await post(superAdmin, path, body);
    expect(raised.status, JSON.stringify(raised.body)).toBe(201);
    expect(raised.body.data.amountPaise).toBe(order.paidPaise - unit.amountPaise);

    // Once: with the delivery claimed, nothing is left to give back.
    const again = await post(superAdmin, `${path}/preview`, body);
    expect(again.status, JSON.stringify(again.body)).toBe(422);
  });
});

/* -------------------------------------------------------- customer surface */

describe('the customer surface', () => {
  it('returns a public tracking timeline without leaking the buyer', async () => {
    const order = await shippableOrder(1);
    const shipmentNumber = await deliverFully(order);

    const shipment = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });

    const response = await request(app).get(`${API}/track/shipments/${shipment.awbNumber}`);

    expect(response.status).toBe(200);
    expect(response.body.data.status).toBe('DELIVERED');
    expect(Array.isArray(response.body.data.timeline)).toBe(true);

    // Nothing that identifies the buyer or what they paid.
    const body = JSON.stringify(response.body);
    expect(body).not.toContain('grandTotal');
    expect(body).not.toContain('@example.com');
  });

  it('404s an unknown AWB', async () => {
    const response = await request(app).get(`${API}/track/shipments/NOPE-123`);
    expect(response.status).toBe(404);
  });

  it('answers a customer their parcels in the shape of the shared ShipmentTrackingDto (BC-34)', async () => {
    // Every key the shared types declare: the compiler keeps these lists equal to the types.
    const parcel = {
      shipmentNumber: true,
      status: true,
      courierName: true,
      awbNumber: true,
      estimatedDeliveryAt: true,
      shippedAt: true,
      deliveredAt: true,
      trackingUrl: true,
      items: true,
      timeline: true,
    } satisfies Record<keyof ShipmentTrackingDto, true>;
    const item = {
      qty: true,
      sku: true,
      productName: true,
      variantName: true,
    } satisfies Record<keyof ShipmentTrackingDto['items'][number], true>;
    const event = {
      status: true,
      description: true,
      location: true,
      occurredAt: true,
    } satisfies Record<keyof ShipmentTrackingDto['timeline'][number], true>;

    const order = await shippableOrder(1);
    await deliverFully(order);
    const owner = await prisma.customer.findUniqueOrThrow({
      where: { email: 'aarav.mehta@example.com' },
    });
    await prisma.order.update({ where: { id: order.orderId }, data: { customerId: owner.id } });
    const login = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: 'aarav.mehta@example.com', password: 'CustomerDemo@2026' });
    const cookie = cookiesOf(login)
      .map((entry) => entry.split(';')[0])
      .join('; ');

    const response = await request(app)
      .get(`${API}/me/orders/${enc(order.orderNumber)}/shipments`)
      .set('Cookie', cookie);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const [shipment] = response.body.data as ShipmentTrackingDto[];

    const keys = (value: object) => Object.keys(value).sort();
    expect(keys(shipment!)).toEqual(keys(parcel));
    expect(keys(shipment!.items[0]!)).toEqual(keys(item));
    expect(shipment!.timeline.length).toBeGreaterThan(0);
    for (const entry of shipment!.timeline) expect(keys(entry)).toEqual(keys(event));

    // ...and /docs documents the same shape.
    const docs = await request(app).get('/openapi.json');
    const documented = docs.body.components.schemas.ShipmentTracking;
    expect(keys(documented.properties)).toEqual(keys(parcel));
    expect(keys(documented.properties.items.items.properties)).toEqual(keys(item));
    expect(keys(documented.properties.timeline.items.properties)).toEqual(keys(event));
  });

  /**
   * Customer-initiated returns are frozen behind FEATURE_CUSTOMER_RETURNS (default off).
   *
   * 404 and not 403 on purpose: the feature does not exist for customers yet. A 403 would tell
   * them it exists and they are not allowed it, which is a different and untrue statement.
   */
  it('hides the customer return endpoints while the flag is off', async () => {
    const { customerReturnsEnabled } = await import('../src/config/env');
    if (customerReturnsEnabled) return;

    const order = await shippableOrder(1);
    const encoded = enc(order.orderNumber);

    for (const path of [
      `${API}/me/orders/${encoded}/returns`,
      `${API}/me/orders/${encoded}/returnable`,
    ]) {
      const response = await request(app).get(path);
      expect(response.status, path).toBe(404);
      expect(response.body.error.code).toBe('NOT_FOUND');
    }

    const posted = await request(app)
      .post(`${API}/me/orders/${encoded}/returns`)
      .send({ items: [{ orderItemId: order.itemId, qty: 1 }], reason: 'DEFECTIVE' });

    expect(posted.status).toBe(404);
  });

  it('refuses another customer\u2019s order', async () => {
    const response = await request(app).get(`${API}/me/orders/CW%2F2026-27%2F000001/shipments`);
    expect([401, 403]).toContain(response.status);
  });
});

/* ------------------------------------------------------------------ ledger */

describe('the fulfilment ledger checks', () => {
  it('asserts shipped never exceeds ordered, and fulfilled equals dispatched', async () => {
    const order = await shippableOrder(2);
    await deliverFully(order);

    const report = await ledgerIntegrityService.verifyOrder(order.orderId);
    const names = report.checks.map((check) => check.name);

    expect(names).toContain('no_foreign_shipment_items');
    expect(names.some((name) => name.startsWith('shipped_within_ordered_'))).toBe(true);
    expect(names.some((name) => name.startsWith('fulfilled_matches_dispatched_'))).toBe(true);

    expect(report.ok).toBe(true);
  });

  it('every SEEDED order still balances, with non-zero fulfilment', async () => {
    // Scoped to the seeded demo orders on purpose: other suites deliberately leave broken states
    // behind (a refund held for verification, say), and those are correct, not failures.
    const seeded = await prisma.order.findMany({
      where: { internalNote: { startsWith: 'seed:demo-order:' } },
      select: { id: true, orderNumber: true },
    });

    expect(seeded.length).toBeGreaterThan(0);

    const failures: { order: string; failing: string[] }[] = [];

    for (const order of seeded) {
      const report = await ledgerIntegrityService.verifyOrder(order.id);
      const bad = report.checks.filter((check) => !check.ok);

      if (bad.length > 0) {
        failures.push({ order: order.orderNumber, failing: bad.map((check) => check.name) });
      }
    }

    expect(failures).toEqual([]);

    // F5: the seed must actually have exercised fulfilment, not merely created orders.
    const seededIds = seeded.map((order) => order.id);
    const [shipments, returns, refunds, reversals] = await Promise.all([
      prisma.shipment.count({ where: { orderId: { in: seededIds } } }),
      prisma.returnRequest.count({ where: { orderId: { in: seededIds } } }),
      prisma.refund.count({ where: { orderId: { in: seededIds } } }),
      prisma.transferReversal.count({
        where: { refund: { orderId: { in: seededIds } } },
      }),
    ]);

    expect(shipments).toBeGreaterThan(0);
    expect(returns).toBeGreaterThan(0);
    expect(refunds).toBeGreaterThan(0);
    expect(reversals).toBeGreaterThan(0);
  });
});

/* ------------------------------- a partly refunded order still ships and delivers (A-078) */

describe('a refund leaves the order to its parcels (A-078)', () => {
  const ADMIN = { actorType: 'ADMIN' as const };
  const STOOL = 'mahseer-counter-stool';
  const BENCH = 'konark-storage-bench';

  beforeAll(async () => {
    for (const slug of [STOOL, BENCH]) await setStockForProduct(slug, 100);
  });

  /** One stool and one bench, paid online and confirmed. */
  async function twoLineOrder() {
    const shopper = new Shopper();

    for (const slug of [STOOL, BENCH]) {
      const product = await prisma.product.findUniqueOrThrow({
        where: { slug },
        include: { variants: { where: { deletedAt: null }, take: 1 } },
      });
      const added = await shopper.post('/cart/items', {
        productId: product.id,
        variantId: product.variants[0]!.id,
        qty: 1,
      });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
    }

    const init = await shopper.post('/checkout/init', {
      contact: { email: `a078.${Date.now()}@example.com`, phone: '919810000789' },
      shippingAddress: {
        fullName: 'Refund Buyer',
        phone: '919810000789',
        line1: '9 Marine Drive',
        city: 'Mumbai',
        state: 'Maharashtra',
        stateCode: 'MH',
        pincode: '400001',
      },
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
    await processFollowUps();

    const order = (await orderRepository.findByNumber(placed.body.data.orderNumber))!;
    const stoolProduct = await prisma.product.findUniqueOrThrow({ where: { slug: STOOL } });
    const stool = order.items.find((item) => item.productId === stoolProduct.id)!;
    const bench = order.items.find((item) => item.id !== stool.id)!;
    expect(order.status).toBe('CONFIRMED');

    return { orderId: order.id, orderNumber: order.orderNumber, stool, bench };
  }

  const approvedRefundOf = async (orderNumber: string, orderItemId: string) => {
    const refund = await refundService.request(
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
    await refundService.approve(refund.id, ADMIN);
    return refund;
  };

  const stateOf = (orderId: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { status: true, paymentStatus: true, fulfillmentStatus: true },
    });

  const parcelLines = async (shipmentNumber: string) =>
    (
      await prisma.shipment.findUniqueOrThrow({
        where: { shipmentNumber },
        include: { items: true },
      })
    ).items.map((item) => item.orderItemId);

  /** The "delivered" messages the order's changes wrote: its `notification.order` outbox rows. */
  const deliveredMessages = async (orderId: string) =>
    (
      await prisma.outboxEvent.findMany({
        where: { topic: 'notification.order', aggregateId: orderId },
      })
    ).filter(
      (row) => (JSON.parse(row.payloadJson) as { event: string }).event === 'ORDER_DELIVERED',
    );

  /**
   * A-209 - the worker's drain, past the back-off: delivers the derivations of the order a refund
   * owed and the process did not finish (what a restarted API's worker would deliver).
   */
  async function drainDerivations(orderId: string) {
    await outbox.settled();
    const rows = await prisma.outboxEvent.findMany({
      where: { topic: 'order.followParcels', aggregateId: orderId },
      select: { id: true },
    });
    expect(rows.length, 'the refund owes the order its derivation, as a row').toBeGreaterThan(0);
    await deliver({
      owner: 'a209-drain',
      includeWorkerOnly: true,
      ids: rows.map((row) => row.id),
      now: () => new Date(Date.now() + (env.OUTBOX_RETRY_MAX_SECONDS + 60) * 1_000),
    });
    expect(
      await prisma.outboxEvent.count({
        where: { topic: 'order.followParcels', aggregateId: orderId, status: { not: 'DONE' } },
      }),
      'every derivation it owed is done',
    ).toBe(0);
  }

  /** The order's derivation fails once (a deadlock, a restart between the commit and it). */
  const deriveFailsOnce = () =>
    vi
      .spyOn(shipmentService, 'syncOrderStatus')
      .mockRejectedValueOnce(new Error('the order could not be derived'));

  it('ships and delivers the rest of an order whose line was refunded before dispatch', async () => {
    const order = await twoLineOrder();
    const refund = await approvedRefundOf(order.orderNumber, order.stool.id);
    await refundService.execute(refund.id);

    expect(refund.items[0]).toMatchObject({ orderItemId: order.stool.id, withdrawnQty: 1 });
    expect(await stateOf(order.orderId)).toMatchObject({
      status: 'CONFIRMED',
      paymentStatus: 'PARTIALLY_REFUNDED',
    });

    // Money went back, so the rest is settled refund by refund, never by cancelling the whole.
    const cancel = await post(superAdmin, `/orders/${order.orderId}/cancel`, {
      reason: 'CUSTOMER_REQUEST',
    });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(409);
    expect(cancel.body.error.details.reason).toBe('REFUNDED');

    // "Everything still owed" is the bench alone: the refunded stool never ships.
    const shipmentNumber = await deliverFully(order);
    expect(await parcelLines(shipmentNumber)).toEqual([order.bench.id]);

    expect(await stateOf(order.orderId)).toEqual({
      status: 'DELIVERED',
      paymentStatus: 'PARTIALLY_REFUNDED',
      fulfillmentStatus: 'FULFILLED',
    });
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(order.orderId), {
      mustInclude: ['shipped_within_ordered_', 'fulfilled_matches_dispatched_'],
    });
  });

  it('delivers the order when the last unit still owed is refunded instead of shipped', async () => {
    const order = await twoLineOrder();
    await deliverFully(order, [{ orderItemId: order.bench.id, qty: 1 }]);
    expect((await stateOf(order.orderId)).status).not.toBe('DELIVERED');

    const refund = await approvedRefundOf(order.orderNumber, order.stool.id);
    await refundService.execute(refund.id);
    // A-209 - the booking owes the order its derivation: delivered once the booking committed.
    await outbox.settled();

    expect(await stateOf(order.orderId)).toEqual({
      status: 'DELIVERED',
      paymentStatus: 'PARTIALLY_REFUNDED',
      fulfillmentStatus: 'FULFILLED',
    });
  });

  it('takes nothing off the shipping for a return’s refund, whose units came back', async () => {
    const order = await twoLineOrder();
    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.stool.id, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        includeShipping: false,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      ADMIN,
      { clientReference: `${order.orderNumber}/RETURNED`, returnedGoods: true },
    );

    expect(refund.items[0]!.withdrawnQty).toBe(0);
    const listed = await get(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`);
    expect(listed.body.data.remaining).toContainEqual(
      expect.objectContaining({ orderItemId: order.stool.id, withdrawn: 0, remaining: 1 }),
    );
  });

  it('gives a failed refund’s units back to the shipping, and refuses its retry once they shipped', async () => {
    const order = await twoLineOrder();
    const refund = await approvedRefundOf(order.orderNumber, order.stool.id);

    mock.setScenario('refund-failure');
    try {
      await expect(refundService.execute(refund.id)).rejects.toThrow();
    } finally {
      mock.setScenario('success');
    }

    // FAILED gave the stool back: it goes out with the bench.
    const shipmentNumber = await deliverFully(order);
    expect((await parcelLines(shipmentNumber)).sort()).toEqual(
      [order.stool.id, order.bench.id].sort(),
    );

    // The customer now has the stool, so the retry must not also pay for it.
    await expect(refundService.execute(refund.id)).rejects.toMatchObject({
      statusCode: 409,
      code: 'REFUND_LINE_EXCEEDED',
    });
    expect(await stateOf(order.orderId)).toMatchObject({
      status: 'DELIVERED',
      paymentStatus: 'CAPTURED',
    });
  });

  it('owes a unit again when its refund fails after the order was fulfilled without it', async () => {
    // The Phase 3 sweep: the fulfilment kept saying FULFILLED until the next parcel changed.
    const order = await twoLineOrder();
    await deliverFully(order, [{ orderItemId: order.bench.id, qty: 1 }]);
    const refund = await approvedRefundOf(order.orderNumber, order.stool.id);
    await refundService.execute(refund.id);
    await outbox.settled();
    expect((await stateOf(order.orderId)).fulfillmentStatus).toBe('FULFILLED');

    // Razorpay reports the processed refund failed after all (A-013).
    await refundService.settleFailed(refund.id, 'Razorpay answered that this refund failed.');
    await outbox.settled();

    expect(await stateOf(order.orderId)).toMatchObject({
      paymentStatus: 'CAPTURED',
      fulfillmentStatus: 'PARTIALLY_FULFILLED',
    });
    const listed = await get(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`);
    expect(listed.body.data.remaining).toContainEqual(
      expect.objectContaining({ orderItemId: order.stool.id, withdrawn: 0, remaining: 1 }),
    );
  });

  it('delivers the order when the derivation its refund owes fails once (A-209)', async () => {
    const order = await twoLineOrder();
    await deliverFully(order, [{ orderItemId: order.bench.id, qty: 1 }]);
    expect((await stateOf(order.orderId)).status).not.toBe('DELIVERED');
    const refund = await approvedRefundOf(order.orderNumber, order.stool.id);

    const derive = deriveFailsOnce();
    try {
      // The refund is booked whatever its derivation does afterwards.
      expect((await refundService.execute(refund.id))?.status).toBe('PROCESSED');
      await outbox.settled();
      expect(derive).toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
    await drainDerivations(order.orderId);

    expect(await stateOf(order.orderId)).toEqual({
      status: 'DELIVERED',
      paymentStatus: 'PARTIALLY_REFUNDED',
      fulfillmentStatus: 'FULFILLED',
    });
    expect(await deliveredMessages(order.orderId), 'the customer is told once').toHaveLength(1);
  });

  it('owes the unit again when the derivation a failed refund owes fails once (A-209)', async () => {
    const order = await twoLineOrder();
    await deliverFully(order, [{ orderItemId: order.bench.id, qty: 1 }]);
    const refund = await approvedRefundOf(order.orderNumber, order.stool.id);
    await refundService.execute(refund.id);
    await outbox.settled();
    expect((await stateOf(order.orderId)).fulfillmentStatus).toBe('FULFILLED');

    const derive = deriveFailsOnce();
    try {
      // Razorpay reports the processed refund failed after all (A-013).
      await refundService.settleFailed(refund.id, 'Razorpay answered that this refund failed.');
      await outbox.settled();
      expect(derive).toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
    await drainDerivations(order.orderId);

    expect(await stateOf(order.orderId)).toMatchObject({
      paymentStatus: 'CAPTURED',
      fulfillmentStatus: 'PARTIALLY_FULFILLED',
    });
    const listed = await get(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`);
    expect(listed.body.data.remaining).toContainEqual(
      expect.objectContaining({ orderItemId: order.stool.id, withdrawn: 0, remaining: 1 }),
    );
  });

  it('puts each unit in one parcel when two parcels of everything are drafted at once', async () => {
    const order = await twoLineOrder();

    const drafted = await Promise.all(
      [1, 2].map(() =>
        post(superAdmin, `/orders/${enc(order.orderNumber)}/shipments`, { manual: true }),
      ),
    );

    expect(drafted.map((response) => response.status).sort()).toEqual([201, 422]);
    const parcelled = await prisma.shipmentItem.aggregate({
      where: { shipment: { orderId: order.orderId, status: { not: 'CANCELLED' } } },
      _sum: { qty: true },
    });
    expect(parcelled._sum.qty).toBe(2);
  });

  it('lets an order a refund left PARTIALLY_REFUNDED before Phase 3 ship and follow its parcels', async () => {
    const order = await twoLineOrder();
    const refund = await approvedRefundOf(order.orderNumber, order.stool.id);
    await refundService.execute(refund.id);
    // Where refunds used to leave it: a status no parcel could move.
    await prisma.order.update({
      where: { id: order.orderId },
      data: { status: 'PARTIALLY_REFUNDED' },
    });

    const shipmentNumber = await deliverFully(order);

    expect(await parcelLines(shipmentNumber)).toEqual([order.bench.id]);
    expect((await stateOf(order.orderId)).status).toBe('DELIVERED');
  });

  it('corrects only the payment state of an order refunded before Phase 3, after a dry run', async () => {
    const order = await twoLineOrder();
    const refund = await approvedRefundOf(order.orderNumber, order.stool.id);
    await refundService.execute(refund.id);
    // Refunded while out for delivery before A-078: the status could not move, so neither did
    // the payment's state.
    await prisma.order.update({
      where: { id: order.orderId },
      data: { status: 'OUT_FOR_DELIVERY', paymentStatus: 'CAPTURED' },
    });
    const correction = {
      orderNumber: order.orderNumber,
      from: 'CAPTURED',
      to: 'PARTIALLY_REFUNDED',
    };

    const dryRun = await refundService.correctPaymentStatuses({ apply: false });
    expect(dryRun.corrections).toContainEqual(correction);
    expect(await stateOf(order.orderId)).toMatchObject({
      status: 'OUT_FOR_DELIVERY',
      paymentStatus: 'CAPTURED',
    });

    const applied = await refundService.correctPaymentStatuses({ apply: true });
    expect(applied.failures).toEqual([]);
    expect(applied.corrections).toContainEqual(correction);
    expect(await stateOf(order.orderId)).toMatchObject({
      status: 'OUT_FOR_DELIVERY',
      paymentStatus: 'PARTIALLY_REFUNDED',
    });

    const again = await refundService.correctPaymentStatuses({ apply: true });
    expect(again.corrections.map((entry) => entry.orderNumber)).not.toContain(order.orderNumber);
  });

  it('corrects every order in one run, also when a correction takes an order out of the pages (A-206)', async () => {
    const orders = [await twoLineOrder(), await twoLineOrder(), await twoLineOrder()];
    // A payment state no booked refund explains: each correction (back to CAPTURED) takes the
    // order out of the filter the pages are read with.
    for (const order of orders) {
      await prisma.order.update({
        where: { id: order.orderId },
        data: { paymentStatus: 'REFUNDED' },
      });
    }

    const applied = await refundService.correctPaymentStatuses({ apply: true, batch: 1 });

    expect(applied.failures).toEqual([]);
    for (const order of orders) {
      expect(applied.corrections).toContainEqual({
        orderNumber: order.orderNumber,
        from: 'REFUNDED',
        to: 'CAPTURED',
      });
      expect((await stateOf(order.orderId)).paymentStatus).toBe('CAPTURED');
    }
  });
});

/* ------------------------------------------------- cash on delivery (A-007) */

describe('cash on delivery is collected once, whatever happens to the parcels (A-007)', () => {
  const LINES = ['mahseer-counter-stool', 'konark-storage-bench'];

  beforeAll(async () => {
    for (const slug of LINES) await setStockForProduct(slug, 100);
  });

  /** Two lines, COD: confirmed the moment it is placed, with the whole amount still due. */
  async function codOrder() {
    const shopper = new Shopper();

    for (const slug of LINES) {
      const product = await prisma.product.findUniqueOrThrow({
        where: { slug },
        include: { variants: { where: { deletedAt: null }, take: 1 } },
      });
      const added = await shopper.post('/cart/items', {
        productId: product.id,
        variantId: product.variants[0]!.id,
        qty: 1,
      });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
    }

    const init = await shopper.post('/checkout/init', {
      contact: { email: `a007.${Date.now()}@example.com`, phone: '919810000456' },
      shippingAddress: {
        fullName: 'COD Buyer',
        phone: '919810000456',
        line1: '9 Marine Drive',
        city: 'Mumbai',
        state: 'Maharashtra',
        stateCode: 'MH',
        pincode: '400001',
      },
      sameAsShipping: true,
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);

    const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'COD',
    });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);

    const order = (await orderRepository.findByNumber(placed.body.data.orderNumber))!;
    expect(order.items).toHaveLength(2);
    expect(order.duePaise).toBeGreaterThan(0);
    return order;
  }

  const draft = (orderNumber: string, orderItemId: string) =>
    post(superAdmin, `/orders/${enc(orderNumber)}/shipments`, {
      manual: true,
      items: [{ orderItemId, qty: 1 }],
    });

  /** What the parcels still going to the customer will collect, and how many of them collect. */
  async function collecting(orderId: string) {
    const parcels = await prisma.shipment.findMany({
      where: {
        orderId,
        direction: 'FORWARD',
        status: { notIn: ['CANCELLED', 'RTO_DELIVERED', 'LOST'] },
      },
    });
    return {
      totalPaise: parcels.reduce((sum, parcel) => sum + parcel.codAmountPaise, 0),
      carriers: parcels.filter((parcel) => parcel.codAmountPaise > 0).length,
    };
  }

  const codOf = async (shipmentNumber: string) =>
    (await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } })).codAmountPaise;

  it('moves the amount off a cancelled or lost parcel, and never puts it on two', async () => {
    const order = await codOrder();
    const [first, second] = order.items;
    const once = { totalPaise: order.duePaise, carriers: 1 };

    const s1 = await draft(order.orderNumber, first!.id);
    const s2 = await draft(order.orderNumber, second!.id);
    expect([s1.status, s2.status], JSON.stringify([s1.body, s2.body])).toEqual([201, 201]);
    expect(await collecting(order.id)).toEqual(once);

    // The parcel carrying the cash is cancelled and its line drafted again.
    const cancelled = await post(
      superAdmin,
      `/shipments/${enc(s1.body.data.shipmentNumber)}/cancel`,
      { reason: 'Damaged while packing' },
    );
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const s3 = await draft(order.orderNumber, first!.id);
    expect(s3.status, JSON.stringify(s3.body)).toBe(201);
    expect(await collecting(order.id), 'after a cancel and a re-draft').toEqual(once);

    // The first parcel handed to a courier collects it all...
    const s3Number = s3.body.data.shipmentNumber as string;
    const s2Number = s2.body.data.shipmentNumber as string;
    const awb = await post(superAdmin, `/shipments/${enc(s3Number)}/awb`, {
      manualAwb: `A007-${Date.now()}`,
      manualCourierName: 'Own truck',
    });
    expect(awb.status, JSON.stringify(awb.body)).toBe(200);
    expect(await codOf(s3Number)).toBe(order.duePaise);
    expect(await collecting(order.id)).toEqual(once);

    // ...and when it is lost on the way, the cash moves to the parcel still with us.
    for (const status of ['PICKED_UP', 'LOST']) {
      const moved = await post(superAdmin, `/shipments/${enc(s3Number)}/status`, {
        status,
        isCustomerVisible: true,
      });
      expect(moved.status, `${status}: ${JSON.stringify(moved.body)}`).toBe(200);
    }
    expect(await codOf(s2Number)).toBe(order.duePaise);
    expect(await collecting(order.id), 'after the courier lost the collecting parcel').toEqual(
      once,
    );

    expectLedgerOk(await ledgerIntegrityService.verifyOrder(order.id), {
      mustInclude: ['cod_allocated_equals_due'],
    });
  });

  it('puts the amount on one parcel when two are drafted at the same moment', async () => {
    const order = await codOrder();
    const [first, second] = order.items;

    const drafted = await Promise.all([
      draft(order.orderNumber, first!.id),
      draft(order.orderNumber, second!.id),
    ]);
    expect(
      drafted.map((response) => response.status),
      JSON.stringify(drafted.map((response) => response.body)),
    ).toEqual([201, 201]);

    expect(await collecting(order.id)).toEqual({ totalPaise: order.duePaise, carriers: 1 });
  });
});

/* ------------------------------------------- cash collected on delivery (A-038) */

describe('the cash collected on delivery is recorded once, and a COD refund is paid by staff (A-038)', () => {
  const LINE = 'mahseer-counter-stool';
  const DAY_MS = 24 * 60 * 60_000;
  let sequence = 0;

  beforeAll(async () => {
    await setStockForProduct(LINE, 100);
  });

  /** One line on cash on delivery, from a buyer nobody has seen (so no COD cap is near). */
  async function placeCod() {
    sequence += 1;
    const phone = `9197${String(Date.now() % 1_000_000).padStart(6, '0')}${sequence % 10}${sequence % 7}`;
    const shopper = new Shopper();
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: LINE },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    const added = await shopper.post('/cart/items', {
      productId: product.id,
      variantId: product.variants[0]!.id,
      qty: 1,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);

    const init = await shopper.post('/checkout/init', {
      contact: { email: `a038.${Date.now()}.${sequence}@example.com`, phone },
      shippingAddress: {
        fullName: 'Cash Buyer',
        phone,
        line1: '9 Marine Drive',
        city: 'Mumbai',
        state: 'Maharashtra',
        stateCode: 'MH',
        pincode: '400001',
      },
      sameAsShipping: true,
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);

    const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'COD',
    });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    return (await orderRepository.findByNumber(placed.body.data.orderNumber as string))!;
  }

  /** ...delivered by our own truck: its cash now in the crew's hands. */
  async function deliveredCod() {
    const order = await placeCod();
    await deliverFully({ orderNumber: order.orderNumber } as PaidOrderFixture);
    return (await orderRepository.findById(order.id))!;
  }

  function collect(
    session: Session,
    orderId: string,
    body: Record<string, unknown> = {},
    key: string | null = `cod-${orderId}`,
  ) {
    const req = request(app)
      .post(`${ADMIN_API}/orders/${orderId}/cod-collected`)
      .set('Cookie', session.header)
      .set('X-CSRF-Token', session.csrf);
    return (key ? req.set('Idempotency-Key', key) : req).send(body);
  }

  const stockOf = (variantId: string) =>
    prisma.productVariant.findUniqueOrThrow({
      where: { id: variantId },
      select: { stockQty: true, reservedQty: true },
    });

  it('records the cash once: the payment and the money move, nothing else does', async () => {
    const order = await deliveredCod();
    expect(order).toMatchObject({ status: 'DELIVERED', paidPaise: 0, paymentStatus: 'PENDING' });
    const variantId = order.items[0]!.variantId!;
    const before = {
      stock: await stockOf(variantId),
      transfers: await prisma.paymentTransfer.count({ where: { payment: { orderId: order.id } } }),
      refunds: await prisma.refund.count({ where: { orderId: order.id } }),
      history: await prisma.orderStatusHistory.count({ where: { orderId: order.id } }),
    };

    const keyless = await collect(superAdmin, order.id, {}, null);
    expect(keyless.status, JSON.stringify(keyless.body)).toBe(422);

    const collected = await collect(superAdmin, order.id, {
      amountPaise: order.duePaise,
      reference: 'RUN-0412',
    });
    expect(collected.status, JSON.stringify(collected.body)).toBe(200);
    expect(collected.body.data).toMatchObject({
      orderId: order.id,
      amountPaise: order.grandTotalPaise,
      reference: 'RUN-0412',
    });

    const after = (await orderRepository.findById(order.id))!;
    expect(after).toMatchObject({
      status: 'DELIVERED',
      fulfillmentStatus: order.fulfillmentStatus,
      paidPaise: order.grandTotalPaise,
      duePaise: 0,
      paymentStatus: 'CAPTURED',
    });
    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: order.id, provider: 'COD' },
    });
    expect(payment).toMatchObject({
      status: 'CAPTURED',
      capturedPaise: order.grandTotalPaise,
      collectionReference: 'RUN-0412',
    });
    expect(payment.collectedById).toEqual(expect.any(String));

    // Nothing but the money moved: no stock, no Route transfer, no refund, no status.
    expect(await stockOf(variantId)).toEqual(before.stock);
    expect(await prisma.paymentTransfer.count({ where: { payment: { orderId: order.id } } })).toBe(
      before.transfers,
    );
    expect(await prisma.refund.count({ where: { orderId: order.id } })).toBe(before.refunds);
    expect(await prisma.orderStatusHistory.count({ where: { orderId: order.id } })).toBe(
      before.history,
    );
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(order.id), {
      mustInclude: [
        'cod_allocated_equals_due',
        'paid_equals_captured',
        'payment_status_matches_order',
      ],
    });
    expect(
      await prisma.auditLog.count({
        where: { entity: 'Order', entityId: order.id, meta: { contains: 'COD_COLLECTED' } },
      }),
    ).toBe(1);

    // The same click again replays its answer; a new one is refused.
    const replay = await collect(superAdmin, order.id, {
      amountPaise: order.duePaise,
      reference: 'RUN-0412',
    });
    expect(replay.status).toBe(200);
    expect(replay.headers['idempotent-replay']).toBe('true');
    const again = await collect(
      superAdmin,
      order.id,
      { reference: 'RUN-0413' },
      `again-${order.id}`,
    );
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(again.body.error.code).toBe('COD_ALREADY_COLLECTED');
  });

  it('refuses cash that is not due on delivery, another sum, and staff without the permission', async () => {
    const undelivered = await placeCod();
    const early = await collect(superAdmin, undelivered.id);
    expect(early.status, JSON.stringify(early.body)).toBe(409);
    expect(early.body.error).toMatchObject({
      code: 'COD_NOT_COLLECTABLE',
      details: { status: 'CONFIRMED' },
    });

    const online = await shippableOrder(1);
    const notCod = await collect(superAdmin, online.orderId);
    expect(notCod.status, JSON.stringify(notCod.body)).toBe(409);
    expect(notCod.body.error.code).toBe('NOT_A_COD_ORDER');

    const delivered = await deliveredCod();
    const otherSum = await collect(superAdmin, delivered.id, {
      amountPaise: delivered.duePaise - 100,
    });
    expect(otherSum.status, JSON.stringify(otherSum.body)).toBe(422);
    expect(otherSum.body.error).toMatchObject({
      code: 'COD_AMOUNT_MISMATCH',
      details: { duePaise: delivered.duePaise, field: 'amountPaise' },
    });

    const denied = await collect(readOnly, delivered.id);
    expect(denied.status).toBe(403);
    expect((await orderRepository.findById(delivered.id))!.paidPaise).toBe(0);
  });

  it('lists delivered COD cash nobody recorded after the days the settings allow', async () => {
    const order = await deliveredCod();
    // Delivered four days ago: past the default three.
    await prisma.orderStatusHistory.updateMany({
      where: { orderId: order.id, toStatus: 'DELIVERED' },
      data: { createdAt: new Date(Date.now() - 4 * DAY_MS) },
    });

    const listed = await get(superAdmin, '/payments/attention');
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.data.cod).toContainEqual(
      expect.objectContaining({
        kind: 'COD_UNCOLLECTED',
        orderId: order.id,
        duePaise: order.duePaise,
        daysSinceDelivery: 4,
        canRetry: false,
      }),
    );

    expect((await collect(superAdmin, order.id)).status).toBe(200);
    const cleared = await get(superAdmin, '/payments/attention');
    expect(
      (cleared.body.data.cod as { orderId: string }[]).map((entry) => entry.orderId),
    ).not.toContain(order.id);
  });

  it('refunds a COD order by recording the payout staff made, and calls no provider', async () => {
    const order = await deliveredCod();
    expect((await collect(superAdmin, order.id)).status).toBe(200);

    const requested = await post(superAdmin, `/orders/${enc(order.orderNumber)}/refunds`, {
      lines: [{ orderItemId: order.items[0]!.id, qty: 1 }],
      reason: 'CUSTOMER_REQUEST',
      restock: false,
      reversalPolicy: 'PROPORTIONAL',
    });
    expect(requested.status, JSON.stringify(requested.body)).toBe(201);
    const refundId = requested.body.data.id as string;
    expect((await post(superAdmin, `/refunds/${refundId}/approve`, {})).status).toBe(200);

    const unrecorded = await post(superAdmin, `/refunds/${refundId}/execute`, {});
    expect(unrecorded.status, JSON.stringify(unrecorded.body)).toBe(422);
    expect(unrecorded.body.error.code).toBe('PAYOUT_REFERENCE_REQUIRED');

    const paid = await post(superAdmin, `/refunds/${refundId}/execute`, {
      payout: { method: 'UPI', reference: 'UTR412345678901' },
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.data).toMatchObject({
      status: 'PROCESSED',
      providerRefundId: null,
      payoutMethod: 'UPI',
      payoutReference: 'UTR412345678901',
    });
    expect((await orderRepository.findById(order.id))!.refundedPaise).toBe(
      paid.body.data.amountPaise as number,
    );
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(order.id));
  });

  it('refuses a payout reference on a refund Razorpay makes', async () => {
    const online = await shippableOrder(1);
    const requested = await post(superAdmin, `/orders/${enc(online.orderNumber)}/refunds`, {
      lines: [{ orderItemId: online.itemId, qty: 1 }],
      reason: 'CUSTOMER_REQUEST',
      restock: false,
      reversalPolicy: 'PROPORTIONAL',
    });
    expect(requested.status, JSON.stringify(requested.body)).toBe(201);
    const refundId = requested.body.data.id as string;
    expect((await post(superAdmin, `/refunds/${refundId}/approve`, {})).status).toBe(200);

    const refused = await post(superAdmin, `/refunds/${refundId}/execute`, {
      payout: { method: 'BANK_TRANSFER', reference: 'NEFTREF0001' },
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error.code).toBe('PAYOUT_NOT_EXPECTED');
  });
});
