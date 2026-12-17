import { readFileSync } from 'node:fs';
import path from 'node:path';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import {
  RazorpayPaymentDriver,
  type MockPaymentDriver,
  type PaymentHttpClient,
} from '../src/drivers/payment';
import { outbox } from '../src/events/outbox';
import { passwordService } from '../src/modules/auth/password.service';
import { checkoutService } from '../src/modules/orders/checkout.service';
import { orderService } from '../src/modules/orders/order.service';
import { orderFollowUpService } from '../src/modules/orders/orderFollowUp.service';
import { reconciliationService } from '../src/modules/orders/reconciliation.service';
import { DEFAULT_CANCELLATION_WINDOW_HOURS } from '../src/modules/payments/paymentSettings.service';
import { couponRedemptionService } from '../src/modules/pricing/coupon.redemption.service';
import { discountRuleRedemptionService } from '../src/modules/pricing/discountRuleRedemption.service';
import { cartRepository } from '../src/repositories/cart.repository';
import { checkoutSessionRepository, orderRepository } from '../src/repositories/order.repository';
import { splitAllocationRepository } from '../src/repositories/payment.repository';
import { settingService } from '../src/services/setting.service';
import { AppError } from '../src/utils/AppError';

import { processFollowUps } from './helpers/followUps';
import { setStockForProduct } from './helpers/stock';

/**
 * The checkout session between "open checkout" and "order placed": reading it back with a fresh
 * quote, amending it, saved and inline addresses, the refusals on the way to an order, a placement
 * that waits for another in flight, provider failure, and the coupon slot a placement reserves.
 *
 * Driven through the HTTP API the storefront uses. Where two requests have to interleave in one
 * exact order, the interleaving is pinned with a spy on the service step it happens at, never with
 * a sleep; the outcome each test asserts is the system's, not the spy's.
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_PASSWORD = 'Rosewood-Teak-2026';
const CUSTOMER_PASSWORD = 'CheckoutTester@2026';
const TAG = Math.random().toString(36).slice(2, 8);

const mock = paymentDriver as MockPaymentDriver;

/* ------------------------------------------------------------------ helpers */

interface Session {
  header: string;
  csrf: string;
  id: string;
}

interface Breakdown {
  grandTotalPaise: number;
  shippingPaise: number;
  taxPaise: number;
  appliedCouponCode?: string;
  appliedRuleIds?: string[];
  placeOfSupply: { buyerStateCode: string; isIntraState: boolean };
  taxSplit: { cgstPaise: number; sgstPaise: number; igstPaise: number };
}

interface CheckoutBody {
  id: string;
  cartId: string;
  orderId: string | null;
  orderNumber: string | null;
  customerNote: string | null;
  step: string;
  status: string;
  contactEmail: string | null;
  shippingAddress: Record<string, unknown> | null;
  billingAddress: Record<string, unknown> | null;
  sameAsShipping: boolean;
  breakdown: Breakdown;
  quotedTotalPaise: number;
  quoteHash: string;
  priceChanged: boolean;
  methods: {
    provider: string;
    isAvailable: boolean;
    unavailableReason: string | null;
    unavailableCode: string | null;
    feePaise: number;
    grandTotalPaise: number;
  }[];
  issues: { code: string; severity: string; lineId: string | null }[];
  isCheckoutReady: boolean;
  codAvailable: boolean;
  contactPhoneVerified: boolean;
  expiresAt: string;
  version: number;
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
      name: `Checkout ${roleCode}`,
      passwordHash: await passwordService.hash(ADMIN_PASSWORD),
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
    .send({ email, password: ADMIN_PASSWORD });
  expect(login.status).toBe(200);

  return sessionFrom(login, 'cw_adm_csrf', user.id);
}

async function customer(name: string): Promise<Session> {
  const email = `checkout.${name}.${TAG}@example.com`;
  const row = await prisma.customer.create({
    data: {
      email,
      name: `Checkout ${name}`,
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(CUSTOMER_PASSWORD),
      emailVerifiedAt: new Date(),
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
    get: (url: string) => request(app).get(`${API}${url}`).set('Cookie', session.header),
    post: (url: string) => withCsrf(request(app).post(`${API}${url}`)),
    patch: (url: string) => withCsrf(request(app).patch(`${API}${url}`)),
    put: (url: string) => withCsrf(request(app).put(`${API}${url}`)),
  };
}

/** A guest browser that carries its signed cart cookie forward by hand. */
class Shopper {
  cookie = '';

  private capture(response: request.Response): request.Response {
    const cart = cookiesOf(response).find((value) => value.startsWith('cw_cart='));
    if (cart) this.cookie = cart.split(';')[0]!;
    return response;
  }

  private send(req: request.Test, body?: unknown): Promise<request.Response> {
    const withCookie = this.cookie ? req.set('Cookie', this.cookie) : req;
    return withCookie.send(body ?? {}).then((response) => this.capture(response));
  }

  get(url: string): Promise<request.Response> {
    const req = request(app).get(`${API}${url}`);
    return (this.cookie ? req.set('Cookie', this.cookie) : req).then((response) =>
      this.capture(response),
    );
  }

  post(url: string, body?: unknown) {
    return this.send(request(app).post(`${API}${url}`), body);
  }

  patch(url: string, body?: unknown) {
    return this.send(request(app).patch(`${API}${url}`), body);
  }

  put(url: string, body?: unknown) {
    return this.send(request(app).put(`${API}${url}`), body);
  }

  delete(url: string) {
    return this.send(request(app).delete(`${API}${url}`));
  }
}

interface Line {
  productId: string;
  variantId: string;
}

async function lineOf(slug: string): Promise<Line> {
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug },
    include: { variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' }, take: 1 } },
  });
  return { productId: product.id, variantId: product.variants[0]!.id };
}

const MUMBAI = {
  fullName: 'Checkout Tester',
  phone: '919810000123',
  line1: '14 Marine Drive',
  city: 'Mumbai',
  state: 'Maharashtra',
  stateCode: 'MH',
  pincode: '400001',
};
const SURAT = {
  ...MUMBAI,
  line1: '3 Ring Road',
  city: 'Surat',
  state: 'Gujarat',
  stateCode: 'GJ',
  pincode: '395001',
};
const BHUBANESWAR = {
  ...MUMBAI,
  line1: '8 Janpath',
  city: 'Bhubaneswar',
  state: 'Odisha',
  stateCode: 'OR',
  pincode: '751001',
};
/** Marked "we do not deliver here" by the admin in the test that uses it. */
const UNSERVED = {
  ...MUMBAI,
  line1: '1 Backwater Lane',
  city: 'Kochi',
  state: 'Kerala',
  stateCode: 'KL',
  pincode: '682999',
};

let contactSequence = 0;

/** A buyer nobody has seen, so "first order" and "once per customer" start clean. */
function newContact(): { email: string; phone: string } {
  contactSequence += 1;
  const digits = `${Date.now() % 1_000_000}${contactSequence}`.padStart(8, '0').slice(-8);
  return { email: `checkout.${TAG}.${contactSequence}@example.com`, phone: `9198${digits}` };
}

/** A guest with one line in the cart and an open checkout. */
async function readySession(
  slug: string,
  options: { qty?: number; couponCode?: string; address?: typeof MUMBAI } = {},
): Promise<{ shopper: Shopper; session: CheckoutBody; line: Line }> {
  const shopper = new Shopper();
  const line = await lineOf(slug);

  const added = await shopper.post('/cart/items', { ...line, qty: options.qty ?? 1 });
  expect(added.status, JSON.stringify(added.body)).toBe(201);

  if (options.couponCode) {
    const applied = await shopper.post('/cart/coupon', { code: options.couponCode });
    expect(applied.body.data.coupon.applied, JSON.stringify(applied.body)).toBe(true);
  }

  const init = await shopper.post('/checkout/init', {
    contact: newContact(),
    shippingAddress: options.address ?? MUMBAI,
    sameAsShipping: true,
  });
  expect(init.status, JSON.stringify(init.body)).toBe(201);

  return { shopper, session: init.body.data as CheckoutBody, line };
}

function place(shopper: Shopper, sessionId: string, provider: 'RAZORPAY' | 'COD') {
  return shopper.post(`/checkout/${sessionId}/place`, { paymentProvider: provider });
}

const variantRow = (variantId: string) =>
  prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });

const SLUGS = [
  'mahseer-counter-stool',
  'nilgiri-rocking-chair',
  'pathshala-study-chair',
  'atithi-visitor-chair',
  'goli-pouffe',
  'taal-bar-stool',
  'paas-sofa-side-table',
  'chai-balcony-table',
  'bindu-side-table',
  'sukhad-foam-mattress',
  'karya-office-chair',
  'vani-dining-bench',
  'konark-storage-bench',
  'veda-armchair',
  'neel-single-seater-sofa',
  'dridh-bonnell-mattress',
  'choti-balcony-set',
  'jhula-balcony-swing',
  'vishram-storage-ottoman',
];

let superAdmin: Session;

beforeAll(async () => {
  superAdmin = await admin(`checkout.super.${TAG}@clearwood.local`, 'SUPER_ADMIN');
  mock.setScenario('success');
  // Through inventory.service, so every unit this file sells has a ledger entry explaining it.
  for (const slug of SLUGS) await setStockForProduct(slug, 50);
});

afterEach(() => {
  vi.restoreAllMocks();
  mock.setScenario('success');
});

/* ------------------------------------------------------------- reading */

describe('reading a checkout session', () => {
  it('shows the owner the session with a fresh quote and hides it from everyone else', async () => {
    const shopper = new Shopper();
    await shopper.post('/cart/items', { ...(await lineOf('mahseer-counter-stool')), qty: 1 });
    const init = await shopper.post('/checkout/init', {
      contact: newContact(),
      shippingAddress: {
        ...MUMBAI,
        line2: 'Second floor',
        landmark: 'Opposite the clock tower',
        deliveryInstructions: 'Ring twice',
      },
      sameAsShipping: true,
      customerNote: 'Please call before delivery',
    });
    expect(init.status).toBe(201);
    const opened = init.body.data as CheckoutBody;

    const read = await shopper.get(`/checkout/${opened.id}`);
    expect(read.status).toBe(200);
    expect(read.body.success).toBe(true);

    const session = read.body.data as CheckoutBody;
    expect(session).toMatchObject({
      id: opened.id,
      cartId: opened.cartId,
      orderId: null,
      step: 'REVIEW',
      status: 'ACTIVE',
      priceChanged: false,
      quotedTotalPaise: opened.breakdown.grandTotalPaise,
      isCheckoutReady: true,
    });
    expect(session.breakdown.grandTotalPaise).toBe(opened.breakdown.grandTotalPaise);
    expect(session.breakdown.grandTotalPaise).toBeGreaterThan(0);
    expect(session.shippingAddress).toMatchObject({
      type: 'SHIPPING',
      line1: MUMBAI.line1,
      line2: 'Second floor',
      landmark: 'Opposite the clock tower',
      deliveryInstructions: 'Ring twice',
      altPhone: null,
    });
    expect(session.billingAddress).toMatchObject({
      type: 'BILLING',
      line1: MUMBAI.line1,
      line2: 'Second floor',
    });
    expect(session.methods.map((method) => method.provider)).toStrictEqual(['RAZORPAY', 'COD']);

    // A miss and somebody else's session look identical, so ids cannot be probed.
    const stranger = new Shopper();
    await stranger.post('/cart/items', { ...(await lineOf('mahseer-counter-stool')), qty: 1 });
    for (const response of [
      await stranger.get(`/checkout/${opened.id}`),
      await request(app).get(`${API}/checkout/${opened.id}`),
    ]) {
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    }
  });

  it('flags a price that moved since the quote without changing what was agreed', async () => {
    const { shopper, session, line } = await readySession('nilgiri-rocking-chair');
    const product = await prisma.product.findUniqueOrThrow({ where: { id: line.productId } });

    try {
      await prisma.product.update({
        where: { id: product.id },
        data: { basePricePaise: product.basePricePaise + 500_000 },
      });

      const read = await shopper.get(`/checkout/${session.id}`);
      expect(read.status).toBe(200);
      const current = read.body.data as CheckoutBody;

      expect(current.priceChanged).toBe(true);
      expect(current.quotedTotalPaise).toBe(session.breakdown.grandTotalPaise);
      // ₹5,000 more on the unit, plus its 18% GST: at least ₹5,000 more in total.
      expect(current.breakdown.grandTotalPaise).toBeGreaterThanOrEqual(
        session.breakdown.grandTotalPaise + 500_000,
      );
    } finally {
      await prisma.product.update({
        where: { id: product.id },
        data: { basePricePaise: product.basePricePaise },
      });
    }

    const settled = await shopper.get(`/checkout/${session.id}`);
    expect(settled.body.data.priceChanged).toBe(false);
  });
});

/* ------------------------------------------------------------ amending */

