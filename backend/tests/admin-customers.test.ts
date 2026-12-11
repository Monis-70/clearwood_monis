import { randomInt, randomUUID } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type {
  AdminCustomerAddressDto,
  AdminCustomerDto,
  AdminCustomerGroupDto,
  AdminCustomerStatusChangeDto,
  AdminCustomerSummaryDto,
  AdminCustomerWishlistDto,
} from '@shared/types/auth';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { auditService } from '../src/modules/auth/audit.service';
import { passwordService } from '../src/modules/auth/password.service';
import { adminCustomerRepository } from '../src/repositories/adminCustomer.repository';

/**
 * AG-1 - customers in the admin: find them (an email or a phone from its start, on an index; a name
 * anywhere in it, BC-61), view one, block and unblock (version-checked, CSRF-protected, audited;
 * blocking ends every session at once).
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_API = `${API}/admin`;
const TEST_PASSWORD = 'Rosewood-Teak-2026';
const CUSTOMER_PASSWORD = 'Walnut-Dovetail-2026';
const WAIT = { timeout: 10_000, interval: 25 };

interface Session {
  header: string;
  csrf: string;
}

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

async function admin(email: string, roleCode: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Customers ${roleCode}`,
      passwordHash: await passwordService.hash(TEST_PASSWORD),
      status: 'ACTIVE',
    },
  });
  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const response = await request(app)
    .post(`${ADMIN_API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const jar = cookiesOf(response);
  return {
    header: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

const as = (session: Session) => ({
  get: (path: string) => request(app).get(`${ADMIN_API}${path}`).set('Cookie', session.header),
  post: (path: string, body: object, csrf = true) => {
    const call = request(app).post(`${ADMIN_API}${path}`).set('Cookie', session.header);
    return (csrf ? call.set('X-CSRF-Token', session.csrf) : call).send(body);
  },
});

/** A unique prefix for this run, so searches find exactly the customers made here. */
const tag = `Q${randomUUID().slice(0, 8)}`;

async function customer(name: string) {
  const email = `${name.toLowerCase()}.${tag.toLowerCase()}@example.com`;
  const phone = `91${randomInt(6_000_000_000, 10_000_000_000)}`;
  const response = await request(app)
    .post(`${API}/auth/register`)
    .send({ name: `${tag} ${name}`, email, phone, password: CUSTOMER_PASSWORD });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return {
    id: response.body.data.customer.id as string,
    email,
    phone,
    accessToken: response.body.data.tokens.accessToken as string,
    cookie: cookiesOf(response)
      .map((cookie) => cookie.split(';')[0])
      .join('; '),
  };
}

let orderManager: Session;
let catalogManager: Session;

