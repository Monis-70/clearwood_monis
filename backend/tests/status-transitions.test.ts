import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ShipmentStatus } from '@shared/enums';
import { istDateString, istDayStart, istLocalToInstant, istNextDayStart } from '@shared/time';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { outbox, runInTransaction } from '../src/events/outbox';
import { auditService } from '../src/modules/auth/audit.service';
import { passwordService } from '../src/modules/auth/password.service';
import { returnService } from '../src/modules/fulfilment/return.service';
import { withinReturnWindow } from '../src/modules/fulfilment/returnStateMachine';
import { shipmentService } from '../src/modules/fulfilment/shipment.service';
import { trackingService } from '../src/modules/fulfilment/tracking.service';
import { ledgerIntegrityService } from '../src/modules/orders/ledgerIntegrity.service';
import { orderStateMachine } from '../src/modules/orders/orderStateMachine';
import { refundService } from '../src/modules/payments/refund/refund.service';
import { orderRepository } from '../src/repositories/order.repository';
import { returnRepository } from '../src/repositories/return.repository';
import {
  pickupLocationRepository,
  shipmentRepository,
  shippingProviderRepository,
} from '../src/repositories/shipment.repository';
import { resetClock, setClock } from '../src/utils/clock';

import { expectLedgerOk } from './helpers/ledger';
import { placeAndPayOrder, Shopper } from './helpers/paidOrder';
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

/* ------------------------------- A-041: parcels and returns move by compare-and-set */

const STAFF = { actorType: 'ADMIN' as const, actorId: null, actorName: 'Transitions test' };

let codSequence = 0;

/** A cash-on-delivery order (confirmed at once, nothing paid) from a buyer nobody has seen. */
async function codOrder(qty = 1) {
  codSequence += 1;
  const phone = `9195${String(Date.now() % 1_000_000).padStart(6, '0')}${codSequence % 10}${codSequence % 7}`;
  const shopper = new Shopper();
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug: SLUG },
    include: { variants: { where: { deletedAt: null }, take: 1 } },
  });
  const added = await shopper.post('/cart/items', {
    productId: product.id,
    variantId: product.variants[0]!.id,
    qty,
  });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  const init = await shopper.post('/checkout/init', {
    contact: { email: `transitions.${Date.now()}.${codSequence}@example.com`, phone },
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

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Holds each of the first two reads of `repository.findByNumber` until both have happened, so two
 * moves are decided from the same reading before either writes: the race is real every time.
 */
function bothReadFirst(repository: { findByNumber(number: string): Promise<unknown> }) {
  const real = repository.findByNumber.bind(repository);
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));

  vi.spyOn(repository, 'findByNumber').mockImplementation(async (number: string) => {
    const row = await real(number);
    if (arrived < 2) {
      arrived += 1;
      if (arrived === 2) release();
      await gate;
    }
    return row as never;
  });
}

/** A paid order's parcel, hand-arranged, moved through `steps` by staff. */
async function parcelThrough(
  steps: ShipmentStatus[],
  qty = 2,
): Promise<{ shipmentNumber: string; orderId: string; orderNumber: string; itemId: string }> {
  const paid = await placeAndPayOrder({ qty, slug: SLUG });
  const shipment = await shipmentService.create(paid.orderNumber, { manual: true }, STAFF);
  await shipmentService.assignAwb(
    shipment.shipmentNumber,
    { manualAwb: `A041-${Date.now()}`, manualCourierName: 'Own truck' },
    STAFF,
  );
  for (const status of steps) {
    await trackingService.setStatus(
      shipment.shipmentNumber,
      { status, isCustomerVisible: true },
      STAFF,
    );
  }
  return {
    shipmentNumber: shipment.shipmentNumber,
    orderId: paid.orderId,
    orderNumber: paid.orderNumber,
    itemId: paid.itemId,
  };
}