describe('amending a checkout session', () => {
  it('records the contact, notes and payment choice on the session', async () => {
    const { shopper, session } = await readySession('pathshala-study-chair');
    const contact = newContact();

    const patched = await shopper.patch(`/checkout/${session.id}`, {
      contact,
      customerNote: 'Leave with the guard',
      giftMessage: 'Happy housewarming!',
      paymentProvider: 'COD',
      paymentMethodHint: 'cash',
      sameAsShipping: true,
    });

    expect(patched.status).toBe(200);
    expect(patched.body.data).toMatchObject({
      id: session.id,
      contactEmail: contact.email,
      priceChanged: false,
      shippingAddress: { line1: MUMBAI.line1, pincode: MUMBAI.pincode },
    });

    const row = await prisma.checkoutSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row).toMatchObject({
      contactEmail: contact.email,
      customerNote: 'Leave with the guard',
      giftMessage: 'Happy housewarming!',
      paymentProvider: 'COD',
      paymentMethodHint: 'cash',
      sameAsShipping: true,
      quoteHash: session.quoteHash,
    });
  });

  it('shows the note from init and PATCH, and the order keeps the one sent with place (BC-36)', async () => {
    const shopper = new Shopper();
    const line = await lineOf('goli-pouffe');
    expect((await shopper.post('/cart/items', { ...line, qty: 1 })).status).toBe(201);

    const init = await shopper.post('/checkout/init', {
      contact: newContact(),
      shippingAddress: MUMBAI,
      sameAsShipping: true,
      customerNote: 'Please call before delivery',
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    const session = init.body.data as CheckoutBody;
    expect(session.customerNote).toBe('Please call before delivery');

    const patched = await shopper.patch(`/checkout/${session.id}`, {
      customerNote: 'Leave with the guard',
    });
    expect(patched.body.data.customerNote).toBe('Leave with the guard');

    const placed = await shopper.post(`/checkout/${session.id}/place`, {
      paymentProvider: 'COD',
      customerNote: 'Ring the bell twice',
    });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);

    const order = await prisma.order.findUniqueOrThrow({
      where: { id: placed.body.data.orderId as string },
    });
    expect(order.customerNote).toBe('Ring the bell twice');
    expect((await shopper.get(`/checkout/${session.id}`)).body.data.customerNote).toBe(
      'Ring the bell twice',
    );
  });

  it('re-quotes for a new delivery state, so placing straight after does not answer PRICE_CHANGED', async () => {
    const { shopper, session } = await readySession('atithi-visitor-chair');
    expect(session.breakdown.placeOfSupply).toMatchObject({
      buyerStateCode: 'MH',
      isIntraState: true,
    });

    const patched = await shopper.patch(`/checkout/${session.id}`, { shippingAddress: SURAT });
    expect(patched.status).toBe(200);

    const moved = patched.body.data as CheckoutBody;
    expect(moved.shippingAddress).toMatchObject({
      type: 'SHIPPING',
      city: 'Surat',
      pincode: '395001',
    });
    // sameAsShipping still holds, so the billing copy follows the new address.
    expect(moved.billingAddress).toMatchObject({ type: 'BILLING', pincode: '395001' });
    // Gujarat is another state: GST becomes IGST.
    expect(moved.breakdown.placeOfSupply).toMatchObject({
      buyerStateCode: 'GJ',
      isIntraState: false,
    });
    expect(moved.breakdown.taxSplit.igstPaise).toBeGreaterThan(0);
    expect(moved.breakdown.taxSplit.cgstPaise).toBe(0);
    expect(moved.priceChanged).toBe(false);
    expect(moved.quotedTotalPaise).toBe(moved.breakdown.grandTotalPaise);

    const cart = await prisma.cart.findUniqueOrThrow({ where: { id: session.cartId } });
    expect(cart.pincode).toBe('395001');

    const placed = await place(shopper, session.id, 'RAZORPAY');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data.amountPaise).toBe(moved.breakdown.grandTotalPaise);

    const order = await prisma.order.findUniqueOrThrow({
      where: { id: placed.body.data.orderId },
      include: { addresses: true },
    });
    expect(order.placeOfSupply).toBe('GJ');
    expect(order.addresses.map((address) => [address.type, address.pincode]).sort()).toStrictEqual([
      ['BILLING', '395001'],
      ['SHIPPING', '395001'],
    ]);
  });

  it('refuses to amend a session that has already placed its order', async () => {
    const { shopper, session } = await readySession('goli-pouffe');
    const placed = await place(shopper, session.id, 'RAZORPAY');
    expect(placed.status).toBe(201);

    const refused = await shopper.patch(`/checkout/${session.id}`, { customerNote: 'Too late' });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      success: false,
      error: { code: 'CHECKOUT_ALREADY_PLACED' },
    });

    const row = await prisma.checkoutSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.customerNote).toBeNull();
    expect(row.orderId).toBe(placed.body.data.orderId);
  });

  it('keeps one active session per cart: opening checkout again updates it', async () => {
    const { shopper, session } = await readySession('taal-bar-stool');
    const second = newContact();

    const again = await shopper.post('/checkout/init', {
      contact: second,
      shippingAddress: SURAT,
      sameAsShipping: true,
    });

    expect(again.status).toBe(201);
    expect(again.body.data).toMatchObject({ id: session.id, contactEmail: second.email });
    expect(again.body.data.shippingAddress).toMatchObject({ pincode: '395001' });

    const sessions = await prisma.checkoutSession.findMany({ where: { cartId: session.cartId } });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.contactEmail).toBe(second.email);
  });

  it('opens one session for two checkouts of one cart opened at the same moment (A-096’s class)', async () => {
    const shopper = new Shopper();
    const added = await shopper.post('/cart/items', {
      ...(await lineOf('vishram-storage-ottoman')),
      qty: 1,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const cartId = added.body.data.id as string;

    // Both look for the cart's open session before either has stored one.
    const real = checkoutSessionRepository.findActiveForCart.bind(checkoutSessionRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 1_000);
    });
    vi.spyOn(checkoutSessionRepository, 'findActiveForCart').mockImplementation((async (
      id: string,
    ) => {
      const found = await real(id);
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return found;
    }) as unknown as typeof checkoutSessionRepository.findActiveForCart);

    const contacts = [newContact(), newContact()];
    const answers = await Promise.all(
      contacts.map((contact) =>
        shopper.post('/checkout/init', { contact, shippingAddress: MUMBAI, sameAsShipping: true }),
      ),
    );
    vi.restoreAllMocks();

    expect(arrived).toBe(2);
    for (const init of answers) expect(init.status, JSON.stringify(init.body)).toBe(201);
    const ids = answers.map((init) => init.body.data.id as string);
    expect(ids[0]).toBe(ids[1]);
    const sessions = await prisma.checkoutSession.findMany({ where: { cartId } });
    expect(sessions.map((session) => session.id)).toEqual([ids[0]]);
    expect(contacts.map((contact) => contact.email)).toContain(sessions[0]!.contactEmail);
  });

  it('opens no second checkout of a cart while its order is being placed', async () => {
    const { shopper, session } = await readySession('jhula-balcony-swing');
    expect(await checkoutSessionRepository.claimForPlacement(session.id, new Date(0))).toBe(true);

    try {
      const again = await shopper.post('/checkout/init', {
        contact: newContact(),
        shippingAddress: SURAT,
        sameAsShipping: true,
      });
      expect(again.status, JSON.stringify(again.body)).toBe(409);
      expect(again.body.error.code).toBe('CHECKOUT_PLACEMENT_IN_PROGRESS');
    } finally {
      await checkoutSessionRepository.releasePlacementClaim(session.id);
    }

    const sessions = await prisma.checkoutSession.findMany({ where: { cartId: session.cartId } });
    expect(sessions.map((row) => row.id)).toEqual([session.id]);
    expect(sessions[0]!.addressesJson).toContain(MUMBAI.line1);
  });

  it('keeps both of two amendments read from one version: neither loses the other (A-092’s class)', async () => {
    const shopper = new Shopper();
    expect(
      (await shopper.post('/cart/items', { ...(await lineOf('veda-armchair')), qty: 1 })).status,
    ).toBe(201);
    const init = await shopper.post('/checkout/init', {
      contact: newContact(),
      shippingAddress: MUMBAI,
      sameAsShipping: false,
      billingAddress: { ...MUMBAI, fullName: 'First Billing' },
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    const opened = init.body.data as CheckoutBody;

    // Both amendments read the session, and decide on it, before either writes.
    const real = checkoutSessionRepository.findById.bind(checkoutSessionRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 1_000);
    });
    vi.spyOn(checkoutSessionRepository, 'findById').mockImplementation((async (id: string) => {
      const row = await real(id);
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return row;
    }) as unknown as typeof checkoutSessionRepository.findById);

    const [billing, delivery] = await Promise.all([
      shopper.patch(`/checkout/${opened.id}`, {
        billingAddress: { ...SURAT, fullName: 'Accounts Desk' },
      }),
      shopper.patch(`/checkout/${opened.id}`, { shippingAddress: BHUBANESWAR }),
    ]);
    vi.restoreAllMocks();

    expect(arrived).toBe(2);
    expect(billing!.status, JSON.stringify(billing!.body)).toBe(200);
    expect(delivery!.status, JSON.stringify(delivery!.body)).toBe(200);
    const stored = await prisma.checkoutSession.findUniqueOrThrow({ where: { id: opened.id } });
    const addresses = JSON.parse(stored.addressesJson!) as {
      shipping: { city: string };
      billing: { fullName: string; city: string };
    };
    expect(addresses.shipping.city).toBe(BHUBANESWAR.city);
    expect(addresses.billing).toMatchObject({ fullName: 'Accounts Desk', city: SURAT.city });
    expect(stored.version).toBeGreaterThanOrEqual(opened.version + 2);
  });

  it('refuses an amendment that would land while the order is being placed, and changes nothing', async () => {
    const { shopper, session } = await readySession('neel-single-seater-sofa');

    // The amendment has read the session when a placement claims it.
    const real = checkoutSessionRepository.findById.bind(checkoutSessionRepository);
    let held = false;
    let arrive!: () => void;
    let open!: () => void;
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    const gate = new Promise<void>((resolve) => (open = resolve));
    vi.spyOn(checkoutSessionRepository, 'findById').mockImplementation((async (id: string) => {
      const row = await real(id);
      if (!held) {
        held = true;
        arrive();
        await gate;
      }
      return row;
    }) as unknown as typeof checkoutSessionRepository.findById);

    const amending = shopper.patch(`/checkout/${session.id}`, { shippingAddress: SURAT });
    await reached;
    try {
      expect(await checkoutSessionRepository.claimForPlacement(session.id, new Date(0))).toBe(true);
    } finally {
      open();
    }
    const refused = await amending;
    vi.restoreAllMocks();
    await checkoutSessionRepository.releasePlacementClaim(session.id);

    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error.code).toBe('CHECKOUT_PLACEMENT_IN_PROGRESS');
    const stored = await prisma.checkoutSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(stored.addressesJson).toContain(MUMBAI.line1);
    expect(stored.addressesJson).not.toContain(SURAT.line1);
  });
});

/* ------------------------------------------------------- saved addresses */

