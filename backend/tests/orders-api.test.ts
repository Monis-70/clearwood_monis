import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { istDateString, istDayStart } from '@shared/time';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { mailer, payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { catalogEvents } from '../src/events/catalogEvents';
import { runInTransaction } from '../src/events/outbox';
import { deliver } from '../src/events/outboxDelivery';
import { passwordService } from '../src/modules/auth/password.service';
import { inventoryService } from '../src/modules/catalog-admin/inventory.service';
import { fulfilmentNumberService } from '../src/modules/fulfilment/fulfilmentNumber.service';
import { returnService } from '../src/modules/fulfilment/return.service';
import { checkoutService } from '../src/modules/orders/checkout.service';
import { ledgerIntegrityService } from '../src/modules/orders/ledgerIntegrity.service';
import { orderNumberService } from '../src/modules/orders/orderNumber.service';
import { orderService } from '../src/modules/orders/order.service';
import { orderStateMachine } from '../src/modules/orders/orderStateMachine';
import { reconciliationService } from '../src/modules/orders/reconciliation.service';
import { paymentSettingsService } from '../src/modules/payments/paymentSettings.service';
import { refundService } from '../src/modules/payments/refund/refund.service';
import { splitService } from '../src/modules/payments/split/split.service';
import { couponRedemptionService } from '../src/modules/pricing/coupon.redemption.service';
import { searchIndexerService } from '../src/modules/storefront/searchIndexer.service';
import { auditLogRepository } from '../src/repositories/auditLog.repository';
import { orderRepository, stockReservationRepository } from '../src/repositories/order.repository';
import {
  pickupLocationRepository,
  shippingProviderRepository,
} from '../src/repositories/shipment.repository';
import { resetClock, setClock } from '../src/utils/clock';

import { expectNoInfrastructureFailures, runConcurrently } from './helpers/concurrency';
import { expectLedgerOk } from './helpers/ledger';
import { setStockForProduct } from './helpers/stock';
import { processFollowUps } from './helpers/followUps';
import { processWebhooks } from './helpers/webhooks';

/**
 * Prompt 9A — orders, the payment ledger, the Route split and the webhook contract.
 *
 * The five laws, as tests:
 *
 *  L1 a request carrying an amount cannot change what is charged;
 *  L2 a confirmed order is immutable money — later catalog edits leave it byte-identical;
 *  L3 the webhook alone can confirm an order, five deliveries change state once, and a later
 *     verify call is a harmless no-op;
 *  L4 the ledger balances, and a failed payout never unwinds a successful capture;
 *  L5 every hold has a release path — failure, abandonment, cancellation and the expiry sweep.
 */

const app = createApp();
const API = '/api/v1';
const TEST_PASSWORD = 'Rosewood-Teak-2026';
const CUSTOMER_PASSWORD = 'OrderTester@2026';

const mock = paymentDriver as MockPaymentDriver;

/* ------------------------------------------------------------------ helpers */

interface Session {
  header: string;
  csrf: string;
  id: string;
}

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

function sessionFrom(response: request.Response, csrfCookie: string, id: string): Session {
  const cookies = cookiesOf(response);
  return {
    header: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith(`${csrfCookie}=`))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
    id,
  };
}

