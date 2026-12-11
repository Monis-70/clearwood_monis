import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { passwordService } from '../src/modules/auth/password.service';
import { recentlyViewedService } from '../src/modules/cart/recentlyViewed.service';
import { addressRepository, cartRepository } from '../src/repositories/cart.repository';

import { setStockForProduct } from './helpers/stock';

/**
 * Cart upkeep: what validation reports about a cart the catalog moved under, the shopper's own
 * housekeeping (clear, reorder, a repeated add), the admin cleanup job and cart list, the address
 * book, and recently viewed.
 *
 * Driven through the HTTP API wherever a route exists. Recently viewed has no recording route (the
 * PDP beacon handler is not mounted), so it is recorded through its service; an idle cart is made
 * idle by moving its activity timestamp back, because nothing else can make a cart six hours old.
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_PASSWORD = 'Rosewood-Teak-2026';
const CUSTOMER_PASSWORD = 'CartUpkeep@2026';
const TAG = Math.random().toString(36).slice(2, 8);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const mock = paymentDriver as MockPaymentDriver;

/* ------------------------------------------------------------------ helpers */

interface Session {
  header: string;
  csrf: string;
  id: string;
}

interface CartIssue {
  lineId: string | null;
  code: string;
  severity: string;
  message: string;
  availableQty?: number;
  suggestedQty?: number;
  meta?: Record<string, unknown>;
}

