import { randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { logger } from '../src/config/logger';
import { prisma, withConnectionLimit } from '../src/config/prisma';
import { cache, payment as paymentDriver } from '../src/container';
import { ProviderCallError } from '../src/drivers/payment';
import { catalogEvents } from '../src/events/catalogEvents';
import { outbox, runInTransaction } from '../src/events/outbox';
import { JOB_CODES } from '../src/jobs/codes';
import {
  checkoutSessionExpiryJob,
  paymentReconciliationJob,
  popularityRecomputeJob,
  refundVerificationJob,
  scheduledJobs,
} from '../src/jobs/definitions';
import { JobRunner, JobTimeoutError, runJob, type JobDefinition } from '../src/jobs/jobRunner';
import { passwordService } from '../src/modules/auth/password.service';
import { STOREFRONT_CACHE_PREFIXES } from '../src/modules/catalog-admin/catalogCache.service';
import { refundService } from '../src/modules/payments/refund/refund.service';
import { listingReconciler } from '../src/modules/storefront/listingReconciler.service';
import { popularityService } from '../src/modules/storefront/popularity.service';
import { maintenanceTaskRepository } from '../src/repositories/maintenanceTask.repository';
import { storefrontRepository } from '../src/repositories/storefront.repository';

import { Shopper, placeAndPayOrder, placeOnlineOrder } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * A-028 - scheduled work runs in a job runner on MaintenanceTask leases (`src/jobs`): one row per
 * job, one holder at a time, one run per interval however many runners offer it, every run
 * bounded by its timeout and leaving its metric on the row. The admin's reconcile runs under the
 * same lease (A-034's race).
 */

const app = createApp();
const API = '/api/v1';
const SLUG = 'nilgiri-rocking-chair';
const PASSWORD = 'Rosewood-Teak-2026';
const TAG = randomBytes(4).toString('hex');

let admin: { cookie: string; csrf: string };
let catalogAdmin: { cookie: string; csrf: string };

async function signIn(roleCode = 'ORDER_MANAGER'): Promise<{ cookie: string; csrf: string }> {
  const email = `jobs.${roleCode.toLowerCase()}.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: 'Jobs Manager',
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
    },
  });
  await prisma.adminUserRole.create({ data: { adminUserId: user.id, roleId: role.id } });

  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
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

function reconcile(body: object) {
  return request(app)
    .post(`${API}/admin/orders/reconcile`)
    .set('Cookie', admin.cookie)
    .set('X-CSRF-Token', admin.csrf)
    .send(body);
}

function taskRow(name: string) {
  return prisma.maintenanceTask.findUniqueOrThrow({ where: { name } });
}

/** Due now, and free. */
function makeDue(name: string) {
  return prisma.maintenanceTask.update({
    where: { name },
    data: { nextRunAt: null, leaseOwner: null, leaseExpiresAt: null },
  });
}

beforeAll(async () => {
  admin = await signIn();
  catalogAdmin = await signIn('CATALOG_MANAGER');
  await setStockForProduct(SLUG, 50);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the job runner (A-028)', () => {
  it('has a row for every job from the seed', async () => {
    const rows = await prisma.maintenanceTask.findMany({
      where: { name: { in: Object.values(JOB_CODES) } },
      select: { name: true },
    });
    expect(rows.map((row) => row.name).sort()).toEqual(Object.values(JOB_CODES).sort());
  });

  it('stops every offered job before its lease can be taken over, but the self-leased one', () => {
    const offered = scheduledJobs();
    expect(offered.map((job) => job.code)).toEqual(
      expect.arrayContaining([
        JOB_CODES.webhookProcessing,
        JOB_CODES.orderFollowUp,
        JOB_CODES.paymentReconciliation,
        JOB_CODES.refundVerification,
        JOB_CODES.checkoutSessionExpiry,
      ]),
    );
    for (const job of offered.filter((entry) => !entry.selfLeased)) {
      expect(job.timeoutSeconds, job.code).toBeLessThan(job.leaseSeconds);
    }
  });

  it('drains with outbox-drain what no process delivered after its commit, worker-only topics included (A-129)', async () => {
    const job = scheduledJobs().find((entry) => entry.code === JOB_CODES.outboxDrain);
    expect(job, 'outbox-drain is not offered').toBeDefined();

    // What earlier writes (and the seed) left waiting is not this test's to count.
    await catalogEvents.settled();
    await prisma.outboxEvent.deleteMany({ where: { status: 'PENDING' } });
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: SLUG },
      select: { id: true },
    });
    const rebuild = vi.spyOn(listingReconciler, 'requestRebuild').mockResolvedValue();
    // Committed and never handed to a delivery: a crash right after the commit.
    const ids = await runInTransaction(
      (tx) =>
        outbox.enqueue(
          tx,
          {
            topic: 'pricing.changed.all',
            aggregateType: 'PriceList',
            aggregateId: `pl-${TAG}`,
            payload: { reason: 'pricing-write' },
          },
          {
            topic: 'product.reindex',
            aggregateType: 'Product',
            aggregateId: product.id,
            payload: { productId: product.id, reason: 'job-runner-test' },
          },
        ),
      { deliverAfterCommit: false },
    );

    const run = await runJob(job!, { force: true });

    expect(run.ran).toBe(true);
    expect(run.result).toMatchObject({ claimed: 2, delivered: 2, retried: 0, dead: 0 });
    expect(rebuild).toHaveBeenCalledTimes(1);
    const rows = await prisma.outboxEvent.findMany({
      where: { id: { in: ids } },
      select: { status: true, attempts: true },
    });
    expect(rows).toEqual([
      { status: 'DONE', attempts: 1 },
      { status: 'DONE', attempts: 1 },
    ]);
    expect(await taskRow(JOB_CODES.outboxDrain)).toMatchObject({ leaseOwner: null });
  });

  it('logs a run that found nothing to do at debug, and one that did something at info (A-129)', async () => {
    const job = scheduledJobs().find((entry) => entry.code === JOB_CODES.outboxDrain)!;
    await catalogEvents.settled();
    await prisma.outboxEvent.deleteMany({ where: { status: 'PENDING' } });
    const info = vi.spyOn(logger, 'info');
    const debug = vi.spyOn(logger, 'debug');
    const completed = (spy: typeof info) =>
      spy.mock.calls.filter(
        ([context, message]) =>
          message === 'job run completed' && (context as { job?: string }).job === job.code,
      ).length;

    const idle = await runJob(job, { force: true });
    expect(idle.result).toMatchObject({ claimed: 0, delivered: 0 });
    expect(completed(debug)).toBe(1);
    expect(completed(info)).toBe(0);

    await runInTransaction(
      (tx) =>
        outbox.enqueue(tx, {
          topic: 'pricing.changed.all',
          aggregateType: 'PriceList',
          aggregateId: `pl-log-${TAG}`,
          payload: { reason: 'pricing-write' },
        }),
      { deliverAfterCommit: false },
    );
    vi.spyOn(listingReconciler, 'requestRebuild').mockResolvedValue();
    const busy = await runJob(job, { force: true });
    expect(busy.result).toMatchObject({ claimed: 1, delivered: 1 });
    expect(completed(info)).toBe(1);
    expect(completed(debug)).toBe(1);
  });

  it('ends a checkout session past its expiry when checkout-session-expiry runs', async () => {
    const shopper = new Shopper();
    await shopper.post('/cart/items', { slug: SLUG, qty: 1 });
    const init = await shopper.post('/checkout/init', {
      contact: { email: 'jobs.expiry@example.com', phone: '919810000124' },
      shippingAddress: {
        fullName: 'Jobs Buyer',
        phone: '919810000124',
        line1: '14 Residency Road',
        city: 'Bengaluru',
        state: 'Karnataka',
        stateCode: 'KA',
        pincode: '560025',
      },
      sameAsShipping: true,
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);
    const sessionId = init.body.data.id as string;
    await prisma.checkoutSession.update({
      where: { id: sessionId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const run = await runJob(checkoutSessionExpiryJob, { owner: 'expirer', force: true });

    expect(run.ran).toBe(true);
    expect(run.result?.expired).toBeGreaterThanOrEqual(1);
    expect(
      (await prisma.checkoutSession.findUniqueOrThrow({ where: { id: sessionId } })).status,
    ).toBe('EXPIRED');
  });

  it('settles a refund Razorpay never answered when refund-verification runs', async () => {
    const paid = await placeAndPayOrder({ slug: SLUG, qty: 1 });
    const requested = await refundService.request(
      paid.orderNumber,
      {
        lines: [{ orderItemId: paid.itemId, qty: 1 }],
        reason: 'CUSTOMER_REQUEST',
        restock: false,
        reversalPolicy: 'PROPORTIONAL',
      },
      { actorType: 'SYSTEM' },
    );
    await refundService.approve(requested.id, { actorType: 'SYSTEM' });
    vi.spyOn(paymentDriver, 'createRefund').mockRejectedValueOnce(
      new ProviderCallError('UNKNOWN', 'socket hang up'),
    );
    await expect(refundService.execute(requested.id)).rejects.toMatchObject({
      code: 'REFUND_PENDING_VERIFICATION',
    });

    const run = await runJob(refundVerificationJob, { owner: 'verifier', force: true });

    expect(run.ran).toBe(true);
    expect(run.result?.refunds.resolved).toBeGreaterThanOrEqual(1);
    expect(await prisma.refund.findUniqueOrThrow({ where: { id: requested.id } })).toMatchObject({
      status: 'FAILED',
      capacityReserved: false,
      errorDescription: 'Verified with the provider: no refund was created',
    });
  });

  it('expires a lapsed unpaid order within one interval, with one of two runners holding the lease', async () => {
    const placed = await placeOnlineOrder({ slug: SLUG, qty: 1 });
    await prisma.order.update({
      where: { id: placed.orderId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    await makeDue(JOB_CODES.paymentReconciliation);
    const before = await taskRow(JOB_CODES.paymentReconciliation);

    const job = { ...paymentReconciliationJob, jitterSeconds: 5 } as JobDefinition<unknown, never>;
    const first = new JobRunner([job], { owner: 'runner-a' });
    const second = new JobRunner([job], { owner: 'runner-b' });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    first.start();
    second.start();
    // Both offer the job within its jitter; no admin route is involved.
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await Promise.all([first.idle(), second.idle()]);
    await Promise.all([first.stop(), second.stop()]);

    expect(
      await prisma.order.findUniqueOrThrow({
        where: { id: placed.orderId },
        select: { status: true, paymentStatus: true },
      }),
    ).toEqual({ status: 'EXPIRED', paymentStatus: 'EXPIRED' });
    expect(
      await prisma.stockReservation.count({
        where: { orderId: placed.orderId, status: 'RESERVED' },
      }),
    ).toBe(0);

    const after = await taskRow(JOB_CODES.paymentReconciliation);
    expect(after.runCount).toBe(before.runCount + 1);
    expect(after).toMatchObject({ leaseOwner: null, leaseExpiresAt: null, lastError: null });
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(after.lastDurationMs).toEqual(expect.any(Number));
    expect(JSON.parse(after.lastResultJson!)).toMatchObject({ expired: expect.any(Number) });
  });

  it('stops a run past its timeout at its next item, counts it, and frees the lease', async () => {
    const job: JobDefinition<number> = {
      code: `test-slow-${TAG}`,
      description: 'a job slower than its timeout',
      intervalSeconds: 600,
      jitterSeconds: 0,
      leaseSeconds: 30,
      timeoutSeconds: 0.05,
      batchSize: 1,
      run: async (context) => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        await context.keepAlive();
        return 1;
      },
    };

    await expect(runJob(job, { owner: 'slow' })).rejects.toBeInstanceOf(JobTimeoutError);

    expect(await taskRow(job.code)).toMatchObject({
      leaseOwner: null,
      leaseExpiresAt: null,
      runCount: 1,
      failCount: 1,
      lastError: expect.stringContaining('timeout'),
    });
    // Not due again before its interval, whoever offers it.
    expect((await runJob(job, { owner: 'someone-else' })).ran).toBe(false);
  });

  it("answers the admin's reconcile 409 while a run holds the lease, and runs it within the job's batch once free", async () => {
    const now = new Date();
    await makeDue(JOB_CODES.paymentReconciliation);
    expect(
      await maintenanceTaskRepository.tryAcquireJob(
        JOB_CODES.paymentReconciliation,
        'clearwood-worker',
        now,
        new Date(now.getTime() + 60_000),
        false,
      ),
    ).toBe(true);

    const busy = await reconcile({});
    expect(busy.status, JSON.stringify(busy.body)).toBe(409);
    expect(busy.body).toMatchObject({
      success: false,
      error: {
        code: 'RECONCILIATION_RUNNING',
        message: 'Reconciliation is already running. Try again in a minute.',
      },
    });

    await maintenanceTaskRepository.completeJob(
      JOB_CODES.paymentReconciliation,
      'clearwood-worker',
      {
        completedAt: new Date(),
        nextRunAt: new Date(Date.now() + 300_000),
        durationMs: 1,
        resultJson: '{}',
      },
    );

    // Run now ignores the schedule, never a live lease; a limit above the job's batch is cut to it.
    const ran = await reconcile({ olderThanMinutes: 0, limit: 500 });
    expect(ran.status, JSON.stringify(ran.body)).toBe(200);
    expect(ran.body.data).toMatchObject({
      scanned: expect.any(Number),
      waiting: expect.any(Number),
      unreachable: expect.any(Number),
    });
    expect(ran.body.data.scanned).toBeLessThanOrEqual(paymentReconciliationJob.batchSize);
    expect(await taskRow(JOB_CODES.paymentReconciliation)).toMatchObject({ leaseOwner: null });
  });

  it('recomputes popularity daily on its lease, page by page, and drops the listings it sorted (A-187)', async () => {
    const job = scheduledJobs().find((entry) => entry.code === JOB_CODES.popularityRecompute);
    expect(job).toMatchObject({ intervalSeconds: 86_400 });
    expect(job!.timeoutSeconds).toBeLessThan(job!.leaseSeconds);

    const product = await prisma.product.findUniqueOrThrow({ where: { slug: SLUG } });
    const counts = { viewCount7d: 40, cartAddCount: 6, purchaseCount: 3, wishlistCount: 2 };
    await prisma.productStat.upsert({
      where: { productId: product.id },
      create: { productId: product.id, ...counts, popularityScore: 0, lastViewedAt: new Date() },
      update: { ...counts, popularityScore: 0, lastViewedAt: new Date() },
    });
    const stats = await prisma.productStat.count();
    const listing = `${STOREFRONT_CACHE_PREFIXES.listing}a187-probe`;
    await cache.set(listing, { stale: true }, 300);
    await makeDue(JOB_CODES.popularityRecompute);
    const before = await taskRow(JOB_CODES.popularityRecompute);

    // The worker's run, in pages of two stat rows: its keepAlive runs between every two pages.
    const between = vi.fn(async () => undefined);
    const run = await runJob(popularityRecomputeJob, {
      owner: 'clearwood-worker',
      batchSize: 2,
      keepAlive: between,
    });

    expect(run.ran).toBe(true);
    // G1: more than one page of rows.
    expect(stats).toBeGreaterThan(4);
    expect(run.result).toEqual({ updated: stats });
    expect(between).toHaveBeenCalledTimes(Math.floor(stats / 2));

    const stat = await prisma.productStat.findUniqueOrThrow({ where: { productId: product.id } });
    expect(stat.popularityScore).toBeGreaterThan(40);
    expect(stat.recomputedAt).not.toBeNull();
    expect(await cache.get(listing)).toBeNull();

    const after = await taskRow(JOB_CODES.popularityRecompute);
    expect(after.runCount).toBe(before.runCount + 1);
    expect(after).toMatchObject({ leaseOwner: null, lastError: null });
    expect(JSON.parse(after.lastResultJson!)).toEqual({ updated: stats });
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(Date.now() + 86_000_000);
  });

  it("seeds a stat row for each indexable product that has none, once, and drops the listings it sorted (the seed's backfill)", async () => {
    const [productId] = await storefrontRepository.listIndexableIds();
    expect(productId).toBeDefined();
    await prisma.productStat.deleteMany({ where: { productId } });
    const listing = `${STOREFRONT_CACHE_PREFIXES.listing}backfill-probe`;
    await cache.set(listing, { stale: true }, 300);

    expect(await popularityService.backfill()).toBeGreaterThanOrEqual(1);
    const stat = await prisma.productStat.findUniqueOrThrow({ where: { productId } });
    expect(stat.popularityScore).toBe(0);
    expect(await cache.get(listing)).toBeNull();

    // Every indexable product has its row now: nothing to seed, and the grids stay cached.
    await cache.set(listing, { stale: true }, 300);
    expect(await popularityService.backfill()).toBe(0);
    expect(await cache.get(listing)).toEqual({ stale: true });
  });

  it("answers the admin's popularity click 409 beside a running recompute, and runs it once free (A-187)", async () => {
    const click = () =>
      request(app)
        .post(`${API}/admin/search/popularity/recompute`)
        .set('Cookie', catalogAdmin.cookie)
        .set('X-CSRF-Token', catalogAdmin.csrf)
        .send({});
    await maintenanceTaskRepository.ensure(JOB_CODES.popularityRecompute);
    await makeDue(JOB_CODES.popularityRecompute);
    const now = new Date();
    expect(
      await maintenanceTaskRepository.tryAcquireJob(
        JOB_CODES.popularityRecompute,
        'clearwood-worker',
        now,
        new Date(now.getTime() + 60_000),
        false,
      ),
    ).toBe(true);

    const busy = await click();
    expect(busy.status, JSON.stringify(busy.body)).toBe(409);
    expect(busy.body.error).toMatchObject({
      code: 'POPULARITY_RECOMPUTE_RUNNING',
      message: 'Popularity scores are being recomputed right now. Try again in a few minutes.',
    });

    await maintenanceTaskRepository.completeJob(JOB_CODES.popularityRecompute, 'clearwood-worker', {
      completedAt: new Date(),
      nextRunAt: new Date(Date.now() + 86_400_000),
      durationMs: 1,
      resultJson: '{}',
    });

    // Same status and shape as before (D12): ignores the schedule, never a live lease.
    const ran = await click();
    expect(ran.status, JSON.stringify(ran.body)).toBe(200);
    expect(ran.body.data).toEqual({ updated: expect.any(Number) });
    expect(ran.body.data.updated).toBeGreaterThan(0);
    expect(await taskRow(JOB_CODES.popularityRecompute)).toMatchObject({ leaseOwner: null });
  });

  it("gives the worker its own pool size in DATABASE_URL's connection_limit", () => {
    expect(
      withConnectionLimit('mysql://app:pw@127.0.0.1:3306/cw?connection_limit=8&pool_timeout=20', 4),
    ).toBe('mysql://app:pw@127.0.0.1:3306/cw?connection_limit=4&pool_timeout=20');
    expect(withConnectionLimit('mysql://app:pw@127.0.0.1:3306/cw', undefined)).toBe(
      'mysql://app:pw@127.0.0.1:3306/cw',
    );
  });
});