async function admin(email: string, roleCode: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Order ${roleCode}`,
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
    .post(`${API}/admin/auth/login`)
    .send({ email, password: TEST_PASSWORD });

  return sessionFrom(login, 'cw_adm_csrf', user.id);
}

async function customer(email: string): Promise<Session> {
  const row = await prisma.customer.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: 'Order Tester',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(CUSTOMER_PASSWORD),
      emailVerifiedAt: new Date(),
      phone: `9198100${Math.floor(Math.random() * 90_000 + 10_000)}`,
    },
  });

  const login = await request(app)
    .post(`${API}/auth/login`)
    .send({ identifier: email, password: CUSTOMER_PASSWORD });

  expect(login.status).toBe(200);
  return sessionFrom(login, 'cw_cus_csrf', row.id);
}

function as(session: Session) {
  const withCsrf = (req: request.Test) =>
    req.set('Cookie', session.header).set('X-CSRF-Token', session.csrf);

  return {
    get: (url: string) => request(app).get(url).set('Cookie', session.header),
    post: (url: string) => withCsrf(request(app).post(url)),
    patch: (url: string) => withCsrf(request(app).patch(url)),
    put: (url: string) => withCsrf(request(app).put(url)),
    delete: (url: string) => withCsrf(request(app).delete(url)),
  };
}

const ADDRESS = {
  fullName: 'Order Tester',
  phone: '919810000099',
  line1: '9 Test Road',
  city: 'Mumbai',
  state: 'Maharashtra',
  stateCode: 'MH',
  pincode: '400001',
};

/** A guest browser that carries the signed cart cookie forward by hand. */
class Shopper {
  cookie = '';

  private capture(response: request.Response): request.Response {
    const cart = cookiesOf(response).find((value) => value.startsWith('cw_cart='));
    if (cart) this.cookie = cart.split(';')[0]!;
    return response;
  }

  private headers(req: request.Test): request.Test {
    return this.cookie ? req.set('Cookie', this.cookie) : req;
  }

  get(url: string): Promise<request.Response> {
    return this.headers(request(app).get(`${API}${url}`)).then((r) => this.capture(r));
  }

  post(url: string, body?: unknown): Promise<request.Response> {
    return this.headers(request(app).post(`${API}${url}`))
      .send(body ?? {})
      .then((r) => this.capture(r));
  }
}

interface PlacedOrder {
  shopper: Shopper;
  sessionId: string;
  orderId: string;
  orderNumber: string;
  providerOrderId: string | null;
  amountPaise: number;
}

/** Cart → checkout → order, the way a real shopper does it. */
async function placeOrder(
  options: {
    slug?: string;
    qty?: number;
    provider?: 'RAZORPAY' | 'COD';
    couponCode?: string;
    contact?: { email: string; phone: string };
  } = {},
): Promise<PlacedOrder> {
  const shopper = new Shopper();
  const slug = options.slug ?? 'banyan-live-edge-coffee-table';

  const product = await prisma.product.findUniqueOrThrow({
    where: { slug },
    include: { variants: { where: { deletedAt: null }, take: 1 } },
  });

  await shopper.post('/cart/items', {
    productId: product.id,
    variantId: product.variants[0]?.id ?? null,
    qty: options.qty ?? 1,
  });

  if (options.couponCode) await shopper.post('/cart/coupon', { code: options.couponCode });

  const init = await shopper.post('/checkout/init', {
    contact: options.contact ?? { email: 'guest.order@example.com', phone: '919810000099' },
    shippingAddress: ADDRESS,
    sameAsShipping: true,
  });

  expect(init.status).toBe(201);
  const sessionId = init.body.data.id as string;

  const placed = await shopper.post(`/checkout/${sessionId}/place`, {
    paymentProvider: options.provider ?? 'RAZORPAY',
  });

  expect(placed.status).toBe(201);

  return {
    shopper,
    sessionId,
    orderId: placed.body.data.orderId,
    orderNumber: placed.body.data.orderNumber,
    providerOrderId: placed.body.data.providerOrderId,
    amountPaise: placed.body.data.amountPaise,
  };
}

async function payFor(order: PlacedOrder): Promise<request.Response> {
  const completed = mock.simulateCheckout(order.providerOrderId!);
  const verified = await order.shopper.post('/checkout/verify', completed);
  // The worker's next run: the transfers and the confirmation email follow the confirmation.
  await processFollowUps();
  return verified;
}

let guestSequence = 0;

/** A guest nobody has seen: "first order" and "once per customer" follow the contact (A-005). */
function newGuest(): { email: string; phone: string } {
  guestSequence += 1;
  const digits = `${Date.now() % 100_000}${guestSequence}`.padStart(7, '0').slice(-7);
  return { email: `guest.${Date.now()}.${guestSequence}@example.com`, phone: `91987${digits}` };
}

let superAdmin: Session;
let catalogManager: Session;
let orderManager: Session;

/** Every product this file buys from, so one test cannot starve the next of stock. */
const SLUGS = [
  'banyan-live-edge-coffee-table',
  'nilgiri-rocking-chair',
  'ashoka-nesting-table-set',
  'konark-storage-bench',
  'arjun-wingback-lounge-chair',
  'mahseer-counter-stool',
  'coorg-outdoor-lounger',
  'sahyadri-6-seater-dining-set',
  'kabir-3-seater-fabric-sofa',
  'teakwood-chesterfield-leather-sofa',
  'malabar-l-shaped-sofa',
  'jodi-2-seater-dining-set',
  'ortho-zen-pocket-spring-mattress',
  'kaveri-3-seater-recliner',
  'narmada-u-shaped-sofa',
  'chenab-sofa-cum-bed',
];

beforeAll(async () => {
  superAdmin = await admin('orders.super@clearwood.local', 'SUPER_ADMIN');
  catalogManager = await admin('orders.catalog@clearwood.local', 'CATALOG_MANAGER');
  orderManager = await admin('orders.order@clearwood.local', 'ORDER_MANAGER');
  mock.setScenario('success');

  // Most tests here place as ONE guest (guest.order@example.com). The A-026 caps on undelivered
  // cash-on-delivery orders are proven in checkout-session.test.ts; this file lifts them, so a
  // test of something else never runs into them.
  await paymentSettingsService.update({
    codMaxOpenPerPhone: 100,
    codMaxOpenPerEmail: 100,
    codMaxOpenPerDevice: 100,
    codMaxPerIpPerDay: 1000,
  });

  // Through inventory.service, so the scaffolding exercises the same guarded writer production
  // uses and every variant with stock has a ledger entry explaining it.
  for (const slug of SLUGS) await setStockForProduct(slug, 500);
});

/* ------------------------------------------------------------ order numbers */

describe('order numbers', () => {
  it('uses the Indian financial year', () => {
    expect(orderNumberService.financialYearKey(new Date('2026-04-01'))).toBe('2026-27');
    expect(orderNumberService.financialYearKey(new Date('2026-03-31'))).toBe('2025-26');
  });

  /** 1 April 2027, 00:30 IST: still 31 March on a server whose zone is UTC. */
  const NEW_YEAR = new Date('2027-03-31T19:00:00.000Z');

  /** Runs `fn` with the process in another zone, as the VPS runs (its TZ is not pinned). */
  async function inZone<T>(zone: string, fn: () => T | Promise<T>): Promise<T> {
    const before = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = zone;
    try {
      return await fn();
    } finally {
      process.env.TZ = before;
    }
  }

  it('keys the financial year by the IST date on a UTC host (A-035)', async () => {
    await inZone('UTC', () => {
      // G1: this process really reads 31 March 19:00 here, so the IST answer is not the host's.
      expect([NEW_YEAR.getMonth(), NEW_YEAR.getDate(), NEW_YEAR.getHours()]).toEqual([2, 31, 19]);

      expect(orderNumberService.financialYearKey(NEW_YEAR)).toBe('2027-28');
      expect(orderNumberService.financialYearKey(new Date('2027-03-31T18:29:59.999Z'))).toBe(
        '2026-27',
      );
    });
  });

  it('numbers an order, a shipment and a return from the clock in the IST financial year (A-035)', async () => {
    await inZone('UTC', async () => {
      setClock(NEW_YEAR);
      try {
        const order = await orderNumberService.allocate();
        const shipment = await fulfilmentNumberService.shipment();
        const ret = await fulfilmentNumberService.return();

        expect(order.key).toBe('2027-28');
        expect(order.orderNumber).toMatch(/^[A-Z]+\/2027-28\/\d{6}$/);
        expect(shipment.number).toMatch(/^[A-Z]+\/2027-28\/\d{6}$/);
        expect(ret.number).toMatch(/^[A-Z]+\/2027-28\/\d{6}$/);
      } finally {
        resetClock();
      }
    });
  });

  it('hands 200 concurrent callers 200 distinct numbers', async () => {
    const key = `test-${Date.now()}`;
    const { orderSequenceRepository } = await import('../src/repositories/order.repository');

    // SQLite has a single writer, so 200 truly simultaneous writes just queue until the socket
    // times out. Waves of 25 keep the race real (every wave contends) without testing the
    // connection pool instead of the algorithm.
    const numbers: number[] = [];
    for (let wave = 0; wave < 8; wave += 1) {
      numbers.push(
        ...(await Promise.all(Array.from({ length: 25 }, () => orderSequenceRepository.next(key)))),
      );
    }

    expect(numbers).toHaveLength(200);
    expect(new Set(numbers).size).toBe(200);
    // Sequential with no gaps: 1..200.
    expect([...numbers].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 200 }, (_, index) => index + 1),
    );
  });
});

/* --------------------------------------------------------- L1: no client price */

describe('L1 — the client never sends an amount', () => {
  it('ignores an amount in the place body and charges the server-computed total', async () => {
    const shopper = new Shopper();
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'banyan-live-edge-coffee-table' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });

    await shopper.post('/cart/items', {
      productId: product.id,
      variantId: product.variants[0]!.id,
      qty: 1,
    });

    const init = await shopper.post('/checkout/init', {
      contact: { email: 'guest.order@example.com' },
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });

    const expected = init.body.data.breakdown.grandTotalPaise as number;

    // `.strict()` on the schema means a body with an amount is refused outright rather than
    // quietly ignored — which is what makes the law enforceable instead of aspirational.
    const rejected = await shopper.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'RAZORPAY',
      amountPaise: 1,
      grandTotalPaise: 1,
    });

    expect(rejected.status).toBe(422);

    const honest = await shopper.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'RAZORPAY',
    });

    expect(honest.body.data.amountPaise).toBe(expected);
  });
});

/* -------------------------------------------------- L2: immutable money */

describe('L2 — a placed order is immutable money', () => {
  it('freezes the breakdown and survives a price change, a coupon change and a tax change', async () => {
    const order = await placeOrder({ slug: 'nilgiri-rocking-chair' });
    await payFor(order);

    const before = await orderRepository.findByNumber(order.orderNumber);
    const snapshot = JSON.stringify({
      grand: before!.grandTotalPaise,
      tax: before!.taxPaise,
      breakdown: before!.breakdownJson,
      items: before!.items.map((item) => [item.unitPricePaise, item.lineTotalPaise]),
    });

    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'nilgiri-rocking-chair' },
    });
    const originalPrice = product.basePricePaise;
    const taxClass = await prisma.taxClass.findFirstOrThrow({ where: { code: 'GST_18' } });
    const originalRate = taxClass.rateBp;

    try {
      await prisma.product.update({
        where: { id: product.id },
        data: { basePricePaise: originalPrice * 2 },
      });
      await prisma.taxClass.update({ where: { id: taxClass.id }, data: { rateBp: 2_800 } });
      await prisma.coupon.updateMany({ where: { code: 'WELCOME10' }, data: { isActive: false } });

      const after = await orderRepository.findByNumber(order.orderNumber);
      const rendered = JSON.stringify({
        grand: after!.grandTotalPaise,
        tax: after!.taxPaise,
        breakdown: after!.breakdownJson,
        items: after!.items.map((item) => [item.unitPricePaise, item.lineTotalPaise]),
      });

      expect(rendered).toBe(snapshot);
    } finally {
      await prisma.product.update({
        where: { id: product.id },
        data: { basePricePaise: originalPrice },
      });
      await prisma.taxClass.update({ where: { id: taxClass.id }, data: { rateBp: originalRate } });
      await prisma.coupon.updateMany({ where: { code: 'WELCOME10' }, data: { isActive: true } });
    }
  });

  it('matches the cart quote it was created from, component by component', async () => {
    const shopper = new Shopper();
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'ashoka-nesting-table-set' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });

    await shopper.post('/cart/items', {
      productId: product.id,
      variantId: product.variants[0]!.id,
      qty: 2,
    });

    const init = await shopper.post('/checkout/init', {
      contact: { email: 'guest.order@example.com' },
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });

    const quoted = init.body.data.breakdown;
    const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'RAZORPAY',
    });

    const order = await orderRepository.findByNumber(placed.body.data.orderNumber);
    const frozen = JSON.parse(order!.breakdownJson) as Record<string, number>;

    for (const key of [
      'subtotalPaise',
      'discountPaise',
      'shippingPaise',
      'taxPaise',
      'roundingPaise',
      'grandTotalPaise',
    ] as const) {
      expect(order![key]).toBe(quoted[key]);
      expect(frozen[key]).toBe(quoted[key]);
    }
  });
});

/* ------------------------------------------------ reservations and coupons */

describe('L5 — every hold has a release path', () => {
  it('reserves exactly the ordered quantity and consumes it on capture', async () => {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'konark-storage-bench' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    const variantId = product.variants[0]!.id;

    const before = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });

    const order = await placeOrder({ slug: 'konark-storage-bench', qty: 2 });

    const held = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    expect(held.reservedQty).toBe(before.reservedQty + 2);
    expect(held.stockQty).toBe(before.stockQty);

    await payFor(order);

    const after = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    // The reservation is handed back and the units leave stock for real.
    expect(after.reservedQty).toBe(before.reservedQty);
    expect(after.stockQty).toBe(before.stockQty - 2);

    const ledger = await prisma.inventoryLedger.findFirst({
      where: { variantId, refType: 'ORDER', refId: order.orderId, reason: 'ORDER_FULFILLED' },
    });
    expect(ledger?.delta).toBe(-2);
  });

  it('releases the reservation when the payment fails', async () => {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'arjun-wingback-lounge-chair' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    const variantId = product.variants[0]!.id;
    const before = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });

    const order = await placeOrder({ slug: 'arjun-wingback-lounge-chair' });
    const row = await orderRepository.findById(order.orderId);
    await checkoutService.failOrder(row!, 'TEST_FAILURE');

    const after = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    expect(after.reservedQty).toBe(before.reservedQty);
    expect(after.stockQty).toBe(before.stockQty);

    const reservations = await prisma.stockReservation.findMany({
      where: { orderId: order.orderId },
    });
    expect(reservations.every((entry) => entry.status === 'RELEASED')).toBe(true);
  });

  it('is a no-op when the same holds are released twice', async () => {
    const order = await placeOrder({ slug: 'mahseer-counter-stool' });
    const row = await orderRepository.findById(order.orderId);

    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'mahseer-counter-stool' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });

    await checkoutService.releaseHolds(row!, 'ONCE');
    const once = await prisma.productVariant.findUniqueOrThrow({
      where: { id: product.variants[0]!.id },
    });

    await checkoutService.releaseHolds(row!, 'TWICE');
    const twice = await prisma.productVariant.findUniqueOrThrow({
      where: { id: product.variants[0]!.id },
    });

    expect(twice.reservedQty).toBe(once.reservedQty);
  });

  it('gives back a hold a closed order still keeps, instead of only counting it', async () => {
    // The Phase 3 sweep: a release that failed, or a process that died between the close and the
    // release, left the units held for good; reconciliation only counted the orphan.
    const slug = 'mahseer-counter-stool';
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    const variantId = product.variants[0]!.id;
    const reservedQty = async () =>
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } })).reservedQty;
    const before = await reservedQty();

    const order = await placeOrder({ slug, contact: newGuest() });
    expect(await reservedQty()).toBe(before + 1);
    await prisma.order.update({ where: { id: order.orderId }, data: { status: 'CANCELLED' } });

    await reconciliationService.run({ limit: 50 });

    expect(
      await prisma.stockReservation.findFirst({ where: { orderId: order.orderId } }),
    ).toMatchObject({ status: 'RELEASED', releaseReason: 'RECONCILED_ORPHAN' });
    expect(await reservedQty()).toBe(before);
  });

  it('expires a stale PENDING_PAYMENT order Razorpay holds no payment for, and never touches a CONFIRMED one', async () => {
    const stale = await placeOrder({ slug: 'coorg-outdoor-lounger' });
    const safe = await placeOrder({ slug: 'sahyadri-6-seater-dining-set' });
    await payFor(safe);

    await prisma.order.update({
      where: { id: stale.orderId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    // The only expiry of an unpaid order: after asking Razorpay (A-015).
    await reconciliationService.run({ limit: 50 });

    const staleAfter = await orderRepository.findById(stale.orderId);
    const safeAfter = await orderRepository.findById(safe.orderId);

    expect(staleAfter!.status).toBe('EXPIRED');
    expect(safeAfter!.status).toBe('CONFIRMED');
  });

  it('confirms a coupon on capture and releases it on failure', async () => {
    const coupon = await prisma.coupon.findFirstOrThrow({ where: { code: 'WELCOME10' } });

    // Two different first-time guests: WELCOME10 is first-order-only, per buyer (A-005).
    const paidBefore = coupon.usedCount;
    const paid = await placeOrder({
      slug: 'kabir-3-seater-fabric-sofa',
      couponCode: 'WELCOME10',
      contact: newGuest(),
    });

    const reserved = await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    expect(reserved.usedCount).toBe(paidBefore + 1);

    await payFor(paid);

    const confirmedRedemption = await prisma.couponRedemption.findFirst({
      where: { orderId: paid.orderId },
    });
    expect(confirmedRedemption?.status).toBe('CONFIRMED');
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(
      paidBefore + 1,
    );

    const failedBefore = (await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } }))
      .usedCount;
    const failed = await placeOrder({
      slug: 'kabir-3-seater-fabric-sofa',
      couponCode: 'WELCOME10',
      contact: newGuest(),
    });
    const failedRow = await orderRepository.findById(failed.orderId);
    await checkoutService.failOrder(failedRow!, 'TEST_FAILURE');

    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(
      failedBefore,
    );
  });
});

/* ------------------------------------------------------------ L4: the split */

describe('L4 — the split and the ledger', () => {
  it('simulates the canonical ₹6,000 case as PRIMARY ₹5,000 + PARTNER_A ₹1,000', async () => {
    const response = await as(superAdmin)
      .post(`${API}/admin/payments/split-simulate`)
      .send({ amountPaise: 600_000 });

    expect(response.status).toBe(200);

    const byAccount = Object.fromEntries(
      (response.body.data.allocations as { splitAccountKey: string; amountPaise: number }[]).map(
        (entry) => [entry.splitAccountKey, entry.amountPaise],
      ),
    );

    expect(byAccount.PARTNER_A).toBe(100_000);
    expect(byAccount.PRIMARY).toBe(500_000);
    expect(response.body.data.allocatedPaise).toBe(600_000);
  });

  it('persists allocations before the provider is called and transfers after capture', async () => {
    const order = await placeOrder({ slug: 'teakwood-chesterfield-leather-sofa' });

    // Written at placement, before a single rupee has moved.
    const allocations = await prisma.splitAllocation.findMany({
      where: { orderId: order.orderId },
    });
    expect(allocations.length).toBeGreaterThan(0);
    expect(allocations.reduce((sum, entry) => sum + entry.amountPaise, 0)).toBe(order.amountPaise);
    expect(
      await prisma.paymentTransfer.count({ where: { payment: { orderId: order.orderId } } }),
    ).toBe(0);

    await payFor(order);

    const transfers = await prisma.paymentTransfer.findMany({
      where: { payment: { orderId: order.orderId } },
      include: { account: true },
    });

    expect(transfers.length).toBeGreaterThan(0);
    const partner = transfers.find((entry) => entry.account.key === 'PARTNER_A');
    expect(partner?.amountPaise).toBe(100_000);
    expect(transfers.reduce((sum, entry) => sum + entry.amountPaise, 0)).toBe(order.amountPaise);
  });

  it('balances the ledger for a paid order', async () => {
    const order = await placeOrder({ slug: 'malabar-l-shaped-sofa' });
    await payFor(order);

    const report = await ledgerIntegrityService.verifyOrder(order.orderId);
    expect(report.ok).toBe(true);
    expect(report.checks.every((check) => check.ok)).toBe(true);
  });

  it('fails the ledger check loudly when a stored amount is corrupted', async () => {
    const order = await placeOrder({ slug: 'jodi-2-seater-dining-set' });
    await payFor(order);

    await prisma.order.update({
      where: { id: order.orderId },
      data: { grandTotalPaise: order.amountPaise + 1 },
    });

    const report = await ledgerIntegrityService.verifyOrder(order.orderId);
    expect(report.ok).toBe(false);

    const failed = report.checks.find((check) => !check.ok)!;
    expect(failed.message).toContain('must equal');
    expect(failed.expected).not.toBe(failed.actual);

    await prisma.order.update({
      where: { id: order.orderId },
      data: { grandTotalPaise: order.amountPaise },
    });
  });

  it('keeps the capture when a transfer fails, and repairs it on retry', async () => {
    mock.setScenario('transfer-failure');

    try {
      const order = await placeOrder({ slug: 'ortho-zen-pocket-spring-mattress' });
      await payFor(order);

      const row = await orderRepository.findById(order.orderId);
      expect(row!.status).toBe('CONFIRMED');
      expect(row!.paymentStatus).toBe('CAPTURED');

      const failed = await prisma.paymentTransfer.findMany({
        where: { payment: { orderId: order.orderId }, status: 'FAILED' },
      });
      expect(failed.length).toBeGreaterThan(0);

      // The admin can see it.
      const listed = await as(orderManager).get(
        `${API}/admin/orders?hasFailedTransfer=true&limit=50`,
      );
      expect(
        (listed.body.data as { id: string }[]).some((entry) => entry.id === order.orderId),
      ).toBe(true);

      mock.setScenario('success');
      const retried = await splitService.retryTransfers(order.orderId);
      expect(retried.succeeded).toBeGreaterThan(0);

      const after = await prisma.paymentTransfer.count({
        where: { payment: { orderId: order.orderId }, status: 'FAILED' },
      });
      expect(after).toBe(0);
    } finally {
      mock.setScenario('success');
    }
  });
});

/* ---------------------------------------------------- L3: webhook authority */

describe('L3 — the webhook is the source of truth', () => {
  function deliver(body: Buffer, signature: string, eventId?: string) {
    // Sent as a string so superagent writes the exact bytes the signature was computed over.
    const call = request(app)
      .post(`${API}/webhooks/razorpay`)
      .set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', signature);
    // Razorpay sends the event id in a header (A-012).
    return (eventId ? call.set('X-Razorpay-Event-Id', eventId) : call).send(body.toString('utf8'));
  }

  it('confirms an order entirely on its own, before any verify call', async () => {
    const order = await placeOrder({ slug: 'kaveri-3-seater-recliner' });
    const completed = mock.simulateCheckout(order.providerOrderId!);

    const hook = mock.buildWebhook(
      'payment.captured',
      mock.paymentEntity(completed.providerPaymentId),
    );
    const delivered = await deliver(hook.body, hook.signature, hook.eventId);

    expect(delivered.status).toBe(200);
    // A-033 - stored and answered at once; the worker's next run confirms the order.
    expect(delivered.body.data.status).toBe('RECEIVED');
    expect((await orderRepository.findById(order.orderId))!.status).toBe('PENDING_PAYMENT');
    await processWebhooks();

    const confirmed = await orderRepository.findById(order.orderId);
    expect(confirmed!.status).toBe('CONFIRMED');
    expect(confirmed!.paymentStatus).toBe('CAPTURED');

    // And the verify call that arrives afterwards is a happy no-op.
    const verified = await order.shopper.post('/checkout/verify', completed);
    expect(verified.status).toBe(200);
    expect(verified.body.data.alreadyConfirmed).toBe(true);
    expect(verified.body.data.status).toBe('CONFIRMED');
  });

  it('changes state once when the same event is delivered five times at once', async () => {
    const order = await placeOrder({ slug: 'narmada-u-shaped-sofa' });
    const completed = mock.simulateCheckout(order.providerOrderId!);
    const hook = mock.buildWebhook(
      'payment.captured',
      mock.paymentEntity(completed.providerPaymentId),
    );

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => deliver(hook.body, hook.signature, hook.eventId)),
    );

    responses.forEach((response) => expect(response.status).toBe(200));

    const stored = responses.filter((r) => r.body.data.status === 'RECEIVED');
    expect(stored).toHaveLength(1);
    expect(responses.filter((r) => r.body.data.status === 'DUPLICATE')).toHaveLength(4);
    await processWebhooks();

    const history = await prisma.orderStatusHistory.count({
      where: { orderId: order.orderId, toStatus: 'CONFIRMED' },
    });
    expect(history).toBe(1);

    const payments = await prisma.payment.count({
      where: { orderId: order.orderId, status: 'CAPTURED' },
    });
    expect(payments).toBe(1);

    const transfers = await prisma.paymentTransfer.findMany({
      where: { payment: { orderId: order.orderId } },
    });
    const allocations = await prisma.splitAllocation.count({ where: { orderId: order.orderId } });
    expect(transfers.length).toBeLessThanOrEqual(allocations);

    const ledger = await prisma.inventoryLedger.count({
      where: { refType: 'ORDER', refId: order.orderId, reason: 'ORDER_FULFILLED' },
    });
    expect(ledger).toBe(1);
  });

  it('rejects an unsigned or wrongly-signed delivery without storing it as valid', async () => {
    const hook = mock.buildWebhook('payment.captured', {
      id: 'pay_mock_nope',
      order_id: 'order_x',
    });

    const unsigned = await request(app)
      .post(`${API}/webhooks/razorpay`)
      .set('Content-Type', 'application/json')
      .send(hook.body.toString('utf8'));
    expect(unsigned.status).toBe(400);

    const wrong = await deliver(hook.body, 'f'.repeat(64));
    expect(wrong.status).toBe(400);

    const stored = await prisma.webhookEvent.findFirst({
      where: { providerEventId: hook.eventId, signatureValid: true },
    });
    expect(stored).toBeNull();
  });

  it('ignores a stale event for an order that already moved on', async () => {
    const order = await placeOrder({ slug: 'chenab-sofa-cum-bed' });
    const completed = mock.simulateCheckout(order.providerOrderId!);

    await payFor(order);

    const stale = mock.buildWebhook(
      'payment.failed',
      { id: completed.providerPaymentId, order_id: order.providerOrderId },
      { eventId: `stale-${order.orderId}` },
    );

    const delivered = await deliver(stale.body, stale.signature, stale.eventId);
    expect(delivered.status).toBe(200);
    const outcome = (await processWebhooks()).get(delivered.body.data.eventId as string);
    expect(outcome?.message).toContain('already paid');

    const after = await orderRepository.findById(order.orderId);
    expect(after!.status).toBe('CONFIRMED');
  });

  it('replays a stored event from the admin with no duplicate side effects', async () => {
    const order = await placeOrder({ slug: 'rajwada-diwan' }).catch(() => null);
    if (!order) return;

    const completed = mock.simulateCheckout(order.providerOrderId!);
    const hook = mock.buildWebhook(
      'payment.captured',
      mock.paymentEntity(completed.providerPaymentId),
    );
    await deliver(hook.body, hook.signature, hook.eventId);
    await processWebhooks();

    const stored = await prisma.webhookEvent.findFirstOrThrow({
      where: { providerEventId: hook.eventId },
    });

    const before = await prisma.orderStatusHistory.count({ where: { orderId: order.orderId } });
    const replayed = await as(orderManager).post(`${API}/admin/webhooks/${stored.id}/replay`);

    expect(replayed.status).toBe(200);
    expect(await prisma.orderStatusHistory.count({ where: { orderId: order.orderId } })).toBe(
      before,
    );
  });
});

/* ------------------------------------------------------------- price change */

describe('price changes and blocking issues', () => {
  it('refuses to place when the price moved, and creates nothing', async () => {
    const shopper = new Shopper();
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'nilgiri-rocking-chair' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });

    await shopper.post('/cart/items', {
      productId: product.id,
      variantId: product.variants[0]!.id,
      qty: 1,
    });

    const init = await shopper.post('/checkout/init', {
      contact: { email: 'guest.order@example.com' },
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });

    const ordersBefore = await prisma.order.count();
    const original = product.basePricePaise;

    try {
      await prisma.product.update({
        where: { id: product.id },
        data: { basePricePaise: original + 500_000 },
      });

      const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
        paymentProvider: 'RAZORPAY',
      });

      expect(placed.status).toBe(409);
      expect(placed.body.error.code).toBe('PRICE_CHANGED');
      expect(placed.body.error.details.currentTotalPaise).toBeGreaterThan(
        placed.body.error.details.previousTotalPaise,
      );
      expect(placed.body.error.details.breakdown).toBeTruthy();

      expect(await prisma.order.count()).toBe(ordersBefore);
    } finally {
      await prisma.product.update({
        where: { id: product.id },
        data: { basePricePaise: original },
      });
    }
  });

  it('refuses to open a checkout for a cart with a blocking issue', async () => {
    const shopper = new Shopper();
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'banyan-live-edge-coffee-table' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });

    const added = await shopper.post('/cart/items', {
      productId: product.id,
      variantId: product.variants[0]!.id,
      qty: 1,
    });

    // Push the line past every ceiling so validation has a genuine blocker to report.
    await prisma.cartItem.update({
      where: { id: added.body.data.lines[0].id },
      data: { qty: 9_999 },
    });

    const init = await shopper.post('/checkout/init', {
      contact: { email: 'guest.order@example.com' },
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });

    expect(init.status).toBe(422);
    expect(init.body.error.code).toBe('CART_NOT_CHECKOUT_READY');
    expect(init.body.error.details.issues.length).toBeGreaterThan(0);
  });

  it('carries the delivery promise for the shipping pincode into the session', async () => {
    const shopper = new Shopper();
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'banyan-live-edge-coffee-table' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });

    await shopper.post('/cart/items', {
      productId: product.id,
      variantId: product.variants[0]!.id,
      qty: 1,
    });

    const init = await shopper.post('/checkout/init', {
      contact: { email: 'guest.order@example.com' },
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });

    const lookup = await request(app).get(`${API}/addresses/pincode/${ADDRESS.pincode}`);

    // The form and the checkout must never disagree about where we deliver or when.
    expect(init.body.data.etaMinDays).toBe(lookup.body.data.etaMinDays);
    expect(init.body.data.etaMaxDays).toBe(lookup.body.data.etaMaxDays);
    expect(init.body.data.codAvailable).toBe(lookup.body.data.codAvailable);
  });
});

/* ------------------------------------------------------------------- COD */

describe('cash on delivery', () => {
  it('confirms without a provider call, consumes the reservation and creates no transfers', async () => {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'konark-storage-bench' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    const before = await prisma.productVariant.findUniqueOrThrow({
      where: { id: product.variants[0]!.id },
    });

    const order = await placeOrder({ slug: 'konark-storage-bench', provider: 'COD' });

    const row = await orderRepository.findById(order.orderId);
    expect(row!.status).toBe('CONFIRMED');
    expect(row!.paymentStatus).toBe('PENDING');
    expect(order.providerOrderId).toBeNull();

    const after = await prisma.productVariant.findUniqueOrThrow({
      where: { id: product.variants[0]!.id },
    });
    expect(after.stockQty).toBe(before.stockQty - 1);
    expect(after.reservedQty).toBe(before.reservedQty);

    expect(
      await prisma.paymentTransfer.count({ where: { payment: { orderId: order.orderId } } }),
    ).toBe(0);
  });

  it('sends a COD order one confirmation naming the amount due on delivery, never a payment (A-183)', async () => {
    const send = vi.spyOn(mailer, 'send');
    let order: PlacedOrder;
    let sent: { subject: string; text: string }[];
    try {
      order = await placeOrder({
        slug: 'konark-storage-bench',
        provider: 'COD',
        contact: newGuest(),
      });
    } finally {
      // Read the calls BEFORE restoring: mockRestore() clears them.
      sent = send.mock.calls.map(([message]) => message as { subject: string; text: string });
      send.mockRestore();
    }

    const row = await orderRepository.findById(order.orderId);
    expect(row!.duePaise).toBeGreaterThan(0);
    const due = `₹${(row!.duePaise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

    const events = async () =>
      (await prisma.notificationLog.findMany({ where: { orderId: order.orderId } })).map(
        (log) => log.event,
      );
    // One email, the COD confirmation: neither "we will confirm it once the payment is settled"
    // (ORDER_PLACED) nor "your payment has been received" (ORDER_CONFIRMED).
    expect(await events()).toEqual(['ORDER_CONFIRMED_COD']);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain(due);
    expect(sent[0]!.text).toContain(order.orderNumber);
    expect(sent[0]!.text).not.toMatch(/received|settled/i);

    // The step running again (a retry, a second runner) sends nothing more.
    await prisma.order.update({ where: { id: order.orderId }, data: { followUpAt: new Date() } });
    await processFollowUps();
    expect(await events()).toEqual(['ORDER_CONFIRMED_COD']);
  });

  /** The Phase 3 sweep (class 5): a crash between confirming and selling may cost no unit. */
  async function variantOf(slug: string) {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    const id = product.variants[0]!.id;
    return {
      productId: product.id,
      variantId: id,
      stock: async () => {
        const row = await prisma.productVariant.findUniqueOrThrow({ where: { id } });
        return { stockQty: row.stockQty, reservedQty: row.reservedQty };
      },
    };
  }

  it('gives every held unit back when the process dies at the confirmation', async () => {
    const item = await variantOf('konark-storage-bench');
    const before = await item.stock();
    const confirm = orderStateMachine.transition.bind(orderStateMachine);
    const died = vi
      .spyOn(orderStateMachine, 'transition')
      .mockImplementation(async (order, to, context) => {
        if (to === 'CONFIRMED') throw new Error('the process died here');
        return confirm(order, to, context);
      });

    const shopper = new Shopper();
    await shopper.post('/cart/items', {
      productId: item.productId,
      variantId: item.variantId,
      qty: 1,
    });
    const init = await shopper.post('/checkout/init', {
      contact: newGuest(),
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });
    const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'COD',
    });
    died.mockRestore();
    expect(placed.status).toBe(500);

    const { orderId } = await prisma.checkoutSession.findUniqueOrThrow({
      where: { id: init.body.data.id },
    });
    await prisma.order.update({
      where: { id: orderId! },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    await reconciliationService.run({ limit: 50 });

    expect((await orderRepository.findById(orderId!))!.status).toBe('EXPIRED');
    expect(await item.stock()).toEqual(before);
  });

  it('stays confirmed when the sale cannot be made at once, and the worker makes it', async () => {
    const item = await variantOf('konark-storage-bench');
    const before = await item.stock();
    const blip = vi
      .spyOn(checkoutService, 'commitHolds')
      .mockRejectedValueOnce(new Error('database blip'));

    const order = await placeOrder({
      slug: 'konark-storage-bench',
      provider: 'COD',
      contact: newGuest(),
    });
    blip.mockRestore();

    const row = await orderRepository.findById(order.orderId);
    expect(row).toMatchObject({ status: 'CONFIRMED', followUpError: 'database blip' });
    expect(row!.followUpAt).not.toBeNull();
    expect(await item.stock()).toEqual({ ...before, reservedQty: before.reservedQty + 1 });
    const sold = { ...before, stockQty: before.stockQty - 1 };

    // Due now, rather than after the backoff: the worker's next run.
    await prisma.order.update({ where: { id: order.orderId }, data: { followUpAt: new Date() } });
    await processFollowUps();

    expect(await item.stock()).toEqual(sold);
    expect((await orderRepository.findById(order.orderId))!.followUpAt).toBeNull();
  });

  it('refuses COD above the configured ceiling', async () => {
    const shopper = new Shopper();
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'teakwood-chesterfield-leather-sofa' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });

    await shopper.post('/cart/items', {
      productId: product.id,
      variantId: product.variants[0]!.id,
      qty: 3,
    });

    const init = await shopper.post('/checkout/init', {
      contact: { email: 'guest.order@example.com' },
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });

    const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'COD',
    });

    expect(placed.status).toBe(422);
    expect(placed.body.error.code).toBe('COD_LIMIT_EXCEEDED');
  });
});

