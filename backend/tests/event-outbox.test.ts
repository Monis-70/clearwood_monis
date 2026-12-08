import { randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BLOCK_REGISTRY } from '@shared/cms/blockRegistry';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { logger } from '../src/config/logger';
import { prisma } from '../src/config/prisma';
import { search } from '../src/container';
import { catalogEvents } from '../src/events/catalogEvents';
import {
  CATEGORY_FAST_PATH_LIMIT,
  PRODUCT_FAST_PATH_LIMIT,
  catalogOutbox,
} from '../src/events/catalogOutbox';
import { outbox, runInTransaction, type OutboxEventInput } from '../src/events/outbox';
import { deliver, retryDelayMs, startOutboxDelivery } from '../src/events/outboxDelivery';
import { passwordService } from '../src/modules/auth/password.service';
import { listingReconciler } from '../src/modules/storefront/listingReconciler.service';
import { searchIndexerService } from '../src/modules/storefront/searchIndexer.service';
import { outboxRepository } from '../src/repositories/outbox.repository';
import { productStatRepository } from '../src/repositories/searchAnalytics.repository';

import { goLive } from './helpers/livePage';

/**
 * A-129 - the transactional outbox: a row written with the business write, delivered after the
 * commit by one leased path (the API's fast path and the worker's drain alike), acknowledged only
 * by the claim that holds it, retried with back-off, DEAD after its bounded attempts.
 *
 * The subject is the `content.changed` topic, whose handler makes published pages searchable
 * (`searchIndexerService.indexPages`), so "delivered" is checked where a shopper would see it: the
 * search index.
 */

const TAG = randomBytes(4).toString('hex');
let sequence = 0;

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Walnut-Rosewood-2031';
let token = '';

const admin = {
  get: (url: string) =>
    request(app).get(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`),
  post: (url: string, body: object = {}) =>
    request(app).post(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`).send(body),
  patch: (url: string, body: object = {}) =>
    request(app).patch(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`).send(body),
};

function expectOk(response: request.Response, status = 200) {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  return response.body.data;
}

/** A published page the search index has not heard of yet. */
async function newPage(): Promise<{ id: string; title: string }> {
  sequence += 1;
  const title = `Outbox probe ${TAG} number ${sequence}`;
  const page = await prisma.page.create({
    data: {
      slug: `outbox-probe-${TAG}-${sequence}`,
      title,
      status: 'PUBLISHED',
      publishedAt: new Date(Date.now() - 60_000),
    },
    select: { id: true, title: true, slug: true },
  });
  // D3: live through its live revision, which these rows become (no outbox row is written).
  await goLive(page.slug);
  return { id: page.id, title: page.title };
}

async function searchable(page: { id: string; title: string }): Promise<boolean> {
  const result = await search.search({ q: page.title, entityTypes: ['PAGE'], limit: 20 });
  return result.hits.some((hit) => hit.entityId === page.id);
}

function contentEvent(pageId: string, dedupeKey?: string): OutboxEventInput<'content.changed'> {
  return {
    topic: 'content.changed',
    aggregateType: 'Page',
    aggregateId: pageId,
    payload: { reason: 'page-write' },
    ...(dedupeKey ? { dedupeKey } : {}),
  };
}

/** Enqueued in a committed transaction and NOT handed to a delivery: a crash right after it. */
async function enqueueOnly(...events: OutboxEventInput[]): Promise<string[]> {
  return runInTransaction((tx) => outbox.enqueue(tx, ...events), { deliverAfterCommit: false });
}

function row(id: string) {
  return prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
}

/** A clock `ms` ahead of now: what the worker sees once a back-off or a lease has passed. */
function ahead(ms: number): () => Date {
  return () => new Date(Date.now() + ms);
}

beforeAll(async () => {
  // This file's database starts with whatever the seed's services enqueued: not ours to deliver.
  await prisma.outboxEvent.deleteMany({});
  startOutboxDelivery();

  const email = `outbox.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  await prisma.adminUser.create({
    data: {
      email,
      name: 'Outbox admin',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(PASSWORD),
      roles: { create: { roleId: role.id } },
    },
  });
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  token = expectOk(login).tokens.accessToken as string;
});

