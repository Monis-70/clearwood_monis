import type * as cryptoModule from 'node:crypto';
import { randomInt } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { cache } from '../src/container';
import { outbox } from '../src/events/outbox';
import { deliver, startOutboxDelivery } from '../src/events/outboxDelivery';
import { couponRedemptionService } from '../src/modules/pricing/coupon.redemption.service';
import { passwordService } from '../src/modules/auth/password.service';
import { storefrontRevalidator } from '../src/services/storefrontRevalidation.service';

import { expectNoInfrastructureFailures, runConcurrently } from './helpers/concurrency';

/**
 * A-182: `randomInt` is node:crypto's own until a test makes it spell the codes it must draw.
 */
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof cryptoModule>();
  return { ...actual, randomInt: vi.fn(actual.randomInt) };
});

/**
 * Prompt 6 — the pricing API, coupon lifecycle, GST, shipping, RBAC and cache invalidation.
 * Hermetic: anything mutated here is created by the test, never a seeded fixture.
 */

const app = createApp();
const TEST_PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  header: string;
  csrf: string;
  id: string;
}

async function admin(email: string, roleCode: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Pricing ${roleCode}`,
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
    .post('/api/v1/admin/auth/login')
    .send({ email, password: TEST_PASSWORD });

  const raw = login.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];

  return {
    header: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((c) => c.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
    id: user.id,
  };
}

function as(session: Session) {
  return {
    get: (url: string) => request(app).get(url).set('Cookie', session.header),
    post: (url: string) =>
      request(app).post(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf),
    patch: (url: string) =>
      request(app).patch(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf),
    put: (url: string) =>
      request(app).put(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf),
    delete: (url: string) =>
      request(app).delete(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf),
  };
}

let superAdmin: Session;
let catalogManager: Session;
let contentManager: Session;
let demoSlug: string;
let demoProductId: string;

beforeAll(async () => {
  superAdmin = await admin('pricing.super@clearwood.local', 'SUPER_ADMIN');
  catalogManager = await admin('pricing.catalog@clearwood.local', 'CATALOG_MANAGER');
  contentManager = await admin('pricing.content@clearwood.local', 'CONTENT_MANAGER');

  const product = await prisma.product.findFirstOrThrow({
    where: { slug: 'kabir-3-seater-fabric-sofa' },
  });
  demoSlug = product.slug;
  demoProductId = product.id;
});

describe('public price endpoints', () => {
  it('prices a product and the components sum to the grand total', async () => {
    const response = await request(app).get(`/api/v1/catalog/products/${demoSlug}/price?qty=1`);

    expect(response.status).toBe(200);
    const breakdown = response.body.data;

    expect(breakdown.currency).toBe('INR');
    expect(breakdown.lines).toHaveLength(1);
    expect(breakdown.contextHash).toHaveLength(64);

    const lineTotals = breakdown.lines.reduce(
      (total: number, line: { totalPaise: number }) => total + line.totalPaise,
      0,
    );
    const cartTotal = breakdown.components.reduce(
      (total: number, component: { amountPaise: number }) => total + component.amountPaise,
      0,
    );
    expect(lineTotals + cartTotal).toBe(breakdown.grandTotalPaise);
  });

  it('applies the seeded quantity break at qty 5', async () => {
    const [single, five] = await Promise.all([
      request(app).get(`/api/v1/catalog/products/${demoSlug}/price?qty=1`),
      request(app).get(`/api/v1/catalog/products/${demoSlug}/price?qty=5`),
    ]);

    expect(five.body.data.lines[0].unitPricePaise).toBeLessThan(
      single.body.data.lines[0].unitPricePaise,
    );
  });

  it('prices a multi-line cart', async () => {
    const other = await prisma.product.findFirstOrThrow({
      where: { deletedAt: null, slug: { not: demoSlug } },
    });

    const response = await request(app)
      .post('/api/v1/pricing/quote')
      .send({
        items: [
          { slug: demoSlug, qty: 2 },
          { productId: other.id, qty: 1 },
        ],
      });

    expect(response.status).toBe(200);
    expect(response.body.data.lines).toHaveLength(2);
  });

  it('rejects more items than PRICING_MAX_QUOTE_ITEMS allows', async () => {
    const items = Array.from({ length: 60 }, () => ({ slug: demoSlug, qty: 1 }));
    const response = await request(app).post('/api/v1/pricing/quote').send({ items });

    expect(response.status).toBe(422);
  });

  it('404s for an unknown product', async () => {
    const response = await request(app).get('/api/v1/catalog/products/not-a-product/price');
    expect(response.status).toBe(404);
  });
});

describe('shipping serviceability', () => {
  it('matches an exact pincode before a range or the default zone', async () => {
    const response = await request(app).get('/api/v1/shipping/serviceability/400001');

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      pincode: '400001',
      isServiceable: true,
      matchedBy: 'PINCODE',
      zoneCode: 'METRO',
    });
    expect(response.body.data.etaMinDays).toBeGreaterThan(0);
  });

  it('falls back to a range, then to the default zone', async () => {
    const inRange = await request(app).get('/api/v1/shipping/serviceability/400099');
    expect(inRange.body.data.matchedBy).toBe('RANGE');

    const unknown = await request(app).get('/api/v1/shipping/serviceability/999999');
    expect(unknown.body.data.matchedBy).toBe('DEFAULT');
  });

  it('keeps the default zone when a new active zone takes the same priority (zone-fallback)', async () => {
    const fallbackOf = async () =>
      (await request(app).get('/api/v1/shipping/serviceability/999999')).body.data as {
        matchedBy: string;
        zoneCode: string | null;
      };
    expect(await fallbackOf()).toMatchObject({ matchedBy: 'DEFAULT', zoneCode: 'REST_OF_INDIA' });
    const restOfIndia = await prisma.shippingZone.findUniqueOrThrow({
      where: { code: 'REST_OF_INDIA' },
    });

    const twin = await as(superAdmin)
      .post('/api/v1/admin/pricing/shipping-zones')
      .send({
        code: `TWIN_${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
        name: 'Same priority',
        priority: restOfIndia.priority,
      });
    expect(twin.status, JSON.stringify(twin.body)).toBe(201);
    try {
      expect(await fallbackOf()).toMatchObject({ matchedBy: 'DEFAULT', zoneCode: 'REST_OF_INDIA' });

      // The highest number is what makes a zone the default.
      const raised = await as(superAdmin)
        .patch(`/api/v1/admin/pricing/shipping-zones/${twin.body.data.id}`)
        .send({ priority: restOfIndia.priority + 1, version: twin.body.data.version });
      expect(raised.status, JSON.stringify(raised.body)).toBe(200);
      expect(await fallbackOf()).toMatchObject({
        matchedBy: 'DEFAULT',
        zoneCode: twin.body.data.code,
      });
    } finally {
      await as(superAdmin).delete(`/api/v1/admin/pricing/shipping-zones/${twin.body.data.id}`);
    }
    expect(await fallbackOf()).toMatchObject({ matchedBy: 'DEFAULT', zoneCode: 'REST_OF_INDIA' });
  });

  it('rejects a malformed pincode with 422', async () => {
    expect((await request(app).get('/api/v1/shipping/serviceability/12ab')).status).toBe(422);
  });

  it('charges more to ship to a Tier 2 pincode than to a metro one', async () => {
    const [metro, tier2] = await Promise.all([
      request(app)
        .post('/api/v1/pricing/quote')
        .send({ items: [{ slug: demoSlug, qty: 1 }], pincode: '400001' }),
      request(app)
        .post('/api/v1/pricing/quote')
        .send({ items: [{ slug: demoSlug, qty: 1 }], pincode: '785001' }),
    ]);

    expect(tier2.body.data.shippingPaise).toBeGreaterThan(metro.body.data.shippingPaise);
  });
});