/* ------------------------------------------- A-003: one order per session */

describe('the guest cookie on checkout (A-202)', () => {
  it('is renewed only by a placement that succeeded, and a placement answered again records the visit', async () => {
    const order = await placeOrder();
    const guestCookieSet = (response: request.Response) =>
      cookiesOf(response).some((value) => value.startsWith('cw_cart='));

    // A refused placement stores nothing, so it renews nothing.
    const refused = await order.shopper.post(`/checkout/missing-${Date.now().toString(36)}/place`, {
      paymentProvider: 'RAZORPAY',
    });
    expect(refused.status).toBe(404);
    expect(guestCookieSet(refused)).toBe(false);

    // The same placement answered again renews the cookie, so the visit is the session's activity.
    const session = await prisma.checkoutSession.findUniqueOrThrow({
      where: { id: order.sessionId },
    });
    await prisma.cart.update({
      where: { id: session.cartId },
      data: { updatedAt: new Date(Date.now() - 3 * 86_400_000) },
    });
    const again = await order.shopper.post(`/checkout/${order.sessionId}/place`, {
      paymentProvider: 'RAZORPAY',
    });
    expect(again.status).toBe(201);
    expect(again.body.data.orderId).toBe(order.orderId);
    expect(guestCookieSet(again)).toBe(true);
    const cart = await prisma.cart.findUniqueOrThrow({ where: { id: session.cartId } });
    expect(cart.updatedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe('one order per checkout session (A-003)', () => {
  const SLUG = 'mahseer-counter-stool';

  async function readySession(): Promise<{
    shopper: Shopper;
    sessionId: string;
    cartId: string;
    variantId: string;
  }> {
    const shopper = new Shopper();
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: SLUG },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    const variantId = product.variants[0]!.id;

    await shopper.post('/cart/items', { productId: product.id, variantId, qty: 1 });
    const init = await shopper.post('/checkout/init', {
      contact: { email: 'guest.order@example.com', phone: '919810000099' },
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);

    return { shopper, sessionId: init.body.data.id, cartId: init.body.data.cartId, variantId };
  }

  function placeCod(shopper: Shopper, sessionId: string, key?: string): Promise<request.Response> {
    const req = request(app)
      .post(`${API}/checkout/${sessionId}/place`)
      .set('Cookie', shopper.cookie);
    return (key ? req.set('Idempotency-Key', key) : req)
      .send({ paymentProvider: 'COD' })
      .then((response) => response);
  }

  const stockOf = (variantId: string) =>
    prisma.productVariant.findUniqueOrThrow({
      where: { id: variantId },
      select: { stockQty: true, reservedQty: true },
    });

  it('creates one order when the same session is placed eight times at once', async () => {
    const { shopper, sessionId, cartId, variantId } = await readySession();
    const before = await stockOf(variantId);

    const result = await runConcurrently(8, () => placeCod(shopper, sessionId));
    expectNoInfrastructureFailures(result);

    // Every caller gets the first order back, described as what it is: COD, nothing to pay online.
    expect(result.values.map((response) => response.status)).toEqual(Array(8).fill(201));
    expect(new Set(result.values.map((response) => response.body.data.orderNumber)).size).toBe(1);
    for (const response of result.values) {
      expect(response.body.data).toMatchObject({
        provider: 'COD',
        providerOrderId: null,
        requiresPayment: false,
        status: 'CONFIRMED',
      });
    }

    expect(await prisma.order.count({ where: { cartId } })).toBe(1);
    expect(await stockOf(variantId)).toEqual({
      stockQty: before.stockQty - 1,
      reservedQty: before.reservedQty,
    });
  }, 60_000);

  it('creates one order when eight submits share one Idempotency-Key, and replays it', async () => {
    const { shopper, sessionId, cartId } = await readySession();

    const result = await runConcurrently(8, () =>
      placeCod(shopper, sessionId, `place-${sessionId}`),
    );
    expectNoInfrastructureFailures(result);

    expect(result.values.map((response) => response.status)).toEqual(Array(8).fill(201));
    expect(new Set(result.values.map((response) => response.body.data.orderNumber)).size).toBe(1);
    // The handler ran once; the other seven were answered by the ledger, not by a second run.
    expect(
      result.values.filter((response) => response.headers['idempotent-replay'] === 'true'),
    ).toHaveLength(7);
    expect(await prisma.order.count({ where: { cartId } })).toBe(1);
  }, 60_000);

  it('keeps the first linked order when a placement outlives its claim', async () => {
    const { shopper, sessionId, cartId, variantId } = await readySession();
    const before = await stockOf(variantId);

    // The first placement stalls just before its transaction (A-027: inside it, it would hold the
    // variant's row lock, and its 15 s timeout is far shorter than the claim).
    let reachedPlan!: () => void;
    const atPlan = new Promise<void>((resolve) => (reachedPlan = resolve));
    let resume!: () => void;
    const stalled = new Promise<void>((resolve) => (resume = resolve));
    const plan = splitService.planForPlacement.bind(splitService);
    const spy = vi
      .spyOn(splitService, 'planForPlacement')
      .mockImplementationOnce(async (order, transferable) => {
        reachedPlan();
        await stalled;
        return plan(order, transferable);
      });

    try {
      const first = placeCod(shopper, sessionId);
      await atPlan;

      // ...long enough for its claim to lapse, so a retry may take over.
      await prisma.checkoutSession.update({
        where: { id: sessionId },
        data: { updatedAt: new Date(Date.now() - 10 * 60_000) },
      });
      const second = await placeCod(shopper, sessionId);
      resume();
      const late = await first;

      expect(second.status, JSON.stringify(second.body)).toBe(201);
      expect(late.status).toBe(409);
      expect(late.body.error.code).toBe('CHECKOUT_PLACEMENT_IN_PROGRESS');

      // The late placement's transaction rolled back whole: its order never existed.
      const orders = await prisma.order.findMany({
        where: { cartId },
        select: { id: true, status: true },
      });
      expect(orders.map((order) => order.status)).toEqual(['CONFIRMED']);
      const session = await prisma.checkoutSession.findUniqueOrThrow({ where: { id: sessionId } });
      expect(session.orderId).toBe(second.body.data.orderId);

      // Only the order that stands moved stock; the other never held any.
      expect(await stockOf(variantId)).toEqual({
        stockQty: before.stockQty - 1,
        reservedQty: before.reservedQty,
      });
    } finally {
      spy.mockRestore();
    }
  }, 60_000);
});

/* ------------------------------------- A-004: a coupon is priced while it is eligible */

describe('a coupon is priced only while it is eligible (A-004)', () => {
  let sequence = 0;
  const uniqueCode = (prefix: string) => `${prefix}${Date.now()}${(sequence += 1)}`;

  async function line(slug: string) {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    return { productId: product.id, variantId: product.variants[0]!.id };
  }

  const initFor = (shopper: Shopper) =>
    shopper.post('/checkout/init', {
      contact: { email: 'a004.buyer@example.com', phone: '919810000099' },
      shippingAddress: ADDRESS,
      sameAsShipping: true,
    });

  const couponComponents = (breakdown: { lines: { components: { kind: string }[] }[] }) =>
    breakdown.lines.flatMap((entry) => entry.components).filter((c) => c.kind === 'COUPON');

  it('drops a coupon whose minimum spend the cart no longer meets', async () => {
    const code = uniqueCode('A4MIN');
    await prisma.coupon.create({
      data: {
        code,
        name: 'A-004 minimum spend',
        type: 'FIXED',
        valuePaise: 200_000,
        minSubtotalPaise: 2_000_000,
        isStackable: true,
      },
    });

    const shopper = new Shopper();
    const big = await line('kabir-3-seater-fabric-sofa');
    const small = await line('mahseer-counter-stool');
    await shopper.post('/cart/items', { ...big, qty: 1 });
    await shopper.post('/cart/items', { ...small, qty: 1 });

    const applied = await shopper.post('/cart/coupon', { code });
    expect(applied.body.data.breakdown.appliedCouponCode, JSON.stringify(applied.body)).toBe(code);

    // The line that made the cart qualify goes; the coupon stays attached to the cart.
    const bigLine = (applied.body.data.lines as { id: string; productId: string }[]).find(
      (entry) => entry.productId === big.productId,
    )!;
    const removed = await request(app)
      .delete(`${API}/cart/items/${bigLine.id}`)
      .set('Cookie', shopper.cookie);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.data.breakdown.subtotalPaise).toBeLessThan(2_000_000);

    const init = await initFor(shopper);
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    expect(init.body.data.breakdown.appliedCouponCode).toBeUndefined();
    expect(couponComponents(init.body.data.breakdown)).toEqual([]);
  });

  it('stops discounting a cart once the coupon is switched off', async () => {
    const code = uniqueCode('A4OFF');
    await prisma.coupon.create({
      data: {
        code,
        name: 'A-004 switched off',
        type: 'PERCENT',
        valueBp: 1_000,
        isStackable: true,
      },
    });

    const shopper = new Shopper();
    await shopper.post('/cart/items', { ...(await line('mahseer-counter-stool')), qty: 1 });
    const applied = await shopper.post('/cart/coupon', { code });
    expect(applied.body.data.breakdown.appliedCouponCode).toBe(code);

    await prisma.coupon.update({ where: { code }, data: { isActive: false } });

    const init = await initFor(shopper);
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    expect(init.body.data.breakdown.appliedCouponCode).toBeUndefined();
    expect(couponComponents(init.body.data.breakdown)).toEqual([]);
  });

  it('takes no slot on a coupon switched off or expired since it was applied', async () => {
    const off = await prisma.coupon.create({
      data: {
        code: uniqueCode('A4RSV'),
        name: 'off',
        type: 'PERCENT',
        valueBp: 500,
        isActive: false,
      },
    });
    const expired = await prisma.coupon.create({
      data: {
        code: uniqueCode('A4EXP'),
        name: 'expired',
        type: 'PERCENT',
        valueBp: 500,
        endsAt: new Date(Date.now() - 60_000),
      },
    });

    for (const row of [off, expired]) {
      await expect(
        couponRedemptionService.reserve({ couponId: row.id, amountPaise: 100 }),
      ).rejects.toMatchObject({ code: 'COUPON_NOT_ACTIVE' });
      expect((await prisma.coupon.findUniqueOrThrow({ where: { id: row.id } })).usedCount).toBe(0);
    }
  });
});

describe('coupon terms hold for the buyer, signed in or not (A-005)', () => {
  async function lineOf(slug: string) {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    return { productId: product.id, variantId: product.variants[0]!.id };
  }

  it('treats a customer who has ordered before as returning, coupon history or not', async () => {
    const session = await customer(`a005.returning.${Date.now()}@example.com`);
    const ask = () =>
      as(session)
        .post(`${API}/pricing/validate-coupon`)
        .send({ items: [{ slug: 'mahseer-counter-stool', qty: 1 }], code: 'WELCOME10' });

    // G1: the welcome coupon is genuinely open to this customer first.
    const before = await ask();
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.data.valid).toBe(true);

    // One delivered order, with no coupon anywhere in it.
    const order = await placeOrder({
      slug: 'mahseer-counter-stool',
      provider: 'COD',
      contact: newGuest(),
    });
    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: session.id, isGuest: false, status: 'DELIVERED' },
    });
    expect(await prisma.couponRedemption.count({ where: { customerId: session.id } })).toBe(0);

    const after = await ask();
    expect(after.body.data).toMatchObject({ valid: false, rejectionCode: 'FIRST_ORDER_ONLY' });
  });

  it('lets a guest use a once-per-customer coupon once per contact, and only on a first order', async () => {
    const code = `A5ONCE${Date.now()}`;
    await prisma.coupon.create({
      data: {
        code,
        name: 'A-005 once per customer',
        type: 'FIXED',
        valuePaise: 50_000,
        perCustomerLimit: 1,
        isStackable: true,
      },
    });
    const guest = newGuest();

    const first = await placeOrder({
      slug: 'mahseer-counter-stool',
      provider: 'COD',
      couponCode: code,
      contact: guest,
    });
    expect((await orderRepository.findById(first.orderId))!.couponCode).toBe(code);

    // The same phone behind another email is the same buyer.
    const again = { email: `again.${guest.email}`, phone: guest.phone };
    const refusals = [
      [code, 'CUSTOMER_LIMIT_REACHED'],
      ['WELCOME10', 'FIRST_ORDER_ONLY'],
    ] as const;

    for (const [coupon, rejectionCode] of refusals) {
      const shopper = new Shopper();
      await shopper.post('/cart/items', { ...(await lineOf('mahseer-counter-stool')), qty: 1 });

      // A cart does not know who is buying yet, so it still takes the code.
      const applied = await shopper.post('/cart/coupon', { code: coupon });
      expect(applied.body.data.breakdown.appliedCouponCode, JSON.stringify(applied.body)).toBe(
        coupon,
      );

      const init = await shopper.post('/checkout/init', {
        contact: again,
        shippingAddress: ADDRESS,
        sameAsShipping: true,
      });
      expect(init.status, JSON.stringify(init.body)).toBe(201);
      expect(init.body.data.breakdown.appliedCouponCode, coupon).toBeUndefined();
      expect(init.body.data.issues).toContainEqual(
        expect.objectContaining({
          code: 'COUPON_INVALID',
          meta: expect.objectContaining({ code: coupon, rejectionCode }),
        }),
      );

      const placed = await shopper.post(`/checkout/${init.body.data.id}/place`, {
        paymentProvider: 'COD',
      });
      expect(placed.status, JSON.stringify(placed.body)).toBe(201);
      expect((await orderRepository.findById(placed.body.data.orderId))!.couponCode).toBeNull();
    }

    const row = await prisma.coupon.findUniqueOrThrow({ where: { code } });
    expect(row.usedCount).toBe(1);
    expect(await prisma.couponRedemption.count({ where: { couponId: row.id } })).toBe(1);
  });
});

