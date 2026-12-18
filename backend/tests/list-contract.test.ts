import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import openapiDebt from '../../docs/openapi-debt.json';
import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { buildOpenApiDocument } from '../src/docs/openapi';
import { VALIDATES } from '../src/middleware/validate';
import { passwordService } from '../src/modules/auth/password.service';

import { superAdminClient, type AdminClient } from './helpers/adminClient';
import { routeChains } from './helpers/routes';

/**
 * H2 (A-106, A-115) - R5 over the route inventory. Every GET list orders through its own allowlist
 * of sort keys (an unknown key is 422 VALIDATION_ERROR with `details { field: 'sort', allowed }`,
 * whichever layer holds the allowlist), honours `order`, pages (`page`, `limit` at most 100) and
 * answers `meta { page, limit, total, totalPages, hasNext }` by the one rule of
 * `buildPaginationMeta`. A GET that answers an unpaged array is BOUNDED, each with the reason it
 * cannot grow; the storefront's listing family names its direction in `sort` (PRICE_ASC,
 * PRICE_DESC) and takes no `order`.
 */

const API = '/api/v1';
const app = createApp();

type Who = 'admin' | 'customer' | 'public';

interface PagedList {
  who: Who;
  /** The route's path parameters, read from the seeded data. */
  params?: () => Promise<Record<string, string>>;
}

let admin: AdminClient;
let adminBearer = '';
let customerBearer = '';

const firstId = async (find: () => Promise<{ id: string } | null>, what: string) => {
  const row = await find();
  if (!row) throw new Error(`the seed has no ${what}`);
  return row.id;
};