describe('a parcel moves by compare-and-set on the status it was read in (A-041)', () => {
  it('lets one of two moves decided on the same IN_TRANSIT reading land', async () => {
    const { shipmentNumber } = await parcelThrough(['PICKED_UP', 'IN_TRANSIT']);
    bothReadFirst(shipmentRepository);

    const moves = await Promise.allSettled([
      trackingService.setStatus(
        shipmentNumber,
        { status: 'DELIVERED', isCustomerVisible: true },
        STAFF,
      ),
      trackingService.setStatus(
        shipmentNumber,
        { status: 'OUT_FOR_DELIVERY', isCustomerVisible: true },
        STAFF,
      ),
    ]);
    vi.restoreAllMocks();

    const refused = moves.filter((move) => move.status === 'rejected');
    expect(refused, 'exactly one of the two moves lands').toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({
      statusCode: 409,
      code: 'SHIPMENT_CHANGED',
      details: { from: 'IN_TRANSIT' },
    });

    const winner = moves[0]!.status === 'fulfilled' ? 'DELIVERED' : 'OUT_FOR_DELIVERY';
    const parcel = await prisma.shipment.findUniqueOrThrow({
      where: { shipmentNumber },
      include: { events: true },
    });
    expect(parcel.status).toBe(winner);
    // Only the winner's step is on the timeline.
    expect(
      parcel.events
        .map((event) => event.status)
        .filter((status) => status === 'DELIVERED' || status === 'OUT_FOR_DELIVERY'),
    ).toEqual([winner]);
  });

  it('lists every status move of a parcel in its History, as its timeline shows (UX-45)', async () => {
    const { shipmentNumber } = await parcelThrough(['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const parcel = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });

    const rows = await prisma.auditLog.findMany({
      where: { entity: 'Shipment', entityId: parcel.id },
      orderBy: { createdAt: 'asc' },
    });
    const moves = rows
      .map((row) => JSON.parse(row.changesJson ?? 'null') as { after?: { status?: string } } | null)
      .map((changes) => changes?.after?.status)
      .filter((status): status is string => status !== undefined);

    // G1: a parcel packed, booked, collected, out and delivered.
    expect([...moves].sort()).toEqual(
      ['READY', 'AWB_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED'].sort(),
    );
  });
});

describe('a docket and a pickup day come only from their own routes, and a move never drops its data (A-041)', () => {
  /** A paid order's hand-arranged parcel, packed and not booked yet. */
  async function packedParcel() {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const drafted = await shipmentService.create(paid.orderNumber, { manual: true }, STAFF);
    await trackingService.setStatus(
      drafted.shipmentNumber,
      { status: 'READY', isCustomerVisible: false },
      STAFF,
    );
    return drafted;
  }

  /** What the status route used to allow: a parcel at AWB_ASSIGNED with no docket on it. */
  async function bookedWithoutDocket() {
    const parcel = await packedParcel();
    await prisma.shipment.update({ where: { id: parcel.id }, data: { status: 'AWB_ASSIGNED' } });
    return parcel;
  }

  function offered(data: { allowedActions: { action: string; toStatuses?: string[] }[] }) {
    return {
      actions: data.allowedActions.map((entry) => entry.action),
      toStatuses:
        data.allowedActions.find((entry) => entry.action === 'CHANGE_STATUS')?.toStatuses ?? [],
    };
  }

  const docket = (prefix: string) => `${prefix}-${Date.now().toString(36).toUpperCase()}`;

  it('refuses AWB_ASSIGNED and PICKUP_SCHEDULED on the status route, and never offers them there', async () => {
    const parcel = await packedParcel();
    const path = `/shipments/${enc(parcel.shipmentNumber)}`;

    const ready = await get(path);
    expect(offered(ready.body.data).toStatuses).not.toContain('AWB_ASSIGNED');
    expect(offered(ready.body.data).actions).toContain('ASSIGN_AWB');

    const typed = await post(`${path}/status`, { status: 'AWB_ASSIGNED', isCustomerVisible: true });
    expect(typed.status, JSON.stringify(typed.body)).toBe(422);
    expect(typed.body.error).toMatchObject({
      code: 'STATUS_REQUIRES_ACTION',
      details: { from: 'READY', to: 'AWB_ASSIGNED', action: 'ASSIGN_AWB' },
    });

    const booked = await post(`${path}/awb`, {
      manualAwb: docket('R1A'),
      manualCourierName: 'Own truck',
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(200);
    expect(offered(booked.body.data).toStatuses).not.toContain('PICKUP_SCHEDULED');
    expect(offered(booked.body.data).actions).toContain('SCHEDULE_PICKUP');

    const scheduled = await post(`${path}/status`, {
      status: 'PICKUP_SCHEDULED',
      isCustomerVisible: true,
    });
    expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(422);
    expect(scheduled.body.error).toMatchObject({
      code: 'STATUS_REQUIRES_ACTION',
      details: { from: 'AWB_ASSIGNED', to: 'PICKUP_SCHEDULED', action: 'SCHEDULE_PICKUP' },
    });

    const row = await prisma.shipment.findUniqueOrThrow({
      where: { id: parcel.id },
      include: { events: { orderBy: { occurredAt: 'asc' } } },
    });
    expect(row.status).toBe('AWB_ASSIGNED');
    expect(row.events.map((event) => event.status)).toEqual(['DRAFT', 'READY', 'AWB_ASSIGNED']);
  });

  it("books a hand-arranged parcel's pickup day through the pickup route, and books it again", async () => {
    const parcel = await packedParcel();
    const path = `/shipments/${enc(parcel.shipmentNumber)}`;
    expect(
      (await post(`${path}/awb`, { manualAwb: docket('R1P'), manualCourierName: 'Own truck' }))
        .status,
    ).toBe(200);

    const day = istDateString(new Date(Date.now() + 3 * 86_400_000));
    const first = await post(`${path}/pickup`, { pickupDate: day });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({
      status: 'PICKUP_SCHEDULED',
      pickupScheduledAt: istDayStart(day).toISOString(),
    });

    const later = istDateString(new Date(Date.now() + 5 * 86_400_000));
    const again = await post(`${path}/pickup`, { pickupDate: later });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.data.pickupScheduledAt).toBe(istDayStart(later).toISOString());
    expect(
      (await prisma.shipment.findUniqueOrThrow({ where: { id: parcel.id } })).pickupScheduledAt,
    ).toEqual(istDayStart(later));
  });

  it('stores the docket the AWB route gives a parcel left at AWB_ASSIGNED without one', async () => {
    const parcel = await bookedWithoutDocket();
    const path = `/shipments/${enc(parcel.shipmentNumber)}`;
    expect(offered((await get(path)).body.data).actions).toContain('ASSIGN_AWB');

    const awb = docket('R1L');
    const booked = await post(`${path}/awb`, { manualAwb: awb, manualCourierName: 'Own truck' });
    expect(booked.status, JSON.stringify(booked.body)).toBe(200);
    expect(booked.body.data).toMatchObject({
      status: 'AWB_ASSIGNED',
      awbNumber: awb,
      courierName: 'Own truck',
    });

    const row = await prisma.shipment.findUniqueOrThrow({
      where: { id: parcel.id },
      include: { events: { orderBy: { occurredAt: 'asc' } } },
    });
    expect(row.awbNumber).toBe(awb);
    expect(row.events.at(-1)).toMatchObject({
      status: 'AWB_ASSIGNED',
      description: `AWB ${awb} recorded for Own truck`,
    });
    const audits = await prisma.auditLog.findMany({
      where: { entity: 'Shipment', entityId: parcel.id },
    });
    expect(
      audits.some(
        (audit) =>
          (JSON.parse(audit.changesJson ?? '{}') as { after?: { awbNumber?: string } }).after
            ?.awbNumber === awb,
      ),
      'the docket is in the parcel History',
    ).toBe(true);
  });

  for (const start of ['READY', 'AWB_ASSIGNED without a docket'] as const) {
    it(`gives one of two dockets typed at once for a parcel ${start} the parcel, and the other 409`, async () => {
      const parcel = start === 'READY' ? await packedParcel() : await bookedWithoutDocket();
      const path = `/shipments/${enc(parcel.shipmentNumber)}/awb`;
      const dockets = [docket('R1X'), docket('R1Y')];
      bothReadFirst(shipmentRepository);

      const answers = await Promise.all(
        dockets.map((manualAwb) => post(path, { manualAwb, manualCourierName: 'Own truck' })),
      );
      vi.restoreAllMocks();

      expect(
        answers.map((answer) => answer.status).sort(),
        JSON.stringify(answers.map((a) => a.body)),
      ).toEqual([200, 409]);
      const won = answers.find((answer) => answer.status === 200)!;
      const lost = answers.find((answer) => answer.status === 409)!;
      const stored = won.body.data.awbNumber as string;
      expect(dockets).toContain(stored);
      expect(lost.body.error).toMatchObject({
        code: 'AWB_ALREADY_ASSIGNED',
        details: { shipmentNumber: parcel.shipmentNumber, awbNumber: stored },
      });

      const row = await prisma.shipment.findUniqueOrThrow({
        where: { id: parcel.id },
        include: { events: true },
      });
      expect(row.awbNumber).toBe(stored);
      expect(
        row.events
          .filter((event) => event.description.startsWith('AWB '))
          .map((e) => e.description),
        'only the winner is on the timeline',
      ).toEqual([`AWB ${stored} recorded for Own truck`]);
    });
  }
});

describe('a return moves by compare-and-set on the status it was read in (A-041)', () => {
  it('lets one of approve and reject decided on the same REQUESTED reading land', async () => {
    const delivered = await parcelThrough(['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const raised = await returnService.create(
      delivered.orderNumber,
      {
        reason: 'DEFECTIVE',
        resolution: 'REFUND',
        isExchange: false,
        items: [{ orderItemId: delivered.itemId, qty: 1 }],
      },
      STAFF,
    );
    bothReadFirst(returnRepository);

    const decisions = await Promise.allSettled([
      returnService.approve(raised.returnNumber, { schedulePickup: false }, STAFF),
      returnService.reject(raised.returnNumber, { reason: 'Outside the policy' }, STAFF),
    ]);
    vi.restoreAllMocks();

    const refused = decisions.filter((decision) => decision.status === 'rejected');
    expect(refused, 'exactly one decision lands').toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({
      statusCode: 409,
      code: 'RETURN_CHANGED',
      details: { from: 'REQUESTED' },
    });

    const winner = decisions[0]!.status === 'fulfilled' ? 'APPROVED' : 'REJECTED';
    const row = await prisma.returnRequest.findUniqueOrThrow({ where: { id: raised.id } });
    expect(row.status).toBe(winner);
    expect(
      await prisma.auditLog.count({
        where: { entity: 'ReturnRequest', entityId: raised.id, action: 'UPDATE' },
      }),
      'one status audit row: the move that landed',
    ).toBe(1);
  });
});

/* --------------------------------- A-042: a parcel is drafted under the order's lock, once */

describe('a parcel is drafted under the order lock, once per click (A-042)', () => {
  const draft = (orderNumber: string, body: Record<string, unknown>, key: string | null) =>
    post(`/orders/${enc(orderNumber)}/shipments`, body, key ? { 'Idempotency-Key': key } : {});

  it('ships a one-unit order once when two drafts arrive together', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });

    const drafts = await Promise.all(
      ['one', 'two'].map((tag) =>
        draft(paid.orderNumber, { manual: true }, `a042-race-${tag}-${paid.orderId}`),
      ),
    );

    expect(drafts.map((response) => response.status).sort()).toEqual([201, 422]);
    expect(drafts.find((response) => response.status === 422)!.body.error.code).toMatch(
      /^SHIPMENT_(EMPTY|OVER_QUANTITY)$/,
    );
    const shipped = await prisma.shipmentItem.aggregate({
      where: { shipment: { orderId: paid.orderId, status: { not: 'CANCELLED' } } },
      _sum: { qty: true },
    });
    expect(shipped._sum.qty).toBe(1);
  });

  it('decides under the lock: no parcel is drafted for an order cancelled meanwhile', async () => {
    // Cash on delivery: nothing was paid, so the cancel takes no unit off the shipping by a refund.
    const order = await codOrder();
    const before = (await orderRepository.findByNumber(order.orderNumber))!;
    expect(before.status).toBe('CONFIRMED');

    const cancelled = await post(`/orders/${order.id}/cancel`, { reason: 'CUSTOMER_REQUEST' });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);

    // The draft reads the order as it was before the cancel landed.
    vi.spyOn(orderRepository, 'findByNumber').mockResolvedValueOnce(before);
    const drafted = await draft(order.orderNumber, { manual: true }, `a042-late-${order.id}`);

    expect(drafted.status, JSON.stringify(drafted.body)).toBe(422);
    expect(drafted.body.error).toMatchObject({
      code: 'ORDER_NOT_SHIPPABLE',
      details: { status: 'CANCELLED' },
    });
    expect(await prisma.shipment.count({ where: { orderId: order.id } })).toBe(0);
  });

  it('needs an Idempotency-Key, so a retried click answers the parcel it drafted', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const body = { manual: true, items: [{ orderItemId: paid.itemId, qty: 1 }] };

    const keyless = await draft(paid.orderNumber, body, null);
    expect(keyless.status, JSON.stringify(keyless.body)).toBe(422);
    expect(keyless.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { header: 'idempotency-key' },
    });

    const key = `a042-retry-${paid.orderId}`;
    const first = await draft(paid.orderNumber, body, key);
    const again = await draft(paid.orderNumber, body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.body.data.shipmentNumber).toBe(first.body.data.shipmentNumber);
    expect(await prisma.shipment.count({ where: { orderId: paid.orderId } })).toBe(1);
  });
});

