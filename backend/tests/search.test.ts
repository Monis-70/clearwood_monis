import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { search, storage } from '../src/container';
import type {
  SearchDocumentInput,
  SearchDriver,
  SearchHealth,
  SearchQuery,
  SearchResult,
  SearchSuggestion,
} from '../src/drivers/search';
import { SqlSearchDriver, normalise, tokenise } from '../src/drivers/search';
import { catalogEvents } from '../src/events/catalogEvents';
import { adminJobsJob, scheduledJobs } from '../src/jobs/definitions';
import { JobLeaseLostError, runJob, type JobDefinition } from '../src/jobs/jobRunner';
import { passwordService } from '../src/modules/auth/password.service';
import { listingIndexService } from '../src/modules/storefront/listingIndex.service';
import { searchIndexerService } from '../src/modules/storefront/searchIndexer.service';
import { searchDocumentRepository } from '../src/repositories/searchDocument.repository';
import { searchableWhere, storefrontRepository } from '../src/repositories/storefront.repository';
import { categoryService } from '../src/services/category.service';

/**
 * Prompt 7 — the search driver, relevance, synonyms, the index write paths and the analytics
 * that feed the synonym workflow.
 */

const app = createApp();
const API = '/api/v1';
const TEST_PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  header: string;
  csrf: string;
}

