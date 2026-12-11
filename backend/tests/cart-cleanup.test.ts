import { randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { CartCleanupReportDto } from '@shared/types/cart';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { adminJobRunner } from '../src/jobs/adminJobRunner';
import { scheduledJobs } from '../src/jobs/definitions';
import { runJob, type JobDefinition } from '../src/jobs/jobRunner';
import { passwordService } from '../src/modules/auth/password.service';
import { cartRepository } from '../src/repositories/cart.repository';
import { maintenanceTaskRepository } from '../src/repositories/maintenanceTask.repository';

import { setStockForProduct } from './helpers/stock';

/**
 * E3 - the cart clean-up as a leased worker job (A-028's cart part, A-116, A-172): the job the
 * clearwood-worker runs every hour, the admin's run of it (`POST /admin/carts/cleanup`, deprecated)
 * and the job form's kind. What it does to a cart - an idle cart stays its owner's, a guest's
 * expires only once no browser can open it - is `cart-maintenance.test.ts` (A-051).
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const TAG = randomBytes(4).toString('hex');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const SLUGS = ['taal-bar-stool', 'goli-pouffe', 'vani-dining-bench', 'bindu-side-table'];

type CleanupInput = {
  dryRun?: boolean;
  abandonAfterHours?: number;
  expireGuestAfterDays?: number;
  stopAt?: number;
};

let token = '';
let contentToken = '';

const admin = {
  get: (path: string) =>
    request(app).get(`${API}/admin${path}`).set('Authorization', `Bearer ${token}`),
  post: (path: string, body: object, bearer = token) =>
    request(app).post(`${API}/admin${path}`).set('Authorization', `Bearer ${bearer}`).send(body),
};

async function signIn(roleCode: string): Promise<string> {
  const email = `cleanup.${roleCode.toLowerCase()}.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  await prisma.adminUser.create({
    data: {
      email,
      name: `Cart clean-up ${roleCode}`,
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
      roles: { create: { roleId: role.id } },
    },
  });
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const bearer = login.body.data.tokens.accessToken as string;
  expect(bearer.length).toBeGreaterThan(20);
  return bearer;
}

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

/** A guest browser that carries its signed cart cookie forward by hand. */
class Guest {
  cookie = '';

  get sessionId(): string {
    return this.cookie.slice(this.cookie.indexOf('=') + 1).split('.')[0]!;
  }

  async post(url: string, body: object): Promise<request.Response> {
    const req = request(app).post(`${API}${url}`);
    const response = await (this.cookie ? req.set('Cookie', this.cookie) : req).send(body);
    const cart = cookiesOf(response).find((value) => value.startsWith('cw_cart='));
    if (cart) this.cookie = cart.split(';')[0]!;
    return response;
  }
}

/** A guest holding one of `slug`, and its cart's id. */
async function guestWith(slug: string): Promise<{ guest: Guest; cartId: string }> {
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug },
    include: { variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' }, take: 1 } },
  });
  const guest = new Guest();
  const added = await guest.post('/cart/items', {
    productId: product.id,
    variantId: product.variants[0]!.id,
    qty: 1,
  });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  return { guest, cartId: added.body.data.id as string };
}

const ago = (ms: number) => new Date(Date.now() - ms);

/** Moves a cart's last change back: idle, though its owner may still visit. */
async function idleFor(cartId: string, ms: number): Promise<void> {
  await prisma.cart.update({ where: { id: cartId }, data: { lastActivityAt: ago(ms) } });
}

/** A guest who never came back: neither their cart's lines nor its visits moved for `ms`. */
async function goneFor(cartId: string, ms: number): Promise<void> {
  await prisma.cart.update({
    where: { id: cartId },
    data: { lastActivityAt: ago(ms), updatedAt: ago(ms) },
  });
}

const statusOf = async (id: string) =>
  (await prisma.cart.findUniqueOrThrow({ where: { id } })).status;

/** Everything a clean-up could change: every cart's state and its events, and the job's row. */
async function snapshot() {
  const [carts, events, task] = await Promise.all([
    prisma.cart.findMany({
      select: {
        id: true,
        status: true,
        activeOwnerKey: true,
        version: true,
        updatedAt: true,
        lastActivityAt: true,
      },
      orderBy: { id: 'asc' },
    }),
    prisma.cartEvent.count(),
    prisma.maintenanceTask.findUnique({
      where: { name: 'cart-cleanup' },
      select: { nextRunAt: true, runCount: true, lastResultJson: true, lastStartedAt: true },
    }),
  ]);
  return { carts, events, task };
}

