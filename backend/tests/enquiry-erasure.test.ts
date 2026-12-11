import { randomUUID } from 'node:crypto';

import type { Enquiry, Prisma } from '@prisma/client';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { auditService } from '../src/modules/auth/audit.service';
import { passwordService } from '../src/modules/auth/password.service';

/**
 * A-179 (lead decision D8) - an enquiry outlives neither the person's wish to be forgotten nor its
 * purpose: closing an account removes the person from their closed enquiries in the closure's own
 * transaction, and deletes their search history; an enquiry of a closed account that was still
 * open loses the person as it closes. The product, the status and the dates stay, for counts.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Walnut-Dovetail-2026';
const STAFF_PASSWORD = 'Rosewood-Teak-2026';
const REMOVED = '[removed]';
const WAIT = { timeout: 15_000, interval: 20 };

afterEach(() => {
  vi.restoreAllMocks();
});

interface Holder {
  id: string;
  email: string;
  accessToken: string;
}

async function register(): Promise<Holder> {
  const email = `erasure.${randomUUID()}@example.com`;
  const response = await request(app)
    .post(`${API}/auth/register`)
    .send({ name: 'Asha Rao', email, password: PASSWORD });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return {
    id: response.body.data.customer.id as string,
    email,
    accessToken: response.body.data.tokens.accessToken as string,
  };
}

const closeAccount = (holder: Holder) =>
  request(app)
    .post(`${API}/auth/me/close`)
    .set('Authorization', `Bearer ${holder.accessToken}`)
    .send({ confirm: 'CLOSE MY ACCOUNT', password: PASSWORD });

let productId = '';

async function aProduct(): Promise<string> {
  if (!productId) {
    productId = (
      await prisma.product.findFirstOrThrow({
        where: { status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      })
    ).id;
  }
  return productId;
}

/** An enquiry as a shopper sends it, every personal field filled. */
async function enquiry(
  customerId: string | null,
  status: string,
  extra: Partial<Prisma.EnquiryUncheckedCreateInput> = {},
): Promise<Enquiry> {
  return prisma.enquiry.create({
    data: {
      formKey: 'contract-work',
      status,
      name: 'Asha Rao',
      email: 'asha.rao@example.com',
      phone: '+91 98450 12345',
      pincode: '560001',
      city: 'Bengaluru',
      companyName: 'Rao Interiors',
      message: 'Call me on my mobile about twelve teak chairs for 14 Lavelle Road.',
      quantity: 12,
      budgetPaise: 12_000_000,
      productId: await aProduct(),
      customerId,
      detailsJson: JSON.stringify({ siteAddress: '14 Lavelle Road', rooms: 3 }),
      adminNote: 'Spoke to Asha; she wants a visit.',
      ip: '203.0.113.7',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0)',
      ...extra,
    },
  });
}

/** What every enquiry keeps, for counts, whatever happens to the person in it. */
const kept = (row: Enquiry) => ({
  id: row.id,
  formKey: row.formKey,
  status: row.status,
  productId: row.productId,
  city: row.city,
  quantity: row.quantity,
  budgetPaise: row.budgetPaise,
  createdAt: row.createdAt,
});

function expectAnonymised(row: Enquiry, before: Enquiry): void {
  expect(row).toMatchObject({
    ...kept(before),
    name: REMOVED,
    email: REMOVED,
    phone: REMOVED,
    companyName: REMOVED,
    message: REMOVED,
    adminNote: REMOVED,
    detailsJson: null,
    ip: null,
    userAgent: null,
    customerId: null,
  });
  expect(row.anonymisedAt).toBeInstanceOf(Date);
  expect(row.version).toBe(before.version + 1);
}

function expectUntouched(row: Enquiry, before: Enquiry): void {
  expect(row).toEqual(before);
  // G1: the details are really there to keep.
  expect(row.email).toBe('asha.rao@example.com');
  expect(row.anonymisedAt).toBeNull();
}

const reload = (row: Enquiry) => prisma.enquiry.findUniqueOrThrow({ where: { id: row.id } });