beforeEach(async () => {
  await outbox.settled();
  // Each test delivers only its own rows: what an earlier one left waiting is not its business.
  await prisma.outboxEvent.deleteMany({ where: { status: 'PENDING' } });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('enqueue (A-129)', () => {
  it('commits the row with the business write, and never without it', async () => {
    const page = await newPage();

    await expect(
      runInTransaction(async (tx) => {
        await outbox.enqueue(tx, contentEvent(page.id));
        throw new Error('the business write failed');
      }),
    ).rejects.toThrow('the business write failed');
    expect(await prisma.outboxEvent.count({ where: { aggregateId: page.id } })).toBe(0);

    const [id] = await enqueueOnly(contentEvent(page.id));
    expect(await row(id!)).toMatchObject({
      topic: 'content.changed',
      aggregateType: 'Page',
      aggregateId: page.id,
      status: 'PENDING',
      attempts: 0,
      leaseOwner: null,
    });
  });

  it('skips a second enqueue of the same dedupe key instead of failing the write', async () => {
    const page = await newPage();
    const key = `content.changed:${page.id}:once`;

    const first = await enqueueOnly(contentEvent(page.id, key));
    const second = await enqueueOnly(contentEvent(page.id, key));

    expect(first).toHaveLength(1);
    expect(second).toEqual([]);
    expect(await prisma.outboxEvent.count({ where: { dedupeKey: key } })).toBe(1);
  });

  it('refuses a transaction it did not open, so no write can enqueue outside one', async () => {
    const page = await newPage();

    await expect(
      prisma.$transaction((tx) => outbox.enqueue(tx as never, contentEvent(page.id))),
    ).rejects.toThrow('runInTransaction');
    expect(await prisma.outboxEvent.count({ where: { aggregateId: page.id } })).toBe(0);
  });
});

describe('delivery (A-129)', () => {
  it('loses nothing to a crash between the commit and the delivery: the drain delivers it', async () => {
    const page = await newPage();
    const [id] = await enqueueOnly(contentEvent(page.id));

    expect(await searchable(page)).toBe(false);

    const run = await deliver({ owner: 'worker', includeWorkerOnly: true });

    expect(run.delivered).toBe(1);
    expect(await row(id!)).toMatchObject({
      status: 'DONE',
      attempts: 1,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null,
    });
    expect((await row(id!)).deliveredAt).toBeInstanceOf(Date);
    expect(await searchable(page)).toBe(true);
  });

  it('delivers right after the commit outside a request, and settled() waits for it', async () => {
    const page = await newPage();

    const [id] = await runInTransaction((tx) => outbox.enqueue(tx, contentEvent(page.id)));
    await outbox.settled();

    expect(await row(id!)).toMatchObject({ status: 'DONE', attempts: 1 });
    expect(await searchable(page)).toBe(true);
  });

  it('runs the handler once when the fast path and the drain race for the same row', async () => {
    const page = await newPage();
    const [id] = await enqueueOnly(contentEvent(page.id));

    const original = searchIndexerService.indexPages.bind(searchIndexerService);
    const calls = vi.spyOn(searchIndexerService, 'indexPages').mockImplementation(async () => {
      // Long enough for the loser to reach its claim while the winner still holds the row.
      await new Promise((resolve) => setTimeout(resolve, 150));
      return original();
    });

    const [fastPath, drain] = await Promise.all([
      deliver({ owner: 'api', ids: [id!], includeWorkerOnly: false }),
      deliver({ owner: 'worker', includeWorkerOnly: true }),
    ]);

    expect(calls).toHaveBeenCalledTimes(1);
    expect(fastPath.delivered + drain.delivered).toBe(1);
    expect(fastPath.claimed + drain.claimed).toBe(1);
    expect(await row(id!)).toMatchObject({ status: 'DONE', attempts: 1, leaseOwner: null });
    expect(await searchable(page)).toBe(true);
  });

  it('lets no claim settle a row it no longer holds', async () => {
    const page = await newPage();
    const [id] = await enqueueOnly(contentEvent(page.id));
    const now = new Date();
    const lease = env.OUTBOX_LEASE_SECONDS * 1_000;
    const topics = ['content.changed'];
    const scope = { topics, includeWorkerOnly: true, ids: [id!] };

    expect(
      await outboxRepository.claim({
        token: 'stale-claim',
        now,
        leaseUntil: new Date(now.getTime() + lease),
        limit: 1,
        ...scope,
      }),
    ).toBe(1);

    // A live lease keeps the row from every other claim.
    expect(
      await outboxRepository.claim({
        token: 'too-early',
        now,
        leaseUntil: new Date(now.getTime() + lease),
        limit: 1,
        ...scope,
      }),
    ).toBe(0);

    // Once it expired, another claim takes it over.
    const later = new Date(now.getTime() + lease + 1_000);
    expect(
      await outboxRepository.claim({
        token: 'current-claim',
        now: later,
        leaseUntil: new Date(later.getTime() + lease),
        limit: 1,
        ...scope,
      }),
    ).toBe(1);

    expect(await outboxRepository.markDone(id!, 'stale-claim', later)).toBe(false);
    expect(
      await outboxRepository.markFailed(id!, 'stale-claim', {
        dead: true,
        nextAttemptAt: later,
        error: 'stale',
      }),
    ).toBe(false);
    expect(await row(id!)).toMatchObject({
      status: 'PENDING',
      leaseOwner: 'current-claim',
      attempts: 2,
      lastError: null,
    });

    expect(await outboxRepository.markDone(id!, 'current-claim', later)).toBe(true);
    expect(await row(id!)).toMatchObject({ status: 'DONE', leaseOwner: null });
  });

  it('leaves a delivery that outlived its lease to the claim that took the row over', async () => {
    const page = await newPage();
    const [id] = await enqueueOnly(contentEvent(page.id));

    const original = searchIndexerService.indexPages.bind(searchIndexerService);
    const gates: (() => void)[] = [];
    vi.spyOn(searchIndexerService, 'indexPages').mockImplementation(async () => {
      await new Promise<void>((resolve) => gates.push(resolve));
      return original();
    });

    const slow = deliver({ owner: 'slow', ids: [id!], includeWorkerOnly: true });
    await vi.waitFor(() => expect(gates).toHaveLength(1));

    // The slow claim's lease has run out by the worker's clock: it takes the row over.
    const takeover = deliver({
      owner: 'takeover',
      includeWorkerOnly: true,
      now: ahead(env.OUTBOX_LEASE_SECONDS * 1_000 + 1_000),
    });
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    const holder = (await row(id!)).leaseOwner;
    expect(holder).toMatch(/^takeover:/);

    // The slow one finishes first, while the row is still PENDING under the takeover's claim.
    gates[0]!();
    const stale = await slow;
    expect(stale).toMatchObject({ delivered: 0, leaseLost: 1 });
    expect(await row(id!)).toMatchObject({ status: 'PENDING', leaseOwner: holder });

    gates[1]!();
    expect((await takeover).delivered).toBe(1);
    expect(await row(id!)).toMatchObject({ status: 'DONE', attempts: 2, leaseOwner: null });
  });

  it('retries a failed delivery after its back-off, then delivers it', async () => {
    const page = await newPage();
    const [id] = await enqueueOnly(contentEvent(page.id));
    vi.spyOn(searchIndexerService, 'indexPages').mockRejectedValueOnce(new Error('index offline'));

    const failed = await deliver({ owner: 'worker', includeWorkerOnly: true });

    expect(failed.retried).toBe(1);
    const waiting = await row(id!);
    expect(waiting).toMatchObject({ status: 'PENDING', attempts: 1, leaseOwner: null });
    expect(waiting.lastError).toContain('index offline');
    const delay = waiting.nextAttemptAt.getTime() - Date.now();
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(env.OUTBOX_RETRY_BASE_SECONDS * 1_000);
    expect(await searchable(page)).toBe(false);

    // Not due yet: nobody takes it.
    expect((await deliver({ owner: 'worker', includeWorkerOnly: true })).claimed).toBe(0);

    const retried = await deliver({
      owner: 'worker',
      includeWorkerOnly: true,
      now: ahead(env.OUTBOX_RETRY_BASE_SECONDS * 1_000 + 1_000),
    });

    expect(retried.delivered).toBe(1);
    expect(await row(id!)).toMatchObject({ status: 'DONE', attempts: 2, lastError: null });
    expect(await searchable(page)).toBe(true);
  });

  it('marks the row DEAD after its bounded attempts, at error level, and stops claiming it', async () => {
    const page = await newPage();
    const [id] = await enqueueOnly(contentEvent(page.id));
    vi.spyOn(searchIndexerService, 'indexPages').mockRejectedValue(new Error('index offline'));
    const errors = vi.spyOn(logger, 'error');

    let clock = Date.now();
    for (let attempt = 1; attempt <= env.OUTBOX_MAX_ATTEMPTS; attempt += 1) {
      const run = await deliver({
        owner: 'worker',
        includeWorkerOnly: true,
        now: () => new Date(clock),
      });
      expect(run.claimed, `attempt ${attempt}`).toBe(1);
      clock += env.OUTBOX_RETRY_MAX_SECONDS * 1_000 + 1_000;
    }

    const dead = await row(id!);
    expect(dead).toMatchObject({
      status: 'DEAD',
      attempts: env.OUTBOX_MAX_ATTEMPTS,
      leaseOwner: null,
    });
    expect(dead.lastError).toContain('index offline');
    expect(
      errors.mock.calls.some(
        ([context, message]) =>
          (context as { outboxId?: string }).outboxId === id && String(message).includes('DEAD'),
      ),
    ).toBe(true);

    const after = await deliver({
      owner: 'worker',
      includeWorkerOnly: true,
      now: () => new Date(clock),
    });
    expect(after.claimed).toBe(0);
    expect((await row(id!)).attempts).toBe(env.OUTBOX_MAX_ATTEMPTS);
  });

  it('gives back the rows its time budget did not reach, without charging the attempt', async () => {
    const pages = [await newPage(), await newPage(), await newPage()];
    const ids = await enqueueOnly(...pages.map((page) => contentEvent(page.id)));
    const original = searchIndexerService.indexPages.bind(searchIndexerService);
    vi.spyOn(searchIndexerService, 'indexPages').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return original();
    });

    const run = await deliver({ owner: 'api', ids, includeWorkerOnly: false, timeBudgetMs: 200 });

    expect(run.claimed).toBe(3);
    expect(run.delivered).toBe(1);
    expect(run.released).toBe(2);
    const rows = await prisma.outboxEvent.findMany({ where: { id: { in: ids } } });
    expect(rows.filter((entry) => entry.status === 'DONE')).toHaveLength(1);
    expect(
      rows
        .filter((entry) => entry.status === 'PENDING')
        .map((entry) => ({ attempts: entry.attempts, leaseOwner: entry.leaseOwner })),
    ).toEqual([
      { attempts: 0, leaseOwner: null },
      { attempts: 0, leaseOwner: null },
    ]);

    // Free at once for the worker.
    expect((await deliver({ owner: 'worker', includeWorkerOnly: true })).delivered).toBe(2);
  });

  it('leaves a worker-only topic to the worker', async () => {
    const [id] = await enqueueOnly({
      topic: 'pricing.changed.all',
      aggregateType: 'PriceList',
      aggregateId: `pl-${TAG}`,
      payload: { reason: 'pricing-write' },
    });
    const rebuild = vi.spyOn(listingReconciler, 'requestRebuild').mockResolvedValue();

    const fastPath = await deliver({ owner: 'api', ids: [id!], includeWorkerOnly: false });

    expect(fastPath.claimed).toBe(0);
    expect(await row(id!)).toMatchObject({ status: 'PENDING', attempts: 0 });
    expect(rebuild).not.toHaveBeenCalled();

    const drain = await deliver({ owner: 'worker', includeWorkerOnly: true });

    expect(drain.delivered).toBe(1);
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(await row(id!)).toMatchObject({ status: 'DONE', attempts: 1 });
  });

  it('backs off exponentially with jitter, capped', () => {
    const base = env.OUTBOX_RETRY_BASE_SECONDS * 1_000;
    // G1: equal jitter spans half the ceiling to the ceiling.
    expect(retryDelayMs(1, () => 0)).toBe(base / 2);
    expect(retryDelayMs(1, () => 1)).toBe(base);
    expect(retryDelayMs(3, () => 1)).toBe(Math.min(base * 4, env.OUTBOX_RETRY_MAX_SECONDS * 1_000));
    expect(retryDelayMs(40, () => 1)).toBe(env.OUTBOX_RETRY_MAX_SECONDS * 1_000);
  });
});

