import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';

import { publicShipmentTrackingDtoSchema } from '@shared/schemas/fulfilment';
import type { PublicShipmentTrackingDto } from '@shared/types/fulfilment';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { passwordService } from '../src/modules/auth/password.service';
import { publicTimeline } from '../src/modules/fulfilment/publicTracking';
import {
  shipmentEventRepository,
  shipmentRepository,
} from '../src/repositories/shipment.repository';
import { settingService } from '../src/services/setting.service';

import { placeAndPayOrder, type PaidOrderFixture } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * Shipments as the admin panel works them: drafting refusals, the shipment queue and its filters,
 * what the customer is shown of a parcel, and the shipment records no route reaches yet (the
 * compare-and-set, the per-status counts, the tracking poller's work list, the event timeline).
 *
 * Every parcel here is MANUAL - our own truck, an AWB typed in by hand - so nothing in this file
 * talks to a courier. The courier paths live in `fulfilment-provider.test.ts`.
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_API = `${API}/admin`;
const payments = paymentDriver as MockPaymentDriver;
const SLUG = 'coorg-outdoor-lounger';
const TEST_PASSWORD = 'Rosewood-Teak-2026';
const CUSTOMER_PASSWORD = 'Shipment-Viewer@2026';

interface Session {
  header: string;
  csrf: string;
  id: string;
}

interface ShipmentDto {
  shipmentNumber: string;
  status: string;
  cancelReason: string | null;
  createdAt: string;
  events: { status: string | null; description: string }[];
}

interface ListMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
}

/** `toCustomerDto`: what a customer is shown of one parcel. */
interface CustomerShipmentDto {
  shipmentNumber: string;
  status: string;
  courierName: string | null;
  awbNumber: string | null;
  shippedAt: string | null;
  items: { qty: number; sku: string; productName: string; variantName: string | null }[];
  timeline: { status: string | null; description: string; location: string | null }[];
}

let admin: Session;

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

function sessionFrom(response: request.Response, csrfCookie: string, id: string): Session {
  const jar = cookiesOf(response);
  return {
    header: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith(`${csrfCookie}=`))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
    id,
  };
}

async function signInAdmin(email: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: 'Dispatch desk',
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

  return sessionFrom(login, 'cw_adm_csrf', user.id);
}

async function signInCustomer(email: string): Promise<Session> {
  const customer = await prisma.customer.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: 'Shipment Viewer',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(CUSTOMER_PASSWORD),
      emailVerifiedAt: new Date(),
      phone: `9198100${Math.floor(Math.random() * 90_000 + 10_000)}`,
    },
  });

  const login = await request(app)
    .post(`${API}/auth/login`)
    .send({ identifier: email, password: CUSTOMER_PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);

  return sessionFrom(login, 'cw_cus_csrf', customer.id);
}

const enc = (value: string): string => encodeURIComponent(value);

const tag = (): string => Math.random().toString(36).slice(2, 8).toUpperCase();

/** A-042: drafting a parcel needs an Idempotency-Key; every call here is a fresh click. */
const DRAFT_ROUTE = /^\/orders\/[^/]+\/shipments$/;

function post(path: string, body: Record<string, unknown> = {}) {
  const req = request(app)
    .post(`${ADMIN_API}${path}`)
    .set('Cookie', admin.header)
    .set('X-CSRF-Token', admin.csrf);
  return (DRAFT_ROUTE.test(path) ? req.set('Idempotency-Key', randomUUID()) : req).send(body);
}

function get(path: string) {
  return request(app).get(`${ADMIN_API}${path}`).set('Cookie', admin.header);
}

function paidOrder(qty = 1): Promise<PaidOrderFixture> {
  return placeAndPayOrder({ qty, slug: SLUG });
}

/** A manual parcel of `qty` units of the order's only line. */
async function draft(
  order: PaidOrderFixture,
  qty: number,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const response = await post(`/orders/${enc(order.orderNumber)}/shipments`, {
    manual: true,
    items: [{ orderItemId: order.itemId, qty }],
    ...extra,
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data.shipmentNumber as string;
}

/** Records a docket somebody arranged by hand: the parcel is AWB_ASSIGNED. */
async function docket(shipmentNumber: string, awb: string, courierName: string): Promise<void> {
  const response = await post(`/shipments/${enc(shipmentNumber)}/awb`, {
    manualAwb: awb,
    manualCourierName: courierName,
  });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
}

async function moveTo(
  shipmentNumber: string,
  status: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const response = await post(`/shipments/${enc(shipmentNumber)}/status`, {
    status,
    isCustomerVisible: true,
    ...extra,
  });
  expect(response.status, `${status}: ${JSON.stringify(response.body)}`).toBe(200);
}

async function detail(shipmentNumber: string): Promise<ShipmentDto> {
  const response = await get(`/shipments/${enc(shipmentNumber)}`);
  expect(response.status).toBe(200);
  return response.body.data as ShipmentDto;
}

/** The admin shipment queue, reduced to the shipment numbers it returned and its meta. */
async function queue(query: Record<string, string>) {
  const response = await get(`/shipments?${new URLSearchParams(query).toString()}`);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.success).toBe(true);

  return {
    numbers: (response.body.data as ShipmentDto[]).map((shipment) => shipment.shipmentNumber),
    meta: response.body.meta as ListMeta,
  };
}

beforeAll(async () => {
  payments.setScenario('success');
  admin = await signInAdmin('dispatch.desk@clearwood.local');
  await setStockForProduct(SLUG, 500);
});

/* ---------------------------------------------------------------- drafting */

describe('drafting a shipment', () => {
  it('refuses a line from another order, an unknown pickup point and an empty parcel', async () => {
    const order = await paidOrder(2);
    const other = await paidOrder(1);
    const url = `/orders/${enc(order.orderNumber)}/shipments`;

    const foreign = await post(url, {
      manual: true,
      items: [{ orderItemId: other.itemId, qty: 1 }],
    });
    expect(foreign.status).toBe(422);
    expect(foreign.body).toMatchObject({
      success: false,
      error: {
        code: 'SHIPMENT_ITEM_INVALID',
        // UX-58: the first line refused, by its place in `items`.
        details: { orderItemId: other.itemId, field: 'items.0.orderItemId' },
      },
    });

    const nowhere = await post(url, { manual: true, pickupLocationCode: 'NOWHERE' });
    expect(nowhere.status).toBe(422);
    expect(nowhere.body.error.code).toBe('PICKUP_LOCATION_MISSING');
    expect(nowhere.body.error.details).toMatchObject({ field: 'pickupLocationCode' });

    // Neither refusal drafted anything.
    expect(await prisma.shipment.count({ where: { orderId: order.orderId } })).toBe(0);

    // From the named pickup point, everything still unshipped goes in one parcel...
    const whole = await post(url, { manual: true, pickupLocationCode: 'MAIN' });
    expect(whole.status, JSON.stringify(whole.body)).toBe(201);
    const main = await prisma.pickupLocation.findUniqueOrThrow({ where: { code: 'MAIN' } });
    const drafted = await prisma.shipment.findUniqueOrThrow({
      where: { shipmentNumber: whole.body.data.shipmentNumber as string },
    });
    expect(drafted.pickupLocationId).toBe(main.id);

    // ...after which there is nothing left to put in another.
    const empty = await post(url, { manual: true });
    expect(empty.status).toBe(422);
    expect(empty.body.error.code).toBe('SHIPMENT_EMPTY');
    expect(await prisma.shipment.count({ where: { orderId: order.orderId } })).toBe(1);
  });
});

describe('cancelling a delivered shipment', () => {
  it('refuses, and points at a return instead', async () => {
    const order = await paidOrder(1);
    const shipmentNumber = await draft(order, 1);
    await docket(shipmentNumber, `DLV-${tag()}`, 'Own truck');
    for (const status of ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
      await moveTo(shipmentNumber, status);
    }

    const response = await post(`/shipments/${enc(shipmentNumber)}/cancel`, {
      reason: 'Customer no longer wants it',
    });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: 'SHIPMENT_NOT_CANCELLABLE' },
    });
    expect(response.body.error.message).toMatch(/return/i);

    const after = await detail(shipmentNumber);
    expect(after.status).toBe('DELIVERED');
    expect(after.cancelReason).toBeNull();
  });
});

