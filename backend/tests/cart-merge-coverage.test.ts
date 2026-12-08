import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import type { CartMergeReportDto } from '@shared/types/cart';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { passwordService } from '../src/modules/auth/password.service';
import { recentlyViewedService } from '../src/modules/cart/recentlyViewed.service';

import { setStockForVariant } from './helpers/stock';

/**
 * Coverage gate (Phases 4-5): folding a guest's cart into an account (`POST /cart/merge`) - every
 * strategy, the stock and maximum-quantity clamps, a line whose product left the shop, the
 * pincode, the coupon outcomes, and the guest's saved items and recently viewed products.
 * Hermetic: every shopper, cart and coupon is created here; each product is used by one test.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'MergeTester@2026';
const stamp = Date.now().toString(36);

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

interface Shopper {
  header: string;
  csrf: string;
  id: string;
}

async function shopper(label: string): Promise<Shopper> {
  const email = `merge.cov.${label}.${stamp}@example.com`;
  const customer = await prisma.customer.create({
    data: {
      email,
      name: 'Merge Tester',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(PASSWORD),
      emailVerifiedAt: new Date(),
    },
  });

  const login = await request(app)
    .post(`${API}/auth/login`)
    .send({ identifier: email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);

  const cookies = cookiesOf(login);
  return {
    header: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith('cw_cus_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
    id: customer.id,
  };
}

function as(owner: Shopper) {
  const write = (test: request.Test) =>
    test.set('Cookie', owner.header).set('X-CSRF-Token', owner.csrf);
  return {
    get: (url: string) => request(app).get(`${API}${url}`).set('Cookie', owner.header),
    post: (url: string) => write(request(app).post(`${API}${url}`)),
    put: (url: string) => write(request(app).put(`${API}${url}`)),
  };
}

/** A guest browser: supertest keeps no cookie jar, so the cart cookie is carried by hand. */
class Guest {
  cookie = '';

  get sessionId(): string {
    return this.cookie.split('=')[1]!.split('.')[0]!;
  }

  private capture(response: request.Response): request.Response {
    const cart = cookiesOf(response).find((value) => value.startsWith('cw_cart='));
    if (cart) this.cookie = cart.split(';')[0]!;
    return response;
  }

  private send(test: request.Test, body?: unknown): request.Test {
    const withCookie = this.cookie ? test.set('Cookie', this.cookie) : test;
    return body === undefined ? withCookie : withCookie.send(body as object);
  }

  async get(url: string): Promise<request.Response> {
    return this.capture(await this.send(request(app).get(`${API}${url}`)));
  }

  async post(url: string, body: unknown): Promise<request.Response> {
    return this.capture(await this.send(request(app).post(`${API}${url}`), body));
  }

  async put(url: string, body: unknown): Promise<request.Response> {
    return this.capture(await this.send(request(app).put(`${API}${url}`), body));
  }
}

async function merge(owner: Shopper, guest: Guest | null, strategy?: string) {
  const response = await request(app)
    .post(`${API}/cart/merge`)
    .set('Cookie', guest?.cookie ? `${owner.header}; ${guest.cookie}` : owner.header)
    .set('X-CSRF-Token', owner.csrf)
    .send(strategy ? { strategy } : {});
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.data as CartMergeReportDto;
}

interface Item {
  id: string;
  variantId: string;
}

async function addTo(add: (body: object) => Promise<request.Response>, item: Item, qty: number) {
  const response = await add({ productId: item.id, variantId: item.variantId, qty });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
}

const customerAdds = (owner: Shopper, item: Item, qty: number) =>
  addTo((body) => as(owner).post('/cart/items').send(body), item, qty);
const guestAdds = (guest: Guest, item: Item, qty: number) =>
  addTo((body) => guest.post('/cart/items', body), item, qty);

/** The account's cart lines by variant: what the shopper sees after signing in. */
async function quantities(owner: Shopper): Promise<Map<string, number>> {
  const cart = await as(owner).get('/cart');
  expect(cart.status).toBe(200);
  return new Map(
    (cart.body.data.lines as { variantId: string; qty: number }[]).map((line) => [
      line.variantId,
      line.qty,
    ]),
  );
}