describe('a page publish whose search update fails once (A-129)', () => {
  it('makes the page searchable once the failed update is retried', async () => {
    const slug = `outbox-retried-${TAG}`;
    const created = expectOk(
      await admin.post('/cms/pages', { slug, title: `Retried outbox page ${TAG}` }),
      201,
    );
    expectOk(
      await admin.post(`/cms/pages/${created.id}/blocks`, {
        type: 'RICH_TEXT',
        config: BLOCK_REGISTRY.RICH_TEXT.defaultConfig,
      }),
      201,
    );
    await catalogEvents.settled();
    const page = { id: created.id as string, title: created.title as string };

    vi.spyOn(searchIndexerService, 'indexPages').mockRejectedValueOnce(
      new Error('search index offline'),
    );
    expectOk(await admin.post(`/cms/pages/${created.id}/publish`));
    await catalogEvents.settled();

    // The publish committed; its search update failed and nothing a shopper sees has it yet.
    expect(await prisma.page.findUniqueOrThrow({ where: { id: page.id } })).toMatchObject({
      status: 'PUBLISHED',
    });
    expect(await searchable(page)).toBe(false);

    // The worker's drain, once the back-off has passed.
    const run = await deliver({
      owner: 'worker',
      includeWorkerOnly: true,
      now: ahead(env.OUTBOX_RETRY_BASE_SECONDS * 1_000 + 1_000),
    });

    expect(run.delivered).toBeGreaterThanOrEqual(1);
    expect(await searchable(page)).toBe(true);
  });
});