/** The worker's ticks, as the clearwood-worker runs them, until the admin job has ended. */
async function runToEnd(id: string) {
  for (let tick = 0; tick < 5; tick += 1) {
    const job = await prisma.adminJob.findUniqueOrThrow({ where: { id } });
    if (job.status !== 'QUEUED' && job.status !== 'RUNNING') break;
    await adminJobRunner.tick(`cleanup-worker-${TAG}-${tick}`);
  }
  const polled = await admin.get(`/jobs/${id}`);
  expect(polled.status, JSON.stringify(polled.body)).toBe(200);
  return polled.body.data as {
    status: string;
    result: (CartCleanupReportDto & { dryRun?: boolean }) | null;
    error: { code: string; message: string } | null;
  };
}

/** The scheduled job, as the clearwood-worker offers it. */
function cleanupJob(): JobDefinition<CartCleanupReportDto, CleanupInput> {
  const job = scheduledJobs().find((entry) => entry.code === 'cart-cleanup');
  expect(job, 'the cart clean-up is not a scheduled job').toBeDefined();
  return job as unknown as JobDefinition<CartCleanupReportDto, CleanupInput>;
}

/** A promise the test resolves, and a way to wait until code under test reached a point. */
function gate(): { reached: Promise<void>; arrive(): void; open(): void; wait: Promise<void> } {
  let arrive!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { reached, arrive, open, wait };
}

