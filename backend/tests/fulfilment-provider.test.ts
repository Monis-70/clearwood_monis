import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';

import {
  ndrActionResultDtoSchema,
  ndrActionSchema,
  ndrRecordDtoSchema,
  shipmentDtoSchema,
  type shipmentAllowedActionSchema,
  type shipmentEventDtoSchema,
  type shipmentItemDtoSchema,
  type shipmentPackageDtoSchema,
} from '@shared/schemas/fulfilment';
import { istDayStart, istLocalToInstant } from '@shared/time';
import type {
  CourierOptionDto,
  NdrActionResultDto,
  NdrRecordDto,
  ShipmentAllowedAction,
  ShipmentDto as SharedShipmentDto,
  ShipmentEventDto,
  ShipmentItemDto,
  ShipmentPackageDto,
} from '@shared/types/fulfilment';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import {
  MOCK_SHIPPING_TOKEN,
  MockShippingDriver,
  ProviderError,
  ShiprocketShippingDriver,
  type ShippingHttpClient,
} from '../src/drivers/shipping';
import { passwordService } from '../src/modules/auth/password.service';
import { providerGateway } from '../src/modules/fulfilment/providerGateway.service';
import { rankCouriers, shipmentService } from '../src/modules/fulfilment/shipment.service';
import { trackingService } from '../src/modules/fulfilment/tracking.service';
import { orderRepository } from '../src/repositories/order.repository';
import {
  ndrRepository,
  pickupLocationRepository,
  providerOperationRepository,
  shipmentRepository,
  shippingProviderRepository,
} from '../src/repositories/shipment.repository';

import { placeAndPayOrder, Shopper, type PaidOrderFixture } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * Couriers, through the seeded MOCK provider: quoting, booking an AWB, pickups, cancellation,
 * tracking, failed deliveries and the operation journal, driven over the admin HTTP API the way the
 * admin panel drives them.
 *
 * MOCK is a provider ROW with the `mock` driver - a complete offline courier network that never
 * opens a socket. Shiprocket stays inert. Every test takes a FRESH mock courier
 * (`providerGateway.invalidate`), so its in-memory parcels and scenario belong to that test alone and
 * the gateway's 60 s driver cache cannot be rebuilt half way through one.
 *
 * Code no route reaches yet (the shipping webhook, provider and pickup records, the journal sweep)
 * is driven through its service or repository.
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_API = `${API}/admin`;
const payments = paymentDriver as MockPaymentDriver;
/** 8 kg a unit, so a derived parcel weight is a real number and not the 500 g booking floor. */
const SLUG = 'taal-bar-stool';
const COD_SLUG = 'mahseer-counter-stool';
const TEST_PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  header: string;
  csrf: string;
}

interface EventDto {
  status: string | null;
  description: string;
  source: string;
  isCustomerVisible: boolean;
  occurredAt: string;
}

interface ShipmentDto {
  shipmentNumber: string;
  status: string;
  providerCode: string;
  awbNumber: string | null;
  courierName: string | null;
  shippingCostPaise: number;
  pickupScheduledAt: string | null;
  estimatedDeliveryAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  events: EventDto[];
  allowedActions?: { action: string; toStatuses?: string[] }[];
}

interface NdrDto {
  id: string;
  status: string;
  actionTaken: string | null;
  providerAccepted?: boolean;
  shipment: { shipmentNumber: string };
}

/** True exactly when the two types are the same: a check the compiler makes. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

let admin: Session;
let courier: MockShippingDriver;
let mockProviderId: string;
let manualProviderId: string;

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
      name: 'Courier desk',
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

/** Order and shipment numbers contain slashes, so they travel as one encoded segment. */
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

/** A fresh MOCK courier with no parcels and the `success` scenario, cached for this test. */
async function freshCourier(): Promise<MockShippingDriver> {
  providerGateway.invalidate('MOCK');
  const { driver } = await providerGateway.resolve('MOCK');
  if (!(driver instanceof MockShippingDriver)) {
    throw new Error('the seeded MOCK provider must use the mock driver');
  }
  return driver;
}

async function draft(orderNumber: string, body: Record<string, unknown> = {}): Promise<string> {
  const response = await post(`/orders/${enc(orderNumber)}/shipments`, {
    providerCode: 'MOCK',
    ...body,
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data.shipmentNumber as string;
}

/** A MOCK parcel registered with the courier and holding an AWB. */
async function booked(orderNumber: string, courierId = '11') {
  const shipmentNumber = await draft(orderNumber);
  const response = await post(`/shipments/${enc(shipmentNumber)}/awb`, { courierId });
  expect(response.status, JSON.stringify(response.body)).toBe(200);

  const row = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });
  expect(row.awbNumber).toBeTruthy();
  expect(row.providerShipmentId).toBeTruthy();

  return {
    shipmentNumber,
    id: row.id,
    awbNumber: row.awbNumber!,
    providerShipmentId: row.providerShipmentId!,
  };
}

async function detail(shipmentNumber: string): Promise<ShipmentDto> {
  const response = await get(`/shipments/${enc(shipmentNumber)}`);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.data as ShipmentDto;
}

async function moveTo(shipmentNumber: string, status: string, description?: string) {
  const response = await post(`/shipments/${enc(shipmentNumber)}/status`, {
    status,
    isCustomerVisible: true,
    ...(description ? { description } : {}),
  });
  expect(response.status, `${status}: ${JSON.stringify(response.body)}`).toBe(200);
}

async function remainingOf(orderNumber: string): Promise<number> {
  const response = await get(`/orders/${enc(orderNumber)}/shipments`);
  expect(response.status).toBe(200);
  return (response.body.data.remaining as { remaining: number }[]).reduce(
    (total, line) => total + line.remaining,
    0,
  );
}