/** Every paged list, with who may read it and its path parameters. */
const PAGED: Record<string, PagedList> = {
  '/catalog/attributes': { who: 'public' },
  '/catalog/collections': { who: 'public' },
  '/content/faqs': { who: 'public' },
  '/content/faq-categories': { who: 'public' },
  '/content/testimonials': { who: 'public' },
  '/content/stores': { who: 'public' },
  '/me/orders': { who: 'customer' },
  '/auth/sessions': { who: 'customer' },
  '/admin/auth/sessions': { who: 'admin' },
  '/admin/users': { who: 'admin' },
  '/admin/users/{id}/sign-in-throttles': {
    who: 'admin',
    params: async () => ({ id: admin.id }),
  },
  '/admin/roles': { who: 'admin' },
  '/admin/audit-logs': { who: 'admin' },
  '/admin/media': { who: 'admin' },
  '/admin/catalog/categories': { who: 'admin' },
  '/admin/catalog/categories/{id}/products': {
    who: 'admin',
    params: async () => ({
      id: await firstId(
        () => prisma.category.findFirst({ where: { products: { some: {} } } }),
        'category with products',
      ),
    }),
  },
  '/admin/catalog/attribute-groups': { who: 'admin' },
  '/admin/catalog/attributes': { who: 'admin' },
  '/admin/catalog/brands': { who: 'admin' },
  '/admin/catalog/tax-classes': { who: 'admin' },
  '/admin/catalog/products': { who: 'admin' },
  '/admin/catalog/products/{id}/variants': {
    who: 'admin',
    params: async () => ({
      id: await firstId(
        () =>
          prisma.product.findFirst({
            where: { deletedAt: null, variants: { some: { deletedAt: null } } },
          }),
        'product with variants',
      ),
    }),
  },
  '/admin/catalog/inventory/low-stock': { who: 'admin' },
  '/admin/catalog/variants/{id}/inventory': {
    who: 'admin',
    params: async () => ({
      id: await firstId(
        () => prisma.productVariant.findFirst({ where: { ledger: { some: {} } } }),
        'variant with stock moves',
      ),
    }),
  },
  '/admin/catalog/collections': { who: 'admin' },
  '/admin/catalog/collections/{id}/products': {
    who: 'admin',
    params: async () => ({
      id: await firstId(
        () => prisma.collection.findFirst({ where: { products: { some: {} } } }),
        'collection with products',
      ),
    }),
  },
  '/admin/catalog/price-adjustments': { who: 'admin' },
  '/admin/catalog/import/jobs': { who: 'admin' },
  '/admin/pricing/customer-groups': { who: 'admin' },
  '/admin/pricing/customer-groups/{id}/members': {
    who: 'admin',
    params: async () => ({
      id: await firstId(
        () => prisma.customerGroup.findFirst({ where: { code: 'TRADE' } }),
        'TRADE customer group',
      ),
    }),
  },
  '/admin/pricing/price-lists': { who: 'admin' },
  '/admin/pricing/tier-prices': { who: 'admin' },
  '/admin/pricing/coupons': { who: 'admin' },
  '/admin/pricing/coupons/{id}/redemptions': {
    who: 'admin',
    params: async () => ({
      id: await firstId(() => prisma.coupon.findFirst({ where: { deletedAt: null } }), 'coupon'),
    }),
  },
  '/admin/pricing/discount-rules': { who: 'admin' },
  '/admin/pricing/shipping-zones': { who: 'admin' },
  '/admin/pricing/shipping-rates': { who: 'admin' },
  '/admin/pricing/shipping-pincodes': { who: 'admin' },
  '/admin/pricing/shipping-pincode-ranges': { who: 'admin' },
  '/admin/search/synonyms': { who: 'admin' },
  '/admin/carts': { who: 'admin' },
  '/admin/orders': { who: 'admin' },
  '/admin/payments/split-rules': { who: 'admin' },
  '/admin/payments/split-accounts': { who: 'admin' },
  '/admin/webhooks': { who: 'admin' },
  '/admin/shipments': { who: 'admin' },
  '/admin/ndr': { who: 'admin' },
  '/admin/returns': { who: 'admin' },
  '/admin/notifications/logs': { who: 'admin' },
  '/admin/cms/pages': { who: 'admin' },
  '/admin/cms/banners': { who: 'admin' },
  '/admin/cms/announcements': { who: 'admin' },
  '/admin/cms/faq-categories': { who: 'admin' },
  '/admin/cms/faqs': { who: 'admin' },
  '/admin/cms/help/articles': { who: 'admin' },
  '/admin/cms/testimonials': { who: 'admin' },
  '/admin/cms/stores': { who: 'admin' },
  '/admin/enquiries': { who: 'admin' },
  '/admin/customers': { who: 'admin' },
  ...Object.fromEntries(
    ['status-history', 'addresses', 'groups', 'wishlists', 'sign-in-throttles'].map((records) => [
      `/admin/customers/{id}/${records}`,
      {
        who: 'admin' as const,
        params: async () => ({
          id: await firstId(
            () => prisma.customer.findFirst({ where: { addresses: { some: {} } } }),
            'customer with addresses',
          ),
        }),
      },
    ]),
  ),
  '/admin/jobs': { who: 'admin' },
};

/** The storefront's listing family: `sort` names its direction, so it takes no `order`. */
const LISTINGS: Record<string, { data: (body: Record<string, unknown>) => unknown[] }> = {
  '/catalog/products': { data: (body) => (body.data as { items: unknown[] }).items },
  '/catalog/new-arrivals': { data: (body) => body.data as unknown[] },
  '/catalog/best-sellers': { data: (body) => body.data as unknown[] },
  '/catalog/deals': { data: (body) => body.data as unknown[] },
  '/catalog/featured': { data: (body) => body.data as unknown[] },
};

/** GETs that take the listing's query whole but answer something other than a list. */
const NOT_LISTS: Record<string, string> = {
  '/catalog/filters': "the facets of one listing query: it takes that query's filters",
  '/catalog/categories/{slug}/landing': "a category's landing: header, children, a strip",
  '/catalog/collections/{slug}': 'one collection and its listing (`data.products`, R5 `meta`)',
  '/search': 'the search answer: its products are a listing (`products.pagination`)',
};