const searched = (customerId: string | null, rawQuery: string) =>
  prisma.searchQueryLog.create({
    data: { rawQuery, normalizedQuery: rawQuery, resultCount: 3, hasResults: true, customerId },
  });

describe('closing an account (A-179, lead decision D8)', () => {
  it('removes the person from their closed enquiries and their search history, in the closure', async () => {
    const holder = await register();
    const neighbour = await register();

    const closed = await enquiry(holder.id, 'CLOSED');
    const spam = await enquiry(holder.id, 'SPAM');
    const open = await enquiry(holder.id, 'QUOTED');
    const theirs = await enquiry(neighbour.id, 'CLOSED');
    const guests = await enquiry(null, 'CLOSED');
    const mySearches = [await searched(holder.id, 'teak bed'), await searched(holder.id, 'sofa')];
    const theirSearch = await searched(neighbour.id, 'dining table');

    const response = await closeAccount(holder);
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    expectAnonymised(await reload(closed), closed);
    expectAnonymised(await reload(spam), spam);
    // An open enquiry is still being worked: it is anonymised when it closes.
    expectUntouched(await reload(open), open);
    expectUntouched(await reload(theirs), theirs);
    expectUntouched(await reload(guests), guests);

    expect(
      await prisma.searchQueryLog.count({
        where: { id: { in: mySearches.map((row) => row.id) } },
      }),
    ).toBe(0);
    expect(await prisma.searchQueryLog.count({ where: { id: theirSearch.id } })).toBe(1);

    // The closure's audit row counts them, and names nobody.
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'Customer', entityId: holder.id, action: 'DELETE' },
    });
    expect(audit.meta).toContain('"enquiriesAnonymised":2');
    expect(audit.meta).toContain('"searchQueriesRemoved":2');
    expect(audit.meta).not.toContain('Asha');
  });

  it('changes no enquiry and no search when the closure fails: one transaction', async () => {
    const holder = await register();
    const closed = await enquiry(holder.id, 'CLOSED');
    const search = await searched(holder.id, 'rocking chair');

    // The closure's last statement, its audit row, cannot be stored.
    const unstorable = vi
      .spyOn(auditService, 'rowFromRequest')
      .mockReturnValueOnce({ action: 'DELETE' } as never);
    const response = await closeAccount(holder);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(unstorable).toHaveBeenCalledOnce();

    expectUntouched(await reload(closed), closed);
    expect(await prisma.searchQueryLog.count({ where: { id: search.id } })).toBe(1);
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: holder.id } })).toMatchObject({
      status: 'ACTIVE',
      email: holder.email,
    });
  });
});

/** A staff member who works the enquiry queue, signed in with a Bearer token. */
let staffToken = '';

