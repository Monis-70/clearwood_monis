import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';

import { expectError, expectOk, superAdminClient, type AdminClient } from './helpers/adminClient';

/**
 * Bulk product actions over the admin API: a target that is wrong for the whole batch is refused
 * once, before any product changes; every other action reports per id and keeps going, writes what
 * it names, and announces each product's write with it (A-129). The actions that go through a
 * product or inventory service (publish, unpublish, delete, restore, stock) report that service's
 * refusals per id. This file's database is its own.
 */

const TAG = randomUUID()
  .slice(0, 6)
  .toUpperCase()
  .replace(/[^A-Z0-9]/g, 'X');

let api: AdminClient;

beforeAll(async () => {
  api = await superAdminClient(`bulk.coverage.${TAG.toLowerCase()}@clearwood.local`);
});

interface Result {
  id: string;
  ok: boolean;
  code: string | null;
  message: string | null;
}

interface BulkResult {
  action: string;
  requested: number;
  succeeded: number;
  failed: number;
  results: Result[];
}

let serial = 0;

async function createProduct(extra: Record<string, unknown> = {}) {
  serial += 1;
  return expectOk(
    await api.post('/catalog/products', {
      sku: `BULKCOV-${TAG}-${serial}`,
      name: `Bulk coverage ${TAG} ${serial}`,
      ...extra,
    }),
    201,
  ) as { id: string; slug: string; version: number };
}

async function createCategory(name: string) {
  return expectOk(await api.post('/catalog/categories', { name: `${name} ${TAG}` }), 201) as {
    id: string;
  };
}

async function bulk(body: Record<string, unknown>): Promise<BulkResult> {
  return expectOk(await api.post('/catalog/bulk', body)) as BulkResult;
}

function byId(result: BulkResult): Map<string, Result> {
  return new Map(result.results.map((row) => [row.id, row]));
}

/** What a product's writes announced, newest last: the bulk reason of each `product.changed`. */
async function announcedReasons(productId: string): Promise<string[]> {
  const rows = await prisma.outboxEvent.findMany({
    where: { topic: 'product.changed', aggregateId: productId },
    orderBy: { createdAt: 'asc' },
    select: { payloadJson: true },
  });
  return rows.map((row) => (JSON.parse(row.payloadJson) as { reason: string }).reason);
}

describe('a target that is wrong for the whole batch', () => {
  it('is refused once, before any product in the batch changes', async () => {
    const product = await createProduct();
    const service = await prisma.category.findFirstOrThrow({
      where: { kind: 'SERVICE', deletedAt: null },
      select: { id: true },
    });
    const automatic = await prisma.collection.findFirstOrThrow({
      where: { type: 'AUTOMATIC', deletedAt: null },
      select: { id: true },
    });
    const missing = `missing${TAG}`;

    const serviceRefusal = expectError(
      await api.post('/catalog/bulk', {
        action: 'ADD_CATEGORY',
        ids: [product.id],
        categoryId: service.id,
      }),
      422,
      'CATEGORY_NOT_PURCHASABLE',
    );
    expect(serviceRefusal.details).toEqual({ categoryIds: [service.id], field: 'categoryId' });

    const automaticRefusal = expectError(
      await api.post('/catalog/bulk', {
        action: 'ASSIGN_COLLECTION',
        ids: [product.id],
        collectionId: automatic.id,
      }),
      409,
      'COLLECTION_NOT_MANUAL',
    );
    expect(automaticRefusal.details).toEqual({
      collectionId: automatic.id,
      type: 'AUTOMATIC',
      field: 'collectionId',
    });

    const unknown: [Record<string, unknown>, string][] = [
      [{ action: 'MOVE_CATEGORY', categoryId: missing }, 'categoryId'],
      [{ action: 'ASSIGN_COLLECTION', collectionId: missing }, 'collectionId'],
      [{ action: 'SET_BRAND', brandId: missing }, 'brandId'],
      [{ action: 'SET_TAX_CLASS', taxClassId: missing }, 'taxClassId'],
    ];
    for (const [body, field] of unknown) {
      const refused = expectError(
        await api.post('/catalog/bulk', { ...body, ids: [product.id] }),
        422,
        'VALIDATION_ERROR',
      );
      expect(refused.details).toEqual({ [field]: missing, field });
    }

    expect(await prisma.productCategory.count({ where: { productId: product.id } })).toBe(0);
    expect(await prisma.collectionProduct.count({ where: { productId: product.id } })).toBe(0);
    const row = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(row).toMatchObject({ brandId: null, taxClassId: null, version: product.version });
    expect(await announcedReasons(product.id)).not.toContain('bulk-add_category');
  });
});