/* ------------------------------------------------------------- the queue */

describe('the admin shipment queue', () => {
  it('filters by courier, AWB, order, status, direction, provider and creation window', async () => {
    const run = tag();
    const order = await paidOrder(3);
    const couriers = [`Tempo ${run}`, `Tempo ${run}`, `Lorry ${run}`];
    const numbers: string[] = [];

    for (const [index, courierName] of couriers.entries()) {
      const shipmentNumber = await draft(order, 1);
      await docket(shipmentNumber, `${run}-${index}`, courierName);
      numbers.push(shipmentNumber);
    }

    const mine = await queue({ courier: run });
    expect(mine.numbers.sort()).toEqual([...numbers].sort());
    expect(mine.meta.total).toBe(3);

    expect((await queue({ courier: `Tempo ${run}` })).numbers.sort()).toEqual(
      numbers.slice(0, 2).sort(),
    );
    expect((await queue({ awb: `${run}-1` })).numbers).toEqual([numbers[1]]);
    expect((await queue({ orderNumber: order.orderNumber })).numbers.sort()).toEqual(
      [...numbers].sort(),
    );

    expect((await queue({ courier: run, status: 'AWB_ASSIGNED' })).meta.total).toBe(3);
    expect((await queue({ courier: run, status: 'DRAFT' })).meta.total).toBe(0);
    expect(
      (await queue({ courier: run, direction: 'FORWARD', providerCode: 'MANUAL' })).meta.total,
    ).toBe(3);
    expect((await queue({ courier: run, direction: 'REVERSE' })).meta.total).toBe(0);
    expect((await queue({ courier: run, providerCode: 'MOCK' })).meta.total).toBe(0);

    // The creation window is half-open: `from` is the first instant in, `to` the first one out.
    const created = await Promise.all(
      numbers.map(async (number) => new Date((await detail(number)).createdAt).getTime()),
    );
    const first = Math.min(...created);
    const last = Math.max(...created);
    const iso = (ms: number) => new Date(ms).toISOString();

    expect(
      (await queue({ courier: run, from: iso(first), to: iso(last + 1) })).numbers.sort(),
    ).toEqual([...numbers].sort());
    expect((await queue({ courier: run, to: iso(first) })).meta.total).toBe(0);
    expect((await queue({ courier: run, from: iso(last + 1) })).meta.total).toBe(0);
  });

  it('finds a docket typed in any case, and one stored before B4 as it was stored', async () => {
    const run = tag();
    const order = await paidOrder(2);
    // Since B4 a docket is stored trimmed and upper-cased.
    const current = await draft(order, 1);
    await docket(current, `QDL ${run}`, 'Own truck');
    // One stored before B4 kept the case it was typed in; the column compares bytes.
    const legacy = await draft(order, 1);
    await docket(legacy, `QOLD-${run}`, 'Own truck');
    const stored = `qold-${run.toLowerCase()}`;
    await prisma.shipment.update({
      where: { shipmentNumber: legacy },
      data: { awbNumber: stored },
    });

    expect((await queue({ awb: `qdl ${run.toLowerCase()}` })).numbers).toEqual([current]);
    expect((await queue({ q: `dl ${run.toLowerCase()}` })).numbers).toEqual([current]);
    expect((await queue({ awb: stored })).numbers).toEqual([legacy]);
    expect((await queue({ q: stored.slice(1) })).numbers).toEqual([legacy]);
    // Both filters at once still narrow to the one parcel both hold.
    expect(
      (await queue({ awb: `qdl ${run.toLowerCase()}`, q: order.orderNumber })).numbers,
    ).toEqual([current]);
  });

  it('reads a date-only from and to as whole IST days (A-082 class)', async () => {
    const order = await paidOrder(2);
    const march = await draft(order, 1);
    const april = await draft(order, 1);
    // 31 March 2027 14:00 IST, and 1 April 2027 00:30 IST (still 31 March in UTC).
    await prisma.shipment.update({
      where: { shipmentNumber: march },
      data: { createdAt: new Date('2027-03-31T08:30:00.000Z') },
    });
    await prisma.shipment.update({
      where: { shipmentNumber: april },
      data: { createdAt: new Date('2027-03-31T19:00:00.000Z') },
    });
    const window = (from: string, to: string) =>
      queue({ orderNumber: order.orderNumber, from, to }).then((result) => result.numbers);

    expect(await window('2027-03-31', '2027-03-31')).toEqual([march]);
    expect(await window('2027-04-01', '2027-04-01')).toEqual([april]);
  });

  it('searches by shipment, AWB or order number, sorts and pages the result', async () => {
    const run = tag();
    const order = await paidOrder(3);
    const numbers: string[] = [];

    for (let index = 0; index < 3; index += 1) {
      const shipmentNumber = await draft(order, 1);
      await docket(shipmentNumber, `Q${run}-${index}`, `Carrier ${run}`);
      numbers.push(shipmentNumber);
    }

    expect((await queue({ q: numbers[0]! })).numbers).toEqual([numbers[0]]);
    expect((await queue({ q: `Q${run}-2` })).numbers).toEqual([numbers[2]]);
    expect((await queue({ q: order.orderNumber })).numbers.sort()).toEqual([...numbers].sort());

    const ascending = [...numbers].sort();
    expect((await queue({ courier: run, sort: 'shipmentNumber', order: 'asc' })).numbers).toEqual(
      ascending,
    );
    expect((await queue({ courier: run, sort: 'shipmentNumber', order: 'desc' })).numbers).toEqual(
      [...ascending].reverse(),
    );

    const firstPage = await queue({
      courier: run,
      sort: 'shipmentNumber',
      order: 'asc',
      limit: '2',
      page: '1',
    });
    expect(firstPage.numbers).toEqual(ascending.slice(0, 2));
    expect(firstPage.meta).toMatchObject({
      page: 1,
      limit: 2,
      total: 3,
      totalPages: 2,
      hasNext: true,
    });

    const secondPage = await queue({
      courier: run,
      sort: 'shipmentNumber',
      order: 'asc',
      limit: '2',
      page: '2',
    });
    expect(secondPage.numbers).toEqual(ascending.slice(2));
    expect(secondPage.meta).toMatchObject({ page: 2, total: 3, hasNext: false });

    // Only allow-listed columns can order the queue.
    const unsortable = await get('/shipments?sort=weightGrams');
    expect(unsortable.status).toBe(422);
    expect(unsortable.body.error.code).toBe('VALIDATION_ERROR');
  });
});

/* ------------------------------------------------------- the customer view */

