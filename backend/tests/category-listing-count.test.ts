import { randomUUID } from 'node:crypto';

import type { Category } from '@prisma/client';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { outbox } from '../src/events/outbox';
import { passwordService } from '../src/modules/auth/password.service';
import { catalogCacheService } from '../src/modules/catalog-admin/catalogCache.service';
import { listingReconciler } from '../src/modules/storefront/listingReconciler.service';
import { categoryRepository } from '../src/repositories/category.repository';
import { categoryService } from '../src/services/category.service';
import { categoryCountsService } from '../src/services/categoryCounts.service';
import { mark } from '../src/utils/uniqueMark';

import { countQueries } from './helpers/queryCounter';

/**
 * BC-12 (AUDIT A-104) - `listingCount` on tree nodes and landing children: the distinct live
 * products a category's own listing shows (itself and its live descendants, the listing's own
 * visibility and stock rules), computed in the count refresh, never per request.
 *
 * Tree under test (all live unless noted):
 *
 *   R ─┬─ A ── A1
 *      ├─ B
 *      └─ C (inactive)
 */

const app = createApp();
const API = '/api/v1';
const tag = randomUUID().slice(0, 6);
const DAY = 86_400_000;

type Row = Category;
async function category(name: string, parent?: Row): Promise<Row> {
  const slug = `lc-${name}-${tag}`;
  return prisma.category.create({
    data: {
      name: `LC ${name}`,
      slug,
      parentId: parent?.id ?? null,
      path: parent ? `${parent.path}/${slug}` : slug,
      depth: parent ? parent.depth + 1 : 0,
    },
  });
}

async function product(
  key: string,
  categoryIds: string[],
  state: { status?: string; visibility?: string; publishedAt?: Date } = {},
): Promise<string> {
  const created = await prisma.product.create({
    data: {
      sku: `LC-${key}-${tag}`,
      slug: `lc-${key}-${tag}`,
      name: `Listing count ${key}`,
      status: state.status ?? 'ACTIVE',
      visibility: state.visibility ?? 'PUBLIC',
      basePricePaise: 10_000_00,
      publishedAt: state.publishedAt ?? new Date(Date.now() - DAY),
      categories: {
        create: categoryIds.map((categoryId, index) => ({
          categoryId,
          isPrimary: index === 0,
          primaryMark: mark(index === 0),
        })),
      },
      variants: {
        create: {
          sku: `LC-${key}-${tag}-0`,
          isDefault: true,
          defaultMark: mark(true),
          stockQty: 3,
        },
      },
    },
  });
  return created.id;
}

let R: Row;
let A: Row;
let A1: Row;
let B: Row;
let C: Row;

interface Node {
  id: string;
  listingCount: number;
  children: Node[];
}

function find(nodes: Node[], id: string): Node | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    const inner = find(node.children, id);
    if (inner) return inner;
  }
  return undefined;
}

async function tree(): Promise<Node[]> {
  const response = await request(app).get(`${API}/catalog/categories/tree`);
  expect(response.status).toBe(200);
  return response.body.data as Node[];
}

async function listingTotal(slug: string): Promise<number> {
  const response = await request(app).get(`${API}/catalog/products?categorySlug=${slug}&limit=1`);
  expect(response.status, response.text.slice(0, 200)).toBe(200);
  return response.body.data.totalCount as number;
}

beforeAll(async () => {
  R = await category('root');
  A = await category('a', R);
  A1 = await category('a1', A);
  B = await category('b', R);
  C = await category('c', R);
  await prisma.category.update({ where: { id: C.id }, data: { isActive: false } });

  await product('twin', [A.id, B.id]); // two siblings: once for R
  await product('deep', [A1.id]); // a grandchild counts for A and R
  await product('catalog-only', [B.id], { visibility: 'CATALOG_ONLY' }); // browsable
  await product('search-only', [A.id], { visibility: 'SEARCH_ONLY' }); // not in listings
  await product('draft', [A.id], { status: 'DRAFT' });
  await product('hidden', [B.id], { visibility: 'HIDDEN' });
  await product('scheduled', [B.id], { publishedAt: new Date(Date.now() + 7 * DAY) });
  await product('under-inactive', [C.id]); // its category is not live

  await categoryService.recomputeProductCounts();
  await catalogCacheService.invalidateStorefront();
  await catalogCacheService.invalidateCategoryCounts();
}, 120_000);