interface CartBody {
  id: string;
  itemCount: number;
  lines: { id: string; productId: string; qty: number; position: number }[];
  issues: CartIssue[];
  isCheckoutReady: boolean;
  blockingCount: number;
  version: number;
  delivery: { isServiceable: boolean } | null;
  minOrderValuePaise: number;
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
      name: `Upkeep ${roleCode}`,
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
  const email = `upkeep.${name}.${TAG}@example.com`;
  const row = await prisma.customer.create({
    data: {
      email,
      name: `Upkeep ${name}`,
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
    put: (url: string) => withCsrf(request(app).put(`${API}${url}`)),
    patch: (url: string) => withCsrf(request(app).patch(`${API}${url}`)),
    delete: (url: string) => withCsrf(request(app).delete(`${API}${url}`)),
  };
}

/** A guest browser that carries its signed cart cookie forward by hand. */
class Guest {
  cookie = '';

  /** The guest session id inside the signed cookie: what recently viewed and lists are keyed by. */
  get sessionId(): string {
    return this.cookie.slice(this.cookie.indexOf('=') + 1).split('.')[0]!;
  }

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

  put(url: string, body?: unknown) {
    return this.send(request(app).put(`${API}${url}`), body);
  }

  delete(url: string) {
    return this.send(request(app).delete(`${API}${url}`));
  }

  async cart(): Promise<CartBody> {
    const response = await this.get('/cart');
    expect(response.status).toBe(200);
    return response.body.data as CartBody;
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

/** A guest holding `qty` of one product. */
async function guestWith(
  slug: string,
  qty = 1,
): Promise<{ guest: Guest; cart: CartBody; line: Line }> {
  const guest = new Guest();
  const line = await lineOf(slug);
  const added = await guest.post('/cart/items', { ...line, qty });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  return { guest, cart: added.body.data as CartBody, line };
}

async function validate(guest: Guest, autoFix: boolean) {
  const response = await guest.post(`/cart/validate${autoFix ? '?autoFix=true' : ''}`);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.success).toBe(true);
  return response.body.data as {
    issues: CartIssue[];
    isCheckoutReady: boolean;
    blockingCount: number;
    fixes: { lineId: string; action: string; fromQty?: number; toQty?: number }[];
  };
}

const eventsOf = async (cartId: string) =>
  (await prisma.cartEvent.findMany({ where: { cartId } })).map((event) => event.type);

/** Moves a cart's last activity back in time: the only way a test cart becomes idle. */
async function idleFor(cartId: string, ms: number): Promise<void> {
  await prisma.cart.update({
    where: { id: cartId },
    data: { lastActivityAt: new Date(Date.now() - ms) },
  });
}

/** A guest who never came back: neither their cart's lines nor its visits moved for `ms`. */
async function goneFor(cartId: string, ms: number): Promise<void> {
  const at = new Date(Date.now() - ms);
  await prisma.cart.update({ where: { id: cartId }, data: { lastActivityAt: at, updatedAt: at } });
}

async function markUnserviceable(superAdmin: Session, pincode: string): Promise<void> {
  const zone = await prisma.shippingZone.findFirstOrThrow({ where: { code: 'REST_OF_INDIA' } });
  const marked = await as(superAdmin).post('/admin/pricing/shipping-pincodes').send({
    zoneId: zone.id,
    pincode,
    city: 'Kochi',
    state: 'Kerala',
    stateCode: 'KL',
    isServiceable: false,
  });
  expect(marked.status, JSON.stringify(marked.body)).toBe(201);
}

const SLUGS = [
  'amar-single-sofa-chair',
  'saath-dual-sofa-chair',
  'karya-office-chair',
  'vani-dining-bench',
  'taal-bar-stool',
  'goli-pouffe',
  'paas-sofa-side-table',
  'chai-balcony-table',
  'bindu-side-table',
  'sukhad-foam-mattress',
  'atithi-visitor-chair',
  'pathshala-study-chair',
  'sunset-outdoor-daybed',
];

let superAdmin: Session;
let orderManager: Session;

beforeAll(async () => {
  superAdmin = await admin(`upkeep.super.${TAG}@clearwood.local`, 'SUPER_ADMIN');
  orderManager = await admin(`upkeep.order.${TAG}@clearwood.local`, 'ORDER_MANAGER');
  for (const slug of SLUGS) await setStockForProduct(slug, 50);
});

/* ---------------------------------------------------- validation issues */

describe('what validation reports about a cart the catalog moved under', () => {
  it('reports a line whose variant was switched off as unavailable, and autoFix removes it', async () => {
    const { guest, cart, line } = await guestWith('amar-single-sofa-chair');
    const lineId = cart.lines[0]!.id;

    try {
      await prisma.productVariant.update({
        where: { id: line.variantId },
        data: { isActive: false },
      });

      const reported = await guest.cart();
      expect(reported.issues).toContainEqual(
        expect.objectContaining({ lineId, code: 'UNAVAILABLE', severity: 'BLOCKING' }),
      );
      expect(reported.isCheckoutReady).toBe(false);

      const fixed = await validate(guest, true);
      expect(fixed.fixes).toStrictEqual([{ lineId, action: 'REMOVED' }]);
      expect(await prisma.cartItem.count({ where: { id: lineId } })).toBe(0);
      expect((await guest.cart()).lines).toStrictEqual([]);
      expect(await eventsOf(cart.id)).toContain('AUTO_FIXED');
    } finally {
      await prisma.productVariant.update({
        where: { id: line.variantId },
        data: { isActive: true },
      });
    }
  });

  it('reports a sold-out line, and autoFix removes it', async () => {
    const { guest, cart } = await guestWith('saath-dual-sofa-chair');
    const lineId = cart.lines[0]!.id;

    try {
      await setStockForProduct('saath-dual-sofa-chair', 0);

      const reported = await validate(guest, false);
      expect(reported.issues).toContainEqual(
        expect.objectContaining({
          lineId,
          code: 'OUT_OF_STOCK',
          severity: 'BLOCKING',
          availableQty: 0,
        }),
      );
      expect(reported.fixes).toStrictEqual([]);
      expect(await prisma.cartItem.count({ where: { id: lineId } })).toBe(1);

      const fixed = await validate(guest, true);
      expect(fixed.fixes).toStrictEqual([{ lineId, action: 'REMOVED' }]);
      expect(await prisma.cartItem.count({ where: { id: lineId } })).toBe(0);
    } finally {
      await setStockForProduct('saath-dual-sofa-chair', 50);
    }
  });

  it('raises a line below a newly set minimum quantity to that minimum', async () => {
    const { guest, cart, line } = await guestWith('karya-office-chair', 1);
    const lineId = cart.lines[0]!.id;
    const { minOrderQty } = await prisma.product.findUniqueOrThrow({
      where: { id: line.productId },
    });

    try {
      await prisma.product.update({ where: { id: line.productId }, data: { minOrderQty: 3 } });

      const reported = await validate(guest, false);
      expect(reported.issues).toContainEqual(
        expect.objectContaining({
          lineId,
          code: 'BELOW_MIN_QTY',
          severity: 'BLOCKING',
          suggestedQty: 3,
        }),
      );

      const fixed = await validate(guest, true);
      expect(fixed.fixes).toStrictEqual([{ lineId, action: 'CLAMPED', fromQty: 1, toQty: 3 }]);
      const after = await guest.cart();
      expect(after.lines[0]).toMatchObject({ id: lineId, qty: 3 });
      expect(after.issues.filter((issue) => issue.code === 'BELOW_MIN_QTY')).toStrictEqual([]);
    } finally {
      await prisma.product.update({ where: { id: line.productId }, data: { minOrderQty } });
    }
  });

  it('lowers a line above a newly set maximum quantity to that maximum', async () => {
    const { guest, cart, line } = await guestWith('vani-dining-bench', 5);
    const lineId = cart.lines[0]!.id;
    expect(cart.lines[0]!.qty).toBe(5);
    const { maxOrderQty } = await prisma.product.findUniqueOrThrow({
      where: { id: line.productId },
    });

    try {
      await prisma.product.update({ where: { id: line.productId }, data: { maxOrderQty: 2 } });

      const reported = await validate(guest, false);
      expect(reported.issues).toContainEqual(
        expect.objectContaining({
          lineId,
          code: 'ABOVE_MAX_QTY',
          severity: 'BLOCKING',
          suggestedQty: 2,
        }),
      );

      const fixed = await validate(guest, true);
      expect(fixed.fixes).toStrictEqual([{ lineId, action: 'CLAMPED', fromQty: 5, toQty: 2 }]);
      expect((await guest.cart()).lines[0]).toMatchObject({ id: lineId, qty: 2 });
    } finally {
      await prisma.product.update({ where: { id: line.productId }, data: { maxOrderQty } });
    }
  });

  it('blocks every line while the cart’s pincode is one the admin does not deliver to', async () => {
    await markUnserviceable(superAdmin, '682998');
    const { guest } = await guestWith('taal-bar-stool');
    await guest.post('/cart/items', { ...(await lineOf('goli-pouffe')), qty: 1 });

    const moved = await guest.put('/cart/pincode', { pincode: '682998' });
    expect(moved.status).toBe(200);

    const cart = await guest.cart();
    expect(cart.lines).toHaveLength(2);
    const blocked = cart.issues.filter((issue) => issue.code === 'NOT_SERVICEABLE');
    expect(blocked.map((issue) => issue.lineId).sort()).toStrictEqual(
      cart.lines.map((entry) => entry.id).sort(),
    );
    expect(blocked.every((issue) => issue.severity === 'BLOCKING')).toBe(true);
    expect(cart.delivery).toMatchObject({ isServiceable: false });
    expect(cart.isCheckoutReady).toBe(false);

    const back = await guest.put('/cart/pincode', { pincode: '400001' });
    expect((back.body.data as CartBody).issues.map((issue) => issue.code)).not.toContain(
      'NOT_SERVICEABLE',
    );
  });

  it('blocks a cart below the minimum order value until the setting is lowered', async () => {
    const { guest } = await guestWith('paas-sofa-side-table');

    try {
      const raised = await as(superAdmin)
        .put('/admin/pricing/settings')
        .send({ minOrderValuePaise: 10_000_000 });
      expect(raised.status).toBe(200);

      const cart = await guest.cart();
      expect(cart.minOrderValuePaise).toBe(10_000_000);
      expect(cart.issues).toContainEqual(
        expect.objectContaining({
          lineId: null,
          code: 'BELOW_MIN_ORDER_VALUE',
          severity: 'BLOCKING',
          meta: { minOrderValuePaise: 10_000_000 },
        }),
      );
      expect(cart.isCheckoutReady).toBe(false);
    } finally {
      await as(superAdmin).put('/admin/pricing/settings').send({ minOrderValuePaise: 0 });
    }

    const after = await guest.cart();
    expect(after.issues.map((issue) => issue.code)).not.toContain('BELOW_MIN_ORDER_VALUE');
    expect(after.isCheckoutReady).toBe(true);
  });

  it('tells the shopper a made-to-order line is built for them, without blocking checkout', async () => {
    const slug = 'make-your-own-bench';
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug },
      include: { variants: { where: { deletedAt: null } } },
    });
    const { guest, cart } = await guestWith(slug);
    const lineId = cart.lines[0]!.id;

    const withLeadTime = await guest.cart();
    const notice = withLeadTime.issues.find((issue) => issue.code === 'MADE_TO_ORDER')!;
    expect(notice).toMatchObject({ lineId, severity: 'INFO' });
    expect(notice.message).toMatch(/built to order — about \d+ days$/);
    expect(withLeadTime.isCheckoutReady).toBe(true);

    try {
      await prisma.product.update({ where: { id: product.id }, data: { leadTimeDays: null } });
      await prisma.productVariant.updateMany({
        where: { productId: product.id },
        data: { leadTimeDays: null },
      });

      const undated = (await guest.cart()).issues.find((issue) => issue.code === 'MADE_TO_ORDER')!;
      expect(undated.message).toBe(`${product.name} is built to order`);
    } finally {
      await prisma.product.update({
        where: { id: product.id },
        data: { leadTimeDays: product.leadTimeDays },
      });
      for (const variant of product.variants) {
        await prisma.productVariant.update({
          where: { id: variant.id },
          data: { leadTimeDays: variant.leadTimeDays },
        });
      }
    }
  });
});