describe('what the customer sees of a shipment', () => {
  it('shows the parcel and its public timeline, without our costs, notes or internal events', async () => {
    const run = tag();
    const customer = await signInCustomer(`parcel.owner.${run.toLowerCase()}@example.com`);
    const order = await paidOrder(1);
    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: customer.id, isGuest: false },
    });
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: order.itemId } });

    const shipmentNumber = await draft(order, 1, { note: `NOTE-${run} handle with care` });
    await docket(shipmentNumber, `AWB-${run}`, 'Own truck');
    await moveTo(shipmentNumber, 'PICKED_UP', {
      isCustomerVisible: false,
      description: `DOCK-${run} loaded at bay 3`,
    });
    await moveTo(shipmentNumber, 'IN_TRANSIT');

    const response = await request(app)
      .get(`${API}/me/orders/${enc(order.orderNumber)}/shipments`)
      .set('Cookie', customer.header);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.success).toBe(true);
    const parcels = response.body.data as CustomerShipmentDto[];
    expect(parcels).toHaveLength(1);

    const parcel = parcels[0]!;
    expect(parcel).toMatchObject({
      shipmentNumber,
      status: 'IN_TRANSIT',
      courierName: 'Own truck',
      awbNumber: `AWB-${run}`,
    });
    expect(parcel.shippedAt).not.toBeNull();
    expect(parcel.items).toEqual([
      {
        qty: 1,
        sku: item.sku,
        productName: item.productName,
        variantName: item.variantName,
      },
    ]);

    const shown = parcel.timeline.map((entry) => entry.status);
    expect(shown).toEqual(expect.arrayContaining(['AWB_ASSIGNED', 'IN_TRANSIT']));
    expect(shown).not.toContain('DRAFT');
    expect(shown).not.toContain('PICKED_UP');

    // G1: the hidden entries exist - the admin sees them.
    const internal = (await detail(shipmentNumber)).events.map((entry) => entry.status);
    expect(internal).toEqual(expect.arrayContaining(['DRAFT', 'PICKED_UP']));

    const body = JSON.stringify(response.body);
    for (const secret of [`NOTE-${run}`, `DOCK-${run}`, 'codAmountPaise', 'shippingCostPaise']) {
      expect(body, secret).not.toContain(secret);
    }
  });

  it('never shows the owner what staff typed on a parcel; a courier scan and a note staff chose to share still reach them', async () => {
    const run = tag();
    const customer = await signInCustomer(`parcel.words.${run.toLowerCase()}@example.com`);
    const order = await paidOrder(2);
    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: customer.id, isGuest: false },
    });
    const typed = {
      description: `DESC-${run} rerouted after a call with the buyer`,
      location: `LOC-${run} Bhiwandi yard`,
      reason: `REASON-${run} buyer refused to pay`,
    };

    // What staff mean the owner to read goes on the order, marked for the customer.
    const told = `TOLD-${run} your table is being finished by hand this week`;
    const noted = await post(`/orders/${order.orderId}/status`, {
      status: 'PROCESSING',
      note: told,
      isCustomerVisible: true,
    });
    expect(noted.status, JSON.stringify(noted.body)).toBe(200);

    // One parcel goes out with a manual status staff described; the other is cancelled.
    const going = await draft(order, 1);
    await docket(going, `OWN-${tag()}`, 'Own truck');
    await moveTo(going, 'PICKED_UP');
    await moveTo(going, 'IN_TRANSIT', { description: typed.description, location: typed.location });
    const stopped = await draft(order, 1);
    await docket(stopped, `OWN-${tag()}`, 'Own truck');
    await moveTo(stopped, 'PICKED_UP');
    const cancelled = await post(`/shipments/${enc(stopped)}/cancel`, { reason: typed.reason });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);

    // A courier's own scan (Phase 10) on the parcel that is on its way.
    const scan = { description: `Reached Pune hub ${tag()}`, location: 'Pune hub' };
    const goingRow = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber: going } });
    await shipmentEventRepository.append({
      shipmentId: goingRow.id,
      status: 'IN_TRANSIT',
      providerStatus: 'IN TRANSIT',
      ...scan,
      source: 'PROVIDER_POLL',
      dedupeKey: `scan-${run}`,
      isCustomerVisible: true,
    });

    const response = await request(app)
      .get(`${API}/me/orders/${enc(order.orderNumber)}/shipments`)
      .set('Cookie', customer.header);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    // Every word staff typed carries this run's tag: none of it may reach the owner's parcels.
    expect(JSON.stringify(response.body)).not.toContain(run);

    const timeline = (response.body.data as CustomerShipmentDto[]).flatMap(
      (parcel) => parcel.timeline,
    );
    const said = (status: string) => timeline.filter((event) => event.status === status);
    expect(said('IN_TRANSIT')).toEqual([
      expect.objectContaining({ description: 'Your parcel is on its way.', location: null }),
      expect.objectContaining(scan),
    ]);
    expect(said('CANCELLATION_REQUESTED')).toEqual([
      expect.objectContaining({ description: 'This shipment is being cancelled.', location: null }),
    ]);

    // The note staff chose to share still reaches the owner, on the order's own timeline.
    const orderTimeline = await request(app)
      .get(`${API}/me/orders/${enc(order.orderNumber)}/timeline`)
      .set('Cookie', customer.header);
    expect(orderTimeline.status, JSON.stringify(orderTimeline.body)).toBe(200);
    expect(orderTimeline.body.data).toEqual(
      expect.arrayContaining([expect.objectContaining({ toStatus: 'PROCESSING', note: told })]),
    );

    // G1: the admin's own view keeps every word staff typed.
    const internal = JSON.stringify([(await detail(going)).events, (await detail(stopped)).events]);
    for (const words of Object.values(typed)) expect(internal, words).toContain(words);
  });

  it('answers 404 for the shipments of an order that belongs to someone else', async () => {
    const run = tag().toLowerCase();
    const owner = await signInCustomer(`owner.${run}@example.com`);
    const stranger = await signInCustomer(`stranger.${run}@example.com`);
    const order = await paidOrder(1);
    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: owner.id, isGuest: false },
    });
    await draft(order, 1);

    const response = await request(app)
      .get(`${API}/me/orders/${enc(order.orderNumber)}/shipments`)
      .set('Cookie', stranger.header);

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
  });
});

/* ------------------------------- what a shopper reads of an order's history (A-200) */