beforeAll(async () => {
  orderManager = await admin('customers.orders@clearwood.local', 'ORDER_MANAGER');
  catalogManager = await admin('customers.catalog@clearwood.local', 'CATALOG_MANAGER');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the customer directory (AG-1)', () => {
  it('finds customers by the start of their name, email or phone, paginated', async () => {
    const declared = {
      id: true,
      name: true,
      email: true,
      phone: true,
      status: true,
      emailVerified: true,
      phoneVerified: true,
      lastLoginAt: true,
      createdAt: true,
    } satisfies Record<keyof AdminCustomerSummaryDto, true>;

    const meera = await customer('Meera');
    const kabir = await customer('Kabir');
    const ids = (response: request.Response) =>
      (response.body.data as AdminCustomerSummaryDto[]).map((row) => row.id);

    // A name, in name order; every row has exactly the shared type's keys.
    const byName = await as(orderManager).get(`/customers?q=${tag}`);
    expect(byName.status, JSON.stringify(byName.body)).toBe(200);
    expect(ids(byName)).toEqual([kabir.id, meera.id]);
    expect(byName.body.meta).toMatchObject({ page: 1, total: 2, hasNext: false });
    for (const row of byName.body.data as object[]) {
      expect(Object.keys(row).sort()).toEqual(Object.keys(declared).sort());
    }

    // An email from its start, with or without the @ part.
    expect(
      ids(await as(orderManager).get(`/customers?q=${encodeURIComponent(meera.email)}`)),
    ).toEqual([meera.id]);
    expect(
      ids(await as(orderManager).get(`/customers?q=${meera.email.slice(0, 14).toUpperCase()}`)),
    ).toContain(meera.id);

    // A phone as a person writes it, with or without the country code.
    const spaced = `+91 ${kabir.phone.slice(2, 7)} ${kabir.phone.slice(7)}`;
    expect(ids(await as(orderManager).get(`/customers?q=${encodeURIComponent(spaced)}`))).toEqual([
      kabir.id,
    ]);
    expect(ids(await as(orderManager).get(`/customers?q=${kabir.phone.slice(2)}`))).toEqual([
      kabir.id,
    ]);

    // Paged, filtered, sorted on request.
    const first = await as(orderManager).get(`/customers?q=${tag}&limit=1`);
    expect(ids(first)).toEqual([kabir.id]);
    expect(first.body.meta).toMatchObject({ total: 2, totalPages: 2, hasNext: true });
    expect(ids(await as(orderManager).get(`/customers?q=${tag}&status=BLOCKED`))).toEqual([]);
    expect(ids(await as(orderManager).get(`/customers?q=${tag}&sort=name&order=desc`))).toEqual([
      meera.id,
      kabir.id,
    ]);
    expect((await as(orderManager).get('/customers?sort=lastLoginAt')).status).toBe(422);

    // Newest first without a search.
    const newest = (await as(orderManager).get('/customers?limit=2')).body
      .data as AdminCustomerSummaryDto[];
    expect(newest.map((row) => row.id)).toEqual([kabir.id, meera.id]);

    expect((await request(app).get(`${ADMIN_API}/customers`)).status).toBe(401);
    expect((await as(catalogManager).get('/customers')).status).toBe(403);
  });

  it('finds a customer by any part of the name, a page at a time (BC-61, UX-66)', async () => {
    // A part no other name holds, inside a word in the middle of each name: never at its start.
    const part = `mid${randomUUID().slice(0, 6)}`;
    const made: string[] = [];
    for (const first of ['Anaya', 'Ishaan', 'Zoya']) {
      const row = await prisma.customer.create({
        data: {
          name: `${first} Ra${part}war`,
          email: `${first.toLowerCase()}.${part}@example.com`,
          status: 'ACTIVE',
        },
      });
      made.push(row.id);
    }
    const ids = (response: request.Response) =>
      (response.body.data as AdminCustomerSummaryDto[]).map((row) => row.id);

    // Found in name order, whatever the case typed.
    const found = await as(orderManager).get(`/customers?q=${part.toUpperCase()}`);
    expect(found.status, JSON.stringify(found.body)).toBe(200);
    expect(ids(found)).toEqual(made);
    expect(found.body.meta).toMatchObject({ page: 1, total: 3, hasNext: false });

    // Bounded by the page asked for (R5).
    const first = await as(orderManager).get(`/customers?q=${part}&limit=2`);
    expect(ids(first)).toEqual(made.slice(0, 2));
    expect(first.body.meta).toMatchObject({ total: 3, totalPages: 2, hasNext: true });
    const second = await as(orderManager).get(`/customers?q=${part}&limit=2&page=2`);
    expect(ids(second)).toEqual(made.slice(2));
    expect(second.body.meta).toMatchObject({ total: 3, hasNext: false });
  });

  it('searches an email or a phone through an index, and lists the newest without a scan (EXPLAIN)', async () => {
    /** EXPLAIN's columns; Prisma names them positionally (f4 type, f5 possible_keys, f6 key, f11 Extra). */
    const explain = async (sql: string) => {
      const [row] = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(`EXPLAIN ${sql}`);
      const column = (name: string, position: string) =>
        String(row?.[name] ?? row?.[position] ?? '');
      // EXPLAIN answers BigInt columns (rows, id), which JSON.stringify refuses.
      const shown = JSON.stringify(row, (_key, value: unknown) =>
        typeof value === 'bigint' ? Number(value) : value,
      );
      return {
        type: column('type', 'f4'),
        possibleKeys: column('possible_keys', 'f5'),
        key: column('key', 'f6'),
        extra: column('Extra', 'f11'),
        shown,
      };
    };
    const offered = async (where: string, order: string, index: string) => {
      const plan = await explain(
        `SELECT * FROM \`Customer\` WHERE ${where} ORDER BY ${order} LIMIT 20`,
      );
      expect(plan.possibleKeys, `${where}: ${plan.shown}`).toContain(index);
      expect(plan.type, `${where}: ${plan.shown}`).not.toBe('ALL');
    };

    // A directory the size of a real shop's, with fresh statistics, so the optimizer plans as it
    // would in production rather than scanning a table of five rows.
    await prisma.customer.createMany({
      data: Array.from({ length: 3000 }, (_, index) => ({
        name: `Bulk ${tag} ${index}`,
        email: `bulk.${index}.${tag.toLowerCase()}@example.com`,
        phone: `5${String(index).padStart(5, '0')}${String(randomInt(100_000, 999_999))}`,
      })),
    });
    await prisma.$queryRawUnsafe('ANALYZE TABLE `Customer`');

    await offered("`email` LIKE 'meera%'", '`email` ASC, `id` ASC', 'Customer_email_key');
    await offered(
      "(`phone` LIKE '98200%' OR `phone` LIKE '9198200%')",
      '`phone` ASC, `id` ASC',
      'Customer_phone_key',
    );
    // A name is matched anywhere in it (BC-61), which no index serves: the page bounds what it
    // answers, and an index for it is Phase 6's.

    // Newest first walks the createdAt index backwards: no filesort, no scan.
    const newest = await explain(
      'SELECT * FROM `Customer` ORDER BY `createdAt` DESC, `id` DESC LIMIT 20',
    );
    expect(newest.key, newest.shown).toBe('Customer_createdAt_idx');
    expect(newest.extra, newest.shown).toContain('Backward index scan');
    expect(newest.extra).not.toContain('filesort');
  });
});