/* ------------------------------------------------------ housekeeping */

describe('the shopper’s own housekeeping', () => {
  it('reorders lines in the order the shopper dragged them', async () => {
    const { guest } = await guestWith('bindu-side-table');
    await guest.post('/cart/items', { ...(await lineOf('atithi-visitor-chair')), qty: 1 });
    const filled = (
      await guest.post('/cart/items', { ...(await lineOf('pathshala-study-chair')), qty: 1 })
    ).body.data as CartBody;
    const [a, b, c] = filled.lines.map((entry) => entry.id);
    expect(filled.lines).toHaveLength(3);

    const reordered = await guest.post('/cart/reorder', {
      items: [
        { lineId: c, position: 0 },
        { lineId: a, position: 1 },
        { lineId: b, position: 2 },
      ],
    });
    expect(reordered.status).toBe(200);
    const body = reordered.body.data as CartBody;
    expect(body.lines.map((entry) => entry.id)).toStrictEqual([c, a, b]);
    expect(body.version).toBeGreaterThan(filled.version);

    expect((await guest.cart()).lines.map((entry) => [entry.id, entry.position])).toStrictEqual([
      [c, 0],
      [a, 1],
      [b, 2],
    ]);
  });

  it('collapses a repeated add onto one line and stops at the per-line ceiling', async () => {
    const half = Math.ceil(env.CART_MAX_QTY_PER_LINE * 0.75);
    const { guest, line } = await guestWith('sukhad-foam-mattress', half);

    const again = await guest.post('/cart/items', { ...line, qty: half });
    expect(again.status).toBe(201);

    const cart = again.body.data as CartBody;
    expect(cart.lines).toHaveLength(1);
    expect(cart.lines[0]!.qty).toBe(env.CART_MAX_QTY_PER_LINE);
    expect(
      (await prisma.cartItem.findUniqueOrThrow({ where: { id: cart.lines[0]!.id } })).qty,
    ).toBe(env.CART_MAX_QTY_PER_LINE);
  });
});

/* ------------------------------------------------------ admin carts */