describe('listingCount on tree nodes', () => {
  it('counts distinct live products in the subtree: a product in two siblings counts once', async () => {
    const nodes = await tree();

    expect(find(nodes, R.id)?.listingCount).toBe(3); // twin, deep, catalog-only
    expect(find(nodes, A.id)?.listingCount).toBe(2); // twin, deep
    expect(find(nodes, A1.id)?.listingCount).toBe(1); // deep
    expect(find(nodes, B.id)?.listingCount).toBe(2); // twin, catalog-only
  });

  it('leaves out draft, hidden, scheduled and search-only products and an inactive child', async () => {
    const nodes = await tree();

    // productCountCache stays what it was: products linked directly, nothing below.
    expect(find(nodes, R.id)).toMatchObject({ listingCount: 3 });
    expect(find(nodes, C.id)).toBeUndefined();
  });

  it('equals the listing totalCount for the same category', async () => {
    const nodes = await tree();

    for (const row of [R, A, A1, B]) {
      expect(find(nodes, row.id)?.listingCount, row.slug).toBe(await listingTotal(row.slug));
    }
  });
});

describe('listingCount on landing children', () => {
  it('matches the tree and the listing', async () => {
    const response = await request(app).get(`${API}/catalog/categories/${R.slug}/landing`);
    expect(response.status).toBe(200);

    const children = response.body.data.children as { id: string; listingCount: number }[];
    expect(children.find((child) => child.id === A.id)?.listingCount).toBe(2);
    expect(children.find((child) => child.id === B.id)?.listingCount).toBe(2);
    expect(children.some((child) => child.id === C.id)).toBe(false);
  });
});

