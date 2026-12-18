import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';
import { parse } from 'csv-parse/sync';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { istDateString } from '@shared/time';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { RATE_LIMIT_META, type RateLimitMeta } from '../src/middleware/authRateLimit';
import { GUARD_META, type GuardMeta } from '../src/middleware/requirePermission';
import { passwordService } from '../src/modules/auth/password.service';
import { auditLogRepository } from '../src/repositories/auditLog.repository';
import { clock } from '../src/utils/clock';

import { superAdminClient, type AdminClient } from './helpers/adminClient';
import { routeChains } from './helpers/routes';

/**
 * D7 (A-175) - the customer, enquiry and audit-log exports: the list's filters, newest first, IST
 * dates, only what the list shows (a closed account's details never), refused above the row cap,
 * read a batch at a time, audited whatever the outcome, and guarded by their export permission.
 * A-150's failure behaviour holds for them as for the catalog export.
 *
 * Every fixture carries this file's tag, so exact sets can be asserted on a seeded database.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Sheesham-Teak-2031';
const tag = randomUUID().slice(0, 6);
const TAG = `Xp${tag}`;
const FORM = `xp-${tag}`;
const ENTITY = `XpAudit${tag}`;

/** 23:59:59 IST on 31 March and the instant after it, the first second of 1 April. */
const LAST_OF_MARCH = new Date('2027-03-31T18:29:59.000Z');
const FIRST_OF_APRIL = new Date('2027-03-31T18:30:00.000Z');

let admin: AdminClient;

type Method = (...args: unknown[]) => unknown;

/**
 * One method of a Prisma delegate replaced while `work` runs, then put back. Not `vi.spyOn`: on the
 * extended client a spy's call-through answers nothing and its restore deletes the method.
 */
async function patched<T>(
  delegate: object,
  method: string,
  replace: (original: Method) => Method,
  work: () => Promise<T>,
): Promise<T> {
  const original = (delegate as Record<string, Method>)[method]!;
  const define = (value: Method) =>
    Object.defineProperty(delegate, method, { configurable: true, writable: true, value });
  define(replace(original));
  try {
    return await work();
  } finally {
    define(original);
  }
}

async function withEnv<T>(
  values: Partial<Pick<typeof env, 'RECORD_EXPORT_MAX_ROWS' | 'EXPORT_BATCH_ROWS'>>,
  work: () => Promise<T>,
): Promise<T> {
  const writable = env as Record<string, unknown>;
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, writable[key]]));
  Object.assign(writable, values);
  try {
    return await work();
  } finally {
    Object.assign(writable, before);
  }
}

/** The CSV's rows, header first, after checking it is a whole CSV download. */
function rowsOf(response: request.Response, name: string): string[][] {
  expect(response.status, String(response.text).slice(0, 300)).toBe(200);
  expect(response.headers['content-type']).toContain('text/csv');
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['content-disposition']).toBe(
    `attachment; filename="clearwood-${name}-${istDateString(clock.now())}.csv"`,
  );
  expect(String(response.text).startsWith('\uFEFF')).toBe(true);
  return parse(String(response.text), { bom: true, relax_column_count: false }) as string[][];
}

/** A signed-in admin whose one role holds exactly `codes`. */
async function adminWith(codes: string[]): Promise<string> {
  const suffix = randomUUID().slice(0, 8);
  const permissions = await prisma.permission.findMany({ where: { code: { in: codes } } });
  expect(permissions).toHaveLength(codes.length);
  const role = await prisma.role.create({
    data: {
      code: `XP_${suffix.toUpperCase()}`,
      name: `Export test ${suffix}`,
      permissions: { create: permissions.map((permission) => ({ permissionId: permission.id })) },
    },
  });
  const email = `xp.${suffix}@clearwood.test`;
  await prisma.adminUser.create({
    data: {
      email,
      name: `Export test ${suffix}`,
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(PASSWORD),
      roles: { create: { roleId: role.id } },
    },
  });
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  return `Bearer ${login.body.data.tokens.accessToken as string}`;
}

let requests = 0;

/** A request id of this file's own: an export's audit row is found by the request that took it. */
const nextRequestId = (): string => `xp-${tag}-${(requests += 1)}`;

/**
 * The outcome row of request `requestId`'s export once it is written (it follows the download),
 * after checking its STARTED row came first with the same filters and actor: `auditService.attempt`
 * writes that row before the export reads anything (A-128), so no data leaves without a record.
 */