beforeAll(async () => {
  token = await signIn('ORDER_MANAGER');
  contentToken = await signIn('CONTENT_MANAGER');
  for (const slug of SLUGS) await setStockForProduct(slug, 50);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the cart clean-up job (A-028, A-116)', () => {
  it('runs on its own every hour, under one lease however many runners offer it', async () => {
    const { cartId } = await guestWith('taal-bar-stool');
    await idleFor(cartId, 7 * HOUR);

    const job = cleanupJob();
    expect(job.intervalSeconds).toBe(3_600);
    expect(job.timeoutSeconds).toBeLessThan(job.leaseSeconds);

    // The first runner is held inside its run while a second offers the job.
    const held = gate();
    const realMark = cartRepository.markAbandoned.bind(cartRepository);
    vi.spyOn(cartRepository, 'markAbandoned').mockImplementation(async (id, before) => {
      held.arrive();
      await held.wait;
      return realMark(id, before);
    });

    const first = runJob(job, { owner: `cleanup-a-${TAG}`, force: true });
    await held.reached;
    const second = await runJob(job, { owner: `cleanup-b-${TAG}`, force: true });
    expect(second.ran).toBe(false);
    held.open();

    const run = await first;
    expect(run.ran).toBe(true);
    expect(run.result?.abandoned).toBeGreaterThanOrEqual(1);
    expect(await statusOf(cartId)).toBe('ABANDONED');

    const task = await maintenanceTaskRepository.read('cart-cleanup');
    expect(task?.leaseOwner).toBeNull();
    const row = await prisma.maintenanceTask.findUniqueOrThrow({ where: { name: 'cart-cleanup' } });
    expect(JSON.parse(row.lastResultJson!)).toMatchObject({ abandoned: run.result!.abandoned });
    // Due again an interval after this run.
    expect(row.nextRunAt!.getTime()).toBeGreaterThan(Date.now() + 3_000_000);
  });

  it('marks an idle cart behind 600 empty idle carts, a page at a time (A-116)', async () => {
    const empty = Array.from({ length: 600 }, (_, index) => ({
      sessionId: `a116-${TAG}-${index}`,
      activeOwnerKey: `s:a116-${TAG}-${index}`,
      status: 'ACTIVE',
      lastActivityAt: ago(10 * DAY + index),
    }));
    await prisma.cart.createMany({ data: empty });
    const { cartId } = await guestWith('goli-pouffe');
    await idleFor(cartId, 7 * HOUR);

    const response = await admin.post('/carts/cleanup', {});
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    expect(await statusOf(cartId)).toBe('ABANDONED');
    // An empty cart is never abandoned: there is nothing to come back to.
    expect(
      await prisma.cart.count({
        where: { sessionId: { startsWith: `a116-${TAG}-` }, status: 'ACTIVE' },
      }),
    ).toBe(600);
  });

  it('goes on past a cart it cannot change, and changes that one on the next run', async () => {
    const stuck = await guestWith('vani-dining-bench');
    const next = await guestWith('bindu-side-table');
    await idleFor(stuck.cartId, 8 * HOUR);
    await idleFor(next.cartId, 7 * HOUR);

    const realMark = cartRepository.markAbandoned.bind(cartRepository);
    const spy = vi.spyOn(cartRepository, 'markAbandoned').mockImplementation(async (id, before) => {
      if (id === stuck.cartId)
        throw new Error('Lock wait timeout exceeded; try restarting transaction');
      return realMark(id, before);
    });

    const response = await admin.post('/carts/cleanup', {});
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data).toMatchObject({ failed: 1 });
    expect(response.body.data.abandoned).toBeGreaterThanOrEqual(1);
    expect(await statusOf(stuck.cartId)).toBe('ACTIVE');
    expect(await statusOf(next.cartId)).toBe('ABANDONED');

    spy.mockRestore();
    const again = await runJob(cleanupJob(), { owner: `cleanup-again-${TAG}`, force: true });
    expect(again.result).toMatchObject({ failed: 0 });
    expect(await statusOf(stuck.cartId)).toBe('ABANDONED');
  });

  it('answers 409 CART_CLEANUP_RUNNING to a click while the job runs, and the click changes nothing', async () => {
    const { cartId } = await guestWith('taal-bar-stool');
    const other = await guestWith('goli-pouffe');
    await idleFor(cartId, 7 * HOUR);

    const held = gate();
    const realMark = cartRepository.markAbandoned.bind(cartRepository);
    let marks = 0;
    vi.spyOn(cartRepository, 'markAbandoned').mockImplementation(async (id, before) => {
      marks += 1;
      held.arrive();
      await held.wait;
      return realMark(id, before);
    });

    const hourly = runJob(cleanupJob(), { owner: `cleanup-hourly-${TAG}`, force: true });
    await held.reached;
    try {
      await idleFor(other.cartId, 7 * HOUR);
      const marksBefore = marks;
      const click = await admin.post('/carts/cleanup', {});
      expect(click.status, JSON.stringify(click.body)).toBe(409);
      expect(click.body.error).toMatchObject({ code: 'CART_CLEANUP_RUNNING' });
      expect(marks).toBe(marksBefore);
      expect(await statusOf(other.cartId)).toBe('ACTIVE');
    } finally {
      held.open();
    }
    expect((await hourly).ran).toBe(true);
  });

  it('stops taking pages once its time is up, and the next run does the rest (S7)', async () => {
    const { cartId } = await guestWith('vani-dining-bench');
    await idleFor(cartId, 7 * HOUR);

    const job = cleanupJob();
    const stopped = await runJob(job, {
      owner: `cleanup-stopped-${TAG}`,
      force: true,
      input: { stopAt: Date.now() },
    });
    expect(stopped.result).toMatchObject({ unfinished: true, abandoned: 0, expired: 0 });
    expect(await statusOf(cartId)).toBe('ACTIVE');

    const finished = await runJob(job, { owner: `cleanup-finished-${TAG}`, force: true });
    expect(finished.result).toMatchObject({ unfinished: false });
    expect(await statusOf(cartId)).toBe('ABANDONED');
  });
});

