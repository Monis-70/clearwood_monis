import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';

import { expectError, expectOk, superAdminClient, type AdminClient } from './helpers/adminClient';

/**
 * Brands over the admin API: the list's search and inactive filter, a logo counted in the media
 * ledger for exactly as long as a brand shows it, a renamed slug kept unique, and the refusal to
 * delete a brand that products still carry. This file's database is its own.
 */

const TAG = randomUUID()
  .slice(0, 6)
  .toLowerCase()
  .replace(/[^a-z0-9]/g, 'x');

let api: AdminClient;

beforeAll(async () => {
  api = await superAdminClient(`brand.coverage.${TAG}@clearwood.local`);
});

interface BrandRow {
  id: string;
  name: string;
  slug: string;
  logoMediaId: string | null;
  isActive: boolean;
  version: number;
}

async function readyMedia(take: number): Promise<string[]> {
  const rows = await prisma.media.findMany({
    where: { deletedAt: null, status: 'READY' },
    orderBy: { id: 'asc' },
    take,
    select: { id: true },
  });
  expect(rows).toHaveLength(take);
  return rows.map((row) => row.id);
}

const logos = (brandId: string) =>
  prisma.mediaUsage.findMany({
    where: { usageType: 'BRAND_LOGO', entityId: brandId },
    select: { mediaId: true },
  });

const usageCount = async (mediaId: string) =>
  (await prisma.media.findUniqueOrThrow({ where: { id: mediaId } })).usageCount;

describe('the brand list', () => {
  it('finds brands by a fragment of their name or slug, and hides inactive ones on request', async () => {
    const hidden = expectOk(
      await api.post('/catalog/brands', { name: `Signature archive ${TAG}`, isActive: false }),
      201,
    ) as BrandRow;
    expect(hidden.isActive).toBe(false);

    const found = expectOk(await api.get('/catalog/brands?q=signature&limit=100')) as BrandRow[];
    expect(found.map((brand) => brand.slug)).toEqual(
      expect.arrayContaining(['clearwood-signature', hidden.slug]),
    );
    expect(found.map((brand) => brand.slug)).not.toContain('clearwood-outdoor');
    for (const brand of found) {
      expect(`${brand.name} ${brand.slug}`.toLowerCase()).toContain('signature');
    }

    const activeOnly = expectOk(
      await api.get('/catalog/brands?q=signature&includeInactive=false&limit=100'),
    ) as BrandRow[];
    expect(activeOnly.map((brand) => brand.slug)).toContain('clearwood-signature');
    expect(activeOnly.map((brand) => brand.id)).not.toContain(hidden.id);
  });
});

describe('a brand logo in the media ledger', () => {
  it('is counted from creation, moved when the logo changes, and released when it is cleared', async () => {
    const [first, second] = await readyMedia(2);
    const before = { first: await usageCount(first!), second: await usageCount(second!) };

    const brand = expectOk(
      await api.post('/catalog/brands', { name: `Logo brand ${TAG}`, logoMediaId: first }),
      201,
    ) as BrandRow;
    expect(brand.logoMediaId).toBe(first);
    expect(await logos(brand.id)).toEqual([{ mediaId: first }]);
    expect(await usageCount(first!)).toBe(before.first + 1);

    const moved = expectOk(
      await api.patch(`/catalog/brands/${brand.id}`, {
        logoMediaId: second,
        version: brand.version,
      }),
    ) as BrandRow;
    expect(moved.logoMediaId).toBe(second);
    expect(await logos(brand.id)).toEqual([{ mediaId: second }]);
    expect(await usageCount(first!)).toBe(before.first);
    expect(await usageCount(second!)).toBe(before.second + 1);

    const cleared = expectOk(
      await api.patch(`/catalog/brands/${brand.id}`, {
        logoMediaId: null,
        version: moved.version,
      }),
    ) as BrandRow;
    expect(cleared.logoMediaId).toBeNull();
    expect(await logos(brand.id)).toEqual([]);
    expect(await usageCount(second!)).toBe(before.second);
  });
});

describe('a brand slug', () => {
  it('follows a requested slug, and takes the next free one when another brand holds it', async () => {
    const brand = expectOk(
      await api.post('/catalog/brands', { name: `Slug brand ${TAG}` }),
      201,
    ) as BrandRow;

    const renamed = expectOk(
      await api.patch(`/catalog/brands/${brand.id}`, {
        slug: `renamed-${TAG}`,
        version: brand.version,
      }),
    ) as BrandRow;
    expect(renamed.slug).toBe(`renamed-${TAG}`);

    const taken = expectOk(
      await api.patch(`/catalog/brands/${brand.id}`, {
        slug: 'clearwood-outdoor',
        version: renamed.version,
      }),
    ) as BrandRow;
    expect(taken.slug).toBe('clearwood-outdoor-2');
    expect(
      (await prisma.brand.findUniqueOrThrow({ where: { slug: 'clearwood-outdoor' } })).id,
    ).not.toBe(brand.id);
  });
});

describe('deleting a brand', () => {
  it('is refused while products carry it, naming how many', async () => {
    const carried = await prisma.product.findFirstOrThrow({
      where: { deletedAt: null, brandId: { not: null } },
      select: { brandId: true },
    });
    const products = await prisma.product.count({
      where: { brandId: carried.brandId, deletedAt: null },
    });
    expect(products).toBeGreaterThan(0);

    const refused = expectError(
      await api.delete(`/catalog/brands/${carried.brandId}`),
      409,
      'BRAND_IN_USE',
    );
    expect(refused.details).toEqual({ id: carried.brandId, products });
    const row = await prisma.brand.findUniqueOrThrow({ where: { id: carried.brandId! } });
    expect(row.deletedAt).toBeNull();
    expect(row.isActive).toBe(true);
  });

  it('answers 404 for a brand that does not exist', async () => {
    const missing = `missing${TAG}`;
    const refused = expectError(await api.delete(`/catalog/brands/${missing}`), 404, 'NOT_FOUND');
    expect(refused.details).toEqual({ id: missing });
  });
});