async function staff(): Promise<string> {
  if (staffToken) return staffToken;
  const email = `erasure.staff.${randomUUID().slice(0, 8)}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  await prisma.adminUser.create({
    data: {
      email,
      name: 'Enquiry Desk',
      passwordHash: await passwordService.hash(STAFF_PASSWORD),
      status: 'ACTIVE',
      roles: { create: { roleId: role.id } },
    },
  });
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: STAFF_PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  staffToken = login.body.data.tokens.accessToken as string;
  return staffToken;
}

const workOn = async (row: Enquiry, body: Record<string, unknown>) =>
  request(app)
    .patch(`${API}/admin/enquiries/${row.id}`)
    .set('Authorization', `Bearer ${await staff()}`)
    .send(body);

describe('closing an enquiry of a closed account (A-179)', () => {
  it('removes the person from it as it closes, in the same write, and records no detail of theirs', async () => {
    const holder = await register();
    const quoted = await enquiry(holder.id, 'QUOTED');
    const fresh = await enquiry(holder.id, 'NEW');
    expect((await closeAccount(holder)).status).toBe(200);
    // Still being worked: the person stays in both.
    expectUntouched(await reload(quoted), quoted);

    // Moved along but not closed: kept.
    const contacted = await workOn(fresh, { status: 'CONTACTED', version: fresh.version });
    expect(contacted.status, JSON.stringify(contacted.body)).toBe(200);
    expect(contacted.body.data).toMatchObject({
      status: 'CONTACTED',
      name: 'Asha Rao',
      anonymisedAt: null,
    });

    // Closed: the person goes with that very write, and the answer shows it.
    const closing = await workOn(quoted, {
      status: 'CLOSED',
      adminNote: 'Asha ordered elsewhere',
      version: quoted.version,
    });
    expect(closing.status, JSON.stringify(closing.body)).toBe(200);
    expect(closing.body.data).toMatchObject({
      status: 'CLOSED',
      name: REMOVED,
      email: REMOVED,
      phone: REMOVED,
      companyName: REMOVED,
      message: REMOVED,
      adminNote: REMOVED,
      customerId: null,
      details: {},
      anonymisedAt: expect.any(String),
    });
    const row = await reload(quoted);
    expect(row).toMatchObject({ ...kept(quoted), status: 'CLOSED', ip: null, userAgent: null });
    expect(row.version).toBe(quoted.version + 2);

    // Its audit row names the move, never the note that named the person.
    await vi.waitFor(
      async () => {
        const audit = await prisma.auditLog.findMany({
          where: { entity: 'Enquiry', entityId: quoted.id, action: 'UPDATE' },
        });
        expect(audit).toHaveLength(1);
        expect(audit[0]!.changesJson).toContain('CLOSED');
        expect(audit[0]!.changesJson).not.toContain('Asha');
      },
      { timeout: 10_000, interval: 25 },
    );
  });

  it('closes an enquiry of an open account as before, the person kept', async () => {
    const holder = await register();
    const open = await enquiry(holder.id, 'CONTACTED');

    const closing = await workOn(open, { status: 'CLOSED', version: open.version });
    expect(closing.status, JSON.stringify(closing.body)).toBe(200);
    expect(closing.body.data).toMatchObject({
      status: 'CLOSED',
      name: 'Asha Rao',
      email: 'asha.rao@example.com',
      customerId: holder.id,
      anonymisedAt: null,
    });
  });

  it('never misses an enquiry closed while its account is closing (S3)', async () => {
    const holder = await register();
    const quoted = await enquiry(holder.id, 'QUOTED');
    const cart = await prisma.cart.create({
      data: { customerId: holder.id, activeOwnerKey: `c:${holder.id}` },
    });
    await staff();

    // The test holds the account's cart, which the closure updates after its enquiries: the
    // closure stops there, its enquiry statement run and its locks held.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const cartLock = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM Cart WHERE id = ${cart.id} FOR UPDATE`;
        held();
        await released;
      },
      { timeout: 30_000 },
    );
    await holding;

    // A supertest request goes out once it is awaited: `then` sends it now.
    const closing = closeAccount(holder).then((response) => response);
    await vi.waitFor(async () => expect(await waitsOn('Cart')).toBeGreaterThan(0), WAIT);
    // Staff close the enquiry meanwhile: it either waits for the closure (on the account's row) or
    // has finished by the time the closure goes on.
    let answered = false;
    const working = workOn(quoted, { status: 'CLOSED', version: quoted.version }).finally(() => {
      answered = true;
    });
    await vi.waitFor(async () => {
      if (!answered) expect(await waitsOn('Customer', 'Enquiry')).toBeGreaterThan(0);
    }, WAIT);
    release();
    await cartLock;

    const [closed, worked] = await Promise.all([closing, working]);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(worked.status, JSON.stringify(worked.body)).toBe(200);
    // The close saw the closed account: the person is gone from the enquiry.
    const row = await reload(quoted);
    expect(row).toMatchObject({ status: 'CLOSED', name: REMOVED, customerId: null });
    expect(row.anonymisedAt).toBeInstanceOf(Date);
  });
});

/**
 * How many statements of this test's database, naming one of `tables`, have run for a second or
 * more: a lock wait, since nothing on these few rows takes that long otherwise.
 */
async function waitsOn(...tables: string[]): Promise<number> {
  const rows = await prisma.$queryRaw<{ info: string | null }[]>`
    SELECT INFO AS info FROM information_schema.PROCESSLIST
    WHERE DB = DATABASE() AND COMMAND <> 'Sleep' AND TIME >= 1`;
  return rows.filter((row) => tables.some((table) => row.info?.includes(table))).length;
}