describe('admin cart cleanup and list', () => {
  it('abandons idle carts, expires long-idle ones, and leaves empty and converted carts alone', async () => {
    const idle = await guestWith('taal-bar-stool');
    const stale = await guestWith('goli-pouffe');

    const emptied = await guestWith('chai-balcony-table');
    const removed = await emptied.guest.delete(`/cart/items/${emptied.cart.lines[0]!.id}`);
    expect(removed.body.data.itemCount).toBe(0);

    const member = await customer('cleanup');
    const memberAdd = await as(member)
      .post('/cart/items')
      .send({ ...(await lineOf('atithi-visitor-chair')), qty: 1 });
    expect(memberAdd.status).toBe(201);
    const memberCartId = memberAdd.body.data.id as string;

    const bought = await guestWith('pathshala-study-chair');
    const init = await bought.guest.post('/checkout/init', {
      contact: { email: `upkeep.buyer.${TAG}@example.com` },
      shippingAddress: {
        fullName: 'Upkeep Buyer',
        phone: '919810000321',
        line1: '5 Hill Road',
        city: 'Mumbai',
        state: 'Maharashtra',
        stateCode: 'MH',
        pincode: '400001',
      },
      sameAsShipping: true,
    });
    expect(init.status).toBe(201);
    const placed = await bought.guest.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'RAZORPAY',
    });
    expect(placed.status).toBe(201);
    const paid = await bought.guest.post(
      '/checkout/verify',
      mock.simulateCheckout(placed.body.data.providerOrderId as string),
    );
    expect(paid.status).toBe(200);
    expect((await prisma.cart.findUniqueOrThrow({ where: { id: bought.cart.id } })).status).toBe(
      'CONVERTED',
    );

    await idleFor(idle.cart.id, 7 * HOUR);
    await goneFor(stale.cart.id, 40 * DAY);
    await idleFor(emptied.cart.id, 7 * HOUR);
    await idleFor(memberCartId, 40 * DAY);
    await idleFor(bought.cart.id, 40 * DAY);

    const cleanup = await as(orderManager).post('/admin/carts/cleanup').send({
      abandonAfterHours: 6,
      expireGuestAfterDays: 30,
      expireCustomerAfterDays: 180,
    });
    expect(cleanup.status).toBe(200);
    expect(cleanup.body.success).toBe(true);
    // At least the two idle guest carts and the member's went quiet; seeded demo carts may join.
    expect(cleanup.body.data.abandoned).toBeGreaterThanOrEqual(3);
    expect(cleanup.body.data.expired).toBeGreaterThanOrEqual(1);

    const statusOf = async (id: string) =>
      (await prisma.cart.findUniqueOrThrow({ where: { id } })).status;
    expect(await statusOf(idle.cart.id)).toBe('ABANDONED');
    expect(await statusOf(stale.cart.id)).toBe('EXPIRED');
    expect(await statusOf(emptied.cart.id)).toBe('ACTIVE');
    // A customer cart is kept far longer than a guest's: abandoned, not expired.
    expect(await statusOf(memberCartId)).toBe('ABANDONED');
    expect(await statusOf(bought.cart.id)).toBe('CONVERTED');

    expect(await eventsOf(idle.cart.id)).toContain('ABANDONED');
    expect(await eventsOf(stale.cart.id)).toEqual(expect.arrayContaining(['ABANDONED', 'EXPIRED']));

    const expired = await as(orderManager).get('/admin/carts?status=EXPIRED&limit=100');
    expect(expired.status).toBe(200);
    const rows = expired.body.data as { id: string; status: string }[];
    expect(rows.map((row) => row.id)).toContain(stale.cart.id);
    expect(rows.every((row) => row.status === 'EXPIRED')).toBe(true);
  });

  it('filters the admin cart list by owner, value, idleness, recency and search', async () => {
    const cheap = await guestWith('atithi-visitor-chair');
    await cheap.guest.put('/cart/pincode', { pincode: '411045' });
    const dear = await guestWith('sunset-outdoor-daybed');
    const member = await customer('listed');
    const memberAdd = await as(member)
      .post('/cart/items')
      .send({ ...(await lineOf('bindu-side-table')), qty: 1 });
    const memberCartId = memberAdd.body.data.id as string;
    const quiet = await guestWith('goli-pouffe');
    await idleFor(quiet.cart.id, 8 * HOUR);

    type Row = {
      id: string;
      status: string;
      customerId: string | null;
      isGuest: boolean;
      lastQuotedTotalPaise: number | null;
      pincode: string | null;
      lastActivityAt: string;
    };
    const list = async (query: string) => {
      const response = await as(orderManager).get(`/admin/carts?limit=100&${query}`);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.meta).toMatchObject({ page: 1, limit: 100 });
      return response.body.data as Row[];
    };

    const members = await list('hasCustomer=true');
    expect(members.map((row) => row.id)).toContain(memberCartId);
    expect(members.every((row) => row.customerId !== null && !row.isGuest)).toBe(true);

    const guests = await list('hasCustomer=false');
    expect(guests.map((row) => row.id)).toEqual(
      expect.arrayContaining([cheap.cart.id, dear.cart.id]),
    );
    expect(guests.every((row) => row.customerId === null && row.isGuest)).toBe(true);

    // The daybed alone is worth more than ₹1,00,000; the visitor chair is not.
    const valuable = await list('valueMin=10000000');
    expect(valuable.map((row) => row.id)).toContain(dear.cart.id);
    expect(valuable.map((row) => row.id)).not.toContain(cheap.cart.id);
    expect(valuable.every((row) => (row.lastQuotedTotalPaise ?? 0) >= 10_000_000)).toBe(true);

    const idleRows = await list('abandoned=true');
    expect(idleRows.map((row) => row.id)).toContain(quiet.cart.id);
    expect(idleRows.map((row) => row.id)).not.toContain(cheap.cart.id);
    expect(idleRows.every((row) => row.status === 'ACTIVE')).toBe(true);

    const since = new Date(Date.now() - HOUR).toISOString();
    const recent = await list(`updatedSince=${encodeURIComponent(since)}`);
    expect(recent.map((row) => row.id)).toEqual(
      expect.arrayContaining([cheap.cart.id, memberCartId]),
    );
    expect(recent.map((row) => row.id)).not.toContain(quiet.cart.id);
    expect(recent.every((row) => Date.parse(row.lastActivityAt) >= Date.parse(since))).toBe(true);

    // A date-only `updatedSince` starts at 00:00 IST that day (A-082 class): activity at 00:30 IST
    // on 1 April (still 31 March in UTC) is "since 1 April", activity at 14:00 IST on 31 March not.
    await prisma.cart.update({
      where: { id: cheap.cart.id },
      data: { lastActivityAt: new Date('2027-03-31T08:30:00.000Z') },
    });
    await prisma.cart.update({
      where: { id: dear.cart.id },
      data: { lastActivityAt: new Date('2027-03-31T19:00:00.000Z') },
    });
    expect((await list('updatedSince=2027-04-01')).map((row) => row.id)).toEqual([dear.cart.id]);
    expect((await list('updatedSince=2027-03-31')).map((row) => row.id).sort()).toEqual(
      [cheap.cart.id, dear.cart.id].sort(),
    );

    expect((await list(`q=${cheap.cart.id}`)).map((row) => row.id)).toStrictEqual([cheap.cart.id]);
    const byPincode = await list('q=411045');
    expect(byPincode.map((row) => row.id)).toContain(cheap.cart.id);
    expect(byPincode.every((row) => row.pincode?.includes('411045'))).toBe(true);
  });

  it('lists as abandoned the carts idle past CART_ABANDON_AFTER_HOURS, not a fixed 6 hours (A-168)', async () => {
    const { cart } = await guestWith('saath-dual-sofa-chair');
    await idleFor(cart.id, 3 * HOUR);
    const abandoned = async () => {
      const listed = await as(orderManager).get('/admin/carts?abandoned=true&limit=100');
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      return (listed.body.data as { id: string }[]).map((row) => row.id);
    };

    const hours = env.CART_ABANDON_AFTER_HOURS;
    expect(hours).toBeGreaterThan(3);
    expect(await abandoned()).not.toContain(cart.id);

    (env as { CART_ABANDON_AFTER_HOURS: number }).CART_ABANDON_AFTER_HOURS = 2;
    try {
      expect(await abandoned()).toContain(cart.id);
    } finally {
      (env as { CART_ABANDON_AFTER_HOURS: number }).CART_ABANDON_AFTER_HOURS = hours;
    }
  });

  it('applies every filter it is given together, the abandoned one included (A-168 class)', async () => {
    const quiet = await guestWith('karya-office-chair');
    await idleFor(quiet.cart.id, 7 * HOUR);
    const busy = await guestWith('bindu-side-table');
    const ids = async (query: string) => {
      const listed = await as(orderManager).get(`/admin/carts?limit=100&${query}`);
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      return listed.body.data as { id: string; status: string; lastActivityAt: string }[];
    };

    const since = new Date(Date.now() - 8 * HOUR).toISOString();
    const quietSince = await ids(`abandoned=true&updatedSince=${encodeURIComponent(since)}`);
    expect(quietSince.map((row) => row.id)).toContain(quiet.cart.id);
    expect(quietSince.map((row) => row.id)).not.toContain(busy.cart.id);
    expect(quietSince.every((row) => Date.parse(row.lastActivityAt) >= Date.parse(since))).toBe(
      true,
    );

    // A status and "abandoned" both hold: an EXPIRED cart is never an idle ACTIVE one.
    expect(await ids('abandoned=true&status=EXPIRED')).toEqual([]);
  });
});

/* ------------------------------------------- an idle cart stays its owner's */

