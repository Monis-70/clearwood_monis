import { createHash } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { catalogEvents } from '../src/events/catalogEvents';
import { deliver } from '../src/events/outboxDelivery';
import { catalogCacheService } from '../src/modules/catalog-admin/catalogCache.service';
import { cartService } from '../src/modules/cart/cart.service';
import { buildLineKey, hashCustomization } from '../src/modules/cart/lineKey';
import { cartValidationService } from '../src/modules/cart/cartValidation.service';
import { passwordService } from '../src/modules/auth/password.service';
import { cartRepository } from '../src/repositories/cart.repository';
import { productStatRepository } from '../src/repositories/searchAnalytics.repository';
import { mark } from '../src/utils/uniqueMark';

import { setStockForVariant } from './helpers/stock';

/**
 * Prompt 8 — cart, wishlist, addresses and recently-viewed.
 *
 * The three things this file exists to prove:
 *
 *  1. PRICING AUTHORITY — a cart's breakdown is byte-identical to `/pricing/quote` for the same
 *     items, component by component, not merely on the grand total.
 *  2. CONCURRENCY — parallel first requests produce exactly one ACTIVE cart, parallel identical
 *     adds produce one line, and simultaneous quantity updates never silently lose one.
 *  3. THE CART NEVER RESERVES STOCK — `reservedQty` is untouched by anything in this file.
 *
 * Hermetic: everything created here is created by the test.
 */

const app = createApp();
const API = '/api/v1';
const TEST_PASSWORD = 'Rosewood-Teak-2026';
const CUSTOMER_PASSWORD = 'CartTester@2026';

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
      name: `Cart ${roleCode}`,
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

/** A customer with a password, logged in, returning cookies + CSRF. */
async function customer(email: string): Promise<Session> {
  const existing = await prisma.customer.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: 'Cart Tester',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(CUSTOMER_PASSWORD),
      emailVerifiedAt: new Date(),
    },
  });

  const login = await request(app)
    .post(`${API}/auth/login`)
    .send({ identifier: email, password: CUSTOMER_PASSWORD });

  expect(login.status).toBe(200);
  return sessionFrom(login, 'cw_cus_csrf', existing.id);
}

function as(session: Session) {
  const csrf = (req: request.Test) =>
    req.set('Cookie', session.header).set('X-CSRF-Token', session.csrf);

  return {
    get: (url: string) => request(app).get(url).set('Cookie', session.header),
    post: (url: string) => csrf(request(app).post(url)),
    patch: (url: string) => csrf(request(app).patch(url)),
    put: (url: string) => csrf(request(app).put(url)),
    delete: (url: string) => csrf(request(app).delete(url)),
  };
}

/**
 * A guest browser. Supertest has no cookie jar across calls, so the guest cart cookie is carried
 * forward by hand — which is also a direct test that the cookie alone is enough to find the cart.
 */
class Guest {
  cookie = '';

  private capture(response: request.Response): request.Response {
    const cart = cookiesOf(response).find((value) => value.startsWith('cw_cart='));
    if (cart) this.cookie = cart.split(';')[0]!;
    return response;
  }

  private headers(req: request.Test): request.Test {
    return this.cookie ? req.set('Cookie', this.cookie) : req;
  }

  async get(url: string): Promise<request.Response> {
    return this.capture(await this.headers(request(app).get(`${API}${url}`)));
  }

  async post(url: string, body?: unknown): Promise<request.Response> {
    return this.capture(await this.headers(request(app).post(`${API}${url}`)).send(body ?? {}));
  }

  async patch(url: string, body?: unknown): Promise<request.Response> {
    return this.capture(await this.headers(request(app).patch(`${API}${url}`)).send(body ?? {}));
  }

  async put(url: string, body?: unknown): Promise<request.Response> {
    return this.capture(await this.headers(request(app).put(`${API}${url}`)).send(body ?? {}));
  }

  async delete(url: string): Promise<request.Response> {
    return this.capture(await this.headers(request(app).delete(`${API}${url}`)));
  }
}

interface ProductFixture {
  id: string;
  slug: string;
  variantA: string;
  variantB: string;
}

async function fixture(slug: string): Promise<ProductFixture> {
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug },
    include: { variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' } } },
  });

  return {
    id: product.id,
    slug: product.slug,
    variantA: product.variants[0]!.id,
    variantB: (product.variants[1] ?? product.variants[0])!.id,
  };
}

/**
 * A product of this test's own, two variants in stock, so a test may trash it or delete a variant
 * without touching the seeded catalog the other tests share.
 */
async function disposableProduct(
  tag: string,
  options: { maxOrderQty?: number } = {},
): Promise<ProductFixture> {
  const unique = `${tag}-${Math.random().toString(36).slice(2, 8)}`;
  const product = await prisma.product.create({
    data: {
      sku: `CART-${unique}`.toUpperCase(),
      slug: `cart-${unique}`,
      name: `Disposable ${unique}`,
      status: 'ACTIVE',
      visibility: 'PUBLIC',
      basePricePaise: 12_500_00,
      maxOrderQty: options.maxOrderQty ?? null,
      publishedAt: new Date(Date.now() - 86_400_000),
    },
  });
  const variants: string[] = [];
  for (const index of [0, 1]) {
    const variant = await prisma.productVariant.create({
      data: {
        productId: product.id,
        sku: `CART-${unique}-${index}`.toUpperCase(),
        name: `Finish ${index + 1}`,
        position: index,
        isDefault: index === 0,
        defaultMark: mark(index === 0),
        stockQty: 0,
      },
    });
    await setStockForVariant(variant.id, 10);
    variants.push(variant.id);
  }
  return { id: product.id, slug: product.slug, variantA: variants[0]!, variantB: variants[1]! };
}

const CHECKOUT_BODY = {
  contact: { email: 'a049.buyer@example.com', phone: '919810000149' },
  shippingAddress: {
    fullName: 'Gone Buyer',
    phone: '919810000149',
    line1: '49 Test Road',
    city: 'Mumbai',
    state: 'Maharashtra',
    stateCode: 'MH',
    pincode: '400001',
  },
  sameAsShipping: true,
};

let sofa: ProductFixture;
let table: ProductFixture;
let superAdmin: Session;
let catalogManager: Session;
let orderManager: Session;

beforeAll(async () => {
  sofa = await fixture('kabir-3-seater-fabric-sofa');
  table = await fixture('banyan-live-edge-coffee-table');
  superAdmin = await admin('cart.super@clearwood.local', 'SUPER_ADMIN');
  catalogManager = await admin('cart.catalog@clearwood.local', 'CATALOG_MANAGER');
  orderManager = await admin('cart.order@clearwood.local', 'ORDER_MANAGER');
});

/* ------------------------------------------------------------------- lineKey */

describe('lineKey', () => {
  it('is independent of the order the option ids arrive in', () => {
    const forwards = buildLineKey({ productId: 'p1', variantId: 'v1', optionValueIds: ['a', 'b'] });
    const backwards = buildLineKey({
      productId: 'p1',
      variantId: 'v1',
      optionValueIds: ['b', 'a'],
    });
    expect(forwards).toBe(backwards);
  });

  it('separates two variants of the same product', () => {
    expect(buildLineKey({ productId: 'p1', variantId: 'v1' })).not.toBe(
      buildLineKey({ productId: 'p1', variantId: 'v2' }),
    );
  });

  it('separates two customizations of the same variant', () => {
    expect(buildLineKey({ productId: 'p1', variantId: 'v1', customizationHash: 'x' })).not.toBe(
      buildLineKey({ productId: 'p1', variantId: 'v1', customizationHash: 'y' }),
    );
  });

  it('hashes a customization by every key at every depth (A-094)', () => {
    const narrow = hashCustomization({ dims: { width: 180 } });
    expect(narrow).toMatch(/^[0-9a-f]{32}$/);
    expect(narrow).not.toBe(hashCustomization({ dims: { width: 240 } }));
    expect(hashCustomization({ a: [{ b: 1 }] })).not.toBe(hashCustomization({ a: [{ b: 2 }] }));
    // Key order is not a difference, at any depth.
    expect(hashCustomization({ x: 1, dims: { width: 180, depth: 90 } })).toBe(
      hashCustomization({ dims: { depth: 90, width: 180 }, x: 1 }),
    );
  });

  it('hashes a flat customization exactly as before, so a stored line keeps its key (A-094)', () => {
    const flat = { fabric: 'linen', arms: ['left', 'right'], cushions: 3, piping: null };
    const before = createHash('sha256')
      .update(JSON.stringify(flat, Object.keys(flat).sort()))
      .digest('hex')
      .slice(0, 32);
    expect(before).toMatch(/^[0-9a-f]{32}$/);
    expect(hashCustomization(flat)).toBe(before);
  });
});

/* -------------------------------------------------------------- guest cookie */

describe('guest identity', () => {
  it('does not mint a cookie for a read', async () => {
    const response = await request(app).get(`${API}/cart`);
    expect(response.status).toBe(200);
    expect(cookiesOf(response).some((cookie) => cookie.startsWith('cw_cart='))).toBe(false);
    expect(response.body.data.lines).toEqual([]);
  });

  it('mints an httpOnly cookie on the first write and finds the cart again with it', async () => {
    const guest = new Guest();
    const added = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });

    expect(added.status).toBe(201);
    expect(guest.cookie).toMatch(/^cw_cart=/);

    const raw = cookiesOf(added).find((cookie) => cookie.startsWith('cw_cart='))!;
    expect(raw).toContain('HttpOnly');

    const reread = await guest.get('/cart');
    expect(reread.body.data.lines).toHaveLength(1);
  });

  it('treats a tampered cookie as no cart at all rather than failing', async () => {
    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });

    const [name, value] = guest.cookie.split('=') as [string, string];
    const forged = `${name}=${value.slice(0, -4)}AAAA`;

    const response = await request(app).get(`${API}/cart`).set('Cookie', forged);
    expect(response.status).toBe(200);
    expect(response.body.data.lines).toEqual([]);
  });
});

/* ----------------------------------------- a request that changes no cart opens none (A-066) */

