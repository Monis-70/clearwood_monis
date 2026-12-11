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

import { placeAndPayOrder } from './helpers/paidOrder';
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

/** A cart stored as it is after its life: a line, an event, last changed `at`. */
async function cartAt(state: {
  status: string;
  at: Date;
  customerId?: string;
  sessionId?: string;
  activeOwnerKey?: string;
}) {
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug: 'taal-bar-stool' },
    select: { id: true, sku: true, name: true },
  });
  return prisma.cart.create({
    data: {
      status: state.status,
      customerId: state.customerId ?? null,
      sessionId: state.sessionId ?? null,
      activeOwnerKey: state.activeOwnerKey ?? null,
      itemCount: 1,
      quantityTotal: 1,
      lastActivityAt: state.at,
      updatedAt: state.at,
      items: {
        create: {
          lineKey: `line-${randomBytes(6).toString('hex')}`,
          productId: product.id,
          qty: 1,
          productNameSnapshot: product.name,
          skuSnapshot: product.sku,
        },
      },
      events: { create: { type: 'ITEM_ADDED', createdAt: state.at } },
    },
  });
}

/** Whether a cart, its lines and its events are all still stored. */
async function stored(id: string): Promise<boolean> {
  const [cart, items, events] = await Promise.all([
    prisma.cart.count({ where: { id } }),
    prisma.cartItem.count({ where: { cartId: id } }),
    prisma.cartEvent.count({ where: { cartId: id } }),
  ]);
  expect([items, events].every((count) => (cart === 1 ? count > 0 : count === 0))).toBe(true);
  return cart === 1;
}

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

describe('a cart no one can open any more is deleted past its retention (S8)', () => {
  it('deletes an expired, merged or unlinked cart with its lines and events, and keeps the rest', async () => {
    const old = ago((env.RETENTION_ANALYTICS_DAYS + 1) * DAY);
    const expired = await cartAt({ status: 'EXPIRED', sessionId: `s8-e-${TAG}`, at: old });
    const merged = await cartAt({ status: 'MERGED', sessionId: `s8-m-${TAG}`, at: old });
    // Unlinked when its account was closed (BC-29): no customer, no session, no key.
    const unlinked = await cartAt({ status: 'ABANDONED', at: old });

    const recent = await cartAt({ status: 'EXPIRED', sessionId: `s8-r-${TAG}`, at: ago(40 * DAY) });
    const customers = await cartAt({
      status: 'ABANDONED',
      customerId: `s8-customer-${TAG}`,
      activeOwnerKey: `c:s8-customer-${TAG}`,
      at: ago(400 * DAY),
    });

    const run = await runJob(cleanupJob(), { owner: `cleanup-s8-${TAG}`, force: true });

    expect(run.result).toMatchObject({ failed: 0, unfinished: false });
    expect((run.result as { deleted: number }).deleted).toBeGreaterThanOrEqual(3);
    for (const gone of [expired, merged, unlinked]) expect(await stored(gone.id)).toBe(false);
    for (const kept of [recent, customers]) expect(await stored(kept.id)).toBe(true);
  });

  it('deletes a converted cart past its retention, counted first by a dry run, and its order reads unchanged (A-254)', async () => {
    const paid = await placeAndPayOrder({ slug: 'bindu-side-table', qty: 1 });
    const order = await prisma.order.findUniqueOrThrow({ where: { id: paid.orderId } });
    expect(order.cartId).not.toBeNull();
    const cartId = order.cartId!;
    expect(await prisma.cart.findUniqueOrThrow({ where: { id: cartId } })).toMatchObject({
      status: 'CONVERTED',
      convertedOrderId: order.id,
      activeOwnerKey: null,
    });
    expect(await stored(cartId)).toBe(true);
    // Converted longer ago than the retention, and older than any cart the earlier runs left.
    await goneFor(cartId, 1_000 * DAY);
    // A customer's converted cart goes too: the account's next cart is another one.
    const customers = await cartAt({
      status: 'CONVERTED',
      customerId: `a254-customer-${TAG}`,
      at: ago(999 * DAY),
    });
    const recent = await cartAt({
      status: 'CONVERTED',
      sessionId: `a254-r-${TAG}`,
      at: ago((env.RETENTION_ANALYTICS_DAYS - 1) * DAY),
    });
    const before = await admin.get(`/orders/${order.id}`);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.data).toMatchObject({ id: order.id, orderNumber: paid.orderNumber });

    const dry = await admin.post('/carts/cleanup', { dryRun: true });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    const preview = dry.body.data as CartCleanupReportDto & {
      deleted: number;
      sample: { deleted: string[] };
    };
    expect(preview.deleted).toBeGreaterThanOrEqual(2);
    expect(preview.sample.deleted.slice(0, 2)).toEqual([cartId, customers.id]);
    expect(await stored(cartId)).toBe(true);

    const real = await admin.post('/carts/cleanup', {});
    expect(real.status, JSON.stringify(real.body)).toBe(200);
    expect(real.body.data).toEqual({ ...preview, dryRun: false });
    expect(await stored(cartId)).toBe(false);
    expect(await stored(customers.id)).toBe(false);
    expect(await stored(recent.id)).toBe(true);

    const after = await admin.get(`/orders/${order.id}`);
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect(after.body.data).toEqual(before.body.data);
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).toEqual(order);
  });

  it('never deletes a cart inside the guest window, however short the analytics retention', async () => {
    const days = env.RETENTION_ANALYTICS_DAYS;
    const inside = await cartAt({ status: 'EXPIRED', sessionId: `s8-i-${TAG}`, at: ago(10 * DAY) });
    const outside = await cartAt({
      status: 'EXPIRED',
      sessionId: `s8-o-${TAG}`,
      at: ago((env.CART_GUEST_TTL_DAYS + 2) * DAY),
    });

    (env as { RETENTION_ANALYTICS_DAYS: number }).RETENTION_ANALYTICS_DAYS = 1;
    try {
      await runJob(cleanupJob(), { owner: `cleanup-window-${TAG}`, force: true });
    } finally {
      (env as { RETENTION_ANALYTICS_DAYS: number }).RETENTION_ANALYTICS_DAYS = days;
    }

    expect(await stored(inside.id)).toBe(true);
    expect(await stored(outside.id)).toBe(false);
  });

  it('counts in a dry run what the real run then deletes, a cart it expires first included', async () => {
    const { cartId } = await guestWith('vani-dining-bench');
    await goneFor(cartId, (env.RETENTION_ANALYTICS_DAYS + 20) * DAY);
    const before = await snapshot();

    const dry = await admin.post('/carts/cleanup', { dryRun: true });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    const preview = dry.body.data as CartCleanupReportDto & {
      deleted: number;
      sample: { deleted: string[] };
    };
    expect(preview.deleted).toBeGreaterThanOrEqual(1);
    expect(preview.sample.deleted).toContain(cartId);
    expect(await snapshot()).toEqual(before);

    const real = await admin.post('/carts/cleanup', {});
    expect(real.status, JSON.stringify(real.body)).toBe(200);
    expect(real.body.data).toEqual({ ...preview, dryRun: false });
    expect(await stored(cartId)).toBe(false);
  });
});