describe('an idle cart stays its owner’s (A-051)', () => {
  async function cleanup(body: object = {}): Promise<{ abandoned: number; expired: number }> {
    const response = await as(orderManager).post('/admin/carts/cleanup').send(body);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.data as { abandoned: number; expired: number };
  }

  const cartRow = (id: string) => prisma.cart.findUniqueOrThrow({ where: { id } });
  const ago = (ms: number) => new Date(Date.now() - ms);

  it('keeps a guest’s cart while their browser can still open it, and expires it once it cannot', async () => {
    const { guest, cart, line } = await guestWith('goli-pouffe');
    const kept = { status: 'ABANDONED', activeOwnerKey: `s:${guest.sessionId}` };

    // Untouched for 40 days, but the guest came back two days ago: the visit slid the cookie.
    await prisma.cart.update({
      where: { id: cart.id },
      data: { lastActivityAt: ago(40 * DAY), updatedAt: ago(2 * DAY) },
    });
    await cleanup();
    expect(await cartRow(cart.id)).toMatchObject(kept);
    expect((await guest.cart()).id).toBe(cart.id);

    // The cart is older than the cookie, but the session viewed a product today: still theirs.
    await prisma.cart.update({ where: { id: cart.id }, data: { updatedAt: ago(40 * DAY) } });
    const viewed = await guest.post('/me/recently-viewed', { productId: line.productId });
    expect(viewed.status, JSON.stringify(viewed.body)).toBe(202);
    await cleanup();
    expect(await cartRow(cart.id)).toMatchObject(kept);

    // Nothing of the session for the cookie's lifetime and a day: no browser can open it.
    await prisma.recentlyViewed.updateMany({
      where: { sessionId: guest.sessionId },
      data: { viewedAt: ago(40 * DAY) },
    });
    expect((await cleanup()).expired).toBeGreaterThanOrEqual(1);
    expect(await cartRow(cart.id)).toMatchObject({ status: 'EXPIRED', activeOwnerKey: null });
    expect(await eventsOf(cart.id)).toContain('EXPIRED');
  });

  it('never expires a customer’s cart because it is idle, whatever the thresholds say', async () => {
    const member = await customer('dormant');
    const added = await as(member)
      .post('/cart/items')
      .send({ ...(await lineOf('atithi-visitor-chair')), qty: 1 });
    expect(added.status).toBe(201);
    const cartId = added.body.data.id as string;
    await prisma.cart.update({
      where: { id: cartId },
      data: { lastActivityAt: ago(400 * DAY), updatedAt: ago(400 * DAY) },
    });

    await cleanup({ expireGuestAfterDays: 30, expireCustomerAfterDays: 1 });

    expect(await cartRow(cartId)).toMatchObject({
      status: 'ABANDONED',
      activeOwnerKey: `c:${member.id}`,
    });
    expect(await eventsOf(cartId)).not.toContain('EXPIRED');
    expect((await as(member).get('/cart')).body.data.id).toBe(cartId);
  });

  it('marks a guest’s idle cart abandoned, and the same cookie still reads its line', async () => {
    const { guest, cart } = await guestWith('vani-dining-bench');
    await idleFor(cart.id, 7 * HOUR);

    expect((await cleanup()).abandoned).toBeGreaterThanOrEqual(1);
    expect(await cartRow(cart.id)).toMatchObject({
      status: 'ABANDONED',
      activeOwnerKey: `s:${guest.sessionId}`,
    });

    const read = await guest.cart();
    expect(read.id).toBe(cart.id);
    expect(read.lines.map((line) => line.id)).toEqual([cart.lines[0]!.id]);
  });

  it('makes an abandoned cart active again with its owner’s next change, guest or customer', async () => {
    const { guest, cart } = await guestWith('vani-dining-bench');
    await idleFor(cart.id, 7 * HOUR);
    await cleanup();

    const added = await guest.post('/cart/items', { ...(await lineOf('taal-bar-stool')), qty: 1 });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.data.id).toBe(cart.id);
    expect(added.body.data.lines).toHaveLength(2);
    expect((await cartRow(cart.id)).status).toBe('ACTIVE');

    const member = await customer('idle');
    const memberAdd = await as(member)
      .post('/cart/items')
      .send({ ...(await lineOf('bindu-side-table')), qty: 1 });
    expect(memberAdd.status).toBe(201);
    const memberCart = memberAdd.body.data as CartBody;
    await idleFor(memberCart.id, 7 * HOUR);
    await cleanup();
    expect(await cartRow(memberCart.id)).toMatchObject({
      status: 'ABANDONED',
      activeOwnerKey: `c:${member.id}`,
    });

    // Support still finds it, and so does the customer, at the version they last saw.
    const support = await as(orderManager).get(`/admin/customers/${member.id}/cart`);
    expect(support.body.data?.id).toBe(memberCart.id);
    const read = await as(member).get('/cart');
    expect(read.body.data.id).toBe(memberCart.id);
    expect(read.body.data.version).toBe(memberCart.version);

    const raised = await as(member)
      .patch(`/cart/items/${memberCart.lines[0]!.id}`)
      .set('If-Match', String(memberCart.version))
      .send({ qty: 2 });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect(raised.body.data.lines[0].qty).toBe(2);
    expect(await cartRow(memberCart.id)).toMatchObject({
      status: 'ACTIVE',
      activeOwnerKey: `c:${member.id}`,
    });
  });

  it('leaves alone a cart its owner changed after the clean-up read it', async () => {
    const { guest, cart } = await guestWith('karya-office-chair');
    await idleFor(cart.id, 7 * HOUR);
    const second = await lineOf('saath-dual-sofa-chair');

    // The owner adds a line between the clean-up's read and its write.
    const realIdlePage = cartRepository.idlePage.bind(cartRepository);
    let wrote = false;
    const spy = vi.spyOn(cartRepository, 'idlePage').mockImplementation(async (...args) => {
      const page = await realIdlePage(...args);
      if (!wrote && args[0] === 'ACTIVE' && page.some((row) => row.id === cart.id)) {
        wrote = true;
        const added = await guest.post('/cart/items', { ...second, qty: 1 });
        expect(added.status, JSON.stringify(added.body)).toBe(201);
      }
      return page;
    });
    try {
      await cleanup();
    } finally {
      spy.mockRestore();
    }

    expect(wrote).toBe(true);
    expect(await cartRow(cart.id)).toMatchObject({
      status: 'ACTIVE',
      activeOwnerKey: `s:${guest.sessionId}`,
    });
    expect(await eventsOf(cart.id)).not.toContain('ABANDONED');
    expect((await guest.cart()).lines).toHaveLength(2);
  });

  it('folds a guest’s abandoned cart into the account at sign-in', async () => {
    const { guest, cart, line } = await guestWith('paas-sofa-side-table', 2);
    await idleFor(cart.id, 7 * HOUR);
    await cleanup();
    expect((await cartRow(cart.id)).status).toBe('ABANDONED');

    const member = await customer('folded');
    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${member.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', member.csrf)
      .send({});
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect(merged.body.data).toMatchObject({ merged: true, guestCartId: cart.id, added: 1 });

    expect(await cartRow(cart.id)).toMatchObject({ status: 'MERGED', activeOwnerKey: null });
    const account = await as(member).get('/cart');
    expect((account.body.data as CartBody).lines.map((row) => [row.productId, row.qty])).toEqual([
      [line.productId, 2],
    ]);
  });

  it('turns an abandoned cart into the order it pays for, and the shopper’s cart is then empty', async () => {
    const { guest, cart } = await guestWith('sukhad-foam-mattress');
    await idleFor(cart.id, 7 * HOUR);
    await cleanup();
    expect((await cartRow(cart.id)).status).toBe('ABANDONED');

    const init = await guest.post('/checkout/init', {
      contact: { email: `upkeep.idle.buyer.${TAG}@example.com` },
      shippingAddress: {
        fullName: 'Idle Buyer',
        phone: '919810000322',
        line1: '6 Hill Road',
        city: 'Mumbai',
        state: 'Maharashtra',
        stateCode: 'MH',
        pincode: '400001',
      },
      sameAsShipping: true,
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    expect(init.body.data.cartId).toBe(cart.id);
    const placed = await guest.post(`/checkout/${init.body.data.id}/place`, {
      paymentProvider: 'RAZORPAY',
    });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const paid = await guest.post(
      '/checkout/verify',
      mock.simulateCheckout(placed.body.data.providerOrderId as string),
    );
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);

    expect(await cartRow(cart.id)).toMatchObject({ status: 'CONVERTED', activeOwnerKey: null });
    const after = await guest.cart();
    expect(after.itemCount).toBe(0);
    expect(after.id).not.toBe(cart.id);
  });
});

/* ------------------------------------------------------ address book */

describe('the address book', () => {
  const HOME = {
    fullName: 'Upkeep Tester',
    phone: '919810000654',
    line1: '7 Lake View',
    city: 'Mumbai',
    state: 'Maharashtra',
    stateCode: 'MH',
    pincode: '400001',
  };

  it('edits an address only against its current version and keeps the canonical state name', async () => {
    const shopper = await customer('editor');
    const created = await as(shopper)
      .post('/me/addresses')
      .send({ ...HOME, label: 'Home' });
    expect(created.status).toBe(201);
    const address = created.body.data as { id: string; version: number };

    const edited = await as(shopper).patch(`/me/addresses/${address.id}`).send({
      line1: '12 Brigade Road',
      city: 'Bengaluru',
      state: 'karnataka',
      stateCode: 'ka',
      pincode: '560001',
      version: address.version,
    });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({
      id: address.id,
      line1: '12 Brigade Road',
      state: 'Karnataka',
      stateCode: 'KA',
      pincode: '560001',
      version: address.version + 1,
    });

    const stale = await as(shopper)
      .patch(`/me/addresses/${address.id}`)
      .send({ line1: 'Lost update', version: address.version });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      success: false,
      error: {
        code: 'STALE_RESOURCE',
        details: { yourVersion: address.version, currentVersion: address.version + 1 },
      },
    });

    const row = await prisma.address.findUniqueOrThrow({ where: { id: address.id } });
    expect(row.line1).toBe('12 Brigade Road');
  });

  it('lets one of two edits made from the same version through (A-092’s class)', async () => {
    const shopper = await customer('edit-race');
    const created = await as(shopper)
      .post('/me/addresses')
      .send({ ...HOME, label: 'Home' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const address = created.body.data as { id: string; version: number };

    // Both edits read the address, and check its version, before either writes.
    const real = addressRepository.findOwned.bind(addressRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 1_000);
    });
    vi.spyOn(addressRepository, 'findOwned').mockImplementation(async (...args) => {
      const row = await real(...args);
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return row;
    });

    let answers: request.Response[];
    try {
      answers = await Promise.all(
        ['3 Marine Drive', '9 Carter Road'].map((line1) =>
          as(shopper)
            .patch(`/me/addresses/${address.id}`)
            .send({ line1, version: address.version }),
        ),
      );
    } finally {
      vi.restoreAllMocks();
    }

    expect(arrived).toBe(2);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const landed = answers.find((answer) => answer.status === 200)!;
    const refused = answers.find((answer) => answer.status === 409)!;
    expect(refused.body.error).toMatchObject({
      code: 'STALE_RESOURCE',
      details: { yourVersion: address.version, currentVersion: address.version + 1 },
    });
    const row = await prisma.address.findUniqueOrThrow({ where: { id: address.id } });
    expect(row).toMatchObject({ version: address.version + 1, line1: landed.body.data.line1 });
    expect(['3 Marine Drive', '9 Carter Road']).toContain(row.line1);
  });

  it('keeps the cap when two saves take the last place at the same moment (A-097)', async () => {
    const shopper = await customer('last-address');
    await prisma.address.createMany({
      data: Array.from({ length: env.ADDRESS_MAX_PER_CUSTOMER - 1 }, (_, index) => ({
        ...HOME,
        customerId: shopper.id,
        line1: `${index + 1} Lake View`,
      })),
    });

    // Both saves count the addresses before either has added one. A save waiting on the other's
    // lock never arrives here, so the hold also gives up after a moment.
    const real = addressRepository.count.bind(addressRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 500);
    });
    vi.spyOn(addressRepository, 'count').mockImplementation(async (...args) => {
      arrived += 1;
      if (arrived === 2) release();
      await gate;
      return real(...args);
    });

    try {
      const answers = await Promise.all(
        ['Left wing', 'Right wing'].map((label) =>
          as(shopper)
            .post('/me/addresses')
            .send({ ...HOME, label }),
        ),
      );
      expect(answers.map((answer) => answer.status).sort()).toEqual([201, 422]);
      expect(answers.find((answer) => answer.status === 422)!.body.error).toMatchObject({
        code: 'ADDRESS_LIMIT_REACHED',
        details: { limit: env.ADDRESS_MAX_PER_CUSTOMER, field: 'addresses' },
      });
    } finally {
      vi.restoreAllMocks();
    }
    expect(await prisma.address.count({ where: { customerId: shopper.id, deletedAt: null } })).toBe(
      env.ADDRESS_MAX_PER_CUSTOMER,
    );
  });

  it('deletes an address and clears the customer’s default only when it pointed there', async () => {
    const shopper = await customer('deleter');
    const first = (
      await as(shopper)
        .post('/me/addresses')
        .send({ ...HOME, label: 'First' })
    ).body.data as { id: string; isDefaultShipping: boolean };
    const second = (
      await as(shopper)
        .post('/me/addresses')
        .send({ ...HOME, label: 'Second' })
    ).body.data as { id: string; isDefaultShipping: boolean };
    expect(first.isDefaultShipping).toBe(true);
    expect(second.isDefaultShipping).toBe(false);

    const defaultOf = async () =>
      (await prisma.customer.findUniqueOrThrow({ where: { id: shopper.id } })).defaultAddressId;
    expect(await defaultOf()).toBe(first.id);

    const removedSecond = await as(shopper).delete(`/me/addresses/${second.id}`);
    expect(removedSecond.status).toBe(200);
    expect(removedSecond.body).toMatchObject({ success: true, data: { deleted: true } });
    expect(await defaultOf()).toBe(first.id);

    expect((await as(shopper).delete(`/me/addresses/${first.id}`)).status).toBe(200);
    expect(await defaultOf()).toBeNull();

    const listed = await as(shopper).get('/me/addresses');
    expect(listed.body.data).toStrictEqual([]);
    const row = await prisma.address.findUniqueOrThrow({ where: { id: first.id } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.isDefaultShipping).toBe(false);

    const again = await as(shopper).delete(`/me/addresses/${first.id}`);
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe('NOT_FOUND');
  });
});