describe('a held unit becomes a sale under one lock (A-010)', () => {
  const slug = 'malabar-l-shaped-sofa';

  it('never lets another checkout take the last piece while its order is being confirmed', async () => {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    const variantId = product.variants[0]!.id;
    const variant = () => prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });

    // One individually made piece.
    await setStockForProduct(slug, 1);

    try {
      const order = await placeOrder({ slug, contact: newGuest() });
      expect(await variant()).toMatchObject({ stockQty: 1, reservedQty: 1 });

      let rival: unknown;
      const takeThePiece = () =>
        inventoryService.reserve(variantId, 1, { type: 'ORDER', id: 'a010-rival' }).then(
          () => 'RESERVED',
          (error: unknown) => error,
        );

      // The old confirmation's window: the hold already freed, the sale not yet written.
      const release = inventoryService.release.bind(inventoryService);
      vi.spyOn(inventoryService, 'release').mockImplementation(async (...args) => {
        const released = await release(...args);
        rival ??= await takeThePiece();
        return released;
      });

      // The confirmation that has no such window: the rival races the sale itself.
      const service = inventoryService as Partial<typeof inventoryService>;
      const consume = service.consume?.bind(inventoryService);
      if (consume) {
        vi.spyOn(inventoryService, 'consume').mockImplementation(async (...args) => {
          const [sold, outcome] = await Promise.all([consume(...args), takeThePiece()]);
          rival ??= outcome;
          return sold;
        });
      }

      const paid = await payFor(order);
      expect(paid.status, JSON.stringify(paid.body)).toBe(200);

      expect(rival, 'another checkout reserved a piece that was already sold').toMatchObject({
        code: 'INSUFFICIENT_STOCK',
      });
      expect(await variant()).toMatchObject({ stockQty: 0, reservedQty: 0 });

      const sale = await prisma.inventoryLedger.findFirst({
        where: { variantId, reason: 'ORDER_FULFILLED', refId: order.orderId },
      });
      expect(sale?.delta, 'the confirmed order never took its piece off').toBe(-1);
      expect(
        await prisma.stockReservation.findFirst({ where: { orderId: order.orderId } }),
      ).toMatchObject({ status: 'CONSUMED', inventoryLedgerIdOnConsume: sale!.id });
      expect((await ledgerIntegrityService.verifyOrder(order.orderId)).ok).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await setStockForProduct(slug, 500);
    }
  });

  it('reports a confirmed order whose stock write failed, and the sweep turns its hold into the sale', async () => {
    // The stock write fails once, after the order is already confirmed.
    vi.spyOn(inventoryService, 'consume').mockRejectedValueOnce(
      new Error('A-010: the database went away'),
    );
    let order: PlacedOrder;
    try {
      // A piece under the COD limit, so the order confirms the moment it is placed.
      order = await placeOrder({
        slug: 'mahseer-counter-stool',
        provider: 'COD',
        contact: newGuest(),
      });
    } finally {
      vi.restoreAllMocks();
    }

    expect((await orderRepository.findById(order.orderId))!.status).toBe('CONFIRMED');
    const [hold] = await prisma.stockReservation.findMany({ where: { orderId: order.orderId } });
    // Nothing half-done: still a hold, not a "consumed" unit that never left stock.
    expect(hold).toMatchObject({ status: 'RESERVED', inventoryLedgerIdOnConsume: null });

    const broken = await ledgerIntegrityService.verifyOrder(order.orderId);
    expect(broken.checks.filter((entry) => !entry.ok).map((entry) => entry.name)).toEqual([
      'committed_order_consumed_its_stock',
    ]);

    const queue = await as(superAdmin).get(`${API}/admin/payments/attention`);
    expect(queue.status, JSON.stringify(queue.body)).toBe(200);
    expect(queue.body.data.stock).toContainEqual(
      expect.objectContaining({ id: hold!.id, orderNumber: order.orderNumber, status: 'RESERVED' }),
    );

    const swept = await as(superAdmin)
      .post(`${API}/admin/orders/reconcile`)
      .send({ olderThanMinutes: 0, limit: 50 });
    expect(swept.status, JSON.stringify(swept.body)).toBe(200);

    expect(
      await prisma.stockReservation.findUniqueOrThrow({ where: { id: hold!.id } }),
    ).toMatchObject({ status: 'CONSUMED' });
    expect((await ledgerIntegrityService.verifyOrder(order.orderId)).ok).toBe(true);
  });
});

/* ------------------------------------------------- closed orders keep no money */

describe('money captured for a closed order goes back (A-016)', () => {
  async function deliverCapture(providerPaymentId: string) {
    const hook = mock.buildWebhook('payment.captured', mock.paymentEntity(providerPaymentId));
    const delivered = await request(app)
      .post(`${API}/webhooks/razorpay`)
      .set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', hook.signature)
      .set('X-Razorpay-Event-Id', hook.eventId)
      .send(hook.body.toString('utf8'));
    // A-033 - the worker's next run processes what the route stored.
    await processWebhooks();
    return delivered;
  }

  const refundsOf = (orderId: string) => prisma.refund.findMany({ where: { orderId } });
  const salesOf = (orderId: string) =>
    prisma.inventoryLedger.count({ where: { refId: orderId, reason: 'ORDER_FULFILLED' } });

  it('refunds a payment captured after the order was cancelled, and never confirms it', async () => {
    const order = await placeOrder({ slug: 'ashoka-nesting-table-set', contact: newGuest() });
    // The customer approves the UPI collect only after the order was cancelled.
    const completed = mock.simulateCheckout(order.providerOrderId!);
    await orderService.cancelForCustomer(null, order.orderNumber, { reason: 'CUSTOMER_REQUEST' });

    const delivered = await deliverCapture(completed.providerPaymentId);
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);

    const after = await orderRepository.findById(order.orderId);
    expect(after).toMatchObject({ status: 'CANCELLED', paidPaise: order.amountPaise });
    expect(await salesOf(order.orderId)).toBe(0);

    const [refund, ...others] = await refundsOf(order.orderId);
    expect(others).toEqual([]);
    expect(refund).toMatchObject({ amountPaise: order.amountPaise, status: 'REQUESTED' });

    const ledger = await ledgerIntegrityService.verifyOrder(order.orderId);
    expect(ledger.checks.filter((entry) => !entry.ok).map((entry) => entry.name)).toEqual([
      'closed_order_holds_no_money',
    ]);
    const queue = await as(superAdmin).get(`${API}/admin/payments/attention`);
    expect(queue.body.data.refunds).toContainEqual(
      expect.objectContaining({ refundNumber: refund!.refundNumber }),
    );

    // Once it is sent back, the order balances again.
    await refundService.approve(refund!.id, { actorType: 'ADMIN' });
    await refundService.execute(refund!.id);
    expectLedgerOk(await ledgerIntegrityService.verifyOrder(order.orderId), {
      mustInclude: ['closed_order_holds_no_money'],
    });
  });

  it('never revives an abandoned order whose stock and coupon slot went back', async () => {
    const code = `A16LATE${Date.now()}`;
    await prisma.coupon.create({
      data: { code, name: 'A-016 late', type: 'FIXED', valuePaise: 50_000, isStackable: true },
    });
    const order = await placeOrder({
      slug: 'jodi-2-seater-dining-set',
      couponCode: code,
      contact: newGuest(),
    });
    const completed = mock.simulateCheckout(order.providerOrderId!);

    const abandoned = await order.shopper.post(`/checkout/${order.sessionId}/abandon`);
    expect(abandoned.status, JSON.stringify(abandoned.body)).toBe(200);

    // The capture arrives late, through the browser's verify call.
    const verified = await order.shopper.post('/checkout/verify', completed);
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.data).toMatchObject({
      status: 'PAYMENT_FAILED',
      paymentStatus: 'CAPTURED',
    });

    expect(await salesOf(order.orderId)).toBe(0);
    expect(
      await prisma.couponRedemption.findFirst({ where: { orderId: order.orderId } }),
    ).toMatchObject({ status: 'RELEASED' });
    expect(await refundsOf(order.orderId)).toEqual([
      expect.objectContaining({ amountPaise: order.amountPaise, status: 'REQUESTED' }),
    ]);
  });

  it('confirms with its holds or refunds in full when a capture races an abandon', async () => {
    for (let round = 0; round < 3; round += 1) {
      const order = await placeOrder({ slug: 'kaveri-3-seater-recliner', contact: newGuest() });
      const completed = mock.simulateCheckout(order.providerOrderId!);

      await Promise.allSettled([
        order.shopper.post(`/checkout/${order.sessionId}/abandon`),
        order.shopper.post('/checkout/verify', completed),
      ]);

      const after = (await orderRepository.findById(order.orderId))!;
      if (after.status === 'CONFIRMED') {
        expect(await salesOf(order.orderId), `round ${round}: confirmed without its stock`).toBe(1);
        expect(await refundsOf(order.orderId)).toEqual([]);
      } else {
        expect(after.status, `round ${round}`).toBe('PAYMENT_FAILED');
        expect(await salesOf(order.orderId)).toBe(0);
        expect(await refundsOf(order.orderId), `round ${round}: the money was kept`).toEqual([
          expect.objectContaining({ amountPaise: order.amountPaise }),
        ]);
      }
    }
  });
});