async function exportAudit(requestId: string) {
  const rows = await vi.waitFor(
    async () => {
      const found = await prisma.auditLog.findMany({ where: { action: 'EXPORT', requestId } });
      const parsed = found.map((row) => ({
        ...row,
        meta: (JSON.parse(row.meta ?? 'null') ?? {}) as Record<string, unknown>,
      }));
      if (!parsed.some((row) => row.meta.outcome !== 'STARTED')) {
        throw new Error(`the export of ${requestId} is not audited yet`);
      }
      return parsed;
    },
    { timeout: 5_000, interval: 50 },
  );
  const started = rows.filter((row) => row.meta.outcome === 'STARTED');
  const outcome = rows.filter((row) => row.meta.outcome !== 'STARTED');
  expect(started).toHaveLength(1);
  expect(outcome).toHaveLength(1);
  const [first, last] = [started[0]!, outcome[0]!];
  expect(first.meta).toEqual({ filters: last.meta.filters, outcome: 'STARTED' });
  expect(first).toMatchObject({
    entity: last.entity,
    entityId: last.entityId,
    actorType: last.actorType,
    actorId: last.actorId,
    severity: last.severity,
  });
  expect(first.createdAt.getTime()).toBeLessThanOrEqual(last.createdAt.getTime());
  return last;
}

const customers: Record<'asha' | 'bala' | 'chitra' | 'closed', string> = {
  asha: '',
  bala: '',
  chitra: '',
  closed: '',
};

beforeAll(async () => {
  admin = await superAdminClient(`xp.${tag}@clearwood.test`);

  const created = async (
    key: keyof typeof customers,
    data: Omit<Prisma.CustomerUncheckedCreateInput, 'id'>,
  ) => {
    customers[key] = (await prisma.customer.create({ data })).id;
  };
  await created('asha', {
    name: `${TAG} Asha`,
    email: `${tag}.asha@clearwood.test`,
    phone: '+917000012345',
    status: 'ACTIVE',
    emailVerifiedAt: LAST_OF_MARCH,
    lastLoginAt: FIRST_OF_APRIL,
    createdAt: LAST_OF_MARCH,
  });
  await created('bala', {
    name: `${TAG} Bala`,
    email: `${tag}.bala@clearwood.test`,
    status: 'BLOCKED',
    createdAt: new Date('2027-04-02T04:30:00.000Z'),
  });
  await created('chitra', {
    name: `${TAG} Chitra`,
    email: `${tag}.chitra@clearwood.test`,
    status: 'ACTIVE',
    createdAt: new Date('2027-04-03T04:30:00.000Z'),
  });
  // A closed account whose details outlived it (an older closure): the export still leaves them.
  await created('closed', {
    name: `${TAG} Closed Person`,
    email: `${tag}.closed@clearwood.test`,
    phone: '+917000012399',
    status: 'CLOSED',
    emailVerifiedAt: LAST_OF_MARCH,
    lastLoginAt: LAST_OF_MARCH,
    createdAt: new Date('2027-03-01T06:30:00.000Z'),
    deletedAt: FIRST_OF_APRIL,
  });
}, 60_000);

/* ------------------------------------------------------------- customers */