/** An active, stock-tracked product (not made to order, no backorders) and its first variant. */
async function stocked(slug: string, onHand: number): Promise<Item> {
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug },
    include: { variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' }, take: 1 } },
  });
  const variant = product.variants[0]!;
  expect(product.status, slug).toBe('ACTIVE');
  expect(product.isMadeToOrder, slug).toBe(false);
  expect(variant.allowBackorder, slug).toBe(false);

  // Whatever the seeded orders hold back, exactly `onHand` can still be sold.
  await setStockForVariant(variant.id, variant.reservedQty + onHand);
  return { id: product.id, variantId: variant.id };
}

let chair: Item;
let rocker: Item;
let stool: Item;
let bench: Item;
let nestingTables: Item;
let recliner: Item;
let lounger: Item;
let sofa: Item;
let leatherSofa: Item;

beforeAll(async () => {
  chair = await stocked('arjun-wingback-lounge-chair', 50);
  rocker = await stocked('nilgiri-rocking-chair', 50);
  stool = await stocked('mahseer-counter-stool', 3);
  bench = await stocked('konark-storage-bench', 50);
  nestingTables = await stocked('ashoka-nesting-table-set', 50);
  recliner = await stocked('kaveri-3-seater-recliner', 50);
  lounger = await stocked('coorg-outdoor-lounger', 50);
  sofa = await stocked('malabar-l-shaped-sofa', 50);
  leatherSofa = await stocked('teakwood-chesterfield-leather-sofa', 50);
});

/* -------------------------------------------------------------- the lines */