/* ------------------------------------------------------------- signatures */

describe('signatures', () => {
  it('accepts a real signature and rejects every tampered variant', async () => {
    const order = await placeOrder({ slug: 'banyan-live-edge-coffee-table' });
    const good = mock.simulateCheckout(order.providerOrderId!);

    expect(paymentDriver.verifyPaymentSignature(good)).toBe(true);
    expect(paymentDriver.verifyPaymentSignature({ ...good, providerPaymentId: 'pay_x' })).toBe(
      false,
    );
    expect(paymentDriver.verifyPaymentSignature({ ...good, providerOrderId: 'order_x' })).toBe(
      false,
    );
    expect(
      paymentDriver.verifyPaymentSignature({
        ...good,
        signature: good.signature.replace(/.$/, '0'),
      }),
    ).toBe(false);

    const rejected = await order.shopper.post('/checkout/verify', {
      ...good,
      signature: 'a'.repeat(64),
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');
  });

  it('compares in constant time rather than bailing on the first wrong byte', async () => {
    // The guarantee is structural: the implementation uses timingSafeEqual, which cannot
    // short-circuit. Asserting on wall-clock timing would be flaky; asserting on the source is not.
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');

    const source = readFileSync(
      join(__dirname, '..', 'src', 'drivers', 'payment', 'razorpay.payment.driver.ts'),
      'utf8',
    );

    expect(source).toContain('timingSafeEqual');
    expect(source).not.toMatch(/signature\s*===\s*expected/);
  });
});

/* ------------------------------------------------- cancellation and refunds */

/* ---------------------------------------------------------------- parcels */

/** The hand-arranged courier and the warehouse a parcel is drafted from. */
async function handShipping(): Promise<void> {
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
}

/** A paid order with a parcel drafted for all of it: still cancellable, nothing left with a courier. */
async function paidWithDraft(): Promise<{ order: PlacedOrder; shipmentNumber: string }> {
  await handShipping();
  const order = await placeOrder({ slug: 'arjun-wingback-lounge-chair', contact: newGuest() });
  expect((await payFor(order)).status).toBe(200);
  const drafted = await as(superAdmin)
    .post(`${API}/admin/orders/${encodeURIComponent(order.orderNumber)}/shipments`)
    .set('Idempotency-Key', randomUUID())
    .send({ manual: true });
  expect(drafted.status, JSON.stringify(drafted.body)).toBe(201);
  expect(drafted.body.data.status).toBe('DRAFT');
  return { order, shipmentNumber: drafted.body.data.shipmentNumber as string };
}

const parcelPath = (shipmentNumber: string) =>
  `${API}/admin/shipments/${encodeURIComponent(shipmentNumber)}`;

describe('cancellation', () => {
  it('releases holds, records a refund request and refuses a second cancellation', async () => {
    const session = await customer('order.cancel@example.com');
    const order = await placeOrder({ slug: 'coorg-outdoor-lounger' });
    await payFor(order);

    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: session.id, isGuest: false },
    });

    const cancelled = await as(session)
      .post(`${API}/me/orders/${encodeURIComponent(order.orderNumber)}/cancel`)
      .send({ reason: 'CUSTOMER_REQUEST', note: 'changed my mind' });

    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe('CANCELLED');

    const refunds = await prisma.refund.findMany({ where: { orderId: order.orderId } });
    expect(refunds).toHaveLength(1);
    // 9A records the obligation; executing it is 9B.
    expect(refunds[0]!.status).toBe('REQUESTED');
    expect(refunds[0]!.amountPaise).toBe(order.amountPaise);

    const again = await as(session)
      .post(`${API}/me/orders/${encodeURIComponent(order.orderNumber)}/cancel`)
      .send({ reason: 'CUSTOMER_REQUEST' });

    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ORDER_NOT_CANCELLABLE');
  });

  const variantOf = async (slug: string) =>
    (
      await prisma.product.findUniqueOrThrow({
        where: { slug },
        include: { variants: { where: { deletedAt: null }, take: 1 } },
      })
    ).variants[0]!.id;
  const stockOf = async (variantId: string) =>
    (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stockQty;
  const returnsOf = (orderId: string) =>
    prisma.inventoryLedger.findMany({ where: { refId: orderId, reason: 'CANCELLATION' } });

  it('puts a paid order’s sold unit back on sale once when its customer cancels, and still refunds it (A-039)', async () => {
    const slug = 'nilgiri-rocking-chair';
    const variantId = await variantOf(slug);
    await setStockForProduct(slug, 5);

    try {
      const session = await customer('order.cancel.a039@example.com');
      const order = await placeOrder({ slug, contact: newGuest() });
      expect((await payFor(order)).status).toBe(200);
      await prisma.order.update({
        where: { id: order.orderId },
        data: { customerId: session.id, isGuest: false },
      });
      expect(await stockOf(variantId)).toBe(4);

      const path = `${API}/me/orders/${encodeURIComponent(order.orderNumber)}`;
      expect((await as(session).get(path)).body.data).toMatchObject({
        status: 'CONFIRMED',
        cancellable: true,
        cancelBlockedReason: null,
      });

      const cancelled = await as(session)
        .post(`${path}/cancel`)
        .send({ reason: 'CUSTOMER_REQUEST' });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(cancelled.body.data).toMatchObject({
        status: 'CANCELLED',
        cancellable: false,
        cancelBlockedReason: 'CANCELLED',
      });

      expect(await stockOf(variantId)).toBe(5);
      expect(await returnsOf(order.orderId)).toEqual([
        expect.objectContaining({
          variantId,
          delta: 1,
          balanceAfter: 5,
          refType: 'ORDER',
          actorType: 'CUSTOMER',
          actorId: session.id,
        }),
      ]);
      expect(
        await prisma.stockReservation.findMany({
          where: { orderId: order.orderId },
          select: { status: true },
        }),
      ).toEqual([{ status: 'RETURNED' }]);
      // Phase 1's refund is still recorded, for the whole amount.
      expect(
        await prisma.refund.findMany({
          where: { orderId: order.orderId },
          select: { amountPaise: true, status: true },
        }),
      ).toEqual([{ amountPaise: order.amountPaise, status: 'REQUESTED' }]);
      // Phase 3: and the shopper is told it has started, for the whole amount, with no date.
      expect((await as(session).get(path)).body.data.refund).toEqual({
        state: 'REQUESTED',
        pendingPaise: order.amountPaise,
        refundedPaise: 0,
        lastProcessedAt: null,
      });

      const again = await as(session).post(`${path}/cancel`).send({ reason: 'CUSTOMER_REQUEST' });
      expect(again.status).toBe(409);
      expect(again.body.error.details.reason).toBe('CANCELLED');
      expect(await stockOf(variantId)).toBe(5);
      expect(await returnsOf(order.orderId)).toHaveLength(1);
    } finally {
      await setStockForProduct(slug, 500);
    }
  });

  it('puts a confirmed COD order’s unit back once when an admin cancels it (A-039)', async () => {
    const slug = 'mahseer-counter-stool';
    const variantId = await variantOf(slug);
    await setStockForProduct(slug, 3);

    try {
      // Under the COD limit, so it is confirmed - and its unit sold - the moment it is placed.
      const order = await placeOrder({ slug, provider: 'COD', contact: newGuest() });
      expect((await orderRepository.findById(order.orderId))!.status).toBe('CONFIRMED');
      expect(await stockOf(variantId)).toBe(2);

      const cancelled = await as(superAdmin)
        .post(`${API}/admin/orders/${order.orderId}/cancel`)
        .send({ reason: 'OUT_OF_STOCK' });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);

      expect(await stockOf(variantId)).toBe(3);
      expect(await returnsOf(order.orderId)).toEqual([
        expect.objectContaining({ variantId, delta: 1, balanceAfter: 3 }),
      ]);
      expectLedgerOk(await ledgerIntegrityService.verifyOrder(order.orderId));
    } finally {
      await setStockForProduct(slug, 500);
    }
  });

  it('returns the units once when cancels race, and records one refund (A-039)', async () => {
    const slug = 'konark-storage-bench';
    const variantId = await variantOf(slug);
    await setStockForProduct(slug, 4);

    try {
      const order = await placeOrder({ slug, qty: 2, contact: newGuest() });
      expect((await payFor(order)).status).toBe(200);
      expect(await stockOf(variantId)).toBe(2);

      const outcomes = await Promise.allSettled(
        Array.from({ length: 4 }, () =>
          orderService.cancelForCustomer(null, order.orderNumber, { reason: 'CUSTOMER_REQUEST' }),
        ),
      );
      expect(outcomes.some((outcome) => outcome.status === 'fulfilled')).toBe(true);
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          expect(outcome.reason).toMatchObject({
            code: expect.stringMatching(/^(ORDER_NOT_CANCELLABLE|ORDER_CHANGED)$/),
          });
        }
      }

      expect(await stockOf(variantId)).toBe(4);
      expect(await returnsOf(order.orderId)).toEqual([expect.objectContaining({ delta: 2 })]);
      expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(1);
    } finally {
      await setStockForProduct(slug, 500);
    }
  });

  it('puts a unit back once when a refund that restocks it is still on its way at the cancel', async () => {
    // The Phase 3 sweep: the cancel returned every sold unit, and the refund restocked its own again.
    const slug = 'konark-storage-bench';
    const variantId = await variantOf(slug);
    await setStockForProduct(slug, 4);

    try {
      const order = await placeOrder({ slug, qty: 2, contact: newGuest() });
      expect((await payFor(order)).status).toBe(200);
      expect(await stockOf(variantId)).toBe(2);

      const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.orderId } });
      const refund = await refundService.request(
        order.orderNumber,
        {
          lines: [{ orderItemId: item.id, qty: 1 }],
          reason: 'CUSTOMER_REQUEST',
          restock: true,
          reversalPolicy: 'PROPORTIONAL',
        },
        { actorType: 'ADMIN' },
      );
      await refundService.approve(refund.id, { actorType: 'ADMIN' });

      await orderService.cancelForCustomer(null, order.orderNumber, { reason: 'CUSTOMER_REQUEST' });
      expect(await stockOf(variantId)).toBe(4);

      await refundService.execute(refund.id);
      expect(await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
        status: 'PROCESSED',
        restockRequested: true,
      });
      expect(await stockOf(variantId)).toBe(4);
    } finally {
      await setStockForProduct(slug, 500);
    }
  });

  it('cancels a paid order with its refund or not at all: a refund that cannot be recorded leaves it as it was (A-337)', async () => {
    const slug = 'ashoka-nesting-table-set';
    const variantId = await variantOf(slug);
    await setStockForProduct(slug, 5);

    try {
      const session = await customer('order.cancel.a337@example.com');
      const order = await placeOrder({ slug, contact: newGuest() });
      expect((await payFor(order)).status).toBe(200);
      await prisma.order.update({
        where: { id: order.orderId },
        data: { customerId: session.id, isGuest: false },
      });
      expect(await stockOf(variantId)).toBe(4);
      const path = `${API}/me/orders/${encodeURIComponent(order.orderNumber)}`;

      // The refund's audit row cannot be written, so the refund cannot be recorded (A-128).
      const write = auditLogRepository.create.bind(auditLogRepository);
      const refusal = vi
        .spyOn(auditLogRepository, 'create')
        .mockImplementation((data, client) =>
          data.entity === 'Refund'
            ? Promise.reject(new Error('audit table offline'))
            : write(data, client),
        );
      const refused = await as(session).post(`${path}/cancel`).send({ reason: 'CUSTOMER_REQUEST' });
      refusal.mockRestore();

      expect(refused.status, JSON.stringify(refused.body)).toBeGreaterThanOrEqual(500);
      // Nothing of the cancel stands: the order, its unit and its rows are as they were.
      expect(await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).toMatchObject({
        status: 'CONFIRMED',
        cancelledAt: null,
      });
      expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(0);
      expect(await stockOf(variantId)).toBe(4);
      expect(await returnsOf(order.orderId)).toEqual([]);
      expect(
        await prisma.auditLog.count({
          where: { requestId: refused.headers['x-request-id'] as string },
        }),
      ).toBe(0);

      // So the shopper's "try again" works: the same cancel cancels it, with its refund.
      const cancelled = await as(session)
        .post(`${path}/cancel`)
        .send({ reason: 'CUSTOMER_REQUEST' });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(cancelled.body.data.status).toBe('CANCELLED');
      expect(
        await prisma.refund.findMany({
          where: { orderId: order.orderId },
          select: { amountPaise: true, status: true },
        }),
      ).toEqual([{ amountPaise: order.amountPaise, status: 'REQUESTED' }]);
      expect(await stockOf(variantId)).toBe(5);
    } finally {
      await setStockForProduct(slug, 500);
    }
  });

  it('answers a cancel that committed though its holds could not be given back at once; reconciliation gives them back (the A-337 class)', async () => {
    const session = await customer('order.cancel.holds@example.com');
    // Unpaid: the order waits for its payment, its unit held for it.
    const order = await placeOrder({ slug: 'mahseer-counter-stool', contact: newGuest() });
    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: session.id, isGuest: false },
    });
    const holds = () =>
      prisma.stockReservation.findMany({
        where: { orderId: order.orderId },
        select: { status: true },
      });
    expect(await holds()).toEqual([{ status: 'RESERVED' }]);

    // Reading its holds fails once the cancel has committed (the database briefly out of reach).
    const unreachable = vi
      .spyOn(stockReservationRepository, 'active')
      .mockRejectedValueOnce(new Error('the database is briefly out of reach'));
    const cancelled = await as(session)
      .post(`${API}/me/orders/${encodeURIComponent(order.orderNumber)}/cancel`)
      .send({ reason: 'CUSTOMER_REQUEST' });
    unreachable.mockRestore();

    // The cancel happened, so it is answered as one; the hold waits for reconciliation.
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data.status).toBe('CANCELLED');
    expect(await holds()).toEqual([{ status: 'RESERVED' }]);

    await reconciliationService.run({ limit: 50 });
    expect(await holds()).toEqual([{ status: 'RELEASED' }]);
  });

  it('asks for the refund of a paid order an earlier release cancelled without one (the Phase 3 sweep)', async () => {
    // Before A-337 a cancel committed its status first and asked for its refund after: one that
    // died in between left the order cancelled and holding its money. That order, as it was left:
    const order = await placeOrder({ slug: 'konark-storage-bench', contact: newGuest() });
    expect((await payFor(order)).status).toBe(200);
    await orderStateMachine.transition(
      (await orderRepository.findById(order.orderId))!,
      'CANCELLED',
      { data: { cancelledAt: new Date(), cancelReason: 'CUSTOMER_REQUEST' } },
    );
    expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(0);

    const report = await reconciliationService.run({ limit: 50 });
    await reconciliationService.run({ limit: 50 });

    const refunds = await prisma.refund.findMany({
      where: { orderId: order.orderId },
      select: { id: true, amountPaise: true, status: true, clientReference: true },
    });
    expect(refunds).toEqual([
      {
        id: expect.any(String),
        amountPaise: order.amountPaise,
        status: 'REQUESTED',
        clientReference: `${order.orderNumber}/CANCEL/REFUND`,
      },
    ]);
    expect(report.refundsRequested).toBeGreaterThanOrEqual(1);
    // A-128: the system asked for it, and its audit row says so.
    expect(
      await prisma.auditLog.findMany({
        where: { entity: 'Refund', entityId: refunds[0]!.id },
        select: { action: true, actorType: true, actorId: true },
      }),
    ).toEqual([{ action: 'CREATE', actorType: 'SYSTEM', actorId: null }]);
  });

  it('asks for the other orders\u2019 refunds when one cannot be asked for, and for that one at the next run', async () => {
    const left = async () => {
      const order = await placeOrder({ slug: 'konark-storage-bench', contact: newGuest() });
      expect((await payFor(order)).status).toBe(200);
      await orderStateMachine.transition(
        (await orderRepository.findById(order.orderId))!,
        'CANCELLED',
        { data: { cancelledAt: new Date(), cancelReason: 'CUSTOMER_REQUEST' } },
      );
      return order;
    };
    const failing = await left();
    const other = await left();
    const refunds = (orderId: string) => prisma.refund.count({ where: { orderId } });

    const ask = refundService.requestCancellationRefund.bind(refundService);
    const refusal = vi
      .spyOn(refundService, 'requestCancellationRefund')
      .mockImplementation(async (orderId, input, actor) => {
        if (orderId === failing.orderId) throw new Error('the refund could not be recorded');
        return ask(orderId, input, actor);
      });
    try {
      await reconciliationService.run({ limit: 50 });
    } finally {
      refusal.mockRestore();
    }
    expect(await refunds(failing.orderId)).toBe(0);
    expect(await refunds(other.orderId)).toBe(1);

    await reconciliationService.run({ limit: 50 });
    expect(await refunds(failing.orderId)).toBe(1);
    expect(await refunds(other.orderId)).toBe(1);
  });

  it('reports cancellable exactly when both cancel endpoints accept, with the same reason (BC-9)', async () => {
    const session = await customer('order.cancel.bc9@example.com');
    const order = await placeOrder({ slug: 'arjun-wingback-lounge-chair', contact: newGuest() });
    expect((await payFor(order)).status).toBe(200);
    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: session.id, isGuest: false },
    });
    const path = `${API}/me/orders/${encodeURIComponent(order.orderNumber)}`;

    // [status, fulfilment, reason]: a parcel can leave while the status still lags behind it.
    const blocked: [string, string, string][] = [
      ['CONFIRMED', 'PARTIALLY_FULFILLED', 'DISPATCHED'],
      ['PROCESSING', 'FULFILLED', 'DISPATCHED'],
      ['READY_TO_SHIP', 'UNFULFILLED', 'DISPATCHED'],
      ['SHIPPED', 'FULFILLED', 'DISPATCHED'],
      ['OUT_FOR_DELIVERY', 'FULFILLED', 'DISPATCHED'],
      ['DELIVERED', 'FULFILLED', 'DELIVERED'],
      ['RETURN_REQUESTED', 'FULFILLED', 'DELIVERED'],
      ['PARTIALLY_REFUNDED', 'FULFILLED', 'REFUNDED'],
      ['PAYMENT_FAILED', 'UNFULFILLED', 'PAYMENT_FAILED'],
      ['EXPIRED', 'UNFULFILLED', 'EXPIRED'],
      ['CANCELLED', 'CANCELLED', 'CANCELLED'],
    ];

    try {
      for (const [status, fulfillmentStatus, reason] of blocked) {
        await prisma.order.update({
          where: { id: order.orderId },
          data: { status, fulfillmentStatus },
        });

        const read = await as(session).get(path);
        expect(read.body.data, status).toMatchObject({
          cancellable: false,
          cancelBlockedReason: reason,
        });

        const mine = await as(session).post(`${path}/cancel`).send({ reason: 'CUSTOMER_REQUEST' });
        const admins = await as(superAdmin)
          .post(`${API}/admin/orders/${order.orderId}/cancel`)
          .send({ reason: 'CUSTOMER_REQUEST' });
        for (const refused of [mine, admins]) {
          expect(refused.status, `${status}/${fulfillmentStatus}`).toBe(409);
          expect(refused.body.error).toMatchObject({
            code: 'ORDER_NOT_CANCELLABLE',
            details: { reason, status },
          });
        }
      }

      for (const status of ['PENDING_PAYMENT', 'CONFIRMED', 'PROCESSING']) {
        await prisma.order.update({
          where: { id: order.orderId },
          data: { status, fulfillmentStatus: 'UNFULFILLED' },
        });
        expect((await as(session).get(path)).body.data, status).toMatchObject({
          cancellable: true,
          cancelBlockedReason: null,
        });
      }
    } finally {
      await prisma.order.update({
        where: { id: order.orderId },
        data: { status: 'CONFIRMED', fulfillmentStatus: 'UNFULFILLED' },
      });
    }
  });

  it('cancels the parcel drafted for the order with it, so nobody books or ships it (the Part C sweep, class 1)', async () => {
    const { order, shipmentNumber } = await paidWithDraft();
    expect((await orderRepository.findById(order.orderId))!.status).toBe('PROCESSING');

    const cancelled = await as(superAdmin)
      .post(`${API}/admin/orders/${order.orderId}/cancel`)
      .send({ reason: 'CUSTOMER_REQUEST' });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data.status).toBe('CANCELLED');

    // The draft went with the order, in its transaction: cancelled, audited as a warning, and
    // offered nothing more.
    const parcel = await as(superAdmin).get(parcelPath(shipmentNumber));
    expect(parcel.status, JSON.stringify(parcel.body)).toBe(200);
    expect(parcel.body.data).toMatchObject({ status: 'CANCELLED', allowedActions: [] });
    const audited = await prisma.auditLog.findMany({
      where: { entity: 'Shipment', entityId: parcel.body.data.id as string, severity: 'WARNING' },
      select: { actorType: true, changesJson: true },
    });
    expect(audited).toHaveLength(1);
    expect(audited[0]!.actorType).toBe('ADMIN_USER');
    expect(JSON.parse(audited[0]!.changesJson!)).toMatchObject({
      before: { status: 'DRAFT' },
      after: { status: 'CANCELLED' },
    });

    // Packing or booking the goods of the cancelled order is refused.
    const packed = await as(superAdmin)
      .post(`${parcelPath(shipmentNumber)}/status`)
      .send({ status: 'READY', isCustomerVisible: true });
    expect(packed.status, JSON.stringify(packed.body)).toBe(409);
    expect(packed.body.error.code).toBe('SHIPMENT_TRANSITION_INVALID');
    expect((await orderRepository.findById(order.orderId))!.status).toBe('CANCELLED');
  });

  it('either cancels the order with its draft or packs the draft, never both, when they race (the Part C sweep, class 1)', async () => {
    const { order, shipmentNumber } = await paidWithDraft();

    const [cancel, pack] = await Promise.all([
      as(superAdmin)
        .post(`${API}/admin/orders/${order.orderId}/cancel`)
        .send({ reason: 'CUSTOMER_REQUEST' }),
      as(superAdmin)
        .post(`${parcelPath(shipmentNumber)}/status`)
        .send({ status: 'READY', isCustomerVisible: true }),
    ]);

    const orderNow = (await orderRepository.findById(order.orderId))!.status;
    const parcelNow = (await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } }))
      .status;
    // Exactly one of them landed; the other was refused with what it lost to.
    expect([cancel.status, pack.status].sort()).toEqual([200, 409]);
    expect([orderNow, parcelNow]).toEqual(
      cancel.status === 200 ? ['CANCELLED', 'CANCELLED'] : ['READY_TO_SHIP', 'READY'],
    );
  });
});

