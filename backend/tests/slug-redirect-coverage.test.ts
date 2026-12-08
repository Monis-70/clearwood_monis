import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';
import { slugRedirectService } from '../src/modules/catalog-admin/slugRedirect.service';

import { expectError, expectOk, superAdminClient, type AdminClient } from './helpers/adminClient';

/**
 * Slug history over the admin API and the redirect resolver: every rename leaves a one-hop
 * redirect (chains are flattened on write, and renaming back to an old slug retires that slug's
 * redirect), a resolved redirect counts its hits, and an old slug cannot be taken by another
 * product. This file's database is its own.
 */

const TAG = randomUUID()
  .slice(0, 6)
  .toLowerCase()
  .replace(/[^a-z0-9]/g, 'x');

let api: AdminClient;

beforeAll(async () => {
  api = await superAdminClient(`slug.coverage.${TAG}@clearwood.local`);
});

interface Redirect {
  id: string;
  entityType: string;
  fromSlug: string;
  toSlug: string;
  entityId: string;
  statusCode: number;
  hitCount: number;
  createdAt: string;
}

describe('renaming a product', () => {
  it('keeps every old slug one hop from the current one, and retires a slug that comes back', async () => {
    const [a, b, c] = ['first', 'second', 'third'].map((word) => `slug-${word}-${TAG}`);
    const product = expectOk(
      await api.post('/catalog/products', {
        sku: `SLUGCOV-${TAG}`,
        name: `Slug coverage ${TAG}`,
        slug: a,
      }),
      201,
    ) as { id: string; slug: string; version: number };
    expect(product.slug).toBe(a);

    const rename = async (slug: string) => {
      const current = expectOk(await api.get(`/catalog/products/${product.id}`)) as {
        version: number;
      };
      const renamed = expectOk(
        await api.patch(`/catalog/products/${product.id}`, { slug, version: current.version }),
      ) as { slug: string };
      expect(renamed.slug).toBe(slug);
    };
    const redirects = async () =>
      (expectOk(await api.get(`/catalog/products/${product.id}/redirects`)) as Redirect[])
        .map((row) => `${row.fromSlug}>${row.toSlug}`)
        .sort();

    await rename(b);
    const [first] = expectOk(
      await api.get(`/catalog/products/${product.id}/redirects`),
    ) as Redirect[];
    expect(first).toMatchObject({
      entityType: 'PRODUCT',
      fromSlug: a,
      toSlug: b,
      entityId: product.id,
      statusCode: 301,
      hitCount: 0,
    });
    expect(first!.id).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(first!.createdAt))).toBe(false);

    await rename(c);
    expect(await redirects()).toEqual([`${a}>${c}`, `${b}>${c}`].sort());

    await rename(a);
    expect(await redirects()).toEqual([`${b}>${a}`, `${c}>${a}`].sort());
    expect(await slugRedirectService.resolve('PRODUCT', a)).toBeNull();
  });
});

describe('resolving an old slug', () => {
  it('answers the current slug and counts every hit; an unknown slug resolves to nothing', async () => {
    const [from, to] = [`resolve-from-${TAG}`, `resolve-to-${TAG}`];
    const product = expectOk(
      await api.post('/catalog/products', {
        sku: `SLUGRES-${TAG}`,
        name: `Slug resolve ${TAG}`,
        slug: from,
      }),
      201,
    ) as { id: string; version: number };
    expectOk(
      await api.patch(`/catalog/products/${product.id}`, { slug: to, version: product.version }),
    );

    const resolved = await slugRedirectService.resolve('PRODUCT', from);
    expect(resolved).toMatchObject({
      entityType: 'PRODUCT',
      fromSlug: from,
      toSlug: to,
      entityId: product.id,
      hitCount: 0,
    });
    const row = () =>
      prisma.slugRedirect.findUniqueOrThrow({
        where: { entityType_fromSlug: { entityType: 'PRODUCT', fromSlug: from } },
      });
    expect((await row()).hitCount).toBe(1);
    expect((await row()).lastHitAt).not.toBeNull();

    expect(await slugRedirectService.resolve('PRODUCT', from)).toMatchObject({ hitCount: 1 });
    expect((await row()).hitCount).toBe(2);

    expect(await slugRedirectService.resolve('PRODUCT', `never-${TAG}`)).toBeNull();
    expect(await slugRedirectService.resolve('CATEGORY', from)).toBeNull();
  });
});

describe('an old slug', () => {
  it('cannot be taken by another product while it redirects', async () => {
    const [old, current] = [`taken-old-${TAG}`, `taken-new-${TAG}`];
    const owner = expectOk(
      await api.post('/catalog/products', {
        sku: `SLUGOWN-${TAG}`,
        name: `Slug owner ${TAG}`,
        slug: old,
      }),
      201,
    ) as { id: string; version: number };
    expectOk(
      await api.patch(`/catalog/products/${owner.id}`, { slug: current, version: owner.version }),
    );

    const refused = expectError(
      await api.post('/catalog/products', {
        sku: `SLUGTHIEF-${TAG}`,
        name: `Slug thief ${TAG}`,
        slug: old,
      }),
      409,
      'SLUG_REDIRECT_CONFLICT',
    );
    expect(refused.message).toBe(`"${old}" already redirects to "${current}"`);
    expect(refused.details).toEqual({
      entityType: 'PRODUCT',
      slug: old,
      redirectsTo: current,
      field: 'slug',
    });
    expect(await prisma.product.count({ where: { sku: `SLUGTHIEF-${TAG}` } })).toBe(0);
  });
});