/* ------------------------- A-043: a parcel that came back or was lost leaves a way forward */

/** The order as the admin sees it: its status and the actions it lists (D10). */
async function orderOf(orderId: string) {
  const detail = await get(`/orders/${orderId}`);
  expect(detail.status, JSON.stringify(detail.body)).toBe(200);
  return {
    status: detail.body.data.status as string,
    actions: (detail.body.data.allowedActions as { action: string }[]).map((entry) => entry.action),
  };
}

describe('a parcel that came back or was lost leaves the order a way forward (A-043)', () => {
  /** Drafts the order's next parcel over the route, the way the admin panel does. */
  const reship = (orderNumber: string, tag: string) =>
    post(
      `/orders/${enc(orderNumber)}/shipments`,
      { manual: true },
      { 'Idempotency-Key': `a043-${tag}-${orderNumber}` },
    );

  /** Books, collects and delivers a drafted parcel. */
  async function deliver(shipmentNumber: string): Promise<void> {
    await shipmentService.assignAwb(
      shipmentNumber,
      { manualAwb: `A043-${Date.now()}`, manualCourierName: 'Own truck' },
      STAFF,
    );
    for (const status of ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const) {
      await trackingService.setStatus(shipmentNumber, { status, isCustomerVisible: true }, STAFF);
    }
  }

  it('ships again what came back to us, and the order follows the new parcel', async () => {
    // The customer refused the parcel: it came back to us.
    const refused = await parcelThrough([
      'PICKED_UP',
      'IN_TRANSIT',
      'RTO_INITIATED',
      'RTO_DELIVERED',
    ]);

    const back = await orderOf(refused.orderId);
    expect(back.status, 'nothing is out with a courier any more').toBe('PROCESSING');
    expect(back.actions).toEqual(expect.arrayContaining(['SHIP', 'CANCEL']));

    const again = await reship(refused.orderNumber, 'rto');
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.data.items).toEqual([expect.objectContaining({ qty: 2 })]);

    await deliver(again.body.data.shipmentNumber as string);
    expect((await orderOf(refused.orderId)).status).toBe('DELIVERED');
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(refused.orderId), {
      mustInclude: ['shipped_within_ordered', 'fulfilled_matches_dispatched'],
    });
  });

  it('lets staff cancel an order whose goods all came back', async () => {
    const refused = await parcelThrough([
      'PICKED_UP',
      'OUT_FOR_DELIVERY',
      'UNDELIVERED',
      'RTO_INITIATED',
      'RTO_DELIVERED',
    ]);

    const cancelled = await post(`/orders/${refused.orderId}/cancel`, {
      reason: 'CUSTOMER_REQUEST',
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data.status).toBe('CANCELLED');
  });

  it('ships again what was lost, and keeps the order shipped meanwhile', async () => {
    const lost = await parcelThrough(['PICKED_UP', 'IN_TRANSIT', 'LOST']);

    // The goods left us and never came back: the order is not put back on sale by a cancel.
    const gone = await orderOf(lost.orderId);
    expect(gone.status).toBe('SHIPPED');
    expect(gone.actions).toContain('SHIP');
    expect(gone.actions).not.toContain('CANCEL');

    const again = await reship(lost.orderNumber, 'lost');
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect((await orderOf(lost.orderId)).status, 'a replacement is on its way').toBe('SHIPPED');

    await deliver(again.body.data.shipmentNumber as string);
    expect((await orderOf(lost.orderId)).status).toBe('DELIVERED');
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(lost.orderId), {
      mustInclude: ['shipped_within_ordered'],
    });
  });

  it('follows a failed delivery attempt back to SHIPPED, and tells the customer once', async () => {
    const attempt = await parcelThrough(['PICKED_UP', 'OUT_FOR_DELIVERY', 'UNDELIVERED']);
    await outbox.settled();

    expect((await orderOf(attempt.orderId)).status).toBe('SHIPPED');
    expect(
      await prisma.notificationLog.count({
        where: { orderId: attempt.orderId, event: 'ORDER_SHIPPED' },
      }),
      'going back is not news: one "shipped" message',
    ).toBe(1);
  });

  it('takes an order whose booked parcel was cancelled back to PROCESSING, where it can be cancelled', async () => {
    const booked = await parcelThrough([]);
    expect((await orderOf(booked.orderId)).status).toBe('READY_TO_SHIP');

    await shipmentService.cancel(
      booked.shipmentNumber,
      { reason: 'Customer called', force: false },
      STAFF,
    );

    const after = await orderOf(booked.orderId);
    expect(after.status).toBe('PROCESSING');
    expect(after.actions).toEqual(expect.arrayContaining(['SHIP', 'CANCEL']));
  });
});