describe('a cart request that finds no cart opens none', () => {
  const GONE = 'cnothingbythisid000000000';
  const guestCookie = (response: request.Response) =>
    cookiesOf(response).some((cookie) => cookie.startsWith('cw_cart='));

  it('leaves the cart count unchanged after three cookieless validations', async () => {
    const before = await prisma.cart.count();
    const answers: request.Response[] = [];
    for (let call = 0; call < 3; call += 1) {
      answers.push(await request(app).post(`${API}/cart/validate`));
    }

    expect(await prisma.cart.count()).toBe(before);
    for (const validated of answers) {
      expect(validated.status, JSON.stringify(validated.body)).toBe(200);
      expect(validated.body.data).toMatchObject({ issues: [], isCheckoutReady: false, fixes: [] });
      expect(guestCookie(validated)).toBe(false);
    }
  });

  it('answers as for an empty cart, or with its 404, for a guest and a customer alike', async () => {
    const session = await customer(`cart.none.${Date.now().toString(36)}@example.com`);
    type Call = [method: 'post' | 'patch' | 'delete', url: string, body?: object];
    const asEmpty: Call[] = [
      ['post', '/cart/validate?autoFix=true'],
      ['delete', '/cart'],
      ['post', '/cart/reorder', { items: [{ lineId: GONE, position: 0 }] }],
      ['delete', '/cart/coupon'],
      ['post', '/cart/price-changes/acknowledge', {}],
    ];
    const aLine: Call[] = [
      ['patch', `/cart/items/${GONE}`, { qty: 2 }],
      ['delete', `/cart/items/${GONE}`],
      ['post', `/cart/items/${GONE}/save-for-later`],
      ['post', `/cart/items/${GONE}/move-to-cart`],
      ['post', `/cart/items/${GONE}/move-to-wishlist`, {}],
    ];
    const before = await prisma.cart.count();

    for (const headers of [{}, { Cookie: session.header, 'X-CSRF-Token': session.csrf }]) {
      const send = ([method, url, body]: Call) =>
        request(app)
          [method](`${API}${url}`)
          .set(headers)
          .send(body ?? {});

      for (const call of asEmpty) {
        const answer = await send(call);
        expect(answer.status, `${call[0]} ${call[1]}: ${JSON.stringify(answer.body)}`).toBe(200);
        expect(guestCookie(answer), `${call[1]} set a cookie`).toBe(false);
        if (!call[1].startsWith('/cart/validate')) {
          expect(answer.body.data).toMatchObject({ lines: [], version: 0 });
        }
      }
      for (const call of aLine) {
        const answer = await send(call);
        expect(answer.status, `${call[0]} ${call[1]}: ${JSON.stringify(answer.body)}`).toBe(404);
        expect(answer.body.error.code).toBe('NOT_FOUND');
        expect(guestCookie(answer), `${call[1]} set a cookie`).toBe(false);
      }
    }

    // A stale view is told so, as a write to an empty cart would be (BC-24).
    const stale = await request(app)
      .patch(`${API}/cart/items/${GONE}`)
      .set('If-Match', '3')
      .send({ qty: 2 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({
      code: 'CART_CONFLICT',
      details: { currentVersion: 0 },
    });

    expect(await prisma.cart.count()).toBe(before);
  });

  it('opens no cart for an add or a coupon it refuses, for a guest and a customer alike (A-066’s class)', async () => {
    const session = await customer(`cart.refused.${Date.now().toString(36)}@example.com`);
    const before = await prisma.cart.count();

    for (const headers of [{}, { Cookie: session.header, 'X-CSRF-Token': session.csrf }]) {
      const unknown = await request(app)
        .post(`${API}/cart/items`)
        .set(headers)
        .send({ productId: GONE, qty: 1 });
      expect(unknown.status, JSON.stringify(unknown.body)).toBe(404);
      expect(guestCookie(unknown)).toBe(false);

      const coupon = await request(app)
        .post(`${API}/cart/coupon`)
        .set(headers)
        .send({ code: 'WELCOME10' });
      expect(coupon.status, JSON.stringify(coupon.body)).toBe(422);
      expect(coupon.body.error.code).toBe('CART_EMPTY');
      expect(guestCookie(coupon)).toBe(false);
    }

    expect(await prisma.cart.count()).toBe(before);
  });
});

/* ------------------------------------------------------------ pricing authority */

describe('pricing authority', () => {
  it('matches /pricing/quote on every component, not just the total', async () => {
    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA, qty: 2 });
    await guest.post('/cart/items', { productId: table.id, variantId: table.variantA, qty: 1 });
    await guest.put('/cart/pincode', { pincode: '400001' });

    const cart = (await guest.get('/cart')).body.data;

    const quote = await request(app)
      .post(`${API}/pricing/quote`)
      .send({
        items: [
          { productId: sofa.id, variantId: sofa.variantA, qty: 2 },
          { productId: table.id, variantId: table.variantA, qty: 1 },
        ],
        pincode: '400001',
        channel: 'WEB',
      });

    expect(quote.status).toBe(200);

    for (const key of [
      'subtotalPaise',
      'discountPaise',
      'shippingPaise',
      'taxPaise',
      'roundingPaise',
      'grandTotalPaise',
    ] as const) {
      expect(cart.breakdown[key]).toBe(quote.body.data[key]);
    }
  });

  it('never reserves stock', async () => {
    const before = await prisma.productVariant.findUniqueOrThrow({
      where: { id: sofa.variantA },
      select: { reservedQty: true, stockQty: true },
    });

    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA, qty: 2 });

    const after = await prisma.productVariant.findUniqueOrThrow({
      where: { id: sofa.variantA },
      select: { reservedQty: true, stockQty: true },
    });

    expect(after).toEqual(before);
  });

  it('reports a price change instead of quietly re-pricing a line', async () => {
    const guest = new Guest();
    const added = await guest.post('/cart/items', {
      productId: table.id,
      variantId: table.variantA,
    });
    const lineId = added.body.data.lines[0].id as string;

    // Pretend the shopper added it when it was cheaper.
    await prisma.cartItem.update({
      where: { id: lineId },
      data: { addedUnitPricePaise: 100, lastUnitPricePaise: 100 },
    });

    const cart = (await guest.get('/cart')).body.data;
    const change = cart.priceChanges.find((entry: { lineId: string }) => entry.lineId === lineId);

    expect(change).toBeDefined();
    expect(change.direction).toBe('UP');
    expect(change.previousUnitPricePaise).toBe(100);
    // The displayed line total still comes from the engine, not from the stale snapshot.
    expect(cart.lines[0].unitPricePaise).toBeGreaterThan(100);
  });
});

/* ----------------------------------------------------------------- line rules */

describe('cart lines', () => {
  it('increments an existing line instead of adding a second one', async () => {
    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA, qty: 1 });
    const second = await guest.post('/cart/items', {
      productId: sofa.id,
      variantId: sofa.variantA,
      qty: 3,
    });

    expect(second.body.data.lines).toHaveLength(1);
    expect(second.body.data.lines[0].qty).toBe(4);
  });

  it('keeps two variants of the same product on separate lines', async () => {
    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    const second = await guest.post('/cart/items', {
      productId: sofa.id,
      variantId: sofa.variantB,
    });

    expect(second.body.data.lines).toHaveLength(2);
  });

  it('moves a line to saved-for-later and back, excluding it from the total meanwhile', async () => {
    const guest = new Guest();
    const added = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    const lineId = added.body.data.lines[0].id as string;

    const saved = await guest.post(`/cart/items/${lineId}/save-for-later`);
    expect(saved.body.data.lines).toHaveLength(0);
    expect(saved.body.data.savedForLater).toHaveLength(1);
    expect(saved.body.data.breakdown.grandTotalPaise).toBe(0);

    const restored = await guest.post(`/cart/items/${lineId}/move-to-cart`);
    expect(restored.body.data.lines).toHaveLength(1);
    expect(restored.body.data.breakdown.grandTotalPaise).toBeGreaterThan(0);
  });

  it('rejects an unknown product with 422 rather than creating an empty line', async () => {
    const guest = new Guest();
    const response = await guest.post('/cart/items', {
      productId: 'ckzzzzzzzzzzzzzzzzzzzzzzz',
    });
    expect([404, 422]).toContain(response.status);
  });

  it('keeps two made-to-order configurations on two lines (A-094)', async () => {
    const guest = new Guest();
    for (const width of [180, 240]) {
      const added = await guest.post('/cart/items', {
        productId: sofa.id,
        variantId: sofa.variantA,
        customization: { dims: { width, depth: 95 } },
      });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
    }

    const lines = (await guest.get('/cart')).body.data.lines as { qty: number }[];
    expect(lines.map((line) => line.qty)).toEqual([1, 1]);
  });

  it('tops up a line stored under the old key instead of splitting it (A-094)', async () => {
    const customization = { dims: { width: 200, depth: 95 } };
    const guest = new Guest();
    const first = await guest.post('/cart/items', {
      productId: table.id,
      variantId: table.variantA,
    });
    const own = (
      await prisma.variantAttributeValue.findMany({
        where: { variantId: sofa.variantB },
        select: { attributeValueId: true },
      })
    ).map((row) => row.attributeValueId);
    // A line written before A-094: its key hashed the customization without its nested keys.
    const before = createHash('sha256')
      .update(JSON.stringify(customization, Object.keys(customization).sort()))
      .digest('hex')
      .slice(0, 32);
    const legacy = await prisma.cartItem.create({
      data: {
        cartId: first.body.data.id as string,
        lineKey: buildLineKey({
          productId: sofa.id,
          variantId: sofa.variantB,
          optionValueIds: own,
          customizationHash: before,
        }),
        productId: sofa.id,
        variantId: sofa.variantB,
        qty: 1,
        selectedOptionsJson: JSON.stringify(own),
        customizationJson: JSON.stringify(customization),
        customizationHash: before,
        productNameSnapshot: 'Legacy line',
        skuSnapshot: 'LEGACY',
        position: 5,
      },
    });

    const again = await guest.post('/cart/items', {
      productId: sofa.id,
      variantId: sofa.variantB,
      customization,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    const sofaLines = (again.body.data.lines as { id: string; productId: string }[]).filter(
      (line) => line.productId === sofa.id,
    );
    expect(sofaLines).toEqual([expect.objectContaining({ id: legacy.id, qty: 2 })]);
    const stored = await prisma.cartItem.findUniqueOrThrow({ where: { id: legacy.id } });
    expect(stored.customizationHash).toBe(hashCustomization(customization));
    expect(stored.lineKey).toBe(
      buildLineKey({
        productId: sofa.id,
        variantId: sofa.variantB,
        optionValueIds: own,
        customizationHash: hashCustomization(customization),
      }),
    );
  });
});

/* ---------------------------------------------------------------- concurrency */