/** Cash on delivery: confirmed the moment it is placed, with the whole amount still due. */
async function codOrder(qty: number) {
  const shopper = new Shopper();
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug: COD_SLUG },
    include: { variants: { where: { deletedAt: null }, take: 1 } },
  });

  const added = await shopper.post('/cart/items', {
    productId: product.id,
    variantId: product.variants[0]!.id,
    qty,
  });
  expect(added.status, JSON.stringify(added.body)).toBe(201);

  const init = await shopper.post('/checkout/init', {
    contact: { email: `cod.${tag().toLowerCase()}@example.com`, phone: '919810000456' },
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

  return (await orderRepository.findByNumber(placed.body.data.orderNumber))!;
}

beforeAll(async () => {
  payments.setScenario('success');
  admin = await signIn('courier.desk@clearwood.local');

  await setStockForProduct(SLUG, 500);
  await setStockForProduct(COD_SLUG, 100);

  const mock = await shippingProviderRepository.findByCode('MOCK');
  const manual = await shippingProviderRepository.findByCode('MANUAL');
  if (!mock?.isActive || !manual) throw new Error('the seed must provide MOCK (active) and MANUAL');

  mockProviderId = mock.id;
  manualProviderId = manual.id;
});

beforeEach(async () => {
  courier = await freshCourier();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/* ---------------------------------------------------------------- quoting */

describe('quoting couriers for an order', () => {
  // Quotes come from the DEFAULT provider; MANUAL has no courier API, so MOCK stands in.
  beforeEach(async () => {
    await shippingProviderRepository.setDefault(mockProviderId);
  });

  afterEach(async () => {
    await shippingProviderRepository.setDefault(manualProviderId);
  });

  it('ranks the couriers cheapest first, quoting to the order address and its own weight', async () => {
    const order = await paidOrder(2);
    const lines = await prisma.orderItem.findMany({ where: { orderId: order.orderId } });
    const weightGrams = lines.reduce(
      (total, line) => total + (line.weightGrams ?? 0) * line.qty,
      0,
    );
    // G1: the derived weight is real, not the 500 g floor every quote falls back to.
    expect(weightGrams).toBeGreaterThan(500);

    const quoted = await get(`/orders/${enc(order.orderNumber)}/serviceability`);
    expect(quoted.status, JSON.stringify(quoted.body)).toBe(200);
    expect(quoted.body.success).toBe(true);

    const options = quoted.body.data as CourierOptionDto[];
    expect(options.length).toBeGreaterThan(1);

    const charges = options.map((option) => option.chargePaise);
    expect(charges).toEqual([...charges].sort((a, b) => a - b));
    expect(options[0]).toMatchObject({ isRecommended: true, providerCode: 'MOCK' });
    expect(options[0]!.recommendationReason).toMatch(/cheapest/i);
    expect(
      options.slice(1).every((option) => !option.isRecommended && !option.recommendationReason),
    ).toBe(true);
    // The destination is the order's own shipping pincode.
    expect(options.every((option) => option.providerRawReference?.endsWith(':560025'))).toBe(true);

    // The same weight stated explicitly quotes identically, so the order's lines were the weight...
    const stated = await get(
      `/orders/${enc(order.orderNumber)}/serviceability?weightGrams=${weightGrams}`,
    );
    expect((stated.body.data as CourierOptionDto[]).map((option) => option.chargePaise)).toEqual(
      charges,
    );

    // ...and a heavier parcel costs more with every courier.
    const heavier = await get(
      `/orders/${enc(order.orderNumber)}/serviceability?weightGrams=${weightGrams * 3}`,
    );
    const heavierById = new Map(
      (heavier.body.data as CourierOptionDto[]).map((option) => [
        option.courierId,
        option.chargePaise,
      ]),
    );
    for (const option of options) {
      expect(heavierById.get(option.courierId)).toBeGreaterThan(option.chargePaise);
    }
  });

  it('narrows the quote to couriers that collect cash or pick up returns, at the pincode asked', async () => {
    const order = await paidOrder(1);
    const base = `/orders/${enc(order.orderNumber)}/serviceability`;

    const all = (await get(base)).body.data as CourierOptionDto[];

    const cod = await get(`${base}?cod=true&deliveryPincode=110001`);
    expect(cod.status, JSON.stringify(cod.body)).toBe(200);
    const codOptions = cod.body.data as CourierOptionDto[];
    expect(codOptions.length).toBeGreaterThan(0);
    expect(codOptions.length).toBeLessThan(all.length);
    expect(codOptions.every((option) => option.codAvailable && option.codChargePaise > 0)).toBe(
      true,
    );
    expect(codOptions.every((option) => option.providerRawReference?.endsWith(':110001'))).toBe(
      true,
    );

    const reverse = await get(`${base}?isReturn=true&declaredValuePaise=150000`);
    expect(reverse.status).toBe(200);
    const reverseOptions = reverse.body.data as CourierOptionDto[];
    expect(reverseOptions.length).toBeGreaterThan(0);
    expect(reverseOptions.length).toBeLessThan(all.length);
    expect(reverseOptions.every((option) => option.reversePickupAvailable)).toBe(true);
  });

  it('answers an empty quote, not an error, for a pincode no courier serves', async () => {
    const order = await paidOrder(1);

    const response = await get(
      `/orders/${enc(order.orderNumber)}/serviceability?deliveryPincode=400555`,
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, data: [] });
  });

  it('refuses to quote from an unknown pickup point, for an unknown order, or with no courier API', async () => {
    const order = await paidOrder(1);

    const nowhere = await get(
      `/orders/${enc(order.orderNumber)}/serviceability?pickupLocationCode=NOWHERE`,
    );
    expect(nowhere.status).toBe(422);
    expect(nowhere.body).toMatchObject({
      success: false,
      error: { code: 'PICKUP_LOCATION_MISSING' },
    });

    const unknown = await get(`/orders/${enc('CW/2099-00/999999')}/serviceability`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('NOT_FOUND');

    // Back to MANUAL as the default: there is nobody to ask for a price.
    await shippingProviderRepository.setDefault(manualProviderId);
    const manual = await get(`/orders/${enc(order.orderNumber)}/serviceability`);
    expect(manual.status).toBe(422);
    expect(manual.body.error.code).toBe('SHIPPING_CAPABILITY_UNSUPPORTED');
  });

  it('needs a destination when no order supplies one, and ranks by the strategy it is given', async () => {
    await expect(shipmentService.serviceability({ weightGrams: 2_000 })).rejects.toMatchObject({
      statusCode: 422,
      code: 'SERVICEABILITY_DESTINATION_MISSING',
      details: { field: 'deliveryPincode' },
    });
    // UX-58: a pickup point the request named and nobody configured is that field's refusal.
    await expect(
      shipmentService.serviceability({ deliveryPincode: '110001', pickupLocationCode: 'NOWHERE' }),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: 'PICKUP_LOCATION_MISSING',
      details: { field: 'pickupLocationCode' },
    });

    const fastest = await shipmentService.serviceability(
      { deliveryPincode: '110001', weightGrams: 2_000 },
      { strategy: 'FASTEST' },
    );

    expect(fastest.length).toBeGreaterThan(1);
    const days = fastest.map((option) => option.estimatedDeliveryDays ?? Number.MAX_SAFE_INTEGER);
    expect(days).toEqual([...days].sort((a, b) => a - b));
    expect(fastest[0]!.isRecommended).toBe(true);
    expect(fastest[0]!.recommendationReason).toMatch(/quickest/i);
  });
});

/* ---------------------------------------------------------------- ranking */

describe('ranking courier quotes', () => {
  const quote = (
    courierId: string,
    chargePaise: number,
    extra: Partial<CourierOptionDto> = {},
  ): CourierOptionDto => ({
    courierId,
    courierName: `Courier ${courierId}`,
    service: null,
    estimatedDeliveryDays: null,
    estimatedDeliveryDate: null,
    estimatedPickupDate: null,
    chargePaise,
    codAvailable: false,
    codChargePaise: 0,
    reversePickupAvailable: false,
    rating: null,
    providerRawReference: null,
    providerCode: 'MOCK',
    isRecommended: false,
    recommendationReason: null,
    ...extra,
  });

  const quotes = [
    quote('slow-cheap', 5_000, { estimatedDeliveryDays: 7, rating: 3.2 }),
    quote('fast', 12_000, { estimatedDeliveryDays: 1, codAvailable: true, rating: 4.1 }),
    quote('vague', 4_000, { reversePickupAvailable: true }),
    quote('cod-cheap', 8_000, {
      estimatedDeliveryDays: 3,
      codAvailable: true,
      reversePickupAvailable: true,
      rating: 4.8,
    }),
    quote('tie-fast', 6_000, { estimatedDeliveryDays: 3 }),
    quote('steady', 5_000, { estimatedDeliveryDays: 2, rating: 3.2 }),
  ];

  const ranked = (strategy: string) => rankCouriers(quotes, strategy);
  const orderOf = (strategy: string) => ranked(strategy).map((option) => option.courierId);

  it('puts the quickest promise first, breaks ties on price, and sorts an open-ended courier last', () => {
    expect(orderOf('FASTEST')).toEqual([
      'fast',
      'steady',
      'tie-fast',
      'cod-cheap',
      'slow-cheap',
      'vague',
    ]);
  });

  it('prefers couriers that collect cash, or that pick up returns, and then the cheapest of them', () => {
    expect(orderOf('COD_COMPATIBLE')).toEqual([
      'cod-cheap',
      'fast',
      'vague',
      'slow-cheap',
      'steady',
      'tie-fast',
    ]);
    expect(orderOf('RETURN_COMPATIBLE')).toEqual([
      'vague',
      'cod-cheap',
      'slow-cheap',
      'steady',
      'tie-fast',
      'fast',
    ]);
  });

  it('ranks by performance rating, an unrated courier counting as the lowest', () => {
    expect(orderOf('ADMIN_PRIORITY')).toEqual([
      'cod-cheap',
      'fast',
      'slow-cheap',
      'steady',
      'vague',
      'tie-fast',
    ]);
  });

  it('defaults to the cheapest, the quicker of two equal prices first', () => {
    const cheapest = ['vague', 'steady', 'slow-cheap', 'tie-fast', 'cod-cheap', 'fast'];

    expect(orderOf('LOWEST_COST')).toEqual(cheapest);
    // A strategy without a ranking of its own is ranked on cost.
    expect(orderOf('MANUAL')).toEqual(cheapest);
    expect(orderOf('NOT_A_STRATEGY')).toEqual(cheapest);
  });

  it('recommends only the winner, says why, and leaves the quotes it was given untouched', () => {
    const reasons: [string, RegExp][] = [
      ['FASTEST', /quickest/i],
      ['COD_COMPATIBLE', /cash on delivery/i],
      ['RETURN_COMPATIBLE', /reverse pickup/i],
      ['ADMIN_PRIORITY', /rating/i],
      ['LOWEST_COST', /cheapest/i],
      ['MANUAL', /manually/i],
    ];

    for (const [strategy, why] of reasons) {
      const [winner, ...rest] = ranked(strategy);
      expect(winner!.isRecommended, strategy).toBe(true);
      expect(winner!.recommendationReason, strategy).toMatch(why);
      expect(
        rest.every((option) => !option.isRecommended && option.recommendationReason === null),
        strategy,
      ).toBe(true);
    }

    // An unknown strategy still picks a winner, but cannot explain it.
    expect(ranked('NOT_A_STRATEGY')[0]!.recommendationReason).toBeNull();

    expect(quotes.map((option) => option.courierId)).toEqual([
      'slow-cheap',
      'fast',
      'vague',
      'cod-cheap',
      'tie-fast',
      'steady',
    ]);
    expect(quotes.every((option) => !option.isRecommended)).toBe(true);
    expect(rankCouriers([], 'FASTEST')).toEqual([]);
  });
});

/* -------------------------------------------------------------------- AWB */

describe('booking an AWB with the courier', () => {
  it("keeps the courier's AWB, cost and ETA when its own update moved the parcel to AWB_ASSIGNED first (A-041)", async () => {
    const order = await paidOrder(1);
    const shipmentNumber = await draft(order.orderNumber);
    await moveTo(shipmentNumber, 'READY');
    // The courier's "AWB assigned" lands before our booking call returns.
    await trackingService.applyUpdate(
      await shipmentService.getByNumber(shipmentNumber),
      { providerStatus: 'AWB ASSIGNED', providerStatusCode: null, scans: [] },
      'PROVIDER_WEBHOOK',
    );
    const early = await detail(shipmentNumber);
    expect(early).toMatchObject({ status: 'AWB_ASSIGNED', awbNumber: null });
    expect(early.allowedActions?.map((entry) => entry.action)).toContain('ASSIGN_AWB');

    const response = await post(`/shipments/${enc(shipmentNumber)}/awb`, { courierId: '22' });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const booked = response.body.data as ShipmentDto;
    expect(booked.awbNumber).toMatch(/^MOCKAWB/);
    expect(booked.courierName).toBe('Mock Surface');
    expect(booked.shippingCostPaise).toBeGreaterThan(0);
    expect(booked.estimatedDeliveryAt).not.toBeNull();

    const row = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });
    expect(row).toMatchObject({ status: 'AWB_ASSIGNED', awbNumber: booked.awbNumber });
    expect(
      booked.events.filter((event) => event.description.includes(booked.awbNumber!)),
      'the AWB is on the timeline',
    ).toHaveLength(1);
  });

  it('registers the parcel, books the chosen courier and journals both calls', async () => {
    const order = await paidOrder(2);
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.orderId } });
    const shipmentNumber = await draft(order.orderNumber, {
      package: { weightGrams: 9_000, lengthMm: 1_200, widthMm: 600, heightMm: 400 },
    });

    const createOrder = vi.spyOn(courier, 'createOrder');
    const startedAt = new Date();
    const response = await post(`/shipments/${enc(shipmentNumber)}/awb`, { courierId: '22' });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.success).toBe(true);

    const booked = response.body.data as ShipmentDto;
    expect(booked.status).toBe('AWB_ASSIGNED');
    expect(booked.awbNumber).toMatch(/^MOCKAWB/);
    expect(booked.courierName).toBe('Mock Surface');
    expect(booked.shippingCostPaise).toBeGreaterThan(0);
    expect(new Date(booked.estimatedDeliveryAt!).getTime()).toBeGreaterThan(Date.now());

    // The packing step (DRAFT -> READY) and the courier's registration are two entries now.
    const registered = booked.events.find((event) =>
      event.description.startsWith('Registered with '),
    );
    expect(registered?.status).toBe('READY');
    expect(registered?.isCustomerVisible).toBe(false);
    const assigned = booked.events.find((event) => event.status === 'AWB_ASSIGNED');
    expect(assigned?.description).toContain(booked.awbNumber!);
    expect(assigned?.description).toContain('Mock Surface');
    expect(assigned?.isCustomerVisible).toBe(true);

    // What the courier was told: our reference, the order's address, the frozen lines, the box.
    expect(createOrder).toHaveBeenCalledTimes(1);
    const payload = createOrder.mock.calls[0]![0];
    const discountPaise = Math.round((item.lineDiscountPaise / item.qty) * 2);
    expect(item.unitPricePaise).toBeGreaterThan(0);
    expect(payload.referenceNumber).toBe(shipmentNumber);
    expect(payload.shipping).toMatchObject({
      name: 'Fixture Buyer',
      line1: '14 Residency Road',
      pincode: '560025',
      stateCode: 'KA',
    });
    expect(payload.billing).toMatchObject({ name: 'Fixture Buyer', pincode: '560025' });
    expect(payload.lines).toEqual([
      {
        sku: item.sku,
        name: item.productName,
        qty: 2,
        unitPricePaise: item.unitPricePaise,
        hsnCode: item.hsnCode,
        taxRateBp: item.taxRateBp,
        discountPaise,
      },
    ]);
    expect(payload.parcel).toEqual({
      weightGrams: 9_000,
      lengthMm: 1_200,
      widthMm: 600,
      heightMm: 400,
      packageCount: 1,
      declaredValuePaise: item.unitPricePaise * 2,
    });
    expect(payload).toMatchObject({
      isCod: false,
      codAmountPaise: 0,
      isReturn: false,
      subTotalPaise: item.unitPricePaise * 2 - discountPaise,
    });

    // The courier's identities are kept, so tracking and cancellation can address the parcel.
    const row = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });
    expect(row.providerOrderId).toMatch(/^mockord_/);
    expect(row.providerShipmentId).toMatch(/^mockshp_/);
    expect(row.providerCourierId).toBe('22');
    expect(row.providerCreatedAt).not.toBeNull();

    // Each external call is journalled once, finished, with the courier's answer kept.
    const journal = await providerOperationRepository.listFor('Shipment', row.id);
    expect(journal.map((entry) => entry.operation).sort()).toEqual(['assignAwb', 'createOrder']);
    for (const entry of journal) {
      expect(entry.finishedAt, entry.operation).not.toBeNull();
      expect(entry.failureKind, entry.operation).toBeNull();
      expect(entry.providerCode).toBe('MOCK');
    }
    expect(journal.find((entry) => entry.operation === 'assignAwb')?.responseJson).toContain(
      booked.awbNumber!,
    );
    expect(journal.find((entry) => entry.operation === 'createOrder')?.responseJson).toContain(
      row.providerShipmentId!,
    );
    const unfinished = await providerOperationRepository.findUnfinished(new Date(), 1_000);
    expect(unfinished.some((entry) => entry.entityId === row.id)).toBe(false);

    const provider = await shippingProviderRepository.findById(mockProviderId);
    expect(provider!.lastHealthyAt!.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    expect(provider!.lastError).toBeNull();

    // The order follows its parcel.
    expect((await orderRepository.findById(order.orderId))!.status).toBe('READY_TO_SHIP');
  });

  it('answers a repeated request with the AWB already booked, without calling the courier again', async () => {
    const order = await paidOrder(1);
    const first = await booked(order.orderNumber, '11');
    const assignAwb = vi.spyOn(courier, 'assignAwb');

    const again = await post(`/shipments/${enc(first.shipmentNumber)}/awb`, { courierId: '22' });

    expect(again.status).toBe(200);
    expect(again.body.data.awbNumber).toBe(first.awbNumber);
    expect(again.body.data.courierName).toBe('Mock Express');
    expect(assignAwb).not.toHaveBeenCalled();
    expect(await providerOperationRepository.listFor('Shipment', first.id)).toHaveLength(2);
  });

  it('tells the courier to collect everything due on the first cash-on-delivery parcel it is handed', async () => {
    const order = await codOrder(2);
    const line = order.items[0]!;
    expect(order.duePaise).toBeGreaterThan(0);

    // Two parcels of one unit each. While both are still with us, the older one carries the cash.
    const older = await draft(order.orderNumber, { items: [{ orderItemId: line.id, qty: 1 }] });
    const newer = await draft(order.orderNumber, { items: [{ orderItemId: line.id, qty: 1 }] });
    const codOf = async (shipmentNumber: string) =>
      (await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } })).codAmountPaise;
    expect([await codOf(older), await codOf(newer)]).toEqual([order.duePaise, 0]);

    // The NEWER parcel leaves first: the amount moves to it before the courier is told it.
    const createOrder = vi.spyOn(courier, 'createOrder');
    const response = await post(`/shipments/${enc(newer)}/awb`, {});
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    expect(createOrder).toHaveBeenCalledTimes(1);
    expect(createOrder.mock.calls[0]![0]).toMatchObject({
      referenceNumber: newer,
      isCod: true,
      codAmountPaise: order.duePaise,
    });

    // Collected once: the parcel still with us no longer carries it.
    expect([await codOf(older), await codOf(newer)]).toEqual([0, order.duePaise]);
  });

  it('leaves a timed-out registration for reconciliation and refuses to repeat it blindly', async () => {
    const order = await paidOrder(1);
    const shipmentNumber = await draft(order.orderNumber);
    const createOrder = vi.spyOn(courier, 'createOrder');

    courier.setScenario('timeout');
    const startedAt = new Date();
    const timedOut = await post(`/shipments/${enc(shipmentNumber)}/awb`, {});

    expect(timedOut.status).toBe(504);
    expect(timedOut.body).toMatchObject({
      success: false,
      error: { code: 'SHIPPING_PROVIDER_TIMEOUT' },
    });
    expect(timedOut.body.error.message).toMatch(/reconcile/i);

    // Packed, but nothing came back from the courier, so nothing is recorded as booked.
    const after = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });
    expect(after.status).toBe('READY');
    expect(after.awbNumber).toBeNull();
    expect(after.providerShipmentId).toBeNull();
    const provider = await shippingProviderRepository.findById(mockProviderId);
    expect(provider!.lastErrorAt!.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    expect(provider!.lastError).toBeTruthy();

    // The courier answers again, but a timed-out create may have landed: it is not re-sent.
    courier.setScenario('success');
    const retried = await post(`/shipments/${enc(shipmentNumber)}/awb`, {});

    expect(retried.status).toBe(409);
    expect(retried.body.error).toMatchObject({
      code: 'PROVIDER_OPERATION_DUPLICATE',
      details: { operation: 'createOrder' },
    });
    expect(createOrder).toHaveBeenCalledTimes(1);

    const journal = await providerOperationRepository.listFor('Shipment', after.id);
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ operation: 'createOrder', responseJson: null });
    expect((await detail(shipmentNumber)).awbNumber).toBeNull();
  });

  it('keeps the courier order when the AWB step times out, so the parcel can still be cancelled there', async () => {
    const order = await paidOrder(1);
    const shipmentNumber = await draft(order.orderNumber);
    const createOrder = vi.spyOn(courier, 'createOrder');
    vi.spyOn(courier, 'assignAwb').mockRejectedValueOnce(
      new ProviderError('TIMEOUT', 'The courier API did not respond', { providerCode: 'MOCK' }),
    );

    const timedOut = await post(`/shipments/${enc(shipmentNumber)}/awb`, { courierId: '11' });
    expect(timedOut.status).toBe(504);
    expect(timedOut.body.error.code).toBe('SHIPPING_PROVIDER_TIMEOUT');

    const registered = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });
    expect(registered.status).toBe('READY');
    expect(registered.providerShipmentId).toMatch(/^mockshp_/);
    expect(registered.awbNumber).toBeNull();

    // A second AWB request neither repeats the timed-out call nor registers the parcel twice.
    const retried = await post(`/shipments/${enc(shipmentNumber)}/awb`, { courierId: '11' });
    expect(retried.status).toBe(409);
    expect(retried.body.error).toMatchObject({
      code: 'PROVIDER_OPERATION_DUPLICATE',
      details: { operation: 'assignAwb' },
    });
    expect(createOrder).toHaveBeenCalledTimes(1);
    expect(await remainingOf(order.orderNumber)).toBe(0);

    // Not yet collected, so the cancellation is ours to make - and the courier is told.
    const cancelled = await post(`/shipments/${enc(shipmentNumber)}/cancel`, {
      reason: 'Customer changed their mind',
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'Customer changed their mind',
    });
    expect(cancelled.body.data.cancelledAt).not.toBeNull();

    const atCourier = await courier.trackByShipment(registered.providerShipmentId!);
    expect(atCourier.providerStatus).toBe('CANCELED');

    const journal = await providerOperationRepository.listFor('Shipment', registered.id);
    expect(
      journal.find((entry) => entry.operation === 'cancelShipment')?.finishedAt,
    ).not.toBeNull();
    // The units are free to go in another parcel.
    expect(await remainingOf(order.orderNumber)).toBe(1);
  });
});

