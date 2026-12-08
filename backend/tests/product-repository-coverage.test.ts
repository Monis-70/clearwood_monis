import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import { beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';
import { mark } from '../src/utils/uniqueMark';

import { expectOk, superAdminClient, type AdminClient } from './helpers/adminClient';
import { setStockForVariant } from './helpers/stock';

/**
 * The admin product list's filters (`productRepository.listForAdmin`) over the admin API: stock
 * (sellable, low, out of stock, made to order), publication state (draft, live, archived), price
 * and completeness bounds, media presence, the special-collection flag and collection membership.
 * Every fixture sits in a category of its own and every query is scoped to it, so each answer is
 * an exact set. This file's database is its own.
 */

const TAG = randomUUID()
  .slice(0, 6)
  .toLowerCase()
  .replace(/[^a-z0-9]/g, 'x');
const DAY = 86_400_000;

let api: AdminClient;
let categoryId: string;
const fixture: Record<'stocked' | 'low' | 'out' | 'madeToOrder' | 'archived', string> = {
  stocked: '',
  low: '',
  out: '',
  madeToOrder: '',
  archived: '',
};

/** A product in this file's category with one variant created at zero stock. */
async function product(
  key: string,
  data: Partial<Prisma.ProductUncheckedCreateInput>,
  variant: { lowStockThreshold?: number } = {},
): Promise<{ id: string; variantId: string }> {
  const created = await prisma.product.create({
    data: {
      sku: `PRCOV-${key}-${TAG}`,
      slug: `prcov-${key}-${TAG}`,
      name: `Product list ${key} ${TAG}`,
      status: 'ACTIVE',
      visibility: 'PUBLIC',
      publishedAt: new Date(Date.now() - 30 * DAY),
      ...data,
      categories: { create: { categoryId, isPrimary: true, primaryMark: mark(true) } },
      variants: {
        create: {
          sku: `PRCOV-${key}-${TAG}-V`,
          isDefault: true,
          defaultMark: mark(true),
          stockQty: 0,
          lowStockThreshold: variant.lowStockThreshold ?? 0,
        },
      },
    },
    select: { id: true, variants: { select: { id: true } } },
  });
  return { id: created.id, variantId: created.variants[0]!.id };
}

beforeAll(async () => {
  api = await superAdminClient(`product.list.coverage.${TAG}@clearwood.local`);
  categoryId = (
    expectOk(await api.post('/catalog/categories', { name: `Product list ${TAG}` }), 201) as {
      id: string;
    }
  ).id;

  const stocked = await product('stocked', {
    basePricePaise: 10_000_00,
    completenessScore: 90,
    isSpecialCollection: true,
  });
  await setStockForVariant(stocked.variantId, 10);
  const media = await prisma.media.findFirstOrThrow({
    where: { deletedAt: null, status: 'READY' },
    select: { id: true },
  });
  await prisma.productMedia.create({
    data: { productId: stocked.id, mediaId: media.id, role: 'PRIMARY', primaryMark: true },
  });

  const low = await product(
    'low',
    { basePricePaise: 50_000_00, completenessScore: 40 },
    { lowStockThreshold: 5 },
  );
  await setStockForVariant(low.variantId, 2);

  const out = await product('out', {
    basePricePaise: 90_000_00,
    completenessScore: 10,
    status: 'DRAFT',
    publishedAt: null,
  });
  await setStockForVariant(out.variantId, 0);

  const madeToOrder = await product('mto', {
    basePricePaise: 30_000_00,
    completenessScore: 60,
    isMadeToOrder: true,
    publishedAt: new Date(Date.now() + 30 * DAY),
  });

  const archived = await product('archived', { basePricePaise: 20_000_00 });
  expectOk(await api.delete(`/catalog/products/${archived.id}`));

  Object.assign(fixture, {
    stocked: stocked.id,
    low: low.id,
    out: out.id,
    madeToOrder: madeToOrder.id,
    archived: archived.id,
  });
});

/** The ids the admin list answers for this file's category under `filters`, and their rows. */
async function listed(
  filters: Record<string, string>,
): Promise<{ ids: string[]; rows: Record<string, unknown>[] }> {
  const response = await api.get('/catalog/products').query({ categoryId, limit: 100, ...filters });
  const rows = expectOk(response) as Record<string, unknown>[];
  expect(response.body.meta.total).toBe(rows.length);
  return { ids: rows.map((row) => row.id as string).sort(), rows };
}

const ids = (...keys: (keyof typeof fixture)[]) => keys.map((key) => fixture[key]).sort();

describe('the stock filter', () => {
  it('finds products nothing can be sold of, and leaves made-to-order and deleted ones out', async () => {
    expect((await listed({ stock: 'OUT_OF_STOCK' })).ids).toEqual(ids('out'));
  });

  it('finds products with a low-stock variant', async () => {
    expect((await listed({ stock: 'LOW_STOCK' })).ids).toEqual(ids('low'));
  });

  it('finds products a shopper can buy now: a sellable variant, or made to order', async () => {
    expect((await listed({ stock: 'IN_STOCK' })).ids).toEqual(ids('stocked', 'low', 'madeToOrder'));
    expect((await listed({ stock: 'ANY' })).ids).toEqual(
      ids('stocked', 'low', 'out', 'madeToOrder'),
    );
  });
});

describe('the publication filter', () => {
  it('separates drafts, live products and archived ones', async () => {
    const drafts = await listed({ publication: 'DRAFT' });
    expect(drafts.ids).toEqual(ids('out'));

    const live = await listed({ publication: 'LIVE' });
    expect(live.ids).toEqual(ids('stocked', 'low'));
    expect(live.rows.every((row) => row.publication === 'LIVE')).toBe(true);

    const archived = await listed({ publication: 'ARCHIVED' });
    expect(archived.ids).toEqual(ids('archived'));
    expect(archived.rows[0]).toMatchObject({ status: 'ARCHIVED', publication: 'ARCHIVED' });
    expect(archived.rows[0]!.deletedAt).not.toBeNull();
  });
});

describe('the price and completeness bounds', () => {
  it('keeps prices inside the bounds, either bound alone or both', async () => {
    expect((await listed({ priceMin: String(20_000_00) })).ids).toEqual(
      ids('low', 'out', 'madeToOrder'),
    );
    expect((await listed({ priceMax: String(40_000_00) })).ids).toEqual(
      ids('stocked', 'madeToOrder'),
    );
    expect(
      (await listed({ priceMin: String(30_000_00), priceMax: String(50_000_00) })).ids,
    ).toEqual(ids('low', 'madeToOrder'));
  });

  it('keeps completeness scores inside the bounds, either bound alone or both', async () => {
    expect((await listed({ completenessMin: '50' })).ids).toEqual(ids('stocked', 'madeToOrder'));
    expect((await listed({ completenessMax: '40' })).ids).toEqual(ids('low', 'out'));
    expect((await listed({ completenessMin: '30', completenessMax: '70' })).ids).toEqual(
      ids('low', 'madeToOrder'),
    );
  });
});

describe('media, merchandising and collection filters', () => {
  it('splits products with media from products without', async () => {
    const withMedia = await listed({ hasMedia: 'true' });
    expect(withMedia.ids).toEqual(ids('stocked'));
    expect(withMedia.rows[0]!.mediaCount).toBe(1);
    expect((await listed({ hasMedia: 'false' })).ids).toEqual(ids('low', 'out', 'madeToOrder'));
  });

  it('finds the special-collection products and the members of a collection', async () => {
    expect((await listed({ isSpecialCollection: 'true' })).ids).toEqual(ids('stocked'));
    expect((await listed({ isSpecialCollection: 'false' })).ids).toEqual(
      ids('low', 'out', 'madeToOrder'),
    );

    const collection = expectOk(
      await api.post('/catalog/collections', { name: `Product list ${TAG}`, type: 'MANUAL' }),
      201,
    ) as { id: string };
    expectOk(
      await api.put(`/catalog/collections/${collection.id}/products`, {
        productIds: [fixture.low, fixture.madeToOrder],
      }),
    );
    expect((await listed({ collectionId: collection.id })).ids).toEqual(ids('low', 'madeToOrder'));
  });
});