describe('a unit refunded on its way stays refunded when its parcel comes back, is stopped or is lost (A-043)', () => {
  const ADMIN = { actorType: 'ADMIN' as const };

  /** Staff refund `qty` units of the order's line; `execute` books it with the provider. */
  async function refundUnits(
    order: { orderNumber: string; itemId: string },
    qty: number,
    execute = true,
  ) {
    const refund = await refundService.request(
      order.orderNumber,
      {
        lines: [{ orderItemId: order.itemId, qty }],
        reason: 'CUSTOMER_REQUEST',
        includeShipping: false,
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      ADMIN,
    );
    await refundService.approve(refund.id, ADMIN);
    if (execute) await refundService.execute(refund.id);
    return refund;
  }

  async function moveThrough(shipmentNumber: string, steps: readonly ShipmentStatus[]) {
    for (const status of steps) {
      await trackingService.setStatus(shipmentNumber, { status, isCustomerVisible: true }, STAFF);
    }
  }

  async function stillOwed(orderNumber: string): Promise<number> {
    const listed = await get(`/orders/${enc(orderNumber)}/shipments`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    return (listed.body.data.remaining as { remaining: number }[]).reduce(
      (total, line) => total + line.remaining,
      0,
    );
  }

  const draftAgain = (orderNumber: string, key: string) =>
    post(
      `/orders/${enc(orderNumber)}/shipments`,
      { manual: true },
      { 'Idempotency-Key': `r2-${key}-${orderNumber}` },
    );

  const ENDINGS: [ShipmentStatus, ShipmentStatus[], string][] = [
    ['RTO_DELIVERED', ['RTO_INITIATED', 'RTO_DELIVERED'], 'PROCESSING'],
    ['LOST', ['LOST'], 'SHIPPED'],
    ['CANCELLED', ['CANCELLATION_REQUESTED', 'CANCELLED'], 'PROCESSING'],
  ];

  for (const [end, steps, orderStatus] of ENDINGS) {
    it(`never offers to ship again a unit refunded on its way whose parcel ended ${end}`, async () => {
      const order = await parcelThrough(['PICKED_UP', 'IN_TRANSIT'], 1);
      await refundUnits(order, 1);
      await moveThrough(order.shipmentNumber, steps);

      expect(await stillOwed(order.orderNumber)).toBe(0);
      const after = await orderOf(order.orderId);
      expect(after.actions, 'goods paid back are not shipped').not.toContain('SHIP');
      expect(after.status).toBe(orderStatus);

      const drafted = await draftAgain(order.orderNumber, end);
      expect(drafted.status, JSON.stringify(drafted.body)).toBe(422);
      expect(drafted.body.error.code).toBe('SHIPMENT_EMPTY');
      expectLedgerOk(await ledgerIntegrityService.verifyOrder(order.orderId), {
        mustInclude: ['shipped_within_ordered', 'fulfilled_matches_dispatched'],
      });
    });
  }

  it('still owes the unit not refunded when both units of a line came back', async () => {
    const order = await parcelThrough(['PICKED_UP', 'IN_TRANSIT'], 2);
    await refundUnits(order, 1);
    await moveThrough(order.shipmentNumber, ['RTO_INITIATED', 'RTO_DELIVERED']);

    expect(await stillOwed(order.orderNumber)).toBe(1);
    expect((await orderOf(order.orderId)).actions).toContain('SHIP');

    const again = await draftAgain(order.orderNumber, 'one');
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.data.items).toEqual([expect.objectContaining({ qty: 1 })]);
    expect((await draftAgain(order.orderNumber, 'two')).status).toBe(422);
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(order.orderId), {
      mustInclude: ['shipped_within_ordered'],
    });
  });

  it('owes the units again of a refund that failed, or was cancelled', async () => {
    // Failed with the provider: approved while the parcel came back, then refused.
    const failing = await parcelThrough(['PICKED_UP', 'IN_TRANSIT'], 1);
    const refund = await refundUnits(failing, 1, false);
    await moveThrough(failing.shipmentNumber, ['RTO_INITIATED', 'RTO_DELIVERED']);
    expect(await stillOwed(failing.orderNumber), 'the approved refund holds the unit').toBe(0);

    mock.setScenario('refund-failure');
    try {
      await expect(refundService.execute(refund.id)).rejects.toThrow();
    } finally {
      mock.setScenario('success');
    }
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'FAILED',
    );
    expect(await stillOwed(failing.orderNumber)).toBe(1);
    expect((await orderOf(failing.orderId)).actions).toContain('SHIP');

    // Cancelled: no route cancels a refund yet; a cancelled one is not live, like a failed one.
    const cancelled = await parcelThrough(['PICKED_UP', 'IN_TRANSIT'], 1);
    const held = await refundUnits(cancelled, 1, false);
    await moveThrough(cancelled.shipmentNumber, ['LOST']);
    expect(await stillOwed(cancelled.orderNumber)).toBe(0);
    await prisma.refund.update({ where: { id: held.id }, data: { status: 'CANCELLED' } });
    expect(await stillOwed(cancelled.orderNumber)).toBe(1);
    expect((await orderOf(cancelled.orderId)).actions).toContain('SHIP');
  });
});

/* ------------------------------------- A-084: the order follows its parcels, every time */

describe('the order follows its parcels in the same transaction, and on every repeat (A-084)', () => {
  /** What a courier poll says when the parcel was delivered. */
  const deliveredWord = {
    providerStatus: 'DELIVERED',
    providerStatusCode: null,
    scans: [],
  };

  const orderRow = (orderId: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { status: true, fulfillmentStatus: true },
    });

  it('writes nothing when the order cannot follow, and the courier repeating itself delivers both', async () => {
    const out = await parcelThrough(['PICKED_UP', 'OUT_FOR_DELIVERY']);

    // The order's half of the move fails once, after the parcel's half was written.
    const real = auditService.recordStatusChangeIn.bind(auditService);
    let failed = false;
    vi.spyOn(auditService, 'recordStatusChangeIn').mockImplementation(async (tx, change) => {
      if (change.entity === 'Order' && !failed) {
        failed = true;
        throw new Error('the order could not be written');
      }
      return real(tx, change);
    });

    const first = shipmentService
      .getByNumber(out.shipmentNumber)
      .then((parcel) => trackingService.applyUpdate(parcel, deliveredWord, 'PROVIDER_POLL'));
    await expect(first).rejects.toThrow('the order could not be written');
    expect(failed).toBe(true);
    vi.restoreAllMocks();

    // The parcel and its order agree: neither moved.
    const parcel = await prisma.shipment.findUniqueOrThrow({
      where: { shipmentNumber: out.shipmentNumber },
    });
    expect([parcel.status, (await orderRow(out.orderId)).status]).toEqual([
      'OUT_FOR_DELIVERY',
      'OUT_FOR_DELIVERY',
    ]);

    // The same word again (a webhook retried, the next poll): both move.
    await trackingService.applyUpdate(
      await shipmentService.getByNumber(out.shipmentNumber),
      deliveredWord,
      'PROVIDER_POLL',
    );
    expect(await orderRow(out.orderId)).toEqual({
      status: 'DELIVERED',
      fulfillmentStatus: 'FULFILLED',
    });
  });

  it('repairs an order a lost sync left behind when the courier repeats a status the parcel has', async () => {
    const out = await parcelThrough(['PICKED_UP', 'OUT_FOR_DELIVERY']);
    // The parcel delivered and its order left behind, as a sync that died before this fix left
    // them (the repository's own compare-and-set, no raw SQL).
    const parcel = await shipmentService.getByNumber(out.shipmentNumber);
    expect(
      await shipmentRepository.transitionStatus(parcel.id, 'OUT_FOR_DELIVERY', {
        status: 'DELIVERED',
        deliveredAt: new Date(),
      }),
    ).toBe(true);
    expect((await orderRow(out.orderId)).status).toBe('OUT_FOR_DELIVERY');

    await trackingService.applyUpdate(
      await shipmentService.getByNumber(out.shipmentNumber),
      deliveredWord,
      'PROVIDER_POLL',
    );
    expect(await orderRow(out.orderId)).toEqual({
      status: 'DELIVERED',
      fulfillmentStatus: 'FULFILLED',
    });
  });
});