/* ----------------------------------------------------------------- pickup */

describe('scheduling a pickup with the courier', () => {
  it('books the pickup for the requested day and puts the courier token on the timeline', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    const day = new Date(Date.UTC(2031, 0, 15));

    const response = await post(`/shipments/${enc(parcel.shipmentNumber)}/pickup`, {
      pickupDate: day.toISOString(),
    });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const scheduled = response.body.data as ShipmentDto;
    expect(scheduled.status).toBe('PICKUP_SCHEDULED');
    expect(scheduled.pickupScheduledAt).toBe(day.toISOString());

    const row = await prisma.shipment.findUniqueOrThrow({ where: { id: parcel.id } });
    expect(row.pickupTokenNumber).toMatch(/^PT/);

    const event = scheduled.events.find((entry) => entry.status === 'PICKUP_SCHEDULED');
    expect(event?.description).toBe(`Pickup scheduled (token ${row.pickupTokenNumber})`);
    expect(event?.isCustomerVisible).toBe(true);

    const journal = await providerOperationRepository.listFor('Shipment', parcel.id);
    expect(journal.some((entry) => entry.operation === 'schedulePickup')).toBe(true);
  });

  it('books the pickup again from PICKUP_SCHEDULED: the new day is stored, timelined and audited (A-041)', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    const path = `/shipments/${enc(parcel.shipmentNumber)}/pickup`;

    const first = await post(path, { pickupDate: '2031-01-15' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect((first.body.data as ShipmentDto).pickupScheduledAt).toBe(
      istDayStart('2031-01-15').toISOString(),
    );

    const moved = await post(path, { pickupDate: '2031-01-17' });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect((moved.body.data as ShipmentDto).pickupScheduledAt).toBe(
      istDayStart('2031-01-17').toISOString(),
    );

    const row = await prisma.shipment.findUniqueOrThrow({
      where: { id: parcel.id },
      include: { events: true },
    });
    expect(row.status).toBe('PICKUP_SCHEDULED');
    expect(row.pickupScheduledAt).toEqual(istDayStart('2031-01-17'));
    expect(row.events.filter((event) => event.status === 'PICKUP_SCHEDULED')).toHaveLength(2);

    const audits = await prisma.auditLog.findMany({
      where: { entity: 'Shipment', entityId: parcel.id },
    });
    expect(
      audits.filter(
        (audit) =>
          (JSON.parse(audit.changesJson ?? '{}') as { after?: { status?: string } }).after
            ?.status === 'PICKUP_SCHEDULED',
      ),
      'both bookings are in the parcel History',
    ).toHaveLength(2);
  });

  it('refuses a pickup before the parcel is packed, or for a parcel the courier never registered', async () => {
    const order = await paidOrder(2);
    const drafted = await draft(order.orderNumber, {
      items: [{ orderItemId: order.itemId, qty: 1 }],
    });

    const tooEarly = await post(`/shipments/${enc(drafted)}/pickup`, {});
    expect(tooEarly.status).toBe(409);
    expect(tooEarly.body.error.code).toBe('SHIPMENT_TRANSITION_INVALID');

    // A docket typed in by hand: the MOCK courier has never heard of this parcel.
    const docketed = await draft(order.orderNumber, {
      items: [{ orderItemId: order.itemId, qty: 1 }],
    });
    const docket = await post(`/shipments/${enc(docketed)}/awb`, {
      manualAwb: `DOC-${tag()}`,
      manualCourierName: 'Local transporter',
    });
    expect(docket.status, JSON.stringify(docket.body)).toBe(200);

    const unregistered = await post(`/shipments/${enc(docketed)}/pickup`, {});
    expect(unregistered.status).toBe(422);
    expect(unregistered.body.error.code).toBe('SHIPMENT_NOT_REGISTERED');

    const row = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber: docketed } });
    expect(row.status).toBe('AWB_ASSIGNED');
    expect(await providerOperationRepository.listFor('Shipment', row.id)).toEqual([]);
  });

  it('reads a pickup day and a scan time typed in India time, on a UTC server (A-082 class)', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);

    const before = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = 'UTC';
    let pickup: request.Response;
    let collected: request.Response;
    try {
      // G1: this process reads a zone-less time as UTC, as the VPS does.
      expect(new Date('2027-04-01T10:00').toISOString()).toBe('2027-04-01T10:00:00.000Z');
      pickup = await post(`/shipments/${enc(parcel.shipmentNumber)}/pickup`, {
        pickupDate: '2031-01-16',
      });
      // A step happened in the past (A-090 refuses one dated ahead of the server).
      collected = await post(`/shipments/${enc(parcel.shipmentNumber)}/status`, {
        status: 'PICKED_UP',
        occurredAt: '2026-01-16T10:00',
        isCustomerVisible: true,
      });
    } finally {
      process.env.TZ = before;
    }

    expect(pickup.status, JSON.stringify(pickup.body)).toBe(200);
    // A day is its first moment in India: 00:00 IST on 16 January.
    expect((pickup.body.data as ShipmentDto).pickupScheduledAt).toBe('2031-01-15T18:30:00.000Z');

    expect(collected.status, JSON.stringify(collected.body)).toBe(200);
    const event = (collected.body.data as ShipmentDto).events.find(
      (entry) => entry.status === 'PICKED_UP',
    );
    expect(event?.occurredAt).toBe('2026-01-16T04:30:00.000Z');
  });

  it('asks Shiprocket for the pickup day India names, never its UTC day (A-082 class)', async () => {
    const sent: { url: string; body: unknown }[] = [];
    const http: ShippingHttpClient = {
      async request({ url, body }) {
        sent.push({ url, body: body === undefined ? null : (JSON.parse(body) as unknown) });
        return url.endsWith('/auth/login')
          ? { status: 200, body: { token: 'test-only-token' } }
          : { status: 200, body: { pickup_status: 1, response: { pickup_token_number: 'PT1' } } };
      },
    };
    const shiprocket = new ShiprocketShippingDriver(http, {
      email: 'desk@example.com',
      password: 'test-only-password',
      webhookToken: 'test-only-webhook-token',
      baseUrl: 'https://shiprocket.test/v1/external',
    });

    // What `pickupDate: '2031-01-16'` now becomes: 00:00 IST, which is still the 15th in UTC.
    await shiprocket.schedulePickup('SR-1', istDayStart('2031-01-16'));

    const pickup = sent.find((entry) => entry.url.endsWith('/courier/generate/pickup'));
    expect(pickup?.body).toEqual({ shipment_id: ['SR-1'], pickup_date: ['2031-01-16'] });
  });
});