/* ---------------------------------------------------- recently viewed */

describe('recently viewed', () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 3));

  async function products(count: number): Promise<string[]> {
    const rows = await prisma.product.findMany({
      where: { deletedAt: null, status: 'ACTIVE', visibility: 'PUBLIC' },
      orderBy: { slug: 'asc' },
      take: count,
      select: { id: true },
    });
    expect(rows).toHaveLength(count);
    return rows.map((row) => row.id);
  }

  type Viewed = { productId: string; viewCount: number; product: { id: string } | null };

  it('keeps a shopper’s newest views up to the cap, most recent first', async () => {
    const { guest } = await guestWith('bindu-side-table');
    const owner = { customerId: null, sessionId: guest.sessionId, isNewSession: false };
    const ids = await products(env.RECENTLY_VIEWED_MAX + 1);

    for (const id of ids) {
      await recentlyViewedService.record(owner, id, null);
      // Distinct timestamps, so "newest" is never a tie.
      await pause();
    }

    const listed = await guest.get('/me/recently-viewed');
    expect(listed.status).toBe(200);
    const rows = listed.body.data as Viewed[];
    expect(rows).toHaveLength(env.RECENTLY_VIEWED_MAX);
    expect(rows.map((row) => row.productId)).toStrictEqual(ids.slice(1).reverse());
    expect(rows[0]!.product).toMatchObject({ id: ids[ids.length - 1] });
    expect(await prisma.recentlyViewed.count({ where: { sessionId: guest.sessionId } })).toBe(
      env.RECENTLY_VIEWED_MAX,
    );

    // Viewing an older product again moves it to the front and counts the view.
    await recentlyViewedService.record(owner, ids[1]!, null);
    const top = ((await guest.get('/me/recently-viewed?limit=2')).body.data as Viewed[]).map(
      (row) => [row.productId, row.viewCount],
    );
    expect(top).toStrictEqual([
      [ids[1], 2],
      [ids[ids.length - 1], 1],
    ]);

    const cleared = await guest.delete('/me/recently-viewed');
    expect(cleared.body).toMatchObject({
      success: true,
      data: { cleared: env.RECENTLY_VIEWED_MAX },
    });
    expect((await guest.get('/me/recently-viewed')).body.data).toStrictEqual([]);
  });

  it('counts ten simultaneous views of one product on one row, none of them refused (A-096)', async () => {
    const [viewed] = await products(1);
    const { guest } = await guestWith('bindu-side-table');
    const owner = { customerId: null, sessionId: guest.sessionId, isNewSession: false };

    const outcomes = await Promise.allSettled(
      Array.from({ length: 10 }, () => recentlyViewedService.record(owner, viewed!, null)),
    );

    expect(
      outcomes.filter((outcome) => outcome.status === 'rejected'),
      'a view was refused',
    ).toEqual([]);
    const rows = await prisma.recentlyViewed.findMany({ where: { sessionId: guest.sessionId } });
    expect(rows.map((row) => [row.productId, row.viewCount])).toEqual([[viewed, 10]]);
  });

  it('moves a guest’s views into the account at sign-in, one row per product', async () => {
    const [onlyGuest, both, onlyMember] = await products(3);
    const { guest } = await guestWith('bindu-side-table');
    const shopper = await customer('viewer');

    await recentlyViewedService.record(
      { customerId: shopper.id, sessionId: null, isNewSession: false },
      both!,
      null,
    );
    await recentlyViewedService.record(
      { customerId: shopper.id, sessionId: null, isNewSession: false },
      onlyMember!,
      null,
    );
    await pause();
    const guestOwner = { customerId: null, sessionId: guest.sessionId, isNewSession: false };
    await recentlyViewedService.record(guestOwner, onlyGuest!, null);
    await recentlyViewedService.record(guestOwner, both!, null);

    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${shopper.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', shopper.csrf)
      .send({});
    expect(merged.status).toBe(200);
    // One row moved; the product both had viewed keeps the account's row.
    expect(merged.body.data.recentlyViewedMerged).toBe(1);

    const rows = (await as(shopper).get('/me/recently-viewed')).body.data as Viewed[];
    expect(rows.map((row) => row.productId).sort()).toStrictEqual(
      [onlyGuest, both, onlyMember].sort(),
    );
    expect(await prisma.recentlyViewed.count({ where: { sessionId: guest.sessionId } })).toBe(0);
  });

  it('keeps the later view of a product both viewed, counting every view, at sign-in', async () => {
    const [guestLater, accountLater] = await products(2);
    const { guest } = await guestWith('bindu-side-table');
    const shopper = await customer('later-view');
    const account = { customerId: shopper.id, sessionId: null, isNewSession: false };
    const browser = { customerId: null, sessionId: guest.sessionId, isNewSession: false };
    const later = () => new Promise((resolve) => setTimeout(resolve, 20));

    // The account viewed one product first and the other last; the guest viewed each twice between.
    await recentlyViewedService.record(account, guestLater!, null);
    await later();
    for (const product of [guestLater!, accountLater!, guestLater!, accountLater!]) {
      await recentlyViewedService.record(browser, product, null);
    }
    await later();
    await recentlyViewedService.record(account, accountLater!, null);
    const view = (productId: string, owner: 'account' | 'guest') =>
      prisma.recentlyViewed.findFirstOrThrow({
        where:
          owner === 'account'
            ? { productId, customerId: shopper.id }
            : { productId, sessionId: guest.sessionId },
      });
    const guestView = await view(guestLater!, 'guest');
    const accountView = await view(accountLater!, 'account');

    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${shopper.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', shopper.csrf)
      .send({});
    expect(merged.status).toBe(200);

    const kept = await Promise.all([view(guestLater!, 'account'), view(accountLater!, 'account')]);
    expect(kept.map((row) => [row.viewedAt.getTime(), row.viewCount])).toEqual([
      [guestView.viewedAt.getTime(), 3],
      [accountView.viewedAt.getTime(), 3],
    ]);
    expect(await prisma.recentlyViewed.count({ where: { sessionId: guest.sessionId } })).toBe(0);
  });
});