describe('a dry run first, and the job form (A-172)', () => {
  type Report = CartCleanupReportDto & {
    dryRun: boolean;
    sample: { abandoned: string[]; expired: string[] };
  };

  it('answers the counts the real run then reports, and changes nothing - not even the schedule', async () => {
    // The hourly run is due in a while, and the job's metric is that last real run's.
    await runJob(cleanupJob(), { owner: `cleanup-last-${TAG}`, force: true });
    const idle = await guestWith('taal-bar-stool');
    const gone = await guestWith('goli-pouffe');
    await idleFor(idle.cartId, 7 * HOUR);
    await goneFor(gone.cartId, 40 * DAY);

    const before = await snapshot();
    const dry = await admin.post('/carts/cleanup', { dryRun: true, abandonAfterHours: 6 });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    const preview = dry.body.data as Report;
    expect(preview).toMatchObject({ dryRun: true, unfinished: false, failed: 0 });
    expect(preview.abandoned).toBeGreaterThanOrEqual(1);
    expect(preview.expired).toBeGreaterThanOrEqual(1);
    expect(preview.sample.abandoned).toHaveLength(Math.min(preview.abandoned, 10));
    expect(preview.sample.expired).toHaveLength(Math.min(preview.expired, 10));
    expect(await snapshot()).toEqual(before);

    const real = await admin.post('/carts/cleanup', { abandonAfterHours: 6 });
    expect(real.status, JSON.stringify(real.body)).toBe(200);
    expect(real.body.data).toEqual({ ...preview, dryRun: false });
    expect(await statusOf(idle.cartId)).toBe('ABANDONED');
    expect(await statusOf(gone.cartId)).toBe('EXPIRED');
    for (const id of preview.sample.expired) expect(await statusOf(id)).toBe('EXPIRED');
    for (const id of preview.sample.abandoned) {
      expect(['ABANDONED', 'EXPIRED']).toContain(await statusOf(id));
    }
  });

  it('refuses a threshold shorter than the server’s own, naming the field, and changes nothing', async () => {
    const { cartId } = await guestWith('vani-dining-bench');
    await idleFor(cartId, 2 * HOUR);
    const before = await snapshot();

    const hours = await admin.post('/carts/cleanup', { abandonAfterHours: 1 });
    expect(hours.status, JSON.stringify(hours.body)).toBe(422);
    expect(hours.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { field: 'abandonAfterHours', min: env.CART_ABANDON_AFTER_HOURS },
    });

    const days = await admin.post('/carts/cleanup', { expireGuestAfterDays: 1, dryRun: true });
    expect(days.status, JSON.stringify(days.body)).toBe(422);
    expect(days.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { field: 'expireGuestAfterDays', min: env.CART_GUEST_TTL_DAYS },
    });

    const queued = await admin.post('/jobs', {
      kind: 'carts.cleanup',
      options: { abandonAfterHours: 1 },
    });
    expect(queued.status, JSON.stringify(queued.body)).toBe(422);
    expect(queued.body.error.details).toMatchObject({ field: 'abandonAfterHours' });

    expect(await snapshot()).toEqual(before);
    expect(await statusOf(cartId)).toBe('ACTIVE');
  });

  it("runs the same work as the job form's carts.cleanup, reported in the job's result", async () => {
    const { cartId } = await guestWith('bindu-side-table');
    await idleFor(cartId, 7 * HOUR);

    const refused = await admin.post('/jobs', { kind: 'carts.cleanup' }, contentToken);
    expect(refused.status).toBe(403);
    expect(refused.body.error.details).toMatchObject({ required: ['order.customer.update'] });

    const preview = await admin.post('/jobs', { kind: 'carts.cleanup', options: { dryRun: true } });
    expect(preview.status, JSON.stringify(preview.body)).toBe(202);
    expect(preview.body.data).toMatchObject({ kind: 'carts.cleanup', status: 'QUEUED' });
    const counted = await runToEnd(preview.body.data.id as string);
    expect(counted.status).toBe('SUCCEEDED');
    expect(counted.result).toMatchObject({ dryRun: true, failed: 0 });
    expect(counted.result!.abandoned).toBeGreaterThanOrEqual(1);
    expect(await statusOf(cartId)).toBe('ACTIVE');

    const queued = await admin.post('/jobs', { kind: 'carts.cleanup' });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    const done = await runToEnd(queued.body.data.id as string);
    expect(done.status).toBe('SUCCEEDED');
    expect(done.result).toEqual({ ...counted.result, dryRun: false });
    expect(await statusOf(cartId)).toBe('ABANDONED');
  });

  it('ends the job form’s run CART_CLEANUP_RUNNING while the hourly run holds the lease', async () => {
    const { cartId } = await guestWith('taal-bar-stool');
    await idleFor(cartId, 7 * HOUR);

    const held = gate();
    const realMark = cartRepository.markAbandoned.bind(cartRepository);
    vi.spyOn(cartRepository, 'markAbandoned').mockImplementation(async (id, before) => {
      held.arrive();
      await held.wait;
      return realMark(id, before);
    });
    const hourly = runJob(cleanupJob(), { owner: `cleanup-hourly-form-${TAG}`, force: true });
    await held.reached;
    try {
      const queued = await admin.post('/jobs', {
        kind: 'carts.cleanup',
        options: { dryRun: true },
      });
      expect(queued.status, JSON.stringify(queued.body)).toBe(202);
      const job = await runToEnd(queued.body.data.id as string);
      expect(job).toMatchObject({
        status: 'FAILED',
        result: null,
        error: {
          code: 'CART_CLEANUP_RUNNING',
          message: 'The cart clean-up is running right now. Try again in a few minutes.',
        },
      });
    } finally {
      held.open();
    }
    expect((await hourly).ran).toBe(true);
    expect(await statusOf(cartId)).toBe('ABANDONED');
  });
});