describe('assigning a manual collection', () => {
  it('adds each product once, reports a missing one, and announces the collection with each product', async () => {
    const collection = expectOk(
      await api.post('/catalog/collections', { name: `Bulk manual ${TAG}`, type: 'MANUAL' }),
      201,
    ) as { id: string };
    const first = await createProduct();
    const second = await createProduct();
    const missing = `missing${TAG}`;
    const collectionAnnouncements = () =>
      prisma.outboxEvent.count({
        where: { topic: 'collection.changed', aggregateId: collection.id },
      });
    const announcedBefore = await collectionAnnouncements();

    const result = await bulk({
      action: 'ASSIGN_COLLECTION',
      ids: [first.id, second.id, missing],
      collectionId: collection.id,
    });
    expect(result).toMatchObject({ requested: 3, succeeded: 2, failed: 1 });
    expect(byId(result).get(missing)).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const members = async () =>
      (
        await prisma.collectionProduct.findMany({
          where: { collectionId: collection.id },
          select: { productId: true },
        })
      )
        .map((row) => row.productId)
        .sort();
    expect(await members()).toEqual([first.id, second.id].sort());
    expect(await collectionAnnouncements()).toBe(announcedBefore + 2);
    expect(await announcedReasons(first.id)).toContain('bulk-assign_collection');

    const again = await bulk({
      action: 'ASSIGN_COLLECTION',
      ids: [first.id],
      collectionId: collection.id,
    });
    expect(again).toMatchObject({ succeeded: 1, failed: 0 });
    expect(await members()).toEqual([first.id, second.id].sort());
  });
});

describe('setting a tax class or a brand', () => {
  it('writes the tax class on live products and reports a missing one', async () => {
    const product = await createProduct();
    const taxClass = await prisma.taxClass.findFirstOrThrow({
      where: { deletedAt: null, isActive: true },
      orderBy: { code: 'asc' },
      select: { id: true },
    });
    const missing = `missing${TAG}`;

    const result = await bulk({
      action: 'SET_TAX_CLASS',
      ids: [product.id, missing],
      taxClassId: taxClass.id,
    });
    expect(result).toMatchObject({ requested: 2, succeeded: 1, failed: 1 });
    expect(byId(result).get(missing)).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
      message: 'Product not found',
    });
    const row = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(row.taxClassId).toBe(taxClass.id);
    expect(row.version).toBe(product.version + 1);
    expect(await announcedReasons(product.id)).toContain('bulk-set_tax_class');
  });

  it('writes the brand, but never on a deleted product', async () => {
    const product = await createProduct();
    const deleted = await createProduct();
    expectOk(await api.delete(`/catalog/products/${deleted.id}`));
    const brand = await prisma.brand.findFirstOrThrow({
      where: { deletedAt: null, isActive: true },
      orderBy: { slug: 'asc' },
      select: { id: true },
    });

    const result = await bulk({
      action: 'SET_BRAND',
      ids: [product.id, deleted.id],
      brandId: brand.id,
    });
    expect(result).toMatchObject({ requested: 2, succeeded: 1, failed: 1 });
    expect(byId(result).get(deleted.id)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).brandId).toBe(
      brand.id,
    );
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: deleted.id } })).brandId,
    ).toBeNull();
    expect(await announcedReasons(product.id)).toContain('bulk-set_brand');
  });
});

describe('removing a category', () => {
  it('drops a secondary link, and leaves a product that never had it untouched', async () => {
    const primary = await createCategory('Bulk primary');
    const secondary = await createCategory('Bulk secondary');
    const linked = await createProduct({
      primaryCategoryId: primary.id,
      categoryIds: [secondary.id],
    });
    const unlinked = await createProduct({ primaryCategoryId: primary.id });
    const links = async (productId: string) =>
      (
        await prisma.productCategory.findMany({
          where: { productId },
          select: { categoryId: true, isPrimary: true },
        })
      ).sort((a, b) => a.categoryId.localeCompare(b.categoryId));
    expect(await links(linked.id)).toHaveLength(2);

    const result = await bulk({
      action: 'REMOVE_CATEGORY',
      ids: [linked.id, unlinked.id],
      categoryId: secondary.id,
    });
    expect(result).toMatchObject({ requested: 2, succeeded: 2, failed: 0 });

    expect(await links(linked.id)).toEqual([{ categoryId: primary.id, isPrimary: true }]);
    expect(await links(unlinked.id)).toEqual([{ categoryId: primary.id, isPrimary: true }]);
    expect(await announcedReasons(linked.id)).toContain('bulk-remove_category');
    expect(await announcedReasons(unlinked.id)).not.toContain('bulk-remove_category');
  });
});