describe('what a shopper reads of an order’s history (A-200)', () => {
  /** The admin this file signs in: the order routes name them by email, the parcel routes by name. */
  const STAFF_EMAIL = 'dispatch.desk@clearwood.local';
  const STAFF_NAME = 'Dispatch desk';
  /** The contact `placeAndPayOrder` checks out with, which `POST /orders/track` matches. */
  const BUYER_EMAIL = 'fixture.buyer@example.com';

  interface TimelineEntry {
    id: string;
    fromStatus: string | null;
    toStatus: string;
    note: string | null;
    actorType: string;
    actorName: string | null;
    isCustomerVisible: boolean;
    noteIsCustomerVisible?: boolean;
  }

  /** A paid order that belongs to a signed-in customer. */
  async function ownedOrder(): Promise<{ owner: Session; order: PaidOrderFixture }> {
    const owner = await signInCustomer(`history.${tag().toLowerCase()}@example.com`);
    const order = await paidOrder(1);
    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: owner.id, isGuest: false },
    });
    return { owner, order };
  }

  /** Everything a shopper reads of an order: the owner's timeline, the track answer, the order. */
  async function shopperReads(order: PaidOrderFixture, owner: Session) {
    const path = `${API}/me/orders/${enc(order.orderNumber)}`;
    const timeline = await request(app).get(`${path}/timeline`).set('Cookie', owner.header);
    const tracked = await request(app)
      .post(`${API}/orders/track`)
      .send({ orderNumber: order.orderNumber, email: BUYER_EMAIL });
    const read = await request(app).get(path).set('Cookie', owner.header);
    for (const response of [timeline, tracked, read]) {
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    }

    return {
      timeline: timeline.body.data as TimelineEntry[],
      track: tracked.body.data.timeline as TimelineEntry[],
      cancelReason: read.body.data.cancelReason as string | null,
      text: JSON.stringify([timeline.body, tracked.body, read.body]),
    };
  }

  /** The admin's own view of the order: its whole history and why it was cancelled. */
  async function staffReads(order: PaidOrderFixture) {
    const response = await get(`/orders/${order.orderId}`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const timeline = response.body.data.timeline as TimelineEntry[];
    return {
      timeline,
      cancelReason: response.body.data.order.cancelReason as string | null,
      text: JSON.stringify(timeline),
    };
  }

  const entry = (entries: TimelineEntry[], id: string) => entries.find((row) => row.id === id);

  it('shows a change staff made as a fact: never who made it, and their note only when they showed it', async () => {
    const run = tag();
    const { owner, order } = await ownedOrder();
    const hidden = `HIDDEN-${run} the buyer sounded annoyed on the phone`;
    const shown = `SHOWN-${run} your table is being finished by hand this week`;

    // Sent without a choice, the change is the customer's to see and the note the team's.
    const working = await post(`/orders/${order.orderId}/status`, {
      status: 'PROCESSING',
      note: hidden,
    });
    expect(working.status, JSON.stringify(working.body)).toBe(200);
    const packed = await post(`/orders/${order.orderId}/status`, {
      status: 'READY_TO_SHIP',
      note: shown,
      isCustomerVisible: true,
    });
    expect(packed.status, JSON.stringify(packed.body)).toBe(200);
    // A parcel staff move takes the order along, in a history row that names them.
    const parcel = await draft(order, 1);
    await docket(parcel, `HIST-${run}`, 'Own truck');
    await moveTo(parcel, 'PICKED_UP');

    // G1: the admin's view names them on each, and keeps both notes.
    const staff = await staffReads(order);
    for (const fact of [STAFF_EMAIL, STAFF_NAME, hidden, shown]) {
      expect(staff.text, fact).toContain(fact);
    }
    const quiet = staff.timeline.find((row) => row.note === hidden)!;
    const told = staff.timeline.find((row) => row.note === shown)!;
    const followed = staff.timeline.find((row) => row.toStatus === 'SHIPPED')!;
    expect(quiet).toMatchObject({ toStatus: 'PROCESSING', actorName: STAFF_EMAIL });
    expect(followed).toMatchObject({ actorType: 'ADMIN', actorName: STAFF_NAME });

    const shopper = await shopperReads(order, owner);
    for (const fact of [STAFF_EMAIL, STAFF_NAME, hidden]) {
      expect(shopper.text, fact).not.toContain(fact);
    }
    for (const entries of [shopper.timeline, shopper.track]) {
      expect(entry(entries, quiet.id)).toMatchObject({
        toStatus: 'PROCESSING',
        note: null,
        actorType: 'ADMIN',
        actorName: null,
      });
      expect(entry(entries, told.id)).toMatchObject({ note: shown, actorName: null });
      expect(entry(entries, followed.id)).toMatchObject({
        note: 'Derived from shipment progress',
        actorName: null,
      });
      // The shop's own words still reach them: the payment's confirmation.
      expect(entries.find((row) => row.toStatus === 'CONFIRMED')?.note).toEqual(
        expect.stringMatching(/\S/),
      );
    }

    // Staff are told which notes the customer reads.
    expect(quiet.noteIsCustomerVisible).toBe(false);
    expect(told.noteIsCustomerVisible).toBe(true);
  });

  it('shows a cancellation by staff, but its reason and note only when staff showed them', async () => {
    const run = tag();
    const [noted, bare, told] = [await ownedOrder(), await ownedOrder(), await ownedOrder()];
    const internal = `INTERNAL-${run} the supplier let us down again`;
    const explained = `EXPLAINED-${run} we could not source the teak in time`;

    const quietly = [
      [noted, { reason: 'OUT_OF_STOCK', note: internal }, [internal, 'OUT_OF_STOCK']],
      // Without a note, the reason itself is what the history row says.
      [bare, { reason: 'PRICING_ERROR' }, ['PRICING_ERROR']],
    ] as const;
    for (const [{ owner, order }, body, words] of quietly) {
      const cancelled = await post(`/orders/${order.orderId}/cancel`, body);
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);

      // G1: staff read who cancelled it, why, and what they wrote.
      const staff = await staffReads(order);
      expect(staff.cancelReason).toBe(body.reason);
      expect(staff.timeline.find((row) => row.toStatus === 'CANCELLED')).toMatchObject({
        note: 'note' in body ? body.note : body.reason,
        actorName: STAFF_EMAIL,
      });

      const shopper = await shopperReads(order, owner);
      for (const fact of [STAFF_EMAIL, ...words]) expect(shopper.text, fact).not.toContain(fact);
      expect(shopper.cancelReason).toBeNull();
      for (const entries of [shopper.timeline, shopper.track]) {
        expect(entries.find((row) => row.toStatus === 'CANCELLED')).toMatchObject({
          note: null,
          actorType: 'ADMIN',
          actorName: null,
        });
      }
    }

    // Shown to the customer: the reason and the note reach them, still without a name.
    const openly = await post(`/orders/${told.order.orderId}/cancel`, {
      reason: 'OUT_OF_STOCK',
      note: explained,
      isCustomerVisible: true,
    });
    expect(openly.status, JSON.stringify(openly.body)).toBe(200);
    const shown = await shopperReads(told.order, told.owner);
    expect(shown.text).not.toContain(STAFF_EMAIL);
    expect(shown.cancelReason).toBe('OUT_OF_STOCK');
    for (const entries of [shown.timeline, shown.track]) {
      expect(entries.find((row) => row.toStatus === 'CANCELLED')).toMatchObject({
        note: explained,
        actorName: null,
      });
    }
  });

  it('keeps the customer’s own words, hides an entry staff hid, and shows no note staff wrote before notes were marked', async () => {
    const run = tag();
    const { owner, order } = await ownedOrder();
    const unseen = `UNSEEN-${run} moved to the back of the queue`;
    const legacy = `LEGACY-${run} this customer is difficult`;
    const mine = `MINE-${run} I ordered the wrong size`;

    // An entry staff hid altogether.
    const hiddenMove = await post(`/orders/${order.orderId}/status`, {
      status: 'PROCESSING',
      note: unseen,
      isCustomerVisible: false,
    });
    expect(hiddenMove.status, JSON.stringify(hiddenMove.body)).toBe(200);
    // An entry staff wrote before notes were marked: customer-visible, with no mark on its note.
    await prisma.orderStatusHistory.create({
      data: {
        orderId: order.orderId,
        fromStatus: 'PROCESSING',
        toStatus: 'PROCESSING',
        note: legacy,
        actorType: 'ADMIN',
        actorName: STAFF_EMAIL,
        isCustomerVisible: true,
      },
    });
    const cancelled = await request(app)
      .post(`${API}/me/orders/${enc(order.orderNumber)}/cancel`)
      .set('Cookie', owner.header)
      .set('X-CSRF-Token', owner.csrf)
      .send({ reason: 'CUSTOMER_REQUEST', note: mine });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);

    // G1: staff read all three.
    const staff = await staffReads(order);
    for (const fact of [unseen, legacy, mine]) expect(staff.text, fact).toContain(fact);

    const shopper = await shopperReads(order, owner);
    for (const fact of [unseen, legacy, STAFF_EMAIL]) {
      expect(shopper.text, fact).not.toContain(fact);
    }
    expect(shopper.cancelReason).toBe('CUSTOMER_REQUEST');
    for (const entries of [shopper.timeline, shopper.track]) {
      expect(entries.filter((row) => row.toStatus === 'PROCESSING')).toEqual([
        expect.objectContaining({ fromStatus: 'PROCESSING', note: null, actorName: null }),
      ]);
      expect(entries.find((row) => row.toStatus === 'CANCELLED')).toMatchObject({
        note: mine,
        actorType: 'CUSTOMER',
      });
    }
  });

  it('keeps a staff cancel written as the system before A-200 to the team: its note and its reason', async () => {
    const run = tag();
    const { owner, order } = await ownedOrder();
    const internal = `OLDCANCEL-${run} the buyer was rude on the phone`;

    // Cancelled by staff, its entry then made what the admin cancel wrote before UX-45 (and still
    // writes on main): actorType SYSTEM, nobody named, no metaJson, the staff note as its note.
    const cancelled = await post(`/orders/${order.orderId}/cancel`, {
      reason: 'OUT_OF_STOCK',
      note: internal,
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const legacy = await prisma.orderStatusHistory.updateMany({
      where: { orderId: order.orderId, toStatus: 'CANCELLED' },
      data: { actorType: 'SYSTEM', actorId: null, actorName: null, metaJson: null },
    });
    expect(legacy.count).toBe(1);

    // G1: staff still read the note and the reason.
    const staff = await staffReads(order);
    const cancellation = staff.timeline.find((row) => row.toStatus === 'CANCELLED')!;
    expect(staff.cancelReason).toBe('OUT_OF_STOCK');
    expect(cancellation).toMatchObject({ note: internal, actorType: 'SYSTEM', actorName: null });

    const shopper = await shopperReads(order, owner);
    for (const fact of [internal, 'OUT_OF_STOCK']) expect(shopper.text, fact).not.toContain(fact);
    expect(shopper.cancelReason).toBeNull();
    for (const entries of [shopper.timeline, shopper.track]) {
      expect(entry(entries, cancellation.id)).toMatchObject({
        toStatus: 'CANCELLED',
        note: null,
        actorType: 'SYSTEM',
      });
    }
    // Staff are told the customer does not read it.
    expect(cancellation.noteIsCustomerVisible).toBe(false);
  });

  it('keeps why staff cancelled a paid order to the team once its refund is paid, unless they showed it', async () => {
    const [quiet, open] = [await ownedOrder(), await ownedOrder()];
    const cancels = [
      [quiet, { reason: 'OUT_OF_STOCK' }],
      [open, { reason: 'OUT_OF_STOCK', isCustomerVisible: true }],
    ] as const;

    for (const [{ order }, body] of cancels) {
      const cancelled = await post(`/orders/${order.orderId}/cancel`, body);
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      // The cancellation's refund, approved and paid.
      const refund = await prisma.refund.findFirstOrThrow({ where: { orderId: order.orderId } });
      expect((await post(`/refunds/${refund.id}/approve`)).status).toBe(200);
      const paid = await post(`/refunds/${refund.id}/execute`);
      expect(paid.status, JSON.stringify(paid.body)).toBe(200);
      expect(paid.body.data.status).toBe('PROCESSED');

      // G1: staff read why, and the refund wrote its own entry after the cancellation's.
      const staff = await staffReads(order);
      expect(staff.cancelReason).toBe('OUT_OF_STOCK');
      expect(
        staff.timeline
          .filter((row) => row.toStatus === 'CANCELLED')
          .map((row) => `${row.fromStatus}->${row.toStatus}`),
      ).toEqual(['CONFIRMED->CANCELLED', 'CANCELLED->CANCELLED']);
    }

    const hidden = await shopperReads(quiet.order, quiet.owner);
    expect(hidden.cancelReason).toBeNull();
    expect(hidden.text).not.toContain('OUT_OF_STOCK');
    expect((await shopperReads(open.order, open.owner)).cancelReason).toBe('OUT_OF_STOCK');
    // The refund's entry still says what went back, in the shop's own words.
    for (const entries of [hidden.timeline, hidden.track]) {
      expect(
        entries.find((row) => row.fromStatus === 'CANCELLED' && row.toStatus === 'CANCELLED')?.note,
      ).toMatch(/paise refunded$/);
    }
  });

  it('names nobody on the track answer, not even the customer, whose own timeline still names them', async () => {
    const run = tag();
    const { owner, order } = await ownedOrder();
    const mine = `MINE-${run} please hold it until I move house`;
    const cancelled = await request(app)
      .post(`${API}/me/orders/${enc(order.orderNumber)}/cancel`)
      .set('Cookie', owner.header)
      .set('X-CSRF-Token', owner.csrf)
      .send({ reason: 'CUSTOMER_REQUEST', note: mine });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    // Their entry under their own name, as an entry a customer writes from their account can be.
    const name = `Buyer ${run}`;
    const named = await prisma.orderStatusHistory.updateMany({
      where: { orderId: order.orderId, toStatus: 'CANCELLED', actorType: 'CUSTOMER' },
      data: { actorName: name },
    });
    expect(named.count).toBe(1);

    const shopper = await shopperReads(order, owner);
    // G1: the name is there - their own timeline answers it on their entry.
    expect(shopper.timeline.find((row) => row.toStatus === 'CANCELLED')).toMatchObject({
      actorType: 'CUSTOMER',
      actorName: name,
      note: mine,
    });

    // Anyone with the order number and its contact reads no name at all.
    expect(JSON.stringify(shopper.track)).not.toContain(name);
    expect(shopper.track.length).toBeGreaterThan(1);
    expect(shopper.track.filter((row) => row.actorName !== null)).toEqual([]);
    expect(shopper.track.find((row) => row.toStatus === 'CANCELLED')).toMatchObject({
      actorType: 'CUSTOMER',
      note: mine,
    });
  });
});