/* ------------------------- A-087: a parcel at the customer's door can still be stopped */

describe("an order with a return under way is its returns' to move (A-084)", () => {
  it('keeps the order RETURN_REQUESTED when the first of two open returns is refunded', async () => {
    const delivered = await parcelThrough(['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED'], 2);
    const raise = () =>
      returnService.create(
        delivered.orderNumber,
        {
          items: [{ orderItemId: delivered.itemId, qty: 1 }],
          reason: 'DEFECTIVE',
          resolution: 'REFUND',
          isExchange: false,
        },
        STAFF,
      );
    const first = await raise();
    await raise();
    expect((await orderRepository.findById(delivered.orderId))!.status).toBe('RETURN_REQUESTED');

    await returnService.approve(first.returnNumber, { schedulePickup: false }, STAFF);
    await returnService.markReceived(first.returnNumber, STAFF);
    await returnService.inspect(
      first.returnNumber,
      {
        refundNow: false,
        items: [
          {
            returnItemId: first.items[0]!.id,
            qtyReceived: 1,
            condition: 'RESELLABLE',
            restock: false,
          },
        ],
      },
      STAFF,
    );
    const completed = await returnService.complete(first.returnNumber, STAFF);
    await refundService.approve(completed.refundId!, STAFF);
    await refundService.execute(completed.refundId!);

    expect(
      (await orderRepository.findById(delivered.orderId))!.status,
      'the second return is still open',
    ).toBe('RETURN_REQUESTED');
  });
});

describe('a parcel out for delivery or after a failed attempt can be stopped (A-087)', () => {
  it.each([
    ['OUT_FOR_DELIVERY', ['PICKED_UP', 'OUT_FOR_DELIVERY']],
    ['UNDELIVERED', ['PICKED_UP', 'OUT_FOR_DELIVERY', 'UNDELIVERED']],
  ] as const)('asks the courier to stop a parcel %s', async (_status, steps) => {
    const parcel = await parcelThrough([...steps]);

    const stopped = await post(`/shipments/${enc(parcel.shipmentNumber)}/cancel`, {
      reason: 'The customer asked us to stop it',
    });
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    expect(stopped.body.data.status).toBe('CANCELLATION_REQUESTED');
    // Still with the courier: the order says shipped, and nothing is put back on sale yet.
    expect((await orderRepository.findById(parcel.orderId))!.status).toBe('SHIPPED');
  });
});

/* ------------------------------------- A-088: a delivery problem ends with its parcel */

describe('a delivery problem ends with its parcel, and is decided only while it is one (A-088)', () => {
  const ndrOf = (shipmentNumber: string) =>
    prisma.ndrRecord.findFirstOrThrow({ where: { shipment: { shipmentNumber } } });

  it('resolves the NDR when the reattempt delivers the parcel', async () => {
    const parcel = await parcelThrough(['PICKED_UP', 'OUT_FOR_DELIVERY', 'UNDELIVERED']);
    const ndr = await ndrOf(parcel.shipmentNumber);
    expect(ndr.status).toBe('OPEN');

    const decided = await post(`/ndr/${ndr.id}/action`, { action: 'REATTEMPT' });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    for (const status of ['OUT_FOR_DELIVERY', 'DELIVERED'] as const) {
      await trackingService.setStatus(
        parcel.shipmentNumber,
        { status, isCustomerVisible: true },
        STAFF,
      );
    }

    expect((await ndrOf(parcel.shipmentNumber)).status).toBe('RESOLVED');
  });

  it('closes the NDR of a parcel that came back to us', async () => {
    const parcel = await parcelThrough([
      'PICKED_UP',
      'OUT_FOR_DELIVERY',
      'UNDELIVERED',
      'RTO_INITIATED',
      'RTO_DELIVERED',
    ]);

    expect((await ndrOf(parcel.shipmentNumber)).status).toBe('CLOSED');
  });

  it("puts the settling of a parcel's NDR in the NDR's History, with the parcel's end", async () => {
    const parcel = await parcelThrough([
      'PICKED_UP',
      'OUT_FOR_DELIVERY',
      'UNDELIVERED',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
    ]);
    const ndr = await ndrOf(parcel.shipmentNumber);
    expect(ndr.status).toBe('RESOLVED');

    const rows = await prisma.auditLog.findMany({
      where: { entity: 'NdrRecord', entityId: ndr.id },
    });
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.changesJson ?? '{}')).toMatchObject({
      before: { status: 'OPEN' },
      after: { status: 'RESOLVED' },
    });
  });

  it('refuses a decision for a parcel no longer waiting on one, and asks nothing of anybody', async () => {
    // The courier went out again on its own: the parcel is on its way, its NDR still open.
    const parcel = await parcelThrough([
      'PICKED_UP',
      'OUT_FOR_DELIVERY',
      'UNDELIVERED',
      'OUT_FOR_DELIVERY',
    ]);
    const ndr = await ndrOf(parcel.shipmentNumber);

    const refused = await post(`/ndr/${ndr.id}/action`, { action: 'RETURN' });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'NDR_NOT_ACTIONABLE',
      details: { shipmentNumber: parcel.shipmentNumber, shipmentStatus: 'OUT_FOR_DELIVERY' },
    });
    expect((await ndrOf(parcel.shipmentNumber)).status, 'no decision recorded').toBe('OPEN');
    expect(
      (
        await prisma.shipment.findUniqueOrThrow({
          where: { shipmentNumber: parcel.shipmentNumber },
        })
      ).status,
      'the parcel is not sent back',
    ).toBe('OUT_FOR_DELIVERY');
  });

  const LANDED_MEANWHILE = [
    ['REATTEMPT', 'DELIVERED', 'RESOLVED'],
    ['RETURN', 'LOST', 'CLOSED'],
  ] as const;

  for (const [action, end, settled] of LANDED_MEANWHILE) {
    it(`keeps an NDR ${settled} when its parcel is ${end} while ${action} is being decided, and answers 422`, async () => {
      const parcel = await parcelThrough(['PICKED_UP', 'OUT_FOR_DELIVERY', 'UNDELIVERED']);
      const ndr = await ndrOf(parcel.shipmentNumber);
      const read = shipmentRepository.findById.bind(shipmentRepository);
      // The decision reads the parcel UNDELIVERED; the courier's word lands before it is written.
      vi.spyOn(shipmentRepository, 'findById').mockImplementationOnce(async (id: string) => {
        const row = await read(id);
        await trackingService.setStatus(
          parcel.shipmentNumber,
          { status: end, isCustomerVisible: true },
          STAFF,
        );
        return row;
      });

      const decided = await post(`/ndr/${ndr.id}/action`, { action });
      vi.restoreAllMocks();

      expect(decided.status, JSON.stringify(decided.body)).toBe(422);
      expect(decided.body.error).toMatchObject({
        code: 'NDR_NOT_ACTIONABLE',
        details: { shipmentNumber: parcel.shipmentNumber, shipmentStatus: end },
      });
      expect(await ndrOf(parcel.shipmentNumber)).toMatchObject({
        status: settled,
        actionTaken: null,
      });
      expect(
        (
          await prisma.shipment.findUniqueOrThrow({
            where: { shipmentNumber: parcel.shipmentNumber },
          })
        ).status,
      ).toBe(end);
    });
  }
});