/* ----------------------------------------------------------- cancellation */

describe('cancelling a parcel the courier holds', () => {
  it('asks the courier to cancel a collected parcel and records what it answered', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    courier.advance(parcel.providerShipmentId, 'PICKED_UP');
    await moveTo(parcel.shipmentNumber, 'PICKED_UP');

    const response = await post(`/shipments/${enc(parcel.shipmentNumber)}/cancel`, {
      reason: 'Customer moved house',
    });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const requested = response.body.data as ShipmentDto;
    expect(requested.status).toBe('CANCELLATION_REQUESTED');
    expect(requested.cancelledAt).toBeNull();

    const event = requested.events.find((entry) => entry.status === 'CANCELLATION_REQUESTED')!;
    expect(event.isCustomerVisible).toBe(true);
    expect(event.description).toContain('Customer moved house');
    expect(event.description).toContain('Already picked up');

    // The courier still has the goods, so the units stay committed to this parcel.
    expect(await remainingOf(order.orderNumber)).toBe(0);
  });

  it('refuses a cancellation the courier turns down before we heard it had collected', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    // The courier collected it; no update has reached us yet.
    courier.advance(parcel.providerShipmentId, 'PICKED_UP');

    const response = await post(`/shipments/${enc(parcel.shipmentNumber)}/cancel`, {
      reason: 'Wrong colour packed',
    });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: 'SHIPMENT_NOT_CANCELLABLE' },
    });
    expect(response.body.error.message).toContain('Already picked up');

    const unchanged = await detail(parcel.shipmentNumber);
    expect(unchanged.status).toBe('AWB_ASSIGNED');
    expect(unchanged.cancelReason).toBeNull();
  });
});