describe('concurrency', () => {
  it('creates exactly one ACTIVE cart when the first two requests race', async () => {
    const sessionCookie = `cw_cart=${
      // Mint a cookie once, then reuse it for both racing requests.
      cookiesOf(
        await request(app)
          .post(`${API}/cart/items`)
          .send({ productId: table.id, variantId: table.variantA }),
      )
        .find((cookie) => cookie.startsWith('cw_cart='))!
        .split(';')[0]!
        .split('=')[1]
    }`;

    await Promise.all([
      request(app)
        .post(`${API}/cart/items`)
        .set('Cookie', sessionCookie)
        .send({ productId: sofa.id, variantId: sofa.variantA }),
      request(app)
        .post(`${API}/cart/items`)
        .set('Cookie', sessionCookie)
        .send({ productId: sofa.id, variantId: sofa.variantB }),
    ]);

    const sessionId = sessionCookie.split('=')[1]!.split('.')[0];
    const active = await prisma.cart.count({ where: { sessionId, status: 'ACTIVE' } });
    expect(active).toBe(1);
  });

  it('collapses ten parallel identical adds onto one line', async () => {
    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA, qty: 1 });

    await Promise.all(
      Array.from({ length: 9 }, () =>
        request(app)
          .post(`${API}/cart/items`)
          .set('Cookie', guest.cookie)
          .send({ productId: sofa.id, variantId: sofa.variantA, qty: 1 }),
      ),
    );

    const cart = (await guest.get('/cart')).body.data;
    expect(cart.lines).toHaveLength(1);
    expect(cart.lines[0].qty).toBe(10);
  });

  it('answers ten simultaneous first adds of one configuration with 201 each and one line of ten (A-096)', async () => {
    const guest = new Guest();
    // The cart exists, the line does not: the line's first insert is among the ten.
    await guest.post('/cart/items', { productId: table.id, variantId: table.variantA, qty: 1 });

    const answers = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post(`${API}/cart/items`)
          .set('Cookie', guest.cookie)
          .send({ productId: sofa.id, variantId: sofa.variantB, qty: 1 }),
      ),
    );

    expect(
      answers.map((answer) => answer.status),
      JSON.stringify(answers.find((answer) => answer.status !== 201)?.body ?? null),
    ).toEqual(Array.from({ length: 10 }, () => 201));
    const lines = (
      (await guest.get('/cart')).body.data.lines as { productId: string; qty: number }[]
    ).filter((line) => line.productId === sofa.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.qty).toBe(10);
  });

  it('gives a signed-in shopper with no cart one cart and one line from ten simultaneous adds (A-096)', async () => {
    const session = await customer(`cart.a096.${Date.now().toString(36)}@example.com`);

    const answers = await Promise.all(
      Array.from({ length: 10 }, () =>
        as(session)
          .post(`${API}/cart/items`)
          .send({ productId: sofa.id, variantId: sofa.variantB, qty: 1 }),
      ),
    );

    expect(
      answers.map((answer) => answer.status),
      JSON.stringify(answers.find((answer) => answer.status !== 201)?.body ?? null),
    ).toEqual(Array.from({ length: 10 }, () => 201));
    const carts = await prisma.cart.findMany({
      where: { customerId: session.id, status: 'ACTIVE' },
      include: { items: true },
    });
    expect(carts).toHaveLength(1);
    expect(carts[0]!.items.map((item) => item.qty)).toEqual([10]);
  });

  it('never loses one of two simultaneous quantity updates', async () => {
    const guest = new Guest();
    const added = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    const lineId = added.body.data.lines[0].id as string;

    const responses = await Promise.all([
      request(app)
        .patch(`${API}/cart/items/${lineId}`)
        .set('Cookie', guest.cookie)
        .send({ qty: 4 }),
      request(app)
        .patch(`${API}/cart/items/${lineId}`)
        .set('Cookie', guest.cookie)
        .send({ qty: 7 }),
    ]);

    // Either both applied in some order, or one was rejected outright with a conflict. What must
    // NEVER happen is a 200 whose result is a quantity nobody asked for.
    const accepted = responses.filter((response) => response.status === 200);
    expect(accepted.length).toBeGreaterThan(0);
    responses
      .filter((response) => response.status !== 200)
      .forEach((response) => expect(response.status).toBe(409));

    const final = (await guest.get('/cart')).body.data.lines[0].qty;
    expect([4, 7]).toContain(final);
  });
});

/* ------------------------------------------- A-095: a read never writes, a change stays shown */

describe('price changes stay until the shopper acts on them (A-095)', () => {
  type Change = { lineId: string; previousUnitPricePaise: number; direction: string };

  /** A line whose snapshot says the shopper last saw it at ₹1, as if the price rose since. */
  async function pretendSeenAtOneRupee(lineId: string): Promise<void> {
    await prisma.cartItem.update({
      where: { id: lineId },
      data: { addedUnitPricePaise: 100, lastUnitPricePaise: 100 },
    });
  }

  it('reads the cart without writing anything, and reports the change on every read', async () => {
    const guest = new Guest();
    const added = await guest.post('/cart/items', {
      productId: table.id,
      variantId: table.variantA,
    });
    const lineId = added.body.data.lines[0].id as string;
    await pretendSeenAtOneRupee(lineId);
    const cartBefore = await prisma.cart.findUniqueOrThrow({ where: { id: added.body.data.id } });
    const lineBefore = await prisma.cartItem.findUniqueOrThrow({ where: { id: lineId } });

    for (const read of [await guest.get('/cart'), await guest.get('/cart')]) {
      expect(read.status).toBe(200);
      expect(read.body.data.priceChanges as Change[]).toEqual([
        expect.objectContaining({ lineId, previousUnitPricePaise: 100, direction: 'UP' }),
      ]);
    }
    expect((await guest.get('/cart/summary')).status).toBe(200);

    // Nothing moved: not the line's snapshot, not the cart's activity clock, quote or version.
    expect(await prisma.cartItem.findUniqueOrThrow({ where: { id: lineId } })).toEqual(lineBefore);
    expect(await prisma.cart.findUniqueOrThrow({ where: { id: added.body.data.id } })).toEqual(
      cartBefore,
    );
  });

  it('keeps a change shown until the shopper acknowledges it or changes that line', async () => {
    const guest = new Guest();
    await guest.post('/cart/items', { productId: table.id, variantId: table.variantA });
    const added = await guest.post('/cart/items', {
      productId: sofa.id,
      variantId: sofa.variantA,
    });
    const lines = added.body.data.lines as { id: string; productId: string }[];
    const tableLine = lines.find((line) => line.productId === table.id)!.id;
    const sofaLine = lines.find((line) => line.productId === sofa.id)!.id;
    await pretendSeenAtOneRupee(tableLine);
    await pretendSeenAtOneRupee(sofaLine);

    // Changing the sofa line acknowledges the sofa's price, and only the sofa's.
    const changed = await guest.patch(`/cart/items/${sofaLine}`, { qty: 2 });
    expect(changed.status).toBe(200);
    const stillShown = (await guest.get('/cart')).body.data.priceChanges as Change[];
    expect(stillShown.map((change) => change.lineId)).toEqual([tableLine]);

    // The explicit acknowledgement takes the rest, and the next read agrees.
    const acknowledged = await guest.post('/cart/price-changes/acknowledge', {});
    expect(acknowledged.status, JSON.stringify(acknowledged.body)).toBe(200);
    expect(acknowledged.body.data.priceChanges).toEqual([]);
    expect(acknowledged.body.data.version).toBeGreaterThan(changed.body.data.version);
    expect((await guest.get('/cart')).body.data.priceChanges).toEqual([]);
    const seen = await prisma.cartItem.findUniqueOrThrow({ where: { id: tableLine } });
    expect(seen.lastUnitPricePaise).toBe(
      (acknowledged.body.data.lines as { id: string; unitPricePaise: number }[]).find(
        (line) => line.id === tableLine,
      )!.unitPricePaise,
    );
    expect(seen.lastUnitPricePaise).toBeGreaterThan(100);
  });
});

/* ----------------------------------------------------------------- validation */

describe('validation', () => {
  it('reports an over-max quantity as a blocking issue and autoFix clamps it', async () => {
    const guest = new Guest();
    const added = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    const lineId = added.body.data.lines[0].id as string;

    // Write past the API ceiling directly: the point is what `validate` does with a bad row.
    await prisma.cartItem.update({ where: { id: lineId }, data: { qty: 999 } });

    const reported = await guest.post('/cart/validate');
    expect(reported.body.data.isCheckoutReady).toBe(false);
    expect(reported.body.data.blockingCount).toBeGreaterThan(0);

    const fixed = await request(app)
      .post(`${API}/cart/validate?autoFix=true`)
      .set('Cookie', guest.cookie)
      .send({});

    expect(fixed.body.data.fixes.length).toBeGreaterThan(0);

    const after = await prisma.cartItem.findUniqueOrThrow({ where: { id: lineId } });
    expect(after.qty).toBeLessThan(999);
  });

  it('rejects an unknown coupon with a reason instead of applying it', async () => {
    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });

    const response = await guest.post('/cart/coupon', { code: 'NOTAREALCOUPON' });
    const coupon = response.body.data.coupon;

    expect(coupon.applied).toBe(false);
    expect(coupon.rejectionCode).toBeTruthy();
    expect(response.body.data.breakdown.discountPaise).toBe(0);
  });

  it('names the coupon autoFix dropped (BC-25)', async () => {
    const guest = new Guest();
    const added = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    // A coupon the admin has since deleted.
    await prisma.cart.update({
      where: { id: added.body.data.id },
      data: { couponCode: 'GONE-SINCE-ADDED' },
    });

    const fixed = await request(app)
      .post(`${API}/cart/validate?autoFix=true`)
      .set('Cookie', guest.cookie)
      .send({});

    expect(fixed.status).toBe(200);
    expect(fixed.body.data.droppedCoupon).toBe('GONE-SINCE-ADDED');
    const cart = await prisma.cart.findUniqueOrThrow({ where: { id: added.body.data.id } });
    expect(cart.couponCode).toBeNull();

    const reported = await guest.post('/cart/validate');
    expect(reported.body.data.droppedCoupon).toBeNull();
  });

  it('applies autoFix only to the cart it planned on: a change made meanwhile is kept (A-092’s class)', async () => {
    const piece = await disposableProduct('autofix');
    const guest = new Guest();
    const added = await guest.post('/cart/items', {
      productId: piece.id,
      variantId: piece.variantA,
      qty: 6,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const lineId = added.body.data.lines[0].id as string;
    // Only 3 left: autoFix plans to clamp the line from 6 to 3.
    await setStockForVariant(piece.variantA, 3);

    // The fix is planned on the cart as read; the shopper lowers the line to 1 before it lands.
    const real = cartValidationService.factsFor.bind(cartValidationService);
    let held = false;
    let arrive!: () => void;
    let open!: () => void;
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    const gate = new Promise<void>((resolve) => (open = resolve));
    vi.spyOn(cartValidationService, 'factsFor').mockImplementation(async (cart) => {
      const facts = await real(cart);
      if (!held) {
        held = true;
        arrive();
        await gate;
      }
      return facts;
    });

    const validating = guest.post('/cart/validate?autoFix=true', {});
    await reached;
    let lowered: request.Response;
    try {
      lowered = await guest.patch(`/cart/items/${lineId}`, { qty: 1 });
    } finally {
      open();
    }
    const fixed = await validating;
    vi.restoreAllMocks();

    expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    expect((await prisma.cartItem.findUniqueOrThrow({ where: { id: lineId } })).qty).toBe(1);
    expect(fixed.body.data.fixes).toEqual([]);
  });
});

/* -------------------------------------------------------------- cart version */