describe('GET /admin/customers/export', () => {
  const download = (query = `q=${TAG}`) => admin.get(`/customers/export?${query}`);

  it('answers the customers the filters match, newest first, as the list shows them', async () => {
    const [header, ...rows] = rowsOf(await download(), 'customers');

    expect(header).toEqual([
      'Customer ID',
      'Name',
      'Email',
      'Phone',
      'Status',
      'Email verified',
      'Phone verified',
      'Joined (IST)',
      'Last signed in (IST)',
    ]);
    expect(rows.map((row) => row[0])).toEqual([
      customers.chitra,
      customers.bala,
      customers.asha,
      customers.closed,
    ]);
    expect(rows[2]).toEqual([
      customers.asha,
      `${TAG} Asha`,
      `${tag}.asha@clearwood.test`,
      // A cell a spreadsheet would read as a formula starts with an apostrophe.
      "'+917000012345",
      'ACTIVE',
      'yes',
      'no',
      '2027-03-31 23:59:59',
      '2027-04-01 00:00:00',
    ]);
  });

  it('applies the list filters: the status and the search', async () => {
    const blocked = rowsOf(await download(`q=${TAG}&status=BLOCKED`), 'customers').slice(1);
    expect(blocked.map((row) => row[0])).toEqual([customers.bala]);

    const byEmail = rowsOf(await download(`q=${tag}.chitra@clearwood.test`), 'customers');
    expect(byEmail.slice(1).map((row) => row[0])).toEqual([customers.chitra]);
  });

  it('exports a closed account as its id, status and joining date alone', async () => {
    const response = await download(`q=${TAG}&status=CLOSED`);
    const rows = rowsOf(response, 'customers').slice(1);

    expect(rows).toEqual([
      [customers.closed, '', '', '', 'CLOSED', 'no', 'no', '2027-03-01 12:00:00', ''],
    ]);
    expect(response.text).not.toContain('Closed Person');
    expect(response.text).not.toContain(`${tag}.closed@`);
    expect(response.text).not.toContain('7000012399');
  });

  it('refuses more rows than the cap before reading any, naming the cap and the match', async () => {
    let reads = 0;
    const response = await withEnv({ RECORD_EXPORT_MAX_ROWS: 3 }, () =>
      patched(
        prisma.customer,
        'findMany',
        (original) => (args) => {
          reads += 1;
          return original(args);
        },
        () => download(),
      ),
    );

    expect(response.status).toBe(422);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body.error).toMatchObject({
      code: 'EXPORT_TOO_LARGE',
      details: { cap: 3, matched: 4 },
    });
    expect(response.body.error.message).toMatch(/Narrow it with a filter/);
    expect(reads).toBe(0);

    const narrowed = await withEnv({ RECORD_EXPORT_MAX_ROWS: 3 }, () =>
      download(`q=${TAG}&status=ACTIVE`),
    );
    expect(rowsOf(narrowed, 'customers')).toHaveLength(3);
  });

  it('reads a batch at a time, never the whole table, and writes every row once', async () => {
    const takes: unknown[] = [];
    const response = await withEnv({ EXPORT_BATCH_ROWS: 1 }, () =>
      patched(
        prisma.customer,
        'findMany',
        (original) => (args) => {
          takes.push((args as { take?: unknown }).take);
          return original(args);
        },
        () => download(),
      ),
    );

    const ids = rowsOf(response, 'customers')
      .slice(1)
      .map((row) => row[0]);
    expect(ids).toEqual([customers.chitra, customers.bala, customers.asha, customers.closed]);
    // Four rows, a row a read, and the read that finds the end.
    expect(takes).toEqual([1, 1, 1, 1, 1]);
  });

  it('audits who took it, with the filters (a search only as searched) and the rows', async () => {
    const id = nextRequestId();
    rowsOf(await download(`q=${TAG}&status=ACTIVE`).set('x-request-id', id), 'customers');

    const audit = await exportAudit(id);
    expect(audit).toMatchObject({
      entity: 'Customer',
      entityId: null,
      severity: 'NOTICE',
      actorType: 'ADMIN_USER',
      actorId: admin.id,
    });
    expect(audit.meta).toEqual({ filters: { searched: true, status: 'ACTIVE' }, rows: 2 });
    expect(JSON.stringify(audit.meta)).not.toContain(TAG);
  });

  it('audits a refused export too, with why', async () => {
    const id = nextRequestId();
    await withEnv({ RECORD_EXPORT_MAX_ROWS: 1 }, () =>
      download(`q=${TAG}&status=ACTIVE`).set('x-request-id', id),
    );

    const audit = await exportAudit(id);
    expect(audit.meta).toEqual({
      filters: { searched: true, status: 'ACTIVE' },
      outcome: 'FAILED',
      error: { status: 422, code: 'EXPORT_TOO_LARGE' },
    });
  });

  it('needs order.customer.export beside order.customer.read', async () => {
    const reader = await adminWith(['order.customer.read']);
    const refused = await request(app)
      .get(`${API}/admin/customers/export?q=${TAG}`)
      .set('Authorization', reader);
    expect(refused.status).toBe(403);
    expect(refused.body.error.details).toEqual({
      required: ['order.customer.read', 'order.customer.export'],
    });

    const exporter = await adminWith(['order.customer.read', 'order.customer.export']);
    const allowed = await request(app)
      .get(`${API}/admin/customers/export?q=${TAG}`)
      .set('Authorization', exporter);
    expect(rowsOf(allowed, 'customers')).toHaveLength(5);
  });
});