/* ------------------------------------------ public tracking by AWB (BC-47) */

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

describe('public tracking by AWB (BC-47)', () => {
  /** What identifies the buyer or the order: none of it may reach the public page. */
  async function buyerFacts(order: PaidOrderFixture, shipmentNumber: string): Promise<string[]> {
    const placed = await prisma.order.findUniqueOrThrow({
      where: { id: order.orderId },
      include: { items: true, addresses: true },
    });
    return [
      shipmentNumber,
      placed.orderNumber,
      ...placed.items.flatMap((item) => [item.sku, item.productName]),
      ...placed.addresses.flatMap((address) => [
        address.fullName,
        address.phone,
        address.line1,
        address.pincode,
      ]),
      ...[placed.guestEmail, placed.guestPhone, placed.guestName].filter(
        (fact): fact is string => fact !== null,
      ),
    ].filter((fact) => fact.length >= 4);
  }

  /** A manual parcel docketed as `awb` with `courierName` and moved through `statuses`. */
  async function parcelAt(awb: string, statuses: string[], courierName = 'Own truck') {
    const order = await paidOrder(1);
    const shipmentNumber = await draft(order, 1);
    await docket(shipmentNumber, awb, courierName);
    for (const status of statuses) await moveTo(shipmentNumber, status);
    return { order, shipmentNumber };
  }

  async function track(awb: string) {
    const response = await request(app).get(`${API}/track/shipments/${enc(awb)}`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body as { data: PublicShipmentTrackingDto };
  }

  it.each([
    ['on its way', ['PICKED_UP', 'IN_TRANSIT'], 'IN_TRANSIT'],
    ['delivery attempted', ['PICKED_UP', 'OUT_FOR_DELIVERY', 'UNDELIVERED'], 'UNDELIVERED'],
    ['delivered', ['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED'], 'DELIVERED'],
    ['coming back to us', ['PICKED_UP', 'IN_TRANSIT', 'RTO_INITIATED'], 'RTO_INITIATED'],
    [
      'back with us',
      ['PICKED_UP', 'IN_TRANSIT', 'RTO_INITIATED', 'RTO_DELIVERED'],
      'RTO_DELIVERED',
    ],
    ['lost', ['PICKED_UP', 'LOST'], 'LOST'],
  ])(
    'answers the shared shape for a parcel %s, and nothing about the buyer',
    async (_, statuses, status) => {
      const awb = `PUB-${tag()}`;
      const { order, shipmentNumber } = await parcelAt(awb, statuses);

      const body = await track(awb);
      const tracking = publicShipmentTrackingDtoSchema.parse(body.data);

      expect(tracking).toMatchObject({ awbNumber: awb, status, courierName: 'Own truck' });
      expect(tracking.timeline.map((event) => event.status)).toEqual(
        expect.arrayContaining(['AWB_ASSIGNED', status]),
      );
      expect(tracking.deliveredAt !== null).toBe(status === 'DELIVERED');

      const facts = await buyerFacts(order, shipmentNumber);
      // G1: there is something to leak.
      expect(facts.length).toBeGreaterThan(4);
      const text = JSON.stringify(body);
      for (const fact of facts) expect(text, fact).not.toContain(fact);
    },
  );

  it('answers the shared shape for a cancelled parcel, before and after the courier had it', async () => {
    for (const [statuses, status] of [
      [[], 'CANCELLED'],
      [['PICKED_UP'], 'CANCELLATION_REQUESTED'],
    ] as const) {
      const awb = `PUB-${tag()}`;
      const { shipmentNumber } = await parcelAt(awb, [...statuses]);
      const cancelled = await post(`/shipments/${enc(shipmentNumber)}/cancel`, {
        reason: 'Customer asked us to hold it',
      });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);

      const tracking = publicShipmentTrackingDtoSchema.parse((await track(awb)).data);
      expect(tracking).toMatchObject({ awbNumber: awb, status, deliveredAt: null });
    }
  });

  it('answers the newer of two parcels docketed with one tracking number, every time', async () => {
    const awb = `TWIN-${tag()}`;
    const older = await parcelAt(awb, ['PICKED_UP', 'IN_TRANSIT']);
    // One courier never carries a number twice (AWB_TAKEN, UX-46); two couriers can.
    const newer = await parcelAt(awb, [], 'Second courier');

    // G1: two parcels really share the number, and they can be told apart by their status.
    const shared = await prisma.shipment.findMany({
      where: { awbNumber: awb },
      select: { shipmentNumber: true, status: true },
    });
    expect(shared.map((row) => row.shipmentNumber).sort()).toEqual(
      [older.shipmentNumber, newer.shipmentNumber].sort(),
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await track(awb)).data.status, `lookup ${attempt}`).toBe('AWB_ASSIGNED');
    }
  });

  it('finds a tracking number however it is typed, and a docket stored before B4 as it was stored', async () => {
    const run = tag();

    // Since B4 a docket is stored trimmed and upper-cased; a shopper types it any way.
    await parcelAt(`DL ${run}`, ['PICKED_UP']);
    const typed = await request(app).get(
      `${API}/track/shipments/${enc(`  dl ${run.toLowerCase()} `)}`,
    );
    expect(typed.status, JSON.stringify(typed.body)).toBe(200);
    expect(typed.body.data).toMatchObject({ awbNumber: `DL ${run}`, status: 'PICKED_UP' });

    // A docket stored before B4 kept the case it was typed in, and the column compares bytes.
    const legacy = `old-${run.toLowerCase()}`;
    const old = await parcelAt(`OLD-${run}`, ['PICKED_UP', 'IN_TRANSIT']);
    await prisma.shipment.update({
      where: { shipmentNumber: old.shipmentNumber },
      data: { awbNumber: legacy },
    });
    expect((await track(legacy)).data).toMatchObject({ awbNumber: legacy, status: 'IN_TRANSIT' });

    // The same number docketed since B4 on a newer parcel: the newer answers, however it is typed.
    await parcelAt(`OLD-${run}`, [], 'Second courier');
    // G1: two parcels carry the number, one in each spelling.
    expect(
      (
        await prisma.shipment.findMany({
          where: { awbNumber: { in: [legacy, `OLD-${run}`] } },
          select: { awbNumber: true },
        })
      )
        .map((row) => row.awbNumber)
        .sort(),
    ).toEqual([`OLD-${run}`, legacy]);
    for (const spelling of [legacy, `OLD-${run}`, ` Old-${run.toLowerCase()}`]) {
      expect((await track(spelling)).data, spelling).toMatchObject({
        awbNumber: `OLD-${run}`,
        status: 'AWB_ASSIGNED',
      });
    }
  });

  it('answers the tracking link staff gave a hand-arranged parcel, and null when they gave none', async () => {
    // B4: a parcel booked by hand in one step, with the courier's own tracking page.
    const linked = `LINK-${tag()}`;
    const trackingUrl = `https://track.example.com/parcel/${linked}`;
    await draft(await paidOrder(1), 1, {
      courierName: 'Blue Dart',
      awbNumber: linked,
      trackingUrl,
    });
    const plain = `PUB-${tag()}`;
    await parcelAt(plain, ['PICKED_UP']);

    const withLink = publicShipmentTrackingDtoSchema.parse((await track(linked)).data);
    expect(withLink).toMatchObject({ awbNumber: linked, courierName: 'Blue Dart', trackingUrl });
    const withoutLink = publicShipmentTrackingDtoSchema.parse((await track(plain)).data);
    expect(withoutLink).toMatchObject({ awbNumber: plain, status: 'PICKED_UP', trackingUrl: null });
  });

  it('never shows what staff typed: a manual description or location, an NDR note, a cancel reason', async () => {
    const run = tag();
    const typed = {
      description: `DESC-${run} rerouted after a call with the buyer`,
      location: `LOC-${run} Bhiwandi yard`,
      undelivered: `UNDEL-${run} buyer not home, neighbour refused`,
      note: `NOTE-${run} buyer asked us to take it back`,
      reason: `REASON-${run} buyer refused to pay`,
    };

    // One parcel goes out, fails a delivery and comes back on an NDR decision.
    const returning = `PUB-${tag()}`;
    const { shipmentNumber: back } = await parcelAt(returning, ['PICKED_UP']);
    await moveTo(back, 'IN_TRANSIT', { description: typed.description, location: typed.location });
    await moveTo(back, 'OUT_FOR_DELIVERY');
    await moveTo(back, 'UNDELIVERED', { description: typed.undelivered });
    const ndr = await prisma.ndrRecord.findFirstOrThrow({
      where: { shipment: { shipmentNumber: back } },
    });
    const acted = await post(`/ndr/${ndr.id}/action`, { action: 'RETURN', note: typed.note });
    expect(acted.status, JSON.stringify(acted.body)).toBe(200);

    // Another is cancelled after the courier had it.
    const cancelledAwb = `PUB-${tag()}`;
    const { shipmentNumber: stopped } = await parcelAt(cancelledAwb, ['PICKED_UP']);
    const cancelled = await post(`/shipments/${enc(stopped)}/cancel`, { reason: typed.reason });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);

    const answers = [(await track(returning)).data, (await track(cancelledAwb)).data];
    // Every word staff typed carries this run's tag: none of it may reach the public answer.
    expect(JSON.stringify(answers)).not.toContain(run);

    // Each entry staff wrote says the standard words for its status, and no place.
    const [rto, cancel] = answers.map((answer) => publicShipmentTrackingDtoSchema.parse(answer));
    const said = (status: string) =>
      [...rto!.timeline, ...cancel!.timeline].filter((event) => event.status === status);
    expect(said('IN_TRANSIT')).toEqual([
      expect.objectContaining({ description: 'Your parcel is on its way.', location: null }),
    ]);
    expect(said('OUT_FOR_DELIVERY')).toEqual([
      expect.objectContaining({ description: 'Your parcel is out for delivery today.' }),
    ]);
    expect(said('RTO_INITIATED')).toEqual([
      expect.objectContaining({
        description: 'This parcel is on its way back to us. We’ll be in touch.',
      }),
    ]);
    expect(said('CANCELLATION_REQUESTED')).toEqual([
      expect.objectContaining({ description: 'This shipment is being cancelled.' }),
    ]);
    expect([...rto!.timeline, ...cancel!.timeline].every((event) => event.location === null)).toBe(
      true,
    );

    // G1: the admin's own view keeps every word staff typed.
    const internal = JSON.stringify([(await detail(back)).events, (await detail(stopped)).events]);
    for (const words of Object.values(typed)) expect(internal, words).toContain(words);
  });

  it('keeps a courier scan in the courier’s words, and drops what has nothing standard to say', () => {
    const at = new Date('2026-12-08T09:30:00.000Z');
    const event = (overrides: Partial<Parameters<typeof publicTimeline>[0][number]>) => ({
      status: 'IN_TRANSIT',
      description: 'typed by staff',
      location: 'Bhiwandi yard',
      source: 'ADMIN',
      occurredAt: at,
      isCustomerVisible: true,
      ...overrides,
    });

    expect(
      publicTimeline([
        event({ source: 'PROVIDER_POLL', description: 'Reached Pune hub', location: 'Pune' }),
        event({ source: 'PROVIDER_WEBHOOK', status: null, description: 'Bagged', location: null }),
        event({ source: 'ADMIN' }),
        event({ source: 'SYSTEM', status: 'DELIVERED' }),
        event({ source: 'ADMIN', status: null }),
        event({ source: 'PROVIDER_POLL', isCustomerVisible: false }),
      ]),
    ).toEqual([
      {
        status: 'IN_TRANSIT',
        description: 'Reached Pune hub',
        location: 'Pune',
        occurredAt: at.toISOString(),
      },
      { status: null, description: 'Bagged', location: null, occurredAt: at.toISOString() },
      {
        status: 'IN_TRANSIT',
        description: 'Your parcel is on its way.',
        location: null,
        occurredAt: at.toISOString(),
      },
      {
        status: 'DELIVERED',
        description: 'Your parcel was delivered.',
        location: null,
        occurredAt: at.toISOString(),
      },
    ]);
  });

  it('refuses a tracking number its rule refuses with 422, and an unknown one with 404', async () => {
    for (const awb of ['ab', 'x'.repeat(61)]) {
      const refused = await request(app).get(`${API}/track/shipments/${awb}`);
      expect(refused.status, awb).toBe(422);
      expect(refused.body.error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: [expect.objectContaining({ location: 'params', path: 'awb' })],
      });
    }

    const unknown = await request(app).get(`${API}/track/shipments/NOPE-${tag()}`);
    expect(unknown.status).toBe(404);
  });

  it('is documented by the shared schema, named in OpenAPI', async () => {
    // The shared schema and the shared type say the same thing: this line does not compile else.
    const sameShape: Same<
      z.infer<typeof publicShipmentTrackingDtoSchema>,
      PublicShipmentTrackingDto
    > = true;
    expect(sameShape).toBe(true);

    const document = (await request(app).get('/openapi.json')).body as {
      paths: Record<string, Record<string, unknown>>;
      components: { schemas: Record<string, { required?: string[]; properties?: object }> };
    };

    const route = JSON.stringify(document.paths['/api/v1/track/shipments/{awb}']?.get);
    expect(route).toContain('#/components/schemas/PublicShipmentTracking');

    const schema = document.components.schemas.PublicShipmentTracking;
    expect(Object.keys(schema?.properties ?? {}).sort()).toEqual([
      'awbNumber',
      'courierName',
      'deliveredAt',
      'estimatedDeliveryAt',
      'status',
      'timeline',
      'trackingUrl',
    ]);
    expect([...(schema?.required ?? [])].sort()).toEqual(
      Object.keys(schema?.properties ?? {}).sort(),
    );
  });
});