/* --------------------------------------------------------------- tracking */

describe('tracking what the courier reports', () => {
  it('pulls the courier timeline on sync and does not repeat it on the next sync', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    courier.advance(parcel.providerShipmentId, 'PICKED_UP');

    const synced = await post(`/shipments/${enc(parcel.shipmentNumber)}/sync`);
    expect(synced.status, JSON.stringify(synced.body)).toBe(200);
    expect(synced.body.data.status).toBe('PICKED_UP');

    const polled = (synced.body.data as ShipmentDto).events.filter(
      (event) => event.source === 'PROVIDER_POLL',
    );
    expect(polled.length).toBeGreaterThan(0);
    expect(
      (await prisma.shipment.findUniqueOrThrow({ where: { id: parcel.id } })).lastSyncedAt,
    ).not.toBeNull();

    const again = await post(`/shipments/${enc(parcel.shipmentNumber)}/sync`);
    expect(again.status).toBe(200);
    const after = again.body.data as ShipmentDto;
    expect(after.status).toBe('PICKED_UP');
    expect(after.events.filter((event) => event.source === 'PROVIDER_POLL')).toHaveLength(
      polled.length,
    );
    expect(after.events).toHaveLength((synced.body.data as ShipmentDto).events.length);
  });

  // The shipping webhook route is not mounted yet (A-089), so the service is called directly.
  it('applies a signed courier webhook once, matching the parcel by AWB or courier shipment id', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    courier.advance(parcel.providerShipmentId, 'PICKED_UP');

    const delivery = courier.buildWebhook(parcel.awbNumber, 'PICKED UP', '42', {
      referenceNumber: parcel.shipmentNumber,
    });

    const processed = await trackingService.receive('MOCK', delivery.body, delivery.headers);
    expect(processed).toMatchObject({
      status: 'PROCESSED',
      handled: true,
      shipmentNumber: parcel.shipmentNumber,
    });

    const afterFirst = await detail(parcel.shipmentNumber);
    expect(afterFirst.status).toBe('PICKED_UP');
    expect(afterFirst.events.some((event) => event.source === 'PROVIDER_WEBHOOK')).toBe(true);

    // Couriers retry: the same delivery again is recorded as a duplicate and changes nothing.
    const redelivered = await trackingService.receive('MOCK', delivery.body, delivery.headers);
    expect(redelivered).toMatchObject({ status: 'DUPLICATE', handled: false });
    expect((await detail(parcel.shipmentNumber)).events).toHaveLength(afterFirst.events.length);

    // A courier that only echoes its own shipment id still finds the parcel.
    const byShipmentId = Buffer.from(
      JSON.stringify({
        shipment_id: parcel.providerShipmentId,
        current_status: 'IN TRANSIT',
        current_status_id: '18',
        scans: [],
      }),
    );
    const moved = await trackingService.receive('MOCK', byShipmentId, {
      'x-api-key': MOCK_SHIPPING_TOKEN,
    });
    expect(moved).toMatchObject({ status: 'PROCESSED', shipmentNumber: parcel.shipmentNumber });
    expect((await detail(parcel.shipmentNumber)).status).toBe('IN_TRANSIT');

    // Nothing to match on: kept as evidence, applied to nobody.
    const anonymous = Buffer.from(
      JSON.stringify({ current_status: 'DELIVERED', current_status_id: '7', note: tag() }),
    );
    const ignored = await trackingService.receive('MOCK', anonymous, {
      'x-api-key': MOCK_SHIPPING_TOKEN,
    });
    expect(ignored).toMatchObject({ status: 'IGNORED', handled: false });
    expect((await detail(parcel.shipmentNumber)).status).toBe('IN_TRANSIT');

    await expect(
      trackingService.receive('MOCK', delivery.body, { 'x-api-key': 'not-the-token' }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_WEBHOOK_SIGNATURE' });
  });
});

/* -------------------------------------------------------------------- NDR */