describe('a DEAD row on the attention queue (A-129)', () => {
  it('lists it with its topic, its record, its order and what to do', async () => {
    const page = await newPage();
    const order = await prisma.order.findFirstOrThrow({
      select: { id: true, orderNumber: true },
      orderBy: { createdAt: 'asc' },
    });
    const product = await prisma.product.findFirstOrThrow({
      where: { deletedAt: null },
      select: { id: true },
    });
    const [pageRow, orderRow] = await enqueueOnly(contentEvent(page.id), {
      topic: 'order.confirmed',
      aggregateType: 'Order',
      aggregateId: order.id,
      payload: { productId: product.id, variantId: null, qty: 1 },
      dedupeKey: `order.confirmed:attention-${TAG}`,
    });
    vi.spyOn(searchIndexerService, 'indexPages').mockRejectedValue(new Error('index offline'));
    vi.spyOn(productStatRepository, 'incrementPurchase').mockRejectedValue(
      new Error('stats unavailable'),
    );

    let clock = Date.now();
    for (let attempt = 1; attempt <= env.OUTBOX_MAX_ATTEMPTS; attempt += 1) {
      await deliver({ owner: 'worker', includeWorkerOnly: true, now: () => new Date(clock) });
      clock += env.OUTBOX_RETRY_MAX_SECONDS * 1_000 + 1_000;
    }
    expect((await row(pageRow!)).status).toBe('DEAD');
    expect((await row(orderRow!)).status).toBe('DEAD');

    const attention = expectOk(await admin.get('/payments/attention'));
    const entries = attention.outbox as Record<string, unknown>[];
    expect(entries, 'the attention queue lists no outbox entries').toEqual(expect.any(Array));

    expect(entries).toContainEqual({
      kind: 'OUTBOX_DEAD',
      id: pageRow,
      orderId: null,
      orderNumber: null,
      topic: 'content.changed',
      aggregateType: 'Page',
      aggregateId: page.id,
      attempts: env.OUTBOX_MAX_ATTEMPTS,
      error: expect.stringContaining('index offline'),
      failedAt: expect.any(String),
      reason: expect.stringContaining(
        `A background update failed after ${env.OUTBOX_MAX_ATTEMPTS} tries: content.changed for Page ${page.id}. Nothing retries it, so the search index, the storefront or a count may stay out of date.`,
      ),
      canRetry: false,
    });
    // BC-41: an entry about an order carries it.
    expect(entries).toContainEqual(
      expect.objectContaining({
        kind: 'OUTBOX_DEAD',
        id: orderRow,
        orderId: order.id,
        orderNumber: order.orderNumber,
        topic: 'order.confirmed',
        error: expect.stringContaining('stats unavailable'),
      }),
    );
    expect(attention.total).toBeGreaterThanOrEqual(2);
  });
});