/** Unpaged arrays, each with the reason it cannot grow without bound. */
const BOUNDED: Record<string, string> = {
  '/catalog/categories/tree': 'the whole category tree is one answer',
  '/admin/catalog/categories/tree': 'the whole category tree is one answer',
  '/admin/media-folders': 'the whole folder tree is one answer',
  '/admin/cms/help/categories': 'the whole help-centre tree is one answer',
  '/catalog/products/{slug}/related': 'at most `limit` cards about one product',
  '/search/suggest': 'at most `limit` suggestions',
  '/me/recently-viewed': 'at most `limit` products',
  '/wishlists': 'a customer keeps at most WISHLIST_MAX_LISTS lists',
  '/me/addresses': 'an address book holds a capped number of addresses (ADDRESS_LIMIT_REACHED)',
  '/me/orders/{orderNumber}/timeline': "one order's events",
  '/me/orders/{orderNumber}/shipments': "one order's parcels",
  '/me/orders/{orderNumber}/returns': "one order's returns",
  '/me/orders/{orderNumber}/documents': "one order's documents",
  '/admin/orders/{orderNumber}/documents': "one order's documents",
  '/admin/orders/{orderNumber}/serviceability': "the couriers that can carry one order's parcel",
  '/admin/products/{productId}/media': "one product's gallery",
  '/admin/catalog/categories/{id}/attributes/resolved': "one category's attributes",
  '/admin/pricing/price-lists/{id}/items':
    'the whole item set a PUT replaces, at most 2,000 (the PUT refuses more)',
  '/content/banners':
    'the live banners of the one placement asked for, as many as staff switch on for it (nothing caps them: the Part H sweep found the "at most 60" this said untrue)',
  '/admin/cms/block-types': 'the block registry, fixed in code',
  '/admin/cms/pages/{id}/revisions':
    'the newest CMS_MAX_REVISIONS (30) of one page, and its live and scheduled ones (D3)',
  '/admin/notifications/templates': 'one template per notification event and channel',
  '/admin/navigation': 'the seeded menus: no route creates one',
  '/admin/enquiries/assignees': 'the staff who may work enquiries',
  '/admin/search/jobs':
    'the 10 latest index jobs (GET /admin/jobs pages every one queued since A-132)',
  // The Part H sweep (class 7): undocumented, so the register did not see them.
  '/admin/catalog/categories/{id}/attributes': 'the attributes attached to one category',
  '/admin/catalog/categories/{id}/redirects': "one category's past slugs, one per rename",
  '/admin/catalog/products/{id}/redirects': "one product's past slugs, one per rename",
  '/admin/catalog/products/{id}/publish-blockers': "the publish gate's rules one product fails",
  '/admin/catalog/price-adjustments/conflicts':
    'the active price rules that clash, each in one set: no more sets than active rules (A-320: its read is unbounded until Phase 6)',
};

/**
 * The Part H sweep (class 7): GETs OpenAPI does not document yet (`docs/openapi-debt.json`) and so
 * cannot tell the register about, that answer one record rather than a list. Every other
 * undocumented GET must be classified above like a documented one.
 */
const UNDOCUMENTED_RECORDS: Record<string, string> = {
  '/admin/catalog/attributes/{id}': 'one attribute',
  '/admin/catalog/categories/{id}/delete-impact': 'what deleting one category would touch',
  '/admin/catalog/collections/{id}': 'one collection',
  '/admin/catalog/import/jobs/{id}': 'one import job',
  '/admin/catalog/import/templates/{entity}': "one entity's CSV header row",
  '/admin/catalog/products/{id}': 'one product',
  '/admin/catalog/variants/{id}/inventory/snapshot': "one variant's stock",
  '/admin/customers/{id}/cart': "one customer's live cart, or null",
  '/admin/media/gc': 'the garbage report (A-299)',
  '/admin/pricing/coupons/{id}': 'one coupon',
};

const chains = routeChains(app);
const openapi = buildOpenApiDocument() as unknown as {
  paths: Record<string, { get?: { responses?: Record<string, unknown> } }>;
};

/** Does the route's query take `page`? Its own validator, asked directly. */
function takesPage(route: string): boolean {
  const validator = (chains.get(`GET ${API}${route}`) ?? []).find((handler) => {
    const validates = (handler as Record<string, unknown> | undefined)?.[VALIDATES];
    return Array.isArray(validates) && validates.includes('query');
  }) as ((req: unknown, res: unknown, next: (error?: unknown) => void) => void) | undefined;
  if (!validator) return false;

  let refusal: { details?: unknown } | undefined;
  validator({ query: { page: '0' }, params: {}, body: {}, headers: {} }, {}, (error) => {
    refusal = error as { details?: unknown } | undefined;
  });
  const details = refusal?.details;
  return (
    Array.isArray(details) &&
    details.some(
      (issue: { location?: string; path?: string }) =>
        issue.location === 'query' && issue.path === 'page',
    )
  );
}