/* ------------------------------------------------- the shipment records */

describe('shipment records', () => {
  it('lets exactly one of two racing status changes win (compare-and-set)', async () => {
    const order = await paidOrder(1);
    const shipmentNumber = await draft(order, 1);
    const row = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });

    const [packed, cancelled] = await Promise.all([
      shipmentRepository.transitionStatus(row.id, 'DRAFT', { status: 'READY' }),
      shipmentRepository.transitionStatus(row.id, 'DRAFT', {
        status: 'CANCELLED',
        cancelReason: 'raced',
      }),
    ]);

    expect([packed, cancelled].filter(Boolean)).toHaveLength(1);
    const after = await prisma.shipment.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.status).toBe(packed ? 'READY' : 'CANCELLED');
    expect(after.version).toBe(row.version + 1);

    // A writer still holding the DRAFT snapshot changes nothing.
    expect(await shipmentRepository.transitionStatus(row.id, 'DRAFT', { status: 'READY' })).toBe(
      false,
    );
    expect((await prisma.shipment.findUniqueOrThrow({ where: { id: row.id } })).version).toBe(
      row.version + 1,
    );
  });

  it('counts shipments by status, moving a cancelled draft from one count to the other', async () => {
    const countOf = (rows: { status: string; count: number }[], status: string) =>
      rows.find((row) => row.status === status)?.count ?? 0;

    const before = await shipmentRepository.countsByStatus();
    const order = await paidOrder(1);
    const shipmentNumber = await draft(order, 1);

    const drafted = await shipmentRepository.countsByStatus();
    expect(countOf(drafted, 'DRAFT')).toBe(countOf(before, 'DRAFT') + 1);

    const cancelled = await post(`/shipments/${enc(shipmentNumber)}/cancel`, {
      reason: 'Packed in error',
    });
    expect(cancelled.status).toBe(200);

    const after = await shipmentRepository.countsByStatus();
    expect(countOf(after, 'DRAFT')).toBe(countOf(before, 'DRAFT'));
    expect(countOf(after, 'CANCELLED')).toBe(countOf(before, 'CANCELLED') + 1);
    expect(after.reduce((total, row) => total + row.count, 0)).toBe(await prisma.shipment.count());
  });

  it('gives the tracking poller in-flight parcels not synced since the cutoff, never-synced first', async () => {
    const run = tag();
    const order = await paidOrder(5);
    const [neverSynced, longAgo, justNow, drafted, delivered] = [
      await draft(order, 1),
      await draft(order, 1),
      await draft(order, 1),
      await draft(order, 1),
      await draft(order, 1),
    ];

    for (const [index, shipmentNumber] of [neverSynced, longAgo, justNow, delivered].entries()) {
      await docket(shipmentNumber, `SYNC-${run}-${index}`, 'Own truck');
    }
    await moveTo(delivered, 'PICKED_UP');
    await moveTo(delivered, 'DELIVERED');

    const now = Date.now();
    await prisma.shipment.update({
      where: { shipmentNumber: longAgo },
      data: { lastSyncedAt: new Date(now - 2 * 60 * 60_000) },
    });
    await prisma.shipment.update({
      where: { shipmentNumber: justNow },
      data: { lastSyncedAt: new Date(now) },
    });

    const cutoff = new Date(now - 60 * 60_000);
    const stale = (await shipmentRepository.findStale(cutoff, 1_000)).map(
      (shipment) => shipment.shipmentNumber,
    );

    expect(stale).toContain(neverSynced);
    expect(stale).toContain(longAgo);
    expect(stale.indexOf(neverSynced)).toBeLessThan(stale.indexOf(longAgo));
    expect(stale).not.toContain(justNow);
    // Not yet with a courier, or already finished: nothing to poll.
    expect(stale).not.toContain(drafted);
    expect(stale).not.toContain(delivered);

    expect(await shipmentRepository.findStale(cutoff, 1)).toHaveLength(1);
  });

  it('keeps one copy of a courier scan, refuses an event for a missing parcel, and hides internal entries', async () => {
    const run = tag();
    const order = await paidOrder(1);
    const shipmentNumber = await draft(order, 1);
    await docket(shipmentNumber, `EVT-${run}`, 'Own truck');
    const row = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });

    const scan = {
      shipmentId: row.id,
      status: 'IN_TRANSIT',
      providerStatus: 'IN TRANSIT',
      description: `Reached hub ${run}`,
      location: 'Pune hub',
      source: 'PROVIDER_POLL',
      dedupeKey: `scan-${run}`,
      isCustomerVisible: true,
    };

    expect(await shipmentEventRepository.append(scan)).toEqual({ created: true });
    // The courier replays the same scan: no second copy.
    expect(await shipmentEventRepository.append(scan)).toEqual({ created: false });
    expect(
      await shipmentEventRepository.append({
        shipmentId: row.id,
        description: `Re-taped ${run}`,
        source: 'ADMIN',
        isCustomerVisible: false,
      }),
    ).toEqual({ created: true });

    // A failure that is not a duplicate is not swallowed.
    await expect(
      shipmentEventRepository.append({
        shipmentId: `missing-${run}`,
        description: 'orphan',
        source: 'ADMIN',
      }),
    ).rejects.toMatchObject({ code: 'P2003' });

    const all = await shipmentEventRepository.listFor(row.id);
    const visible = await shipmentEventRepository.listFor(row.id, true);

    expect(all.filter((event) => event.dedupeKey === `scan-${run}`)).toHaveLength(1);
    expect(all.some((event) => event.description === `Re-taped ${run}`)).toBe(true);
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.length).toBeLessThan(all.length);
    expect(visible.every((event) => event.isCustomerVisible)).toBe(true);
    expect(visible.some((event) => event.description === `Re-taped ${run}`)).toBe(false);

    const times = all.map((event) => event.occurredAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));

    const found = await shipmentRepository.findById(row.id);
    expect(found?.shipmentNumber).toBe(shipmentNumber);
    expect(found?.items).toHaveLength(1);
    expect(found?.events).toHaveLength(all.length);
    expect(await shipmentRepository.findById(`missing-${run}`)).toBeNull();
  });
});