describe('failed deliveries with the courier', () => {
  it('asks the courier to reattempt, and counts a second failure on the same NDR', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    courier.advance(parcel.providerShipmentId, 'PICKED_UP');
    courier.advance(parcel.providerShipmentId, 'UNDELIVERED');
    await moveTo(parcel.shipmentNumber, 'PICKED_UP');
    await moveTo(parcel.shipmentNumber, 'UNDELIVERED', 'Customer unavailable');

    const queue = await get('/ndr?status=OPEN&limit=100');
    expect(queue.status).toBe(200);
    const ndr = (queue.body.data as NdrDto[]).find(
      (entry) => entry.shipment.shipmentNumber === parcel.shipmentNumber,
    );
    expect(ndr, 'an undelivered parcel opens an NDR').toBeDefined();

    const acted = await post(`/ndr/${ndr!.id}/action`, {
      action: 'REATTEMPT',
      note: 'Customer home after 6 pm',
    });
    expect(acted.status, JSON.stringify(acted.body)).toBe(200);
    expect(acted.body.data).toMatchObject({
      id: ndr!.id,
      status: 'ACTION_REQUESTED',
      actionTaken: 'REATTEMPT',
      actionNote: 'Customer home after 6 pm',
      providerAccepted: true,
    });

    // The courier acted on it.
    expect((await courier.trackByAwb(parcel.awbNumber)).providerStatus).toBe('OUT FOR DELIVERY');

    const requested = await get('/ndr?status=ACTION_REQUESTED&limit=100');
    expect((requested.body.data as NdrDto[]).some((entry) => entry.id === ndr!.id)).toBe(true);

    // The reattempt fails too: the same NDR counts it rather than a second one appearing.
    await moveTo(parcel.shipmentNumber, 'OUT_FOR_DELIVERY');
    await moveTo(parcel.shipmentNumber, 'UNDELIVERED', 'Premises locked');

    const records = await prisma.ndrRecord.findMany({ where: { shipmentId: parcel.id } });
    expect(records).toHaveLength(1);
    expect(records[0]!.attemptCount).toBe(2);
  });

  it('asks the courier nothing when the parcel was delivered while the decision was being made (A-088)', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    courier.advance(parcel.providerShipmentId, 'PICKED_UP');
    courier.advance(parcel.providerShipmentId, 'UNDELIVERED');
    await moveTo(parcel.shipmentNumber, 'PICKED_UP');
    await moveTo(parcel.shipmentNumber, 'UNDELIVERED', 'Customer unavailable');
    const ndr = await prisma.ndrRecord.findFirstOrThrow({ where: { shipmentId: parcel.id } });

    const read = shipmentRepository.findById.bind(shipmentRepository);
    vi.spyOn(shipmentRepository, 'findById').mockImplementationOnce(async (id: string) => {
      const row = await read(id);
      await moveTo(parcel.shipmentNumber, 'DELIVERED');
      return row;
    });

    const acted = await post(`/ndr/${ndr.id}/action`, { action: 'RETURN' });
    vi.restoreAllMocks();

    expect(acted.status, JSON.stringify(acted.body)).toBe(422);
    expect(acted.body.error.code).toBe('NDR_NOT_ACTIONABLE');
    expect(
      (await providerOperationRepository.listFor('NdrRecord', ndr.id)).map(
        (entry) => entry.operation,
      ),
      'nothing was asked of the courier',
    ).toEqual([]);
    expect(await prisma.ndrRecord.findUniqueOrThrow({ where: { id: ndr.id } })).toMatchObject({
      status: 'RESOLVED',
      actionTaken: null,
    });
  });

  it('records a courier-reported NDR once, however often it is polled', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    const providerNdrId = `ndr_${tag()}`;

    const first = await ndrRepository.upsertFromProvider(parcel.id, providerNdrId, {
      reason: 'Customer unavailable',
      reasonCode: 'CUSTOMER_UNAVAILABLE',
      attemptCount: 1,
      status: 'OPEN',
    });
    const again = await ndrRepository.upsertFromProvider(parcel.id, providerNdrId, {
      reason: 'Premises locked',
      attemptCount: 2,
      status: 'OPEN',
    });

    expect(again.id).toBe(first.id);
    const records = await prisma.ndrRecord.findMany({ where: { shipmentId: parcel.id } });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ providerNdrId, attemptCount: 2, reason: 'Premises locked' });

    const found = await ndrRepository.findById(first.id);
    expect(found?.shipment.shipmentNumber).toBe(parcel.shipmentNumber);

    const queue = await get('/ndr?status=OPEN&limit=100');
    expect((queue.body.data as NdrDto[]).some((entry) => entry.id === first.id)).toBe(true);
  });

  /** Runs `work` as the VPS does, in UTC, where a zone-less time is read as UTC. */
  async function onUtcServer<T>(work: () => Promise<T> | T): Promise<T> {
    const before = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = 'UTC';
    try {
      // G1: this process now reads a zone-less time as UTC, so an IST answer is not the host's.
      expect(new Date('2027-04-01T10:00').toISOString()).toBe('2027-04-01T10:00:00.000Z');
      return await work();
    } finally {
      process.env.TZ = before;
    }
  }

  it('asks the courier to reattempt on the day India names, whatever the server zone (BC-72)', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    courier.advance(parcel.providerShipmentId, 'PICKED_UP');
    courier.advance(parcel.providerShipmentId, 'UNDELIVERED');
    await moveTo(parcel.shipmentNumber, 'PICKED_UP');
    await moveTo(parcel.shipmentNumber, 'UNDELIVERED', 'Customer unavailable');
    const ndr = await prisma.ndrRecord.findFirstOrThrow({ where: { shipmentId: parcel.id } });
    const asked = vi.spyOn(courier, 'actOnNdr');

    const acted = await onUtcServer(async () => {
      // A form the server's zone would decide is refused, naming the field, and asks nobody.
      const refused = await post(`/ndr/${ndr.id}/action`, {
        action: 'REATTEMPT',
        reattemptDate: '12/12/2026',
      });
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body.error.details).toEqual([
        expect.objectContaining({ location: 'body', path: 'reattemptDate' }),
      ]);
      expect(asked).not.toHaveBeenCalled();

      return post(`/ndr/${ndr.id}/action`, { action: 'REATTEMPT', reattemptDate: '2026-12-12' });
    });

    expect(acted.status, JSON.stringify(acted.body)).toBe(200);
    // A day is its first moment in India: 00:00 IST on 12 December, the 11th in UTC.
    expect(asked).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'REATTEMPT', reattemptDate: istDayStart('2026-12-12') }),
    );
  });

  it('asks the courier again for a second reattempt, on its own day (BC-72 sibling)', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    courier.advance(parcel.providerShipmentId, 'PICKED_UP');
    courier.advance(parcel.providerShipmentId, 'UNDELIVERED');
    await moveTo(parcel.shipmentNumber, 'PICKED_UP');
    await moveTo(parcel.shipmentNumber, 'UNDELIVERED', 'Customer unavailable');
    const ndr = await prisma.ndrRecord.findFirstOrThrow({ where: { shipmentId: parcel.id } });
    const asked = vi.spyOn(courier, 'actOnNdr');
    const reattempt = (day: string) =>
      post(`/ndr/${ndr.id}/action`, { action: 'REATTEMPT', reattemptDate: day });

    const first = await reattempt('2026-12-12');
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data.providerAccepted).toBe(true);

    // The reattempt fails too: the same NDR counts it, and staff ask the courier for another day.
    await moveTo(parcel.shipmentNumber, 'OUT_FOR_DELIVERY');
    await moveTo(parcel.shipmentNumber, 'UNDELIVERED', 'Premises locked');
    const second = await reattempt('2026-12-14');
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.data.providerAccepted, 'the courier was asked for the second day').toBe(
      true,
    );

    // The same decision again (a retried click) asks the courier nothing more.
    expect((await reattempt('2026-12-14')).status).toBe(200);
    expect(asked.mock.calls.map(([input]) => input.reattemptDate?.toISOString())).toEqual([
      istDayStart('2026-12-12').toISOString(),
      istDayStart('2026-12-14').toISOString(),
    ]);
  });

  it('reads a reattempt date as every admin date: India’s day or time, any other form refused (BC-72)', async () => {
    const read = (value: unknown) =>
      ndrActionSchema
        .parse({ action: 'REATTEMPT', reattemptDate: value })
        .reattemptDate?.toISOString();
    const refused = (value: unknown) =>
      !ndrActionSchema.safeParse({ action: 'REATTEMPT', reattemptDate: value }).success;

    await onUtcServer(() => {
      expect(read('2026-12-12'), 'a day').toBe('2026-12-11T18:30:00.000Z');
      expect(read('2026-12-12T10:00'), 'a time without a zone').toBe('2026-12-12T04:30:00.000Z');
      expect(read('2026-12-12T10:00:00.000Z'), 'an instant').toBe('2026-12-12T10:00:00.000Z');
      expect(read('2026-12-12T10:00:00+05:30')).toBe('2026-12-12T04:30:00.000Z');
      expect(read(undefined)).toBeUndefined();
      // Forms the server's zone would decide, and days that do not exist, are refused (S4).
      for (const value of ['12/12/2026', 'Dec 12 2026', '2026-02-30', 'next week']) {
        expect(refused(value), value).toBe(true);
      }
    });
  });

  it('asks Shiprocket for the reattempt day India names, never its UTC day (BC-72)', async () => {
    const sent: { url: string; body: unknown }[] = [];
    const http: ShippingHttpClient = {
      async request({ url, body }) {
        sent.push({ url, body: body === undefined ? null : (JSON.parse(body) as unknown) });
        return url.endsWith('/auth/login')
          ? { status: 200, body: { token: 'test-only-token' } }
          : { status: 200, body: { status_code: 200, message: 'ok' } };
      },
    };
    const shiprocket = new ShiprocketShippingDriver(http, {
      email: 'desk@example.com',
      password: 'test-only-password',
      webhookToken: 'test-only-webhook-token',
      baseUrl: 'https://shiprocket.test/v1/external',
    });

    // What `reattemptDate: '2026-12-12'` now becomes: 00:00 IST, which is still the 11th in UTC.
    await shiprocket.actOnNdr({
      awbNumber: 'AWB-BC72',
      action: 'REATTEMPT',
      reattemptDate: istDayStart('2026-12-12'),
    });
    // 01:00 IST on the 13th is still the 12th in UTC: India's 13th is asked for.
    await shiprocket.actOnNdr({
      awbNumber: 'AWB-BC72',
      action: 'REATTEMPT',
      reattemptDate: istLocalToInstant('2026-12-13T01:00')!,
    });

    const calls = sent.filter((entry) => entry.url.endsWith('/ndr/AWB-BC72/action'));
    expect(calls.map((entry) => entry.body)).toEqual([
      { action: 'reattempt', comment: '', deferred_date: '2026-12-12' },
      { action: 'reattempt', comment: '', deferred_date: '2026-12-13' },
    ]);
  });
});

/* ------------------------------------------------- provider and pickup rows */