/** Does OpenAPI document the route's `data` as an array? */
function documentsArray(route: string): boolean {
  const ok = openapi.paths[`${API}${route}`]?.get?.responses?.['200'] as
    | { content?: Record<string, { schema?: { properties?: { data?: { type?: string } } } }> }
    | undefined;
  return ok?.content?.['application/json']?.schema?.properties?.data?.type === 'array';
}

const inventory = [...chains.keys()]
  .filter((route) => route.startsWith(`GET ${API}/`))
  .map((route) => route.slice(`GET ${API}`.length));

function call(path: string, who: Who): request.Test {
  const test = request(app).get(`${API}${path}`);
  if (who === 'admin') return test.set('Authorization', adminBearer);
  if (who === 'customer') return test.set('Authorization', customerBearer);
  return test;
}

async function pathOf(route: string, list: PagedList): Promise<string> {
  const params = (await list.params?.()) ?? {};
  return route.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = params[name];
    if (!value) throw new Error(`${route} needs {${name}}`);
    return value;
  });
}

/** An ISO instant or a number: a value whose order JavaScript reads as MySQL does. */
function comparable(value: unknown): number | null {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) return Date.parse(value);
  return null;
}

beforeAll(async () => {
  admin = await superAdminClient('list-contract@clearwood.test');
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email: 'list-contract@clearwood.test', password: 'Sheesham-Teak-2031' });
  adminBearer = `Bearer ${login.body.data.tokens.accessToken as string}`;

  const registered = await request(app).post(`${API}/auth/register`).send({
    name: 'List Reader',
    email: 'list-reader@clearwood.test',
    password: 'Sheesham-Teak-2031',
  });
  expect(registered.status, JSON.stringify(registered.body)).toBe(201);
  customerBearer = `Bearer ${registered.body.data.tokens.accessToken as string}`;

  // A group with members to page through: the seed adds none.
  const group = await prisma.customerGroup.findFirstOrThrow({ where: { code: 'TRADE' } });
  const customers = await prisma.customer.findMany({ take: 3, orderBy: { createdAt: 'asc' } });
  const added = await admin.post(`/pricing/customer-groups/${group.id}/members`, {
    customerIds: customers.map((customer) => customer.id),
  });
  expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);
}, 60_000);

describe('the register of GET lists (A-115)', () => {
  it('classifies every GET that pages or answers an array', () => {
    const lists = inventory.filter((route) => takesPage(route) || documentsArray(route));
    // G1: the inventory is the real one, not an empty walk.
    expect(lists.length).toBeGreaterThan(70);

    const classified = new Set([
      ...Object.keys(PAGED),
      ...Object.keys(LISTINGS),
      ...Object.keys(NOT_LISTS),
      ...Object.keys(BOUNDED),
    ]);
    expect(lists.filter((route) => !classified.has(route))).toEqual([]);
  });

  it('names only mounted GETs, each in one register', () => {
    const named = [
      ...Object.keys(PAGED),
      ...Object.keys(LISTINGS),
      ...Object.keys(NOT_LISTS),
      ...Object.keys(BOUNDED),
    ];
    expect(named.filter((route) => !inventory.includes(route))).toEqual([]);
    expect(new Set(named).size).toBe(named.length);
  });

  it('pages every PAGED list and no BOUNDED one', () => {
    expect(Object.keys(PAGED).length).toBeGreaterThan(60);
    expect(Object.keys(PAGED).filter((route) => !takesPage(route))).toEqual([]);
    expect(Object.keys(BOUNDED).filter((route) => takesPage(route))).toEqual([]);
  });

  it('classifies the GETs OpenAPI does not document too (the Part H sweep, class 7)', () => {
    const undocumented = openapiDebt.routes
      .filter((route) => route.startsWith(`GET ${API}/`))
      .map((route) => route.slice(`GET ${API}`.length));
    // G1: there is still debt to walk, so an empty walk cannot pass.
    expect(undocumented.length).toBeGreaterThan(10);

    const classified = new Set([
      ...Object.keys(PAGED),
      ...Object.keys(LISTINGS),
      ...Object.keys(NOT_LISTS),
      ...Object.keys(BOUNDED),
      ...Object.keys(UNDOCUMENTED_RECORDS),
    ]);
    expect(undocumented.filter((route) => !classified.has(route))).toEqual([]);
    // A record documented since is classified by its OpenAPI answer like every other GET.
    expect(
      Object.keys(UNDOCUMENTED_RECORDS).filter((route) => !undocumented.includes(route)),
    ).toEqual([]);
  });
});