describe('cart version (BC-24)', () => {
  it('moves on every change the shopper makes, and not on a read', async () => {
    const guest = new Guest();
    const added = (
      await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA })
    ).body.data;
    const lineId = added.lines[0].id as string;

    const read = (await guest.get('/cart')).body.data.version as number;
    expect(read).toBe(added.version);

    const versions = [read];
    versions.push((await guest.patch(`/cart/items/${lineId}`, { qty: 2 })).body.data.version);
    versions.push((await guest.put('/cart/pincode', { pincode: '400001' })).body.data.version);
    versions.push((await guest.post(`/cart/items/${lineId}/save-for-later`)).body.data.version);
    versions.push((await guest.post(`/cart/items/${lineId}/move-to-cart`)).body.data.version);
    versions.push((await guest.delete(`/cart/items/${lineId}`)).body.data.version);

    for (let index = 1; index < versions.length; index += 1) {
      expect(versions[index]).toBeGreaterThan(versions[index - 1]!);
    }
  });

  it('refuses a write made against an older version with If-Match', async () => {
    const guest = new Guest();
    const added = (
      await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA })
    ).body.data;
    const lineId = added.lines[0].id as string;
    const seen = added.version as number;

    // Another tab changes the cart first.
    const other = await request(app)
      .patch(`${API}/cart/items/${lineId}`)
      .set('Cookie', guest.cookie)
      .set('If-Match', String(seen))
      .send({ qty: 3 });
    expect(other.status).toBe(200);

    const stale = await request(app)
      .patch(`${API}/cart/items/${lineId}`)
      .set('Cookie', guest.cookie)
      .set('If-Match', `"${seen}"`)
      .send({ qty: 5 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('CART_CONFLICT');
    expect(stale.body.error.details.currentVersion).toBe(other.body.data.version);
    expect((await guest.get('/cart')).body.data.lines[0].qty).toBe(3);

    const malformed = await request(app)
      .delete(`${API}/cart/items/${lineId}`)
      .set('Cookie', guest.cookie)
      .set('If-Match', 'yesterday');
    expect(malformed.status).toBe(422);

    const withoutHeader = await guest.delete(`/cart/items/${lineId}`);
    expect(withoutHeader.status).toBe(200);
  });

  /** Every cart write the storefront may send with If-Match (each is documented with the header). */
  const guardedWrites: [
    string,
    (
      lineId: string,
      code: string,
    ) => { method: 'patch' | 'post' | 'put' | 'delete'; url: string; body?: object },
  ][] = [
    [
      'change a quantity',
      (lineId) => ({ method: 'patch', url: `/cart/items/${lineId}`, body: { qty: 2 } }),
    ],
    ['remove a line', (lineId) => ({ method: 'delete', url: `/cart/items/${lineId}` })],
    [
      'save a line for later',
      (lineId) => ({ method: 'post', url: `/cart/items/${lineId}/save-for-later` }),
    ],
    [
      'move a line back to the cart',
      (lineId) => ({ method: 'post', url: `/cart/items/${lineId}/move-to-cart` }),
    ],
    [
      'move a line to the wishlist',
      (lineId) => ({ method: 'post', url: `/cart/items/${lineId}/move-to-wishlist` }),
    ],
    [
      'reorder the lines',
      (lineId) => ({
        method: 'post',
        url: '/cart/reorder',
        body: { items: [{ lineId, position: 1 }] },
      }),
    ],
    ['empty the cart', () => ({ method: 'delete', url: '/cart' })],
    [
      'set the delivery pincode',
      () => ({ method: 'put', url: '/cart/pincode', body: { pincode: '400001' } }),
    ],
    [
      'apply a coupon',
      (_lineId, code) => ({ method: 'post', url: '/cart/coupon', body: { code } }),
    ],
    ['remove the coupon', () => ({ method: 'delete', url: '/cart/coupon' })],
  ];

  it.each(guardedWrites)(
    'refuses a stale If-Match and moves the version when fresh: %s',
    async (name, write) => {
      const index = guardedWrites.findIndex(([label]) => label === name);
      const code = `BC24${Date.now().toString(36)}${index}`.toUpperCase();
      await prisma.coupon.create({
        data: { code, name: 'BC-24 version', type: 'FIXED', valuePaise: 10_000, isStackable: true },
      });
      const guest = new Guest();
      const added = (
        await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA })
      ).body.data;
      const lineId = added.lines[0].id as string;
      if (name === 'remove the coupon') {
        expect((await guest.post('/cart/coupon', { code })).body.data.coupon.applied).toBe(true);
      }

      const seen = (await guest.get('/cart')).body.data.version as number;
      // Another tab changes the cart first.
      const other = await guest.put('/cart/pincode', { pincode: '560001' });
      expect(other.status).toBe(200);
      const current = other.body.data.version as number;
      expect(current).toBeGreaterThan(seen);

      const { method, url, body } = write(lineId, code);
      const send = (version: number) =>
        request(app)
          [method](`${API}${url}`)
          .set('Cookie', guest.cookie)
          .set('If-Match', String(version))
          .send(body ?? {});

      const stale = await send(seen);
      expect(stale.status, JSON.stringify(stale.body)).toBe(409);
      expect(stale.body.error.code).toBe('CART_CONFLICT');
      expect(stale.body.error.details.currentVersion).toBe(current);
      expect((await guest.get('/cart')).body.data.version).toBe(current);

      const fresh = await send(current);
      expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
      expect((await guest.get('/cart')).body.data.version).toBeGreaterThan(current);
    },
  );

  it('saves nothing to the wishlist when a move from a stale view is refused (A-092’s class)', async () => {
    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    const added = (
      await guest.post('/cart/items', { productId: table.id, variantId: table.variantA })
    ).body.data;
    const sofaLine = (added.lines as { id: string; productId: string }[]).find(
      (line) => line.productId === sofa.id,
    )!;
    const seen = added.version as number;

    // The move has checked the version it was sent with when another tab changes the cart.
    const real = cartService.resolveLine.bind(cartService);
    let held = false;
    let arrive!: () => void;
    let open!: () => void;
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    const gate = new Promise<void>((resolve) => (open = resolve));
    vi.spyOn(cartService, 'resolveLine').mockImplementation(async (input) => {
      const line = await real(input);
      if (!held) {
        held = true;
        arrive();
        await gate;
      }
      return line;
    });

    const moving = request(app)
      .post(`${API}/cart/items/${sofaLine.id}/move-to-wishlist`)
      .set('Cookie', guest.cookie)
      .set('If-Match', String(seen))
      .send({})
      .then((response) => response);
    await reached;
    let other: request.Response;
    try {
      other = await guest.put('/cart/pincode', { pincode: '560001' });
    } finally {
      open();
    }
    const moved = await moving;
    vi.restoreAllMocks();

    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect(moved.status, JSON.stringify(moved.body)).toBe(409);
    expect(moved.body.error.code).toBe('CART_CONFLICT');
    const cart = (await guest.get('/cart')).body.data as { lines: { id: string }[] };
    expect(cart.lines.map((line) => line.id)).toContain(sofaLine.id);
    const lists = (await guest.get('/wishlists')).body.data as {
      items: { productId: string }[];
    }[];
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.flatMap((list) => list.items.map((item) => item.productId))).not.toContain(
      sofa.id,
    );
  });
});

/* ---------------------------------------------------------------------- merge */