describe('saved addresses at checkout', () => {
  async function saveAddress(session: Session, body: Record<string, unknown>) {
    const created = await as(session).post('/me/addresses').send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.data as { id: string; version: number };
  }

  it('snapshots a saved shipping and a separate saved billing address onto the order', async () => {
    const shopper = await customer('book');
    const home = await saveAddress(shopper, { ...MUMBAI, label: 'Home' });
    const office = await saveAddress(shopper, {
      ...SURAT,
      label: 'Office',
      line2: 'Floor 5',
      altPhone: '919810000456',
    });

    await as(shopper)
      .post('/cart/items')
      .send({ ...(await lineOf('paas-sofa-side-table')), qty: 1 });
    const init = await as(shopper).post('/checkout/init').send({
      shippingAddressId: home.id,
      sameAsShipping: false,
      billingAddressId: office.id,
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    const opened = init.body.data as CheckoutBody;
    expect(opened.shippingAddress).toMatchObject({
      type: 'SHIPPING',
      line1: MUMBAI.line1,
      pincode: '400001',
    });
    expect(opened.billingAddress).toMatchObject({
      type: 'BILLING',
      line1: SURAT.line1,
      line2: 'Floor 5',
      pincode: '395001',
    });
    expect(opened.billingAddress!.altPhone).not.toBeNull();

    const stored = await prisma.checkoutSession.findUniqueOrThrow({ where: { id: opened.id } });
    expect(stored).toMatchObject({
      shippingAddressId: home.id,
      billingAddressId: office.id,
      sameAsShipping: false,
    });

    // The owner reads it back signed in; the address book is the source, the session a snapshot.
    const read = await as(shopper).get(`/checkout/${opened.id}`);
    expect(read.status).toBe(200);
    expect(read.body.data.billingAddress).toMatchObject({ line1: SURAT.line1 });

    const placed = await as(shopper)
      .post(`/checkout/${opened.id}/place`)
      .send({ paymentProvider: 'RAZORPAY' });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);

    // Editing the saved address afterwards never rewrites the order.
    const edited = await as(shopper)
      .patch(`/me/addresses/${home.id}`)
      .send({ line1: '99 Changed Street', version: home.version });
    expect(edited.status).toBe(200);

    const order = await prisma.order.findUniqueOrThrow({
      where: { id: placed.body.data.orderId },
      include: { addresses: true },
    });
    const shipping = order.addresses.find((address) => address.type === 'SHIPPING')!;
    const billing = order.addresses.find((address) => address.type === 'BILLING')!;
    expect(shipping).toMatchObject({ line1: MUMBAI.line1, sourceAddressId: home.id });
    expect(billing).toMatchObject({
      line1: SURAT.line1,
      line2: 'Floor 5',
      sourceAddressId: office.id,
    });
  });

  it('keeps the address an edit does not replace, saved one and all (A-168)', async () => {
    const shopper = await customer('keeps');
    const home = await saveAddress(shopper, { ...MUMBAI, label: 'Home' });
    const office = await saveAddress(shopper, { ...SURAT, label: 'Office' });

    await as(shopper)
      .post('/cart/items')
      .send({ ...(await lineOf('paas-sofa-side-table')), qty: 1 });
    const init = await as(shopper)
      .post('/checkout/init')
      .send({ shippingAddressId: home.id, sameAsShipping: true });
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    const opened = init.body.data as CheckoutBody;
    const stored = () => prisma.checkoutSession.findUniqueOrThrow({ where: { id: opened.id } });

    // Only the billing address changes: the saved delivery address stays the one it came from.
    const billingOnly = await as(shopper)
      .patch(`/checkout/${opened.id}`)
      .send({ sameAsShipping: false, billingAddressId: office.id });
    expect(billingOnly.status, JSON.stringify(billingOnly.body)).toBe(200);
    expect(await stored()).toMatchObject({
      shippingAddressId: home.id,
      billingAddressId: office.id,
      sameAsShipping: false,
    });

    // Only the delivery address changes: the separate billing address stays, saved one and all.
    const shippingOnly = await as(shopper)
      .patch(`/checkout/${opened.id}`)
      .send({ shippingAddress: { ...MUMBAI, line1: '12 New Road' } });
    expect(shippingOnly.status, JSON.stringify(shippingOnly.body)).toBe(200);
    expect(shippingOnly.body.data.shippingAddress).toMatchObject({ line1: '12 New Road' });
    expect(shippingOnly.body.data.billingAddress).toMatchObject({
      type: 'BILLING',
      line1: SURAT.line1,
    });
    expect(await stored()).toMatchObject({ shippingAddressId: null, billingAddressId: office.id });

    // Back to the saved home address: the order names both addresses it came from.
    const back = await as(shopper)
      .patch(`/checkout/${opened.id}`)
      .send({ shippingAddressId: home.id });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const placed = await as(shopper)
      .post(`/checkout/${opened.id}/place`)
      .send({ paymentProvider: 'RAZORPAY' });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: placed.body.data.orderId },
      include: { addresses: true },
    });
    expect(order.addresses.find((address) => address.type === 'SHIPPING')).toMatchObject({
      line1: MUMBAI.line1,
      sourceAddressId: home.id,
    });
    expect(order.addresses.find((address) => address.type === 'BILLING')).toMatchObject({
      line1: SURAT.line1,
      sourceAddressId: office.id,
    });
  });

  it('takes an inline billing address in place of a saved one', async () => {
    const shopper = await customer('inline');
    const home = await saveAddress(shopper, { ...MUMBAI, label: 'Home' });

    await as(shopper)
      .post('/cart/items')
      .send({ ...(await lineOf('paas-sofa-side-table')), qty: 1 });
    const init = await as(shopper).post('/checkout/init').send({
      shippingAddressId: home.id,
      sameAsShipping: true,
    });
    expect(init.status).toBe(201);
    const opened = init.body.data as CheckoutBody;

    const patched = await as(shopper)
      .patch(`/checkout/${opened.id}`)
      .send({ sameAsShipping: false, billingAddress: { ...SURAT, fullName: 'Accounts Desk' } });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.data.billingAddress).toMatchObject({
      type: 'BILLING',
      fullName: 'Accounts Desk',
      pincode: '395001',
    });
    expect(patched.body.data.shippingAddress).toMatchObject({ line1: MUMBAI.line1 });

    const stored = await prisma.checkoutSession.findUniqueOrThrow({ where: { id: opened.id } });
    expect(stored.billingAddressId).toBeNull();
    expect(stored.sameAsShipping).toBe(false);
  });

  it('refuses a saved address the shopper cannot use, and opens nothing', async () => {
    const owner = await customer('owner');
    const theirs = await saveAddress(owner, { ...MUMBAI, label: 'Theirs' });

    const shopper = await customer('borrower');
    const mine = await saveAddress(shopper, { ...MUMBAI, label: 'Mine' });
    await as(shopper)
      .post('/cart/items')
      .send({ ...(await lineOf('chai-balcony-table')), qty: 1 });

    const foreignShipping = await as(shopper)
      .post('/checkout/init')
      .send({ shippingAddressId: theirs.id, sameAsShipping: true });
    const foreignBilling = await as(shopper).post('/checkout/init').send({
      shippingAddressId: mine.id,
      sameAsShipping: false,
      billingAddressId: theirs.id,
    });
    for (const response of [foreignShipping, foreignBilling]) {
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    }

    // A guest has no address book at all.
    const guest = new Shopper();
    await guest.post('/cart/items', { ...(await lineOf('chai-balcony-table')), qty: 1 });
    const guestShipping = await guest.post('/checkout/init', {
      shippingAddressId: mine.id,
      sameAsShipping: true,
    });
    const guestBilling = await guest.post('/checkout/init', {
      shippingAddress: MUMBAI,
      sameAsShipping: false,
      billingAddressId: mine.id,
    });
    for (const response of [guestShipping, guestBilling]) {
      // Signed out is 401; the code is not pinned here because AUDIT A-149 renames it.
      expect(response.status).toBe(401);
      expect(response.body.success).toBe(false);
    }

    const carts = await prisma.cart.findMany({
      where: {
        OR: [{ customerId: shopper.id }, { sessionId: guest.cookie.split('=')[1]!.split('.')[0] }],
      },
      select: { id: true },
    });
    expect(carts).toHaveLength(2);
    expect(
      await prisma.checkoutSession.count({
        where: { cartId: { in: carts.map((cart) => cart.id) } },
      }),
    ).toBe(0);
  });
});

/* ------------------------------------------------------ opening checkout */