describe.each(Object.entries(PAGED))('GET %s', (route, list) => {
  it('pages per R5, with the one totalPages rule', async () => {
    const path = await pathOf(route, list);
    const first = await call(`${path}?limit=1`, list.who);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(Array.isArray(first.body.data)).toBe(true);

    const meta = first.body.meta as Record<string, unknown>;
    expect(Object.keys(meta ?? {}).sort()).toEqual([
      'hasNext',
      'limit',
      'page',
      'total',
      'totalPages',
    ]);
    const total = meta.total as number;
    expect(meta).toEqual({
      page: 1,
      limit: 1,
      total,
      totalPages: total,
      hasNext: total > 1,
    });
    expect(first.body.data.length).toBe(Math.min(1, total));

    if (total > 1) {
      const second = await call(`${path}?limit=1&page=2`, list.who);
      expect(second.status).toBe(200);
      expect(second.body.data).toHaveLength(1);
      expect(JSON.stringify(second.body.data[0])).not.toBe(JSON.stringify(first.body.data[0]));
    }

    expect((await call(`${path}?limit=101`, list.who)).status).toBe(422);
  });

  it('refuses an unknown sort, naming the keys it takes', async () => {
    const path = await pathOf(route, list);
    const refused = await call(`${path}?sort=noSuchKey`, list.who);
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error.code).toBe('VALIDATION_ERROR');
    expect(refused.body.error.details.field).toBe('sort');

    const allowed = refused.body.error.details.allowed as unknown[];
    expect(allowed.length).toBeGreaterThan(0);
    expect(allowed.every((key) => typeof key === 'string' && key !== 'noSuchKey')).toBe(true);
  });

  it('sorts by every key it allows, in the order asked', async () => {
    const path = await pathOf(route, list);
    const refused = await call(`${path}?sort=noSuchKey`, list.who);
    const allowed = (refused.body.error?.details?.allowed ?? []) as string[];
    expect(allowed.length).toBeGreaterThan(0);

    for (const key of allowed) {
      for (const order of ['asc', 'desc'] as const) {
        const page = await call(`${path}?sort=${key}&order=${order}&limit=100`, list.who);
        expect(page.status, `${key} ${order}: ${JSON.stringify(page.body)}`).toBe(200);

        // Where the rows carry the key as a number or an instant, the page is in that order.
        const values = (page.body.data as Record<string, unknown>[]).map((row) =>
          comparable(row[key]),
        );
        if (values.length < 2 || values.some((value) => value === null)) continue;
        const sorted = [...(values as number[])].sort((a, b) => (order === 'asc' ? a - b : b - a));
        expect(values, `${route} by ${key} ${order}`).toEqual(sorted);
      }
    }
  });
});

describe.each(Object.entries(LISTINGS))('the listing GET %s', (route, listing) => {
  it('pages per R5, with the one totalPages rule', async () => {
    const page = await call(`${route}?limit=1&includeFacets=false`, 'public');
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const total = page.body.meta.total as number;
    expect(total).toBeGreaterThan(0);
    expect(page.body.meta).toEqual({
      page: 1,
      limit: 1,
      total,
      totalPages: total,
      hasNext: total > 1,
    });
    expect(listing.data(page.body)).toHaveLength(1);
  });

  it('refuses an unknown sort, naming the sorts it takes', async () => {
    const refused = await call(`${route}?sort=noSuchKey`, 'public');
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.field).toBe('sort');
    expect(refused.body.error.details.allowed).toContain('PRICE_ASC');
  });

  it('follows the sort asked for', async () => {
    const byPrice = async (sort: string) => {
      const page = await call(`${route}?sort=${sort}&limit=100&includeFacets=false`, 'public');
      expect(page.status).toBe(200);
      return (listing.data(page.body) as { id: string }[]).map((card) => card.id);
    };
    const ascending = await byPrice('PRICE_ASC');
    const descending = await byPrice('PRICE_DESC');
    expect(ascending.length).toBeGreaterThan(1);
    expect(ascending).not.toEqual(descending);
  });
});