describe('delivery areas: pincode ranges (A-152)', () => {
  const RANGES = '/api/v1/admin/pricing/shipping-pincode-ranges';
  const run = () => Math.random().toString(36).slice(2, 8).toUpperCase();

  async function zone(label: string): Promise<{ id: string; code: string }> {
    const code = `AREA_${label}_${run()}`;
    const created = await as(superAdmin)
      .post('/api/v1/admin/pricing/shipping-zones')
      .send({ code, name: `Area ${label}`, priority: 50 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return { id: created.body.data.id as string, code };
  }

  async function range(zoneId: string, fromPincode: string, toPincode: string) {
    const created = await as(superAdmin).post(RANGES).send({ zoneId, fromPincode, toPincode });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.data as { id: string; version: number; zoneCode: string };
  }

  async function zoneOf(pincode: string): Promise<{ matchedBy: string; zoneCode: string | null }> {
    const response = await request(app).get(`/api/v1/shipping/serviceability/${pincode}`);
    expect(response.status).toBe(200);
    return response.body.data;
  }

  it('lists a range by zone and by pincode, edits it with its version, and deletes it', async () => {
    const north = await zone('NORTH');
    const south = await zone('SOUTH');

    const created = await range(north.id, '682010', '682050');
    expect(created).toMatchObject({ version: 0, zoneCode: north.code, stateCode: null });
    expect(await zoneOf('682030')).toMatchObject({ matchedBy: 'RANGE', zoneCode: north.code });

    await range(north.id, '682100', '682110');
    await range(north.id, '682200', '682210');
    const page = await as(superAdmin).get(
      `${RANGES}?zoneId=${north.id}&limit=2&sort=fromPincode&order=asc`,
    );
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    expect(page.body.data.map((row: { fromPincode: string }) => row.fromPincode)).toEqual([
      '682010',
      '682100',
    ]);
    expect(page.body.meta).toMatchObject({
      page: 1,
      limit: 2,
      total: 3,
      totalPages: 2,
      hasNext: true,
    });
    const covering = await as(superAdmin).get(`${RANGES}?pincode=682030`);
    expect(covering.body.data.map((row: { id: string }) => row.id)).toEqual([created.id]);

    // Moved to another zone: serviceability follows at once.
    const moved = await as(superAdmin)
      .patch(`${RANGES}/${created.id}`)
      .send({ zoneId: south.id, stateCode: 'KL', version: 0 });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data).toMatchObject({ version: 1, zoneCode: south.code, stateCode: 'KL' });
    expect(await zoneOf('682030')).toMatchObject({ matchedBy: 'RANGE', zoneCode: south.code });

    // A second edit from the old version loses; a reversed range names its field.
    const stale = await as(superAdmin)
      .patch(`${RANGES}/${created.id}`)
      .send({ toPincode: '682099', version: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_RESOURCE');
    const reversed = await as(superAdmin)
      .patch(`${RANGES}/${created.id}`)
      .send({ fromPincode: '682060', version: 1 });
    expect(reversed.status).toBe(422);
    expect(reversed.body.error.details).toMatchObject({ field: 'fromPincode' });
    const nowhere = await as(superAdmin)
      .patch(`${RANGES}/${created.id}`)
      .send({ zoneId: 'no-such-zone', version: 1 });
    expect(nowhere.status).toBe(422);
    expect(nowhere.body.error).toMatchObject({
      code: 'SHIPPING_ZONE_UNKNOWN',
      details: { field: 'zoneId' },
    });

    const removed = await as(superAdmin).delete(`${RANGES}/${created.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect((await as(superAdmin).get(`${RANGES}?pincode=682030`)).body.data).toEqual([]);
    expect(await zoneOf('682030')).toMatchObject({ matchedBy: 'DEFAULT' });
    expect((await as(superAdmin).delete(`${RANGES}/${created.id}`)).status).toBe(404);

    const audited = await prisma.auditLog.findMany({
      where: { entity: 'ShippingPincodeRange', entityId: created.id },
      select: { action: true },
    });
    expect(audited.map((row) => row.action).sort()).toEqual(['CREATE', 'DELETE', 'UPDATE']);
  });

  it('resolves overlapping ranges deterministically: the narrowest, then the newest', async () => {
    const wide = await zone('WIDE');
    const narrow = await zone('NARROW');
    const twin = await zone('TWIN');

    const ids = [
      (await range(wide.id, '683000', '683999')).id,
      (await range(narrow.id, '683020', '683040')).id,
    ];

    // A narrow range inside a wide one wins inside it; the wide one keeps the rest.
    expect(await zoneOf('683030')).toMatchObject({ matchedBy: 'RANGE', zoneCode: narrow.code });
    expect(await zoneOf('683500')).toMatchObject({ matchedBy: 'RANGE', zoneCode: wide.code });

    // Of two ranges of the same width, the newer wins.
    ids.push((await range(twin.id, '683020', '683040')).id);
    expect(await zoneOf('683030')).toMatchObject({ matchedBy: 'RANGE', zoneCode: twin.code });

    // The list answers them in the order serviceability tries them.
    const covering = await as(superAdmin).get(`${RANGES}?pincode=683030`);
    expect(covering.body.data.map((row: { id: string }) => row.id)).toEqual([
      ids[2],
      ids[1],
      ids[0],
    ]);

    for (const id of ids) expect((await as(superAdmin).delete(`${RANGES}/${id}`)).status).toBe(200);
  });

  it('lets a catalog manager read the ranges and not change them', async () => {
    const list = await as(catalogManager).get(RANGES);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThan(0);

    const id = list.body.data[0].id as string;
    expect((await as(catalogManager).patch(`${RANGES}/${id}`).send({ version: 0 })).status).toBe(
      403,
    );
    expect((await as(catalogManager).delete(`${RANGES}/${id}`)).status).toBe(403);
    expect((await as(contentManager).get(RANGES)).status).toBe(403);
  });
});

describe('coupon validation', () => {
  const cart = () => ({ items: [{ slug: demoSlug, qty: 1 }] });

  it('accepts a valid coupon and reports the discount', async () => {
    const response = await request(app)
      .post('/api/v1/pricing/validate-coupon')
      .send({ ...cart(), code: 'welcome10' });

    // Codes are compared case-insensitively.
    expect(response.status).toBe(200);
    expect(response.body.data.valid).toBe(true);
    expect(response.body.data.code).toBe('WELCOME10');
    expect(response.body.data.discountPaise).toBeGreaterThan(0);
  });

  it('caps a percentage coupon at maxDiscount', async () => {
    const response = await request(app)
      .post('/api/v1/pricing/validate-coupon')
      .send({ ...cart(), code: 'WELCOME10' });

    // 10% of a ₹44k sofa would be ₹4.4k; WELCOME10 caps at ₹2,000.
    expect(response.body.data.discountPaise).toBe(200_000);
  });

  it('returns COUPON_NOT_FOUND for an unknown code', async () => {
    const response = await request(app)
      .post('/api/v1/pricing/validate-coupon')
      .send({ ...cart(), code: 'NOPE123' });

    expect(response.body.data).toMatchObject({ valid: false, rejectionCode: 'COUPON_NOT_FOUND' });
  });

  it('returns EXPIRED for a finished campaign', async () => {
    const response = await request(app)
      .post('/api/v1/pricing/validate-coupon')
      .send({ ...cart(), code: 'EXPIRED2025' });

    expect(response.body.data).toMatchObject({ valid: false, rejectionCode: 'EXPIRED' });
  });

  it('returns MIN_SUBTOTAL_NOT_MET below the threshold', async () => {
    const cheap = await prisma.product.findFirst({
      where: { deletedAt: null, basePricePaise: { lt: 2_000_000, gt: 0 } },
      orderBy: { basePricePaise: 'asc' },
    });
    if (!cheap) return;

    const response = await request(app)
      .post('/api/v1/pricing/validate-coupon')
      .send({ items: [{ slug: cheap.slug, qty: 1 }], code: 'FLAT2000' });

    expect(response.body.data).toMatchObject({
      valid: false,
      rejectionCode: 'MIN_SUBTOTAL_NOT_MET',
    });
  });

  it('returns CUSTOMER_GROUP_NOT_ELIGIBLE for a trade-only coupon', async () => {
    const response = await request(app)
      .post('/api/v1/pricing/validate-coupon')
      .send({ ...cart(), code: 'TRADE15' });

    expect(response.body.data).toMatchObject({
      valid: false,
      rejectionCode: 'CUSTOMER_GROUP_NOT_ELIGIBLE',
    });
  });

  it('returns NOT_STARTED before a campaign opens', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `FUTURE${Date.now()}`,
        name: 'Future sale',
        type: 'PERCENT',
        valueBp: 1000,
        startsAt: new Date(Date.now() + 86_400_000),
      },
    });

    const response = await request(app)
      .post('/api/v1/pricing/validate-coupon')
      .send({ ...cart(), code: coupon.code });

    expect(response.body.data).toMatchObject({ valid: false, rejectionCode: 'NOT_STARTED' });
  });

  it('returns USAGE_LIMIT_REACHED when the campaign is exhausted', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `SPENT${Date.now()}`,
        name: 'Spent',
        type: 'PERCENT',
        valueBp: 500,
        usageLimit: 1,
        usedCount: 1,
      },
    });

    const response = await request(app)
      .post('/api/v1/pricing/validate-coupon')
      .send({ ...cart(), code: coupon.code });

    expect(response.body.data).toMatchObject({
      valid: false,
      rejectionCode: 'USAGE_LIMIT_REACHED',
    });
  });

  it('returns NOT_APPLICABLE_TO_ITEMS when nothing in the cart qualifies', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: `NARROW${Date.now()}`,
        name: 'Narrow',
        type: 'PERCENT',
        valueBp: 1000,
        appliesToJson: JSON.stringify({ productIds: ['does-not-exist'] }),
      },
    });

    const response = await request(app)
      .post('/api/v1/pricing/validate-coupon')
      .send({ ...cart(), code: coupon.code });

    expect(response.body.data).toMatchObject({
      valid: false,
      rejectionCode: 'NOT_APPLICABLE_TO_ITEMS',
    });
  });

  it('applies a free-shipping coupon to the quote', async () => {
    const withCoupon = await request(app)
      .post('/api/v1/pricing/quote')
      .send({ items: [{ slug: demoSlug, qty: 1 }], pincode: '400001', couponCode: 'FREESHIP' });

    expect(withCoupon.body.data.shippingPaise).toBe(0);
    expect(withCoupon.body.data.appliedCouponCode).toBe('FREESHIP');
  });
});

describe('coupon redemption lifecycle', () => {
  async function throwawayCoupon(overrides: Record<string, unknown> = {}) {
    return prisma.coupon.create({
      data: {
        code: `LIFECYCLE${Date.now()}${Math.floor(Math.random() * 1000)}`,
        name: 'Lifecycle',
        type: 'FIXED',
        valuePaise: 100_000,
        ...overrides,
      },
    });
  }

  it('reserve then confirm increments usedCount exactly once', async () => {
    const coupon = await throwawayCoupon();

    const reservation = await couponRedemptionService.reserve({
      couponId: coupon.id,
      amountPaise: 100_000,
    });
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(1);

    await couponRedemptionService.confirm(reservation.id);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(1);

    // Confirming again is a no-op, not a second use.
    await couponRedemptionService.confirm(reservation.id);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(1);
  });

  it('reserve then release hands the slot back, and releasing twice does not go negative', async () => {
    const coupon = await throwawayCoupon();

    const reservation = await couponRedemptionService.reserve({
      couponId: coupon.id,
      amountPaise: 100_000,
    });

    await couponRedemptionService.release(reservation.id);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(0);

    await couponRedemptionService.release(reservation.id);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(0);
  });

  it('refuses to confirm a released reservation', async () => {
    const coupon = await throwawayCoupon();
    const reservation = await couponRedemptionService.reserve({
      couponId: coupon.id,
      amountPaise: 1,
    });

    await couponRedemptionService.release(reservation.id);

    await expect(couponRedemptionService.confirm(reservation.id)).rejects.toMatchObject({
      code: 'REDEMPTION_RELEASED',
    });
  });

  it('hands back exactly one slot when one reservation is released five times at once (A-005)', async () => {
    // Four uses already spent, so a double release shows as a count instead of hitting zero.
    const coupon = await throwawayCoupon({ usageLimit: 10, usedCount: 4 });
    const reservation = await couponRedemptionService.reserve({
      couponId: coupon.id,
      amountPaise: 100_000,
    });
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(5);

    // Abandon, `payment.failed` and the expiry sweep can all release the same order's coupon.
    const result = await runConcurrently(5, () => couponRedemptionService.release(reservation.id));
    expectNoInfrastructureFailures(result);
    expect(result.ok).toBe(5);

    const after = await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    expect(after.usedCount, 'a parallel release returned the slot more than once').toBe(4);
    expect(
      (await prisma.couponRedemption.findUniqueOrThrow({ where: { id: reservation.id } })).status,
    ).toBe('RELEASED');
  });

  it('confirms or releases a reservation, never both, when the two race (A-005)', async () => {
    for (let round = 0; round < 5; round += 1) {
      const coupon = await throwawayCoupon({ usedCount: 4 });
      const reservation = await couponRedemptionService.reserve({
        couponId: coupon.id,
        amountPaise: 100_000,
      });

      const [confirmed] = await Promise.allSettled([
        couponRedemptionService.confirm(reservation.id),
        couponRedemptionService.release(reservation.id),
      ]);

      const row = await prisma.couponRedemption.findUniqueOrThrow({
        where: { id: reservation.id },
      });
      const { usedCount } = await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } });

      if (row.status === 'CONFIRMED') {
        // A kept use keeps its slot.
        expect(usedCount, `round ${round}: a confirmed use lost its slot`).toBe(5);
        expect(confirmed.status).toBe('fulfilled');
      } else {
        expect(row.status).toBe('RELEASED');
        expect(usedCount, `round ${round}`).toBe(4);
        expect(confirmed, `round ${round}: the losing confirm reported success`).toMatchObject({
          status: 'rejected',
          reason: { code: 'REDEMPTION_RELEASED' },
        });
      }
    }
  });

  it('lets one customer take a once-per-customer coupon once, however many placements race (A-005)', async () => {
    const coupon = await throwawayCoupon({ perCustomerLimit: 1 });
    const buyer = await prisma.customer.create({
      data: { email: `a005.once.${Date.now()}@example.com`, name: 'Once Only', status: 'ACTIVE' },
    });

    const result = await runConcurrently(6, () =>
      couponRedemptionService.reserve({
        couponId: coupon.id,
        customerId: buyer.id,
        amountPaise: 100_000,
      }),
    );

    expectNoInfrastructureFailures(result);
    expect(result.ok).toBe(1);
    expect(result.contended).toBe(0);
    expect(result.reasons).toEqual(['AppError COUPON_NOT_ELIGIBLE']);

    const after = await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    expect(after.usedCount, 'a refused placement kept its slot').toBe(1);
    expect(await prisma.couponRedemption.count({ where: { couponId: coupon.id } })).toBe(1);
  });

  it('12 parallel reservations against usageLimit 10 yield exactly 10 successes', async () => {
    const coupon = await throwawayCoupon({ usageLimit: 10 });

    const result = await runConcurrently(12, () =>
      couponRedemptionService.reserve({ couponId: coupon.id, amountPaise: 100_000 }),
    );

    expectNoInfrastructureFailures(result);
    console.log(`[concurrency] coupon 12-vs-10: ${JSON.stringify(result)}`);

    const after = await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } });

    expect(result.ok).toBe(10);
    expect(result.contended, 'a caller lost a race the service should have resolved').toBe(0);
    expect(result.refused).toBe(2);
    expect(result.reasons).toEqual(['AppError COUPON_EXHAUSTED']);
    expect(after.usedCount).toBe(10);
    expect(await prisma.couponRedemption.count({ where: { couponId: coupon.id } })).toBe(10);
  });

  it('lets an unlimited coupon take every caller', async () => {
    const coupon = await throwawayCoupon({ usageLimit: null });
    expect(coupon.usageLimit).toBeNull();

    const result = await runConcurrently(12, () =>
      couponRedemptionService.reserve({ couponId: coupon.id, amountPaise: 100_000 }),
    );

    expectNoInfrastructureFailures(result);

    expect(result.ok).toBe(12);
    expect(result.refused).toBe(0);
    expect(result.contended).toBe(0);

    const after = await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    expect(after.usedCount).toBe(12);
  });

  it('leaves the slot untouched when the redemption row cannot be written', async () => {
    const coupon = await throwawayCoupon({ usageLimit: 5 });
    const orderId = `crash-${Date.now()}`;

    // G1: the coupon must be genuinely usable first, or "unchanged" proves nothing.
    await couponRedemptionService.reserve({ couponId: coupon.id, amountPaise: 100_000, orderId });

    const taken = await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    expect(taken.usedCount).toBe(1);
    expect(taken.usageLimit).toBe(5);

    /*
     * `@@unique([couponId, orderId])` makes the second insert fail inside the transaction - a real
     * constraint, not a mock. The increment must roll back with it; before the two statements
     * shared a transaction, the slot was lost for good.
     */
    await expect(
      couponRedemptionService.reserve({ couponId: coupon.id, amountPaise: 100_000, orderId }),
    ).rejects.toThrow();

    const after = await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
    expect(after.usedCount, 'the failed reserve leaked a slot').toBe(1);
    expect(await prisma.couponRedemption.count({ where: { couponId: coupon.id } })).toBe(1);
  });
});

describe('admin simulate and explain', () => {
  it('returns a breakdown plus a trace of matched and unmatched rules', async () => {
    const response = await as(superAdmin)
      .post('/api/v1/admin/pricing/simulate')
      .send({ items: [{ slug: demoSlug, qty: 2 }], pincode: '400001', includeTrace: true });

    expect(response.status).toBe(200);
    expect(response.body.data.breakdown.grandTotalPaise).toBeGreaterThan(0);

    const trace = response.body.data.trace as { matched: boolean; reason?: string }[];
    expect(trace.length).toBeGreaterThan(0);
    expect(trace.some((step) => step.matched)).toBe(true);
    expect(trace.some((step) => !step.matched && step.reason)).toBe(true);
  });

  it('honours a date override so a future campaign can be previewed', async () => {
    const response = await as(superAdmin)
      .post('/api/v1/admin/pricing/simulate')
      .send({
        items: [{ slug: demoSlug, qty: 1 }],
        now: '2026-10-20T00:00:00.000Z',
        includeTrace: true,
      });

    const festive = (response.body.data.trace as { ruleName: string; matched: boolean }[]).find(
      (step) => step.ruleName.includes('Festive'),
    );
    expect(festive?.matched).toBe(true);
  });

  it('lists every rule that could touch a product', async () => {
    const response = await as(superAdmin).get(`/api/v1/admin/pricing/explain/${demoProductId}`);

    expect(response.status).toBe(200);
    expect(response.body.data.sku).toBe('CW-SOF-KABIR');
    expect(response.body.data.adjustments.length).toBeGreaterThan(0);
    expect(response.body.data.tiers.length).toBeGreaterThan(0);
  });
});

describe('pricing windows typed in India time (A-082 class)', () => {
  /** Runs `fn` with the process in UTC, as the VPS runs (its TZ is not pinned). */
  async function onUtcHost<T>(fn: () => Promise<T>): Promise<T> {
    const before = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = 'UTC';
    try {
      // G1: this process reads a zone-less time as UTC, so an IST answer is not the host's.
      expect(new Date('2027-04-01T10:00').toISOString()).toBe('2027-04-01T10:00:00.000Z');
      return await fn();
    } finally {
      process.env.TZ = before;
    }
  }

  it('keeps a coupon for 1 – 30 April from 00:00 IST on the 1st through the whole IST 30th', async () => {
    const code = `APRIL${Date.now().toString(36).toUpperCase()}`;
    const created = await onUtcHost(() =>
      as(superAdmin).post('/api/v1/admin/pricing/coupons').send({
        code,
        name: 'April in India',
        type: 'PERCENT',
        valueBp: 1_000,
        startsAt: '2027-04-01',
        endsAt: '2027-04-30',
      }),
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    // The window is closed (`endsAt >= now`), so a whole day ends on its last millisecond.
    expect(created.body.data).toMatchObject({
      startsAt: '2027-03-31T18:30:00.000Z',
      endsAt: '2027-04-30T18:29:59.999Z',
    });

    const appliedAt = async (now: string): Promise<string | null> => {
      const response = await onUtcHost(() =>
        as(superAdmin)
          .post('/api/v1/admin/pricing/simulate')
          .send({
            items: [{ slug: demoSlug, qty: 1 }],
            couponCode: code,
            now,
            includeTrace: false,
          }),
      );
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body.data.breakdown.appliedCouponCode ?? null;
    };

    expect(await appliedAt('2027-04-01T00:00'), '00:00 IST on 1 April').toBe(code);
    expect(await appliedAt('2027-04-30T23:59'), '23:59 IST on 30 April').toBe(code);
    expect(await appliedAt('2027-03-31T23:59'), 'the evening before').toBeNull();
    expect(await appliedAt('2027-05-01T00:00'), '00:00 IST on 1 May').toBeNull();
  });
});

describe('a refusal about one pricing field names it (UX-58)', () => {
  it('names the code another coupon, price list, rule, zone or customer group holds', async () => {
    const stamp = Date.now().toString(36).toUpperCase();
    const twice = async (path: string, body: Record<string, unknown>) => {
      const first = await as(superAdmin).post(`/api/v1/admin/pricing/${path}`).send(body);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const second = await as(superAdmin).post(`/api/v1/admin/pricing/${path}`).send(body);
      expect(second.status, `${path}: ${JSON.stringify(second.body)}`).toBe(409);
      expect(second.body.error.details).toMatchObject({ field: 'code' });
    };

    await twice('coupons', { code: `TWICE${stamp}`, name: 'Twice', type: 'PERCENT', valueBp: 500 });
    await twice('price-lists', { code: `PL_${stamp}`, name: 'Twice list', isActive: false });
    await twice('discount-rules', {
      code: `DR_${stamp}`,
      name: 'Twice rule',
      scope: 'CART',
      isActive: false,
      conditions: {
        match: 'ALL',
        conditions: [{ field: 'qty', operator: 'GREATER_OR_EQUAL', value: 99 }],
      },
      actions: [{ type: 'PERCENT', valueBp: 100 }],
    });
    await twice('shipping-zones', { code: `Z_${stamp}`, name: 'Twice zone', isActive: false });
    await twice('customer-groups', { code: `G_${stamp}`, name: 'Twice group', isActive: false });
  });
});

describe('admin pricing CRUD and RBAC', () => {
  it('rejects anonymous and customer-realm callers with 401', async () => {
    expect((await request(app).get('/api/v1/admin/pricing/coupons')).status).toBe(401);
    expect(
      (await request(app).post('/api/v1/admin/pricing/simulate').send({ items: [] })).status,
    ).toBe(401);
  });

  it('rejects a CONTENT_MANAGER with 403', async () => {
    expect((await as(contentManager).get('/api/v1/admin/pricing/coupons')).status).toBe(403);
    expect((await as(contentManager).get('/api/v1/admin/pricing/tier-prices')).status).toBe(403);
  });

  it('lets a CATALOG_MANAGER work with adjustments but not change tax settings', async () => {
    expect((await as(catalogManager).get('/api/v1/admin/pricing/tier-prices')).status).toBe(200);

    const settings = await as(catalogManager)
      .put('/api/v1/admin/pricing/settings')
      .send({ roundTotalToRupee: true });

    expect(settings.status).toBe(403);
  });

  it('creates, updates and deletes a coupon', async () => {
    const code = `TESTCRUD${Date.now()}`;

    const created = await as(superAdmin)
      .post('/api/v1/admin/pricing/coupons')
      .send({ code, name: 'CRUD test', type: 'FIXED', valuePaise: 50_000 });

    expect(created.status).toBe(201);
    expect(created.body.data.code).toBe(code.toUpperCase());

    const updated = await as(superAdmin)
      .patch(`/api/v1/admin/pricing/coupons/${created.body.data.id}`)
      .send({ name: 'CRUD test renamed', version: created.body.data.version });

    expect(updated.status).toBe(200);
    expect(updated.body.data.name).toBe('CRUD test renamed');

    const stale = await as(superAdmin)
      .patch(`/api/v1/admin/pricing/coupons/${created.body.data.id}`)
      .send({ name: 'Too late', version: created.body.data.version });

    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_RESOURCE');

    const removed = await as(superAdmin).delete(
      `/api/v1/admin/pricing/coupons/${created.body.data.id}`,
    );
    expect(removed.status).toBe(200);
  });

  it('creates a coupon scoped with appliesTo and stores the scope as JSON', async () => {
    const code = `TESTSCOPE${Date.now()}`;

    const created = await as(superAdmin)
      .post('/api/v1/admin/pricing/coupons')
      .send({
        code,
        name: 'Scoped test',
        type: 'PERCENT',
        valueBp: 1000,
        appliesTo: { productIds: ['cscopedproduct0000000000'] },
      });

    expect(created.status).toBe(201);
    const row = await prisma.coupon.findUniqueOrThrow({ where: { id: created.body.data.id } });
    expect(JSON.parse(row.appliesToJson ?? 'null')).toEqual({
      productIds: ['cscopedproduct0000000000'],
    });

    await as(superAdmin).delete(`/api/v1/admin/pricing/coupons/${created.body.data.id}`);
  });

  it('bulk-generates unique codes', async () => {
    const response = await as(superAdmin)
      .post('/api/v1/admin/pricing/coupons/bulk-generate')
      .send({
        prefix: 'GEN',
        count: 5,
        template: { name: 'Generated', type: 'PERCENT', valueBp: 500 },
      });

    expect(response.status).toBe(201);
    const codes = response.body.data.codes as string[];
    expect(codes).toHaveLength(5);
    expect(new Set(codes).size).toBe(5);
    expect(codes.every((code) => code.startsWith('GEN'))).toBe(true);
  });

  it('bulk-generates codes from a template scoped with appliesTo', async () => {
    const response = await as(superAdmin)
      .post('/api/v1/admin/pricing/coupons/bulk-generate')
      .send({
        prefix: 'SCOPE',
        count: 2,
        template: {
          name: 'Generated scoped',
          type: 'PERCENT',
          valueBp: 500,
          appliesTo: { productIds: ['cscopedproduct0000000000'] },
        },
      });

    expect(response.status).toBe(201);
    const rows = await prisma.coupon.findMany({
      where: { code: { in: response.body.data.codes as string[] } },
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(JSON.parse(row.appliesToJson ?? 'null')).toEqual({
        productIds: ['cscopedproduct0000000000'],
      });
    }
  });

  it('reads and writes the pricing settings', async () => {
    const read = await as(superAdmin).get('/api/v1/admin/pricing/settings');
    expect(read.status).toBe(200);
    expect(read.body.data.sellerStateCode).toBe('MH');

    const updated = await as(superAdmin)
      .put('/api/v1/admin/pricing/settings')
      .send({ minOrderValuePaise: 100_000 });

    expect(updated.status).toBe(200);
    expect(updated.body.data.minOrderValuePaise).toBe(100_000);

    await as(superAdmin).put('/api/v1/admin/pricing/settings').send({ minOrderValuePaise: 0 });
  });

  it('reads back the tax class shipping is taxed at, beside its rate (A-171)', async () => {
    const settings = () => as(superAdmin).get('/api/v1/admin/pricing/settings');

    expect((await settings()).body.data).toMatchObject({
      shippingTaxClassCode: 'GST_18',
      shippingTaxRateBp: 1800,
    });

    try {
      const saved = await as(superAdmin)
        .put('/api/v1/admin/pricing/settings')
        .send({ shippingTaxClassCode: 'GST_12' });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(saved.body.data).toMatchObject({
        shippingTaxClassCode: 'GST_12',
        shippingTaxRateBp: 1200,
      });

      expect((await settings()).body.data).toMatchObject({
        shippingTaxClassCode: 'GST_12',
        shippingTaxRateBp: 1200,
      });
    } finally {
      await as(superAdmin)
        .put('/api/v1/admin/pricing/settings')
        .send({ shippingTaxClassCode: 'GST_18' });
    }
  });

  it('refuses a shipping tax class that does not exist, and stores nothing (A-171 sibling)', async () => {
    const refused = await as(superAdmin)
      .put('/api/v1/admin/pricing/settings')
      .send({ minOrderValuePaise: 70_000, shippingTaxClassCode: 'GST_99' });

    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'TAX_CLASS_UNKNOWN',
      details: { field: 'shippingTaxClassCode', code: 'GST_99' },
    });

    const stored = await prisma.appSetting.findMany({
      where: {
        key: { in: ['pricing.shipping_tax_class_code', 'pricing.min_order_value_paise'] },
      },
      orderBy: { key: 'asc' },
    });
    expect(stored.map((row) => [row.key, row.value])).toEqual([
      ['pricing.min_order_value_paise', '0'],
      ['pricing.shipping_tax_class_code', 'GST_18'],
    ]);
  });

  it('refuses to remove the tax class delivery is taxed at, and names the setting (F3)', async () => {
    const code = `SHIPTAX_${Date.now().toString(36).toUpperCase()}`;
    const created = await as(superAdmin)
      .post('/api/v1/admin/catalog/tax-classes')
      .send({ code, name: 'Delivery probe 12%', rateBp: 1200 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { id } = created.body.data as { id: string };

    const moved = await as(superAdmin)
      .put('/api/v1/admin/pricing/settings')
      .send({ shippingTaxClassCode: code });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);

    try {
      const refused = await as(superAdmin).delete(`/api/v1/admin/catalog/tax-classes/${id}`);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: 'TAX_CLASS_IN_USE',
        details: { id, code, name: 'Delivery probe 12%', field: 'shippingTaxClassCode' },
      });
      expect((await prisma.taxClass.findUniqueOrThrow({ where: { id } })).deletedAt).toBeNull();
    } finally {
      const back = await as(superAdmin)
        .put('/api/v1/admin/pricing/settings')
        .send({ shippingTaxClassCode: 'GST_18' });
      expect(back.status).toBe(200);
    }

    // Once delivery is taxed at another class, it may go.
    const removed = await as(superAdmin).delete(`/api/v1/admin/catalog/tax-classes/${id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  });

  it('refuses a new code for the tax class delivery is taxed at, and takes any other change (F3 sibling)', async () => {
    const code = `SHIPCODE_${Date.now().toString(36).toUpperCase()}`;
    const created = await as(superAdmin)
      .post('/api/v1/admin/catalog/tax-classes')
      .send({ code, name: 'Delivery code probe', rateBp: 1200 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { id } = created.body.data as { id: string };
    const url = `/api/v1/admin/catalog/tax-classes/${id}`;

    const moved = await as(superAdmin)
      .put('/api/v1/admin/pricing/settings')
      .send({ shippingTaxClassCode: code });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);

    try {
      const recoded = await as(superAdmin)
        .patch(url)
        .send({ code: `${code}_NEW` });
      expect(recoded.status, JSON.stringify(recoded.body)).toBe(409);
      expect(recoded.body.error).toMatchObject({
        code: 'TAX_CLASS_IN_USE',
        details: { id, code, field: 'shippingTaxClassCode' },
      });
      expect((await prisma.taxClass.findUniqueOrThrow({ where: { id } })).code).toBe(code);

      const renamed = await as(superAdmin).patch(url).send({ name: 'Delivery, renamed' });
      expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
      expect(renamed.body.data).toMatchObject({ code, name: 'Delivery, renamed' });
    } finally {
      const back = await as(superAdmin)
        .put('/api/v1/admin/pricing/settings')
        .send({ shippingTaxClassCode: 'GST_18' });
      expect(back.status).toBe(200);
      await as(superAdmin).delete(url);
    }
  });

  it('refuses to switch the default tax class off in place, and takes any other change (A-273 class)', async () => {
    const fallback = await prisma.taxClass.findFirstOrThrow({
      where: { isDefault: true, deletedAt: null },
    });
    const url = `/api/v1/admin/catalog/tax-classes/${fallback.id}`;

    try {
      const refused = await as(superAdmin).patch(url).send({ isDefault: false });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: 'TAX_CLASS_DEFAULT',
        details: { id: fallback.id, code: fallback.code, field: 'isDefault' },
      });
      expect(
        (await prisma.taxClass.findUniqueOrThrow({ where: { id: fallback.id } })).isDefault,
      ).toBe(true);

      const renamed = await as(superAdmin).patch(url).send({ name: fallback.name });
      expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
      expect(renamed.body.data).toMatchObject({ id: fallback.id, isDefault: true });
    } finally {
      // Never leave the file's later quotes without the default they were written against.
      if (!(await prisma.taxClass.findUniqueOrThrow({ where: { id: fallback.id } })).isDefault) {
        await as(superAdmin).patch(url).send({ isDefault: true });
      }
    }
  });

  it('refuses to switch the default customer group off in place, or off altogether (A-273 class)', async () => {
    const fallback = await prisma.customerGroup.findFirstOrThrow({
      where: { isDefault: true, deletedAt: null },
    });
    const url = `/api/v1/admin/pricing/customer-groups/${fallback.id}`;
    const current = () => prisma.customerGroup.findUniqueOrThrow({ where: { id: fallback.id } });

    try {
      for (const field of ['isDefault', 'isActive'] as const) {
        const refused = await as(superAdmin)
          .patch(url)
          .send({ [field]: false, version: fallback.version });
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(refused.body.error).toMatchObject({
          code: 'GROUP_IS_DEFAULT',
          details: { id: fallback.id, code: fallback.code, field },
        });
      }
      expect(await current()).toMatchObject({
        isDefault: true,
        isActive: true,
        version: fallback.version,
      });
    } finally {
      const now = await current();
      if (!now.isDefault || !now.isActive) {
        await as(superAdmin)
          .patch(url)
          .send({ isDefault: true, isActive: true, version: now.version });
      }
    }
  });
});

describe('generated coupon codes (A-182)', () => {
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let realRandomInt: typeof randomInt;

  beforeAll(async () => {
    ({ randomInt: realRandomInt } = await vi.importActual<typeof cryptoModule>('node:crypto'));
  });

  afterEach(() => {
    vi.mocked(randomInt).mockImplementation(realRandomInt);
  });

  /** A code suffix of the configured length, from the generator's alphabet. */
  const spell = (head: string): string => head.padEnd(env.COUPON_CODE_LENGTH, '7');

  /**
   * `randomInt(ALPHABET.length)` answers these suffixes a character at a time, then node:crypto's
   * own again: a batch's codes can only be these if every character came from node:crypto.
   */
  function drawSpelling(...suffixes: string[]): void {
    const positions = suffixes.flatMap((suffix) => [...suffix].map((c) => ALPHABET.indexOf(c)));
    // G1: a character outside the alphabet would spell nothing the generator can draw.
    expect(positions).not.toContain(-1);
    vi.mocked(randomInt).mockImplementation(((...args: unknown[]) => {
      if (args.length === 1 && args[0] === ALPHABET.length && positions.length > 0) {
        return positions.shift();
      }
      return (realRandomInt as (...rest: unknown[]) => unknown)(...args);
    }) as typeof randomInt);
  }

  const bulk = (count: number) =>
    as(superAdmin)
      .post('/api/v1/admin/pricing/coupons/bulk-generate')
      .send({ prefix: 'RNG', count, template: { name: 'Drawn', type: 'PERCENT', valueBp: 500 } });

  const stored = (codes: string[]) => prisma.coupon.count({ where: { code: { in: codes } } });

  it('spells every code of a batch with crypto.randomInt', async () => {
    const codes = ['AB', 'CD', 'EF'].map((head) => `RNG${spell(head)}`);
    drawSpelling(...codes.map((code) => code.slice(3)));

    const response = await bulk(3);

    expect(response.status).toBe(201);
    expect(response.body.data.codes).toEqual(codes);
    expect(await stored(codes)).toBe(3);
  });

  it('draws a code another coupon holds again, and answers the whole batch', async () => {
    const [taken, fresh] = ['TK', 'FR'].map(spell);
    const holder = await as(superAdmin)
      .post('/api/v1/admin/pricing/coupons')
      .send({ code: `RNG${taken}`, name: 'Held first', type: 'FIXED', valuePaise: 10_000 });
    expect(holder.status).toBe(201);

    drawSpelling(taken!, fresh!);
    const response = await bulk(1);

    expect(response.status).toBe(201);
    expect(response.body.data.codes).toEqual([`RNG${fresh}`]);
    const first = await prisma.coupon.findUniqueOrThrow({ where: { code: `RNG${taken}` } });
    expect(first.name).toBe('Held first');
  });

  it('completes two batches that draw the same code at once (S3)', async () => {
    const [shared, one, two, redrawn] = ['SH', 'NE', 'TW', 'RD'].map(spell);
    // Each batch draws its codes as it starts: one gets [shared, one], the other [shared, two].
    drawSpelling(shared!, one!, shared!, two!, redrawn!);

    const [first, second] = await Promise.all([bulk(2), bulk(2)]);

    expect([first.status, second.status]).toEqual([201, 201]);
    const codes = [...first.body.data.codes, ...second.body.data.codes] as string[];
    const expected = [shared, one, two, redrawn].map((suffix) => `RNG${suffix}`);
    expect([...codes].sort()).toEqual([...expected].sort());
    expect(await stored(codes)).toBe(4);
  });

  it('stores none of a batch whose code space is used up: 409 COUPON_CODES_EXHAUSTED', async () => {
    const [kept, taken] = ['KP', 'TX'].map(spell);
    const holder = await as(superAdmin)
      .post('/api/v1/admin/pricing/coupons')
      .send({ code: `RNG${taken}`, name: 'Held first', type: 'FIXED', valuePaise: 10_000 });
    expect(holder.status).toBe(201);

    // Every redraw of the second code lands on the held one again.
    drawSpelling(kept!, ...Array<string>(10).fill(taken!));
    const response = await bulk(2);

    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({
      code: 'COUPON_CODES_EXHAUSTED',
      details: { field: 'prefix', prefix: 'RNG' },
    });
    // One transaction: the code it had already written is gone with the rest.
    expect(await stored([`RNG${kept}`])).toBe(0);
  });
});

describe('cache invalidation', () => {
  it('reflects a new price rule on the very next public quote', async () => {
    const before = await request(app).get(`/api/v1/catalog/products/${demoSlug}/price?qty=1`);
    const beforeTotal = before.body.data.grandTotalPaise;

    const created = await as(superAdmin)
      .post('/api/v1/admin/catalog/price-adjustments')
      .send({
        name: `Cache probe ${Date.now()}`,
        scope: 'PRODUCT',
        adjustmentType: 'FIXED_AMOUNT',
        basis: 'RUNNING_SUBTOTAL',
        priority: 90,
        valuePaise: -100_000,
        productId: demoProductId,
      });

    expect(created.status).toBe(201);

    const after = await request(app).get(`/api/v1/catalog/products/${demoSlug}/price?qty=1`);
    expect(after.body.data.grandTotalPaise).toBeLessThan(beforeTotal);

    await as(superAdmin).delete(`/api/v1/admin/catalog/price-adjustments/${created.body.data.id}`);
  });
});

describe('automatic discount rules (A-167, D6)', () => {
  interface Breakdown {
    subtotalPaise: number;
    discountPaise: number;
    shippingPaise: number;
    grandTotalPaise: number;
    appliedRuleIds: string[];
    lines: { components: { sourceId?: string; amountPaise: number }[] }[];
  }

  let sequence = 0;
  const code = (prefix: string) =>
    `${prefix}_${Date.now().toString(36).toUpperCase()}_${++sequence}`;
  const anyCart = {
    match: 'ALL',
    conditions: [{ field: 'cartItemCount', operator: 'GREATER_OR_EQUAL', value: 1 }],
  };

  async function quote(qty: number): Promise<Breakdown> {
    const response = await request(app)
      .post('/api/v1/pricing/quote')
      .send({ items: [{ slug: demoSlug, qty }], pincode: '400001' });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.data as Breakdown;
  }

  const takenBy = (breakdown: Breakdown, ruleId: string) =>
    breakdown.lines
      .flatMap((row) => row.components)
      .filter((part) => part.sourceId === ruleId)
      .reduce((total, part) => total - part.amountPaise, 0);

  async function createRule(
    body: Record<string, unknown>,
  ): Promise<{ id: string; version: number }> {
    const created = await as(superAdmin)
      .post('/api/v1/admin/pricing/discount-rules')
      .send({ name: 'A-167 probe', conditions: anyCart, ...body });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.data as { id: string; version: number };
  }

  const removeRule = (id: string) =>
    as(superAdmin).delete(`/api/v1/admin/pricing/discount-rules/${id}`);

  it('takes ₹2,000 off a cart above its threshold and nothing off one below, on the quote and in the rule test', async () => {
    const one = await quote(1);
    // One sofa sits just below the threshold, two are above it.
    const threshold = one.subtotalPaise - one.discountPaise + 1;
    const rule = await createRule({
      code: code('BIG_CART'),
      scope: 'CART',
      conditions: {
        match: 'ALL',
        conditions: [
          { field: 'cartSubtotalPaise', operator: 'GREATER_OR_EQUAL', value: threshold },
        ],
      },
      actions: [{ type: 'FIXED', valuePaise: 200_000 }],
    });

    try {
      const below = await quote(1);
      expect(below.discountPaise).toBe(one.discountPaise);
      expect(below.appliedRuleIds).not.toContain(rule.id);

      const above = await quote(2);
      expect(takenBy(above, rule.id)).toBe(200_000);
      expect(above.appliedRuleIds).toContain(rule.id);

      const tested = await as(superAdmin)
        .post('/api/v1/admin/pricing/discount-rules/evaluate')
        .send({ items: [{ slug: demoSlug, qty: 2 }] });
      expect(tested.status, JSON.stringify(tested.body)).toBe(200);
      expect(tested.body.data.appliedRuleIds).toContain(rule.id);
      expect(tested.body.data.discountPaise).toBeGreaterThanOrEqual(200_000);
      expect(tested.body.data.trace).toContainEqual(
        expect.objectContaining({
          step: 'cart:discountRule',
          ruleId: rule.id,
          matched: true,
          amountPaise: -200_000,
        }),
      );
    } finally {
      await removeRule(rule.id);
    }
  });

  it('makes delivery free with a FREE_SHIPPING rule, and names only that rule', async () => {
    const charged = await quote(1);
    expect(charged.shippingPaise).toBeGreaterThan(0);

    const rule = await createRule({
      code: code('FREE_DELIVERY'),
      scope: 'CART',
      actions: [{ type: 'FREE_SHIPPING' }],
    });

    try {
      const free = await quote(1);
      expect(free.shippingPaise).toBe(0);
      expect(free.grandTotalPaise).toBeLessThan(charged.grandTotalPaise);
      expect(free.appliedRuleIds).toEqual([rule.id]);
    } finally {
      await removeRule(rule.id);
    }
  });

  it('refuses to store a LINE rule that gives free delivery, on create and on change (422)', async () => {
    const lineCode = code('LINE_SHIP');
    const refused = await as(superAdmin)
      .post('/api/v1/admin/pricing/discount-rules')
      .send({
        code: lineCode,
        name: 'Free delivery per line',
        scope: 'LINE',
        conditions: anyCart,
        actions: [{ type: 'PERCENT', valueBp: 500 }, { type: 'FREE_SHIPPING' }],
      });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'DISCOUNT_RULE_UNSUPPORTED',
      details: { field: 'scope', scope: 'LINE', action: 'FREE_SHIPPING' },
    });
    expect(await prisma.discountRule.count({ where: { code: lineCode } })).toBe(0);

    const cart = await createRule({
      code: code('CART_SHIP'),
      scope: 'CART',
      actions: [{ type: 'FREE_SHIPPING' }],
    });
    const percent = await createRule({
      code: code('LINE_PERCENT'),
      scope: 'LINE',
      actions: [{ type: 'PERCENT', valueBp: 500 }],
    });

    try {
      const toLine = await as(superAdmin)
        .patch(`/api/v1/admin/pricing/discount-rules/${cart.id}`)
        .send({ scope: 'LINE', version: cart.version });
      expect(toLine.status, JSON.stringify(toLine.body)).toBe(422);
      expect(toLine.body.error.code).toBe('DISCOUNT_RULE_UNSUPPORTED');

      const gainsFreeDelivery = await as(superAdmin)
        .patch(`/api/v1/admin/pricing/discount-rules/${percent.id}`)
        .send({ actions: [{ type: 'FREE_SHIPPING' }], version: percent.version });
      expect(gainsFreeDelivery.status, JSON.stringify(gainsFreeDelivery.body)).toBe(422);
      expect(gainsFreeDelivery.body.error.details).toMatchObject({ field: 'scope' });

      const rows = await prisma.discountRule.findMany({
        where: { id: { in: [cart.id, percent.id] } },
        orderBy: { scope: 'asc' },
      });
      expect(rows.map((row) => [row.scope, JSON.parse(row.actionsJson), row.version])).toEqual([
        ['CART', [{ type: 'FREE_SHIPPING' }], cart.version],
        ['LINE', [{ type: 'PERCENT', valueBp: 500 }], percent.version],
      ]);

      // Anything else about such a rule may still change.
      const renamed = await as(superAdmin)
        .patch(`/api/v1/admin/pricing/discount-rules/${cart.id}`)
        .send({ name: 'Free delivery, renamed', version: cart.version });
      expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    } finally {
      await removeRule(cart.id);
      await removeRule(percent.id);
    }
  });
});

describe('a pricing record that could never apply is refused (A-167 sibling)', () => {
  const unique = (prefix: string) =>
    `${prefix}_${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1_000)}`;
  const MARCH = '2098-03-01T00:00:00.000Z';
  const APRIL = '2098-04-01T00:00:00.000Z';
  const FEBRUARY = '2098-02-01T00:00:00.000Z';

  function expectRefused(
    response: request.Response,
    field: 'endsAt' | 'maxQty' | 'pricePaise' | 'valuePaise' | 'valueBp' | 'minValue' | 'maxValue',
  ): void {
    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { field } });
  }

  it('refuses a discount rule or a price list whose window ends before it starts, on create and on change', async () => {
    const inverted = { startsAt: MARCH, endsAt: FEBRUARY };
    const ruleBody = {
      name: 'Window probe',
      scope: 'CART',
      conditions: {
        match: 'ALL',
        conditions: [{ field: 'cartItemCount', operator: 'GREATER_OR_EQUAL', value: 1 }],
      },
      actions: [{ type: 'PERCENT', valueBp: 500 }],
    };

    const ruleCode = unique('WINDOW');
    expectRefused(
      await as(superAdmin)
        .post('/api/v1/admin/pricing/discount-rules')
        .send({ ...ruleBody, code: ruleCode, ...inverted }),
      'endsAt',
    );
    expect(await prisma.discountRule.count({ where: { code: ruleCode } })).toBe(0);

    const listCode = unique('WINDOW');
    expectRefused(
      await as(superAdmin)
        .post('/api/v1/admin/pricing/price-lists')
        .send({ code: listCode, name: 'Window probe', ...inverted }),
      'endsAt',
    );
    expect(await prisma.priceList.count({ where: { code: listCode } })).toBe(0);

    const rule = await as(superAdmin)
      .post('/api/v1/admin/pricing/discount-rules')
      .send({ ...ruleBody, code: unique('WINDOW'), startsAt: MARCH, endsAt: APRIL });
    expect(rule.status, JSON.stringify(rule.body)).toBe(201);
    const list = await as(superAdmin)
      .post('/api/v1/admin/pricing/price-lists')
      .send({ code: unique('WINDOW'), name: 'Window probe', startsAt: MARCH, endsAt: APRIL });
    expect(list.status, JSON.stringify(list.body)).toBe(201);

    try {
      // One end moved past the other end as stored.
      const ruleUrl = `/api/v1/admin/pricing/discount-rules/${rule.body.data.id}`;
      const { version } = rule.body.data;
      expectRefused(
        await as(superAdmin).patch(ruleUrl).send({ endsAt: FEBRUARY, version }),
        'endsAt',
      );
      expectRefused(
        await as(superAdmin).patch(ruleUrl).send({ startsAt: APRIL, version }),
        'endsAt',
      );
      expectRefused(
        await as(superAdmin)
          .patch(`/api/v1/admin/pricing/price-lists/${list.body.data.id}`)
          .send({ endsAt: FEBRUARY, version: list.body.data.version }),
        'endsAt',
      );
      expect(
        await prisma.priceList.findUniqueOrThrow({ where: { id: list.body.data.id } }),
      ).toMatchObject({ endsAt: new Date(APRIL), version: list.body.data.version });

      // Both ends moved together is a window.
      const moved = await as(superAdmin)
        .patch(ruleUrl)
        .send({ startsAt: APRIL, endsAt: '2098-05-01T00:00:00.000Z', version });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect(moved.body.data.startsAt).toBe(APRIL);
    } finally {
      await as(superAdmin).delete(`/api/v1/admin/pricing/discount-rules/${rule.body.data.id}`);
      await as(superAdmin).delete(`/api/v1/admin/pricing/price-lists/${list.body.data.id}`);
    }
  });

  it('refuses a coupon change or a generated batch whose window ends before it starts', async () => {
    const coupon = await as(superAdmin)
      .post('/api/v1/admin/pricing/coupons')
      .send({
        code: unique('WINDOW'),
        name: 'Window probe',
        type: 'FIXED',
        valuePaise: 50_000,
        startsAt: MARCH,
        endsAt: APRIL,
      });
    expect(coupon.status, JSON.stringify(coupon.body)).toBe(201);

    try {
      expectRefused(
        await as(superAdmin)
          .patch(`/api/v1/admin/pricing/coupons/${coupon.body.data.id}`)
          .send({ endsAt: FEBRUARY, version: coupon.body.data.version }),
        'endsAt',
      );
      expect(
        await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.body.data.id } }),
      ).toMatchObject({ endsAt: new Date(APRIL), version: coupon.body.data.version });
    } finally {
      await as(superAdmin).delete(`/api/v1/admin/pricing/coupons/${coupon.body.data.id}`);
    }

    const prefix = unique('W').replace(/_/g, '').slice(0, 12);
    expectRefused(
      await as(superAdmin)
        .post('/api/v1/admin/pricing/coupons/bulk-generate')
        .send({
          prefix,
          count: 2,
          template: {
            name: 'Window probe',
            type: 'PERCENT',
            valueBp: 500,
            startsAt: MARCH,
            endsAt: FEBRUARY,
          },
        }),
      'endsAt',
    );
    expect(await prisma.coupon.count({ where: { code: { startsWith: prefix } } })).toBe(0);
  });

  it('refuses a price rule whose quantity band or window is empty, on create and on change', async () => {
    const ruleBody = {
      scope: 'PRODUCT',
      adjustmentType: 'FIXED_AMOUNT',
      basis: 'RUNNING_SUBTOTAL',
      valuePaise: -100,
      productId: demoProductId,
      isActive: false,
    };

    const name = unique('Band probe');
    expectRefused(
      await as(superAdmin)
        .post('/api/v1/admin/catalog/price-adjustments')
        .send({ ...ruleBody, name, minQty: 5, maxQty: 2 }),
      'maxQty',
    );
    expect(await prisma.priceAdjustment.count({ where: { name } })).toBe(0);

    const created = await as(superAdmin)
      .post('/api/v1/admin/catalog/price-adjustments')
      .send({
        ...ruleBody,
        name: unique('Band probe'),
        minQty: 2,
        maxQty: 5,
        startsAt: MARCH,
        endsAt: APRIL,
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const url = `/api/v1/admin/catalog/price-adjustments/${created.body.data.id}`;
    const { version } = created.body.data;

    try {
      expectRefused(await as(superAdmin).patch(url).send({ maxQty: 1, version }), 'maxQty');
      expectRefused(await as(superAdmin).patch(url).send({ endsAt: FEBRUARY, version }), 'endsAt');
      expect(
        await prisma.priceAdjustment.findUniqueOrThrow({ where: { id: created.body.data.id } }),
      ).toMatchObject({ maxQty: 5, endsAt: new Date(APRIL), version });

      const widened = await as(superAdmin).patch(url).send({ maxQty: 10, version });
      expect(widened.status, JSON.stringify(widened.body)).toBe(200);
      expect(widened.body.data.maxQty).toBe(10);
    } finally {
      await as(superAdmin).delete(url);
    }
  });

  it('refuses a tier price change that leaves it both a price and a discount, or neither (F6)', async () => {
    const created = await as(superAdmin)
      .post('/api/v1/admin/pricing/tier-prices')
      .send({ productId: demoProductId, minQty: 500, pricePaise: 100_000 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const url = `/api/v1/admin/pricing/tier-prices/${created.body.data.id}`;

    try {
      expectRefused(await as(superAdmin).patch(url).send({ discountBp: 500 }), 'pricePaise');
      expectRefused(await as(superAdmin).patch(url).send({ pricePaise: null }), 'pricePaise');
      expect(
        await prisma.tierPrice.findUniqueOrThrow({ where: { id: created.body.data.id } }),
      ).toMatchObject({ pricePaise: 100_000, discountBp: null });

      // Turning the price into a discount is one change of both.
      const switched = await as(superAdmin).patch(url).send({ pricePaise: null, discountBp: 500 });
      expect(switched.status, JSON.stringify(switched.body)).toBe(200);
      expect(switched.body.data).toMatchObject({ pricePaise: null, discountBp: 500 });
    } finally {
      await as(superAdmin).delete(url);
    }
  });

  it('refuses a tier price change made on a version another change has replaced (F6)', async () => {
    const created = await as(superAdmin)
      .post('/api/v1/admin/pricing/tier-prices')
      .send({ productId: demoProductId, minQty: 501, pricePaise: 100_000 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const url = `/api/v1/admin/pricing/tier-prices/${created.body.data.id}`;
    const { version } = created.body.data as { version: number };

    try {
      const first = await as(superAdmin).patch(url).send({ pricePaise: 90_000, version });
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      expect(first.body.data.version).toBe(version + 1);

      const stale = await as(superAdmin).patch(url).send({ pricePaise: 80_000, version });
      expect(stale.status, JSON.stringify(stale.body)).toBe(409);
      expect(stale.body.error).toMatchObject({
        code: 'STALE_RESOURCE',
        details: { entity: 'TierPrice', yourVersion: version, currentVersion: version + 1 },
      });
      expect(
        (await prisma.tierPrice.findUniqueOrThrow({ where: { id: created.body.data.id } }))
          .pricePaise,
      ).toBe(90_000);
    } finally {
      await as(superAdmin).delete(url);
    }
  });

  it('refuses a price rule change that leaves it without a value (F6)', async () => {
    const created = await as(superAdmin)
      .post('/api/v1/admin/catalog/price-adjustments')
      .send({
        name: unique('Value probe'),
        scope: 'PRODUCT',
        adjustmentType: 'FIXED_AMOUNT',
        basis: 'RUNNING_SUBTOTAL',
        valuePaise: -100,
        productId: demoProductId,
        isActive: false,
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const url = `/api/v1/admin/catalog/price-adjustments/${created.body.data.id}`;
    const { version } = created.body.data;

    try {
      expectRefused(
        await as(superAdmin).patch(url).send({ valuePaise: null, version }),
        'valuePaise',
      );
      expect(
        await prisma.priceAdjustment.findUniqueOrThrow({ where: { id: created.body.data.id } }),
      ).toMatchObject({ valuePaise: -100, valueBp: null, version });
    } finally {
      await as(superAdmin).delete(url);
    }
  });

  it('refuses a coupon change or a generated batch that leaves a coupon without its value (A-275 class)', async () => {
    const coupons = `/api/v1/admin/pricing/coupons`;
    const percent = await as(superAdmin)
      .post(coupons)
      .send({ code: unique('VALUE'), name: 'Value probe', type: 'PERCENT', valueBp: 500 });
    expect(percent.status, JSON.stringify(percent.body)).toBe(201);
    const fixed = await as(superAdmin)
      .post(coupons)
      .send({ code: unique('VALUE'), name: 'Value probe', type: 'FIXED', valuePaise: 50_000 });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(201);

    try {
      expectRefused(
        await as(superAdmin)
          .patch(`${coupons}/${percent.body.data.id}`)
          .send({ valueBp: null, version: percent.body.data.version }),
        'valueBp',
      );
      expectRefused(
        await as(superAdmin)
          .patch(`${coupons}/${fixed.body.data.id}`)
          .send({ valuePaise: null, version: fixed.body.data.version }),
        'valuePaise',
      );
      expect(
        await prisma.coupon.findUniqueOrThrow({ where: { id: percent.body.data.id } }),
      ).toMatchObject({ valueBp: 500, version: percent.body.data.version });
      expect(
        await prisma.coupon.findUniqueOrThrow({ where: { id: fixed.body.data.id } }),
      ).toMatchObject({ valuePaise: 50_000, version: fixed.body.data.version });

      // A change that gives it another value stands.
      const changed = await as(superAdmin)
        .patch(`${coupons}/${percent.body.data.id}`)
        .send({ valueBp: 750, version: percent.body.data.version });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      expect(changed.body.data.valueBp).toBe(750);
    } finally {
      await as(superAdmin).delete(`${coupons}/${percent.body.data.id}`);
      await as(superAdmin).delete(`${coupons}/${fixed.body.data.id}`);
    }

    const prefix = unique('V').replace(/_/g, '').slice(0, 12);
    expectRefused(
      await as(superAdmin)
        .post(`${coupons}/bulk-generate`)
        .send({ prefix, count: 2, template: { name: 'Value probe', type: 'PERCENT' } }),
      'valueBp',
    );
    expect(await prisma.coupon.count({ where: { code: { startsWith: prefix } } })).toBe(0);
  });

  it('refuses a shipping rate change whose band would end below its start (A-275 class)', async () => {
    const zone = await prisma.shippingZone.findFirstOrThrow({ where: { deletedAt: null } });
    const created = await as(superAdmin).post('/api/v1/admin/pricing/shipping-rates').send({
      zoneId: zone.id,
      method: 'STANDARD',
      name: 'Band probe',
      conditionType: 'PRICE',
      minValue: 100_000,
      maxValue: 500_000,
      basePaise: 10_000,
      isActive: false,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const url = `/api/v1/admin/pricing/shipping-rates/${created.body.data.id}`;
    const { version } = created.body.data;

    try {
      // One bound moved past the other as stored, and both sent reversed.
      expectRefused(
        await as(superAdmin).patch(url).send({ minValue: 600_000, version }),
        'minValue',
      );
      expectRefused(
        await as(superAdmin).patch(url).send({ maxValue: 50_000, version }),
        'maxValue',
      );
      expectRefused(
        await as(superAdmin).patch(url).send({ minValue: 600_000, maxValue: 50_000, version }),
        'maxValue',
      );
      expect(
        await prisma.shippingRate.findUniqueOrThrow({ where: { id: created.body.data.id } }),
      ).toMatchObject({ minValue: 100_000, maxValue: 500_000, version });

      const widened = await as(superAdmin).patch(url).send({ maxValue: 900_000, version });
      expect(widened.status, JSON.stringify(widened.body)).toBe(200);
      expect(widened.body.data.maxValue).toBe(900_000);
    } finally {
      await as(superAdmin).delete(url);
    }
  });
});

describe('automatic coupons (F1)', () => {
  interface Quote {
    subtotalPaise: number;
    discountPaise: number;
    grandTotalPaise: number;
    appliedCouponCode?: string;
    appliedCouponAutomatic?: boolean;
    appliedRuleIds: string[];
    lines: { components: { sourceId?: string; amountPaise: number }[] }[];
  }

  let sequence = 0;
  const code = (prefix: string) => `${prefix}${Date.now().toString(36).toUpperCase()}${++sequence}`;

  async function quote(couponCode?: string): Promise<Quote> {
    const response = await request(app)
      .post('/api/v1/pricing/quote')
      .send({ items: [{ slug: demoSlug, qty: 1 }], pincode: '400001', couponCode });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.data as Quote;
  }

  async function coupon(body: Record<string, unknown>): Promise<{ id: string; code: string }> {
    const created = await as(superAdmin)
      .post('/api/v1/admin/pricing/coupons')
      .send({ name: 'F1 probe', isStackable: true, ...body });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.data as { id: string; code: string };
  }

  const takenBy = (breakdown: Quote, id: string) =>
    breakdown.lines
      .flatMap((row) => row.components)
      .filter((part) => part.sourceId === id)
      .reduce((total, part) => total - part.amountPaise, 0);

  const remove = (id: string) => as(superAdmin).delete(`/api/v1/admin/pricing/coupons/${id}`);

  it('takes 10 % off a quote with no code, gives way to a code entered, and stops once used up', async () => {
    const plain = await quote();
    expect(plain.appliedCouponCode).toBeUndefined();

    const auto = await coupon({
      code: code('AUTOTEN'),
      type: 'PERCENT',
      valueBp: 1000,
      isAutoApply: true,
    });
    const typed = await coupon({ code: code('TYPED'), type: 'FIXED', valuePaise: 10_000 });

    try {
      const discounted = await quote();
      expect(discounted.appliedCouponCode).toBe(auto.code);
      expect(discounted.appliedCouponAutomatic).toBe(true);
      expect(discounted.appliedRuleIds).toContain(auto.id);
      const eligible = plain.subtotalPaise - plain.discountPaise;
      expect(eligible).toBeGreaterThan(0);
      expect(takenBy(discounted, auto.id)).toBe(Math.round(eligible / 10));
      expect(discounted.grandTotalPaise).toBeLessThan(plain.grandTotalPaise);

      // A code the shopper enters takes its place.
      const entered = await quote(typed.code);
      expect(entered.appliedCouponCode).toBe(typed.code);
      expect(entered.appliedCouponAutomatic).toBeUndefined();
      expect(takenBy(entered, auto.id)).toBe(0);

      // Used up, it is no longer offered.
      await prisma.coupon.update({ where: { id: auto.id }, data: { usageLimit: 1, usedCount: 1 } });
      const usedUp = await quote();
      expect(usedUp.appliedCouponCode).toBeUndefined();
      expect(usedUp.grandTotalPaise).toBe(plain.grandTotalPaise);
    } finally {
      await remove(auto.id);
      await remove(typed.id);
    }
  });

  it('applies the automatic coupon that charges least, and the simulator says which', async () => {
    const plain = await quote();
    const eligible = plain.subtotalPaise - plain.discountPaise;
    // Created first, so it would win a tie: it must lose on what it saves.
    const smaller = await coupon({
      code: code('AUTOSMALL'),
      type: 'PERCENT',
      valueBp: 500,
      isAutoApply: true,
    });
    const larger = await coupon({
      code: code('AUTOLARGE'),
      type: 'FIXED',
      valuePaise: Math.round(eligible / 10),
      isAutoApply: true,
    });

    try {
      const best = await quote();
      expect(best.appliedCouponCode).toBe(larger.code);
      expect(takenBy(best, larger.id)).toBe(Math.round(eligible / 10));
      expect(takenBy(best, smaller.id)).toBe(0);

      const simulated = await as(superAdmin)
        .post('/api/v1/admin/pricing/simulate')
        .send({ items: [{ slug: demoSlug, qty: 1 }], pincode: '400001', includeTrace: true });
      expect(simulated.status, JSON.stringify(simulated.body)).toBe(200);
      expect(simulated.body.data.breakdown.appliedCouponCode).toBe(larger.code);
      expect(simulated.body.data.trace).toContainEqual(
        expect.objectContaining({
          step: 'coupon',
          ruleId: smaller.id,
          matched: false,
          reason: 'another automatic coupon saves more',
        }),
      );
    } finally {
      await remove(smaller.id);
      await remove(larger.id);
    }
  });
});

describe('pricing rows name their product (UX-71, BC-62)', () => {
  interface Labelled {
    productId: string | null;
    variantId: string | null;
    productName: string | null;
    productSku: string | null;
    variantSku: string | null;
  }

  const KABIR = { productName: 'Kabir 3-Seater Fabric Sofa', productSku: 'CW-SOF-KABIR' };
  const KING = {
    productName: 'Ortho-Zen Pocket Spring Mattress',
    productSku: 'CW-MAT-ORTHOZEN',
    variantSku: 'CW-MAT-ORTHOZEN-KIN',
  };

  it('price-list items carry their product name and SKU, a variant row its SKU and its product', async () => {
    const king = await prisma.productVariant.findFirstOrThrow({ where: { sku: KING.variantSku } });
    const list = await as(superAdmin)
      .post('/api/v1/admin/pricing/price-lists')
      .send({
        code: `UX71_${Date.now().toString(36).toUpperCase()}`,
        name: 'UX-71',
        isActive: false,
      });
    expect(list.status, JSON.stringify(list.body)).toBe(201);

    try {
      const saved = await as(superAdmin)
        .put(`/api/v1/admin/pricing/price-lists/${list.body.data.id}/items`)
        .send({
          items: [
            { productId: demoProductId, minQty: 1, pricePaise: 4_000_000 },
            { variantId: king.id, minQty: 2, pricePaise: 3_000_000 },
          ],
        });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);

      const items = await as(superAdmin).get(
        `/api/v1/admin/pricing/price-lists/${list.body.data.id}/items`,
      );
      expect(items.status).toBe(200);
      const rows = items.body.data as Labelled[];
      expect(rows.find((row) => row.productId === demoProductId)).toMatchObject({
        ...KABIR,
        variantSku: null,
      });
      expect(rows.find((row) => row.variantId === king.id)).toMatchObject({
        productId: null,
        ...KING,
      });
    } finally {
      await as(superAdmin).delete(`/api/v1/admin/pricing/price-lists/${list.body.data.id}`);
    }
  });

  it('tier prices and price rules carry the product name and SKU beside its id', async () => {
    const tiers = await as(superAdmin).get(
      `/api/v1/admin/pricing/tier-prices?productId=${demoProductId}`,
    );
    expect(tiers.status).toBe(200);
    expect(tiers.body.data.length).toBeGreaterThan(0);
    for (const row of tiers.body.data as Labelled[]) {
      expect(row).toMatchObject({ productId: demoProductId, ...KABIR, variantSku: null });
    }

    const rules = await as(superAdmin).get(
      `/api/v1/admin/catalog/price-adjustments?productId=${demoProductId}`,
    );
    expect(rules.status).toBe(200);
    expect(rules.body.data.length).toBeGreaterThan(0);
    for (const row of rules.body.data as Labelled[]) expect(row).toMatchObject(KABIR);

    const variantRules = await as(superAdmin).get(
      '/api/v1/admin/catalog/price-adjustments?scope=VARIANT',
    );
    expect(
      (variantRules.body.data as Labelled[]).find((row) => row.variantSku === KING.variantSku),
    ).toMatchObject(KING);

    // A rule about a category names no product.
    const categoryRules = await as(superAdmin).get(
      '/api/v1/admin/catalog/price-adjustments?scope=CATEGORY',
    );
    expect(categoryRules.body.data.length).toBeGreaterThan(0);
    for (const row of categoryRules.body.data as Labelled[]) {
      expect(row).toMatchObject({ productName: null, productSku: null, variantSku: null });
    }
  });

  it('lists discount rules by status, scope, action, active window and text, paged and sorted', async () => {
    const tag = `UX71_${Date.now().toString(36).toUpperCase()}`;
    const DAY = 86_400_000;
    const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString();
    const always = {
      match: 'ALL',
      conditions: [{ field: 'cartItemCount', operator: 'GREATER_OR_EQUAL', value: 1 }],
    };
    const rules: Record<string, Record<string, unknown>> = {
      ACTIVE_CART: { scope: 'CART', actions: [{ type: 'PERCENT', valueBp: 500 }] },
      ACTIVE_LINE: { scope: 'LINE', actions: [{ type: 'FIXED', valuePaise: 1_000 }] },
      SCHEDULED: {
        scope: 'CART',
        actions: [{ type: 'FREE_SHIPPING' }],
        startsAt: day(10),
        endsAt: day(20),
      },
      ENDED: {
        scope: 'CART',
        actions: [{ type: 'FIXED', valuePaise: 2_000 }],
        startsAt: day(-20),
        endsAt: day(-10),
      },
      OFF: { scope: 'LINE', actions: [{ type: 'PERCENT', valueBp: 100 }], isActive: false },
      USED_UP: { scope: 'CART', actions: [{ type: 'FIXED', valuePaise: 3_000 }], usageLimit: 1 },
    };
    const ids: Record<string, string> = {};
    for (const [key, body] of Object.entries(rules)) {
      const created = await as(superAdmin)
        .post('/api/v1/admin/pricing/discount-rules')
        .send({ code: `${tag}_${key}`, name: `${tag} ${key}`, conditions: always, ...body });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      ids[key] = created.body.data.id as string;
    }
    // Its one use was taken (by an order, in a release that counts them).
    await prisma.discountRule.update({ where: { id: ids.USED_UP }, data: { usedCount: 1 } });

    const list = async (query: string) => {
      const response = await as(superAdmin).get(
        `/api/v1/admin/pricing/discount-rules?q=${tag}&${query}`,
      );
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response;
    };
    const keysOf = async (query: string) =>
      ((await list(query)).body.data as { code: string }[])
        .map((row) => row.code.slice(tag.length + 1))
        .sort();

    try {
      // G1: the six rules are there to filter.
      expect(await keysOf('limit=100')).toEqual(Object.keys(rules).sort());

      expect(await keysOf('status=ACTIVE')).toEqual(['ACTIVE_CART', 'ACTIVE_LINE']);
      expect(await keysOf('status=SCHEDULED')).toEqual(['SCHEDULED']);
      expect(await keysOf('status=ENDED')).toEqual(['ENDED']);
      expect(await keysOf('status=OFF')).toEqual(['OFF']);
      expect(await keysOf('status=USED_UP')).toEqual(['USED_UP']);
      expect(await keysOf('scope=LINE')).toEqual(['ACTIVE_LINE', 'OFF']);
      expect(await keysOf('action=FREE_SHIPPING')).toEqual(['SCHEDULED']);
      expect(await keysOf('action=FIXED&scope=CART')).toEqual(['ENDED', 'USED_UP']);
      // Rules whose window overlaps the range (a rule with no window always does).
      expect(await keysOf(`activeFrom=${day(-15)}&activeTo=${day(-12)}&scope=CART`)).toEqual([
        'ACTIVE_CART',
        'ENDED',
        'USED_UP',
      ]);
      expect(await keysOf(`activeFrom=${day(12)}&action=FREE_SHIPPING`)).toEqual(['SCHEDULED']);

      const page = await list('sort=code&order=desc&limit=2&page=2');
      expect((page.body.data as { code: string }[]).map((row) => row.code)).toEqual([
        `${tag}_OFF`,
        `${tag}_ENDED`,
      ]);
      expect(page.body.meta).toEqual({
        page: 2,
        limit: 2,
        total: 6,
        totalPages: 3,
        hasNext: true,
      });

      for (const query of [
        'status=SOMETIMES',
        'action=BOGOF',
        'sort=bogus',
        'activeFrom=2027-02-30',
      ]) {
        const refused = await as(superAdmin).get(`/api/v1/admin/pricing/discount-rules?${query}`);
        expect(refused.status, query).toBe(422);
      }
    } finally {
      for (const id of Object.values(ids)) {
        await as(superAdmin).delete(`/api/v1/admin/pricing/discount-rules/${id}`);
      }
    }
  });
});

describe("price-list items saved at the same moment (S3, b732497's class)", () => {
  it('lands the items of two price lists saved at once, neither refused 409 WRITE_CONFLICT', async () => {
    const stamp = Date.now().toString(36).toUpperCase();
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const list = await as(superAdmin)
        .post('/api/v1/admin/pricing/price-lists')
        .send({ code: `RACE${n}_${stamp}`, name: `Race ${n}`, isActive: false });
      expect(list.status, JSON.stringify(list.body)).toBe(201);
      ids.push(list.body.data.id as string);
    }
    const [first, second] = [...ids].sort() as [string, string];

    try {
      // Two new lists, nothing between them in the items' index: a transaction of the test's own
      // holds the gap both saves write into, so each reaches its first item and waits there; it
      // lets go once both wait, or 3 s after the first does (performance_schema is live), and the
      // two saves meet - two staff saving two lists at the worst moment.
      let seen = 0;
      let both: Promise<request.Response[]> | undefined;
      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM PriceListItem WHERE priceListId = ${`${second}z`} FOR UPDATE`;
          both = Promise.all(
            [first, second].map((id) =>
              as(superAdmin)
                .put(`/api/v1/admin/pricing/price-lists/${id}/items`)
                .send({ items: [{ productId: demoProductId, minQty: 1, pricePaise: 4_000_000 }] })
                .then((answer) => answer),
            ),
          );
          let firstAt = -1;
          for (let poll = 0; poll < 150 && seen < 2; poll += 1) {
            if (firstAt >= 0 && poll - firstAt >= 30) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
            const [row] = await tx.$queryRaw<{ n: bigint }[]>`
              SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w
              JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
              WHERE l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = 'PriceListItem'`;
            const waiting = Number(row?.n ?? 0);
            if (waiting > 0 && firstAt < 0) firstAt = poll;
            seen = Math.max(seen, waiting);
          }
        },
        { timeout: 30_000 },
      );
      const answers = await both!;

      expect(seen).toBeGreaterThanOrEqual(1);
      expect(
        answers.map((answer) => answer.status),
        JSON.stringify(answers.map((answer) => answer.body)),
      ).toEqual([200, 200]);
      expect(await prisma.priceListItem.count({ where: { priceListId: { in: ids } } })).toBe(2);
    } finally {
      for (const id of ids) await as(superAdmin).delete(`/api/v1/admin/pricing/price-lists/${id}`);
    }
  });
});

describe('public settings after a settings write (A-146)', () => {
  const THRESHOLD = 'pricing.free_shipping_threshold_paise';
  const publicSettings = async (group?: string) => {
    const response = await request(app)
      .get('/api/v1/settings/public')
      .query(group ? { group } : {});
    expect(response.status).toBe(200);
    return response.body.data as Record<string, unknown>;
  };
  const settingsEvents = (aggregateId: string) =>
    prisma.outboxEvent.findMany({
      where: { topic: 'settings.changed', aggregateId },
      orderBy: { createdAt: 'desc' },
    });

  afterEach(async () => {
    vi.restoreAllMocks();
    startOutboxDelivery();
    await outbox.settled();
  });

  it('shows a new free-delivery threshold in GET /settings/public at once', async () => {
    // Read, and so cached, before the change: the storefront reads this map.
    expect((await publicSettings())[THRESHOLD]).toBe(5_000_000);

    try {
      const saved = await as(superAdmin)
        .put('/api/v1/admin/pricing/settings')
        .send({ freeShippingThresholdPaise: 7_500_000 });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);

      expect((await publicSettings())[THRESHOLD]).toBe(7_500_000);
    } finally {
      await as(superAdmin)
        .put('/api/v1/admin/pricing/settings')
        .send({ freeShippingThresholdPaise: 5_000_000 });
    }
  });

  it('commits the cache drop and the storefront revalidation with the write, for the drain to deliver', async () => {
    const revalidate = vi.spyOn(storefrontRevalidator, 'request');
    const stale = await publicSettings();
    expect(stale[THRESHOLD]).toBe(5_000_000);

    // A process that dies right after its commit delivers nothing, and another process may still
    // hold the map it cached before the write.
    outbox.setDeliverer(null);
    try {
      const saved = await as(superAdmin)
        .put('/api/v1/admin/pricing/settings')
        .send({ freeShippingThresholdPaise: 6_000_000 });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);

      const [event] = await settingsEvents('pricing');
      expect(event).toMatchObject({ status: 'PENDING', aggregateType: 'AppSetting' });
      expect(JSON.parse(event!.payloadJson)).toEqual({ keys: [THRESHOLD] });

      await cache.set('settings:public:all', stale, 60);
      expect((await publicSettings())[THRESHOLD]).toBe(5_000_000);
      revalidate.mockClear();

      const run = await deliver({ owner: 'worker', ids: [event!.id], includeWorkerOnly: true });

      expect(run.delivered).toBe(1);
      expect((await publicSettings())[THRESHOLD]).toBe(6_000_000);
      expect(revalidate).toHaveBeenCalledWith(expect.arrayContaining(['settings']));
    } finally {
      startOutboxDelivery();
      await as(superAdmin)
        .put('/api/v1/admin/pricing/settings')
        .send({ freeShippingThresholdPaise: 5_000_000 });
    }
  });

  it('tells the storefront when the payment settings change, through the same outbox row', async () => {
    const revalidate = vi.spyOn(storefrontRevalidator, 'request');
    const read = await as(superAdmin).get('/api/v1/admin/payments/settings');
    expect(read.status).toBe(200);
    const original = read.body.data.codFeePaise as number;
    const next = original + 1_500;
    expect((await publicSettings('payment'))['payment.cod.fee_paise']).toBe(original);

    try {
      const saved = await as(superAdmin)
        .put('/api/v1/admin/payments/settings')
        .send({ codFeePaise: next });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      await outbox.settled();

      const [event] = await settingsEvents('payment');
      expect(event).toMatchObject({ status: 'DONE' });
      expect(JSON.parse(event!.payloadJson)).toEqual({ keys: ['payment.cod.fee_paise'] });
      expect(revalidate).toHaveBeenCalledWith(expect.arrayContaining(['settings']));
      expect((await publicSettings('payment'))['payment.cod.fee_paise']).toBe(next);
    } finally {
      await as(superAdmin).put('/api/v1/admin/payments/settings').send({ codFeePaise: original });
    }
  });

  it('leaves no AppSetting writer outside the one settings service', () => {
    const src = path.join(__dirname, '..', 'src');
    const files = (readdirSync(src, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts'))
      .map((file) => file.split(path.sep).join('/'));
    const writing = (pattern: RegExp) =>
      files.filter((file) => pattern.test(readFileSync(path.join(src, file), 'utf8'))).sort();

    // G1: the scan read the code base, not an empty directory.
    expect(files.length).toBeGreaterThan(100);
    expect(
      writing(/appSetting\.(upsert|update|updateMany|create|createMany|delete|deleteMany)\(/),
    ).toEqual(['repositories/setting.repository.ts']);
    expect(writing(/settingRepository\.(upsertMany|removeMany)\(/)).toEqual([
      'services/setting.service.ts',
    ]);
  });
});