/* ------------------------------------- A-169: recently viewed, recorded through the API */

describe('recently viewed, recorded through the API (A-169)', () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 3));

  async function viewable(count: number): Promise<Line[]> {
    const rows = await prisma.product.findMany({
      where: { deletedAt: null, status: 'ACTIVE', visibility: 'PUBLIC' },
      orderBy: { slug: 'desc' },
      take: count,
      select: { slug: true },
    });
    expect(rows).toHaveLength(count);
    return Promise.all(rows.map((row) => lineOf(row.slug)));
  }

  type Viewed = { productId: string; variantId: string | null; viewCount: number };

  it('lists two products a guest viewed, newest first', async () => {
    const [first, second] = await viewable(2);
    const guest = new Guest();

    const one = await guest.post('/me/recently-viewed', { productId: first!.productId });
    expect(one.status, JSON.stringify(one.body)).toBe(202);
    await pause();
    const two = await guest.post('/me/recently-viewed', { productId: second!.productId });
    expect(two.status, JSON.stringify(two.body)).toBe(202);

    const listed = await guest.get('/me/recently-viewed');
    expect((listed.body.data as Viewed[]).map((row) => row.productId)).toStrictEqual([
      second!.productId,
      first!.productId,
    ]);
  });

  it('counts a repeated view on one row, and refuses what has no page of its own', async () => {
    const [viewed, other] = await viewable(2);
    const guest = new Guest();

    for (let view = 0; view < 3; view += 1) {
      const recorded = await guest.post('/me/recently-viewed', viewed);
      expect(recorded.status, JSON.stringify(recorded.body)).toBe(202);
    }
    const rows = await prisma.recentlyViewed.findMany({ where: { sessionId: guest.sessionId } });
    expect(rows.map((row) => [row.productId, row.variantId, row.viewCount])).toEqual([
      [viewed!.productId, viewed!.variantId, 3],
    ]);

    const refusals = [
      await guest.post('/me/recently-viewed', { productId: 'cnothingbythisid000000000' }),
      // Another product's variant is not an option of this one.
      await guest.post('/me/recently-viewed', {
        productId: viewed!.productId,
        variantId: other!.variantId,
      }),
    ];
    expect(refusals.map((refusal) => refusal.status)).toEqual([404, 404]);
    expect((await guest.post('/me/recently-viewed', { productId: 'not an id' })).status).toBe(422);
    expect(await prisma.recentlyViewed.count({ where: { sessionId: guest.sessionId } })).toBe(1);
  });

  it('records a signed-in customer’s view on the account, behind the CSRF check', async () => {
    const [viewed] = await viewable(1);
    const shopper = await customer('beacon');

    const refused = await request(app)
      .post(`${API}/me/recently-viewed`)
      .set('Cookie', shopper.header)
      .send(viewed);
    expect(refused.status).toBe(403);

    const recorded = await as(shopper).post('/me/recently-viewed').send(viewed);
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(202);
    const rows = (await as(shopper).get('/me/recently-viewed')).body.data as Viewed[];
    expect(rows).toEqual([expect.objectContaining({ ...viewed, viewCount: 1 })]);
  });
});