describe('the lines of a guest cart at sign-in', () => {
  it('answers an empty report when the browser brings no guest cart', async () => {
    const owner = await shopper('no-cookie');

    const report = await merge(owner, null);

    const cart = await as(owner).get('/cart');
    expect(cart.body.data.id).toEqual(expect.any(String));
    expect(report).toEqual({
      merged: false,
      cartId: cart.body.data.id,
      guestCartId: null,
      added: 0,
      incremented: 0,
      clamped: [],
      skipped: [],
      couponOutcome: 'NONE',
      couponReason: null,
      wishlistItemsMoved: 0,
      recentlyViewedMerged: 0,
    });
  });

  it.each([
    ['KEEP_HIGHEST', 2, 3, 3],
    ['KEEP_HIGHEST', 4, 3, 4],
    ['GUEST_WINS', 4, 3, 3],
    ['CUSTOMER_WINS', 2, 3, 2],
  ] as const)(
    '%s folds an account line of %i and a guest line of %i into %i',
    async (strategy, accountQty, guestQty, expected) => {
      const owner = await shopper(`${strategy}-${accountQty}`.toLowerCase());
      await customerAdds(owner, chair, accountQty);
      const guest = new Guest();
      await guestAdds(guest, chair, guestQty);
      await guestAdds(guest, rocker, 2);

      const report = await merge(owner, guest, strategy);

      expect(report).toMatchObject({
        merged: true,
        incremented: 1,
        added: 1,
        clamped: [],
        skipped: [],
      });
      const lines = await quantities(owner);
      expect(lines.get(chair.variantId)).toBe(expected);
      // A line only the guest had arrives as the guest left it, whatever the strategy.
      expect(lines.get(rocker.variantId)).toBe(2);
    },
  );

  it('clamps a summed line to the stock on hand and says so', async () => {
    const owner = await shopper('stock');
    await customerAdds(owner, stool, 2);
    const guest = new Guest();
    await guestAdds(guest, stool, 2);

    const report = await merge(owner, guest);

    expect(report.clamped).toEqual([
      { lineKey: expect.any(String), requestedQty: 4, finalQty: 3, reason: 'STOCK' },
    ]);
    expect(report.incremented).toBe(1);
    expect((await quantities(owner)).get(stool.variantId)).toBe(3);
  });

  it("clamps a summed line to the product's maximum order quantity and says so", async () => {
    await prisma.product.update({ where: { id: bench.id }, data: { maxOrderQty: 2 } });
    const owner = await shopper('max-qty');
    await customerAdds(owner, bench, 1);
    const guest = new Guest();
    await guestAdds(guest, bench, 2);

    const report = await merge(owner, guest);

    expect(report.clamped).toEqual([
      { lineKey: expect.any(String), requestedQty: 3, finalQty: 2, reason: 'MAX_ORDER_QTY' },
    ]);
    expect((await quantities(owner)).get(bench.variantId)).toBe(2);
  });

  it('skips a line whose product left the shop after the guest added it', async () => {
    const owner = await shopper('unavailable');
    const guest = new Guest();
    await guestAdds(guest, nestingTables, 1);
    const guestLine = (await guest.get('/cart')).body.data.lines[0] as { lineKey: string };

    await prisma.product.update({ where: { id: nestingTables.id }, data: { status: 'ARCHIVED' } });
    try {
      const report = await merge(owner, guest);

      expect(report).toMatchObject({
        merged: true,
        added: 0,
        skipped: [{ lineKey: guestLine.lineKey, reason: 'PRODUCT_UNAVAILABLE' }],
      });
      expect((await quantities(owner)).has(nestingTables.variantId)).toBe(false);
    } finally {
      await prisma.product.update({ where: { id: nestingTables.id }, data: { status: 'ACTIVE' } });
    }
  });

  it('keeps the delivery pincode that was set last', async () => {
    const pincodeOf = async (cartId: string) =>
      (await prisma.cart.findUniqueOrThrow({ where: { id: cartId } })).pincode;

    // The guest chose a pincode after the account did: the guest's wins.
    const late = await shopper('pincode-guest-last');
    await customerAdds(late, lounger, 1);
    expect((await as(late).put('/cart/pincode').send({ pincode: '110001' })).status).toBe(200);
    const lateGuest = new Guest();
    await guestAdds(lateGuest, lounger, 1);
    expect((await lateGuest.put('/cart/pincode', { pincode: '400001' })).status).toBe(200);
    expect(await pincodeOf((await merge(late, lateGuest)).cartId)).toBe('400001');

    // The account chose one after the guest did: the account's stays.
    const early = await shopper('pincode-account-last');
    const earlyGuest = new Guest();
    await guestAdds(earlyGuest, lounger, 1);
    expect((await earlyGuest.put('/cart/pincode', { pincode: '400001' })).status).toBe(200);
    await customerAdds(early, lounger, 1);
    expect((await as(early).put('/cart/pincode').send({ pincode: '110001' })).status).toBe(200);
    expect(await pincodeOf((await merge(early, earlyGuest)).cartId)).toBe('110001');
  });
});

/* ------------------------------------------------------------- the coupon */