describe('blocking and unblocking a customer (AG-1)', () => {
  it('is version-checked, CSRF-protected and audited, and a block ends every session at once', async () => {
    const declared = {
      id: true,
      name: true,
      email: true,
      phone: true,
      status: true,
      emailVerified: true,
      phoneVerified: true,
      lastLoginAt: true,
      createdAt: true,
      marketingOptIn: true,
      acceptsWhatsapp: true,
      lockedUntil: true,
      statusReason: true,
      statusChangedAt: true,
      closedAt: true,
      version: true,
    } satisfies Record<keyof AdminCustomerDto, true>;

    const target = await customer('Blocked');
    const other = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: target.email, password: CUSTOMER_PASSWORD });
    expect(other.status).toBe(200);

    const read = await as(orderManager).get(`/customers/${target.id}`);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(Object.keys(read.body.data).sort()).toEqual(Object.keys(declared).sort());
    expect(read.body.data).toMatchObject({ status: 'ACTIVE', version: 0, closedAt: null });

    const block = { status: 'BLOCKED', reason: 'Chargeback under review', version: 0 };
    expect(
      (await as(orderManager).post(`/customers/${target.id}/status`, block, false)).status,
    ).toBe(403);
    expect((await as(catalogManager).post(`/customers/${target.id}/status`, block)).status).toBe(
      403,
    );
    expect(
      (await as(orderManager).post(`/customers/${target.id}/status`, { ...block, reason: '' }))
        .status,
    ).toBe(422);
    const stale = await as(orderManager).post(`/customers/${target.id}/status`, {
      ...block,
      version: 7,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_RESOURCE');

    const blocked = await as(orderManager).post(`/customers/${target.id}/status`, block);
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);
    expect(blocked.body.data).toMatchObject({
      status: 'BLOCKED',
      statusReason: 'Chargeback under review',
      version: 1,
    });

    // The customer's very next call, with a token issued before the block, is refused ...
    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${target.accessToken}`);
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe('ACCOUNT_DISABLED');
    // ... no session can renew, and signing in says the account can't be used.
    const tokens = await prisma.refreshToken.findMany({
      where: { principalType: 'CUSTOMER', principalId: target.id },
    });
    expect(tokens.length).toBeGreaterThan(1);
    expect(tokens.every((token) => token.revokedAt !== null)).toBe(true);
    expect(
      (await request(app).post(`${API}/auth/refresh`).set('Cookie', target.cookie).send({})).status,
    ).toBe(401);
    const signIn = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: target.email, password: CUSTOMER_PASSWORD });
    expect(signIn.body.error.code).toBe('ACCOUNT_DISABLED');

    await vi.waitFor(async () => {
      const audit = await prisma.auditLog.findMany({
        where: { entity: 'Customer', entityId: target.id, action: 'UPDATE' },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ severity: 'CRITICAL' });
      expect(audit[0]!.meta).toContain('Chargeback under review');
      expect(audit[0]!.changesJson).toContain('BLOCKED');
    }, WAIT);

    const unblocked = await as(orderManager).post(`/customers/${target.id}/status`, {
      status: 'ACTIVE',
      reason: 'Resolved with the bank',
      version: 1,
    });
    expect(unblocked.status, JSON.stringify(unblocked.body)).toBe(200);
    expect(unblocked.body.data).toMatchObject({ status: 'ACTIVE', version: 2 });
    expect(
      (
        await request(app)
          .post(`${API}/auth/login`)
          .send({ identifier: target.email, password: CUSTOMER_PASSWORD })
      ).status,
    ).toBe(200);

    expect((await as(orderManager).get('/customers/no-such-customer')).status).toBe(404);
  });

  it('commits a block with its audit row, or not at all (BC-45, S1)', async () => {
    const target = await customer('Atomic');
    // G1: the account has a live session for a block to end.
    const live = { principalType: 'CUSTOMER', principalId: target.id, revokedAt: null };
    expect(await prisma.refreshToken.count({ where: live })).toBeGreaterThan(0);

    // The audit row, the transaction's last statement, cannot be stored.
    const unstorable = vi
      .spyOn(auditService, 'rowFromRequest')
      .mockReturnValueOnce({ action: 'UPDATE' } as never);
    const refused = await as(orderManager).post(`/customers/${target.id}/status`, {
      status: 'BLOCKED',
      reason: 'Trying the rollback',
      version: 0,
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.success).toBe(false);
    expect(unstorable).toHaveBeenCalledOnce();

    // Nothing moved: the status, its version and reason, the sessions, the audit trail.
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({
      status: 'ACTIVE',
      version: 0,
      statusReason: null,
    });
    expect(await prisma.refreshToken.count({ where: live })).toBeGreaterThan(0);
    expect(
      await prisma.auditLog.count({
        where: { entity: 'Customer', entityId: target.id, action: 'UPDATE' },
      }),
    ).toBe(0);
  });

  it('leaves a closed account closed', async () => {
    const closed = await customer('Closed');
    await prisma.customer.update({
      where: { id: closed.id },
      data: { status: 'CLOSED', email: null, phone: null, name: null, deletedAt: new Date() },
    });

    const read = await as(orderManager).get(`/customers/${closed.id}`);
    expect(read.status).toBe(200);
    expect(read.body.data).toMatchObject({ status: 'CLOSED', name: null, email: null });
    expect(read.body.data.closedAt).toEqual(expect.any(String));

    const refused = await as(orderManager).post(`/customers/${closed.id}/status`, {
      status: 'ACTIVE',
      reason: 'Reopen it',
      version: read.body.data.version as number,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('CUSTOMER_CLOSED');
  });

  it('refuses a block decided before the account closed (A-212 class)', async () => {
    const target = await customer('Racing');
    // Staff read the account; it closes before the block is written. Closing moves no version.
    const findById = adminCustomerRepository.findById.bind(adminCustomerRepository);
    let closedOnce = false;
    vi.spyOn(adminCustomerRepository, 'findById').mockImplementation(async (id: string) => {
      const row = await findById(id);
      if (!closedOnce && id === target.id) {
        closedOnce = true;
        const closed = await request(app)
          .post(`${API}/auth/me/close`)
          .set('Authorization', `Bearer ${target.accessToken}`)
          .send({ confirm: 'CLOSE MY ACCOUNT', password: CUSTOMER_PASSWORD });
        expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      }
      return row;
    });

    const blocked = await as(orderManager).post(`/customers/${target.id}/status`, {
      status: 'BLOCKED',
      reason: 'Asha Rao disputes order CW-14',
      version: 0,
    });
    expect(closedOnce).toBe(true);
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(409);
    expect(blocked.body.error.code).toBe('CUSTOMER_CLOSED');
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({
      status: 'CLOSED',
      statusReason: null,
    });
    expect(
      await prisma.auditLog.count({
        where: { entity: 'Customer', entityId: target.id, action: 'UPDATE' },
      }),
    ).toBe(0);
  });
});

describe("a customer's records in the admin (BC-45)", () => {
  const staffId = async (): Promise<{ id: string; name: string }> =>
    prisma.adminUser.findUniqueOrThrow({
      where: { email: 'customers.orders@clearwood.local' },
      select: { id: true, name: true },
    });

  it('lists the status changes - who, when, from what to what and why - newest first, paged', async () => {
    const declared = {
      id: true,
      from: true,
      to: true,
      reason: true,
      actorType: true,
      actorId: true,
      actorName: true,
      at: true,
    } satisfies Record<keyof AdminCustomerStatusChangeDto, true>;

    const target = await customer('History');
    const other = await customer('Elsewhere');
    const staff = await staffId();
    const move = async (id: string, status: 'ACTIVE' | 'BLOCKED', reason: string) => {
      const read = await as(orderManager).get(`/customers/${id}`);
      const moved = await as(orderManager).post(`/customers/${id}/status`, {
        status,
        reason,
        version: read.body.data.version as number,
      });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    };
    await move(target.id, 'BLOCKED', 'Chargeback under review');
    await move(other.id, 'BLOCKED', 'Someone else entirely');
    await move(target.id, 'ACTIVE', 'Resolved with the bank');

    // Neither a sign-in nor a profile change is a status change.
    const signedIn = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: target.email, password: CUSTOMER_PASSWORD });
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    const renamed = await request(app)
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${signedIn.body.data.tokens.accessToken as string}`)
      .send({ name: `${tag} History Renamed` });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);

    const history = await as(orderManager).get(`/customers/${target.id}/status-history`);
    expect(history.status, JSON.stringify(history.body)).toBe(200);
    const rows = history.body.data as AdminCustomerStatusChangeDto[];
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(Object.keys(declared).sort());
    const byStaff = { actorType: 'ADMIN_USER', actorId: staff.id, actorName: staff.name };
    expect(rows).toEqual([
      {
        ...byStaff,
        id: expect.any(String),
        from: 'BLOCKED',
        to: 'ACTIVE',
        reason: 'Resolved with the bank',
        at: expect.any(String),
      },
      {
        ...byStaff,
        id: expect.any(String),
        from: 'ACTIVE',
        to: 'BLOCKED',
        reason: 'Chargeback under review',
        at: expect.any(String),
      },
    ]);
    expect(Date.parse(rows[0]!.at)).toBeGreaterThanOrEqual(Date.parse(rows[1]!.at));
    expect(history.body.meta).toMatchObject({ page: 1, total: 2, hasNext: false });

    // A page at a time (R5).
    const first = await as(orderManager).get(`/customers/${target.id}/status-history?limit=1`);
    expect((first.body.data as AdminCustomerStatusChangeDto[]).map((row) => row.id)).toEqual([
      rows[0]!.id,
    ]);
    expect(first.body.meta).toMatchObject({ total: 2, totalPages: 2, hasNext: true });

    // Each customer's own: the other block is listed under them alone.
    const theirs = await as(orderManager).get(`/customers/${other.id}/status-history`);
    expect((theirs.body.data as AdminCustomerStatusChangeDto[]).map((row) => row.reason)).toEqual([
      'Someone else entirely',
    ]);

    // Closing the account is the customer's own change, and keeps no name (BC-29).
    const closing = await customer('Closing');
    const closed = await request(app)
      .post(`${API}/auth/me/close`)
      .set('Authorization', `Bearer ${closing.accessToken}`)
      .send({ confirm: 'CLOSE MY ACCOUNT', password: CUSTOMER_PASSWORD });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    const closure = await as(orderManager).get(`/customers/${closing.id}/status-history`);
    expect(closure.body.data).toEqual([
      {
        id: expect.any(String),
        from: 'ACTIVE',
        to: 'CLOSED',
        reason: null,
        actorType: 'CUSTOMER',
        actorId: closing.id,
        actorName: null,
        at: expect.any(String),
      },
    ]);

    expect((await as(orderManager).get('/customers/no-such-customer/status-history')).status).toBe(
      404,
    );
    expect((await as(catalogManager).get(`/customers/${target.id}/status-history`)).status).toBe(
      403,
    );
    expect(
      (await as(orderManager).get(`/customers/${target.id}/status-history?sort=reason`)).status,
    ).toBe(422);
  });

  it("reads a customer's addresses, groups and wishlists - theirs alone, a page at a time", async () => {
    const addressKeys = {
      id: true,
      label: true,
      type: true,
      usage: true,
      fullName: true,
      phone: true,
      altPhone: true,
      line1: true,
      line2: true,
      landmark: true,
      city: true,
      state: true,
      stateCode: true,
      pincode: true,
      country: true,
      isDefaultShipping: true,
      isDefaultBilling: true,
      deliveryInstructions: true,
      isVerified: true,
      createdAt: true,
      updatedAt: true,
    } satisfies Record<keyof AdminCustomerAddressDto, true>;
    const groupKeys = {
      id: true,
      code: true,
      name: true,
      isActive: true,
      isDefault: true,
      priority: true,
      discountBp: true,
      assignedAt: true,
    } satisfies Record<keyof AdminCustomerGroupDto, true>;
    const wishlistKeys = {
      id: true,
      name: true,
      isDefault: true,
      isPublic: true,
      itemCount: true,
      createdAt: true,
      updatedAt: true,
    } satisfies Record<keyof AdminCustomerWishlistDto, true>;
    const keysOf = (rows: object[]) => rows.map((row) => Object.keys(row).sort());

    const holder = await customer('Records');
    const neighbour = await customer('Neighbour');
    const suffix = randomUUID().slice(0, 6).toUpperCase();

    // Addresses: two of theirs (the default shipping one older), one they deleted, a neighbour's.
    const place = (customerId: string, line1: string, extra: object = {}) =>
      prisma.address.create({
        data: {
          customerId,
          fullName: 'Asha Rao',
          phone: '919845012345',
          line1,
          city: 'Bengaluru',
          state: 'Karnataka',
          stateCode: 'KA',
          pincode: '560001',
          ...extra,
        },
      });
    const home = await place(holder.id, '12 Lavelle Road', { isDefaultShipping: true });
    const office = await place(holder.id, '4 MG Road', { label: 'Office' });
    await place(holder.id, '9 Deleted Lane', { deletedAt: new Date() });
    await place(neighbour.id, '1 Next Door');

    // Groups: two live ones and a deleted one; the neighbour shares one.
    const groupOf = (code: string, priority: number, extra: object = {}) =>
      prisma.customerGroup.create({
        data: { code: `${code}_${suffix}`, name: `Records ${code}`, priority, ...extra },
      });
    const vip = await groupOf('VIP', 300, { discountBp: 500 });
    const trade = await groupOf('TRADE', 200);
    const gone = await groupOf('GONE', 900, { deletedAt: new Date(), isActive: false });
    await prisma.customerGroupMember.createMany({
      data: [trade, vip, gone].map((group) => ({ customerId: holder.id, groupId: group.id })),
    });
    await prisma.customerGroupMember.create({
      data: { customerId: neighbour.id, groupId: trade.id },
    });

    // Wishlists: the default with two products, another with one, a deleted one, a neighbour's.
    const products = await prisma.product.findMany({
      where: { status: 'ACTIVE', deletedAt: null },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 2,
    });
    expect(products).toHaveLength(2);
    const list = async (customerId: string, name: string, items: string[], extra: object = {}) =>
      prisma.wishlist.create({
        data: {
          customerId,
          name,
          itemCount: items.length,
          ...extra,
          items: {
            create: items.map((productId) => ({
              productId,
              lineKey: productId,
              addedPricePaise: 1,
            })),
          },
        },
      });
    const saved = await list(holder.id, 'Saved', [products[0]!.id, products[1]!.id], {
      isDefault: true,
    });
    const living = await list(holder.id, 'Living room', [products[0]!.id], { isPublic: true });
    await list(holder.id, 'Thrown away', [], { deletedAt: new Date() });
    await list(neighbour.id, 'Not theirs', [products[1]!.id]);

    // Addresses: the default shipping one first, then the newest; their own fields, no others.
    const addresses = await as(orderManager).get(`/customers/${holder.id}/addresses`);
    expect(addresses.status, JSON.stringify(addresses.body)).toBe(200);
    const addressRows = addresses.body.data as AdminCustomerAddressDto[];
    expect(addressRows.map((row) => row.id)).toEqual([home.id, office.id]);
    expect(keysOf(addressRows)).toEqual(addressRows.map(() => Object.keys(addressKeys).sort()));
    expect(addressRows[1]).toMatchObject({
      label: 'Office',
      line1: '4 MG Road',
      pincode: '560001',
    });
    expect(addresses.body.meta).toMatchObject({ total: 2, hasNext: false });
    const firstAddress = await as(orderManager).get(`/customers/${holder.id}/addresses?limit=1`);
    expect((firstAddress.body.data as AdminCustomerAddressDto[]).map((row) => row.id)).toEqual([
      home.id,
    ]);
    expect(firstAddress.body.meta).toMatchObject({ total: 2, hasNext: true });

    // Groups: the highest priority first; a deleted group is not a membership.
    const groups = await as(orderManager).get(`/customers/${holder.id}/groups`);
    expect(groups.status, JSON.stringify(groups.body)).toBe(200);
    const groupRows = groups.body.data as AdminCustomerGroupDto[];
    expect(groupRows.map((row) => row.id)).toEqual([vip.id, trade.id]);
    expect(keysOf(groupRows)).toEqual(groupRows.map(() => Object.keys(groupKeys).sort()));
    expect(groupRows[0]).toMatchObject({
      code: vip.code,
      name: vip.name,
      priority: 300,
      discountBp: 500,
      isActive: true,
      isDefault: false,
      assignedAt: expect.any(String),
    });
    expect(groups.body.meta).toMatchObject({ total: 2 });

    // Wishlists: names and counts, the default first; never an item or a price.
    const wishlists = await as(orderManager).get(`/customers/${holder.id}/wishlists`);
    expect(wishlists.status, JSON.stringify(wishlists.body)).toBe(200);
    const wishlistRows = wishlists.body.data as AdminCustomerWishlistDto[];
    expect(wishlistRows).toMatchObject([
      { id: saved.id, name: 'Saved', isDefault: true, isPublic: false, itemCount: 2 },
      { id: living.id, name: 'Living room', isDefault: false, isPublic: true, itemCount: 1 },
    ]);
    expect(keysOf(wishlistRows)).toEqual(wishlistRows.map(() => Object.keys(wishlistKeys).sort()));
    expect(wishlists.body.meta).toMatchObject({ total: 2 });

    // The neighbour's records are theirs (G1: each read is real for them too).
    const theirs = await Promise.all(
      ['addresses', 'groups', 'wishlists'].map((records) =>
        as(orderManager).get(`/customers/${neighbour.id}/${records}`),
      ),
    );
    expect(theirs.map((response) => (response.body.data as unknown[]).length)).toEqual([1, 1, 1]);

    for (const records of ['addresses', 'groups', 'wishlists']) {
      expect((await as(orderManager).get(`/customers/no-such-customer/${records}`)).status).toBe(
        404,
      );
      expect((await as(catalogManager).get(`/customers/${holder.id}/${records}`)).status).toBe(403);
      expect(
        (await as(orderManager).get(`/customers/${holder.id}/${records}?sort=secret`)).status,
      ).toBe(422);
    }
  });

  it('forgets the groups and the reason staff wrote when the account closes; the history keeps it (A-232)', async () => {
    const holder = await customer('Leaving');
    const neighbour = await customer('Staying');
    const suffix = randomUUID().slice(0, 6).toUpperCase();
    const group = await prisma.customerGroup.create({
      data: { code: `LEAVING_${suffix}`, name: 'Leaving trade', priority: 150 },
    });
    await prisma.customerGroupMember.createMany({
      data: [holder.id, neighbour.id].map((customerId) => ({ customerId, groupId: group.id })),
    });

    // Staff blocked the account once, with a reason about the person, then let it back in.
    for (const [status, reason, version] of [
      ['BLOCKED', 'Asha Rao disputes order CW-12 by phone', 0],
      ['ACTIVE', 'Asha Rao called back: resolved', 1],
    ] as const) {
      const moved = await as(orderManager).post(`/customers/${holder.id}/status`, {
        status,
        reason,
        version,
      });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    }
    // G1: what the closure must forget is there before it.
    const before = await as(orderManager).get(`/customers/${holder.id}`);
    expect(before.body.data.statusReason).toBe('Asha Rao called back: resolved');
    expect(
      ((await as(orderManager).get(`/customers/${holder.id}/groups`)).body.data as unknown[])
        .length,
    ).toBe(1);

    const closed = await request(app)
      .post(`${API}/auth/me/close`)
      .set('Authorization', `Bearer ${holder.accessToken}`)
      .send({ confirm: 'CLOSE MY ACCOUNT', password: CUSTOMER_PASSWORD });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);

    const after = await as(orderManager).get(`/customers/${holder.id}`);
    expect(after.body.data).toMatchObject({ status: 'CLOSED', statusReason: null });
    const groups = await as(orderManager).get(`/customers/${holder.id}/groups`);
    expect(groups.status, JSON.stringify(groups.body)).toBe(200);
    expect(groups.body.data).toEqual([]);
    expect(await prisma.customerGroupMember.count({ where: { customerId: holder.id } })).toBe(0);
    // The neighbour stays in the group.
    expect(
      await prisma.customerGroupMember.count({
        where: { customerId: neighbour.id, groupId: group.id },
      }),
    ).toBe(1);

    // The reasons stay in the audit rows that recorded them: the status history still tells them.
    const history = await as(orderManager).get(`/customers/${holder.id}/status-history`);
    expect(
      (history.body.data as AdminCustomerStatusChangeDto[]).map((row) => [row.to, row.reason]),
    ).toEqual([
      ['CLOSED', null],
      ['ACTIVE', 'Asha Rao called back: resolved'],
      ['BLOCKED', 'Asha Rao disputes order CW-12 by phone'],
    ]);
    // The closure's audit row counts the memberships it ended.
    const closure = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'Customer', entityId: holder.id, action: 'DELETE' },
    });
    expect(closure.meta).toContain('"groupMembershipsRemoved":1');
  });
});
