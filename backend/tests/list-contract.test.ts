import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';

import { superAdminClient, type AdminClient } from './helpers/adminClient';

/**
 * H2 (A-106) - every GET list orders through its own allowlist of sort keys (an unknown key is 422
 * VALIDATION_ERROR with `details { field: 'sort', allowed }`, whichever layer holds the allowlist)
 * and honours `order`; the storefront's listing family names its direction in `sort` (PRICE_ASC,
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
  '/me/orders': { who: 'customer' },
  '/auth/sessions': { who: 'customer' },
  '/admin/users': { who: 'admin' },
  '/admin/users/{id}/sign-in-throttles': {
    who: 'admin',
    params: async () => ({ id: admin.id }),
  },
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
  '/admin/catalog/attributes': { who: 'admin' },
  '/admin/catalog/brands': { who: 'admin' },
  '/admin/catalog/tax-classes': { who: 'admin' },
  '/admin/catalog/products': { who: 'admin' },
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
  '/admin/pricing/price-lists': { who: 'admin' },
  '/admin/pricing/tier-prices': { who: 'admin' },
  '/admin/pricing/coupons': { who: 'admin' },
  '/admin/pricing/discount-rules': { who: 'admin' },
  '/admin/pricing/shipping-pincode-ranges': { who: 'admin' },
  '/admin/search/synonyms': { who: 'admin' },
  '/admin/carts': { who: 'admin' },
  '/admin/orders': { who: 'admin' },
  '/admin/payments/split-rules': { who: 'admin' },
  '/admin/webhooks': { who: 'admin' },
  '/admin/shipments': { who: 'admin' },
  '/admin/ndr': { who: 'admin' },
  '/admin/returns': { who: 'admin' },
  '/admin/notifications/logs': { who: 'admin' },
  '/admin/cms/pages': { who: 'admin' },
  '/admin/cms/banners': { who: 'admin' },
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

  const registered = await request(app)
    .post(`${API}/auth/register`)
    .send({
      name: 'List Reader',
      email: 'list-reader@clearwood.test',
      password: 'Sheesham-Teak-2031',
    });
  expect(registered.status, JSON.stringify(registered.body)).toBe(201);
  customerBearer = `Bearer ${registered.body.data.tokens.accessToken as string}`;
}, 60_000);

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