describe('the provider and pickup records behind a shipment', () => {
  it('adds a courier as a row, rotates one credential alone, and keeps exactly one default', async () => {
    const code = `T${tag()}`;
    const created = await shippingProviderRepository.create({
      code,
      name: `Test courier ${code}`,
      driver: 'mock',
      isActive: false,
    });

    expect((await shippingProviderRepository.list()).some((entry) => entry.code === code)).toBe(
      true,
    );
    expect(
      (await shippingProviderRepository.listActive()).some((entry) => entry.code === code),
    ).toBe(false);

    // Switched off, it cannot carry a parcel.
    const order = await paidOrder(2);
    const refused = await post(`/orders/${enc(order.orderNumber)}/shipments`, {
      providerCode: code,
      items: [{ orderItemId: order.itemId, qty: 1 }],
    });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('SHIPPING_PROVIDER_DISABLED');

    await shippingProviderRepository.putConfig(created.id, 'apiKey', 'first-key', true);
    await shippingProviderRepository.putConfig(created.id, 'region', 'west', false);
    await shippingProviderRepository.putConfig(created.id, 'apiKey', 'rotated-key', true);

    const configured = await shippingProviderRepository.findById(created.id);
    expect(
      Object.fromEntries(configured!.configs.map((config) => [config.key, config.value])),
    ).toEqual({ apiKey: 'rotated-key', region: 'west' });
    expect(configured!.configs.find((config) => config.key === 'apiKey')?.isSecret).toBe(true);

    await shippingProviderRepository.deleteConfig(created.id, 'region');
    expect(
      (await shippingProviderRepository.findById(created.id))!.configs.map((config) => config.key),
    ).toEqual(['apiKey']);

    const live = await shippingProviderRepository.update(created.id, { isActive: true });
    expect(live.version).toBe(created.version + 1);
    expect(
      (await shippingProviderRepository.listActive()).some((entry) => entry.code === code),
    ).toBe(true);

    // Switched on, it carries one - no deploy involved.
    const shipped = await post(`/orders/${enc(order.orderNumber)}/shipments`, {
      providerCode: code,
      items: [{ orderItemId: order.itemId, qty: 1 }],
    });
    expect(shipped.status, JSON.stringify(shipped.body)).toBe(201);
    expect(shipped.body.data.providerCode).toBe(code);

    try {
      await shippingProviderRepository.setDefault(created.id);
      expect((await shippingProviderRepository.findDefault())?.code).toBe(code);
      expect(await prisma.shippingProvider.count({ where: { isDefault: true } })).toBe(1);
    } finally {
      await shippingProviderRepository.setDefault(manualProviderId);
    }
    expect((await shippingProviderRepository.findDefault())?.code).toBe('MANUAL');
  });

  it('ships from the pickup point an admin names, and keeps exactly one default point', async () => {
    const code = `WH${tag()}`;
    const location = await pickupLocationRepository.create({
      code,
      name: `Warehouse ${code}`,
      contactName: 'Dock lead',
      phone: '919810000077',
      line1: '7 Logistics Park',
      city: 'Pune',
      state: 'Maharashtra',
      stateCode: 'MH',
      pincode: '411001',
      isActive: true,
      isDefault: false,
    });

    const renamed = await pickupLocationRepository.update(location.id, {
      name: `Pune works ${code}`,
    });
    expect(renamed.version).toBe(location.version + 1);
    expect((await pickupLocationRepository.findById(location.id))?.name).toBe(`Pune works ${code}`);

    const order = await paidOrder(1);
    const shipmentNumber = await draft(order.orderNumber, { pickupLocationCode: code });
    const row = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });
    expect(row.pickupLocationId).toBe(location.id);

    const main = await pickupLocationRepository.findByCode('MAIN');
    try {
      await pickupLocationRepository.setDefault(location.id);
      expect((await pickupLocationRepository.findDefault())?.code).toBe(code);
      expect(await prisma.pickupLocation.count({ where: { isDefault: true } })).toBe(1);
      // The default is offered first.
      expect((await pickupLocationRepository.list())[0]!.code).toBe(code);
    } finally {
      await pickupLocationRepository.setDefault(main!.id);
    }
    expect((await pickupLocationRepository.findDefault())?.code).toBe('MAIN');

    // Switched off, it is no longer offered, though it is still on record.
    await pickupLocationRepository.update(location.id, { isActive: false });
    expect((await pickupLocationRepository.list(true)).some((entry) => entry.code === code)).toBe(
      false,
    );
    expect((await pickupLocationRepository.list()).some((entry) => entry.code === code)).toBe(true);
  });

  it('journals each provider call once and lists the calls that never finished', async () => {
    const entityId = `probe-${tag()}`;
    const idempotencyKey = providerGateway.operationKey('MOCK', 'createOrder', entityId);
    const call = {
      providerId: mockProviderId,
      providerCode: 'MOCK',
      operation: 'createOrder',
      entityType: 'Shipment',
      entityId,
      idempotencyKey,
    };

    const claimed = await providerOperationRepository.claim(call);
    expect(claimed).not.toBeNull();
    // The same logical call cannot be claimed twice...
    expect(await providerOperationRepository.claim(call)).toBeNull();
    expect((await providerOperationRepository.findByKey(idempotencyKey))?.id).toBe(claimed!.id);
    // ...and a journal row for a provider that does not exist is refused, not taken for a duplicate.
    await expect(
      providerOperationRepository.claim({
        ...call,
        providerId: 'no-such-provider',
        idempotencyKey: `${idempotencyKey}-orphan`,
      }),
    ).rejects.toMatchObject({ code: 'P2003' });

    const cutoff = new Date(claimed!.startedAt.getTime() + 1);
    const unfinished = async () =>
      (await providerOperationRepository.findUnfinished(cutoff, 1_000)).map((entry) => entry.id);

    expect(await unfinished()).toContain(claimed!.id);
    // Only calls strictly older than the cutoff are swept.
    expect(
      (await providerOperationRepository.findUnfinished(claimed!.startedAt, 1_000)).map(
        (entry) => entry.id,
      ),
    ).not.toContain(claimed!.id);

    const retried = await providerOperationRepository.bumpAttempt(claimed!.id);
    expect(retried.attempt).toBe(claimed!.attempt + 1);
    expect(await unfinished()).toContain(claimed!.id);

    await providerOperationRepository.finish(claimed!.id, 'FAILED', {
      failureKind: 'TIMEOUT',
      errorMessage: 'no answer',
    });
    expect(await unfinished()).not.toContain(claimed!.id);

    const finished = await providerOperationRepository.findByKey(idempotencyKey);
    expect(finished).toMatchObject({
      status: 'FAILED',
      failureKind: 'TIMEOUT',
      errorMessage: 'no answer',
    });
    expect(finished!.finishedAt).not.toBeNull();
  });
});

/* -------------------------------------------- the admin's parcel (BC-65) */