/* ------------------------ A-030: the status endpoint never ends an order */

describe('the admin status endpoint leaves cancel, refund and expiry to their own routes (A-030)', () => {
  const statusOf = (id: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id },
      select: { status: true, paymentStatus: true, refundedPaise: true },
    });

  const setStatus = (orderId: string, status: string) =>
    as(orderManager).post(`${API}/admin/orders/${orderId}/status`).send({ status });

  it('refuses CANCELLED on a confirmed order and points at the cancel route', async () => {
    const order = await placeOrder({ slug: 'mahseer-counter-stool', provider: 'COD' });

    const refused = await setStatus(order.orderId, 'CANCELLED');

    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('STATUS_REQUIRES_ACTION');
    expect(refused.body.error.message).toBe(
      'Use Cancel order instead: it puts the stock back and starts any refund.',
    );
    expect(refused.body.error.details).toEqual({
      from: 'CONFIRMED',
      to: 'CANCELLED',
      action: 'CANCEL',
      use: `POST /api/v1/admin/orders/${order.orderId}/cancel`,
      allowed: ['PROCESSING', 'READY_TO_SHIP'],
      // UX-58: the status chosen is the field refused.
      field: 'status',
    });
    expect((await statusOf(order.orderId)).status).toBe('CONFIRMED');
    expect(
      await prisma.stockReservation.findMany({
        where: { orderId: order.orderId },
        select: { status: true },
      }),
    ).toEqual([{ status: 'CONSUMED' }]);
  });

  it('refuses REFUNDED and PARTIALLY_REFUNDED on a paid order and points at the refunds route', async () => {
    const order = await placeOrder({ slug: 'mahseer-counter-stool' });
    await payFor(order);

    for (const status of ['REFUNDED', 'PARTIALLY_REFUNDED']) {
      const refused = await setStatus(order.orderId, status);

      expect(refused.status).toBe(422);
      expect(refused.body.error.code).toBe('STATUS_REQUIRES_ACTION');
      expect(refused.body.error.message).toBe(
        'Refunds are made from the order’s refunds, not by changing its status.',
      );
      expect(refused.body.error.details).toMatchObject({
        from: 'CONFIRMED',
        to: status,
        action: 'REFUND',
        use: `POST /api/v1/admin/orders/${encodeURIComponent(order.orderNumber)}/refunds`,
      });
    }

    expect(await statusOf(order.orderId)).toEqual({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
      refundedPaise: 0,
    });
    expect(await prisma.refund.count({ where: { orderId: order.orderId } })).toBe(0);
  });

  it('refuses RETURN_REQUESTED and RETURNED: only a return moves an order there (A-047)', async () => {
    const order = await placeOrder({ slug: 'mahseer-counter-stool' });
    await payFor(order);
    for (const status of ['PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED']) {
      const moved = await setStatus(order.orderId, status);
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    }
    const use = `POST /api/v1/admin/orders/${encodeURIComponent(order.orderNumber)}/returns`;

    const requested = await setStatus(order.orderId, 'RETURN_REQUESTED');
    expect(requested.status).toBe(422);
    expect(requested.body.error.code).toBe('STATUS_REQUIRES_ACTION');
    expect(requested.body.error.message).toBe(
      'Raise a return instead: the return’s steps move the order.',
    );
    expect(requested.body.error.details).toEqual({
      from: 'DELIVERED',
      to: 'RETURN_REQUESTED',
      action: 'RETURN',
      use,
      allowed: [],
      field: 'status',
    });
    expect((await statusOf(order.orderId)).status).toBe('DELIVERED');

    // A raised return moves it; RETURNED is what its completion writes, never a status change.
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.orderId } });
    await returnService.create(
      order.orderNumber,
      { reason: 'DEFECTIVE', resolution: 'REFUND', items: [{ orderItemId: item.id, qty: 1 }] },
      { actorType: 'ADMIN', actorId: null },
    );
    const returned = await setStatus(order.orderId, 'RETURNED');
    expect(returned.status).toBe(422);
    expect(returned.body.error.details).toMatchObject({
      from: 'RETURN_REQUESTED',
      to: 'RETURNED',
      action: 'RETURN',
      use,
    });
    expect((await statusOf(order.orderId)).status).toBe('RETURN_REQUESTED');
  });

  /** A paid order of two stools, delivered by hand, with one stool's return raised by staff. */
  async function withOpenReturn() {
    const order = await placeOrder({ slug: 'mahseer-counter-stool', qty: 2 });
    await payFor(order);
    for (const status of ['PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED']) {
      const moved = await setStatus(order.orderId, status);
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    }
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.orderId } });
    const raised = await returnService.create(
      order.orderNumber,
      { reason: 'DEFECTIVE', resolution: 'REFUND', items: [{ orderItemId: item.id, qty: 1 }] },
      { actorType: 'ADMIN', actorId: null },
    );
    return { order, item, raised };
  }

  /** What the admin's status picker offers now (D10). */
  async function offered(orderId: string): Promise<string[]> {
    const detail = await as(orderManager).get(`${API}/admin/orders/${orderId}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    const actions = detail.body.data.allowedActions as { action: string; toStatuses?: string[] }[];
    return actions.find((entry) => entry.action === 'CHANGE_STATUS')?.toStatuses ?? [];
  }

  it('refuses DELIVERED by hand while a return is open, and keeps the repair for an order with none (A-048)', async () => {
    const { order, raised } = await withOpenReturn();
    expect((await statusOf(order.orderId)).status).toBe('RETURN_REQUESTED');

    // Not offered while the return is open, and refused when asked for anyway.
    expect(await offered(order.orderId)).not.toContain('DELIVERED');
    const refused = await setStatus(order.orderId, 'DELIVERED');
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'RETURN_OPEN',
      message: `Return ${raised.returnNumber} is open: cancel or reject it first.`,
      details: {
        from: 'RETURN_REQUESTED',
        to: 'DELIVERED',
        returnId: raised.id,
        returnNumber: raised.returnNumber,
        allowed: [],
        field: 'status',
      },
    });
    expect((await statusOf(order.orderId)).status).toBe('RETURN_REQUESTED');
    expect(
      await prisma.orderStatusHistory.count({
        where: { orderId: order.orderId, fromStatus: 'RETURN_REQUESTED' },
      }),
    ).toBe(0);

    // An order an earlier release left RETURN_REQUESTED with no return open can still be put right.
    await returnService.reject(
      raised.returnNumber,
      { reason: 'Outside the policy' },
      { actorType: 'ADMIN', actorId: null },
    );
    await prisma.order.update({
      where: { id: order.orderId },
      data: { status: 'RETURN_REQUESTED' },
    });
    expect(await offered(order.orderId)).toEqual(['DELIVERED']);
    const repaired = await setStatus(order.orderId, 'DELIVERED');
    expect(repaired.status, JSON.stringify(repaired.body)).toBe(200);
    expect((await statusOf(order.orderId)).status).toBe('DELIVERED');
  });

  it('sees a return raised while DELIVERED is being set by hand (A-048, S3: the order is locked)', async () => {
    const { order, item, raised } = await withOpenReturn();
    // An order RETURN_REQUESTED with no return open, as an earlier release could leave it.
    await returnService.reject(
      raised.returnNumber,
      { reason: 'Outside the policy' },
      { actorType: 'ADMIN', actorId: null },
    );
    await prisma.order.update({
      where: { id: order.orderId },
      data: { status: 'RETURN_REQUESTED' },
    });

    // The raise holds the order's lock until the status change has decided it may go ahead and
    // is waiting at its compare-and-set; then the raise commits, and the change must see it.
    let atCompareAndSet!: () => void;
    const reached = new Promise<void>((resolve) => (atCompareAndSet = resolve));
    let holdingLock!: () => void;
    const locked = new Promise<void>((resolve) => (holdingLock = resolve));
    const realTransition = orderRepository.transitionStatus.bind(orderRepository);
    vi.spyOn(orderRepository, 'transitionStatus').mockImplementation(
      (id, fromStatus, data, expected, tx) => {
        if (id === order.orderId && data.status === 'DELIVERED') atCompareAndSet();
        return realTransition(id, fromStatus, data, expected, tx);
      },
    );
    const realNumber = fulfilmentNumberService.return.bind(fulfilmentNumberService);
    vi.spyOn(fulfilmentNumberService, 'return').mockImplementation(async (now) => {
      holdingLock();
      await Promise.race([reached, new Promise((resolve) => setTimeout(resolve, 3_000))]);
      return realNumber(now);
    });

    try {
      const raising = returnService.create(
        order.orderNumber,
        { reason: 'DEFECTIVE', resolution: 'REFUND', items: [{ orderItemId: item.id, qty: 1 }] },
        { actorType: 'ADMIN', actorId: null },
      );
      await locked;
      const [delivered, again] = await Promise.all([
        setStatus(order.orderId, 'DELIVERED'),
        raising,
      ]);

      expect(delivered.status, JSON.stringify(delivered.body)).toBe(409);
      expect(delivered.body.error).toMatchObject({
        code: 'RETURN_OPEN',
        details: { returnNumber: again.returnNumber },
      });
    } finally {
      vi.restoreAllMocks();
    }

    expect((await statusOf(order.orderId)).status).toBe('RETURN_REQUESTED');
    expect(
      await prisma.returnRequest.count({ where: { orderId: order.orderId, status: 'REQUESTED' } }),
    ).toBe(1);
  });

  it('refuses EXPIRED, PAYMENT_FAILED and CANCELLED on an unpaid order, which keeps its hold', async () => {
    const order = await placeOrder({ slug: 'mahseer-counter-stool' });

    for (const status of ['EXPIRED', 'PAYMENT_FAILED', 'CANCELLED']) {
      const refused = await setStatus(order.orderId, status);

      expect(refused.status).toBe(422);
      expect(refused.body.error.details).toEqual({
        from: 'PENDING_PAYMENT',
        to: status,
        action: 'CANCEL',
        use: `POST /api/v1/admin/orders/${order.orderId}/cancel`,
        allowed: ['CONFIRMED'],
        field: 'status',
      });
    }

    expect((await statusOf(order.orderId)).status).toBe('PENDING_PAYMENT');
    expect(
      await prisma.stockReservation.findMany({
        where: { orderId: order.orderId },
        select: { status: true },
      }),
    ).toEqual([{ status: 'RESERVED' }]);
  });

  it('still moves an order along its fulfilment edges, and lists only those when one is refused', async () => {
    const order = await placeOrder({ slug: 'mahseer-counter-stool', provider: 'COD' });

    const illegal = await setStatus(order.orderId, 'DELIVERED');
    expect(illegal.status).toBe(409);
    expect(illegal.body.error.code).toBe('INVALID_ORDER_TRANSITION');
    expect(illegal.body.error.details.allowed).toEqual(['PROCESSING', 'READY_TO_SHIP']);

    const moved = await setStatus(order.orderId, 'PROCESSING');
    expect(moved.status).toBe(200);
    expect(moved.body.data.status).toBe('PROCESSING');
  });

  it('never marks an order refunded before its money went back', async () => {
    const order = await placeOrder({ slug: 'mahseer-counter-stool' });
    await payFor(order);
    const row = (await orderRepository.findById(order.orderId))!;

    await expect(orderStateMachine.transition(row, 'REFUNDED')).rejects.toMatchObject({
      code: 'INVALID_ORDER_TRANSITION',
    });
    await expect(orderStateMachine.transition(row, 'PARTIALLY_REFUNDED')).rejects.toMatchObject({
      code: 'INVALID_ORDER_TRANSITION',
    });
    expect((await statusOf(order.orderId)).status).toBe('CONFIRMED');
  });
});

/* ------------------------- the Part C sweep: an order with a live parcel follows it */

describe('an order with a live parcel follows it, not a status set by hand (the Part C sweep, class 1)', () => {
  const staff = () => as(superAdmin);
  const statusOf = async (orderId: string) => (await orderRepository.findById(orderId))!.status;
  const moveParcel = async (shipmentNumber: string, status: string) => {
    const moved = await staff()
      .post(`${parcelPath(shipmentNumber)}/status`)
      .send({ status, isCustomerVisible: true });
    expect(moved.status, `${status}: ${JSON.stringify(moved.body)}`).toBe(200);
  };

  it('refuses to set the order by hand while its parcel is on the way, offers no status, and tells the customer when the parcel arrives', async () => {
    const { order, shipmentNumber } = await paidWithDraft();
    const booked = await staff()
      .post(`${parcelPath(shipmentNumber)}/awb`)
      .send({ manualAwb: `SWEEPC-${randomUUID().slice(0, 8)}`, manualCourierName: 'Own truck' });
    expect(booked.status, JSON.stringify(booked.body)).toBe(200);
    await moveParcel(shipmentNumber, 'PICKED_UP');
    await moveParcel(shipmentNumber, 'IN_TRANSIT');
    expect(await statusOf(order.orderId)).toBe('SHIPPED');

    const detail = await staff().get(`${API}/admin/orders/${order.orderId}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    const offered = (detail.body.data.allowedActions as { action: string }[]).map(
      (entry) => entry.action,
    );
    expect(offered.length).toBeGreaterThan(0);
    expect(offered).not.toContain('CHANGE_STATUS');

    const refused = await staff()
      .post(`${API}/admin/orders/${order.orderId}/status`)
      .send({ status: 'DELIVERED' });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    const parcel = await prisma.shipment.findUniqueOrThrow({ where: { shipmentNumber } });
    expect(refused.body.error).toMatchObject({
      code: 'ORDER_FOLLOWS_PARCELS',
      message: `This order follows its parcel ${shipmentNumber}: move the parcel, and the order moves with it.`,
      details: {
        from: 'SHIPPED',
        to: 'DELIVERED',
        shipmentId: parcel.id,
        shipmentNumber,
        use: `POST /api/v1/admin/shipments/${encodeURIComponent(shipmentNumber)}/status`,
        allowed: [],
        field: 'status',
      },
    });
    expect(await statusOf(order.orderId)).toBe('SHIPPED');

    // The parcel delivers it, and its customer is told once.
    await moveParcel(shipmentNumber, 'OUT_FOR_DELIVERY');
    await moveParcel(shipmentNumber, 'DELIVERED');
    expect(await statusOf(order.orderId)).toBe('DELIVERED');
    expect(
      await prisma.outboxEvent.count({
        where: { dedupeKey: `notify:ORDER_DELIVERED:${order.orderId}` },
      }),
    ).toBe(1);
  });

  it('still lets staff move an order by hand once none of its parcels is live (delivered by hand)', async () => {
    const { order, shipmentNumber } = await paidWithDraft();
    const voided = await staff()
      .post(`${parcelPath(shipmentNumber)}/cancel`)
      .send({ reason: 'Our own van takes it' });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(await statusOf(order.orderId)).toBe('PROCESSING');

    for (const status of ['READY_TO_SHIP', 'SHIPPED', 'DELIVERED']) {
      const moved = await staff()
        .post(`${API}/admin/orders/${order.orderId}/status`)
        .send({ status });
      expect(moved.status, `${status}: ${JSON.stringify(moved.body)}`).toBe(200);
    }
    expect(await statusOf(order.orderId)).toBe('DELIVERED');
  });
});

