import { randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { CartCleanupReportDto } from '@shared/types/cart';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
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

const admin = {
  get: (path: string) =>
    request(app).get(`${API}/admin${path}`).set('Authorization', `Bearer ${token}`),
  post: (path: string, body: object) =>
    request(app).post(`${API}/admin${path}`).set('Authorization', `Bearer ${token}`).send(body),
};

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

const statusOf = async (id: string) =>
  (await prisma.cart.findUniqueOrThrow({ where: { id } })).status;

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
  const email = `cleanup.orders.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'ORDER_MANAGER' } });
  await prisma.adminUser.create({
    data: {
      email,
      name: 'Cart clean-up',
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
      roles: { create: { roleId: role.id } },
    },
  });
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  token = login.body.data.tokens.accessToken as string;
  expect(token.length).toBeGreaterThan(20);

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