/* -------------------------- A-090: a step is dated when it happened, read as IST */

describe('a manual step is dated when it happened, and the return window counts IST days from it (A-090)', () => {
  /** Delivers a parcel that is out for delivery, by hand, dated `occurredAt` as staff typed it. */
  async function deliverOn(occurredAt: string, now: string) {
    const out = await parcelThrough(['PICKED_UP', 'OUT_FOR_DELIVERY']);
    // The day staff record it on; everything before ran on the real clock.
    setClock(new Date(now));
    try {
      const delivered = await post(`/shipments/${enc(out.shipmentNumber)}/status`, {
        status: 'DELIVERED',
        occurredAt,
        isCustomerVisible: true,
      });
      expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
    } finally {
      resetClock();
    }
    const parcel = await prisma.shipment.findUniqueOrThrow({
      where: { shipmentNumber: out.shipmentNumber },
      include: { events: true },
    });
    return { ...out, parcel, order: (await orderRepository.findById(out.orderId))! };
  }

  it('stores a delivery dated 2027-03-30 as that IST day, and starts the return window there', async () => {
    const { parcel, order } = await deliverOn('2027-03-30', '2027-04-02T06:00:00.000Z');

    // 00:00 IST on 30 March, on the parcel and on its timeline: not when it was typed in.
    expect(parcel.deliveredAt?.toISOString()).toBe('2027-03-29T18:30:00.000Z');
    expect(istDateString(parcel.deliveredAt!)).toBe('2027-03-30');
    expect(
      parcel.events.find((event) => event.status === 'DELIVERED')?.occurredAt.toISOString(),
    ).toBe('2027-03-29T18:30:00.000Z');
    expect(order.status).toBe('DELIVERED');

    // Open through the last IST day of the window, closed from 00:00 IST the day after it.
    const lastDay = istDateString(
      new Date(istDayStart('2027-03-30').getTime() + env.RETURN_WINDOW_DAYS * 86_400_000),
    );
    const closes = istNextDayStart(lastDay);
    expect(await returnService.isWithinWindow(order, new Date(closes.getTime() - 1))).toBe(true);
    expect(await returnService.isWithinWindow(order, closes)).toBe(false);
  });

  it('reads a time without a zone as IST: delivered on 10 March, a 7-day window ends with 17 March', async () => {
    const { parcel } = await deliverOn('2027-03-10T21:00', '2027-03-12T06:00:00.000Z');

    // 9 pm IST on 10 March.
    expect(parcel.deliveredAt?.toISOString()).toBe('2027-03-10T15:30:00.000Z');
    // Whole IST days, never 24-hour periods from 9 pm: open all of 17 March, closed at 00:00 IST
    // on 18 March.
    expect(
      withinReturnWindow(parcel.deliveredAt, 7, istLocalToInstant('2027-03-17T23:59:59')!),
    ).toBe(true);
    expect(withinReturnWindow(parcel.deliveredAt, 7, istDayStart('2027-03-18'))).toBe(false);
  });

  it('refuses a step dated in the future, and moves nothing', async () => {
    const out = await parcelThrough(['PICKED_UP', 'OUT_FOR_DELIVERY']);

    const refused = await post(`/shipments/${enc(out.shipmentNumber)}/status`, {
      status: 'DELIVERED',
      occurredAt: '2099-01-01',
      isCustomerVisible: true,
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [expect.objectContaining({ location: 'body', path: 'occurredAt' })],
    });
    expect(
      (await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber: out.shipmentNumber } }))
        .status,
    ).toBe('OUT_FOR_DELIVERY');
  });
});

/* ----------------------- B4 (UX-46, BC-55): a hand-arranged parcel is shipped in one dialog */

