import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { cache } from '../src/container';
import { cmsCacheService } from '../src/modules/cms/cmsCache.service';
import { mark } from '../src/utils/uniqueMark';

/**
 * BC-6 (AUDIT A-103) - the sitemap lists only pages a shopper can open, by the storefront's own
 * predicates: reachable products (§45), effectively live categories (§47) and collections inside
 * their window. A page number past the last page is refused before anything is cached, so a
 * crawler (or anyone) cannot fill the cache with empty sections.
 *
 * Every fixture is created in this file's own database and named with a run tag.
 */

const app = createApp();
const tag = randomUUID().slice(0, 6);
const DAY = 86_400_000;

async function category(name: string, parent?: { id: string; path: string; depth: number }) {
  const slug = `sm-${name}-${tag}`;
  return prisma.category.create({
    data: {
      name: `SM ${name}`,
      slug,
      parentId: parent?.id ?? null,
      path: parent ? `${parent.path}/${slug}` : slug,
      depth: parent ? parent.depth + 1 : 0,
    },
  });
}

async function product(
  key: string,
  categoryId: string,
  state: { status?: string; visibility?: string; publishedAt?: Date | null; deleted?: boolean },
): Promise<string> {
  const slug = `sm-${key}-${tag}`;
  await prisma.product.create({
    data: {
      sku: `SM-${key}-${tag}`,
      slug,
      name: `Sitemap ${key}`,
      status: state.status ?? 'ACTIVE',
      visibility: state.visibility ?? 'PUBLIC',
      basePricePaise: 10_000_00,
      publishedAt: state.publishedAt === undefined ? new Date(Date.now() - DAY) : state.publishedAt,
      deletedAt: state.deleted ? new Date() : null,
      categories: { create: { categoryId, isPrimary: true, primaryMark: mark(true) } },
    },
  });
  return slug;
}

function paths(xml: string): Set<string> {
  return new Set([...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname));
}

async function section(name: string): Promise<Set<string>> {
  const response = await request(app).get(`/sitemap-${name}.xml`);
  expect(response.status).toBe(200);
  return paths(response.text);
}

const PRODUCT_STATES = {
  live: {},
  catalogOnly: { visibility: 'CATALOG_ONLY' },
  searchOnly: { visibility: 'SEARCH_ONLY' },
  draft: { status: 'DRAFT' },
  archived: { status: 'ARCHIVED' },
  hidden: { visibility: 'HIDDEN' },
  scheduled: { publishedAt: new Date(Date.now() + 7 * DAY) },
  softDeleted: { deleted: true },
} as const;
type ProductState = keyof typeof PRODUCT_STATES;

const productSlug = {} as Record<ProductState, string>;
type CategoryRow = Awaited<ReturnType<typeof category>>;
let liveParent: CategoryRow;
let liveChild: CategoryRow;
let inactiveParent: CategoryRow;
let childOfInactive: CategoryRow;
const collection = {} as Record<'live' | 'notYet' | 'ended' | 'inactive', string>;

beforeAll(async () => {
  liveParent = await category('live');
  liveChild = await category('live-child', liveParent);
  inactiveParent = await category('off');
  childOfInactive = await category('off-child', inactiveParent);
  await prisma.category.update({ where: { id: inactiveParent.id }, data: { isActive: false } });

  for (const state of Object.keys(PRODUCT_STATES) as ProductState[]) {
    productSlug[state] = await product(state, liveParent.id, PRODUCT_STATES[state]);
  }

  const windows = {
    live: {},
    notYet: { startsAt: new Date(Date.now() + 7 * DAY) },
    ended: { startsAt: new Date(Date.now() - 7 * DAY), endsAt: new Date(Date.now() - DAY) },
    inactive: { isActive: false },
  };
  for (const [key, window] of Object.entries(windows)) {
    const slug = `sm-col-${key}-${tag}`;
    await prisma.collection.create({ data: { slug, name: `SM ${key}`, ...window } });
    collection[key as keyof typeof collection] = slug;
  }

  await cmsCacheService.invalidatePages();
}, 120_000);

describe('the products section lists reachable products only', () => {
  it.each(['draft', 'archived', 'hidden', 'scheduled', 'softDeleted'] as const)(
    'leaves out a %s product while live ones are listed',
    async (state) => {
      const listed = await section('products');

      expect(listed.has(`/products/${productSlug.live}`)).toBe(true);
      expect(listed.has(`/products/${productSlug[state]}`)).toBe(false);
    },
  );

  it('keeps CATALOG_ONLY and SEARCH_ONLY products: both have a page of their own', async () => {
    const listed = await section('products');

    expect(listed.has(`/products/${productSlug.catalogOnly}`)).toBe(true);
    expect(listed.has(`/products/${productSlug.searchOnly}`)).toBe(true);
  });
});

describe('the categories section lists effectively live categories only', () => {
  it('leaves out an inactive category and every category beneath it', async () => {
    const listed = await section('categories');

    expect(listed.has(`/${liveParent.slug}`)).toBe(true);
    expect(listed.has(`/${liveChild.slug}`)).toBe(true);
    expect(listed.has(`/${inactiveParent.slug}`)).toBe(false);
    // Its own flag is active: only the ancestor hides it (PROJECT_CONTEXT §47).
    expect(listed.has(`/${childOfInactive.slug}`)).toBe(false);
  });
});

describe('the collections section lists collections inside their window only', () => {
  it.each(['notYet', 'ended', 'inactive'] as const)(
    'leaves out a collection that is %s while a live one is listed',
    async (state) => {
      const listed = await section('collections');

      expect(listed.has(`/collections/${collection.live}`)).toBe(true);
      expect(listed.has(`/collections/${collection[state]}`)).toBe(false);
    },
  );
});

describe('page numbers', () => {
  it('refuses a page past the last one before anything is cached', async () => {
    const key = cmsCacheService.sitemapKey('products', 7);

    const response = await request(app).get('/sitemap-products-7.xml');

    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toContain('application/xml');
    expect(await cache.get(key)).toBeNull();
  });

  it('refuses page 0 and serves page 1', async () => {
    expect((await request(app).get('/sitemap-products-0.xml')).status).toBe(404);
    expect((await request(app).get('/sitemap-products-1.xml')).status).toBe(200);
  });

  it('indexes exactly the pages the sections serve', async () => {
    const index = await request(app).get('/sitemap.xml');
    expect(index.status).toBe(200);

    const children = [...paths(index.text)];
    expect(children).toContain('/sitemap-products.xml');
    for (const child of children) {
      expect((await request(app).get(child)).status, child).toBe(200);
    }
  });
});