describe('the fast path never runs a long category handler (A-129)', () => {
  /** A root category with `children` children, written straight to MySQL. */
  async function subtree(name: string, children: number) {
    const slug = `outbox-${name}-${TAG}`;
    const root = await prisma.category.create({
      data: { name: `Outbox ${name} ${TAG}`, slug, path: slug, depth: 0 },
      select: { id: true, version: true },
    });
    if (children > 0) {
      await prisma.category.createMany({
        data: Array.from({ length: children }, (_, n) => ({
          name: `Outbox ${name} ${n} ${TAG}`,
          slug: `${slug}-${n}`,
          parentId: root.id,
          path: `${slug}/${slug}-${n}`,
          depth: 1,
        })),
      });
    }
    return root;
  }

  function announced(categoryId: string) {
    return prisma.outboxEvent.findFirstOrThrow({
      where: { aggregateType: 'Category', aggregateId: categoryId },
      orderBy: { createdAt: 'desc' },
    });
  }

  it('leaves a root move to the worker, which delivers it', async () => {
    const moved = await subtree('moved', 2);
    const parent = await subtree('parent', 0);

    expectOk(
      await admin.post(`/catalog/categories/${moved.id}/move`, {
        parentId: parent.id,
        version: moved.version,
      }),
    );
    await catalogEvents.settled();

    // The API answered and delivered none of it: re-indexing a moved subtree is the worker's.
    const waiting = await announced(moved.id);
    expect(waiting).toMatchObject({
      topic: 'category.changed',
      workerOnly: true,
      status: 'PENDING',
      attempts: 0,
    });

    const drain = await deliver({ owner: 'worker', includeWorkerOnly: true, ids: [waiting.id] });
    expect(drain.delivered).toBe(1);
    expect(await row(waiting.id)).toMatchObject({ status: 'DONE', attempts: 1 });
  });

  it('leaves a subtree above the bound to the worker, and still delivers a small one at once', async () => {
    const large = await subtree('large', CATEGORY_FAST_PATH_LIMIT);
    const small = await subtree('small', 1);

    expectOk(
      await admin.patch(`/catalog/categories/${large.id}`, {
        name: `Outbox large renamed ${TAG}`,
        version: large.version,
      }),
    );
    expectOk(
      await admin.patch(`/catalog/categories/${small.id}`, {
        name: `Outbox small renamed ${TAG}`,
        version: small.version,
      }),
    );
    await catalogEvents.settled();

    expect(await announced(large.id)).toMatchObject({
      workerOnly: true,
      status: 'PENDING',
      attempts: 0,
    });
    expect(await announced(small.id)).toMatchObject({
      workerOnly: false,
      status: 'DONE',
      attempts: 1,
    });
  });
});