/* ------------------------------------------------------------- enquiries */

describe('GET /admin/enquiries/export', () => {
  const ids: Record<'fresh' | 'removed' | 'deleted', string> = {
    fresh: '',
    removed: '',
    deleted: '',
  };
  let categoryName = '';

  beforeAll(async () => {
    const category = await prisma.category.findFirstOrThrow({ where: { deletedAt: null } });
    categoryName = category.name;

    ids.fresh = (
      await prisma.enquiry.create({
        data: {
          formKey: FORM,
          status: 'NEW',
          name: `${TAG} Ravi`,
          email: `${tag}.ravi@clearwood.test`,
          phone: '9876500011',
          city: 'Pune',
          companyName: 'Ravi Interiors',
          message: 'A private message',
          categoryId: category.id,
          assignedToId: admin.id,
          ip: '203.0.113.9',
          createdAt: FIRST_OF_APRIL,
        },
      })
    ).id;
    ids.removed = (
      await prisma.enquiry.create({
        data: {
          formKey: FORM,
          status: 'CLOSED',
          name: '[removed]',
          email: '[removed]',
          phone: '[removed]',
          message: '[removed]',
          city: 'Indore',
          anonymisedAt: new Date('2027-04-02T04:30:00.000Z'),
          createdAt: LAST_OF_MARCH,
        },
      })
    ).id;
    ids.deleted = (
      await prisma.enquiry.create({
        data: {
          formKey: FORM,
          status: 'NEW',
          name: `${TAG} Deleted`,
          createdAt: FIRST_OF_APRIL,
          deletedAt: FIRST_OF_APRIL,
        },
      })
    ).id;
  });

  const download = (query: string) => admin.get(`/enquiries/export?${query}`);

  it('answers the queue the filters match, newest first, as the queue shows it', async () => {
    const response = await download(`formKey=${FORM}`);
    const [header, ...rows] = rowsOf(response, 'enquiries');

    expect(header).toEqual([
      'Enquiry ID',
      'Form',
      'Status',
      'Name',
      'Email',
      'Phone',
      'City',
      'Category',
      'Product ID',
      'Assigned to',
      'Received (IST)',
      'Person removed (IST)',
    ]);
    expect(rows).toEqual([
      [
        ids.fresh,
        FORM,
        'NEW',
        `${TAG} Ravi`,
        `${tag}.ravi@clearwood.test`,
        '9876500011',
        'Pune',
        categoryName,
        '',
        'Coverage admin',
        '2027-04-01 00:00:00',
        '',
      ],
      [
        ids.removed,
        FORM,
        'CLOSED',
        '[removed]',
        '[removed]',
        '[removed]',
        'Indore',
        '',
        '',
        '',
        '2027-03-31 23:59:59',
        '2027-04-02 10:00:00',
      ],
    ]);
    // Never what the queue does not show: the message, the company, the sender's address.
    expect(response.text).not.toContain('A private message');
    expect(response.text).not.toContain('Ravi Interiors');
    expect(response.text).not.toContain('203.0.113.9');
    expect(response.text).not.toContain(ids.deleted);
  });

  it('applies the queue filters and audits them, a search only as searched', async () => {
    const closed = rowsOf(await download(`formKey=${FORM}&status=CLOSED`), 'enquiries');
    expect(closed.slice(1).map((row) => row[0])).toEqual([ids.removed]);

    const id = nextRequestId();
    const searched = rowsOf(
      await download(`formKey=${FORM}&q=${TAG}`).set('x-request-id', id),
      'enquiries',
    );
    expect(searched.slice(1).map((row) => row[0])).toEqual([ids.fresh]);

    const audit = await exportAudit(id);
    expect(audit.entity).toBe('Enquiry');
    expect(audit.meta).toEqual({ filters: { formKey: FORM, searched: true }, rows: 1 });
  });

  it('refuses more rows than the cap', async () => {
    const response = await withEnv({ RECORD_EXPORT_MAX_ROWS: 1 }, () =>
      download(`formKey=${FORM}`),
    );
    expect(response.status).toBe(422);
    expect(response.body.error).toMatchObject({
      code: 'EXPORT_TOO_LARGE',
      details: { cap: 1, matched: 2 },
    });
  });

  it('needs lead.enquiry.export beside lead.enquiry.read', async () => {
    const reader = await adminWith(['lead.enquiry.read']);
    const refused = await request(app)
      .get(`${API}/admin/enquiries/export?formKey=${FORM}`)
      .set('Authorization', reader);
    expect(refused.status).toBe(403);
  });
});