describe('every admin answer for a parcel is the shared ShipmentDto (BC-65)', () => {
  /** The shared schema, strictly: every field the type names is there, and nothing else is. */
  function asShipmentDto(data: unknown): z.infer<typeof shipmentDtoSchema> {
    const parsed = shipmentDtoSchema.safeParse(data);
    expect(parsed.error?.issues ?? [], 'not the shared ShipmentDto').toEqual([]);
    return parsed.data!;
  }

  function parcelIn(response: request.Response, status = 200) {
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return asShipmentDto(response.body.data);
  }

  it('is the shared schema, which names what the shared type names, and documents it in OpenAPI', async () => {
    // These lines do not compile when the schema and the type disagree on a field.
    const parcel: Same<keyof z.infer<typeof shipmentDtoSchema>, keyof SharedShipmentDto> = true;
    const item: Same<keyof z.infer<typeof shipmentItemDtoSchema>, keyof ShipmentItemDto> = true;
    const event: Same<keyof z.infer<typeof shipmentEventDtoSchema>, keyof ShipmentEventDto> = true;
    const box: Same<keyof z.infer<typeof shipmentPackageDtoSchema>, keyof ShipmentPackageDto> =
      true;
    const action: Same<
      keyof z.infer<typeof shipmentAllowedActionSchema>,
      keyof ShipmentAllowedAction
    > = true;
    expect([parcel, item, event, box, action]).toEqual([true, true, true, true, true]);

    const document = (await request(app).get('/openapi.json')).body as {
      components: { schemas: Record<string, { properties?: object; required?: string[] }> };
    };
    const documented = document.components.schemas.Shipment;
    const fields = Object.keys(shipmentDtoSchema.shape).sort();
    expect(fields).toContain('orderNumber');
    expect(Object.keys(documented?.properties ?? {}).sort()).toEqual(fields);
    expect([...(documented?.required ?? [])].sort()).toEqual(fields);
  });

  it("answers the draft, every step, the read, the list and an order's parcels with all of it", async () => {
    const order = await paidOrder(2);
    const base = `/orders/${enc(order.orderNumber)}/shipments`;

    // The draft: a courier parcel of one unit, in a crate staff measured.
    const drafted = parcelIn(
      await post(base, {
        providerCode: 'MOCK',
        items: [{ orderItemId: order.itemId, qty: 1 }],
        package: {
          weightGrams: 9_000,
          lengthMm: 1_200,
          widthMm: 600,
          heightMm: 400,
          packageCount: 2,
          packagingType: 'CRATE',
        },
        note: 'Carved legs: keep the crate upright',
      }),
      201,
    );
    const row = await prisma.shipment.findUniqueOrThrow({
      where: { shipmentNumber: drafted.shipmentNumber },
      include: { items: true, events: { orderBy: { occurredAt: 'asc' } } },
    });
    expect(row.declaredValuePaise).toBeGreaterThan(0);
    expect(drafted).toMatchObject({
      id: row.id,
      orderId: order.orderId,
      orderNumber: order.orderNumber,
      direction: 'FORWARD',
      status: 'DRAFT',
      providerCode: 'MOCK',
      pickupLocationCode: 'MAIN',
      package: {
        weightGrams: 9_000,
        lengthMm: 1_200,
        widthMm: 600,
        heightMm: 400,
        packageCount: 2,
        packagingType: 'CRATE',
        declaredValuePaise: row.declaredValuePaise,
      },
      weightGrams: 9_000,
      packageCount: 2,
      packagingType: 'CRATE',
      internalNote: 'Carved legs: keep the crate upright',
      openNdrs: 0,
      version: row.version,
    });
    expect(drafted.items.map((item) => item.id)).toEqual(row.items.map((item) => item.id));
    expect(drafted.events.map((event) => event.id)).toEqual(row.events.map((event) => event.id));
    const path = `/shipments/${enc(drafted.shipmentNumber)}`;

    // Booked with the courier: its own identities for the parcel.
    const booked = parcelIn(await post(`${path}/awb`, { courierId: '11' }));
    expect(booked).toMatchObject({
      status: 'AWB_ASSIGNED',
      providerCourierId: '11',
      providerCourierName: 'Mock Express',
      courierName: 'Mock Express',
    });
    expect(booked.providerOrderId).toMatch(/^mockord_/);
    expect(booked.providerShipmentId).toMatch(/^mockshp_/);
    expect(booked.awbNumber).toMatch(/^MOCKAWB/);
    expect(booked.version).toBeGreaterThan(drafted.version);

    const scheduled = parcelIn(await post(`${path}/pickup`, { pickupDate: '2031-01-15' }));
    expect(scheduled.status).toBe('PICKUP_SCHEDULED');
    expect(scheduled.pickupScheduledAt).toBe(istDayStart('2031-01-15').toISOString());
    expect(scheduled.pickupTokenNumber).toMatch(/^PT/);

    courier.advance(booked.providerShipmentId!, 'PICKED_UP');
    const collected = parcelIn(
      await post(`${path}/status`, { status: 'PICKED_UP', isCustomerVisible: true }),
    );
    expect(collected.status).toBe('PICKED_UP');
    expect(collected.shippedAt).not.toBeNull();

    // The courier's words, as the poll read them, on the parcel and on its scans.
    const synced = parcelIn(await post(`${path}/sync`));
    expect(synced).toMatchObject({ providerStatus: 'PICKED UP', providerStatusCode: '42' });
    expect(synced.lastSyncedAt).not.toBeNull();
    expect(synced.events.filter((event) => event.source === 'PROVIDER_POLL')).toContainEqual(
      expect.objectContaining({ providerStatus: 'PICKED UP', providerStatusCode: '42' }),
    );

    const undelivered = parcelIn(
      await post(`${path}/status`, {
        status: 'UNDELIVERED',
        description: 'Customer unavailable',
        isCustomerVisible: true,
      }),
    );
    expect(undelivered).toMatchObject({ status: 'UNDELIVERED', openNdrs: 1 });

    // The one-dialog booking of the other unit, by hand, then cancelled.
    const docket = `bd-${tag().toLowerCase()}`;
    const handBooked = parcelIn(
      await post(base, {
        manual: true,
        courierName: 'Blue Dart',
        awbNumber: docket,
        trackingUrl: 'https://track.example.com/parcel',
        items: [{ orderItemId: order.itemId, qty: 1 }],
      }),
      201,
    );
    expect(handBooked).toMatchObject({
      status: 'AWB_ASSIGNED',
      providerCode: 'MANUAL',
      providerShipmentId: null,
      awbNumber: docket.toUpperCase(),
      providerCourierName: 'Blue Dart',
      courierName: 'Blue Dart',
      trackingUrl: 'https://track.example.com/parcel',
      orderNumber: order.orderNumber,
    });
    const cancelled = parcelIn(
      await post(`/shipments/${enc(handBooked.shipmentNumber)}/cancel`, {
        reason: 'Customer asked us to hold it',
      }),
    );
    expect(cancelled).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'Customer asked us to hold it',
    });
    expect(cancelled.cancelledAt).not.toBeNull();

    // The read is the last answer again.
    expect(parcelIn(await get(path))).toEqual(undelivered);

    // The list and the order's parcels: these two, and every other parcel on the first page.
    const numbers = [drafted.shipmentNumber, handBooked.shipmentNumber].sort();
    const listed = await get(`/shipments?orderNumber=${enc(order.orderNumber)}&limit=100`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const rows = (listed.body.data as unknown[]).map(asShipmentDto);
    expect(rows.map((parcel) => parcel.shipmentNumber).sort()).toEqual(numbers);
    expect(rows.every((parcel) => parcel.orderNumber === order.orderNumber)).toBe(true);

    const everyone = await get('/shipments?limit=100');
    expect(everyone.status).toBe(200);
    expect((everyone.body.data as unknown[]).length).toBeGreaterThan(2);
    (everyone.body.data as unknown[]).forEach(asShipmentDto);

    const ofOrder = await get(base);
    expect(ofOrder.status, JSON.stringify(ofOrder.body)).toBe(200);
    const parcels = (ofOrder.body.data.shipments as unknown[]).map(asShipmentDto);
    expect(parcels.map((parcel) => parcel.shipmentNumber).sort()).toEqual(numbers);
  });
});

/* ------------------------------------------- the failed-delivery queue (BC-66) */

describe('the failed-delivery queue answers the shared NdrRecordDto (BC-66)', () => {
  /** The shared schema, strictly: every field the type names is there, and nothing else is. */
  function strictly<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
    const parsed = schema.safeParse(data);
    expect(parsed.error?.issues ?? [], 'not the shared NDR type').toEqual([]);
    return parsed.data as z.infer<T>;
  }

  it('is the shared schemas, which name what the shared types name, and documents them in OpenAPI', async () => {
    // These lines do not compile when a schema and its type disagree on a field.
    const record: Same<keyof z.infer<typeof ndrRecordDtoSchema>, keyof NdrRecordDto> = true;
    const decided: Same<keyof z.infer<typeof ndrActionResultDtoSchema>, keyof NdrActionResultDto> =
      true;
    expect([record, decided]).toEqual([true, true]);

    const document = (await request(app).get('/openapi.json')).body as {
      components: { schemas: Record<string, { properties?: object }> };
    };
    const fields = (name: string) =>
      Object.keys(document.components.schemas[name]?.properties ?? {}).sort();
    expect(Object.keys(ndrRecordDtoSchema.shape)).toContain('orderNumber');
    expect(fields('NdrRecord')).toEqual(Object.keys(ndrRecordDtoSchema.shape).sort());
    expect(fields('NdrActionResult')).toEqual(Object.keys(ndrActionResultDtoSchema.shape).sort());
  });

  it('lists every failed delivery with its parcel and order, and answers a decision the same way', async () => {
    const order = await paidOrder(1);
    const parcel = await booked(order.orderNumber);
    courier.advance(parcel.providerShipmentId, 'PICKED_UP');
    courier.advance(parcel.providerShipmentId, 'UNDELIVERED');
    await moveTo(parcel.shipmentNumber, 'PICKED_UP');
    await moveTo(parcel.shipmentNumber, 'UNDELIVERED', 'Customer unavailable');

    const queue = await get('/ndr?status=OPEN&limit=100');
    expect(queue.status, JSON.stringify(queue.body)).toBe(200);
    const rows = (queue.body.data as unknown[]).map((row) => strictly(ndrRecordDtoSchema, row));
    const ndr = rows.find((row) => row.shipmentNumber === parcel.shipmentNumber);
    expect(ndr, 'an undelivered parcel opens an NDR').toMatchObject({
      shipmentId: parcel.id,
      awbNumber: parcel.awbNumber,
      orderId: order.orderId,
      orderNumber: order.orderNumber,
      reason: 'Customer unavailable',
      status: 'OPEN',
      actionTaken: null,
      actedAt: null,
      providerNdrId: null,
      shipment: {
        shipmentNumber: parcel.shipmentNumber,
        awbNumber: parcel.awbNumber,
        orderId: order.orderId,
      },
    });

    const acted = await post(`/ndr/${ndr!.id}/action`, {
      action: 'REATTEMPT',
      note: 'Customer home after 6 pm',
    });
    expect(acted.status, JSON.stringify(acted.body)).toBe(200);
    const desk = await prisma.adminUser.findUniqueOrThrow({
      where: { email: 'courier.desk@clearwood.local' },
    });
    expect(strictly(ndrActionResultDtoSchema, acted.body.data)).toMatchObject({
      id: ndr!.id,
      shipmentNumber: parcel.shipmentNumber,
      orderNumber: order.orderNumber,
      status: 'ACTION_REQUESTED',
      actionTaken: 'REATTEMPT',
      actionNote: 'Customer home after 6 pm',
      actedById: desk.id,
      providerAccepted: true,
    });

    // Every row, whatever its state: the seeded return to origin and this decision included.
    const everyone = await get('/ndr?limit=100');
    expect(everyone.status).toBe(200);
    const all = (everyone.body.data as unknown[]).map((row) => strictly(ndrRecordDtoSchema, row));
    expect(all.find((row) => row.id === ndr!.id)?.status).toBe('ACTION_REQUESTED');
  });
});