describe('the fast path never re-indexes many products (A-129)', () => {
  let made = 0;

  /** `count` products written straight to MySQL, with `data` in common. */
  async function products(count: number, data: { brandId?: string } = {}): Promise<string[]> {
    const skus = Array.from({ length: count }, () => {
      made += 1;
      return `OUTBOX-${TAG}-${made}`;
    });
    await prisma.product.createMany({
      data: skus.map((sku) => ({ sku, slug: sku.toLowerCase(), name: `Outbox ${sku}`, ...data })),
    });
    const rows = await prisma.product.findMany({
      where: { sku: { in: skus } },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  function announced(aggregateType: string, aggregateId: string) {
    return prisma.outboxEvent.findFirstOrThrow({
      where: { aggregateType, aggregateId },
      orderBy: { createdAt: 'desc' },
    });
  }

  it('leaves a brand rename that re-indexes more products than the bound to the worker', async () => {
    const brand = await prisma.brand.create({
      data: { name: `Outbox brand ${TAG}`, slug: `outbox-brand-${TAG}` },
      select: { id: true, version: true },
    });
    await products(PRODUCT_FAST_PATH_LIMIT + 1, { brandId: brand.id });

    expectOk(
      await admin.patch(`/catalog/brands/${brand.id}`, {
        name: `Outbox brand renamed ${TAG}`,
        version: brand.version,
      }),
    );
    await catalogEvents.settled();

    expect(await announced('Brand', brand.id)).toMatchObject({
      topic: 'brand.changed',
      workerOnly: true,
      status: 'PENDING',
      attempts: 0,
    });
  });

  it('leaves an attribute rename that re-indexes more products than the bound to the worker', async () => {
    const attribute = await prisma.attribute.create({
      data: { code: `OUTBOX_${TAG.toUpperCase()}`, name: `Outbox ${TAG}`, inputType: 'TEXT' },
      select: { id: true, version: true },
    });
    const ids = await products(PRODUCT_FAST_PATH_LIMIT + 1);
    await prisma.productAttributeValue.createMany({
      data: ids.map((productId) => ({ productId, attributeId: attribute.id, valueText: 'oak' })),
    });

    expectOk(
      await admin.patch(`/catalog/attributes/${attribute.id}`, {
        name: `Outbox renamed ${TAG}`,
        version: attribute.version,
      }),
    );
    await catalogEvents.settled();

    expect(await announced('Attribute', attribute.id)).toMatchObject({
      topic: 'attribute.changed',
      workerOnly: true,
      status: 'PENDING',
      attempts: 0,
    });
  });

  it('writes a price change worker-only once it reaches more products than the bound', async () => {
    const reach = (count: number) =>
      Array.from({ length: count }, (_, n) => `outbox-${TAG}-product-${n}`);
    await runInTransaction(
      async (tx) => {
        await catalogOutbox.pricing(
          tx,
          { type: 'PriceList', id: `many-${TAG}` },
          reach(PRODUCT_FAST_PATH_LIMIT + 1),
        );
        await catalogOutbox.pricing(
          tx,
          { type: 'PriceList', id: `few-${TAG}` },
          reach(PRODUCT_FAST_PATH_LIMIT),
        );
      },
      { deliverAfterCommit: false },
    );

    expect(await announced('PriceList', `many-${TAG}`)).toMatchObject({
      topic: 'pricing.changed',
      workerOnly: true,
    });
    expect(await announced('PriceList', `few-${TAG}`)).toMatchObject({
      topic: 'pricing.changed',
      workerOnly: false,
    });
  });
});