/* ------------------------------------------------------------- audit log */

describe('GET /admin/audit-logs/export', () => {
  const ids: Record<'staff' | 'customer', string> = { staff: '', customer: '' };

  beforeAll(async () => {
    ids.staff = (
      await prisma.auditLog.create({
        data: {
          actorType: 'ADMIN_USER',
          actorId: admin.id,
          actorName: 'Staff Person',
          actorEmail: `${tag}.staff@clearwood.test`,
          realm: 'ADMIN',
          action: 'UPDATE',
          entity: ENTITY,
          entityId: 'thing-1',
          severity: 'NOTICE',
          requestId: `req-${tag}`,
          meta: JSON.stringify({ note: 'meta-secret' }),
          changesJson: JSON.stringify({ before: { x: 'changes-secret' }, after: { x: 1 } }),
          ip: '203.0.113.7',
          userAgent: 'Agent/1.0 secret',
          createdAt: LAST_OF_MARCH,
        },
      })
    ).id;
    ids.customer = (
      await prisma.auditLog.create({
        data: {
          actorType: 'CUSTOMER',
          actorId: customers.asha,
          actorName: 'Customer Person',
          actorEmail: `${tag}.customer@clearwood.test`,
          realm: 'CUSTOMER',
          action: 'LOGIN',
          entity: ENTITY,
          severity: 'INFO',
          createdAt: FIRST_OF_APRIL,
        },
      })
    ).id;
  });

  const download = (query: string) => admin.get(`/audit-logs/export?${query}`);

  it('answers who did what, when: staff named, customers by id, nothing else of theirs', async () => {
    const response = await download(`entity=${ENTITY}`);
    const [header, ...rows] = rowsOf(response, 'audit-log');

    expect(header).toEqual([
      'Time (IST)',
      'Action',
      'Entity',
      'Entity ID',
      'Severity',
      'Realm',
      'Actor type',
      'Actor ID',
      'Actor name',
      'Actor email',
      'Request ID',
    ]);
    expect(rows).toEqual([
      [
        '2027-04-01 00:00:00',
        'LOGIN',
        ENTITY,
        '',
        'INFO',
        'CUSTOMER',
        'CUSTOMER',
        customers.asha,
        '',
        '',
        '',
      ],
      [
        '2027-03-31 23:59:59',
        'UPDATE',
        ENTITY,
        'thing-1',
        'NOTICE',
        'ADMIN',
        'ADMIN_USER',
        admin.id,
        'Staff Person',
        `${tag}.staff@clearwood.test`,
        `req-${tag}`,
      ],
    ]);
    for (const secret of [
      'Customer Person',
      `${tag}.customer@`,
      'meta-secret',
      'changes-secret',
      '203.0.113.7',
      'Agent/1.0',
    ]) {
      expect(response.text).not.toContain(secret);
    }
  });

  it('reads its date filters as IST days, like the trail', async () => {
    const april = rowsOf(await download(`entity=${ENTITY}&from=2027-04-01`), 'audit-log');
    expect(april.slice(1).map((row) => row[1])).toEqual(['LOGIN']);

    const march = rowsOf(await download(`entity=${ENTITY}&to=2027-03-31`), 'audit-log');
    expect(march.slice(1).map((row) => row[1])).toEqual(['UPDATE']);

    const id = nextRequestId();
    rowsOf(await download(`entity=${ENTITY}&action=UPDATE`).set('x-request-id', id), 'audit-log');
    const audit = await exportAudit(id);
    expect(audit.entity).toBe('AuditLog');
    expect(audit.meta).toEqual({ filters: { entity: ENTITY, action: 'UPDATE' }, rows: 1 });
  });

  it('refuses more rows than the cap', async () => {
    const response = await withEnv({ RECORD_EXPORT_MAX_ROWS: 1 }, () =>
      download(`entity=${ENTITY}`),
    );
    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual({ cap: 1, matched: 2 });
  });

  it('needs system.audit.export beside system.audit.read', async () => {
    const reader = await adminWith(['system.audit.read']);
    const refused = await request(app)
      .get(`${API}/admin/audit-logs/export?entity=${ENTITY}`)
      .set('Authorization', reader);
    expect(refused.status).toBe(403);
  });
});