describe('merge on login', () => {
  it('sums overlapping lines, keeps the customer cart and retires the guest one', async () => {
    const session = await customer('cart.merge@example.com');

    // The customer already has a sofa in their cart.
    await as(session).post(`${API}/cart/items`).send({
      productId: sofa.id,
      variantId: sofa.variantA,
      qty: 1,
    });

    // The same person, browsing as a guest first, adds the same sofa plus a table.
    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA, qty: 2 });
    await guest.post('/cart/items', { productId: table.id, variantId: table.variantA, qty: 1 });

    const guestSessionId = guest.cookie.split('=')[1]!.split('.')[0];

    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${session.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', session.csrf)
      .send({ strategy: 'SUM_QUANTITIES' });

    expect(merged.status).toBe(200);
    expect(merged.body.data.merged).toBe(true);
    expect(merged.body.data.incremented + merged.body.data.added).toBeGreaterThan(0);

    const cart = (await as(session).get(`${API}/cart`)).body.data;
    const sofaLine = cart.lines.find((line: { productId: string }) => line.productId === sofa.id);
    expect(sofaLine.qty).toBe(3);
    expect(cart.lines).toHaveLength(2);

    const guestCart = await prisma.cart.findFirstOrThrow({
      where: { sessionId: guestSessionId },
      orderBy: { createdAt: 'desc' },
    });
    expect(guestCart.status).toBe('MERGED');
    expect(guestCart.mergedIntoCartId).toBe(cart.id);
    // Retired, not deleted — the lines are still there for reporting.
    expect(await prisma.cartItem.count({ where: { cartId: guestCart.id } })).toBeGreaterThan(0);
  });

  it('merges a guest cart once when two sign-ins merge it at the same moment (A-093)', async () => {
    const session = await customer(`cart.a093.${Date.now().toString(36)}@example.com`);
    await as(session)
      .post(`${API}/cart/items`)
      .send({ productId: sofa.id, variantId: sofa.variantA, qty: 1 });
    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA, qty: 1 });

    // Both merges read the guest cart before either writes: the race is real every time.
    const real = cartRepository.findActiveByOwnerKey.bind(cartRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(cartRepository, 'findActiveByOwnerKey').mockImplementation(async (key: string) => {
      const row = await real(key);
      if (key.startsWith('s:') && arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return row;
    });

    try {
      const answers = await Promise.all(
        [1, 2].map(() =>
          request(app)
            .post(`${API}/cart/merge`)
            .set('Cookie', `${session.header}; ${guest.cookie}`)
            .set('X-CSRF-Token', session.csrf)
            .send({}),
        ),
      );
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      expect(answers.map((answer) => answer.body.data.merged as boolean).sort()).toEqual([
        false,
        true,
      ]);
    } finally {
      vi.restoreAllMocks();
    }

    const lines = (await as(session).get(`${API}/cart`)).body.data.lines as {
      productId: string;
      qty: number;
    }[];
    expect(lines.map((line) => [line.productId, line.qty])).toEqual([[sofa.id, 2]]);
    const events = await prisma.cartEvent.findMany({
      where: { type: 'MERGED_IN', cart: { customerId: session.id } },
    });
    expect(events).toHaveLength(1);
  });

  it('merges a guest line stored under the old key into its twin (A-094)', async () => {
    const customization = { dims: { width: 210, depth: 95 } };
    const session = await customer(`cart.a094.${Date.now().toString(36)}@example.com`);
    const own = (
      await prisma.variantAttributeValue.findMany({
        where: { variantId: sofa.variantB },
        select: { attributeValueId: true },
      })
    ).map((row) => row.attributeValueId);
    const mine = await as(session)
      .post(`${API}/cart/items`)
      .send({ productId: sofa.id, variantId: sofa.variantB, customization });
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);

    const guest = new Guest();
    const first = await guest.post('/cart/items', {
      productId: table.id,
      variantId: table.variantA,
    });
    // The guest's line was written before A-094: its key hashed the customization without its
    // nested keys.
    const before = createHash('sha256')
      .update(JSON.stringify(customization, Object.keys(customization).sort()))
      .digest('hex')
      .slice(0, 32);
    await prisma.cartItem.create({
      data: {
        cartId: first.body.data.id as string,
        lineKey: buildLineKey({
          productId: sofa.id,
          variantId: sofa.variantB,
          optionValueIds: own,
          customizationHash: before,
        }),
        productId: sofa.id,
        variantId: sofa.variantB,
        qty: 1,
        selectedOptionsJson: JSON.stringify(own),
        customizationJson: JSON.stringify(customization),
        customizationHash: before,
        productNameSnapshot: 'Legacy line',
        skuSnapshot: 'LEGACY',
        position: 5,
      },
    });

    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${session.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', session.csrf)
      .send({});
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);

    const lines = (await as(session).get(`${API}/cart`)).body.data.lines as {
      productId: string;
      qty: number;
    }[];
    expect(lines.filter((line) => line.productId === sofa.id).map((line) => line.qty)).toEqual([2]);
  });

  it('reports the guest’s coupon as taken when the account had none', async () => {
    const code = `MRG${Date.now().toString(36)}`.toUpperCase();
    await prisma.coupon.create({
      data: { code, name: 'Merge coupon', type: 'FIXED', valuePaise: 10_000 },
    });
    const session = await customer(`cart.merge.coupon.${Date.now().toString(36)}@example.com`);
    const guest = new Guest();
    await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    const applied = await guest.post('/cart/coupon', { code });
    expect(applied.body.data.coupon).toMatchObject({ code, applied: true });

    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${session.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', session.csrf)
      .send({});

    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect(merged.body.data.couponOutcome).toBe('TOOK_GUEST');
    expect((await as(session).get(`${API}/cart`)).body.data.coupon).toMatchObject({ code });
  });

  it('leaves out a guest line with nothing in stock, and says it is out of stock', async () => {
    const piece = await disposableProduct('merge-gone');
    const session = await customer(`cart.merge.stock.${Date.now().toString(36)}@example.com`);
    const guest = new Guest();
    const added = await guest.post('/cart/items', {
      productId: piece.id,
      variantId: piece.variantA,
      qty: 2,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const lineKey = (added.body.data.lines as { lineKey: string }[])[0]!.lineKey;
    await setStockForVariant(piece.variantA, 0);

    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${session.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', session.csrf)
      .send({});

    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect(merged.body.data).toMatchObject({
      merged: true,
      added: 0,
      clamped: [],
      skipped: [{ lineKey, reason: 'OUT_OF_STOCK' }],
    });
    const lines = (await as(session).get(`${API}/cart`)).body.data.lines as { productId: string }[];
    expect(lines.filter((line) => line.productId === piece.id)).toEqual([]);
  });

  it('names the limit that lowered a merged line', async () => {
    // A made-to-order piece has no stock to run out of: its maximum is what lowers it.
    const madeToOrder = await disposableProduct('merge-mto', { maxOrderQty: 3 });
    await prisma.product.update({ where: { id: madeToOrder.id }, data: { isMadeToOrder: true } });
    const lastOne = await disposableProduct('merge-last');
    const session = await customer(`cart.merge.limit.${Date.now().toString(36)}@example.com`);
    const guest = new Guest();
    const keys = new Map<string, string>();
    for (const piece of [madeToOrder, lastOne]) {
      const line = { productId: piece.id, variantId: piece.variantA, qty: 2 };
      expect((await as(session).post(`${API}/cart/items`).send(line)).status).toBe(201);
      const added = await guest.post('/cart/items', line);
      const lines = added.body.data.lines as { productId: string; lineKey: string }[];
      keys.set(piece.id, lines.find((entry) => entry.productId === piece.id)!.lineKey);
    }
    // One left in stock is what lowers the other.
    await setStockForVariant(lastOne.variantA, 1);

    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${session.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', session.csrf)
      .send({});

    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    const clamped = merged.body.data.clamped as unknown[];
    expect(clamped).toHaveLength(2);
    expect(clamped).toEqual(
      expect.arrayContaining([
        {
          lineKey: keys.get(madeToOrder.id),
          requestedQty: 4,
          finalQty: 3,
          reason: 'MAX_ORDER_QTY',
        },
        { lineKey: keys.get(lastOne.id), requestedQty: 4, finalQty: 1, reason: 'STOCK' },
      ]),
    );
  });

  it('is a no-op the second time', async () => {
    const session = await customer('cart.merge.idempotent@example.com');
    const guest = new Guest();
    await guest.post('/cart/items', { productId: table.id, variantId: table.variantA, qty: 1 });

    const headers = { Cookie: `${session.header}; ${guest.cookie}` };

    const first = await request(app)
      .post(`${API}/cart/merge`)
      .set(headers)
      .set('X-CSRF-Token', session.csrf)
      .send({});

    const second = await request(app)
      .post(`${API}/cart/merge`)
      .set(headers)
      .set('X-CSRF-Token', session.csrf)
      .send({});

    expect(first.body.data.merged).toBe(true);
    expect(second.body.data.merged).toBe(false);

    const cart = (await as(session).get(`${API}/cart`)).body.data;
    expect(cart.lines).toHaveLength(1);
    expect(cart.lines[0].qty).toBe(1);
  });

  it('merges automatically on the existing login route, with no separate call', async () => {
    const email = 'cart.merge.login@example.com';
    await customer(email);

    const guest = new Guest();
    await guest.post('/cart/items', { productId: table.id, variantId: table.variantA, qty: 1 });

    const login = await request(app)
      .post(`${API}/auth/login`)
      .set('Cookie', guest.cookie)
      .send({ identifier: email, password: CUSTOMER_PASSWORD });

    expect(login.status).toBe(200);

    const session = sessionFrom(login, 'cw_cus_csrf', '');
    const cart = (await request(app).get(`${API}/cart`).set('Cookie', session.header)).body.data;

    expect(cart.lines.some((line: { productId: string }) => line.productId === table.id)).toBe(
      true,
    );
  });
});

/* ------------------------------------------------------------------- wishlist */

describe('wishlist', () => {
  it('creates a default list on first use and moves an item into the cart', async () => {
    const session = await customer('cart.wishlist@example.com');

    const lists = await as(session).get(`${API}/wishlists`);
    expect(lists.status).toBe(200);

    const listId = lists.body.data[0].id as string;
    expect(lists.body.data[0].isDefault).toBe(true);

    const added = await as(session)
      .post(`${API}/wishlists/${listId}/items`)
      .send({ productId: sofa.id, variantId: sofa.variantA });

    expect(added.body.data.items).toHaveLength(1);
    const itemId = added.body.data.items[0].id as string;

    const moved = await as(session)
      .post(`${API}/wishlists/${listId}/items/${itemId}/move-to-cart`)
      .send({ qty: 1 });

    expect(moved.status).toBe(200);
    expect(moved.body.data.cart.lines).toHaveLength(1);
    expect(moved.body.data.wishlist.items).toHaveLength(0);

    const after = await as(session).get(`${API}/wishlists`);
    expect(after.body.data[0].items).toHaveLength(0);
  });

  it('flags a price drop without ever showing the stale price', async () => {
    const session = await customer('cart.wishlist.drop@example.com');
    const lists = await as(session).get(`${API}/wishlists`);
    const listId = lists.body.data[0].id as string;

    const added = await as(session)
      .post(`${API}/wishlists/${listId}/items`)
      .send({ productId: sofa.id, variantId: sofa.variantA });

    const itemId = added.body.data.items[0].id as string;
    const live = added.body.data.items[0].currentPricePaise as number;

    await prisma.wishlistItem.update({
      where: { id: itemId },
      data: { addedPricePaise: live + 500_000 },
    });

    const reread = await as(session).get(`${API}/wishlists`);
    const item = reread.body.data[0].items[0];

    expect(item.hasPriceDrop).toBe(true);
    expect(item.priceDropPaise).toBe(500_000);
    expect(item.currentPricePaise).toBe(live);
  });

  it('shares a list by token and exposes no customer identity', async () => {
    const session = await customer('cart.wishlist.share@example.com');
    const lists = await as(session).get(`${API}/wishlists`);
    const listId = lists.body.data[0].id as string;

    await as(session)
      .post(`${API}/wishlists/${listId}/items`)
      .send({ productId: sofa.id, variantId: sofa.variantA });

    const shared = await as(session).post(`${API}/wishlists/${listId}/share`);
    const token = shared.body.data.shareToken as string;
    expect(token).toBeTruthy();

    // Opened by a total stranger with no session at all.
    const publicView = await request(app).get(`${API}/wishlists/shared/${token}`);
    expect(publicView.status).toBe(200);

    const serialised = JSON.stringify(publicView.body);
    expect(serialised).not.toContain('cart.wishlist.share@example.com');
    expect(serialised).not.toContain(session.id);

    await as(session).delete(`${API}/wishlists/${listId}/share`);
    expect((await request(app).get(`${API}/wishlists/shared/${token}`)).status).toBe(404);
  });
});

/* -------------------------------------------------------------------- address */

describe('addresses', () => {
  it('keeps exactly one default and autofills the city from the pincode', async () => {
    const session = await customer('cart.address@example.com');

    const lookup = await request(app).get(`${API}/addresses/pincode/400001`);
    expect(lookup.status).toBe(200);
    expect(lookup.body.data.city).toBe('Mumbai');
    expect(lookup.body.data.isServiceable).toBe(true);

    const base = {
      fullName: 'Cart Tester',
      phone: '919810000011',
      line1: '1 Test Road',
      city: 'Mumbai',
      state: 'Maharashtra',
      stateCode: 'MH',
      pincode: '400001',
    };

    const first = await as(session)
      .post(`${API}/me/addresses`)
      .send({ ...base, label: 'One', isDefaultShipping: true });
    const second = await as(session)
      .post(`${API}/me/addresses`)
      .send({ ...base, label: 'Two', isDefaultShipping: true });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const list = await as(session).get(`${API}/me/addresses`);
    const defaults = list.body.data.filter(
      (address: { isDefaultShipping: boolean }) => address.isDefaultShipping,
    );
    expect(defaults).toHaveLength(1);
    expect(defaults[0].label).toBe('Two');
  });

  it('answers 404, not 403, for another customer’s address', async () => {
    const owner = await customer('cart.address.owner@example.com');
    const stranger = await customer('cart.address.stranger@example.com');

    const created = await as(owner).post(`${API}/me/addresses`).send({
      fullName: 'Owner',
      phone: '919810000012',
      line1: '2 Test Road',
      city: 'Mumbai',
      state: 'Maharashtra',
      stateCode: 'MH',
      pincode: '400001',
    });

    const id = created.body.data.id as string;
    expect((await as(stranger).get(`${API}/me/addresses/${id}`)).status).toBe(404);
  });

  it('rejects a malformed pincode with 422', async () => {
    const session = await customer('cart.address.invalid@example.com');
    const response = await as(session).post(`${API}/me/addresses`).send({
      fullName: 'Bad Pin',
      phone: '919810000013',
      line1: '3 Test Road',
      city: 'Mumbai',
      state: 'Maharashtra',
      stateCode: 'MH',
      pincode: '4000',
    });

    expect(response.status).toBe(422);
  });
});

/* ------------------------------------------------------------ product signals */

describe('product signals', () => {
  it('increments the cart-add counter on the existing ProductStat row', async () => {
    const before = await prisma.productStat.findUnique({ where: { productId: table.id } });

    const guest = new Guest();
    await guest.post('/cart/items', { productId: table.id, variantId: table.variantA });
    await catalogEvents.settled();

    const after = await prisma.productStat.findUniqueOrThrow({ where: { productId: table.id } });
    expect(after.cartAddCount).toBeGreaterThan(before?.cartAddCount ?? 0);
  });

  it('counts an add once when its delivery outlives its lease and another claim takes it over (A-129)', async () => {
    await catalogEvents.settled();
    const before =
      (await prisma.productStat.findUnique({ where: { productId: table.id } }))?.cartAddCount ?? 0;

    // The API's own delivery of the add stalls inside the counter.
    const original = productStatRepository.incrementCartAdd.bind(productStatRepository);
    const gates: (() => void)[] = [];
    vi.spyOn(productStatRepository, 'incrementCartAdd').mockImplementation(async (...args) => {
      if (gates.length === 0) await new Promise<void>((resolve) => gates.push(resolve));
      return original(...args);
    });

    try {
      const guest = new Guest();
      const added = await guest.post('/cart/items', {
        productId: table.id,
        variantId: table.variantA,
      });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      const event = await prisma.outboxEvent.findFirstOrThrow({
        where: { topic: 'cart.item.added', aggregateId: added.body.data.id as string },
      });

      // The worker's clock says that delivery's lease ran out: it takes the row over. It delivers
      // the row at once, or waits for the stalled delivery whose transaction holds the row.
      const takeover = deliver({
        owner: 'worker',
        ids: [event.id],
        includeWorkerOnly: true,
        now: () => new Date(Date.now() + (env.OUTBOX_LEASE_SECONDS + 1) * 1_000),
      });
      await Promise.race([takeover, new Promise((resolve) => setTimeout(resolve, 1_000))]);
      gates[0]!();
      await takeover;
      await catalogEvents.settled();

      const after = await prisma.productStat.findUniqueOrThrow({ where: { productId: table.id } });
      expect(after.cartAddCount).toBe(before + 1);
      expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject(
        {
          status: 'DONE',
          leaseOwner: null,
        },
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});

/* ----------------------------------------------------------------- admin RBAC */

describe('admin carts', () => {
  it('lists carts for an ORDER_MANAGER', async () => {
    const response = await as(orderManager).get(`${API}/admin/carts?limit=5`);
    expect(response.status).toBe(200);
    expect(Array.isArray(response.body.data)).toBe(true);
  });

  it('reports stats with the lifecycle totals', async () => {
    const response = await as(superAdmin).get(`${API}/admin/carts/stats`);
    expect(response.status).toBe(200);
    expect(response.body.data.totals).toHaveProperty('active');
    expect(response.body.data.totals).toHaveProperty('abandoned');
  });

  it('refuses anonymous, customer and under-privileged admin callers', async () => {
    expect((await request(app).get(`${API}/admin/carts`)).status).toBe(401);

    const shopper = await customer('cart.rbac@example.com');
    expect((await as(shopper).get(`${API}/admin/carts`)).status).toBe(401);

    expect((await as(catalogManager).get(`${API}/admin/carts`)).status).toBe(403);
  });

  it('re-quotes a cart live in the detail view', async () => {
    const guest = new Guest();
    const added = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    const cartId = added.body.data.id as string;

    const detail = await as(orderManager).get(`${API}/admin/carts/${cartId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.breakdown.grandTotalPaise).toBe(
      added.body.data.breakdown.grandTotalPaise,
    );
    expect(detail.body.data.events.length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------ A-006: a line's options are its variant's */

describe('a cart line carries only its variant’s options (A-006)', () => {
  /** An option value the sofa's first variant does not carry, with a −₹1,000 price rule on it. */
  async function discountedForeignValue(): Promise<{
    valueId: string;
    cleanup: () => Promise<void>;
  }> {
    const own = await prisma.variantAttributeValue.findMany({
      where: { variantId: sofa.variantA },
      select: { attributeValueId: true },
    });
    expect(own.length).toBeGreaterThan(0);

    const foreign = await prisma.attributeValue.findFirstOrThrow({
      where: { id: { notIn: own.map((row) => row.attributeValueId) } },
      orderBy: { id: 'asc' },
    });
    const rule = await prisma.priceAdjustment.create({
      data: {
        name: `A-006 injected option ${foreign.id}`,
        scope: 'ATTRIBUTE_VALUE',
        adjustmentType: 'FIXED_AMOUNT',
        valuePaise: -100_000,
        attributeValueId: foreign.id,
      },
    });
    await catalogCacheService.invalidatePricing();

    return {
      valueId: foreign.id,
      cleanup: async () => {
        await prisma.priceAdjustment.delete({ where: { id: rule.id } });
        await catalogCacheService.invalidatePricing();
      },
    };
  }

  it('refuses an option value the chosen variant does not carry', async () => {
    const { valueId, cleanup } = await discountedForeignValue();

    try {
      const response = await new Guest().post('/cart/items', {
        productId: sofa.id,
        variantId: sofa.variantA,
        optionValueIds: [valueId],
        qty: 1,
      });

      expect(response.status).toBe(422);
      expect(response.body.error).toMatchObject({
        code: 'VARIANT_OPTIONS_MISMATCH',
        // UX-58: the first option the variant does not carry, by its place in the list.
        details: { variantId: sofa.variantA, invalid: [valueId], field: 'optionValueIds.0' },
      });
    } finally {
      await cleanup();
    }
  });

  it('never prices, shows or orders a foreign option an older cart line still holds', async () => {
    const { valueId, cleanup } = await discountedForeignValue();

    try {
      await setStockForVariant(sofa.variantA, 50);
      const guest = new Guest();
      const added = await guest.post('/cart/items', {
        productId: sofa.id,
        variantId: sofa.variantA,
        qty: 1,
      });
      expect(added.status).toBe(201);
      const honest = added.body.data.lines[0].unitPricePaise as number;

      // The line as an add from before the fix left it: the injected id stored next to its own.
      const line = await prisma.cartItem.findFirstOrThrow({
        where: { cartId: added.body.data.id },
      });
      await prisma.cartItem.update({
        where: { id: line.id },
        data: {
          selectedOptionsJson: JSON.stringify([
            ...(JSON.parse(line.selectedOptionsJson ?? '[]') as string[]),
            valueId,
          ]),
        },
      });

      const read = (await guest.get('/cart')).body.data;
      expect(read.lines[0].unitPricePaise).toBe(honest);
      expect(
        read.lines[0].options.map((option: { valueId: string }) => option.valueId),
      ).not.toContain(valueId);

      const init = await guest.post('/checkout/init', {
        contact: { email: 'a006.buyer@example.com', phone: '919810000155' },
        shippingAddress: {
          fullName: 'Option Buyer',
          phone: '919810000155',
          line1: '9 Test Road',
          city: 'Mumbai',
          state: 'Maharashtra',
          stateCode: 'MH',
          pincode: '400001',
        },
        sameAsShipping: true,
      });
      expect(init.status, JSON.stringify(init.body)).toBe(201);

      const placed = await guest.post(`/checkout/${init.body.data.id}/place`, {
        paymentProvider: 'RAZORPAY',
      });
      expect(placed.status, JSON.stringify(placed.body)).toBe(201);

      const item = await prisma.orderItem.findFirstOrThrow({
        where: { orderId: placed.body.data.orderId },
      });
      expect(item.unitPricePaise).toBe(honest);
      expect(JSON.parse(item.selectedOptionsJson ?? '[]') as string[]).not.toContain(valueId);
    } finally {
      await cleanup();
    }
  }, 60_000);
});

/* ----------------------------- A-049: a trashed product or a deleted variant in a cart */

describe('a line whose product or variant is gone (A-049)', () => {
  type Line = {
    id: string;
    productId: string;
    availability: string;
    unitPricePaise: number;
    totalPaise: number;
  };
  type Issue = { lineId: string | null; code: string; severity: string };

  const lineOf = (cart: { lines: Line[] }, productId: string) =>
    cart.lines.find((line) => line.productId === productId);

  /** The engine's total for the sofa alone, as `/pricing/quote` prices it. */
  async function sofaAloneTotal(): Promise<number> {
    const quote = await request(app)
      .post(`${API}/pricing/quote`)
      .send({ items: [{ productId: sofa.id, variantId: sofa.variantA, qty: 1 }], channel: 'WEB' });
    expect(quote.status).toBe(200);
    expect(quote.body.data.grandTotalPaise).toBeGreaterThan(0);
    return quote.body.data.grandTotalPaise as number;
  }

  it('keeps the cart, its badge, its writes and checkout answering after the product is trashed', async () => {
    await setStockForVariant(sofa.variantA, 50);
    const gone = await disposableProduct('trash');
    const guest = new Guest();
    expect(
      (await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA })).status,
    ).toBe(201);
    expect(
      (await guest.post('/cart/items', { productId: gone.id, variantId: gone.variantA })).status,
    ).toBe(201);

    const trashed = await as(catalogManager).delete(`${API}/admin/catalog/products/${gone.id}`);
    expect(trashed.status, JSON.stringify(trashed.body)).toBe(200);

    const read = await guest.get('/cart');
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    const line = lineOf(read.body.data, gone.id)!;
    expect(line).toMatchObject({ availability: 'UNAVAILABLE', unitPricePaise: 0, totalPaise: 0 });
    expect(lineOf(read.body.data, sofa.id)).toMatchObject({ availability: 'AVAILABLE' });
    expect(read.body.data.issues as Issue[]).toContainEqual(
      expect.objectContaining({ lineId: line.id, code: 'UNAVAILABLE', severity: 'BLOCKING' }),
    );
    // Outside the totals: the cart costs what the sofa alone costs.
    expect(read.body.data.breakdown.grandTotalPaise).toBe(await sofaAloneTotal());
    expect(read.body.data.isCheckoutReady).toBe(false);

    const badge = await guest.get('/cart/summary');
    expect(badge.status, JSON.stringify(badge.body)).toBe(200);
    expect(badge.body.data.grandTotalPaise).toBe(read.body.data.breakdown.grandTotalPaise);

    const write = await guest.post('/cart/items', {
      productId: table.id,
      variantId: table.variantA,
    });
    expect(write.status, JSON.stringify(write.body)).toBe(201);
    const coupon = await guest.post('/cart/coupon', { code: 'NOT-A-REAL-CODE' });
    expect(coupon.status, JSON.stringify(coupon.body)).toBe(200);
    expect(coupon.body.data.coupon.applied).toBe(false);

    // The shopper must act: checkout names the line in the way.
    const init = await guest.post('/checkout/init', CHECKOUT_BODY);
    expect(init.status, JSON.stringify(init.body)).toBe(422);
    expect(init.body.error.code).toBe('CART_NOT_CHECKOUT_READY');
    expect(init.body.error.details.issues as Issue[]).toContainEqual(
      expect.objectContaining({ lineId: line.id, code: 'UNAVAILABLE' }),
    );

    const removed = await guest.delete(`/cart/items/${line.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(lineOf(removed.body.data, gone.id)).toBeUndefined();
    expect(removed.body.data.lines).toHaveLength(2);
  }, 60_000);

  it('treats a deleted variant the same way, and the shopper can still change or remove it', async () => {
    const gone = await disposableProduct('variant');
    const guest = new Guest();
    const added = await guest.post('/cart/items', {
      productId: gone.id,
      variantId: gone.variantB,
    });
    expect(added.status).toBe(201);
    const lineId = (added.body.data.lines as Line[])[0]!.id;

    const deleted = await as(catalogManager).delete(
      `${API}/admin/catalog/products/${gone.id}/variants/${gone.variantB}`,
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

    const read = await guest.get('/cart');
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(lineOf(read.body.data, gone.id)).toMatchObject({
      id: lineId,
      availability: 'UNAVAILABLE',
      totalPaise: 0,
    });
    expect(read.body.data.breakdown.grandTotalPaise).toBe(0);
    expect(read.body.data.issues as Issue[]).toContainEqual(
      expect.objectContaining({ lineId, code: 'UNAVAILABLE' }),
    );

    const changed = await guest.patch(`/cart/items/${lineId}`, { qty: 2 });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const saved = await guest.post(`/cart/items/${lineId}/save-for-later`);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data.savedForLater).toEqual([
      expect.objectContaining({ id: lineId, availability: 'UNAVAILABLE' }),
    ]);
    const removed = await guest.delete(`/cart/items/${lineId}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.data.savedForLater).toEqual([]);
  });

  it('keeps the account cart’s valid coupon through a merge, and shows support the gone line', async () => {
    const code = `A049${Date.now().toString(36)}`.toUpperCase();
    await prisma.coupon.create({
      data: { code, name: 'A-049 merge', type: 'FIXED', valuePaise: 10_000, isStackable: true },
    });
    const session = await customer('cart.a049.merge@example.com');
    const gone = await disposableProduct('merge');
    await as(session)
      .post(`${API}/cart/items`)
      .send({ productId: sofa.id, variantId: sofa.variantA, qty: 1 });
    await as(session)
      .post(`${API}/cart/items`)
      .send({ productId: gone.id, variantId: gone.variantA, qty: 1 });
    const applied = await as(session).post(`${API}/cart/coupon`).send({ code });
    expect(applied.body.data.coupon.applied).toBe(true);
    const cartId = applied.body.data.id as string;

    expect(
      (await as(catalogManager).delete(`${API}/admin/catalog/products/${gone.id}`)).status,
    ).toBe(200);

    const guest = new Guest();
    await guest.post('/cart/items', { productId: table.id, variantId: table.variantA, qty: 1 });
    const merged = await request(app)
      .post(`${API}/cart/merge`)
      .set('Cookie', `${session.header}; ${guest.cookie}`)
      .set('X-CSRF-Token', session.csrf)
      .send({});
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect(merged.body.data).toMatchObject({ merged: true, couponOutcome: 'KEPT_CUSTOMER' });
    expect((await prisma.cart.findUniqueOrThrow({ where: { id: cartId } })).couponCode).toBe(code);

    const detail = await as(orderManager).get(`${API}/admin/carts/${cartId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.breakdown).not.toBeNull();
    expect(detail.body.data.breakdown.grandTotalPaise).toBeGreaterThan(0);
    expect((detail.body.data.lines as Line[]).map((line) => line.availability).sort()).toEqual([
      'AVAILABLE',
      'AVAILABLE',
      'UNAVAILABLE',
    ]);
  }, 60_000);

  it('refuses to move a gone line to the wishlist, or a gone item to the cart, with 422', async () => {
    const session = await customer('cart.a049.moves@example.com');
    const gone = await disposableProduct('moves');
    const added = await as(session)
      .post(`${API}/cart/items`)
      .send({ productId: gone.id, variantId: gone.variantA });
    const lineId = (added.body.data.lines as Line[])[0]!.id;
    const listed = await as(session)
      .post(`${API}/wishlists/${(await as(session).get(`${API}/wishlists`)).body.data[0].id}/items`)
      .send({ productId: gone.id, variantId: gone.variantB });
    expect(listed.status, JSON.stringify(listed.body)).toBe(201);
    const list = listed.body.data as { id: string; items: { id: string }[] };

    expect(
      (await as(catalogManager).delete(`${API}/admin/catalog/products/${gone.id}`)).status,
    ).toBe(200);

    const toWishlist = await as(session)
      .post(`${API}/cart/items/${lineId}/move-to-wishlist`)
      .send({});
    expect(toWishlist.status, JSON.stringify(toWishlist.body)).toBe(422);
    expect(toWishlist.body.error).toMatchObject({
      code: 'PRODUCT_UNAVAILABLE',
      details: { productId: gone.id, lineId },
    });

    const toCart = await as(session)
      .post(`${API}/wishlists/${list.id}/items/${list.items[0]!.id}/move-to-cart`)
      .send({ qty: 1 });
    expect(toCart.status, JSON.stringify(toCart.body)).toBe(422);
    expect(toCart.body.error).toMatchObject({
      code: 'PRODUCT_UNAVAILABLE',
      details: { productId: gone.id, itemId: list.items[0]!.id },
    });

    // Both lists still read, the gone product shown as nothing to buy.
    const lists = await as(session).get(`${API}/wishlists`);
    expect(lists.status).toBe(200);
    expect(lists.body.data[0].items[0]).toMatchObject({ productId: gone.id, product: null });
    expect((await as(session).get(`${API}/cart`)).status).toBe(200);
  }, 60_000);
});

/* ------------------------------- A-097: the write that would break a limit is the one that keeps it */

describe('cart limits, kept by the write that would break them (A-097)', () => {
  type Line = { id: string; productId: string; variantId: string | null; qty: number };

  /** Lines a cart may hold from before its writes kept the limits: written directly. */
  async function legacyLines(cartId: string, count: number): Promise<void> {
    const start = await prisma.cartItem.count({ where: { cartId } });
    await prisma.cartItem.createMany({
      data: Array.from({ length: count }, (_, index) => ({
        cartId,
        lineKey: `legacy-${cartId}-${start + index}`,
        productId: table.id,
        variantId: table.variantA,
        qty: 1,
        saveState: 'IN_CART',
        productNameSnapshot: 'Legacy line',
        skuSnapshot: 'LEGACY',
        position: 100 + start + index,
      })),
    });
  }

  /** Holds the next two reads of a cart until both happened: both writes start from one count. */
  function bothReadTheCartFirst(): void {
    const real = cartRepository.findActiveByOwnerKey.bind(cartRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(cartRepository, 'findActiveByOwnerKey').mockImplementation(async (key: string) => {
      const row = await real(key);
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return row;
    });
  }

  it('counts a saved line toward CART_MAX_LINES too', async () => {
    const guest = new Guest();
    const first = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    const cartId = first.body.data.id as string;
    await legacyLines(cartId, env.CART_MAX_LINES - 1);
    const saved = await guest.post(`/cart/items/${first.body.data.lines[0].id}/save-for-later`);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);

    const over = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantB });
    expect(over.status, JSON.stringify(over.body)).toBe(422);
    expect(over.body.error).toMatchObject({
      code: 'CART_TOO_MANY_LINES',
      details: { limit: env.CART_MAX_LINES, field: 'lines' },
    });
    expect(await prisma.cartItem.count({ where: { cartId } })).toBe(env.CART_MAX_LINES);
  });

  it('refuses to move a saved line back into a full cart', async () => {
    const guest = new Guest();
    const first = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    const lineId = first.body.data.lines[0].id as string;
    expect((await guest.post(`/cart/items/${lineId}/save-for-later`)).status).toBe(200);
    // Full from before the limits were kept: every slot in the cart is taken.
    await legacyLines(first.body.data.id as string, env.CART_MAX_LINES);

    const back = await guest.post(`/cart/items/${lineId}/move-to-cart`);
    expect(back.status, JSON.stringify(back.body)).toBe(422);
    expect(back.body.error).toMatchObject({
      code: 'CART_TOO_MANY_LINES',
      details: { limit: env.CART_MAX_LINES, field: 'lines' },
    });
    expect((await prisma.cartItem.findUniqueOrThrow({ where: { id: lineId } })).saveState).toBe(
      'SAVED_FOR_LATER',
    );
  });

  it('gives the last line to one of two simultaneous adds', async () => {
    const guest = new Guest();
    const first = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    const cartId = first.body.data.id as string;
    await legacyLines(cartId, env.CART_MAX_LINES - 2);

    bothReadTheCartFirst();
    try {
      const answers = await Promise.all(
        [
          { productId: sofa.id, variantId: sofa.variantB },
          { productId: table.id, variantId: table.variantA },
        ].map((body) =>
          request(app).post(`${API}/cart/items`).set('Cookie', guest.cookie).send(body),
        ),
      );
      expect(answers.map((answer) => answer.status).sort()).toEqual([201, 422]);
    } finally {
      vi.restoreAllMocks();
    }
    expect(await prisma.cartItem.count({ where: { cartId } })).toBe(env.CART_MAX_LINES);
  });

  it('keeps a product’s maximum across its lines, and refuses an add that cannot add anything', async () => {
    const capped = await disposableProduct('cap', { maxOrderQty: 3 });
    const guest = new Guest();
    const lineOf = (lines: Line[], variantId: string) =>
      lines.find((line) => line.variantId === variantId)!;

    const a = await guest.post('/cart/items', {
      productId: capped.id,
      variantId: capped.variantA,
      qty: 2,
    });
    expect(a.status).toBe(201);
    const b = await guest.post('/cart/items', {
      productId: capped.id,
      variantId: capped.variantB,
      qty: 2,
    });
    expect(b.status).toBe(201);
    // Two of the first finish leave room for one of the second: 3 in all.
    expect(lineOf(b.body.data.lines, capped.variantB).qty).toBe(1);

    const more = await guest.post('/cart/items', {
      productId: capped.id,
      variantId: capped.variantB,
      qty: 1,
    });
    expect(more.status, JSON.stringify(more.body)).toBe(422);
    expect(more.body.error).toMatchObject({
      code: 'CART_QTY_LIMIT',
      details: { limit: 3, field: 'qty', productId: capped.id, inCart: 3 },
    });

    const aLine = lineOf(b.body.data.lines, capped.variantA).id;
    const patched = await guest.patch(`/cart/items/${aLine}`, { qty: 3 });
    expect(patched.status).toBe(200);
    expect(lineOf(patched.body.data.lines, capped.variantA).qty).toBe(2);

    // A cart from before the limits were kept: over the maximum across its lines is a blocker.
    await prisma.cartItem.updateMany({
      where: { cartId: b.body.data.id as string },
      data: { qty: 2 },
    });
    const checked = await guest.post('/cart/validate');
    expect(checked.body.data.isCheckoutReady).toBe(false);
    expect(checked.body.data.issues).toContainEqual(
      expect.objectContaining({
        lineId: lineOf(b.body.data.lines, capped.variantB).id,
        code: 'ABOVE_MAX_QTY',
        suggestedQty: 1,
      }),
    );
  });

  it('refuses a variant that is switched off, named or the default', async () => {
    const product = await disposableProduct('off');
    await prisma.productVariant.update({
      where: { id: product.variantB },
      data: { isActive: false },
    });

    const named = await new Guest().post('/cart/items', {
      productId: product.id,
      variantId: product.variantB,
    });
    expect(named.status, JSON.stringify(named.body)).toBe(404);
    expect(named.body.error.details).toMatchObject({ variantId: product.variantB });

    await prisma.productVariant.update({
      where: { id: product.variantA },
      data: { isActive: false },
    });
    const byDefault = await new Guest().post('/cart/items', { productId: product.id });
    expect(byDefault.status, JSON.stringify(byDefault.body)).toBe(404);
  });

  it('answers a cart over the line cap with its blocking issue, not a failed quote', async () => {
    const guest = new Guest();
    const first = await guest.post('/cart/items', { productId: sofa.id, variantId: sofa.variantA });
    await legacyLines(first.body.data.id as string, env.CART_MAX_LINES);

    const read = await guest.get('/cart');
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.data.issues).toContainEqual(
      expect.objectContaining({ code: 'TOO_MANY_LINES', severity: 'BLOCKING' }),
    );
    expect(read.body.data.isCheckoutReady).toBe(false);
    expect(read.body.data.breakdown.grandTotalPaise).toBeGreaterThan(0);
    expect((await guest.post('/cart/validate')).status).toBe(200);
  });
});

/* ------------------------------------------------- A-025: a customization is bounded */

describe('a customization is bounded, for guests and customers alike (A-025)', () => {
  /** `levels` objects, each inside the one before. */
  function nested(levels: number): Record<string, unknown> {
    let value: Record<string, unknown> = { leaf: 1 };
    for (let level = 1; level < levels; level += 1) value = { level: value };
    return value;
  }

  /** `total` keys counted at every depth: two groups and the keys inside them. */
  function keyed(total: number): Record<string, unknown> {
    const inner = total - 2;
    const group = (from: number, count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${from + index}`, 1]));
    const front = Math.floor(inner / 2);
    return { front: group(0, front), back: group(front, inner - front) };
  }

  const add = (customization: unknown) => ({
    productId: sofa.id,
    variantId: sofa.variantA,
    customization,
  });

  it('refuses a 1 MB customization from a guest and stores nothing', async () => {
    const guest = new Guest();
    const refused = await guest.post('/cart/items', add({ engraving: 'x'.repeat(1_000_000) }));

    expect(refused.status, JSON.stringify(refused.body).slice(0, 300)).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'CUSTOMIZATION_TOO_LARGE',
      details: { field: 'customization', unit: 'bytes', limit: env.CART_CUSTOMIZATION_MAX_BYTES },
    });
    expect((await guest.get('/cart')).body.data.lines).toEqual([]);
  });

  it('refuses a customization nested too deep, or with too many keys at any depth', async () => {
    const guest = new Guest();
    const deep = await guest.post('/cart/items', add(nested(env.CART_CUSTOMIZATION_MAX_DEPTH + 1)));
    expect(deep.status, JSON.stringify(deep.body).slice(0, 300)).toBe(422);
    expect(deep.body.error.details).toEqual({
      field: 'customization',
      unit: 'depth',
      limit: env.CART_CUSTOMIZATION_MAX_DEPTH,
    });

    const wide = await guest.post('/cart/items', add(keyed(env.CART_CUSTOMIZATION_MAX_KEYS + 1)));
    expect(wide.status, JSON.stringify(wide.body).slice(0, 300)).toBe(422);
    expect(wide.body.error.details).toEqual({
      field: 'customization',
      unit: 'keys',
      limit: env.CART_CUSTOMIZATION_MAX_KEYS,
    });
  });

  it('measures a signed-in customer’s customization in bytes, not characters', async () => {
    const session = await customer(`cart.a025.${Date.now().toString(36)}@example.com`);
    // Fewer characters than the limit, more bytes: "é" is two bytes in UTF-8.
    const engraving = 'é'.repeat(Math.floor(env.CART_CUSTOMIZATION_MAX_BYTES / 2) + 10);
    expect(engraving.length).toBeLessThan(env.CART_CUSTOMIZATION_MAX_BYTES);

    const refused = await as(session).post(`${API}/cart/items`).send(add({ engraving }));
    expect(refused.status, JSON.stringify(refused.body).slice(0, 300)).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'CUSTOMIZATION_TOO_LARGE',
      details: { field: 'customization', unit: 'bytes' },
    });
  });

  it('keeps a customization at every limit', async () => {
    const guest = new Guest();
    // {"e":"…"} is the text stored: eight bytes around the value.
    const bytes = { e: 'x'.repeat(env.CART_CUSTOMIZATION_MAX_BYTES - 8) };
    for (const customization of [
      bytes,
      nested(env.CART_CUSTOMIZATION_MAX_DEPTH),
      keyed(env.CART_CUSTOMIZATION_MAX_KEYS),
    ]) {
      const kept = await guest.post('/cart/items', add(customization));
      expect(kept.status, JSON.stringify(kept.body).slice(0, 300)).toBe(201);
    }
    expect((await guest.get('/cart')).body.data.lines).toHaveLength(3);
  });
});

/* ------------------------------------------------- a default a shopper can buy (A-100) */

describe('a product keeps a default variant a shopper can buy (A-100)', () => {
  const variant = (id: string) => prisma.productVariant.findUniqueOrThrow({ where: { id } });

  /** What an add without a variant lands on: the line's variant, or the refusal. */
  async function addedVariant(productId: string): Promise<string | null> {
    const added = await new Guest().post('/cart/items', { productId });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const line = (added.body.data.lines as { productId: string; variantId: string | null }[]).find(
      (entry) => entry.productId === productId,
    );
    return line?.variantId ?? null;
  }

  it('hands the default to the next variant when the default is deleted, and the cart lands on it', async () => {
    const product = await disposableProduct('a100-delete');
    // G1: the cart lands on the default first.
    expect(await addedVariant(product.id)).toBe(product.variantA);

    const removed = await as(catalogManager).delete(
      `${API}/admin/catalog/products/${product.id}/variants/${product.variantA}`,
    );
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);

    expect(await variant(product.variantB)).toMatchObject({ isDefault: true, defaultMark: true });
    expect(await addedVariant(product.id)).toBe(product.variantB);
  });

  it('hands the default over when the default is switched off or unticked', async () => {
    for (const change of [{ isActive: false }, { isDefault: false }]) {
      const product = await disposableProduct('a100-off');
      const updated = await as(catalogManager)
        .patch(`${API}/admin/catalog/products/${product.id}/variants/${product.variantA}`)
        .send({ ...change, version: (await variant(product.variantA)).version });
      expect(updated.status, JSON.stringify(updated.body)).toBe(200);
      expect(updated.body.data).toMatchObject({ isDefault: false });

      expect(await variant(product.variantB), JSON.stringify(change)).toMatchObject({
        isDefault: true,
      });
      expect(await addedVariant(product.id), JSON.stringify(change)).toBe(product.variantB);
    }
  });

  it('keeps the only variant on sale as the default: DEFAULT_VARIANT_REQUIRED, nothing written', async () => {
    const product = await disposableProduct('a100-last');
    const off = await as(catalogManager)
      .patch(`${API}/admin/catalog/products/${product.id}/variants/${product.variantB}`)
      .send({ isActive: false, version: (await variant(product.variantB)).version });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const before = await variant(product.variantA);

    const url = `${API}/admin/catalog/products/${product.id}/variants/${product.variantA}`;
    const refusals = [
      [await as(catalogManager).delete(url), undefined],
      [
        await as(catalogManager).patch(url).send({ isActive: false, version: before.version }),
        'isActive',
      ],
      [
        await as(catalogManager).patch(url).send({ isDefault: false, version: before.version }),
        'isDefault',
      ],
    ] as const;
    for (const [refused, field] of refusals) {
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: 'DEFAULT_VARIANT_REQUIRED',
        details: { productId: product.id, variantId: product.variantA, sku: before.sku },
      });
      expect(refused.body.error.details.field).toBe(field);
    }

    expect(await variant(product.variantA)).toMatchObject({
      isDefault: true,
      isActive: true,
      deletedAt: null,
      version: before.version,
    });
  });

  it('refuses a switched-off variant as the default: DEFAULT_VARIANT_INACTIVE', async () => {
    const product = await disposableProduct('a100-inactive');
    await as(catalogManager)
      .patch(`${API}/admin/catalog/products/${product.id}/variants/${product.variantB}`)
      .send({ isActive: false, version: (await variant(product.variantB)).version })
      .expect(200);

    const refused = await as(catalogManager).post(
      `${API}/admin/catalog/products/${product.id}/variants/${product.variantB}/set-default`,
    );
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'DEFAULT_VARIANT_INACTIVE',
      details: { variantId: product.variantB, field: 'isDefault' },
    });
    expect(await variant(product.variantA)).toMatchObject({ isDefault: true });
    expect(await variant(product.variantB)).toMatchObject({ isDefault: false });
  });

  it('refuses a new variant made the default switched off, and keeps the default on sale', async () => {
    const product = await disposableProduct('a100-new-off');
    const sku = `CART-A100-NEW-${Math.random().toString(36).slice(2, 8)}`.toUpperCase();

    const refused = await as(catalogManager)
      .post(`${API}/admin/catalog/products/${product.id}/variants`)
      .send({ sku, isDefault: true, isActive: false });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'DEFAULT_VARIANT_INACTIVE',
      details: { sku, field: 'isDefault' },
    });
    expect(await prisma.productVariant.count({ where: { sku } })).toBe(0);
    expect(await variant(product.variantA)).toMatchObject({ isDefault: true, defaultMark: true });
    expect(await addedVariant(product.id)).toBe(product.variantA);
  });

  it('lands on the first variant on sale when an older row left the default switched off', async () => {
    const product = await disposableProduct('a100-legacy');
    // As an import or a row from before this rule could leave it.
    await prisma.productVariant.update({
      where: { id: product.variantA },
      data: { isActive: false },
    });
    expect(await addedVariant(product.id)).toBe(product.variantB);
  });
});