describe('opening a checkout', () => {
  it('refuses a cart the shopper has just emptied', async () => {
    const shopper = new Shopper();
    const added = await shopper.post('/cart/items', {
      ...(await lineOf('bindu-side-table')),
      qty: 2,
    });
    const cartId = added.body.data.id as string;

    const cleared = await shopper.delete('/cart');
    expect(cleared.status).toBe(200);
    expect(cleared.body.data).toMatchObject({
      id: cartId,
      itemCount: 0,
      quantityTotal: 0,
      lines: [],
    });
    expect(await prisma.cartItem.count({ where: { cartId } })).toBe(0);

    const init = await shopper.post('/checkout/init', {
      contact: newContact(),
      shippingAddress: MUMBAI,
      sameAsShipping: true,
    });
    expect(init.status).toBe(422);
    expect(init.body).toMatchObject({ success: false, error: { code: 'CART_EMPTY' } });
    expect(await prisma.checkoutSession.count({ where: { cartId } })).toBe(0);
  });

  it('opens no cart for a shopper who has none, guest or customer (A-066’s class)', async () => {
    const member = await customer('no-cart');
    const before = await prisma.cart.count();
    const body = { contact: newContact(), shippingAddress: MUMBAI, sameAsShipping: true };

    const answers = [
      await request(app).post(`${API}/checkout/init`).send(body),
      await request(app).post(`${API}/checkout/init`).send(body),
      await as(member).post('/checkout/init').send(body),
    ];

    for (const init of answers) {
      expect(init.status, JSON.stringify(init.body)).toBe(422);
      expect(init.body.error.code).toBe('CART_EMPTY');
      expect(cookiesOf(init).some((cookie) => cookie.startsWith('cw_cart='))).toBe(false);
    }
    expect(await prisma.cart.count()).toBe(before);
  });

  it('refuses a guest it could not reach: neither an email nor a mobile number (BC-31)', async () => {
    const shopper = new Shopper();
    const added = await shopper.post('/cart/items', { ...(await lineOf('chai-balcony-table')) });
    const cartId = added.body.data.id as string;
    const open = (contact?: object) =>
      shopper.post('/checkout/init', {
        ...(contact ? { contact } : {}),
        shippingAddress: MUMBAI,
        sameAsShipping: true,
      });

    for (const response of [await open(), await open({})]) {
      expect(response.status).toBe(422);
      expect(response.body.error).toMatchObject({
        code: 'CONTACT_REQUIRED',
        details: { field: 'contact.email' },
      });
    }
    expect(await prisma.checkoutSession.count({ where: { cartId } })).toBe(0);

    // A number that is not an Indian mobile is refused by the contact's own rule.
    const landline = await open({ phone: '02222000000' });
    expect(landline.status).toBe(422);
    expect(landline.body.error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(landline.body.error.details)).toContain('phone');

    expect((await open({ email: newContact().email })).status).toBe(201);
    expect((await open({ phone: newContact().phone })).status).toBe(201);
  });

  it('refuses an address or a contact longer than the order keeps, at init (A-023 class)', async () => {
    const shopper = new Shopper();
    const added = await shopper.post('/cart/items', { ...(await lineOf('chai-balcony-table')) });
    const cartId = added.body.data.id as string;
    const open = (body: object) =>
      shopper.post('/checkout/init', {
        contact: newContact(),
        shippingAddress: MUMBAI,
        sameAsShipping: true,
        ...body,
      });

    // A 65-character state (OrderAddress.state holds 64) opened the session and failed only when
    // the order was written; a 192-character email (contactEmail holds 191) failed in MySQL.
    const refusals: Array<[object, string]> = [
      [{ shippingAddress: { ...MUMBAI, state: 'M'.repeat(65) } }, 'shippingAddress.state'],
      [{ contact: { email: `${'a'.repeat(180)}@example.com` } }, 'contact.email'],
    ];
    for (const [body, path] of refusals) {
      const response = await open(body);
      expect(response.status, JSON.stringify(response.body)).toBe(422);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
      expect(response.body.error.details).toEqual([
        expect.objectContaining({ path, code: 'too_big' }),
      ]);
    }
    expect(await prisma.checkoutSession.count({ where: { cartId } })).toBe(0);
  });

  it('refuses a shipping pincode the admin has marked as not delivered to', async () => {
    const zone = await prisma.shippingZone.findFirstOrThrow({ where: { code: 'REST_OF_INDIA' } });
    const marked = await as(superAdmin).post('/admin/pricing/shipping-pincodes').send({
      zoneId: zone.id,
      pincode: UNSERVED.pincode,
      city: UNSERVED.city,
      state: UNSERVED.state,
      stateCode: UNSERVED.stateCode,
      isServiceable: false,
    });
    expect(marked.status, JSON.stringify(marked.body)).toBe(201);

    const shopper = new Shopper();
    const added = await shopper.post('/cart/items', {
      ...(await lineOf('bindu-side-table')),
      qty: 1,
    });

    const init = await shopper.post('/checkout/init', {
      contact: newContact(),
      shippingAddress: UNSERVED,
      sameAsShipping: true,
    });

    expect(init.status).toBe(422);
    expect(init.body).toMatchObject({
      success: false,
      error: {
        code: 'NOT_SERVICEABLE',
        // UX-58: the inline address's pincode is the field the shopper changes.
        details: { pincode: UNSERVED.pincode, field: 'shippingAddress.pincode' },
      },
    });
    expect(await prisma.checkoutSession.count({ where: { cartId: added.body.data.id } })).toBe(0);
    const cart = await prisma.cart.findUniqueOrThrow({ where: { id: added.body.data.id } });
    expect(cart.pincode).toBeNull();
  });

  /** Marks UNSERVED as not delivered to, through the admin API (which expires the shipping cache). */
  async function markUnserved(): Promise<void> {
    if (await prisma.shippingPincode.findFirst({ where: { pincode: UNSERVED.pincode } })) return;
    const zone = await prisma.shippingZone.findFirstOrThrow({ where: { code: 'REST_OF_INDIA' } });
    const marked = await as(superAdmin).post('/admin/pricing/shipping-pincodes').send({
      zoneId: zone.id,
      pincode: UNSERVED.pincode,
      city: UNSERVED.city,
      state: UNSERVED.state,
      stateCode: UNSERVED.stateCode,
      isServiceable: false,
    });
    expect(marked.status, JSON.stringify(marked.body)).toBe(201);
  }

  it('opens a checkout to a delivered address although the cart remembers one it is not (BC-33)', async () => {
    await markUnserved();
    const shopper = new Shopper();
    const added = await shopper.post('/cart/items', {
      ...(await lineOf('taal-bar-stool')),
      qty: 1,
    });
    expect((await shopper.put('/cart/pincode', { pincode: UNSERVED.pincode })).status).toBe(200);
    const blocked = await shopper.get('/cart');
    expect(
      (blocked.body.data.issues as { severity: string }[]).some(
        (issue) => issue.severity === 'BLOCKING',
      ),
    ).toBe(true);

    const init = await shopper.post('/checkout/init', {
      contact: newContact(),
      shippingAddress: MUMBAI,
      sameAsShipping: true,
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    expect(init.body.data.isCheckoutReady).toBe(true);
    const cart = await prisma.cart.findUniqueOrThrow({ where: { id: added.body.data.id } });
    expect(cart.pincode).toBe(MUMBAI.pincode);
  });

  it('refuses to move a checkout to an address the shop does not deliver to (BC-33)', async () => {
    await markUnserved();
    const { shopper, session } = await readySession('paas-sofa-side-table');

    const patched = await shopper.patch(`/checkout/${session.id}`, {
      shippingAddress: UNSERVED,
      sameAsShipping: true,
    });
    expect(patched.status).toBe(422);
    expect(patched.body.error).toMatchObject({
      code: 'NOT_SERVICEABLE',
      details: { pincode: UNSERVED.pincode, field: 'shippingAddress.pincode' },
    });

    const read = await shopper.get(`/checkout/${session.id}`);
    expect(read.body.data.shippingAddress).toMatchObject({ pincode: MUMBAI.pincode });
    const cart = await prisma.cart.findUniqueOrThrow({ where: { id: session.cartId } });
    expect(cart.pincode).toBe(MUMBAI.pincode);
  });
});

/* -------------------------------------------------------------- placing */

describe('placing an order', () => {
  it('answers a repeated place with the order it already created', async () => {
    const { shopper, session } = await readySession('sukhad-foam-mattress');

    const first = await place(shopper, session.id, 'RAZORPAY');
    const second = await place(shopper, session.id, 'RAZORPAY');

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data).toMatchObject({
      orderId: first.body.data.orderId,
      orderNumber: first.body.data.orderNumber,
      provider: 'RAZORPAY',
      providerOrderId: first.body.data.providerOrderId,
      amountPaise: first.body.data.amountPaise,
    });
    expect(first.body.data.providerOrderId).toBeTruthy();

    expect(await prisma.order.count({ where: { cartId: session.cartId } })).toBe(1);
    expect(await prisma.payment.count({ where: { orderId: first.body.data.orderId } })).toBe(1);
  });

  it('names the order it placed on the session itself (BC-30)', async () => {
    const { shopper, session } = await readySession('bindu-side-table');
    expect(session.orderNumber).toBeNull();

    const placed = await place(shopper, session.id, 'COD');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);

    const read = await shopper.get(`/checkout/${session.id}`);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.data).toMatchObject({
      orderId: placed.body.data.orderId,
      orderNumber: placed.body.data.orderNumber,
    });

    // A session linked before the column existed is filled in by the migration's backfill.
    await prisma.checkoutSession.update({ where: { id: session.id }, data: { orderNumber: null } });
    const migration = readFileSync(
      path.join(
        __dirname,
        '..',
        'prisma',
        'migrations',
        '20261206110000_checkout_session_order_number',
        'migration.sql',
      ),
      'utf8',
    );
    await prisma.$executeRawUnsafe(migration.slice(migration.indexOf('UPDATE')));
    expect(
      (await prisma.checkoutSession.findUniqueOrThrow({ where: { id: session.id } })).orderNumber,
    ).toBe(placed.body.data.orderNumber);
  });

  it('waits for a placement in flight and places itself once that one fails without an order', async () => {
    const { shopper, session } = await readySession('karya-office-chair');
    const realAwait = checkoutService.awaitPlacement.bind(checkoutService);

    let firstInside!: () => void;
    const firstReached = new Promise<void>((resolve) => (firstInside = resolve));
    let failFirst!: () => void;
    const firstMayFail = new Promise<void>((resolve) => (failFirst = resolve));
    let secondWaiting!: () => void;
    const secondReached = new Promise<void>((resolve) => (secondWaiting = resolve));

    // The first request holds the claim and then fails the way a refused cart does.
    vi.spyOn(checkoutService, 'placeClaimed').mockImplementationOnce(async () => {
      firstInside();
      await firstMayFail;
      throw new AppError(422, 'CART_NOT_CHECKOUT_READY', 'Some items need attention', {
        issues: [],
      });
    });
    vi.spyOn(checkoutService, 'awaitPlacement').mockImplementation(async (...args) => {
      secondWaiting();
      return realAwait(...args);
    });

    const first = place(shopper, session.id, 'RAZORPAY');
    await firstReached;
    const second = place(shopper, session.id, 'RAZORPAY');
    await secondReached;
    failFirst();

    const [, placed] = await Promise.all([first, second]);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data).toMatchObject({ provider: 'RAZORPAY', status: 'PENDING_PAYMENT' });
    expect(placed.body.data.providerOrderId).toBeTruthy();

    const orders = await prisma.order.findMany({ where: { cartId: session.cartId } });
    expect(orders.map((order) => order.id)).toStrictEqual([placed.body.data.orderId]);
    const row = await prisma.checkoutSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.orderId).toBe(placed.body.data.orderId);
  });

  it('gives up with 409 when the claim stays taken and no order ever appears', async () => {
    const { shopper, session } = await readySession('vani-dining-bench');

    // Every claim attempt finds another placement holding the session.
    vi.spyOn(checkoutSessionRepository, 'claimForPlacement').mockResolvedValue(false);

    const response = await place(shopper, session.id, 'RAZORPAY');

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: 'CHECKOUT_PLACEMENT_IN_PROGRESS', details: { sessionId: session.id } },
    });
    expect(await prisma.order.count({ where: { cartId: session.cartId } })).toBe(0);
    const row = await prisma.checkoutSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row).toMatchObject({ status: 'ACTIVE', orderId: null });
  });

  it('refuses to place once the cart needs attention, and creates nothing', async () => {
    const { shopper, session, line } = await readySession('konark-storage-bench');

    try {
      await setStockForProduct('konark-storage-bench', 0);

      const response = await place(shopper, session.id, 'RAZORPAY');
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe('CART_NOT_CHECKOUT_READY');
      expect(response.body.error.details.issues).toContainEqual(
        expect.objectContaining({ code: 'OUT_OF_STOCK', severity: 'BLOCKING' }),
      );

      expect(await prisma.order.count({ where: { cartId: session.cartId } })).toBe(0);
      const row = await prisma.checkoutSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(row).toMatchObject({ status: 'ACTIVE', orderId: null });
      expect((await variantRow(line.variantId)).reservedQty).toBe(0);
    } finally {
      await setStockForProduct('konark-storage-bench', 50);
    }
  });

  it('gives back every hold when the payment provider cannot open a payment', async () => {
    const { shopper, session, line } = await readySession('veda-armchair', { qty: 2 });
    const before = await variantRow(line.variantId);

    mock.setScenario('timeout');
    const response = await place(shopper, session.id, 'RAZORPAY');

    expect(response.status).toBe(504);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: 'PAYMENT_PROVIDER_TIMEOUT' },
    });

    // The order was created before the provider was called; the failure closed it. The session
    // lets go of a closed order when it is next used (A-080, below), so the order is found by its
    // cart.
    const order = await prisma.order.findFirstOrThrow({ where: { cartId: session.cartId } });
    expect(order).toMatchObject({ status: 'PAYMENT_FAILED', paymentStatus: 'FAILED' });

    const holds = await prisma.stockReservation.findMany({ where: { orderId: order.id } });
    expect(holds.map((hold) => [hold.variantId, hold.qty, hold.status])).toStrictEqual([
      [line.variantId, 2, 'RELEASED'],
    ]);
    expect((await variantRow(line.variantId)).reservedQty).toBe(before.reservedQty);
  });

  /**
   * A-132 - Razorpay's own driver against a provider that never answers. Each attempt may wait 4 s
   * (its timeout), but the whole call is capped by the provider budget, so the shopper hears within
   * it - not after a proxy gave up - and the order lets go of its holds as for any failure.
   */
  it('fails a placement whose payment provider never answers within the provider budget (A-132)', async () => {
    const { shopper, session, line } = await readySession('nilgiri-rocking-chair');
    const before = await variantRow(line.variantId);

    const neverAnswers: PaymentHttpClient = {
      request: (init) =>
        new Promise((_resolve, reject) => {
          const timer = setTimeout(
            () => reject(Object.assign(new Error('timed out'), { name: 'AbortError' })),
            init.timeoutMs,
          );
          init.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(init.signal!.reason);
            },
            { once: true },
          );
        }),
    };
    const live = new RazorpayPaymentDriver(neverAnswers, {
      keyId: 'rzp_test_budgetProbe01',
      keySecret: 'budget-probe-key-secret-0001',
      webhookSecret: 'budget-probe-webhook-secret-0001',
      baseUrl: 'http://razorpay.invalid',
      timeoutMs: 4_000,
      budgetMs: 1_000,
    });
    vi.spyOn(paymentDriver, 'createOrder').mockImplementation((input) => live.createOrder(input));

    const started = Date.now();
    const response = await place(shopper, session.id, 'RAZORPAY');
    const elapsedMs = Date.now() - started;

    expect(response.status, JSON.stringify(response.body)).toBe(502);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { outcome: 'UNKNOWN' } },
    });
    // It did wait for the provider, and no longer than the budget allows.
    expect(elapsedMs).toBeGreaterThanOrEqual(900);
    expect(elapsedMs).toBeLessThan(3_000);

    const order = await prisma.order.findFirstOrThrow({ where: { cartId: session.cartId } });
    expect(order).toMatchObject({ status: 'PAYMENT_FAILED', paymentStatus: 'FAILED' });
    expect(
      await prisma.stockReservation.count({ where: { orderId: order.id, status: 'RESERVED' } }),
    ).toBe(0);
    expect((await variantRow(line.variantId)).reservedQty).toBe(before.reservedQty);
  });

  it("bounds the mock's unresponsive provider the same way (A-132)", async () => {
    const { shopper, session } = await readySession('taal-bar-stool');

    mock.setScenario('unresponsive');
    mock.setBudgetMs(800);
    try {
      const started = Date.now();
      const response = await place(shopper, session.id, 'RAZORPAY');

      expect(response.status, JSON.stringify(response.body)).toBe(502);
      expect(response.body.error).toMatchObject({
        code: 'PAYMENT_PROVIDER_UNAVAILABLE',
        details: { outcome: 'UNKNOWN' },
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(700);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(
        (await prisma.order.findFirstOrThrow({ where: { cartId: session.cartId } })).status,
      ).toBe('PAYMENT_FAILED');
    } finally {
      mock.setScenario('success');
      mock.setBudgetMs(null);
    }
  });

  it('refuses cash on delivery at a pincode that does not offer it', async () => {
    const { shopper, session } = await readySession('neel-single-seater-sofa', {
      address: BHUBANESWAR,
    });

    expect(session.codAvailable).toBe(false);
    expect(session.methods.find((method) => method.provider === 'COD')).toEqual({
      provider: 'COD',
      label: 'Cash on delivery',
      isAvailable: false,
      unavailableReason: 'Not offered at this pincode',
      unavailableCode: 'PINCODE',
      // A-037: no COD fee is set, so paying on delivery costs what the breakdown says.
      feePaise: 0,
      grandTotalPaise: session.breakdown.grandTotalPaise,
    });

    const response = await place(shopper, session.id, 'COD');
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      success: false,
      error: {
        code: 'COD_UNAVAILABLE',
        message: 'Cash on delivery is not offered at that pincode',
      },
    });
    expect(await prisma.order.count({ where: { cartId: session.cartId } })).toBe(0);
  });

  it('says by code why a payment method is not offered, and null when it is (BC-37)', async () => {
    const small = await readySession('mahseer-counter-stool');
    expect(
      small.session.methods.map((method) => [method.provider, method.unavailableCode]),
    ).toEqual([
      ['RAZORPAY', null],
      ['COD', null],
    ]);

    // Four storage benches are above the seeded COD limit of ₹50,000 (A-037: the admin's setting).
    const large = await readySession('konark-storage-bench', { qty: 4 });
    expect(large.session.breakdown.grandTotalPaise).toBeGreaterThan(5_000_000);
    expect(large.session.methods.find((method) => method.provider === 'COD')).toMatchObject({
      isAvailable: false,
      unavailableReason: 'This order is too large for cash on delivery',
      unavailableCode: 'LIMIT',
    });
  });

  it('refuses to verify a payment for a provider order nobody is waiting on', async () => {
    const stray = await mock.createOrder({
      amountPaise: 123_400,
      currency: 'INR',
      receipt: `stray-${TAG}`,
    });
    const completed = mock.simulateCheckout(stray.providerOrderId);

    const unknown = await request(app).post(`${API}/checkout/verify`).send(completed);
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({
      success: false,
      error: { code: 'NOT_FOUND', details: { providerOrderId: stray.providerOrderId } },
    });

    const forged = await request(app)
      .post(`${API}/checkout/verify`)
      .send({ ...completed, signature: 'f'.repeat(completed.signature.length) });
    expect(forged.status).toBe(400);
    expect(forged.body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');

    expect(await prisma.payment.count({ where: { providerOrderId: stray.providerOrderId } })).toBe(
      0,
    );
  });
});

/* ----------------------------- giving up a checkout moves only a session nobody is placing (S1) */

describe('giving up a checkout moves only a session nobody is placing (S1)', () => {
  it('answers 409 to an abandon while the order is being placed, and the placement keeps its session and order', async () => {
    const { shopper, session } = await readySession('vani-dining-bench');
    const createOrder = mock.createOrder.bind(mock);
    let reached!: () => void;
    const inside = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const mayFinish = new Promise<void>((resolve) => (release = resolve));
    // The placement has written its order and holds the session while it asks Razorpay.
    vi.spyOn(mock, 'createOrder').mockImplementationOnce(async (input) => {
      reached();
      await mayFinish;
      return createOrder(input);
    });

    const placing = place(shopper, session.id, 'RAZORPAY');
    await inside;
    const abandoned = await shopper.post(`/checkout/${session.id}/abandon`, {});
    release();
    const placed = await placing;

    expect(abandoned.status, JSON.stringify(abandoned.body)).toBe(409);
    expect(abandoned.body.error).toMatchObject({
      code: 'CHECKOUT_PLACEMENT_IN_PROGRESS',
      details: { sessionId: session.id },
    });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const orderId = placed.body.data.orderId as string;
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
      'PENDING_PAYMENT',
    );
    expect(
      await prisma.checkoutSession.findUniqueOrThrow({ where: { id: session.id } }),
    ).toMatchObject({ status: 'ACTIVE', orderId });

    // Once the placement has let go, the same abandon gives the order up.
    const again = await shopper.post(`/checkout/${session.id}/abandon`, {});
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.data).toEqual({ released: true });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
      'PAYMENT_FAILED',
    );
  });

  it('leaves a session that already ended as it ended, and gives up one a dead placement held', async () => {
    const ended = await readySession('veda-armchair');
    await prisma.checkoutSession.update({
      where: { id: ended.session.id },
      data: { status: 'EXPIRED' },
    });
    const late = await ended.shopper.post(`/checkout/${ended.session.id}/abandon`, {});
    expect(late.status, JSON.stringify(late.body)).toBe(200);
    expect(
      (await prisma.checkoutSession.findUniqueOrThrow({ where: { id: ended.session.id } })).status,
    ).toBe('EXPIRED');

    // A placement that died left its claim behind, past the lease.
    const dead = await readySession('konark-storage-bench');
    await prisma.checkoutSession.update({
      where: { id: dead.session.id },
      data: { status: 'PLACING', updatedAt: new Date(Date.now() - 10 * 60_000) },
    });
    const given = await dead.shopper.post(`/checkout/${dead.session.id}/abandon`, {});
    expect(given.status, JSON.stringify(given.body)).toBe(200);
    expect(
      (await prisma.checkoutSession.findUniqueOrThrow({ where: { id: dead.session.id } })).status,
    ).toBe('ABANDONED');
  });
});

/* ------------------------- a checkout whose order can no longer be paid starts over (A-080) */