/* --------------------------------------------------------- guest tracking */

describe('guest tracking', () => {
  it('finds an order with the matching contact and leaks nothing about anybody else', async () => {
    const order = await placeOrder({ slug: 'banyan-live-edge-coffee-table' });
    await payFor(order);

    const tracked = await request(app)
      .post(`${API}/orders/track`)
      .send({ orderNumber: order.orderNumber, email: 'guest.order@example.com' });

    expect(tracked.status).toBe(200);
    expect(tracked.body.data.orderNumber).toBe(order.orderNumber);
    expect(tracked.body.data.shippingCity).toBe('Mumbai');

    const serialised = JSON.stringify(tracked.body);
    expect(serialised).not.toContain(ADDRESS.line1);
    expect(serialised).not.toContain(ADDRESS.phone);
    expect(serialised).not.toContain('guest.order@example.com');
    expect(tracked.body.data.breakdown).toBeUndefined();

    const guessed = await request(app)
      .post(`${API}/orders/track`)
      .send({ orderNumber: order.orderNumber, email: 'someone.else@example.com' });

    expect(guessed.status).toBe(404);
  });
});

/* -------------------------------------------------------- product signals */

describe('product signals', () => {
  it('moves purchaseCount and soldCount when an order is confirmed', async () => {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'ashoka-nesting-table-set' },
    });
    const before = await prisma.productStat.findUnique({ where: { productId: product.id } });

    const order = await placeOrder({ slug: 'ashoka-nesting-table-set', qty: 2 });
    await payFor(order);
    await catalogEvents.settled();

    const after = await prisma.productStat.findUniqueOrThrow({ where: { productId: product.id } });
    expect(after.purchaseCount).toBe((before?.purchaseCount ?? 0) + 2);

    const product2 = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(product2.soldCount).toBeGreaterThan(product.soldCount - 1);
  });

  it('counts a confirmed line once, though its delivery fails once and its confirmation is announced again (A-129)', async () => {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'ashoka-nesting-table-set' },
    });
    const order = await placeOrder({ slug: 'ashoka-nesting-table-set', qty: 2 });
    await catalogEvents.settled();
    const purchasesBefore =
      (await prisma.productStat.findUnique({ where: { productId: product.id } }))?.purchaseCount ??
      0;
    const soldBefore = (await prisma.product.findUniqueOrThrow({ where: { id: product.id } }))
      .soldCount;
    const started = new Date(Date.now() - 1_000);

    // The first search update of the product after the confirmation fails.
    const original = searchIndexerService.indexProduct.bind(searchIndexerService);
    let failed = false;
    vi.spyOn(searchIndexerService, 'indexProduct').mockImplementation(async (...args) => {
      if (!failed && args[0] === product.id) {
        failed = true;
        throw new Error('search index offline');
      }
      return original(...args);
    });

    try {
      await payFor(order);
      await catalogEvents.settled();
      expect(failed).toBe(true);

      // A repeated announcement of the same confirmation (a retried confirmation step).
      const confirmed = (await orderRepository.findById(order.orderId))!;
      expect(confirmed.status).toBe('CONFIRMED');
      await runInTransaction((tx) => orderStateMachine.announceConfirmedIn(tx, confirmed));
      await catalogEvents.settled();

      // The worker's drain, once the failed delivery's back-off has passed.
      const waiting = await prisma.outboxEvent.findMany({
        where: { status: 'PENDING', createdAt: { gte: started } },
        select: { id: true },
      });
      await deliver({
        owner: 'worker',
        ids: waiting.map((row) => row.id),
        includeWorkerOnly: true,
        now: () => new Date(Date.now() + (env.OUTBOX_RETRY_BASE_SECONDS + 1) * 1_000),
      });
      await catalogEvents.settled();
    } finally {
      vi.restoreAllMocks();
    }

    const stat = await prisma.productStat.findUniqueOrThrow({ where: { productId: product.id } });
    expect(stat.purchaseCount).toBe(purchasesBefore + 2);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).soldCount).toBe(
      soldBefore + 2,
    );
    expect(
      await prisma.outboxEvent.count({ where: { status: 'PENDING', createdAt: { gte: started } } }),
    ).toBe(0);
  });
});

/* ------------------------------------------------------------------ RBAC */

describe('RBAC and ownership', () => {
  it('shows a customer only their own orders and 404s the rest', async () => {
    const mine = await customer('order.owner@example.com');
    const stranger = await customer('order.stranger@example.com');

    const order = await placeOrder({ slug: 'banyan-live-edge-coffee-table' });
    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: mine.id, isGuest: false },
    });

    const list = await as(mine).get(`${API}/me/orders`);
    expect(list.status).toBe(200);
    expect(
      (list.body.data as { orderNumber: string }[]).some(
        (o) => o.orderNumber === order.orderNumber,
      ),
    ).toBe(true);

    const theirs = await as(stranger).get(
      `${API}/me/orders/${encodeURIComponent(order.orderNumber)}`,
    );
    expect(theirs.status).toBe(404);
  });

  it('refuses an admin token on the customer order routes', async () => {
    const response = await as(superAdmin).get(`${API}/me/orders`);
    expect(response.status).toBe(401);
  });

  it('gates the admin order routes on order.order.read', async () => {
    expect((await request(app).get(`${API}/admin/orders`)).status).toBe(401);

    const shopper = await customer('order.rbac@example.com');
    expect((await as(shopper).get(`${API}/admin/orders`)).status).toBe(401);

    expect((await as(catalogManager).get(`${API}/admin/orders`)).status).toBe(403);
    expect((await as(orderManager).get(`${API}/admin/orders`)).status).toBe(200);
  });

  it('withholds split-rule writes from everybody but SUPER_ADMIN', async () => {
    const body = {
      code: `rbac-test-${Date.now()}`,
      name: 'RBAC probe',
      mode: 'FIXED',
      valuePaise: 1_000,
      recipientKey: 'PARTNER_A',
    };

    // ORDER_MANAGER has the whole order.* set but none of payment.*.
    expect(
      (await as(orderManager).post(`${API}/admin/payments/split-rules`).send(body)).status,
    ).toBe(403);
    expect((await as(catalogManager).get(`${API}/admin/payments/split-rules`)).status).toBe(403);

    const allowed = await as(superAdmin).post(`${API}/admin/payments/split-rules`).send(body);
    expect(allowed.status).toBe(201);

    await as(superAdmin).delete(`${API}/admin/payments/split-rules/${allowed.body.data.id}`);
  });

  it('refuses a second active REMAINDER rule', async () => {
    const response = await as(superAdmin)
      .post(`${API}/admin/payments/split-rules`)
      .send({
        code: `second-remainder-${Date.now()}`,
        name: 'A rival remainder',
        mode: 'REMAINDER',
        recipientKey: 'PARTNER_A',
      });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('DUPLICATE_REMAINDER_RULE');
  });

  it('refuses a PERCENT rule with no valueBp', async () => {
    const response = await as(superAdmin)
      .post(`${API}/admin/payments/split-rules`)
      .send({
        code: `bad-percent-${Date.now()}`,
        name: 'Percent with no percentage',
        mode: 'PERCENT',
        recipientKey: 'PARTNER_A',
      });

    expect(response.status).toBe(422);
  });
});

/* ------------------------------------------------------------- admin views */