/* ------------------------------------------- the cart compare-and-set */

describe('the cart compare-and-set every cart write claims (A-092)', () => {
  it('claims a cart only at the version it was given, and only while it is active', async () => {
    const { cart } = await guestWith('atithi-visitor-chair');
    const before = await prisma.cart.findUniqueOrThrow({ where: { id: cart.id } });
    const claim = (version: number | null) =>
      prisma.$transaction((tx) => cartRepository.claim(cart.id, version, tx));

    expect(await claim(before.version)).toBe(true);
    const moved = await prisma.cart.findUniqueOrThrow({ where: { id: cart.id } });
    expect(moved.version).toBe(before.version + 1);

    // A writer still holding the old version changes nothing.
    expect(await claim(before.version)).toBe(false);
    expect((await prisma.cart.findUniqueOrThrow({ where: { id: cart.id } })).version).toBe(
      before.version + 1,
    );

    // A-051 - an idle cart that still holds its owner's key is theirs: the claim makes it ACTIVE.
    await prisma.cart.update({ where: { id: cart.id }, data: { status: 'ABANDONED' } });
    expect(await claim(before.version + 1)).toBe(true);
    expect(await prisma.cart.findUniqueOrThrow({ where: { id: cart.id } })).toMatchObject({
      status: 'ACTIVE',
      version: before.version + 2,
    });

    // A cart that was merged, converted or retired is nobody's to write any more.
    await prisma.cart.update({
      where: { id: cart.id },
      data: { status: 'ABANDONED', activeOwnerKey: null },
    });
    expect(await claim(null)).toBe(false);
    expect((await prisma.cart.findUniqueOrThrow({ where: { id: cart.id } })).version).toBe(
      before.version + 2,
    );
  });
});