/* ---------------------------------------------------- wiring and failures */

describe('every record export', () => {
  const EXPORTS = {
    'GET /api/v1/admin/customers/export': {
      bucket: 'customer-export',
      codes: ['order.customer.read', 'order.customer.export'],
    },
    'GET /api/v1/admin/enquiries/export': {
      bucket: 'enquiry-export',
      codes: ['lead.enquiry.read', 'lead.enquiry.export'],
    },
    'GET /api/v1/admin/audit-logs/export': {
      bucket: 'audit-export',
      codes: ['system.audit.read', 'system.audit.export'],
    },
  };

  it('is guarded by its export permission and rate limited per admin', () => {
    const chains = routeChains(app);
    for (const [route, expected] of Object.entries(EXPORTS)) {
      const chain = chains.get(route);
      expect(chain, `${route} is not mounted`).toBeDefined();
      const guards = chain!
        .map((handler) => (handler as Record<string, GuardMeta | undefined>)[GUARD_META])
        .filter(Boolean);
      expect(guards, route).toEqual([{ kind: 'permission', codes: expected.codes }]);
      const limiters = chain!
        .map((handler) => (handler as Record<string, RateLimitMeta | undefined>)[RATE_LIMIT_META])
        .filter(Boolean);
      expect(limiters, route).toEqual([
        { bucket: expected.bucket, keyBy: 'principal', identifierOnly: false },
      ]);
    }
  });

  const unavailable = () =>
    new Prisma.PrismaClientKnownRequestError("Can't reach database server", {
      code: 'P1001',
      clientVersion: 'test',
    });

  it('answers 503 with Retry-After, never a header-only file, when the database is unavailable (A-150)', async () => {
    const response = await patched(
      prisma.customer,
      'findMany',
      () => () => Promise.reject(unavailable()),
      () => admin.get(`/customers/export?q=${TAG}`),
    );

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.headers['content-disposition']).toBeUndefined();
  });

  it('sends nothing when its STARTED row cannot be written: no record, no export (A-128 with D7)', async () => {
    const id = nextRequestId();
    const write = auditLogRepository.create.bind(auditLogRepository);
    const refused = vi
      .spyOn(auditLogRepository, 'create')
      .mockImplementation((data, client) =>
        data.requestId === id
          ? Promise.reject(new Error('audit store unavailable'))
          : write(data, client),
      );
    let reads = 0;
    try {
      const response = await patched(
        prisma.customer,
        'findMany',
        (original) => (args) => {
          reads += 1;
          return original(args);
        },
        () => admin.get(`/customers/export?q=${TAG}`).set('x-request-id', id),
      );
      expect(response.status).toBe(500);
      expect(response.headers['content-type']).toContain('application/json');
      expect(response.headers['content-disposition']).toBeUndefined();
    } finally {
      refused.mockRestore();
    }
    expect(reads).toBe(0);
    expect(await prisma.auditLog.count({ where: { requestId: id } })).toBe(0);
  });

  it('breaks the download when a later batch fails, and audits the failure (A-150)', async () => {
    const id = nextRequestId();
    let reads = 0;
    const outcome = await withEnv({ EXPORT_BATCH_ROWS: 1 }, () =>
      patched(
        prisma.enquiry,
        'findMany',
        (original) => (args) => {
          reads += 1;
          return reads === 1 ? original(args) : Promise.reject(new Error('the connection dropped'));
        },
        () =>
          admin
            .get(`/enquiries/export?formKey=${FORM}`)
            .set('x-request-id', id)
            .then(
              (response) => ({ whole: true, status: response.status }),
              (error: Error) => ({ whole: false, status: 0, message: error.message }),
            ),
      ),
    );

    // G1: the first batch was written before the second read failed.
    expect(reads).toBe(2);
    expect(outcome).toMatchObject({ whole: false });

    const audit = await exportAudit(id);
    expect(audit.meta).toEqual({
      filters: { formKey: FORM },
      outcome: 'FAILED',
      error: { status: 500, code: 'INTERNAL_SERVER_ERROR' },
    });
  });
});