describe('a checkout whose order can no longer be paid starts over (A-080)', () => {
  /** A placement the payment provider cannot open: the order it created is PAYMENT_FAILED. */
  async function failedPlacement(slug: string) {
    const ready = await readySession(slug);
    mock.setScenario('timeout');
    expect((await place(ready.shopper, ready.session.id, 'RAZORPAY')).status).toBe(504);
    mock.setScenario('success');

    const failed = await prisma.order.findFirstOrThrow({
      where: { cartId: ready.session.cartId },
    });
    expect(failed.status).toBe('PAYMENT_FAILED');
    return { ...ready, failed };
  }

  it('opens the same cart again and places a new, payable order, which a replay repeats', async () => {
    const { shopper, session, failed } = await failedPlacement('veda-armchair');

    const opened = await shopper.post('/checkout/init', {
      contact: newContact(),
      shippingAddress: MUMBAI,
      sameAsShipping: true,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body.data).toMatchObject({ id: session.id, orderId: null, orderNumber: null });

    const placed = await place(shopper, session.id, 'RAZORPAY');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data.orderId).not.toBe(failed.id);
    expect(placed.body.data).toMatchObject({
      provider: 'RAZORPAY',
      providerOrderId: expect.any(String),
      requiresPayment: true,
      prefill: { name: MUMBAI.fullName, contact: MUMBAI.phone },
    });

    // The same order on its provider order, with the shopper's details, as the first answer said.
    const replayed = await place(shopper, session.id, 'RAZORPAY');
    expect(replayed.body.data).toEqual(placed.body.data);
  });

  it('amends and places again straight after the failure', async () => {
    const { shopper, session, failed } = await failedPlacement('pathshala-study-chair');

    const amended = await shopper.patch(`/checkout/${session.id}`, { customerNote: 'Second try' });
    expect(amended.status, JSON.stringify(amended.body)).toBe(200);

    const placed = await place(shopper, session.id, 'RAZORPAY');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data.orderId).not.toBe(failed.id);
    expect(await prisma.order.count({ where: { cartId: session.cartId } })).toBe(2);
  });

  it('never asks for payment on an order that closed, and places anew after it', async () => {
    const { shopper, session } = await readySession('goli-pouffe');
    const placed = await place(shopper, session.id, 'RAZORPAY');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);

    // Staff cancel the unpaid order while its checkout is still linked to it.
    await orderService.cancelForCustomer(null, placed.body.data.orderNumber, {
      reason: 'CUSTOMER_REQUEST',
    });

    // What a placement still waiting on it is told: there is nothing to pay.
    const closed = await orderRepository.findById(placed.body.data.orderId);
    expect(await checkoutService.toPlaceResult(closed!, null)).toMatchObject({
      status: 'CANCELLED',
      requiresPayment: false,
    });

    // The shopper's next placement is a new order.
    const again = await place(shopper, session.id, 'RAZORPAY');
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.data.orderId).not.toBe(placed.body.data.orderId);
    expect(again.body.data.requiresPayment).toBe(true);
  });
});

/* ----------------------------------------------------- coupon redemptions */