async function admin(email: string, roleCode: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Search ${roleCode}`,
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
    .post(`${API}/admin/auth/login`)
    .send({ email, password: TEST_PASSWORD });

  const raw = login.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];

  return {
    header: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

function as(session: Session) {
  return {
    get: (url: string) => request(app).get(url).set('Cookie', session.header),
    post: (url: string) =>
      request(app).post(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf),
    patch: (url: string) =>
      request(app).patch(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf),
    delete: (url: string) =>
      request(app).delete(url).set('Cookie', session.header).set('X-CSRF-Token', session.csrf),
  };
}

async function searchFor(query: string): Promise<{
  slugs: string[];
  normalizedQuery: string;
  expandedTerms: string[];
  total: number;
  queryLogId: string | null;
}> {
  const response = await request(app).get(`${API}/search?q=${encodeURIComponent(query)}&limit=50`);
  expect(response.status).toBe(200);

  return {
    slugs: (response.body.data.products.items as { slug: string }[]).map((item) => item.slug),
    normalizedQuery: response.body.data.normalizedQuery,
    expandedTerms: response.body.data.expandedTerms,
    total: response.body.data.products.totalCount,
    queryLogId: response.body.data.queryLogId,
  };
}

let superAdmin: Session;

beforeAll(async () => {
  superAdmin = await admin('search.super@clearwood.local', 'SUPER_ADMIN');
});

describe('relevance', () => {
  it('ranks an exact title match above a body-only match', async () => {
    const { slugs } = await searchFor('Kabir');
    expect(slugs[0]).toBe('kabir-3-seater-fabric-sofa');
  });

  it('finds a product by its SKU', async () => {
    const { slugs } = await searchFor('CW-SOF-KABIR');
    expect(slugs[0]).toBe('kabir-3-seater-fabric-sofa');
  });

  it('finds products through the category text, ancestors included', async () => {
    const { slugs } = await searchFor('sofas');
    expect(slugs.length).toBeGreaterThan(3);
  });

  it('scores a title hit above the same word appearing only in the body', async () => {
    const result = await search.search({ q: 'recliner', entityTypes: ['PRODUCT'], limit: 20 });
    const top = result.hits[0];

    expect(top).toBeDefined();
    expect(top!.matchedFields).toContain('title');
  });
});

describe('Hindi text (A-189)', () => {
  it('keeps Devanagari vowel signs, the virama and the nukta, so a Hindi word stays one token', () => {
    expect(normalise('सोफा')).toBe('सोफा');
    expect(normalise('पलंग')).toBe('पलंग');
    expect(tokenise('कुर्सी सोफा')).toEqual(['कुर्सी', 'सोफा']);
    // A zero-width joiner shapes a conjunct; it never splits the word.
    expect(normalise('क्\u200dष')).toBe('क्ष');
    // Latin accents still fold, as before.
    expect(normalise('Café Crème')).toBe('cafe creme');
  });

  it('finds a product by its Hindi name, and not by another word that shares a letter', async () => {
    const product = await prisma.product.findFirstOrThrow({
      where: { slug: 'nilgiri-rocking-chair' },
    });

    const rename = await as(superAdmin)
      .patch(`${API}/admin/catalog/products/${product.id}`)
      .send({ name: 'Nilgiri आराम कुर्सी', version: product.version });
    expect(rename.status, JSON.stringify(rename.body)).toBe(200);
    await catalogEvents.settled();

    try {
      const found = await searchFor('कुर्सी');
      expect(found.normalizedQuery).toBe('कुर्सी');
      expect(found.slugs).toContain('nilgiri-rocking-chair');

      // "कीमत" (price) shares only the letter क with "कुर्सी" (chair).
      const unrelated = await searchFor('कीमत');
      expect(unrelated.normalizedQuery).toBe('कीमत');
      expect(unrelated.slugs).not.toContain('nilgiri-rocking-chair');
    } finally {
      await prisma.product.update({ where: { id: product.id }, data: { name: product.name } });
      await searchIndexerService.indexProduct(product.id);
    }
  });
});

describe('synonyms', () => {
  it('expands a two-way entry in both directions', async () => {
    const couch = await searchFor('couch');
    const sofa = await searchFor('sofa');

    expect(couch.expandedTerms).toContain('sofa');
    expect(couch.total).toBeGreaterThan(0);
    expect(sofa.expandedTerms).toContain('couch');
  });

  it('keeps a one-way entry one-way', async () => {
    const leather = await searchFor('leather');
    expect(leather.expandedTerms).toContain('rexine');

    // `rexine` is only a synonym OF leather; it must not drag the whole leather set back in.
    const rexine = await searchFor('rexine');
    expect(rexine.expandedTerms).not.toContain('leather');
  });

  it('uses a freshly created synonym on the very next query', async () => {
    const before = await searchFor('chaarpai');
    expect(before.total).toBe(0);

    await as(superAdmin)
      .post(`${API}/admin/search/synonyms`)
      .send({ term: 'chaarpai', synonyms: ['diwan', 'daybed'], isTwoWay: true })
      .expect(201);

    const after = await searchFor('chaarpai');
    expect(after.total).toBeGreaterThan(0);

    await as(superAdmin).delete(`${API}/admin/search/synonyms/chaarpai`).expect(200);
  });

  it('rejects a duplicate term', async () => {
    const response = await as(superAdmin)
      .post(`${API}/admin/search/synonyms`)
      .send({ term: 'sofa', synonyms: ['couch'] });

    expect(response.status).toBe(409);
    // UX-58: the refusal names the field that clashed.
    expect(response.body.error.details).toMatchObject({ field: 'term' });
  });
});

describe('query hygiene', () => {
  it('refuses a query shorter than SEARCH_MIN_QUERY_LENGTH', async () => {
    const response = await request(app).get(`${API}/search?q=a`);

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('SEARCH_QUERY_TOO_SHORT');
    expect(response.body.error.details).toMatchObject({ field: 'q' });
  });

  it('is inert against SQL injection in q', async () => {
    const before = await prisma.product.count();

    const response = await request(app).get(
      `${API}/search?q=${encodeURIComponent("'; DROP TABLE Product; --")}`,
    );

    expect(response.status).toBe(200);
    // Punctuation is stripped, so what reaches the parameterised query is just words.
    expect(response.body.data.normalizedQuery).toBe('drop table product');
    await expect(prisma.product.count()).resolves.toBe(before);
  });

  it('logs a zero-result query with hasResults false', async () => {
    const term = `zxqvw${Date.now()}`;
    await searchFor(term);

    const log = await prisma.searchQueryLog.findFirstOrThrow({
      where: { rawQuery: term },
      orderBy: { createdAt: 'desc' },
    });

    expect(log.hasResults).toBe(false);
    expect(log.resultCount).toBe(0);
  });

  it('records a click against the query that produced it', async () => {
    const { queryLogId } = await searchFor('sofa');
    expect(queryLogId).not.toBeNull();

    const product = await prisma.product.findFirstOrThrow({
      where: { slug: 'kabir-3-seater-fabric-sofa' },
    });

    const response = await request(app)
      .post(`${API}/search/click`)
      .send({ queryLogId, entityType: 'PRODUCT', entityId: product.id, position: 0 });

    expect(response.status).toBe(202);
    expect(response.body.data.recorded).toBe(true);

    const log = await prisma.searchQueryLog.findUniqueOrThrow({ where: { id: queryLogId! } });
    expect(log.clickedEntityId).toBe(product.id);
  });
});

describe('autocomplete', () => {
  it('suggests products for a prefix', async () => {
    const response = await request(app).get(`${API}/search/suggest?q=sof`);

    expect(response.status).toBe(200);
    const suggestions = response.body.data as { type: string; label: string }[];
    expect(suggestions.length).toBeGreaterThan(0);
  });

  it('returns nothing below the minimum length', async () => {
    const response = await request(app).get(`${API}/search/suggest?q=s`);

    expect(response.status).toBe(200);
    expect(response.body.data).toStrictEqual([]);
  });

  it('gives a product suggestion its THUMB rendition, never the original upload (BC-21)', async () => {
    const response = await request(app).get(`${API}/search/suggest?q=kabir`);
    const product = (
      response.body.data as { type: string; entityId: string | null; imageUrl: string | null }[]
    ).find((row) => row.type === 'PRODUCT' && row.entityId);
    expect(product?.imageUrl).toBeTruthy();

    const primary = await prisma.productMedia.findFirstOrThrow({
      where: { productId: product!.entityId!, role: 'PRIMARY' },
      include: { media: { include: { variants: true } } },
    });
    const thumb = primary.media.variants.find((variant) => variant.label === 'THUMB');
    expect(thumb).toBeDefined();
    expect(product!.imageUrl).toBe(storage.url(thumb!.path));
    expect(product!.imageUrl).not.toBe(storage.url(primary.media.path));
  });
});

describe('the driver interface is what the API depends on', () => {
  it('serves /search through a completely fake driver', async () => {
    const fake: SearchDriver = {
      name: 'sql',
      indexOne: async (_doc: SearchDocumentInput) => true,
      indexMany: async () => 0,
      remove: async () => undefined,
      listDocuments: async () => [],
      indexedIds: async () => new Set<string>(),
      removeStale: async () => 0,
      search: async (query: SearchQuery): Promise<SearchResult> => ({
        hits: [],
        total: 0,
        normalizedQuery: `fake:${query.q}`,
        expandedTerms: ['fake'],
        tookMs: 0,
      }),
      suggest: async (): Promise<SearchSuggestion[]> => [],
      health: async (): Promise<SearchHealth> => ({
        name: 'sql',
        healthy: true,
        documentCount: 0,
      }),
    };

    const container = await import('../src/container');
    const original = container.search;

    Object.defineProperty(container, 'search', { value: fake, configurable: true });

    try {
      const response = await request(app).get(`${API}/search?q=anything`);
      expect(response.status).toBe(200);
      expect(response.body.data.products.totalCount).toBe(0);
    } finally {
      Object.defineProperty(container, 'search', { value: original, configurable: true });
    }
  });

  it('reports health through the interface', async () => {
    const health = await search.health();

    expect(health.name).toBe('sql');
    expect(health.healthy).toBe(true);
    expect(health.documentCount).toBeGreaterThan(0);
  });

  it('is the SQL driver in this configuration', () => {
    expect(search).toBeInstanceOf(SqlSearchDriver);
  });
});

describe('indexing', () => {
  it('skips an unchanged document via its checksum', async () => {
    const product = await prisma.product.findFirstOrThrow({ where: { slug: 'goli-pouffe' } });

    const first = await searchIndexerService.indexProduct(product.id);
    const second = await searchIndexerService.indexProduct(product.id);

    expect(second).toBe(false);
    expect(typeof first).toBe('boolean');
  });

  it('re-indexes a rename and drops the document when the product is unpublished', async () => {
    const product = await prisma.product.findFirstOrThrow({
      where: { slug: 'trikon-nesting-tables' },
    });

    const rename = await as(superAdmin)
      .patch(`${API}/admin/catalog/products/${product.id}`)
      .send({ name: 'Trikon Nesting Tables Renamed', version: product.version });
    expect(rename.status, JSON.stringify(rename.body)).toBe(200);

    await catalogEvents.settled();

    const renamed = await prisma.searchDocument.findFirstOrThrow({
      where: { entityType: 'PRODUCT', entityId: product.id },
    });
    expect(renamed.title).toBe('Trikon Nesting Tables Renamed');

    await as(superAdmin).post(`${API}/admin/catalog/products/${product.id}/unpublish`).expect(200);
    await catalogEvents.settled();

    const gone = await prisma.searchDocument.findFirst({
      where: { entityType: 'PRODUCT', entityId: product.id },
    });
    expect(gone).toBeNull();

    /*
     * Put it back the way we found it. The publish endpoint runs Prompt 5's completeness gate,
     * which seeded fixtures were never asked to satisfy, so the restore is a direct write.
     */
    await prisma.product.update({
      where: { id: product.id },
      data: { name: product.name, status: 'ACTIVE', publishedAt: product.publishedAt },
    });
    await searchIndexerService.indexProduct(product.id);
  });

  it('flips inStock when the last unit leaves', async () => {
    const variant = await prisma.productVariant.findFirstOrThrow({
      where: { product: { slug: 'jugal-loveseat' }, stockQty: { gt: 0 } },
      include: { product: true },
    });

    const before = await prisma.searchDocument.findFirstOrThrow({
      where: { entityType: 'PRODUCT', entityId: variant.productId },
    });
    expect(before.inStock).toBe(true);

    await as(superAdmin)
      .post(`${API}/admin/catalog/variants/${variant.id}/inventory/adjust`)
      .send({ absolute: 0, reason: 'CORRECTION' })
      .expect(200);

    await catalogEvents.settled();

    const after = await prisma.searchDocument.findFirstOrThrow({
      where: { entityType: 'PRODUCT', entityId: variant.productId },
    });
    expect(after.inStock).toBe(false);

    await as(superAdmin)
      .post(`${API}/admin/catalog/variants/${variant.id}/inventory/adjust`)
      .send({ absolute: variant.stockQty, reason: 'CORRECTION' })
      .expect(200);
    await catalogEvents.settled();
  });

  it('updates the indexed price range when a price adjustment changes', async () => {
    const product = await prisma.product.findFirstOrThrow({
      where: { slug: 'veda-armchair' },
    });

    const before = await prisma.searchDocument.findFirstOrThrow({
      where: { entityType: 'PRODUCT', entityId: product.id },
    });

    const adjustment = await prisma.priceAdjustment.create({
      data: {
        name: 'Test index discount',
        scope: 'PRODUCT',
        adjustmentType: 'FIXED_AMOUNT',
        basis: 'BASE',
        priority: 5,
        valuePaise: -100_000,
        productId: product.id,
      },
    });

    await searchIndexerService.indexProduct(product.id);

    const after = await prisma.searchDocument.findFirstOrThrow({
      where: { entityType: 'PRODUCT', entityId: product.id },
    });
    expect(after.minPricePaise).toBe((before.minPricePaise ?? 0) - 100_000);

    await prisma.priceAdjustment.delete({ where: { id: adjustment.id } });
    await searchIndexerService.indexProduct(product.id);
  });

  it('indexes a price range that agrees with the pricing engine', async () => {
    const product = await prisma.product.findFirstOrThrow({ where: { slug: 'goli-pouffe' } });

    const document = await prisma.searchDocument.findFirstOrThrow({
      where: { entityType: 'PRODUCT', entityId: product.id },
    });

    const variants = await prisma.productVariant.findMany({
      where: { productId: product.id, deletedAt: null, isActive: true },
    });

    const quote = await request(app)
      .post(`${API}/pricing/quote`)
      .send({
        items: variants.map((variant) => ({
          productId: product.id,
          variantId: variant.id,
          qty: 1,
        })),
      })
      .expect(200);

    const unitPrices = (quote.body.data.lines as { unitPricePaise: number }[]).map(
      (line) => line.unitPricePaise,
    );

    expect(document.minPricePaise).toBe(Math.min(...unitPrices));
    expect(document.maxPricePaise).toBe(Math.max(...unitPrices));
  });

  it('reindexes idempotently', async () => {
    const first = await searchIndexerService.reindexAll('PRODUCT');
    const second = await searchIndexerService.reindexAll('PRODUCT');

    expect(first.processed).toBe(second.processed);
    expect(second.written).toBe(0);
    expect(second.failed).toBe(0);
  });

  it('pages on the id, so a product unpublished during a rebuild skips none after it (A-206 class)', async () => {
    const searchable = (
      await prisma.product.findMany({
        where: searchableWhere(),
        select: { id: true },
        orderBy: { id: 'asc' },
      })
    ).map((row) => row.id);
    // Two pages at least after the one that loses its product.
    expect(searchable.length).toBeGreaterThan(4);

    const batch = env.SEARCH_INDEX_BATCH;
    (env as { SEARCH_INDEX_BATCH: number }).SEARCH_INDEX_BATCH = 2;
    const built = vi.spyOn(searchIndexerService, 'buildProductDocument');
    const pageEnd = searchable[1]!;
    const unpublished = await prisma.product.findUniqueOrThrow({ where: { id: pageEnd } });

    try {
      await searchIndexerService.reindexAll('PRODUCT', async (processed) => {
        if (processed !== 2) return;
        // The first page's last product is unpublished while the rebuild runs (a direct write:
        // the publish gate is not what this test is about).
        await prisma.product.update({ where: { id: pageEnd }, data: { status: 'DRAFT' } });
      });

      const ids = built.mock.calls.map(([product]) => product.id);
      // Every product searchable when the rebuild began was built, once, the next page's first
      // included.
      expect(ids).toContain(searchable[2]);
      expect([...ids].sort()).toEqual([...searchable].sort());
    } finally {
      built.mockRestore();
      (env as { SEARCH_INDEX_BATCH: number }).SEARCH_INDEX_BATCH = batch;
      await prisma.product.update({
        where: { id: pageEnd },
        data: { status: unpublished.status, publishedAt: unpublished.publishedAt },
      });
      await searchIndexerService.indexProduct(pageEnd);
    }
  });
});

describe('admin search management', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * A-132: the rebuild is queued for the job runner and no longer finishes inside the request. So
   * this test waits for it the way the admin now must - it runs the worker's tick (as the
   * clearwood-worker would) and then reads the job - instead of reading COMPLETED off the 202.
   */
  it('runs a reindex job and reports its progress', async () => {
    const response = await as(superAdmin).post(`${API}/admin/search/reindex?entityType=BRAND`);

    expect(response.status).toBe(202);
    await runJob(adminJobsJob, { owner: 'search-test-worker' });

    const job = await as(superAdmin).get(`${API}/admin/search/jobs/${response.body.data.id}`);
    expect(job.status).toBe(200);
    expect(job.body.data.status).toBe('COMPLETED');
    expect(job.body.data.entityType).toBe('BRAND');
  });

  it('answers 202 before the rebuild runs, and the job runner rebuilds it (A-132)', async () => {
    const reindexAll = vi.spyOn(searchIndexerService, 'reindexAll');

    const response = await as(superAdmin).post(`${API}/admin/search/reindex?entityType=BRAND`);

    expect(response.status).toBe(202);
    expect(response.body.data).toMatchObject({
      status: 'PENDING',
      entityType: 'BRAND',
      isFull: false,
      startedAt: null,
      finishedAt: null,
      kind: 'search.reindex',
      progress: null,
      result: null,
      error: null,
    });
    expect(response.body.data.queuedAt).toEqual(expect.any(String));
    // Nothing was rebuilt inside the request.
    expect(reindexAll).not.toHaveBeenCalled();
    const id = response.body.data.id as string;

    // The same rebuild asked for again - through either form - is the same job, queued once.
    const again = await as(superAdmin).post(`${API}/admin/search/reindex?entityType=BRAND`);
    expect(again.body.data.id).toBe(id);
    const form = await as(superAdmin)
      .post(`${API}/admin/jobs`)
      .send({ kind: 'search.reindex', options: { entityType: 'BRAND' } });
    expect(form.status, JSON.stringify(form.body)).toBe(202);
    expect(form.body.data).toMatchObject({ id, kind: 'search.reindex', status: 'QUEUED' });

    const run = await runJob(adminJobsJob, { owner: 'search-test-worker' });
    expect(run.result?.ran).toEqual({ id, kind: 'search.reindex', outcome: 'SUCCEEDED' });
    expect(reindexAll).toHaveBeenCalledTimes(1);

    const job = (await as(superAdmin).get(`${API}/admin/search/jobs/${id}`)).body.data;
    expect(job).toMatchObject({ status: 'COMPLETED', entityType: 'BRAND', failed: 0, error: null });
    expect(job.result).toMatchObject({ failed: 0, errors: [] });
    expect(job.finishedAt).toEqual(expect.any(String));
    const viaForm = (await as(superAdmin).get(`${API}/admin/jobs/${id}`)).body.data;
    expect(viaForm).toMatchObject({ id, status: 'SUCCEEDED', result: job.result, error: null });
  });

  it('records a rebuild that fails on both its rows, with a stable code (A-132)', async () => {
    vi.spyOn(searchIndexerService, 'reindexAll').mockRejectedValueOnce(new Error('index offline'));

    const response = await as(superAdmin).post(`${API}/admin/search/reindex?entityType=BRAND`);
    await runJob(adminJobsJob, { owner: 'search-test-worker' });

    const id = response.body.data.id as string;
    const job = (await as(superAdmin).get(`${API}/admin/search/jobs/${id}`)).body.data;
    expect(job).toMatchObject({
      status: 'FAILED',
      errors: ['index offline'],
      error: { code: 'JOB_FAILED' },
    });
    const viaForm = (await as(superAdmin).get(`${API}/admin/jobs/${id}`)).body.data;
    expect(viaForm).toMatchObject({ status: 'FAILED', error: { code: 'JOB_FAILED' } });
  });

  it('fails a rebuild that could not index every product with REINDEX_INCOMPLETE (A-132)', async () => {
    vi.spyOn(searchIndexerService, 'buildProductDocument').mockRejectedValueOnce(
      new Error('broken product'),
    );

    const response = await as(superAdmin).post(`${API}/admin/search/reindex?entityType=PRODUCT`);
    await runJob(adminJobsJob, { owner: 'search-test-worker' });

    const id = response.body.data.id as string;
    const job = (await as(superAdmin).get(`${API}/admin/search/jobs/${id}`)).body.data;
    expect(job).toMatchObject({
      status: 'FAILED',
      failed: 1,
      error: { code: 'REINDEX_INCOMPLETE' },
    });
    // G1: the others were indexed, and the one that was not is named.
    expect(job.processed).toBeGreaterThan(1);
    expect(job.result).toMatchObject({
      failed: 1,
      errors: [expect.stringContaining('broken product')],
    });
    expect(job.progress).toEqual({ processed: job.processed, total: job.total });
  });

  it('lists recent reindex jobs with the job form fields, rows from before it included (A-132)', async () => {
    const older = await prisma.searchIndexJob.create({
      data: {
        status: 'FAILED',
        entityType: 'PAGE',
        total: 3,
        processed: 3,
        failed: 1,
        errorsJson: JSON.stringify(['help-article: broken']),
        startedAt: new Date(),
        finishedAt: new Date(),
      },
    });

    const listed = await as(superAdmin).get(`${API}/admin/search/jobs`);
    expect(listed.status).toBe(200);
    const jobs = listed.body.data as { id: string; kind: string; result: unknown }[];
    expect(jobs.find((job) => job.id === older.id)).toMatchObject({
      kind: 'search.reindex',
      queuedAt: older.createdAt.toISOString(),
      progress: { processed: 3, total: 3 },
      result: null,
      error: { code: 'REINDEX_FAILED', message: 'help-article: broken' },
    });
    // The rebuilds this file queued carry their job's result.
    expect(jobs.some((job) => job.id !== older.id && job.result !== null)).toBe(true);
    expect(jobs.every((job) => job.kind === 'search.reindex')).toBe(true);
  });

  it('reports top queries, zero-result queries and a CTR', async () => {
    await searchFor('sofa');
    await searchFor(`nothinglikethis${Date.now()}`);

    const response = await as(superAdmin).get(`${API}/admin/search/analytics?days=30&limit=10`);

    expect(response.status).toBe(200);
    expect(response.body.data.topQueries.length).toBeGreaterThan(0);
    expect(response.body.data.zeroResultQueries.length).toBeGreaterThan(0);
    expect(response.body.data.totals.searches).toBeGreaterThan(0);
    expect(response.body.data.trend.length).toBeGreaterThan(0);
  });

  it('counts the search trend by IST day (A-035 class)', async () => {
    const query = `istday${Date.now()}`;
    // 31 March 2027 14:00 IST, and 1 April 2027 00:30 IST (still 31 March in UTC).
    await prisma.searchQueryLog.createMany({
      data: [new Date('2027-03-31T08:30:00.000Z'), new Date('2027-03-31T19:00:00.000Z')].map(
        (createdAt) => ({
          rawQuery: query,
          normalizedQuery: query,
          resultCount: 1,
          hasResults: true,
          createdAt,
        }),
      ),
    });

    const response = await as(superAdmin).get(`${API}/admin/search/analytics?days=30&limit=10`);
    const trend = response.body.data.trend as { date: string; searches: number }[];

    expect(response.status).toBe(200);
    expect(trend.find((day) => day.date === '2027-03-31')?.searches).toBe(1);
    expect(trend.find((day) => day.date === '2027-04-01')?.searches).toBe(1);
  });

  it('shows what was indexed for one product', async () => {
    const product = await prisma.product.findFirstOrThrow({ where: { slug: 'goli-pouffe' } });
    const response = await as(superAdmin).get(
      `${API}/admin/catalog/products/${product.id}/search-document`,
    );

    expect(response.status).toBe(200);
    expect(response.body.data.stored.title).toBe(product.name);

    // G1: two null/empty checksums also match, which would prove nothing about the rebuild.
    expect(response.body.data.stored.checksum).toMatch(/^[0-9a-f]{16,}$/);
    expect(response.body.data.rebuilt.checksum).toBe(response.body.data.stored.checksum);
  });
});

/* ------------------------------------------- A-054: the rebuild and the reconciler */

/** What the index holds, per entity type. */
async function documentCounts(): Promise<Record<string, number>> {
  const rows = await prisma.searchDocument.groupBy({ by: ['entityType'], _count: { _all: true } });
  return Object.fromEntries(rows.map((row) => [row.entityType, row._count._all]));
}

function documentsOf(entityType: string, entityId: string): Promise<number> {
  return prisma.searchDocument.count({ where: { entityType, entityId } });
}

/** A rebuild as staff start it: queued by the route, run by the worker's tick, then read. */
async function rebuild(query: string, owner: string) {
  const queued = await as(superAdmin).post(`${API}/admin/search/reindex${query}`);
  expect(queued.status, JSON.stringify(queued.body)).toBe(202);
  await runJob(adminJobsJob, { owner });
  const read = await as(superAdmin).get(`${API}/admin/search/jobs/${queued.body.data.id}`);
  expect(read.status).toBe(200);
  return read.body.data as Record<string, unknown> & {
    id: string;
    status: string;
    errors: string[];
    result: Record<string, unknown> | null;
  };
}

/** SEARCH_INDEX_BATCH for one test; call what it returns to put it back. */
function withBatch(size: number): () => void {
  const previous = env.SEARCH_INDEX_BATCH;
  (env as { SEARCH_INDEX_BATCH: number }).SEARCH_INDEX_BATCH = size;
  return () => {
    (env as { SEARCH_INDEX_BATCH: number }).SEARCH_INDEX_BATCH = previous;
  };
}

/** A product taken off sale by a write whose search document never followed (a lost event). */
async function offSaleBehindSearch(): Promise<{ id: string; restore: () => Promise<void> }> {
  const product = await prisma.product.findFirstOrThrow({
    where: { ...searchableWhere(), slug: { notIn: ['kabir-3-seater-fabric-sofa', 'goli-pouffe'] } },
    orderBy: { id: 'desc' },
  });
  await prisma.product.update({ where: { id: product.id }, data: { status: 'DRAFT' } });
  return {
    id: product.id,
    restore: async () => {
      await prisma.product.update({ where: { id: product.id }, data: { status: product.status } });
      await searchIndexerService.indexProduct(product.id);
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the rebuild never empties the index (A-054)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps every document when a full rebuild stops before it writes one, and completes when run again', async () => {
    await searchIndexerService.reindexAll();
    const before = await documentCounts();
    // G1: the index holds products, categories and pages before the rebuild starts.
    expect(before.PRODUCT).toBeGreaterThan(4);
    expect(before.CATEGORY).toBeGreaterThan(0);
    expect(before.PAGE).toBeGreaterThan(0);

    vi.spyOn(listingIndexService, 'rebuildAll').mockRejectedValueOnce(
      new Error('the database went away'),
    );
    const stopped = await rebuild('?full=true', 'a054-full');
    expect(stopped).toMatchObject({ status: 'FAILED', isFull: true });
    expect(stopped.queuedAt).toEqual(expect.any(String));

    // Search never went empty: every document is still there, and a product is found by its name.
    expect(await documentCounts()).toEqual(before);
    expect((await searchFor('Kabir')).slugs[0]).toBe('kabir-3-seater-fabric-sofa');

    const done = await rebuild('?full=true', 'a054-full');
    expect(done).toMatchObject({ status: 'COMPLETED', failed: 0, error: null });
    expect(await documentCounts()).toEqual(before);
  });

  it('answers from the previous documents half-way through, and the rebuild run again drops a product off sale', async () => {
    await searchIndexerService.reindexAll('PRODUCT');
    const products = await prisma.searchDocument.count({ where: { entityType: 'PRODUCT' } });
    expect(products).toBeGreaterThan(4);
    const gone = await offSaleBehindSearch();
    expect(await documentsOf('PRODUCT', gone.id)).toBe(1);

    const restoreBatch = withBatch(2);
    const realPage = storefrontRepository.findIndexable.bind(storefrontRepository);
    let pages = 0;
    let during: { documents: number; found: string[] } | null = null;
    const page = vi
      .spyOn(storefrontRepository, 'findIndexable')
      .mockImplementation(async (afterId, take) => {
        pages += 1;
        if (pages === 2) {
          // Half-way: what search answers while the rebuild is under way, just before it stops.
          during = {
            documents: await prisma.searchDocument.count({ where: { entityType: 'PRODUCT' } }),
            found: (await searchFor('Kabir')).slugs,
          };
          throw new Error('the worker stopped');
        }
        return realPage(afterId, take);
      });

    try {
      const stopped = await rebuild('?entityType=PRODUCT&full=true', 'a054-half');
      expect(stopped.status).toBe('FAILED');
      expect(during).toEqual({
        documents: products,
        found: expect.arrayContaining(['kabir-3-seater-fabric-sofa']),
      });
      expect(await prisma.searchDocument.count({ where: { entityType: 'PRODUCT' } })).toBe(
        products,
      );
      page.mockRestore();

      const done = await rebuild('?entityType=PRODUCT&full=true', 'a054-half');
      expect(done).toMatchObject({
        status: 'COMPLETED',
        failed: 0,
        total: products - 1,
        processed: products - 1,
      });
      expect(done.result).toMatchObject({ written: products - 1, deleted: 1 });
      expect(await documentsOf('PRODUCT', gone.id)).toBe(0);
      expect(await prisma.searchDocument.count({ where: { entityType: 'PRODUCT' } })).toBe(
        products - 1,
      );
    } finally {
      restoreBatch();
      await gone.restore();
    }
  });

  it('carries on from the last page it finished when its worker died, never from the start', async () => {
    const ids = (
      await prisma.product.findMany({
        where: searchableWhere(),
        select: { id: true },
        orderBy: { id: 'asc' },
      })
    ).map((row) => row.id);
    expect(ids.length).toBeGreaterThan(6);

    const restoreBatch = withBatch(2);
    const realPage = storefrontRepository.findIndexable.bind(storefrontRepository);
    let pages = 0;
    const page = vi
      .spyOn(storefrontRepository, 'findIndexable')
      .mockImplementation(async (afterId, take) => {
        pages += 1;
        // The second page takes over a second, so the job stores where it got to after it...
        if (pages === 2) await sleep(1_100);
        // ...and the worker dies asking for the third.
        if (pages === 3) throw new JobLeaseLostError('search.reindex');
        return realPage(afterId, take);
      });
    const built = vi.spyOn(searchIndexerService, 'buildProductDocument');

    try {
      const queued = await as(superAdmin).post(`${API}/admin/search/reindex?entityType=PRODUCT`);
      const id = queued.body.data.id as string;
      const first = await runJob(adminJobsJob, { owner: 'a054-died' });
      expect(first.result?.ran).toEqual({ id, kind: 'search.reindex', outcome: 'LEASE_LOST' });

      // While it waits, the job answers how far it got - and nothing else.
      const waiting = (await as(superAdmin).get(`${API}/admin/jobs/${id}`)).body.data;
      expect(waiting.status).toBe('RUNNING');
      expect(waiting.progress).toEqual({ processed: 4, total: ids.length });

      // Its lease runs out: the next tick queues it again, and it carries on after the fourth.
      page.mockRestore();
      built.mockClear();
      await prisma.adminJob.update({
        where: { id },
        data: { leaseExpiresAt: new Date(Date.now() - 1_000) },
      });
      const second = await runJob(adminJobsJob, { owner: 'a054-alive' });
      expect(second.result).toMatchObject({ requeued: 1, ran: { id, outcome: 'SUCCEEDED' } });

      expect(built.mock.calls.map(([product]) => product.id)).toEqual(ids.slice(4));
      const job = (await as(superAdmin).get(`${API}/admin/search/jobs/${id}`)).body.data;
      expect(job).toMatchObject({
        status: 'COMPLETED',
        total: ids.length,
        processed: ids.length,
        failed: 0,
      });
    } finally {
      restoreBatch();
    }
  });

  it("writes every other entity when one entity's document cannot be written, and keeps that one's", async () => {
    const live = await categoryService.liveIds();
    const victim = await prisma.category.findFirstOrThrow({
      where: { id: { in: [...live] } },
      orderBy: { id: 'asc' },
    });
    const kept = await prisma.searchDocument.findFirstOrThrow({
      where: { entityType: 'CATEGORY', entityId: victim.id },
    });
    const realUpsert = searchDocumentRepository.upsert.bind(searchDocumentRepository);
    vi.spyOn(searchDocumentRepository, 'upsert').mockImplementation(async (doc) => {
      if (doc.entityId === victim.id) throw new Error('Data too long for column');
      return realUpsert(doc);
    });

    const job = await rebuild('?entityType=CATEGORY&full=true', 'a054-one');

    expect(job).toMatchObject({
      status: 'FAILED',
      failed: 1,
      total: live.size,
      processed: live.size,
      error: { code: 'REINDEX_INCOMPLETE' },
    });
    expect(job.errors).toEqual([`category ${victim.slug}: Data too long for column`]);
    expect(job.result).toMatchObject({ written: live.size - 1, failed: 1 });
    // G1: the others were all written; the one that could not be keeps the document it had.
    expect(live.size).toBeGreaterThan(2);
    expect(
      await prisma.searchDocument.findFirst({
        where: { entityType: 'CATEGORY', entityId: victim.id },
      }),
    ).toMatchObject({ checksum: kept.checksum });
  });

  it('counts every entity type it rebuilds, not only products (BC-71)', async () => {
    const brands = await prisma.brand.count({ where: { deletedAt: null, isActive: true } });
    expect(brands).toBeGreaterThan(0);

    const job = await rebuild('?entityType=BRAND', 'bc71');

    expect(job).toMatchObject({ status: 'COMPLETED', total: brands, processed: brands });
    expect(job.progress).toEqual({ processed: brands, total: brands });
    expect(job.result).toMatchObject({
      total: brands,
      processed: brands,
      entities: { BRAND: { total: brands, processed: brands, failed: 0 } },
    });
  });

  it('never removes a document written after it read that its entity no longer qualifies', async () => {
    await searchIndexerService.reindexAll('PRODUCT');
    const product = await prisma.product.findFirstOrThrow({
      where: { slug: 'kabir-3-seater-fabric-sofa' },
    });

    /** A stale answer: the product left off, while its document is written again meanwhile. */
    const staleAnswer = async (live: string[]): Promise<string[]> => {
      if (!live.includes(product.id)) return live;
      await sleep(5);
      await prisma.searchDocument.updateMany({
        where: { entityType: 'PRODUCT', entityId: product.id },
        data: { indexedAt: new Date() },
      });
      return live.filter((id) => id !== product.id);
    };
    // Whichever read of what is searchable the prune makes.
    const realAmong = storefrontRepository.searchableIdsAmong?.bind(storefrontRepository);
    if (realAmong) {
      vi.spyOn(storefrontRepository, 'searchableIdsAmong').mockImplementation(async (ids) =>
        staleAnswer(await realAmong(ids)),
      );
    }
    const realAll = storefrontRepository.listIndexableIds.bind(storefrontRepository);
    vi.spyOn(storefrontRepository, 'listIndexableIds').mockImplementation(async () =>
      staleAnswer(await realAll()),
    );

    await searchIndexerService.reindexAll('PRODUCT');

    expect(await documentsOf('PRODUCT', product.id)).toBe(1);
  });
});

describe('the search reconciler (A-054)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const reconcileJob = () =>
    scheduledJobs().find((entry) => entry.code === 'search-reconcile') as
      JobDefinition<Record<string, unknown>, never> | undefined;

  it('writes the documents missing for what is findable and removes those left for what is not', async () => {
    const job = reconcileJob();
    expect(job, 'a scheduled search-reconcile job').toBeDefined();
    await searchIndexerService.reindexAll();

    const tag = Math.random().toString(36).slice(2, 8);
    const lost = await prisma.product.findFirstOrThrow({
      where: { slug: 'kabir-3-seater-fabric-sofa' },
    });
    const category = await prisma.category.findFirstOrThrow({
      where: { id: { in: [...(await categoryService.liveIds())] } },
      orderBy: { id: 'desc' },
    });
    await prisma.searchDocument.deleteMany({ where: { entityId: { in: [lost.id, category.id] } } });
    const offSale = await offSaleBehindSearch();
    const brand = await prisma.brand.create({ data: { name: `Gone ${tag}`, slug: `gone-${tag}` } });
    await searchIndexerService.indexBrands();
    await prisma.brand.update({ where: { id: brand.id }, data: { deletedAt: new Date() } });
    expect(await documentsOf('BRAND', brand.id)).toBe(1);

    try {
      const run = await runJob(job!, { owner: 'reconcile-test', force: true });

      expect(run.ran).toBe(true);
      expect(run.result).toMatchObject({
        unfinished: false,
        failed: 0,
        entities: {
          PRODUCT: { missing: 1, repaired: 1, orphaned: 1, removed: 1 },
          CATEGORY: { missing: 1, repaired: 1, orphaned: 0, removed: 0 },
          BRAND: { missing: 0, orphaned: 1, removed: 1 },
        },
      });
      expect(await documentsOf('PRODUCT', lost.id)).toBe(1);
      expect(await documentsOf('CATEGORY', category.id)).toBe(1);
      expect(await documentsOf('PRODUCT', offSale.id)).toBe(0);
      expect(await documentsOf('BRAND', brand.id)).toBe(0);
      expect((await searchFor('Kabir')).slugs[0]).toBe('kabir-3-seater-fabric-sofa');

      // Its run is the job's: on its own row, with what it found.
      const task = await prisma.maintenanceTask.findUniqueOrThrow({
        where: { name: 'search-reconcile' },
      });
      expect(task.runCount).toBeGreaterThanOrEqual(1);
      expect(JSON.parse(task.lastResultJson ?? '{}')).toMatchObject({ repaired: 2, removed: 2 });
    } finally {
      await offSale.restore();
      await prisma.brand.delete({ where: { id: brand.id } });
    }
  });

  it('repairs at most its bound a run and counts the rest, and stops at its time', async () => {
    expect(reconcileJob(), 'a scheduled search-reconcile job').toBeDefined();
    await searchIndexerService.reindexAll('PRODUCT');
    const two = await prisma.product.findMany({
      where: searchableWhere(),
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 2,
    });
    await prisma.searchDocument.deleteMany({
      where: { entityType: 'PRODUCT', entityId: { in: two.map((row) => row.id) } },
    });

    const bounded = await searchIndexerService.reconcile({ maxRepairs: 1 });
    expect(bounded.entities.PRODUCT).toMatchObject({ missing: 2, repaired: 1 });

    const late = await searchIndexerService.reconcile({ stopAt: Date.now() - 1 });
    expect(late).toMatchObject({ unfinished: true, checked: 0, repaired: 0 });

    const rest = await searchIndexerService.reconcile();
    expect(rest.entities.PRODUCT).toMatchObject({ missing: 1, repaired: 1 });
    for (const row of two) expect(await documentsOf('PRODUCT', row.id)).toBe(1);
  });
});