describe('the coupon of a guest cart at sign-in', () => {
  let serial = 0;

  async function coupon(): Promise<{ id: string; code: string }> {
    serial += 1;
    return prisma.coupon.create({
      data: {
        code: `MERGE${stamp.toUpperCase()}${serial}`,
        name: `Merge coupon ${serial}`,
        type: 'FIXED',
        valuePaise: 10_000,
      },
      select: { id: true, code: true },
    });
  }

  const expire = (id: string) =>
    prisma.coupon.update({ where: { id }, data: { endsAt: new Date(Date.now() - 60_000) } });

  async function applied(response: request.Response, code: string): Promise<void> {
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.coupon).toMatchObject({ code, applied: true });
  }

  /** An account and a guest cart, each holding the recliner and the given coupon. */
  async function bothWithCoupons(label: string, accountCode: string, guestCode: string) {
    const owner = await shopper(label);
    await customerAdds(owner, recliner, 1);
    await applied(await as(owner).post('/cart/coupon').send({ code: accountCode }), accountCode);

    const guest = new Guest();
    await guestAdds(guest, recliner, 1);
    await applied(await guest.post('/cart/coupon', { code: guestCode }), guestCode);
    return { owner, guest };
  }

  const couponOn = async (cartId: string) =>
    (await prisma.cart.findUniqueOrThrow({ where: { id: cartId } })).couponCode;

  it("keeps the account's coupon while it still applies", async () => {
    const [mine, theirs] = [await coupon(), await coupon()];
    const { owner, guest } = await bothWithCoupons('coupon-kept', mine.code, theirs.code);

    const report = await merge(owner, guest);

    expect(report).toMatchObject({ couponOutcome: 'KEPT_CUSTOMER', couponReason: null });
    expect(await couponOn(report.cartId)).toBe(mine.code);
  });

  it("takes the guest's coupon when the account's no longer applies", async () => {
    const [mine, theirs] = [await coupon(), await coupon()];
    const { owner, guest } = await bothWithCoupons('coupon-taken', mine.code, theirs.code);
    await expire(mine.id);

    const report = await merge(owner, guest);

    expect(report).toMatchObject({ couponOutcome: 'TOOK_GUEST', couponReason: null });
    expect(await couponOn(report.cartId)).toBe(theirs.code);
  });

  it('drops both coupons when neither applies, and records why', async () => {
    const [mine, theirs] = [await coupon(), await coupon()];
    const { owner, guest } = await bothWithCoupons('coupon-dropped', mine.code, theirs.code);
    await expire(mine.id);
    await expire(theirs.id);

    const report = await merge(owner, guest);

    expect(report).toMatchObject({ couponOutcome: 'DROPPED', couponReason: 'EXPIRED' });
    expect(await couponOn(report.cartId)).toBeNull();
    const dropped = await prisma.cartEvent.findFirstOrThrow({
      where: { cartId: report.cartId, type: 'COUPON_DROPPED' },
    });
    expect(JSON.parse(dropped.payloadJson ?? 'null')).toEqual({ reason: 'EXPIRED' });
  });
});

/* ------------------------------------------------- saved and viewed products */

describe("the guest's saved and viewed products at sign-in", () => {
  it('moves saved items into the account and keeps every viewed product once', async () => {
    const owner = await shopper('lists');
    const guest = new Guest();

    const list = await guest.post('/wishlists', { name: 'Before signing in' });
    expect(list.status, JSON.stringify(list.body)).toBe(201);
    const saved = await guest.post(`/wishlists/${list.body.data.id}/items`, {
      productId: sofa.id,
      variantId: sofa.variantId,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);

    // The guest looked at both sofas; the account had looked at the leather one too, later.
    const guestOwner = { customerId: null, sessionId: guest.sessionId, isNewSession: false };
    await recentlyViewedService.record(guestOwner, sofa.id, null);
    await recentlyViewedService.record(guestOwner, leatherSofa.id, null);
    const accountOwner = { customerId: owner.id, sessionId: null, isNewSession: false };
    await recentlyViewedService.record(accountOwner, leatherSofa.id, null);
    const accountRow = await prisma.recentlyViewed.findUniqueOrThrow({
      where: { customerId_productId: { customerId: owner.id, productId: leatherSofa.id } },
    });

    const report = await merge(owner, guest);

    // No guest cart, so nothing to fold - but the lists and the history still move.
    expect(report).toMatchObject({
      merged: false,
      guestCartId: null,
      wishlistItemsMoved: 1,
      recentlyViewedMerged: 1,
    });

    const viewed = await prisma.recentlyViewed.findMany({ where: { customerId: owner.id } });
    expect(viewed.map((row) => row.productId).sort()).toEqual([sofa.id, leatherSofa.id].sort());
    expect(viewed.find((row) => row.productId === leatherSofa.id)?.id).toBe(accountRow.id);
    expect(await prisma.recentlyViewed.count({ where: { sessionId: guest.sessionId } })).toBe(0);

    const lists = await as(owner).get('/wishlists');
    expect(lists.status).toBe(200);
    const items = (lists.body.data as { items: { productId: string }[] }[]).flatMap(
      (wishlist) => wishlist.items,
    );
    expect(items.map((item) => item.productId)).toEqual([sofa.id]);
  });
});