describe('the lists that stopped at a silent cap (A-115)', () => {
  it('pages all 501 members of a group: meta.total 501, hasNext', async () => {
    const group = await prisma.customerGroup.findFirstOrThrow({ where: { code: 'VIP' } });
    const tag = `m501-${Date.now()}`;
    await prisma.customer.createMany({
      data: Array.from({ length: 501 }, (_, index) => ({
        name: `Member ${index}`,
        email: `${tag}-${index}@clearwood.test`,
      })),
    });
    const ids = (
      await prisma.customer.findMany({
        where: { email: { startsWith: tag } },
        select: { id: true },
      })
    ).map((row) => row.id);
    expect(ids).toHaveLength(501);
    for (const batch of [ids.slice(0, 500), ids.slice(500)]) {
      const added = await admin.post(`/pricing/customer-groups/${group.id}/members`, {
        customerIds: batch,
      });
      expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);
    }

    const first = await admin.get(`/pricing/customer-groups/${group.id}/members?limit=100`);
    expect(first.status).toBe(200);
    expect(first.body.meta).toEqual({
      page: 1,
      limit: 100,
      total: 501,
      totalPages: 6,
      hasNext: true,
    });
    const last = await admin.get(`/pricing/customer-groups/${group.id}/members?limit=100&page=6`);
    expect(last.body.data).toHaveLength(1);
    expect(last.body.meta.hasNext).toBe(false);
    // BC-50 still names every member on every page.
    expect(last.body.data[0].name).toMatch(/^Member \d+$/);
  });

  it('reaches the 1,001st delivery pincode of a zone', async () => {
    const zone = await prisma.shippingZone.create({
      data: { code: `H2_${Date.now()}`, name: 'Paging zone', priority: 900, isActive: false },
    });
    await prisma.shippingPincode.createMany({
      data: Array.from({ length: 1_001 }, (_, index) => ({
        zoneId: zone.id,
        pincode: String(900_000 + index),
      })),
    });

    const page = await admin.get(`/pricing/shipping-pincodes?zoneId=${zone.id}&limit=100&page=11`);
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    expect(page.body.meta).toMatchObject({ total: 1_001, totalPages: 11, hasNext: false });
    expect(page.body.data.map((row: { pincode: string }) => row.pincode)).toEqual(['901000']);

    // R2: the zone is validated, never read raw from the query string.
    expect((await admin.get('/pricing/shipping-pincodes?zoneId=not%20an%20id')).status).toBe(422);
    expect((await admin.get('/pricing/shipping-rates?zoneId=not%20an%20id')).status).toBe(422);
  });

  it("pages a coupon's 201 redemptions, naming each one's customer and order", async () => {
    const coupon = await prisma.coupon.findFirstOrThrow({ where: { deletedAt: null } });
    const order = await prisma.order.findFirstOrThrow({ where: { customerId: { not: null } } });
    const customer = await prisma.customer.findUniqueOrThrow({ where: { id: order.customerId! } });
    await prisma.couponRedemption.createMany({
      data: Array.from({ length: 201 }, (_, index) => ({
        couponId: coupon.id,
        customerId: index === 0 ? customer.id : null,
        orderId: index === 0 ? order.id : null,
        amountPaise: 100,
        status: 'RELEASED',
        reservedAt: new Date(Date.UTC(2000, 0, 1, 0, 0, index)),
      })),
    });

    const third = await admin.get(
      `/pricing/coupons/${coupon.id}/redemptions?limit=100&page=3&sort=reservedAt&order=desc`,
    );
    expect(third.status, JSON.stringify(third.body)).toBe(200);
    const total = third.body.meta.total as number;
    expect(total).toBeGreaterThanOrEqual(201);
    expect(third.body.data).toHaveLength(total - 200);
    const named = (
      await admin.get(`/pricing/coupons/${coupon.id}/redemptions?sort=reservedAt&order=asc&limit=1`)
    ).body.data[0];
    expect(named).toMatchObject({
      customerId: customer.id,
      customerName: customer.name,
      customerEmail: customer.email,
      orderId: order.id,
      orderNumber: order.orderNumber,
    });
    expect(order.orderNumber.length).toBeGreaterThan(0);
  });

  it("names a redemption's customer only to staff who may read customers (the Part H sweep, class 5)", async () => {
    const coupon = await prisma.coupon.findFirstOrThrow({ where: { deletedAt: null } });
    const order = await prisma.order.findFirstOrThrow({ where: { customerId: { not: null } } });
    const customer = await prisma.customer.findUniqueOrThrow({ where: { id: order.customerId! } });
    expect(customer.email ?? '').toContain('@');
    await prisma.couponRedemption.create({
      data: {
        couponId: coupon.id,
        customerId: customer.id,
        amountPaise: 100,
        status: 'RELEASED',
        reservedAt: new Date(Date.UTC(1999, 0, 1)),
      },
    });
    const first = `/admin/pricing/coupons/${coupon.id}/redemptions?sort=reservedAt&order=asc&limit=1`;

    // Staff who may read coupons but not customers: the redemption, never who made it.
    const email = 'coupons-only@clearwood.test';
    const couponRead = await prisma.permission.findUniqueOrThrow({
      where: { code: 'pricing.coupon.read' },
    });
    const role = await prisma.role.create({
      data: {
        code: 'TEST_COUPONS_ONLY',
        name: 'Coupons only',
        isSystem: false,
        position: 90,
        permissions: { create: [{ permissionId: couponRead.id }] },
      },
    });
    await prisma.adminUser.create({
      data: {
        email,
        name: 'Coupons only',
        status: 'ACTIVE',
        passwordHash: await passwordService.hash('Sheesham-Teak-2031'),
        roles: { create: { roleId: role.id } },
      },
    });
    const login = await request(app)
      .post(`${API}/admin/auth/login`)
      .send({ email, password: 'Sheesham-Teak-2031' });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const couponsOnly = `Bearer ${login.body.data.tokens.accessToken as string}`;

    const hidden = await request(app).get(`${API}${first}`).set('Authorization', couponsOnly);
    expect(hidden.status, JSON.stringify(hidden.body)).toBe(200);
    expect(hidden.body.data[0]).toMatchObject({
      customerId: customer.id,
      customerName: null,
      customerEmail: null,
    });

    // Staff who may read customers see who it was, as before.
    expect((await call(first, 'admin')).body.data[0]).toMatchObject({
      customerId: customer.id,
      customerName: customer.name,
      customerEmail: customer.email,
    });
  });

  it("pages the admin's own sessions, the latest renewed first, saying how many there are", async () => {
    for (let index = 0; index < 3; index += 1) {
      const login = await request(app)
        .post(`${API}/admin/auth/login`)
        .send({ email: 'list-contract@clearwood.test', password: 'Sheesham-Teak-2031' });
      expect(login.status).toBe(200);
    }

    const page = await call('/admin/auth/sessions?limit=2', 'admin');
    expect(page.status).toBe(200);
    expect(page.body.data).toHaveLength(2);
    expect(page.body.meta.total).toBeGreaterThanOrEqual(5);
    expect(page.body.meta.hasNext).toBe(true);
    const [newer, older] = page.body.data as { createdAt: string; lastUsedAt: string | null }[];
    const at = (row: { createdAt: string; lastUsedAt: string | null }) =>
      Date.parse(row.lastUsedAt ?? row.createdAt);
    expect(at(newer!)).toBeGreaterThanOrEqual(at(older!));
  });
});

describe('an empty list (A-115)', () => {
  it('answers totalPages 0 on the storefront listing, as on every other list', async () => {
    const page = await call('/catalog/products?q=zzqqxxnomatch&includeFacets=false', 'public');
    expect(page.status).toBe(200);
    expect(page.body.meta).toMatchObject({ total: 0, totalPages: 0, hasNext: false });
  });
});