describe('actions a product service performs', () => {
  it('publishes a ready product, refuses an unready one, then unpublishes, deletes and restores', async () => {
    const category = await createCategory('Bulk publish');
    const taxClass = await prisma.taxClass.findFirstOrThrow({
      where: { deletedAt: null, isActive: true },
      select: { id: true },
    });
    const ready = await createProduct({
      basePricePaise: 25_000_00,
      taxClassId: taxClass.id,
      primaryCategoryId: category.id,
    });
    const media = await prisma.media.findFirstOrThrow({
      where: { deletedAt: null, status: 'READY' },
      select: { id: true },
    });
    await prisma.productMedia.create({
      data: { productId: ready.id, mediaId: media.id, role: 'PRIMARY', primaryMark: true },
    });
    const bare = await createProduct();
    const state = async (id: string) =>
      prisma.product.findUniqueOrThrow({
        where: { id },
        select: { status: true, deletedAt: true, slug: true, publishedAt: true },
      });

    const published = await bulk({ action: 'PUBLISH', ids: [ready.id, bare.id] });
    expect(published).toMatchObject({ succeeded: 1, failed: 1 });
    expect(byId(published).get(bare.id)).toMatchObject({
      ok: false,
      code: 'PRODUCT_NOT_PUBLISHABLE',
      message: 'This product cannot be published yet',
    });
    expect(await state(ready.id)).toMatchObject({ status: 'ACTIVE', deletedAt: null });
    expect((await state(ready.id)).publishedAt).not.toBeNull();
    expect((await state(bare.id)).status).toBe('DRAFT');

    expect(await bulk({ action: 'UNPUBLISH', ids: [ready.id] })).toMatchObject({ succeeded: 1 });
    expect((await state(ready.id)).status).toBe('DRAFT');

    expect(await bulk({ action: 'DELETE', ids: [ready.id] })).toMatchObject({ succeeded: 1 });
    const deleted = await state(ready.id);
    expect(deleted.status).toBe('ARCHIVED');
    expect(deleted.deletedAt).not.toBeNull();
    expect(deleted.slug).not.toBe(ready.slug);

    expect(await bulk({ action: 'RESTORE', ids: [ready.id] })).toMatchObject({ succeeded: 1 });
    expect(await state(ready.id)).toMatchObject({
      status: 'DRAFT',
      deletedAt: null,
      slug: ready.slug,
    });
  });

  it('adjusts stock per variant, ledgered as the admin, and reports what the stock service refuses', async () => {
    const variant = await prisma.productVariant.findFirstOrThrow({
      where: { deletedAt: null, allowBackorder: false, reservedQty: 0 },
      orderBy: { sku: 'asc' },
      select: { id: true, stockQty: true },
    });
    const missing = `missing${TAG}`;

    const result = await bulk({
      action: 'ADJUST_STOCK',
      ids: [variant.id, missing],
      delta: 3,
      reason: 'PURCHASE',
    });
    expect(result).toMatchObject({ requested: 2, succeeded: 1, failed: 1 });
    expect(byId(result).get(missing)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const after = await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(after.stockQty).toBe(variant.stockQty + 3);
    const entry = await prisma.inventoryLedger.findFirstOrThrow({
      where: { variantId: variant.id, note: 'Bulk action' },
    });
    expect(entry).toMatchObject({
      delta: 3,
      balanceAfter: variant.stockQty + 3,
      reason: 'PURCHASE',
      note: 'Bulk action',
      actorType: 'ADMIN',
      actorId: api.id,
    });

    const overdrawn = await bulk({ action: 'ADJUST_STOCK', ids: [variant.id], delta: -100_000 });
    expect(overdrawn.results[0]).toMatchObject({ ok: false, code: 'INSUFFICIENT_STOCK' });
    expect(
      (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stockQty,
    ).toBe(variant.stockQty + 3);
  });
});