/* ------------------------------------------------- the shipping settings */

describe('the shipping settings (A-185)', () => {
  const SETTINGS = '/shipping/settings';

  function put(body: Record<string, unknown>, session: Session = admin) {
    return request(app)
      .put(`${ADMIN_API}${SETTINGS}`)
      .set('Cookie', session.header)
      .set('X-CSRF-Token', session.csrf)
      .send(body);
  }

  /** Back to the seeded defaults, whatever a test changed. */
  async function restore(): Promise<void> {
    const response = await put({
      defaultProviderCode: 'MANUAL',
      defaultPickupLocationCode: 'MAIN',
      returnWindowDays: 7,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  }

  it('reads what a shipment and a return act on, and the choices for each default', async () => {
    const response = await get(SETTINGS);

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data).toMatchObject({
      defaultProviderCode: 'MANUAL',
      defaultPickupLocationCode: 'MAIN',
      returnWindowDays: 7,
    });
    const { providers, pickupLocations } = response.body.data.options as {
      providers: { code: string; name: string; driver: string }[];
      pickupLocations: { code: string; name: string; city: string }[];
    };
    // Usable couriers only: Shiprocket is on hold here, so it is not offered.
    expect(providers.map((row) => row.code).sort()).toEqual(['MANUAL', 'MOCK']);
    expect(providers.find((row) => row.code === 'MANUAL')).toMatchObject({ driver: 'manual' });
    expect(pickupLocations).toEqual([
      expect.objectContaining({ code: 'MAIN', city: 'Navi Mumbai' }),
    ]);
    // Neither the courier automation of Phase 10 nor the payment settings' COD switches.
    expect(Object.keys(response.body.data).sort()).toEqual([
      'defaultPickupLocationCode',
      'defaultProviderCode',
      'options',
      'returnWindowDays',
    ]);
  });

  it('saves the return window the returns service and the storefront read, with an audit row', async () => {
    try {
      const saved = await put({ returnWindowDays: 21 });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(saved.body.data.returnWindowDays).toBe(21);

      expect((await get(SETTINGS)).body.data.returnWindowDays).toBe(21);
      const shown = await request(app).get(`${API}/settings/public`);
      expect(shown.body.data['fulfilment.return_window_days']).toBe(21);
      // A-146 with A-185: the save tells the storefront, as every settings write does.
      const told = await prisma.outboxEvent.findMany({
        where: { topic: 'settings.changed', aggregateId: 'shipping' },
        select: { payloadJson: true },
      });
      expect(
        told.some((row) =>
          (JSON.parse(row.payloadJson) as { keys: string[] }).keys.includes(
            'fulfilment.return_window_days',
          ),
        ),
      ).toBe(true);

      const audit = await prisma.auditLog.findFirst({
        where: { entity: 'ShippingSettings', actorId: admin.id },
        orderBy: { createdAt: 'desc' },
      });
      expect(audit).toMatchObject({ action: 'SETTING_CHANGED' });
      expect(JSON.parse(audit!.changesJson ?? 'null')).toEqual({
        before: { returnWindowDays: 7 },
        after: { returnWindowDays: 21 },
      });
    } finally {
      await restore();
    }
  });

  it('publishes the return window the returns enforce, whatever its row holds (BC-75 sibling)', async () => {
    const KEY = 'fulfilment.return_window_days';
    /** What the storefront reads: the whole public map, and the `fulfilment` group alone. */
    const published = async () => {
      const all = await request(app).get(`${API}/settings/public`);
      const group = await request(app).get(`${API}/settings/public`).query({ group: 'fulfilment' });
      expect(all.status, JSON.stringify(all.body)).toBe(200);
      expect(group.body.data[KEY], 'the group answers the same').toEqual(all.body.data[KEY]);
      return all.body.data[KEY] as unknown;
    };
    /** What a return is held to: the window the shipping settings read. */
    const enforced = async () => (await get(SETTINGS)).body.data.returnWindowDays as number;

    try {
      // A row nobody can read: returns are held to RETURN_WINDOW_DAYS, and the shop says so.
      await prisma.appSetting.update({ where: { key: KEY }, data: { value: 'a week' } });
      await settingService.invalidate();
      expect(await enforced()).toBe(env.RETURN_WINDOW_DAYS);
      expect(await published()).toBe(env.RETURN_WINDOW_DAYS);

      // No row at all: the same.
      await prisma.appSetting.delete({ where: { key: KEY } });
      await settingService.invalidate();
      expect(await enforced()).toBe(env.RETURN_WINDOW_DAYS);
      expect(await published()).toBe(env.RETURN_WINDOW_DAYS);
    } finally {
      await restore();
    }
  });

  it('makes a courier and a pickup point the defaults a shipment naming neither uses', async () => {
    const extra = await prisma.pickupLocation.create({
      data: {
        code: `WH_${tag()}`,
        name: 'Second warehouse',
        contactName: 'Dispatch Desk',
        phone: '919810000011',
        line1: 'Unit 4, Bhiwandi Logistics Park',
        city: 'Bhiwandi',
        state: 'Maharashtra',
        stateCode: 'MH',
        pincode: '421302',
      },
    });

    try {
      const saved = await put({
        defaultProviderCode: 'mock',
        defaultPickupLocationCode: extra.code,
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(saved.body.data).toMatchObject({
        defaultProviderCode: 'MOCK',
        defaultPickupLocationCode: extra.code,
      });

      // Exactly one default of each, and it is the one a new parcel takes.
      expect(await prisma.shippingProvider.count({ where: { isDefault: true } })).toBe(1);
      expect(await prisma.pickupLocation.count({ where: { isDefault: true } })).toBe(1);

      const order = await paidOrder(1);
      const created = await post(`/orders/${enc(order.orderNumber)}/shipments`, {
        items: [{ orderItemId: order.itemId, qty: 1 }],
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const parcel = await prisma.shipment.findUniqueOrThrow({
        where: { shipmentNumber: created.body.data.shipmentNumber as string },
      });
      expect(parcel).toMatchObject({ providerCode: 'MOCK', pickupLocationId: extra.id });
    } finally {
      await restore();
      await prisma.shipment.updateMany({
        where: { pickupLocationId: extra.id },
        data: { pickupLocationId: null },
      });
      await prisma.pickupLocation.delete({ where: { id: extra.id } });
    }
  });

  it('refuses an unknown or unusable default by its field, and then changes nothing', async () => {
    const inactive = await prisma.pickupLocation.create({
      data: {
        code: `OLD_${tag()}`,
        name: 'Closed warehouse',
        contactName: 'Nobody',
        phone: '919810000012',
        line1: 'Old Godown Road',
        city: 'Thane',
        state: 'Maharashtra',
        stateCode: 'MH',
        pincode: '400601',
        isActive: false,
      },
    });

    try {
      const cases: [Record<string, unknown>, string, string][] = [
        [
          { defaultProviderCode: 'NOPE_COURIER' },
          'SHIPPING_PROVIDER_UNKNOWN',
          'defaultProviderCode',
        ],
        [
          { defaultProviderCode: 'SHIPROCKET' },
          'SHIPPING_PROVIDER_DISABLED',
          'defaultProviderCode',
        ],
        [
          { defaultPickupLocationCode: 'NOWHERE' },
          'PICKUP_LOCATION_UNKNOWN',
          'defaultPickupLocationCode',
        ],
        [
          { defaultPickupLocationCode: inactive.code },
          'PICKUP_LOCATION_INACTIVE',
          'defaultPickupLocationCode',
        ],
      ];

      for (const [body, code, field] of cases) {
        // A valid window beside the refused field is not saved either.
        const refused = await put({ ...body, returnWindowDays: 45 });
        expect(refused.status, JSON.stringify(refused.body)).toBe(422);
        expect(refused.body.error).toMatchObject({ code, details: { field } });
      }

      expect((await get(SETTINGS)).body.data).toMatchObject({
        defaultProviderCode: 'MANUAL',
        defaultPickupLocationCode: 'MAIN',
        returnWindowDays: 7,
      });
    } finally {
      await prisma.pickupLocation.delete({ where: { id: inactive.id } });
    }
  });

  it('accepts no field nothing reads: the COD switches are the payment settings', async () => {
    for (const body of [
      { codEnabled: false },
      { codMaxOrderPaise: 100 },
      { courierStrategy: 'FASTEST' },
      { trackingSyncMinutes: 30 },
      { returnWindowDays: 400 },
    ]) {
      const refused = await put(body);
      expect(refused.status, JSON.stringify(body)).toBe(422);
      expect(refused.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('keeps exactly one default courier when two admins change it at once', async () => {
    try {
      const results = await Promise.all([
        put({ defaultProviderCode: 'MOCK' }),
        put({ defaultProviderCode: 'MANUAL' }),
      ]);

      for (const result of results) {
        expect([200, 409], JSON.stringify(result.body)).toContain(result.status);
      }
      expect(results.some((result) => result.status === 200)).toBe(true);

      const defaults = await prisma.shippingProvider.findMany({ where: { isDefault: true } });
      expect(defaults).toHaveLength(1);
      expect((await get(SETTINGS)).body.data.defaultProviderCode).toBe(defaults[0]!.code);
    } finally {
      await restore();
    }
  });

  it('needs the settings permissions', async () => {
    const run = tag().toLowerCase();
    const role = await prisma.role.findUniqueOrThrow({ where: { code: 'ORDER_MANAGER' } });
    const email = `order.manager.${run}@clearwood.local`;
    const user = await prisma.adminUser.create({
      data: {
        email,
        name: 'Order manager',
        passwordHash: await passwordService.hash(TEST_PASSWORD),
        status: 'ACTIVE',
        roles: { create: { roleId: role.id } },
      },
    });
    const login = await request(app)
      .post(`${ADMIN_API}/auth/login`)
      .send({ email, password: TEST_PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const manager = sessionFrom(login, 'cw_adm_csrf', user.id);

    const read = await request(app).get(`${ADMIN_API}${SETTINGS}`).set('Cookie', manager.header);
    expect(read.status).toBe(403);
    expect((await put({ returnWindowDays: 3 }, manager)).status).toBe(403);
    // G1: the same request from a settings admin is allowed.
    expect((await get(SETTINGS)).status).toBe(200);
  });
});