describe('coupon redemptions', () => {
  it('spends the coupon and converts the cart in a later follow-up when both writes fail first (S2)', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `FOLLOWUP${TAG}`.toUpperCase(),
        name: 'Follow-up retry',
        type: 'PERCENT',
        valueBp: 500,
        isStackable: true,
      },
    });
    const ready = await readySession('dridh-bonnell-mattress', { couponCode: coupon.code });
    const placed = await place(ready.shopper, ready.session.id, 'RAZORPAY');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const orderId = placed.body.data.orderId as string;

    // The database refuses both writes twice: at the confirmation, and in the worker's first run.
    // The cart's write is refused at its repository: a spy on the extended client's own delegate
    // would leave `prisma.cart.updateMany` undefined for every later test once it is restored.
    const lockWait = () => new Error('Lock wait timeout exceeded; try restarting transaction');
    vi.spyOn(couponRedemptionService, 'confirm')
      .mockRejectedValueOnce(lockWait())
      .mockRejectedValueOnce(lockWait());
    vi.spyOn(cartRepository, 'markConverted')
      .mockRejectedValueOnce(lockWait())
      .mockRejectedValueOnce(lockWait());

    const paid = await ready.shopper.post(
      '/checkout/verify',
      mock.simulateCheckout(placed.body.data.providerOrderId as string),
    );
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.data.outcome).toBe('CONFIRMED');
    await processFollowUps();

    // Not done: due again after its back-off, with the reason kept for the attention queue.
    const failed = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(failed.followUpAt).not.toBeNull();
    expect(failed.followUpError).toContain('Lock wait timeout');

    // The worker's run after the back-off spends the coupon and converts the cart.
    expect(await orderFollowUpService.runFor(orderId, new Date(Date.now() + 60 * 60_000))).toBe(
      'DONE',
    );
    expect((await prisma.couponRedemption.findFirstOrThrow({ where: { orderId } })).status).toBe(
      'CONFIRMED',
    );
    expect(
      (await prisma.cart.findUniqueOrThrow({ where: { id: ready.session.cartId } })).status,
    ).toBe('CONVERTED');
  });

  it('gives a coupon slot back from a closed order whose release failed, at the next reconciliation (L5, S2)', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `ORPHAN${TAG}`.toUpperCase(),
        name: 'Orphan slot',
        type: 'FIXED',
        valuePaise: 10_000,
        usageLimit: 5,
        isStackable: true,
      },
    });
    const ready = await readySession('choti-balcony-set', { couponCode: coupon.code });
    const placed = await place(ready.shopper, ready.session.id, 'RAZORPAY');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const orderId = placed.body.data.orderId as string;
    const usedCount = async () =>
      (await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount;
    expect(await usedCount()).toBe(1);

    // The shopper gives up, and the database refuses the coupon's release.
    vi.spyOn(couponRedemptionService, 'release').mockRejectedValueOnce(
      new Error('Lock wait timeout exceeded; try restarting transaction'),
    );
    const abandoned = await ready.shopper.post(`/checkout/${ready.session.id}/abandon`, {});
    expect(abandoned.status, JSON.stringify(abandoned.body)).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
      'PAYMENT_FAILED',
    );
    const redemption = () => prisma.couponRedemption.findFirstOrThrow({ where: { orderId } });
    expect((await redemption()).status).toBe('RESERVED');

    await reconciliationService.run();

    expect((await redemption()).status).toBe('RELEASED');
    expect(await usedCount()).toBe(0);
  });

  it('shows the admin each redemption of a coupon as it moves from reserved to confirmed', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `REDEEM${TAG}`.toUpperCase(),
        name: 'Redemption ledger',
        type: 'PERCENT',
        valueBp: 500,
        isStackable: true,
      },
    });

    const first = await readySession('dridh-bonnell-mattress', { couponCode: coupon.code });
    const placed = await place(first.shopper, first.session.id, 'RAZORPAY');
    expect(placed.status).toBe(201);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.body.data.orderId } });
    expect(order.couponCode).toBe(coupon.code);
    expect(order.discountPaise).toBeGreaterThan(0);

    const detail = await as(superAdmin).get(`/admin/pricing/coupons/${coupon.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.redemptions).toEqual({ reserved: 1, confirmed: 0, released: 0 });

    const reserved = await as(superAdmin).get(`/admin/pricing/coupons/${coupon.id}/redemptions`);
    expect(reserved.status).toBe(200);
    expect(reserved.body.success).toBe(true);
    expect(reserved.body.data).toHaveLength(1);
    expect(reserved.body.data[0]).toMatchObject({
      couponId: coupon.id,
      orderId: order.id,
      status: 'RESERVED',
      amountPaise: order.discountPaise,
      confirmedAt: null,
    });

    const paid = await first.shopper.post(
      '/checkout/verify',
      mock.simulateCheckout(placed.body.data.providerOrderId as string),
    );
    expect(paid.status).toBe(200);

    const second = await readySession('dridh-bonnell-mattress', { couponCode: coupon.code });
    const placedAgain = await place(second.shopper, second.session.id, 'RAZORPAY');
    expect(placedAgain.status).toBe(201);

    const after = await as(superAdmin).get(`/admin/pricing/coupons/${coupon.id}`);
    expect(after.body.data.redemptions).toEqual({ reserved: 1, confirmed: 1, released: 0 });

    // Newest first: the second order's hold, then the first order's spent use.
    const listed = await as(superAdmin).get(`/admin/pricing/coupons/${coupon.id}/redemptions`);
    expect(
      (listed.body.data as { orderId: string; status: string }[]).map((row) => [
        row.orderId,
        row.status,
      ]),
    ).toStrictEqual([
      [placedAgain.body.data.orderId, 'RESERVED'],
      [order.id, 'CONFIRMED'],
    ]);
    expect(listed.body.data[1].confirmedAt).not.toBeNull();
  });

  it('refuses a first-order coupon at reservation once the buyer has an order behind them', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `FIRSTONLY${TAG}`.toUpperCase(),
        name: 'First order only',
        type: 'FIXED',
        valuePaise: 10_000,
        usageLimit: 10,
        firstOrderOnly: true,
        isStackable: true,
      },
    });

    // A customer whose earlier order went through (placed, awaiting payment).
    const returning = await customer('returning');
    await as(returning)
      .post('/cart/items')
      .send({ ...(await lineOf('choti-balcony-set')), qty: 1 });
    const init = await as(returning)
      .post('/checkout/init')
      .send({ shippingAddress: MUMBAI, sameAsShipping: true });
    expect(init.status).toBe(201);
    const earlier = await as(returning)
      .post(`/checkout/${init.body.data.id}/place`)
      .send({ paymentProvider: 'RAZORPAY' });
    expect(earlier.status).toBe(201);
    const email = (await prisma.customer.findUniqueOrThrow({ where: { id: returning.id } })).email!;

    // Signed in, or as a guest giving the account's verified email: the same returning buyer.
    for (const buyer of [{ customerId: returning.id }, { contact: { email } }]) {
      await expect(
        couponRedemptionService.reserve({ couponId: coupon.id, amountPaise: 10_000, ...buyer }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'COUPON_NOT_ELIGIBLE',
        details: { couponId: coupon.id, rejectionCode: 'FIRST_ORDER_ONLY' },
      });
    }

    // Refused before anything was taken: the slot is still there for a genuine first order.
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(0);
    expect(await prisma.couponRedemption.count({ where: { couponId: coupon.id } })).toBe(0);

    const newcomer = await customer('newcomer');
    const held = await couponRedemptionService.reserve({
      couponId: coupon.id,
      customerId: newcomer.id,
      amountPaise: 10_000,
    });
    expect(held).toMatchObject({
      couponId: coupon.id,
      customerId: newcomer.id,
      status: 'RESERVED',
    });
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(1);
  });

  it('gives the last use of a coupon to one of two racing checkouts; the other keeps nothing held', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `LASTONE${TAG}`.toUpperCase(),
        name: 'The last use',
        type: 'FIXED',
        valuePaise: 20_000,
        usageLimit: 1,
        isStackable: true,
      },
    });

    // Both checkouts were quoted while the coupon still had its one use.
    const late = await readySession('vishram-storage-ottoman', { couponCode: coupon.code });
    const early = await readySession('jhula-balcony-swing', { couponCode: coupon.code });
    expect(late.session.breakdown.appliedCouponCode).toBe(coupon.code);
    expect(early.session.breakdown.appliedCouponCode).toBe(coupon.code);
    const lateBefore = await variantRow(late.line.variantId);

    // The late placement has priced the coupon and created its order; hold it before it holds stock.
    const realTakeHolds = checkoutService.takeHolds.bind(checkoutService);
    let lateInside!: () => void;
    const lateReached = new Promise<void>((resolve) => (lateInside = resolve));
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    vi.spyOn(checkoutService, 'takeHolds').mockImplementationOnce(async (...args) => {
      lateInside();
      await gate;
      return realTakeHolds(...args);
    });

    const lateResponse = place(late.shopper, late.session.id, 'RAZORPAY');
    await lateReached;
    const earlyResponse = await place(early.shopper, early.session.id, 'RAZORPAY');
    resume();
    const lost = await lateResponse;

    expect(earlyResponse.status, JSON.stringify(earlyResponse.body)).toBe(201);
    expect(lost.status).toBe(409);
    expect(lost.body).toMatchObject({
      success: false,
      error: { code: 'COUPON_EXHAUSTED', details: { couponId: coupon.id, usageLimit: 1 } },
    });

    // The loser handed back the unit it had already put on hold.
    expect((await variantRow(late.line.variantId)).reservedQty).toBe(lateBefore.reservedQty);
    expect(
      await prisma.stockReservation.count({
        where: { variantId: late.line.variantId, status: 'RESERVED' },
      }),
    ).toBe(0);

    // One use, and it is the winner's.
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(1);
    const redemptions = await prisma.couponRedemption.findMany({ where: { couponId: coupon.id } });
    expect(redemptions.map((row) => [row.orderId, row.status])).toStrictEqual([
      [earlyResponse.body.data.orderId, 'RESERVED'],
    ]);
  });
});

describe('the uses of an automatic discount rule (F2)', () => {
  const anyCart = JSON.stringify({
    match: 'ALL',
    conditions: [{ field: 'cartItemCount', operator: 'GREATER_OR_EQUAL', value: 1 }],
  });

  /** A whole-cart rule every cart meets, live only during the test that makes it. */
  const ruleFor = (code: string, usageLimit: number, valuePaise: number) =>
    prisma.discountRule.create({
      data: {
        code: `${code}_${TAG}`.toUpperCase(),
        name: `Rule uses ${code}`,
        scope: 'CART',
        conditionsJson: anyCart,
        actionsJson: JSON.stringify([{ type: 'FIXED', valuePaise }]),
        usageLimit,
      },
    });

  const retire = (id: string) =>
    prisma.discountRule.update({ where: { id }, data: { isActive: false, deletedAt: new Date() } });

  const usedCountOf = async (id: string) =>
    (await prisma.discountRule.findUniqueOrThrow({ where: { id } })).usedCount;

  const usesOf = async (ruleId: string) =>
    (
      await prisma.discountRuleRedemption.findMany({
        where: { ruleId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
    ).map((row) => [row.orderId, row.status]);

  it("gives a rule's last use to one of two racing checkouts; the other is priced again without it", async () => {
    const rule = await ruleFor('LASTRULE', 1, 20_000);
    try {
      // Both checkouts were quoted while the rule still had its one use.
      const late = await readySession('konark-storage-bench');
      const early = await readySession('neel-single-seater-sofa');
      expect(late.session.breakdown.appliedRuleIds).toContain(rule.id);
      expect(early.session.breakdown.appliedRuleIds).toContain(rule.id);
      const lateBefore = await variantRow(late.line.variantId);

      // The late placement has priced the rule and created its order; hold it before its holds.
      const realTakeHolds = checkoutService.takeHolds.bind(checkoutService);
      let lateInside!: () => void;
      const lateReached = new Promise<void>((resolve) => (lateInside = resolve));
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => (resume = resolve));
      vi.spyOn(checkoutService, 'takeHolds').mockImplementationOnce(async (...args) => {
        lateInside();
        await gate;
        return realTakeHolds(...args);
      });

      const lateResponse = place(late.shopper, late.session.id, 'RAZORPAY');
      await lateReached;
      const earlyResponse = await place(early.shopper, early.session.id, 'RAZORPAY');
      resume();
      const lost = await lateResponse;

      // One order is discounted: the winner's.
      expect(earlyResponse.status, JSON.stringify(earlyResponse.body)).toBe(201);
      const won = await prisma.order.findUniqueOrThrow({
        where: { id: earlyResponse.body.data.orderId },
      });
      expect(JSON.parse(won.appliedRuleIdsJson ?? '[]')).toContain(rule.id);
      expect(won.discountPaise).toBeGreaterThanOrEqual(20_000);

      // The other was priced with a use that is gone: nothing placed, priced again without it.
      expect(lost.status, JSON.stringify(lost.body)).toBe(409);
      expect(lost.body.error.code).toBe('PRICE_CHANGED');
      const { details } = lost.body.error;
      expect(details.breakdown.appliedRuleIds).not.toContain(rule.id);
      expect(details.currentTotalPaise).toBeGreaterThan(details.previousTotalPaise);
      expect(
        (await prisma.checkoutSession.findUniqueOrThrow({ where: { id: late.session.id } }))
          .orderId,
      ).toBeNull();
      expect((await variantRow(late.line.variantId)).reservedQty).toBe(lateBefore.reservedQty);

      expect(await usedCountOf(rule.id)).toBe(1);
      expect(await usesOf(rule.id)).toStrictEqual([[won.id, 'RESERVED']]);

      // The next quote no longer offers it.
      const quoted = await request(app)
        .post(`${API}/pricing/quote`)
        .send({ items: [{ slug: 'konark-storage-bench', qty: 1 }] });
      expect(quoted.status, JSON.stringify(quoted.body)).toBe(200);
      expect(quoted.body.data.appliedRuleIds).not.toContain(rule.id);
    } finally {
      await retire(rule.id);
    }
  });

  it("keeps a confirmed order's use, and hands an unpaid order's back once however many releases race", async () => {
    const rule = await ruleFor('KEPTRULE', 5, 10_000);
    try {
      const paidCheckout = await readySession('veda-armchair');
      const paid = await place(paidCheckout.shopper, paidCheckout.session.id, 'RAZORPAY');
      expect(paid.status, JSON.stringify(paid.body)).toBe(201);
      const verified = await paidCheckout.shopper.post(
        '/checkout/verify',
        mock.simulateCheckout(paid.body.data.providerOrderId as string),
      );
      expect(verified.status, JSON.stringify(verified.body)).toBe(200);

      const unpaidCheckout = await readySession('karya-office-chair');
      const unpaid = await place(unpaidCheckout.shopper, unpaidCheckout.session.id, 'RAZORPAY');
      expect(unpaid.status, JSON.stringify(unpaid.body)).toBe(201);

      expect(await usedCountOf(rule.id)).toBe(2);
      expect(await usesOf(rule.id)).toStrictEqual([
        [paid.body.data.orderId, 'CONFIRMED'],
        [unpaid.body.data.orderId, 'RESERVED'],
      ]);

      // The path that hands a coupon back, five times at once: the use goes back once.
      const unpaidOrder = (await orderRepository.findById(unpaid.body.data.orderId))!;
      await Promise.all(
        Array.from({ length: 5 }, () => checkoutService.releaseHolds(unpaidOrder, 'CANCELLED')),
      );
      // A confirmed order's use is spent: letting go of its holds keeps it.
      const paidOrder = (await orderRepository.findById(paid.body.data.orderId))!;
      await checkoutService.releaseHolds(paidOrder, 'CANCELLED');

      expect(await usedCountOf(rule.id)).toBe(1);
      expect(await usesOf(rule.id)).toStrictEqual([
        [paid.body.data.orderId, 'CONFIRMED'],
        [unpaid.body.data.orderId, 'RELEASED'],
      ]);
    } finally {
      await retire(rule.id);
    }
  });

  it("gives a closed order's rule use back at the next reconciliation when its release failed (A-276, S2)", async () => {
    const rule = await ruleFor('ORPHANRULE', 1, 10_000);
    const quote = () =>
      request(app)
        .post(`${API}/pricing/quote`)
        .send({ items: [{ slug: 'atithi-visitor-chair', qty: 1 }] });
    try {
      const ready = await readySession('atithi-visitor-chair');
      expect(ready.session.breakdown.appliedRuleIds).toContain(rule.id);
      const placed = await place(ready.shopper, ready.session.id, 'RAZORPAY');
      expect(placed.status, JSON.stringify(placed.body)).toBe(201);
      const orderId = placed.body.data.orderId as string;
      expect(await usedCountOf(rule.id)).toBe(1);

      // The shopper gives up, and the database refuses the release of the rule's use.
      vi.spyOn(discountRuleRedemptionService, 'release').mockRejectedValueOnce(
        new Error('Lock wait timeout exceeded; try restarting transaction'),
      );
      const abandoned = await ready.shopper.post(`/checkout/${ready.session.id}/abandon`, {});
      expect(abandoned.status, JSON.stringify(abandoned.body)).toBe(200);
      expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
        'PAYMENT_FAILED',
      );
      expect(await usesOf(rule.id)).toStrictEqual([[orderId, 'RESERVED']]);
      // The closed order still holds the rule's one use, so no quote offers it.
      const held = await quote();
      expect(held.status, JSON.stringify(held.body)).toBe(200);
      expect(held.body.data.appliedRuleIds).not.toContain(rule.id);

      await reconciliationService.run();

      expect(await usesOf(rule.id)).toStrictEqual([[orderId, 'RELEASED']]);
      expect(await usedCountOf(rule.id)).toBe(0);
      const offered = await quote();
      expect(offered.status, JSON.stringify(offered.body)).toBe(200);
      expect(offered.body.data.appliedRuleIds).toContain(rule.id);

      // The rule applies again: the next order takes the use it got back, and only once.
      const next = await readySession('atithi-visitor-chair');
      expect(next.session.breakdown.appliedRuleIds).toContain(rule.id);
      const placedNext = await place(next.shopper, next.session.id, 'RAZORPAY');
      expect(placedNext.status, JSON.stringify(placedNext.body)).toBe(201);
      await reconciliationService.run();
      expect(await usedCountOf(rule.id)).toBe(1);
      expect(await usesOf(rule.id)).toStrictEqual([
        [orderId, 'RELEASED'],
        [placedNext.body.data.orderId, 'RESERVED'],
      ]);
    } finally {
      await retire(rule.id);
    }
  });

  it("spends a rule's use in a later follow-up when its confirmation fails first (A-276 class, S2)", async () => {
    const rule = await ruleFor('SPENDRULE', 5, 10_000);
    try {
      const ready = await readySession('sukhad-foam-mattress');
      expect(ready.session.breakdown.appliedRuleIds).toContain(rule.id);
      const placed = await place(ready.shopper, ready.session.id, 'RAZORPAY');
      expect(placed.status, JSON.stringify(placed.body)).toBe(201);
      const orderId = placed.body.data.orderId as string;

      // The database refuses the write twice: at the confirmation, and in the worker's first run.
      // Only this order's: the worker runs the other orders' follow-ups due by then as well.
      const lockWait = () => new Error('Lock wait timeout exceeded; try restarting transaction');
      const confirmUses = discountRuleRedemptionService.confirm.bind(discountRuleRedemptionService);
      let refusals = 2;
      vi.spyOn(discountRuleRedemptionService, 'confirm').mockImplementation(async (id: string) => {
        if (id === orderId && refusals > 0) {
          refusals -= 1;
          throw lockWait();
        }
        return confirmUses(id);
      });

      const paid = await ready.shopper.post(
        '/checkout/verify',
        mock.simulateCheckout(placed.body.data.providerOrderId as string),
      );
      expect(paid.status, JSON.stringify(paid.body)).toBe(200);
      expect(paid.body.data.outcome).toBe('CONFIRMED');
      await processFollowUps();

      // Not done: due again after its back-off, with the reason kept for the attention queue.
      const failed = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
      expect(failed.followUpAt).not.toBeNull();
      expect(failed.followUpError).toContain('Lock wait timeout');
      expect(await usesOf(rule.id)).toStrictEqual([[orderId, 'RESERVED']]);

      // The worker's run after the back-off spends the use.
      expect(await orderFollowUpService.runFor(orderId, new Date(Date.now() + 60 * 60_000))).toBe(
        'DONE',
      );
      expect(await usesOf(rule.id)).toStrictEqual([[orderId, 'CONFIRMED']]);
      expect(await usedCountOf(rule.id)).toBe(1);
    } finally {
      await retire(rule.id);
    }
  });
});

describe('an automatic coupon at checkout (F1)', () => {
  it('claims its use with the order like a typed code; the race for its last use prices the loser again', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `AUTOLAST${TAG}`.toUpperCase(),
        name: 'The last automatic use',
        type: 'PERCENT',
        valueBp: 1000,
        usageLimit: 1,
        isStackable: true,
        isAutoApply: true,
      },
    });

    try {
      // Neither shopper entered a code: both checkouts were quoted with the automatic coupon.
      const late = await readySession('vani-dining-bench');
      const early = await readySession('sukhad-foam-mattress');
      expect(late.session.breakdown.appliedCouponCode).toBe(coupon.code);
      expect(early.session.breakdown.appliedCouponCode).toBe(coupon.code);

      const realTakeHolds = checkoutService.takeHolds.bind(checkoutService);
      let lateInside!: () => void;
      const lateReached = new Promise<void>((resolve) => (lateInside = resolve));
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => (resume = resolve));
      vi.spyOn(checkoutService, 'takeHolds').mockImplementationOnce(async (...args) => {
        lateInside();
        await gate;
        return realTakeHolds(...args);
      });

      const lateResponse = place(late.shopper, late.session.id, 'RAZORPAY');
      await lateReached;
      const earlyResponse = await place(early.shopper, early.session.id, 'RAZORPAY');
      resume();
      const lost = await lateResponse;

      // The winner's order carries it and holds its one use, as a typed code's would.
      expect(earlyResponse.status, JSON.stringify(earlyResponse.body)).toBe(201);
      const won = await prisma.order.findUniqueOrThrow({
        where: { id: earlyResponse.body.data.orderId },
      });
      expect(won.couponCode).toBe(coupon.code);
      expect(won.discountPaise).toBeGreaterThan(0);
      const redemptions = await prisma.couponRedemption.findMany({
        where: { couponId: coupon.id },
      });
      expect(redemptions.map((row) => [row.orderId, row.status])).toStrictEqual([
        [won.id, 'RESERVED'],
      ]);
      expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(
        1,
      );

      // The shopper never chose it, so losing it is a price change, not a coupon refusal.
      expect(lost.status, JSON.stringify(lost.body)).toBe(409);
      expect(lost.body.error.code).toBe('PRICE_CHANGED');
      expect(lost.body.error.details.breakdown.appliedCouponCode).toBeUndefined();
      expect(lost.body.error.details.currentTotalPaise).toBeGreaterThan(
        lost.body.error.details.previousTotalPaise,
      );
    } finally {
      await prisma.coupon.update({
        where: { id: coupon.id },
        data: { isActive: false, deletedAt: new Date() },
      });
    }
  });
});

describe('placing an order is one transaction (A-027)', () => {
  const heldOn = (variantId: string) =>
    prisma.stockReservation.count({ where: { variantId, status: 'RESERVED' } });

  it('takes nothing when a write fails part-way: no order, no hold, no coupon slot', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `ATOMIC${TAG}`.toUpperCase(),
        name: 'All or nothing',
        type: 'FIXED',
        valuePaise: 10_000,
        usageLimit: 5,
        isStackable: true,
      },
    });
    const ready = await readySession('vani-dining-bench', { couponCode: coupon.code });
    const before = await variantRow(ready.line.variantId);
    const heldBefore = await heldOn(ready.line.variantId);

    // The split's rows fail to write: after the order, its holds and its coupon slot were taken.
    const failing = vi
      .spyOn(splitAllocationRepository, 'createMany')
      .mockRejectedValueOnce(new Error('Lock wait timeout exceeded; try restarting transaction'));
    let refused: request.Response;
    try {
      refused = await place(ready.shopper, ready.session.id, 'RAZORPAY');
    } finally {
      failing.mockRestore();
    }

    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect((await variantRow(ready.line.variantId)).reservedQty).toBe(before.reservedQty);
    expect(await heldOn(ready.line.variantId)).toBe(heldBefore);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(0);
    expect(await prisma.order.count({ where: { couponCode: coupon.code } })).toBe(0);
    expect((await checkoutSessionRepository.findById(ready.session.id))?.orderId).toBeNull();

    // Nothing to clean up, so the shopper simply places it again.
    const placed = await place(ready.shopper, ready.session.id, 'RAZORPAY');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect((await variantRow(ready.line.variantId)).reservedQty).toBe(before.reservedQty + 1);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(1);
  });

  it('holds nothing when the split cannot be computed (no active primary account)', async () => {
    const ready = await readySession('veda-armchair');
    const before = await variantRow(ready.line.variantId);
    const heldBefore = await heldOn(ready.line.variantId);
    const primary = await prisma.splitAccount.findFirstOrThrow({ where: { isPrimary: true } });
    await prisma.splitAccount.update({ where: { id: primary.id }, data: { isActive: false } });
    let refused: request.Response;
    try {
      refused = await place(ready.shopper, ready.session.id, 'RAZORPAY');
    } finally {
      await prisma.splitAccount.update({ where: { id: primary.id }, data: { isActive: true } });
    }

    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect((await variantRow(ready.line.variantId)).reservedQty).toBe(before.reservedQty);
    expect(await heldOn(ready.line.variantId)).toBe(heldBefore);
    expect((await checkoutSessionRepository.findById(ready.session.id))?.orderId).toBeNull();
  });

  it('expires a placement that died as DRAFT, gives its holds back, and reports stock out of step', async () => {
    const ready = await readySession('karya-office-chair');
    const placed = await place(ready.shopper, ready.session.id, 'RAZORPAY');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const orderId = placed.body.data.orderId as string;
    const before = await variantRow(ready.line.variantId);
    // What a placement that died part-way used to leave: a DRAFT order holding its units.
    await prisma.order.update({
      where: { id: orderId },
      data: { status: 'DRAFT', createdAt: new Date(Date.now() - 10 * 60_000) },
    });
    // And a variant whose reserved count drifted from its holds.
    const drifted = await variantRow((await lineOf('goli-pouffe')).variantId);
    await prisma.productVariant.update({
      where: { id: drifted.id },
      data: { reservedQty: { increment: 3 } },
    });

    try {
      const report = await reconciliationService.run();

      expect(report.draftsExpired).toBeGreaterThanOrEqual(1);
      expect(report.reservedMismatches).toContainEqual(
        expect.objectContaining({ variantId: drifted.id, reservedQty: drifted.reservedQty + 3 }),
      );
    } finally {
      await prisma.productVariant.update({
        where: { id: drifted.id },
        data: { reservedQty: { decrement: 3 } },
      });
    }
    expect(await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({
      status: 'EXPIRED',
    });
    expect(await prisma.stockReservation.count({ where: { orderId, status: 'RESERVED' } })).toBe(0);
    expect((await variantRow(ready.line.variantId)).reservedQty).toBe(before.reservedQty - 1);
  });
});

/* ---------------------------------------------------- payment settings (A-037) */

describe('the admin payment settings are in effect (A-037)', () => {
  type Settings = Record<string, unknown>;
  let original: Settings;

  const settings = (body: Settings) => as(superAdmin).put('/admin/payments/settings').send(body);

  const methodOf = (session: CheckoutBody, provider: string) =>
    session.methods.find((method) => method.provider === provider)!;

  beforeAll(async () => {
    const read = await as(superAdmin).get('/admin/payments/settings');
    expect(read.status).toBe(200);
    const writable: Settings = { ...(read.body.data as Settings) };
    delete writable.availability;
    delete writable.autoConfirmCod;
    original = writable;
  });

  afterEach(async () => {
    const restored = await settings(original);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
  });

  it('switching COD off stops it at once: methods[] says DISABLED and a COD placement is 422', async () => {
    const { shopper, session } = await readySession('goli-pouffe');
    expect(methodOf(session, 'COD')).toMatchObject({ isAvailable: true, unavailableCode: null });
    // The map the storefront reads, read (and cached) before the change.
    const publicBefore = await request(app)
      .get(`${API}/settings/public`)
      .query({ group: 'payment' });
    expect(publicBefore.body.data['payment.cod.enabled']).toBe(true);

    const saved = await settings({ codEnabled: false });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data.codEnabled).toBe(false);

    const read = (await shopper.get(`/checkout/${session.id}`)).body.data as CheckoutBody;
    expect(methodOf(read, 'COD')).toMatchObject({
      isAvailable: false,
      unavailableReason: 'Cash on delivery is switched off',
      unavailableCode: 'DISABLED',
    });
    expect(read.codAvailable).toBe(false);

    const placed = await place(shopper, session.id, 'COD');
    expect(placed.status, JSON.stringify(placed.body)).toBe(422);
    expect(placed.body.error.code).toBe('COD_UNAVAILABLE');
    // UX-58: the method the shopper chose is the field to change.
    expect(placed.body.error.details).toMatchObject({ field: 'paymentProvider' });
    expect(await prisma.order.count({ where: { cartId: session.cartId } })).toBe(0);

    const publicAfter = await request(app)
      .get(`${API}/settings/public`)
      .query({ group: 'payment' });
    expect(publicAfter.body.data['payment.cod.enabled']).toBe(false);
  });

  it('takes the COD limit and the list of methods from the settings', async () => {
    const { shopper, session } = await readySession('taal-bar-stool');
    const total = session.breakdown.grandTotalPaise;

    expect((await settings({ codMaxOrderPaise: total - 100 })).status).toBe(200);
    const limited = (await shopper.get(`/checkout/${session.id}`)).body.data as CheckoutBody;
    expect(methodOf(limited, 'COD')).toMatchObject({
      isAvailable: false,
      unavailableCode: 'LIMIT',
    });
    const tooLarge = await place(shopper, session.id, 'COD');
    expect(tooLarge.status, JSON.stringify(tooLarge.body)).toBe(422);
    expect(tooLarge.body.error).toMatchObject({
      code: 'COD_LIMIT_EXCEEDED',
      details: { maxPaise: total - 100, amountPaise: total, field: 'paymentProvider' },
    });

    expect((await settings({ codMaxOrderPaise: total, methodsEnabled: ['COD'] })).status).toBe(200);
    const codOnly = (await shopper.get(`/checkout/${session.id}`)).body.data as CheckoutBody;
    expect(methodOf(codOnly, 'RAZORPAY')).toMatchObject({
      isAvailable: false,
      unavailableReason: 'Online payment is switched off',
      unavailableCode: 'DISABLED',
    });
    expect(methodOf(codOnly, 'COD')).toMatchObject({ isAvailable: true, unavailableCode: null });
    const online = await place(shopper, session.id, 'RAZORPAY');
    expect(online.status, JSON.stringify(online.body)).toBe(422);
    expect(online.body.error.code).toBe('ONLINE_PAYMENT_UNAVAILABLE');
    expect(online.body.error.details).toMatchObject({ field: 'paymentProvider' });
    expect(await prisma.order.count({ where: { cartId: session.cartId } })).toBe(0);

    // At exactly the limit, cash on delivery is offered and places.
    const placed = await place(shopper, session.id, 'COD');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
  });

  it("holds stock for the admin's hold minutes, in the session and on the unpaid order", async () => {
    expect((await settings({ holdMinutes: 7 })).status).toBe(200);
    const before = Date.now();
    const { shopper, session } = await readySession('chai-balcony-table');
    const after = Date.now();
    expect(Date.parse(session.expiresAt)).toBeGreaterThanOrEqual(before + 7 * 60_000);
    expect(Date.parse(session.expiresAt)).toBeLessThanOrEqual(after + 7 * 60_000);

    const placed = await place(shopper, session.id, 'RAZORPAY');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: placed.body.data.orderId as string },
    });
    expect(order.expiresAt!.getTime() - order.placedAt!.getTime()).toBe(7 * 60_000);
  });

  it('charges the COD fee with delivery on COD orders only, taxed like delivery', async () => {
    expect((await settings({ codFeePaise: 4_900 })).status).toBe(200);
    const { shopper, session } = await readySession('bindu-side-table');
    const base = session.breakdown;

    expect(methodOf(session, 'RAZORPAY')).toMatchObject({
      feePaise: 0,
      grandTotalPaise: base.grandTotalPaise,
    });
    const cod = methodOf(session, 'COD');
    expect(cod.feePaise).toBe(4_900);

    const placed = await place(shopper, session.id, 'COD');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data.amountPaise).toBe(cod.grandTotalPaise);

    const order = await prisma.order.findUniqueOrThrow({
      where: { id: placed.body.data.orderId as string },
      include: { items: true },
    });
    expect(order.grandTotalPaise).toBe(cod.grandTotalPaise);
    expect(order.shippingPaise).toBe(base.shippingPaise + 4_900);
    // An incidental charge takes the goods' tax: the line's rate on the fee, to the paisa.
    const rateBp = order.items[0]!.taxRateBp;
    expect(
      Math.abs(order.taxPaise - base.taxPaise - (4_900 * rateBp) / 10_000),
    ).toBeLessThanOrEqual(1);
    const frozen = JSON.parse(order.breakdownJson) as {
      codFeePaise?: number;
      components: { code: string; kind: string; amountPaise: number }[];
    };
    expect(frozen.codFeePaise).toBe(4_900);
    expect(frozen.components).toContainEqual(
      expect.objectContaining({ code: 'COD_FEE', kind: 'SHIPPING', amountPaise: 4_900 }),
    );
  });

  it('answers a COD fee changed mid-checkout with PRICE_CHANGED, never a total nobody saw', async () => {
    const { shopper, session } = await readySession('mahseer-counter-stool');
    expect((await settings({ codFeePaise: 2_500 })).status).toBe(200);

    const placed = await place(shopper, session.id, 'COD');
    expect(placed.status, JSON.stringify(placed.body)).toBe(409);
    expect(placed.body.error.code).toBe('PRICE_CHANGED');
    expect(await prisma.order.count({ where: { cartId: session.cartId } })).toBe(0);

    const read = (await shopper.get(`/checkout/${session.id}`)).body.data as CheckoutBody;
    expect(read.priceChanged).toBe(true);
    expect(methodOf(read, 'COD').feePaise).toBe(2_500);
  });

  it('splits only the orders placed while the split switch is on', async () => {
    const on = await readySession('nilgiri-rocking-chair');
    const split = await place(on.shopper, on.session.id, 'RAZORPAY');
    expect(split.status, JSON.stringify(split.body)).toBe(201);
    expect(
      await splitAllocationRepository.forOrder(split.body.data.orderId as string),
    ).not.toHaveLength(0);

    expect((await settings({ splitEnabled: false })).status).toBe(200);
    const off = await readySession('pathshala-study-chair');
    const unsplit = await place(off.shopper, off.session.id, 'RAZORPAY');
    expect(unsplit.status, JSON.stringify(unsplit.body)).toBe(201);
    expect(await splitAllocationRepository.forOrder(unsplit.body.data.orderId as string)).toEqual(
      [],
    );
  });

  it('lets a shopper cancel a confirmed order only inside the window; staff may at any time', async () => {
    expect((await settings({ cancellationWindowHours: 2 })).status).toBe(200);
    const buyer = await customer('window');
    await as(buyer)
      .post('/cart/items')
      .send({ ...(await lineOf('atithi-visitor-chair')), qty: 1 });
    const init = await as(buyer)
      .post('/checkout/init')
      .send({ shippingAddress: MUMBAI, sameAsShipping: true });
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    const placed = await as(buyer)
      .post(`/checkout/${init.body.data.id}/place`)
      .send({ paymentProvider: 'COD' });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const number = encodeURIComponent(placed.body.data.orderNumber as string);
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: placed.body.data.orderId as string },
    });
    expect(order.status).toBe('CONFIRMED');

    const open = (await as(buyer).get(`/me/orders/${number}`)).body.data;
    expect(open).toMatchObject({ cancellable: true, cancelBlockedReason: null });
    expect(Date.parse(open.cancellableUntil as string)).toBe(
      order.placedAt!.getTime() + 2 * 3_600_000,
    );

    // Placed three hours ago: past a two-hour window.
    await prisma.order.update({
      where: { id: order.id },
      data: { placedAt: new Date(Date.now() - 3 * 3_600_000) },
    });
    const closed = (await as(buyer).get(`/me/orders/${number}`)).body.data;
    expect(closed).toMatchObject({
      cancellable: false,
      cancelBlockedReason: 'WINDOW_CLOSED',
      cancellableUntil: null,
    });
    const refused = await as(buyer).post(`/me/orders/${number}/cancel`).send({});
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'ORDER_NOT_CANCELLABLE',
      message:
        'Orders can be cancelled online within 2 hours of being placed, and this one is past ' +
        'that. Contact us and we will help.',
      details: { reason: 'WINDOW_CLOSED' },
    });

    // Zero hours: a shopper never cancels a confirmed order online.
    expect((await settings({ cancellationWindowHours: 0 })).status).toBe(200);
    const never = await as(buyer).post(`/me/orders/${number}/cancel`).send({});
    expect(never.status).toBe(409);
    expect(never.body.error.message).toBe(
      'Orders cannot be cancelled online. Contact us and we will help.',
    );

    // Staff are never held to it.
    const staff = await as(superAdmin)
      .post(`/admin/orders/${order.id}/cancel`)
      .send({ reason: 'CUSTOMER_REQUEST' });
    expect(staff.status, JSON.stringify(staff.body)).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'CANCELLED',
    );
  });

  it('publishes the window the cancel enforces, whatever its row holds (BC-75)', async () => {
    const KEY = 'order.cancellation_window_hours';
    /** What the storefront reads: the whole public map, and the `order` group alone. */
    const published = async () => {
      const all = await request(app).get(`${API}/settings/public`);
      const group = await request(app).get(`${API}/settings/public`).query({ group: 'order' });
      expect(all.status, JSON.stringify(all.body)).toBe(200);
      expect(group.body.data[KEY], 'the group answers the same').toEqual(all.body.data[KEY]);
      return all.body.data[KEY] as unknown;
    };
    /** What the cancel holds a shopper to: the payment settings as checkout reads them. */
    const enforced = async () =>
      ((await as(superAdmin).get('/admin/payments/settings')).body.data as Settings)
        .cancellationWindowHours;

    // The admin's window, at once: the settings write drops the public map.
    expect((await settings({ cancellationWindowHours: 6 })).status).toBe(200);
    expect(await enforced()).toBe(6);
    expect(await published()).toBe(6);

    // A row nobody can read: the cancel holds shoppers to the default window, and says that one.
    await prisma.appSetting.update({ where: { key: KEY }, data: { value: 'six' } });
    await settingService.invalidate();
    expect(await enforced()).toBe(DEFAULT_CANCELLATION_WINDOW_HOURS);
    expect(await published()).toBe(DEFAULT_CANCELLATION_WINDOW_HOURS);

    // No row at all (an install whose seed never wrote it): the same.
    await prisma.appSetting.delete({ where: { key: KEY } });
    await settingService.invalidate();
    expect(await enforced()).toBe(DEFAULT_CANCELLATION_WINDOW_HOURS);
    expect(await published()).toBe(DEFAULT_CANCELLATION_WINDOW_HOURS);
  });

  it('refuses to switch on a COD confirmation hold that does not exist', async () => {
    const refused = await settings({ autoConfirmCod: false });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'SETTING_NOT_AVAILABLE',
      details: { field: 'autoConfirmCod' },
    });

    const read = await as(superAdmin).get('/admin/payments/settings');
    expect(read.body.data).toMatchObject({
      autoConfirmCod: true,
      availability: { onlinePayments: true, split: true },
    });
  });
});

/* ------------------------------------------------- guest cash on delivery (A-026) */

describe('guest cash on delivery is capped and can ask for a confirmed number (A-026)', () => {
  type Settings = Record<string, unknown>;
  let original: Settings;

  const settings = (body: Settings) => as(superAdmin).put('/admin/payments/settings').send(body);

  const methodOf = (session: CheckoutBody, provider: string) =>
    session.methods.find((method) => method.provider === provider)!;

  /** A guest - a fresh browser unless one is passed - with one item and an open checkout. */
  async function codSession(
    slug: string,
    contact: { email?: string; phone?: string },
    shopper = new Shopper(),
  ): Promise<{ shopper: Shopper; session: CheckoutBody }> {
    const added = await shopper.post('/cart/items', { ...(await lineOf(slug)), qty: 1 });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const init = await shopper.post('/checkout/init', {
      contact,
      shippingAddress: MUMBAI,
      sameAsShipping: true,
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    return { shopper, session: init.body.data as CheckoutBody };
  }

  beforeAll(async () => {
    const read = await as(superAdmin).get('/admin/payments/settings');
    expect(read.status).toBe(200);
    const writable: Settings = { ...(read.body.data as Settings) };
    delete writable.availability;
    delete writable.autoConfirmCod;
    original = writable;
  });

  afterEach(async () => {
    const restored = await settings(original);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
  });

  it('refuses a third undelivered COD order on one phone, and takes it once one is delivered', async () => {
    const saved = await settings({
      codMaxOpenPerPhone: 2,
      codMaxOpenPerEmail: 50,
      codMaxOpenPerDevice: 50,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const phone = newContact().phone;

    const placed: string[] = [];
    for (const index of [1, 2]) {
      const { shopper, session } = await codSession('goli-pouffe', {
        phone,
        email: `cap.${TAG}.${index}@example.com`,
      });
      const response = await place(shopper, session.id, 'COD');
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      placed.push(response.body.data.orderId as string);
    }

    const third = await codSession('goli-pouffe', { phone, email: `cap.${TAG}.3@example.com` });
    expect(methodOf(third.session, 'COD')).toMatchObject({
      isAvailable: false,
      unavailableReason: 'Too many cash-on-delivery orders are waiting to be delivered',
      unavailableCode: 'OPEN_ORDER_LIMIT',
    });
    // Paying online is still offered to the same buyer.
    expect(methodOf(third.session, 'RAZORPAY')).toMatchObject({ isAvailable: true });

    const refused = await place(third.shopper, third.session.id, 'COD');
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'COD_UNAVAILABLE',
      details: { unavailableCode: 'OPEN_ORDER_LIMIT' },
    });
    expect(await prisma.order.count({ where: { cartId: third.session.cartId } })).toBe(0);

    // Delivered, an order no longer counts: the third one is taken.
    await prisma.order.update({ where: { id: placed[0]! }, data: { status: 'DELIVERED' } });
    const accepted = await place(third.shopper, third.session.id, 'COD');
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
  });

  it('lets exactly the cap through when placements for one phone race', async () => {
    expect(
      (await settings({ codMaxOpenPerPhone: 3, codMaxOpenPerEmail: 50, codMaxOpenPerDevice: 50 }))
        .status,
    ).toBe(200);
    const phone = newContact().phone;
    // One order first: every racing session is then quoted for a returning buyer (A-005), so a
    // first-order price cannot change under them and only the cap can refuse them.
    const earlier = await codSession('paas-sofa-side-table', {
      phone,
      email: `race.${TAG}.first@example.com`,
    });
    expect((await place(earlier.shopper, earlier.session.id, 'COD')).status).toBe(201);

    const ready: { shopper: Shopper; session: CheckoutBody }[] = [];
    for (let index = 0; index < 6; index += 1) {
      ready.push(
        await codSession('paas-sofa-side-table', {
          phone,
          email: `race.${TAG}.${index}@example.com`,
        }),
      );
    }

    const results = await Promise.all(
      ready.map(({ shopper, session }) => place(shopper, session.id, 'COD')),
    );

    const outcomes = JSON.stringify(
      results.map((response) => [response.status, response.body.error?.code ?? null]),
    );
    const accepted = results.filter((response) => response.status === 201);
    const refused = results.filter((response) => response.status !== 201);
    expect(accepted.length, outcomes).toBe(2);
    expect(refused.length, outcomes).toBe(4);
    for (const response of refused) {
      // Under load a placement can lose its lock wait first: 409 WRITE_CONFLICT, which the
      // shopper retries into the same refusal. Never an order past the cap.
      if (response.status === 409) expect(response.body.error.code).toBe('WRITE_CONFLICT');
      else expect(response.body.error.details.unavailableCode).toBe('OPEN_ORDER_LIMIT');
    }
    expect(
      await prisma.order.count({ where: { guestPhone: phone, status: { not: 'EXPIRED' } } }),
    ).toBe(3);
  });

  it('counts one email whatever the phone, and one device whatever the contact', async () => {
    expect(
      (await settings({ codMaxOpenPerPhone: 50, codMaxOpenPerEmail: 1, codMaxOpenPerDevice: 50 }))
        .status,
    ).toBe(200);
    const email = `one.mail.${TAG}@example.com`;
    const first = await codSession('mahseer-counter-stool', { email, phone: newContact().phone });
    expect((await place(first.shopper, first.session.id, 'COD')).status).toBe(201);
    const second = await codSession('mahseer-counter-stool', { email, phone: newContact().phone });
    expect(methodOf(second.session, 'COD').unavailableCode).toBe('OPEN_ORDER_LIMIT');

    expect(
      (await settings({ codMaxOpenPerPhone: 50, codMaxOpenPerEmail: 50, codMaxOpenPerDevice: 1 }))
        .status,
    ).toBe(200);
    const device = new Shopper();
    const mine = await codSession('mahseer-counter-stool', newContact(), device);
    expect((await place(device, mine.session.id, 'COD')).status).toBe(201);
    const again = await codSession('mahseer-counter-stool', newContact(), device);
    expect(methodOf(again.session, 'COD').unavailableCode).toBe('OPEN_ORDER_LIMIT');
    const refused = await place(device, again.session.id, 'COD');
    expect(refused.body.error?.details).toMatchObject({ unavailableCode: 'OPEN_ORDER_LIMIT' });
  });

  it('asks a guest to confirm the mobile number by a code before paying on delivery', async () => {
    expect((await settings({ codGuestVerification: 'OTP' })).status).toBe(200);
    const contact = newContact();
    const { shopper, session } = await codSession('taal-bar-stool', contact);

    expect(session.contactPhoneVerified).toBe(false);
    expect(methodOf(session, 'COD')).toMatchObject({
      isAvailable: false,
      unavailableReason: 'Confirm your mobile number with a code to pay on delivery',
      unavailableCode: 'CONTACT_UNVERIFIED',
    });
    const refused = await place(shopper, session.id, 'COD');
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'COD_UNAVAILABLE',
      message: 'Confirm your mobile number with the code we send you to pay on delivery.',
      details: { unavailableCode: 'CONTACT_UNVERIFIED' },
    });

    const sent = await shopper.post(`/checkout/${session.id}/contact/code`);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data).toMatchObject({
      channel: 'SMS',
      destination: `${'*'.repeat(contact.phone.length - 4)}${contact.phone.slice(-4)}`,
    });
    const code = sent.body.data.devCode as string;
    const wrong = await shopper.post(`/checkout/${session.id}/contact/verify`, {
      code: code === '000000' ? '111111' : '000000',
    });
    expect(wrong.status, JSON.stringify(wrong.body)).toBe(400);
    expect(wrong.body.error.code).toBe('OTP_INVALID');

    const verified = await shopper.post(`/checkout/${session.id}/contact/verify`, { code });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.data.contactPhoneVerified).toBe(true);
    expect(methodOf(verified.body.data as CheckoutBody, 'COD')).toMatchObject({
      isAvailable: true,
      unavailableCode: null,
    });

    // Another number is not the confirmed one.
    const changed = await shopper.patch(`/checkout/${session.id}`, {
      contact: { phone: newContact().phone },
    });
    expect(changed.body.data.contactPhoneVerified).toBe(false);
    expect(methodOf(changed.body.data as CheckoutBody, 'COD').unavailableCode).toBe(
      'CONTACT_UNVERIFIED',
    );
    const back = await shopper.patch(`/checkout/${session.id}`, {
      contact: { phone: contact.phone },
    });
    expect(back.body.data.contactPhoneVerified).toBe(true);

    const placed = await place(shopper, session.id, 'COD');
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
  });

  it('asks only a guest who pays on delivery, and says why a code is not sent', async () => {
    const off = await codSession('chai-balcony-table', newContact());
    const notNeeded = await off.shopper.post(`/checkout/${off.session.id}/contact/code`);
    expect(notNeeded.status, JSON.stringify(notNeeded.body)).toBe(409);
    expect(notNeeded.body.error.code).toBe('CONTACT_CODE_NOT_NEEDED');

    expect((await settings({ codGuestVerification: 'OTP' })).status).toBe(200);
    const emailOnly = await codSession('chai-balcony-table', {
      email: `no.phone.${TAG}@example.com`,
    });
    expect(methodOf(emailOnly.session, 'COD')).toMatchObject({
      unavailableCode: 'CONTACT_UNVERIFIED',
      unavailableReason: 'Add your mobile number and confirm it with a code to pay on delivery',
    });
    const noPhone = await emailOnly.shopper.post(`/checkout/${emailOnly.session.id}/contact/code`);
    expect(noPhone.status, JSON.stringify(noPhone.body)).toBe(422);
    expect(noPhone.body.error).toMatchObject({
      code: 'CONTACT_PHONE_REQUIRED',
      details: { field: 'contact.phone' },
    });

    // Signed in, the account is the buyer: no code is asked.
    const buyer = await customer('cod-signed-in');
    await as(buyer)
      .post('/cart/items')
      .send({ ...(await lineOf('chai-balcony-table')), qty: 1 });
    const init = await as(buyer)
      .post('/checkout/init')
      .send({ shippingAddress: MUMBAI, sameAsShipping: true });
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    expect(methodOf(init.body.data as CheckoutBody, 'COD')).toMatchObject({
      isAvailable: true,
      unavailableCode: null,
    });
  });
});

/* ----------- A-085 class (S2): "order placed" and "payment failed" commit with their change */

describe("an order's placed and payment-failed messages commit with the change that owes them (A-085 class)", () => {
  /** The order's `notification.order` outbox rows, and the messages they sent once delivered. */
  async function messagesOf(orderId: string) {
    await outbox.settled();
    const rows = await prisma.outboxEvent.findMany({
      where: { topic: 'notification.order', aggregateId: orderId },
    });
    const logs = await prisma.notificationLog.findMany({ where: { orderId } });
    return {
      rows: rows.map((row) => ({
        key: row.dedupeKey,
        event: (JSON.parse(row.payloadJson) as { event: string }).event,
      })),
      sent: logs.map((log) => log.event).sort(),
    };
  }

  it('writes "order placed" with the placement and "payment failed" with the failure, once', async () => {
    const ready = await readySession('pathshala-study-chair');
    mock.setScenario('timeout');
    try {
      expect((await place(ready.shopper, ready.session.id, 'RAZORPAY')).status).toBe(504);
    } finally {
      mock.setScenario('success');
    }
    const order = await prisma.order.findFirstOrThrow({ where: { cartId: ready.session.cartId } });
    expect(order.status).toBe('PAYMENT_FAILED');

    // The same failure reported again (the shopper abandons the checkout): nothing new is owed.
    await checkoutService.failOrder((await orderRepository.findById(order.id))!, 'ABANDONED');

    const { rows, sent } = await messagesOf(order.id);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        { key: `notify:ORDER_PLACED:${order.id}`, event: 'ORDER_PLACED' },
        {
          key: expect.stringMatching(new RegExp(`^notify:PAYMENT_FAILED:${order.id}:`)),
          event: 'PAYMENT_FAILED',
        },
      ]),
    );
    expect(sent).toEqual(['ORDER_PLACED', 'PAYMENT_FAILED']);
  });
});

/* ------------------------------------------------------------ the workshop line */

describe('the workshop line (BC-78)', () => {
  it('says on every cart line and checkout line whether the piece is made in our own workshop', async () => {
    const ours = await lineOf('veda-armchair');
    const bought = await lineOf('vishram-storage-ottoman');
    await prisma.product.update({
      where: { id: ours.productId },
      data: { manufacturedInHouse: true },
    });
    await prisma.product.update({
      where: { id: bought.productId },
      data: { manufacturedInHouse: false },
    });

    try {
      const shopper = new Shopper();
      for (const line of [ours, bought]) {
        const added = await shopper.post('/cart/items', { ...line, qty: 1 });
        expect(added.status, JSON.stringify(added.body)).toBe(201);
      }
      const workshop = (lines: { productId: string; manufacturedInHouse?: boolean }[]) =>
        Object.fromEntries(lines.map((line) => [line.productId, line.manufacturedInHouse]));
      const expected = { [ours.productId]: true, [bought.productId]: false };

      const cart = await shopper.get('/cart');
      expect(cart.status).toBe(200);
      expect(workshop(cart.body.data.lines)).toEqual(expected);

      const init = await shopper.post('/checkout/init', {
        contact: newContact(),
        shippingAddress: MUMBAI,
        sameAsShipping: true,
      });
      expect(init.status, JSON.stringify(init.body)).toBe(201);
      expect(workshop(init.body.data.breakdown.lines)).toEqual(expected);

      const read = await shopper.get(`/checkout/${init.body.data.id as string}`);
      expect(workshop(read.body.data.breakdown.lines)).toEqual(expected);
    } finally {
      await prisma.product.update({
        where: { id: bought.productId },
        data: { manufacturedInHouse: true },
      });
    }
  });
});