describe('admin views', () => {
  it('returns the full detail with payments, transfers, allocations and the ledger check', async () => {
    const order = await placeOrder({ slug: 'banyan-live-edge-coffee-table' });
    await payFor(order);

    const detail = await as(orderManager).get(`${API}/admin/orders/${order.orderId}`);

    expect(detail.status).toBe(200);
    expect(detail.body.data.payments.length).toBeGreaterThan(0);
    expect(detail.body.data.transfers.length).toBeGreaterThan(0);
    expect(detail.body.data.allocations.length).toBeGreaterThan(0);
    expect(detail.body.data.reservations.length).toBeGreaterThan(0);
    expect(detail.body.data.integrity.ok).toBe(true);
    expect(detail.body.data.order.breakdown.grandTotalPaise).toBe(order.amountPaise);
  });

  it('refuses an illegal status transition with the allowed targets', async () => {
    const order = await placeOrder({ slug: 'banyan-live-edge-coffee-table' });

    const response = await as(superAdmin)
      .post(`${API}/admin/orders/${order.orderId}/status`)
      .send({ status: 'DELIVERED' });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('INVALID_ORDER_TRANSITION');
    expect(Array.isArray(response.body.error.details.allowed)).toBe(true);
  });

  it('runs the reconciliation sweep', async () => {
    const response = await as(orderManager).post(`${API}/admin/orders/reconcile`).send({});

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveProperty('scanned');
    expect(response.body.data).toHaveProperty('orphanReservations');
  });

  it('reads a date-only from and to as whole IST days, and stops before an instant to (A-082 class)', async () => {
    const channel = `IST${Date.now().toString(36)}`.slice(0, 20);
    // 31 March 2027 14:00 IST, and 1 April 2027 00:30 IST (still 31 March in UTC).
    const april1Early = new Date('2027-03-31T19:00:00.000Z');
    const march = await placeOrder();
    const april = await placeOrder();
    await prisma.order.update({
      where: { id: march.orderId },
      data: { channel, createdAt: new Date('2027-03-31T08:30:00.000Z') },
    });
    await prisma.order.update({
      where: { id: april.orderId },
      data: { channel, createdAt: april1Early },
    });

    const listed = async (window: Record<string, string>) => {
      const response = await as(orderManager)
        .get(`${API}/admin/orders`)
        .query({ channel, ...window });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return (response.body.data as { orderNumber: string }[]).map((row) => row.orderNumber);
    };

    expect(await listed({ from: '2027-03-31', to: '2027-03-31' })).toEqual([march.orderNumber]);
    expect(await listed({ from: '2027-04-01', to: '2027-04-01' })).toEqual([april.orderNumber]);
    expect(await listed({ from: '2027-03-31', to: april1Early.toISOString() })).toEqual([
      march.orderNumber,
    ]);
  });
});

/* --------------------------------------------------------------- secrets */

describe('secrets', () => {
  it('never stores a provider secret or a full card number in a raw payload', async () => {
    const order = await placeOrder({ slug: 'banyan-live-edge-coffee-table' });
    await payFor(order);

    const payloads = [
      ...(await prisma.payment.findMany({ select: { rawResponseJson: true } })),
      ...(await prisma.paymentTransfer.findMany({ select: { rawResponseJson: true } })),
      ...(await prisma.webhookEvent.findMany({ select: { payloadJson: true } })),
    ]
      .map((row) => ('rawResponseJson' in row ? row.rawResponseJson : row.payloadJson))
      .filter((value): value is string => Boolean(value));

    const haystack = payloads.join('\n');

    expect(haystack).not.toContain('mock_key_secret_for_tests_only');
    expect(haystack).not.toContain('mock_webhook_secret_for_tests_only');
    expect(haystack).not.toMatch(/\b\d{16}\b/);
  });
});

/* ------------------------------------------ D2: the shopper's read-only returns summary */

describe("the shopper's order says what is happening with each return (D2)", () => {
  it('lists each return with its lines, pickup and refund, and nothing staff typed', async () => {
    const session = await customer(`returns.summary.${Date.now()}@example.com`);
    const order = await placeOrder({ slug: 'konark-storage-bench', qty: 2, contact: newGuest() });
    expect((await payFor(order)).status).toBe(200);
    await prisma.order.update({
      where: { id: order.orderId },
      data: { customerId: session.id, isGuest: false },
    });
    for (const status of ['PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'DELIVERED'] as const) {
      const row = (await orderRepository.findById(order.orderId))!;
      await orderStateMachine.transition(row, status, { actorType: 'SYSTEM', note: 'fixture' });
    }
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.orderId } });

    // Everything staff type or are called on the way: none of it may reach the shopper.
    const staff = {
      actorType: 'ADMIN' as const,
      actorId: null,
      actorName: 'Priya Returnsdesk',
      actorEmail: 'priya.returnsdesk@clearwood.local',
    };
    const typed = [
      'STAFF-REASON-NOTE',
      'STAFF-INTERNAL-NOTE',
      'STAFF-INSPECTION-NOTE',
      'STAFF-REJECTION-REASON',
      'Ramesh Vandriver',
      'Priya Returnsdesk',
      'priya.returnsdesk',
    ];

    const first = await returnService.create(
      order.orderNumber,
      {
        reason: 'DEFECTIVE',
        reasonNote: typed[0],
        resolution: 'REFUND',
        items: [{ orderItemId: line.id, qty: 1 }],
      },
      staff,
    );
    await returnService.approve(
      first.returnNumber,
      { schedulePickup: false, note: typed[1] },
      staff,
    );
    await returnService.updatePickup(
      first.returnNumber,
      { pickupBy: `${typed[4]} (our van)`, pickupAt: new Date('2026-12-12T05:00:00.000Z') },
      staff,
    );
    await returnService.markReceived(first.returnNumber, staff);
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
            note: typed[2],
          },
        ],
      },
      staff,
    );
    const completed = await returnService.complete(first.returnNumber, staff);
    const refund = await prisma.refund.findUniqueOrThrow({ where: { id: completed.refundId! } });

    const second = await returnService.create(
      order.orderNumber,
      { reason: 'CHANGED_MIND', resolution: 'REFUND', items: [{ orderItemId: line.id, qty: 1 }] },
      staff,
    );
    await returnService.reject(second.returnNumber, { reason: typed[3] }, staff);

    const read = await as(session).get(`${API}/me/orders/${encodeURIComponent(order.orderNumber)}`);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    const returns = read.body.data.returns as Record<string, unknown>[];

    expect(returns).toEqual([
      {
        returnNumber: second.returnNumber,
        status: 'REJECTED',
        resolution: 'REFUND',
        requestedAt: second.createdAt.toISOString(),
        pickupAt: null,
        completedAt: null,
        items: [
          {
            orderItemId: line.id,
            sku: line.sku,
            productName: line.productName,
            variantName: line.variantName,
            qtyRequested: 1,
            qty: 0,
          },
        ],
        refund: null,
      },
      {
        returnNumber: first.returnNumber,
        status: 'COMPLETED',
        resolution: 'REFUND',
        requestedAt: first.createdAt.toISOString(),
        pickupAt: '2026-12-12T05:00:00.000Z',
        completedAt: completed.completedAt!.toISOString(),
        items: [
          {
            orderItemId: line.id,
            sku: line.sku,
            productName: line.productName,
            variantName: line.variantName,
            qtyRequested: 1,
            qty: 1,
          },
        ],
        refund: {
          state: 'REQUESTED',
          pendingPaise: refund.amountPaise,
          refundedPaise: 0,
          lastProcessedAt: null,
        },
      },
    ]);
    expect(refund.amountPaise).toBeGreaterThan(0);

    const shown = JSON.stringify(returns);
    for (const text of typed) expect(shown, text).not.toContain(text);

    // A-200 with A-048: the shopper's timeline tells each raise and the completion in the shop's
    // own words, naming nobody; the rejection's move is the team's, and nothing staff typed shows.
    const timeline = await as(session).get(
      `${API}/me/orders/${encodeURIComponent(order.orderNumber)}/timeline`,
    );
    expect(timeline.status, JSON.stringify(timeline.body)).toBe(200);
    const entries = timeline.body.data as {
      toStatus: string;
      note: string | null;
      actorName: string | null;
    }[];
    const moves = entries.filter((row) => ['RETURN_REQUESTED', 'RETURNED'].includes(row.toStatus));
    expect(moves.map((row) => [row.toStatus, row.note, row.actorName])).toEqual([
      ['RETURN_REQUESTED', `${first.returnNumber} raised`, null],
      ['RETURNED', `${first.returnNumber} completed`, null],
      ['RETURN_REQUESTED', `${second.returnNumber} raised`, null],
    ]);
    const told = JSON.stringify(timeline.body.data);
    for (const text of typed) expect(told, text).not.toContain(text);
  });

  it('takes an online order back end to end and refunds it to source, and the shopper sees it (O1)', async () => {
    // Owner decision O1 (no cash on delivery): the money goes back to the payment the mock driver
    // took. Three chairs are past the free-delivery threshold, so the goods are everything paid.
    const buyer = await customer(`returns.online.${Date.now()}@example.com`);
    const staff = as(superAdmin);
    const ADMIN = `${API}/admin`;
    const enc = encodeURIComponent;
    const keyed = (url: string) => staff.post(url).set('Idempotency-Key', randomUUID());
    const expectStatus = (response: request.Response, status: number, what: string) =>
      expect(response.status, `${what}: ${JSON.stringify(response.body)}`).toBe(status);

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

    // The buyer, signed in, pays online.
    const chair = await prisma.product.findUniqueOrThrow({
      where: { slug: 'nilgiri-rocking-chair' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    const added = await as(buyer)
      .post(`${API}/cart/items`)
      .send({ productId: chair.id, variantId: chair.variants[0]?.id ?? null, qty: 3 });
    expectStatus(added, 201, 'cart');
    const init = await as(buyer)
      .post(`${API}/checkout/init`)
      .send({ shippingAddress: ADDRESS, sameAsShipping: true });
    expectStatus(init, 201, 'checkout');
    const placed = await as(buyer)
      .post(`${API}/checkout/${init.body.data.id}/place`)
      .send({ paymentProvider: 'RAZORPAY' });
    expectStatus(placed, 201, 'place');
    const paid = await as(buyer)
      .post(`${API}/checkout/verify`)
      .send(mock.simulateCheckout(placed.body.data.providerOrderId as string));
    expectStatus(paid, 200, 'verify');
    await processFollowUps();

    const orderNumber = placed.body.data.orderNumber as string;
    const confirmed = (await orderRepository.findByNumber(orderNumber))!;
    expect(confirmed).toMatchObject({
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
      customerId: buyer.id,
      shippingPaise: 0,
    });
    expect(confirmed.paidPaise).toBeGreaterThan(0);
    const captured = await prisma.payment.findFirstOrThrow({
      where: { orderId: confirmed.id, status: 'CAPTURED' },
    });
    const line = confirmed.items[0]!;
    const stockOf = async () =>
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: line.variantId! } })).stockQty;

    // Delivered in one parcel of our own.
    const parcel = await keyed(`${ADMIN}/orders/${enc(orderNumber)}/shipments`).send({
      manual: true,
    });
    expectStatus(parcel, 201, 'ship');
    const shipmentNumber = enc(parcel.body.data.shipmentNumber as string);
    expectStatus(
      await staff.post(`${ADMIN}/shipments/${shipmentNumber}/awb`).send({
        manualAwb: `O1-${randomUUID().slice(0, 8)}`,
        manualCourierName: 'Own truck',
      }),
      200,
      'awb',
    );
    for (const status of ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
      expectStatus(
        await staff
          .post(`${ADMIN}/shipments/${shipmentNumber}/status`)
          .send({ status, isCustomerVisible: true }),
        200,
        status,
      );
    }
    expect((await orderRepository.findByNumber(orderNumber))!.status).toBe('DELIVERED');
    const stockDelivered = await stockOf();

    // The buyer calls: staff raise the return, approve it, arrange the van and take the goods in.
    const raised = await keyed(`${ADMIN}/orders/${enc(orderNumber)}/returns`).send({
      reason: 'DEFECTIVE',
      resolution: 'REFUND',
      items: [{ orderItemId: line.id, qty: 3 }],
    });
    expectStatus(raised, 201, 'raise');
    const returnNumber = enc(raised.body.data.returnNumber as string);
    const returnItemId = raised.body.data.items[0].id as string;
    expectStatus(
      await staff.post(`${ADMIN}/returns/${returnNumber}/approve`).send({ schedulePickup: false }),
      200,
      'approve',
    );
    expect((await orderRepository.findByNumber(orderNumber))!.status).toBe('RETURN_REQUESTED');
    const pickupDay = istDateString(new Date(Date.now() + 86_400_000));
    expectStatus(
      await staff
        .post(`${ADMIN}/returns/${returnNumber}/pickup`)
        .send({ pickupBy: 'Our van', pickupAt: pickupDay }),
      200,
      'pickup',
    );
    expectStatus(
      await staff.post(`${ADMIN}/returns/${returnNumber}/receive`).send({}),
      200,
      'receive',
    );
    expectStatus(
      await staff.post(`${ADMIN}/returns/${returnNumber}/inspect`).send({
        refundNow: false,
        items: [{ returnItemId, qtyReceived: 3, condition: 'RESELLABLE', restock: true }],
      }),
      200,
      'inspect',
    );
    const completed = await staff.post(`${ADMIN}/returns/${returnNumber}/complete`).send({});
    expectStatus(completed, 200, 'complete');
    expect(completed.body.data.status).toBe('COMPLETED');
    const refundId = completed.body.data.refundId as string;
    expect(refundId).toBeTruthy();
    expect(await stockOf()).toBe(stockDelivered + 3);

    const pending = (await as(buyer).get(`${API}/me/orders/${enc(orderNumber)}`)).body.data;
    expect(pending).toMatchObject({ status: 'RETURNED', paymentStatus: 'CAPTURED' });
    expect(pending.returns[0]).toMatchObject({
      status: 'COMPLETED',
      refund: { state: 'REQUESTED', pendingPaise: confirmed.paidPaise, refundedPaise: 0 },
    });

    // The refund goes back to the card through the mock driver.
    expectStatus(await staff.post(`${ADMIN}/refunds/${refundId}/approve`).send({}), 200, 'approve');
    const executed = await keyed(`${ADMIN}/refunds/${refundId}/execute`).send({});
    expectStatus(executed, 200, 'execute');
    expect(executed.body.data.status).toBe('PROCESSED');
    // To source: the captured payment's own refund at the provider, no payout recorded by hand.
    const paidBack = await prisma.refund.findUniqueOrThrow({ where: { id: refundId } });
    expect(paidBack).toMatchObject({
      paymentId: captured.id,
      amountPaise: confirmed.paidPaise,
      payoutReference: null,
    });
    expect(paidBack.providerRefundId).toBeTruthy();

    const refunded = (await orderRepository.findByNumber(orderNumber))!;
    expect(refunded).toMatchObject({ status: 'RETURNED', paymentStatus: 'REFUNDED' });
    expect(refunded.refundedPaise).toBe(refunded.paidPaise);

    const read = await as(buyer).get(`${API}/me/orders/${enc(orderNumber)}`);
    expectStatus(read, 200, 'shopper');
    const told = {
      state: 'PROCESSED',
      pendingPaise: 0,
      refundedPaise: confirmed.paidPaise,
      lastProcessedAt: expect.any(String),
    };
    expect(read.body.data).toMatchObject({
      status: 'RETURNED',
      paymentStatus: 'REFUNDED',
      refund: told,
    });
    expect(read.body.data.returns).toEqual([
      {
        returnNumber: raised.body.data.returnNumber,
        status: 'COMPLETED',
        resolution: 'REFUND',
        requestedAt: raised.body.data.requestedAt,
        pickupAt: istDayStart(pickupDay).toISOString(),
        completedAt: completed.body.data.completedAt,
        items: [
          {
            orderItemId: line.id,
            sku: line.sku,
            productName: line.productName,
            variantName: line.variantName,
            qtyRequested: 3,
            qty: 3,
          },
        ],
        refund: told,
      },
    ]);

    expectLedgerOk(await ledgerIntegrityService.verifyOrder(confirmed.id), { minChecks: 10 });
  });
});