describe('computed in the refresh, never per request', () => {
  it('reads no extra statement: the tree is still one cold statement without icons', async () => {
    await catalogCacheService.invalidateCategoryCounts();
    const { count } = await countQueries(() => tree());

    expect(count).toBe(1);
  });

  it('a count never computed is filled by the next reconcile pass, even when nothing else moved', async () => {
    await listingReconciler.runOnce(`lc-${tag}-first`);
    const before = await prisma.category.findUniqueOrThrow({ where: { id: B.id } });

    // As after the migration: the column exists but was never counted. The original updatedAt
    // is kept so the pass cannot mistake this for a catalog write.
    await prisma.category.updateMany({
      where: { id: B.id },
      data: { listingCountCache: null, updatedAt: before.updatedAt },
    });

    await listingReconciler.runOnce(`lc-${tag}-second`);

    const after = await prisma.category.findUniqueOrThrow({ where: { id: B.id } });
    expect(after.listingCountCache).toBe(2);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  // No recount a test's writes asked for may run into the next test.
  await outbox.settled();
});

async function adminSession(): Promise<{ cookie: string; csrf: string }> {
  const email = `lc.catalog.${tag}@clearwood.local`;
  const password = 'Rosewood-Teak-2026';
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'CATALOG_MANAGER' } });
  await prisma.adminUser.create({
    data: {
      email,
      name: 'Counts admin',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(password),
      roles: { create: { roleId: role.id } },
    },
  });
  const login = await request(app).post(`${API}/admin/auth/login`).send({ email, password });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const raw = login.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return {
    cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

describe('the admin tree rolls the counts up too (UX-54, BC-56)', () => {
  it('answers each category its subtree count, right after concurrent membership writes', async () => {
    const P = await category('ux54-root');
    const Q = await category('ux54-q', P);
    const Q1 = await category('ux54-q1', Q);
    const S = await category('ux54-s', P);
    const ids: string[] = [];
    for (let index = 0; index < 6; index += 1) ids.push(await product(`ux54-${index}`, [S.id]));
    const session = await adminSession();
    /** As a client does: a write that met another one's lock is asked to retry (409 WRITE_CONFLICT). */
    const fileUnder = async (id: string, categoryId: string) => {
      for (let attempt = 1; ; attempt += 1) {
        const answer = await request(app)
          .put(`${API}/admin/catalog/products/${id}/categories`)
          .set('Cookie', session.cookie)
          .set('X-CSRF-Token', session.csrf)
          .send({ primaryCategoryId: categoryId });
        if (answer.status !== 409 || attempt === 5) return answer;
        expect(answer.body.error.code).toBe('WRITE_CONFLICT');
      }
    };

    // Six products filed at once: three into the grandchild, three left in S.
    const moved = await Promise.all(
      ids.map((id, index) => fileUnder(id, index % 2 === 0 ? Q1.id : S.id)),
    );
    for (const answer of moved) expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    await outbox.settled();

    const tree = await request(app)
      .get(`${API}/admin/catalog/categories/tree`)
      .set('Cookie', session.cookie);
    expect(tree.status).toBe(200);
    const byId = new Map(
      (tree.body.data as { id: string; listingCount: number; productCountCache: number }[]).map(
        (row) => [row.id, row],
      ),
    );

    // A parent reads its whole subtree, not the 0 products linked to it directly.
    expect(byId.get(P.id)).toMatchObject({ productCountCache: 0, listingCount: 6 });
    expect(byId.get(Q.id)).toMatchObject({ productCountCache: 0, listingCount: 3 });
    expect(byId.get(Q1.id)).toMatchObject({ productCountCache: 3, listingCount: 3 });
    expect(byId.get(S.id)).toMatchObject({ productCountCache: 3, listingCount: 3 });
    // The same number the storefront listing answers.
    expect(byId.get(P.id)?.listingCount).toBe(await listingTotal(P.slug));

    const detail = await request(app)
      .get(`${API}/admin/catalog/categories/${Q.id}`)
      .set('Cookie', session.cookie);
    expect(detail.body.data).toMatchObject({ productCountCache: 0, listingCount: 3 });
  });

  it('never lets a recount that read the catalog before a write overwrite one that read it after (S3)', async () => {
    await outbox.settled();
    const R2 = await category('race-root');
    const A2 = await category('race-a', R2);
    await product('race-1', [A2.id]);
    await categoryService.recomputeProductCounts();
    // A write the next reconcile pass reads.
    await product('race-2', [A2.id]);

    let reached!: () => void;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const realUpdate = categoryRepository.updateCounts.bind(categoryRepository);
    let gated = false;
    vi.spyOn(categoryRepository, 'updateCounts').mockImplementation(async (id, counts) => {
      if (!gated && (id === A2.id || id === R2.id)) {
        gated = true;
        reached();
        await gate;
      }
      return realUpdate(id, counts);
    });

    // Another process recounts (the reconciler): it has read the catalog and is about to write...
    const other = listingReconciler.runOnce(`lc-${tag}-race`);
    await atWrite;
    // ...when a third product is filed and this process asks for its recount.
    await product('race-3', [A2.id]);
    const asked = categoryCountsService.recount();
    // A recount nobody holds back finishes first, as it would in a process of its own.
    await Promise.race([asked, new Promise((resolve) => setTimeout(resolve, 1_500))]);
    release();
    await Promise.all([other, asked]);

    for (const id of [A2.id, R2.id]) {
      expect(await prisma.category.findUniqueOrThrow({ where: { id } })).toMatchObject({
        listingCountCache: 3,
      });
    }
  }, 60_000);
});