describe('one dialog ships a hand-arranged parcel: courier, AWB and tracking link at once (B4, UX-46)', () => {
  let sequence = 0;
  /** A docket nobody else has used: upper case, as it is stored. */
  const docket = () => {
    sequence += 1;
    return `B4-${Date.now().toString(36).toUpperCase()}-${sequence}`;
  };

  const shipInOne = (orderNumber: string, body: Record<string, unknown>) => {
    sequence += 1;
    return post(
      `/orders/${enc(orderNumber)}/shipments`,
      { manual: true, ...body },
      { 'Idempotency-Key': `b4-${sequence}-${orderNumber}` },
    );
  };

  it('drafts, packs and books the parcel in one call, the AWB trimmed and upper-cased', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const awb = docket();

    const shipped = await shipInOne(paid.orderNumber, {
      courierName: 'Safexpress',
      awbNumber: `  ${awb.toLowerCase()}  `,
      trackingUrl: `https://track.safexpress.example/${awb}`,
    });
    expect(shipped.status, JSON.stringify(shipped.body)).toBe(201);
    expect(shipped.body.data).toMatchObject({
      status: 'AWB_ASSIGNED',
      awbNumber: awb,
      courierName: 'Safexpress',
      trackingUrl: `https://track.safexpress.example/${awb}`,
    });
    expect((shipped.body.data.events as { status: string }[]).map((event) => event.status)).toEqual(
      ['DRAFT', 'READY', 'AWB_ASSIGNED'],
    );
    expect((await orderRepository.findById(paid.orderId))!.status).toBe('READY_TO_SHIP');

    // The customer can follow it on the courier's own page.
    const parcel = await shipmentService.getByNumber(shipped.body.data.shipmentNumber as string);
    expect(shipmentService.toCustomerDto(parcel).trackingUrl).toBe(
      `https://track.safexpress.example/${awb}`,
    );
  });

  it('refuses what a one-step booking cannot take, naming the field, and drafts nothing', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const cases: [Record<string, unknown>, string][] = [
      [
        { courierName: 'Own truck', awbNumber: docket(), trackingUrl: 'http://x.example/1' },
        'trackingUrl',
      ],
      [{ awbNumber: docket() }, 'courierName'],
      [{ courierName: 'Own truck', awbNumber: 'not a docket!' }, 'awbNumber'],
      [{ manual: false, courierName: 'Own truck', awbNumber: docket() }, 'awbNumber'],
    ];

    for (const [body, field] of cases) {
      const refused = await shipInOne(paid.orderNumber, body);
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body.error.code).toBe('VALIDATION_ERROR');
      expect(
        (refused.body.error.details as { path: string }[]).map((issue) => issue.path),
        JSON.stringify(body),
      ).toContain(field);
    }
    expect(await prisma.shipment.count({ where: { orderId: paid.orderId } })).toBe(0);
  });

  it('refuses a docket a live parcel of the same courier carries, naming that parcel (AWB_TAKEN)', async () => {
    const first = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const second = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const awb = docket();

    const taken = await shipInOne(first.orderNumber, { courierName: 'Own truck', awbNumber: awb });
    expect(taken.status, JSON.stringify(taken.body)).toBe(201);
    const holder = taken.body.data.shipmentNumber as string;

    // The same courier however it is written, and the docket however it is typed.
    const again = await shipInOne(second.orderNumber, {
      courierName: 'own TRUCK',
      awbNumber: awb.toLowerCase(),
    });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(again.body.error).toMatchObject({
      code: 'AWB_TAKEN',
      details: {
        field: 'awbNumber',
        awbNumber: awb,
        shipmentNumber: holder,
        orderNumber: first.orderNumber,
      },
    });
    expect(await prisma.shipment.count({ where: { orderId: second.orderId } })).toBe(0);

    // The second dialog says the same, about its own field.
    const draft = await post(
      `/orders/${enc(second.orderNumber)}/shipments`,
      { manual: true },
      { 'Idempotency-Key': `b4-draft-${second.orderId}` },
    );
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const booked = await post(`/shipments/${enc(draft.body.data.shipmentNumber)}/awb`, {
      manualAwb: awb,
      manualCourierName: 'Own Truck',
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(409);
    expect(booked.body.error).toMatchObject({
      code: 'AWB_TAKEN',
      details: { field: 'manualAwb', shipmentNumber: holder },
    });

    // Another courier's docket of the same number is another parcel.
    const third = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const otherCourier = await shipInOne(third.orderNumber, {
      courierName: 'Safexpress',
      awbNumber: awb,
    });
    expect(otherCourier.status, JSON.stringify(otherCourier.body)).toBe(201);

    // A cancelled parcel's docket is free again.
    const cancelled = await post(`/shipments/${enc(holder)}/cancel`, {
      reason: 'Booked on the wrong order',
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const freed = await post(`/shipments/${enc(draft.body.data.shipmentNumber)}/awb`, {
      manualAwb: awb,
      manualCourierName: 'Own truck',
    });
    expect(freed.status, JSON.stringify(freed.body)).toBe(200);
    expect(freed.body.data.awbNumber).toBe(awb);
  });

  it('gives a docket to one of two orders booking it at the same moment', async () => {
    const orders = [
      await placeAndPayOrder({ qty: 1, slug: SLUG }),
      await placeAndPayOrder({ qty: 1, slug: SLUG }),
    ];
    const awb = docket();

    // Both bookings are inside their transactions before either asks for the provider's lock, so
    // the race is real every time.
    const lock = shippingProviderRepository.lockByCodeIn.bind(shippingProviderRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(shippingProviderRepository, 'lockByCodeIn').mockImplementation(async (tx, code) => {
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return lock(tx, code);
    });

    const booked = await Promise.all(
      orders.map((order) =>
        shipInOne(order.orderNumber, { courierName: 'Own truck', awbNumber: awb }),
      ),
    );
    vi.restoreAllMocks();

    expect(arrived, 'both bookings reached the lock').toBe(2);
    expect(booked.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(booked.find((response) => response.status === 409)!.body.error.code).toBe('AWB_TAKEN');
    expect(
      await prisma.shipment.count({ where: { awbNumber: awb, status: { not: 'CANCELLED' } } }),
    ).toBe(1);
  });
});

/* -------------------- A-085: one message per order, written with the move that owes it */

describe('an order status change owes its customer one message, written with the change (A-085)', () => {
  /** The messages an order's changes wrote for `event`: its `notification.order` outbox rows. */
  const messageRows = async (orderId: string, event: string) =>
    (
      await prisma.outboxEvent.findMany({
        where: { topic: 'notification.order', aggregateId: orderId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
    ).filter((row) => (JSON.parse(row.payloadJson) as { event: string }).event === event);

  /** What the customer was told for `event`: the parcel and AWB each message named, in order. */
  async function told(orderId: string, event: string) {
    await outbox.settled();
    return (await messageRows(orderId, event)).map((row) => {
      const payload = JSON.parse(row.payloadJson) as {
        shipmentId: string | null;
        context: { trackingNumber: string };
      };
      return { shipmentId: payload.shipmentId, awb: payload.context.trackingNumber };
    });
  }

  /** A hand-arranged parcel for what the order still owes, booked with `awb`. */
  async function bookedParcel(orderNumber: string, awb: string) {
    const parcel = await shipmentService.create(orderNumber, { manual: true }, STAFF);
    await shipmentService.assignAwb(
      parcel.shipmentNumber,
      { manualAwb: awb, manualCourierName: 'Own truck' },
      STAFF,
    );
    return parcel;
  }

  async function stepThrough(shipmentNumber: string, steps: readonly ShipmentStatus[]) {
    for (const status of steps) {
      await trackingService.setStatus(shipmentNumber, { status, isCustomerVisible: true }, STAFF);
    }
  }

  const ENDS = [
    ['came back to us', ['IN_TRANSIT', 'RTO_INITIATED', 'RTO_DELIVERED']],
    ['was lost', ['IN_TRANSIT', 'LOST']],
  ] as const;

  for (const [ending, steps] of ENDS) {
    it(`tells the customer "shipped" again, with the new AWB, for a parcel re-sent after one ${ending}`, async () => {
      const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
      const first = await bookedParcel(paid.orderNumber, `A085-1-${Date.now()}`);
      await stepThrough(first.shipmentNumber, ['PICKED_UP', ...steps]);

      const awb = `A085-2-${Date.now()}`;
      const second = await bookedParcel(paid.orderNumber, awb);
      await stepThrough(second.shipmentNumber, ['PICKED_UP']);

      const shipped = await told(paid.orderId, 'ORDER_SHIPPED');
      expect(shipped, 'one "shipped" per parcel handed over').toHaveLength(2);
      expect(shipped[1]).toEqual({ shipmentId: second.id, awb });
      const logs = await prisma.notificationLog.findMany({
        where: { orderId: paid.orderId, event: 'ORDER_SHIPPED' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      expect(logs.map((log) => log.shipmentId)).toEqual([first.id, second.id]);
    });
  }

  it('says "out for delivery" again for a reattempt after a failed attempt', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const parcel = await bookedParcel(paid.orderNumber, `A085-R-${Date.now()}`);
    await stepThrough(parcel.shipmentNumber, [
      'PICKED_UP',
      'OUT_FOR_DELIVERY',
      'UNDELIVERED',
      'OUT_FOR_DELIVERY',
    ]);

    expect(await told(paid.orderId, 'OUT_FOR_DELIVERY')).toHaveLength(2);
    expect(await told(paid.orderId, 'ORDER_SHIPPED'), 'going back is not news').toHaveLength(1);
    expect(
      await prisma.notificationLog.count({
        where: { orderId: paid.orderId, event: 'OUT_FOR_DELIVERY' },
      }),
    ).toBe(2);
  });

  it('sends nothing new when the courier, or staff, repeat the status a parcel has', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const parcel = await bookedParcel(paid.orderNumber, `A085-S-${Date.now()}`);
    await stepThrough(parcel.shipmentNumber, ['PICKED_UP', 'OUT_FOR_DELIVERY']);
    await outbox.settled();
    const before = await prisma.outboxEvent.count({
      where: { topic: 'notification.order', aggregateId: paid.orderId },
    });

    await trackingService.applyUpdate(
      await shipmentService.getByNumber(parcel.shipmentNumber),
      { providerStatus: 'OUT FOR DELIVERY', providerStatusCode: null, scans: [] },
      'PROVIDER_WEBHOOK',
    );
    await stepThrough(parcel.shipmentNumber, ['OUT_FOR_DELIVERY']);

    expect(await told(paid.orderId, 'OUT_FOR_DELIVERY')).toHaveLength(1);
    expect(
      await prisma.outboxEvent.count({
        where: { topic: 'notification.order', aggregateId: paid.orderId },
      }),
    ).toBe(before);
  });

  it('writes one "delivered" message when both parcels of an order are delivered at once', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    const parcels: string[] = [];
    for (const index of [1, 2]) {
      const parcel = await shipmentService.create(
        paid.orderNumber,
        { manual: true, items: [{ orderItemId: paid.itemId, qty: 1 }] },
        STAFF,
      );
      await shipmentService.assignAwb(
        parcel.shipmentNumber,
        { manualAwb: `A085-${Date.now()}-${index}`, manualCourierName: 'Own truck' },
        STAFF,
      );
      for (const status of ['PICKED_UP', 'OUT_FOR_DELIVERY'] as const) {
        await trackingService.setStatus(
          parcel.shipmentNumber,
          { status, isCustomerVisible: true },
          STAFF,
        );
      }
      parcels.push(parcel.shipmentNumber);
    }

    // Both deliveries are decided from their readings before either writes.
    bothReadFirst(shipmentRepository);
    await Promise.all(
      parcels.map((shipmentNumber) =>
        trackingService.setStatus(
          shipmentNumber,
          { status: 'DELIVERED', isCustomerVisible: true },
          STAFF,
        ),
      ),
    );
    vi.restoreAllMocks();
    await outbox.settled();

    expect((await orderRepository.findById(paid.orderId))!.status).toBe('DELIVERED');
    expect(await messageRows(paid.orderId, 'ORDER_DELIVERED')).toHaveLength(1);
    expect(
      await prisma.notificationLog.count({
        where: { orderId: paid.orderId, event: 'ORDER_DELIVERED' },
      }),
      'one "delivered" message',
    ).toBe(1);
  });

  it('says "delivered" once, also when an old refund left a delivered order PARTIALLY_REFUNDED (A-205)', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const parcel = await bookedParcel(paid.orderNumber, `A205-${Date.now()}`);
    await stepThrough(parcel.shipmentNumber, ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    expect(await told(paid.orderId, 'ORDER_DELIVERED')).toHaveLength(1);
    // Before A-078 a refund on a delivered order left it PARTIALLY_REFUNDED, and its "delivered"
    // message predates the outbox or its row was purged after 7 days (A-114).
    await prisma.order.update({
      where: { id: paid.orderId },
      data: { status: 'PARTIALLY_REFUNDED' },
    });
    await prisma.outboxEvent.deleteMany({
      where: { topic: 'notification.order', aggregateId: paid.orderId },
    });

    // The order is derived from its parcels again and goes back to DELIVERED.
    await runInTransaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id = ${paid.orderId} FOR UPDATE`;
      await shipmentService.followParcelsIn(tx, paid.orderId, STAFF, null);
    });
    await outbox.settled();

    expect((await orderRepository.findById(paid.orderId))!.status).toBe('DELIVERED');
    expect(await messageRows(paid.orderId, 'ORDER_DELIVERED'), 'no second "delivered"').toEqual([]);
    expect(
      await prisma.notificationLog.count({
        where: { orderId: paid.orderId, event: 'ORDER_DELIVERED' },
      }),
    ).toBe(1);
  });

  it('still says "delivered" when such a legacy order is delivered for the first time (A-205)', async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });
    const parcel = await bookedParcel(paid.orderNumber, `A205-F-${Date.now()}`);
    await stepThrough(parcel.shipmentNumber, ['PICKED_UP', 'OUT_FOR_DELIVERY']);
    await prisma.order.update({
      where: { id: paid.orderId },
      data: { status: 'PARTIALLY_REFUNDED' },
    });

    await stepThrough(parcel.shipmentNumber, ['DELIVERED']);

    expect((await orderRepository.findById(paid.orderId))!.status).toBe('DELIVERED');
    expect(await told(paid.orderId, 'ORDER_DELIVERED')).toHaveLength(1);
  });

  it('names the parcel that left, never one cancelled before it got a tracking number', async () => {
    const paid = await placeAndPayOrder({ qty: 2, slug: SLUG });
    // The first parcel drafted is cancelled: it never had an AWB.
    const first = await shipmentService.create(
      paid.orderNumber,
      { manual: true, items: [{ orderItemId: paid.itemId, qty: 1 }] },
      STAFF,
    );
    await shipmentService.cancel(
      first.shipmentNumber,
      { reason: 'Packed the wrong colour', force: false },
      STAFF,
    );
    const live = await shipmentService.create(paid.orderNumber, { manual: true }, STAFF);
    const awb = `A085-LIVE-${Date.now()}`;
    await shipmentService.assignAwb(
      live.shipmentNumber,
      { manualAwb: awb, manualCourierName: 'Own truck' },
      STAFF,
    );
    await trackingService.setStatus(
      live.shipmentNumber,
      { status: 'PICKED_UP', isCustomerVisible: true },
      STAFF,
    );
    await outbox.settled();

    const [row] = await messageRows(paid.orderId, 'ORDER_SHIPPED');
    expect(JSON.parse(row!.payloadJson)).toMatchObject({
      event: 'ORDER_SHIPPED',
      shipmentId: live.id,
      context: { trackingNumber: awb, courierName: 'Own truck' },
    });
    const logs = await prisma.notificationLog.findMany({
      where: { orderId: paid.orderId, event: 'ORDER_SHIPPED' },
    });
    expect(logs.map((log) => log.shipmentId)).toEqual([live.id]);
  });

  it("writes an admin cancel's message with the cancel", async () => {
    const paid = await placeAndPayOrder({ qty: 1, slug: SLUG });

    const cancelled = await post(`/orders/${paid.orderId}/cancel`, { reason: 'CUSTOMER_REQUEST' });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    await outbox.settled();

    expect(await messageRows(paid.orderId, 'ORDER_CANCELLED')).toHaveLength(1);
    expect(
      await prisma.notificationLog.count({
        where: { orderId: paid.orderId, event: 'ORDER_CANCELLED' },
      }),
    ).toBe(1);
  });
});
