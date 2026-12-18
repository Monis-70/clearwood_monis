import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import express, { type Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { logger } from '../src/config/logger';
import { prisma } from '../src/config/prisma';
import { clip, COLUMN_SIZES, IP_MAX, REFERRER_MAX, USER_AGENT_MAX } from '../src/db/columnSizes';
import { requestId as assignRequestId } from '../src/middleware/requestId';
import { auditService } from '../src/modules/auth/audit.service';
import { passwordService } from '../src/modules/auth/password.service';
import { maskRecipient } from '../src/modules/notifications/maskRecipient';
import { auditLogRepository } from '../src/repositories/auditLog.repository';
import { requestContext, validIp } from '../src/utils/requestContext';

import { placeOnlineOrder } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * AUDIT A-023 - what a request says about itself (its id, its address, its User-Agent and its
 * Referer) is written by sign-in, sessions, the audit trail, checkout, enquiries, one-time codes
 * and search. Every column that keeps it has a size, and MySQL's strict mode refuses a longer
 * value, so the write it rides on used to fail: a long User-Agent could not sign in or place an
 * order, and every audit row it touched was lost. A header is clipped to its column; an address
 * that is not an IPv4 or IPv6 address is not stored at all.
 */

const app = createApp();
/** The same API behind a proxy it trusts, so `X-Forwarded-For` decides the caller's address. */
const proxied = createApp();
proxied.set('trust proxy', ['loopback']);

const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const TAG = randomUUID().slice(0, 8);
const WAIT = { timeout: 10_000, interval: 50 };

/** Every User-Agent column, and the Referer column, holds 512 characters. */
const HEADER_COLUMN = 512;
const LONG_UA = `Mozilla/5.0 (X11; Linux x86_64) A023/${TAG} ${'u'.repeat(600)}`.slice(0, 600);
const LONG_REFERER = `https://www.example.com/a023/${TAG}?from=${'r'.repeat(600)}`.slice(0, 600);
const CLIPPED_UA = LONG_UA.slice(0, HEADER_COLUMN);
/** No proxy should forward this, and it is longer than every address column. */
const JUNK_ADDRESS = 'j'.repeat(600);

async function admin(email: string, roleCode: string): Promise<string> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Context ${roleCode}`,
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
    },
  });
  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });
  return user.id;
}

function signIn(server: Express, email: string, headers: Record<string, string> = {}) {
  return request(server)
    .post(`${API}/admin/auth/login`)
    .set(headers)
    .send({ email, password: PASSWORD });
}

/** A catalog manager's `Authorization` header. */
async function catalogManager(name: string): Promise<string> {
  const email = `${name}.${TAG}@clearwood.local`;
  await admin(email, 'CATALOG_MANAGER');
  const response = await signIn(app, email);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return `Bearer ${response.body.data.tokens.accessToken as string}`;
}

async function newBrand(authorization: string, name: string) {
  const created = await request(app)
    .post(`${API}/admin/catalog/brands`)
    .set('Authorization', authorization)
    .send({ name: `A023 ${name} ${TAG}`, slug: `a023-${name}-${TAG}` });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.data as { id: string; version: number };
}

async function register(
  name: string,
): Promise<{ id: string; email: string; authorization: string }> {
  const email = `context.${name}.${TAG}@example.com`;
  const response = await request(app)
    .post(`${API}/auth/register`)
    .send({ name: `Context ${name}`, email, password: PASSWORD });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return {
    id: response.body.data.customer.id as string,
    email,
    authorization: `Bearer ${response.body.data.tokens.accessToken as string}`,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------- the helper itself */

/** Answers with what `requestContext` read from the request. */
function echo(trust: false | string[]): Express {
  const server = express();
  server.set('trust proxy', trust);
  server.use(assignRequestId);
  server.get('/', (req, res) => {
    res.json(requestContext(req));
  });
  return server;
}

const SCHEMA = readFileSync(path.resolve(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');

/** `Model.column` -> n, for every `@db.VarChar(n)` column `schema.prisma` declares. */
function declaredVarChars(): Map<string, number> {
  const declared = new Map<string, number>();
  for (const model of SCHEMA.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const columns = model[2]!.matchAll(/^\s+(\w+)\s+String\??\s[^\n]*@db\.VarChar\((\d+)\)/gm);
    for (const column of columns) declared.set(`${model[1]}.${column[1]}`, Number(column[2]));
  }
  return declared;
}

describe('requestContext (A-023)', () => {
  it('clips the User-Agent and the Referer to their columns and carries the request id', async () => {
    const id = `a023-echo-${TAG}`;
    const response = await request(echo(false))
      .get('/')
      .set('User-Agent', LONG_UA)
      .set('Referer', LONG_REFERER)
      .set('X-Request-Id', id);

    expect(response.body).toMatchObject({
      requestId: id,
      userAgent: CLIPPED_UA,
      referrer: LONG_REFERER.slice(0, HEADER_COLUMN),
    });
    // Nothing is trusted, so the address is the socket's own: loopback, and a real address.
    expect(response.body.ip).toMatch(/^(::ffff:)?127\.0\.0\.1$|^::1$/);
  });

  it('leaves out the headers a request did not send', async () => {
    const response = await request(echo(false)).get('/').unset('User-Agent');

    expect(response.body).toMatchObject({ userAgent: null, referrer: null });
    expect(response.body.requestId).toEqual(expect.any(String));
  });

  it('keeps a forwarded IPv4 or IPv6 address and refuses anything that is not one', async () => {
    const forwarded = async (value: string) =>
      (
        await request(echo(['loopback']))
          .get('/')
          .set('X-Forwarded-For', value)
      ).body.ip as string | null;

    expect(await forwarded('203.0.113.7')).toBe('203.0.113.7');
    expect(await forwarded('2001:db8::7')).toBe('2001:db8::7');
    // The client wrote the left entry; the proxy appended the right one, which is the caller.
    expect(await forwarded('198.51.100.1, 203.0.113.8')).toBe('203.0.113.8');
    expect(await forwarded('not-an-address')).toBeNull();
    expect(await forwarded(JUNK_ADDRESS)).toBeNull();
  });

  it('takes an address only when it is one and fits every address column', () => {
    const widest = 'ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255';
    expect(validIp(widest)).toBe(widest);
    expect(widest).toHaveLength(IP_MAX);
    expect(validIp('::ffff:127.0.0.1')).toBe('::ffff:127.0.0.1');
    // Node accepts an IPv6 zone of any length; one past the column is not kept.
    expect(validIp(`fe80::1%${'z'.repeat(IP_MAX)}`)).toBeNull();
    expect(validIp(' 203.0.113.7')).toBeNull();
    expect(validIp('')).toBeNull();
    expect(validIp(undefined)).toBeNull();
  });

  it('counts characters as MySQL does, and never cuts an emoji in half', () => {
    const emoji = '\u{1F600}';
    // 600 UTF-16 units, but 300 characters: it fits 512 whole.
    expect(clip(emoji.repeat(300), HEADER_COLUMN)).toBe(emoji.repeat(300));
    expect(clip(emoji.repeat(600), HEADER_COLUMN)).toBe(emoji.repeat(HEADER_COLUMN));
    expect(clip('walnut', 3)).toBe('wal');
    expect(clip(null, 3)).toBeNull();
  });
});

describe('the column sizes (A-023)', () => {
  const declared = declaredVarChars();
  const listed = new Map<string, number>(
    Object.entries(COLUMN_SIZES).flatMap(([model, columns]) =>
      Object.entries(columns).map(([column, size]): [string, number] => [
        `${model}.${column}`,
        size,
      ]),
    ),
  );

  it('are the sizes schema.prisma declares', () => {
    expect(declared.size).toBeGreaterThan(100);
    expect(listed.size).toBeGreaterThanOrEqual(14);
    for (const [name, size] of listed) expect(declared.get(name), name).toBe(size);
  });

  it('name every column that keeps a User-Agent, a Referer or an address, and the limits fit each', () => {
    const kept = [...declared].filter(([name]) =>
      /\.(userAgent|referrer|ip|ipAddress|lastLoginIp)$/.test(name),
    );
    expect(kept.map(([name]) => name)).toEqual(
      expect.arrayContaining([
        'AuditLog.userAgent',
        'LoginAttempt.ip',
        'Order.referrer',
        'Order.ipAddress',
        'AdminUser.lastLoginIp',
      ]),
    );

    for (const [name, size] of kept) {
      expect(listed.get(name), `${name} is missing from COLUMN_SIZES`).toBe(size);
      const limit = name.endsWith('.userAgent')
        ? USER_AGENT_MAX
        : name.endsWith('.referrer')
          ? REFERRER_MAX
          : IP_MAX;
      expect(limit, name).toBeLessThanOrEqual(size);
    }
    expect([USER_AGENT_MAX, REFERRER_MAX, IP_MAX]).toEqual([512, 512, 45]);
  });
});

/* ------------------------------------------------------------- through the API */

describe('a User-Agent longer than its column (A-023)', () => {
  it('is longer than the column, so every assertion below compares a clipped value', () => {
    expect(LONG_UA).toHaveLength(600);
    expect(LONG_REFERER).toHaveLength(600);
    expect(CLIPPED_UA).toHaveLength(HEADER_COLUMN);
  });

  it('signs an admin in, and the attempt, the session and the LOGIN row keep its first 512 characters', async () => {
    const email = `ua.signin.${TAG}@clearwood.local`;
    const id = await admin(email, 'CATALOG_MANAGER');

    const response = await signIn(app, email, { 'User-Agent': LONG_UA });
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const attempt = await prisma.loginAttempt.findFirstOrThrow({
      where: { realm: 'ADMIN', identifier: email, success: true },
    });
    expect(attempt.userAgent).toBe(CLIPPED_UA);
    const session = await prisma.refreshToken.findFirstOrThrow({
      where: { principalType: 'ADMIN_USER', principalId: id },
    });
    expect(session.userAgent).toBe(CLIPPED_UA);
    const audited = await vi.waitFor(
      () => prisma.auditLog.findFirstOrThrow({ where: { action: 'LOGIN', entityId: id } }),
      WAIT,
    );
    expect(audited.userAgent).toBe(CLIPPED_UA);
  });

  it('answers a wrong password 401 and still records the attempt and the LOGIN_FAILED row', async () => {
    const email = `ua.wrong.${TAG}@clearwood.local`;
    await admin(email, 'CATALOG_MANAGER');

    const response = await request(app)
      .post(`${API}/admin/auth/login`)
      .set('User-Agent', LONG_UA)
      .send({ email, password: 'Not-The-Password-2026' });
    expect(response.status, JSON.stringify(response.body)).toBe(401);
    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');

    const attempt = await prisma.loginAttempt.findFirstOrThrow({
      where: { realm: 'ADMIN', identifier: email, success: false },
    });
    expect(attempt.userAgent).toBe(CLIPPED_UA);
    const audited = await vi.waitFor(
      () =>
        prisma.auditLog.findFirstOrThrow({
          where: {
            action: 'LOGIN_FAILED',
            requestId: response.headers['x-request-id'] as string,
          },
        }),
      WAIT,
    );
    expect(audited.userAgent).toBe(CLIPPED_UA);
    // A-342: the address typed is kept masked.
    expect(audited.actorEmail).toBe(maskRecipient(email));
  });

  it('writes the audit row of a brand edit under that request id', async () => {
    const authorization = await catalogManager('ua.brand');
    const brand = await newBrand(authorization, 'edited');
    const requestId = `a023-brand-${randomUUID()}`;

    const edited = await request(app)
      .patch(`${API}/admin/catalog/brands/${brand.id}`)
      .set('Authorization', authorization)
      .set('User-Agent', LONG_UA)
      .set('X-Request-Id', requestId)
      .send({ name: `A023 Maison ${TAG}`, version: brand.version });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.headers['x-request-id']).toBe(requestId);

    const audited = await vi.waitFor(
      () => prisma.auditLog.findFirstOrThrow({ where: { requestId } }),
      WAIT,
    );
    expect(audited).toMatchObject({
      action: 'UPDATE',
      entity: 'Brand',
      entityId: brand.id,
      userAgent: CLIPPED_UA,
    });
  });

  it('signs a customer in, and the new session keeps its first 512 characters', async () => {
    const customer = await register('signin');

    const response = await request(app)
      .post(`${API}/auth/login`)
      .set('User-Agent', LONG_UA)
      .send({ identifier: customer.email, password: PASSWORD });
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const sessions = await prisma.refreshToken.findMany({
      where: { principalType: 'CUSTOMER', principalId: customer.id },
    });
    expect(sessions).toHaveLength(2);
    expect(sessions.map((session) => session.userAgent)).toContain(CLIPPED_UA);
    const attempt = await prisma.loginAttempt.findFirstOrThrow({
      where: { realm: 'CUSTOMER', identifier: customer.email, success: true },
    });
    expect(attempt.userAgent).toBe(CLIPPED_UA);
  });

  it('places an order, which keeps the first 512 characters of the User-Agent and the Referer', async () => {
    const slug = 'nilgiri-rocking-chair';
    await setStockForProduct(slug, 20);

    const placed = await placeOnlineOrder({
      slug,
      qty: 1,
      headers: { 'User-Agent': LONG_UA, Referer: LONG_REFERER },
    });

    const order = await prisma.order.findUniqueOrThrow({ where: { id: placed.orderId } });
    expect(order.userAgent).toBe(CLIPPED_UA);
    expect(order.referrer).toBe(LONG_REFERER.slice(0, HEADER_COLUMN));
  });

  it('closes an account, whose audit row commits in the same transaction', async () => {
    const customer = await register('closing');

    const closed = await request(app)
      .post(`${API}/auth/me/close`)
      .set('Authorization', customer.authorization)
      .set('User-Agent', LONG_UA)
      .send({ confirm: 'CLOSE MY ACCOUNT', password: PASSWORD });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);

    const audited = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'DELETE', entity: 'Customer', entityId: customer.id },
    });
    expect(audited.userAgent).toBe(CLIPPED_UA);
  });
});

describe('an audit row (A-023)', () => {
  it('is kept when its fields are longer than their columns, each clipped to its own', async () => {
    const requestId = `a023-fields-${randomUUID()}`;

    await auditService.record({
      action: 'UPDATE',
      entity: `Entity${'e'.repeat(100)}`,
      entityId: 'i'.repeat(100),
      actorType: 'ADMIN_USER',
      actorId: 'a'.repeat(100),
      actorName: 'N'.repeat(300),
      actorEmail: `${'m'.repeat(195)}@clearwood.local`,
      realm: 'ADMIN',
      requestId,
      ip: '203.0.113.10',
      userAgent: LONG_UA,
      // Past the 65,535 bytes a TEXT column holds.
      meta: { note: 'x'.repeat(70_000) },
    });

    const row = await prisma.auditLog.findFirstOrThrow({ where: { requestId } });
    expect(row).toMatchObject({
      action: 'UPDATE',
      entity: `Entity${'e'.repeat(58)}`,
      entityId: 'i'.repeat(64),
      actorId: 'a'.repeat(64),
      actorName: 'N'.repeat(255),
      actorEmail: 'm'.repeat(191),
      ip: '203.0.113.10',
      userAgent: CLIPPED_UA,
    });
    const meta = JSON.parse(row.meta!) as { truncated: boolean; bytes: number };
    expect(meta.truncated).toBe(true);
    expect(meta.bytes).toBeGreaterThan(65_535);
  });

  it("when a request's own row is lost, logs it at error level with its request id and still answers", async () => {
    const email = `ua.lost.${TAG}@clearwood.local`;
    await admin(email, 'CATALOG_MANAGER');
    const requestId = `a023-lost-${randomUUID()}`;

    const write = auditLogRepository.create.bind(auditLogRepository);
    vi.spyOn(auditLogRepository, 'create').mockImplementation((data, tx) =>
      data.requestId === requestId
        ? Promise.reject(new Error('audit store unavailable'))
        : write(data, tx),
    );
    const errors = vi.spyOn(logger, 'error');

    // A sign-in's LOGIN row is the attempt's own, not a write's: the sign-in stands without it.
    const signedIn = await signIn(app, email, { 'X-Request-Id': requestId });
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);

    await vi.waitFor(
      () =>
        expect(errors).toHaveBeenCalledWith(
          expect.objectContaining({ requestId }),
          'audit write failed',
        ),
      WAIT,
    );
    expect(await prisma.auditLog.count({ where: { requestId } })).toBe(0);
  });

  it("when a write's own row is lost, the write does not land either (A-128, S1)", async () => {
    const authorization = await catalogManager('ua.lost.edit');
    const brand = await newBrand(authorization, 'lost');
    const requestId = `a023-lost-${randomUUID()}`;

    const write = auditLogRepository.create.bind(auditLogRepository);
    vi.spyOn(auditLogRepository, 'create').mockImplementation((data, tx) =>
      data.requestId === requestId
        ? Promise.reject(new Error('audit store unavailable'))
        : write(data, tx),
    );

    const edited = await request(app)
      .patch(`${API}/admin/catalog/brands/${brand.id}`)
      .set('Authorization', authorization)
      .set('X-Request-Id', requestId)
      .send({ name: `A023 Lost ${TAG}`, version: brand.version });
    expect(edited.status, JSON.stringify(edited.body)).toBeGreaterThanOrEqual(500);

    expect(await prisma.brand.findUniqueOrThrow({ where: { id: brand.id } })).toMatchObject({
      name: `A023 lost ${TAG}`,
      version: brand.version,
    });
    expect(await prisma.auditLog.count({ where: { requestId } })).toBe(0);
  });
});

describe('a sign-in identifier longer than its column (A-023, the same class)', () => {
  /**
   * A valid address that no 191-character column can hold. The customer's sign-in `identifier`
   * takes 200 characters, so it reaches the service; every `email` field takes 191 since the Part A
   * sweep (`2a470a8`: a cap never looser than its column), so the admin's sign-in refuses it first.
   */
  const LONG_EMAIL = `${TAG}${'a'.repeat(180 - TAG.length)}@clearwood.local`;
  const CLIPPED_EMAIL = LONG_EMAIL.slice(0, 191);

  it('is longer than LoginAttempt.identifier and AuditLog.actorEmail', () => {
    expect(LONG_EMAIL).toHaveLength(196);
    expect(CLIPPED_EMAIL).toHaveLength(191);
  });

  it('answers an admin 422 on the email, before any account is read or any attempt stored', async () => {
    const response = await request(app)
      .post(`${API}/admin/auth/login`)
      .send({ email: LONG_EMAIL, password: 'Not-The-Password-2026' });
    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(response.body.error.details).toContainEqual(
      expect.objectContaining({ path: 'email', code: 'too_big', maximum: 191 }),
    );

    // No admin can hold the address, so nothing about it is worth a row.
    expect(
      await prisma.loginAttempt.count({
        where: { realm: 'ADMIN', identifier: { startsWith: CLIPPED_EMAIL.slice(0, 40) } },
      }),
    ).toBe(0);
  });

  it('answers a customer 401 like any unknown account, and the attempt is kept', async () => {
    const response = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: LONG_EMAIL, password: 'Not-The-Password-2026' });
    expect(response.status, JSON.stringify(response.body)).toBe(401);
    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');

    const attempt = await prisma.loginAttempt.findFirstOrThrow({
      where: { realm: 'CUSTOMER', identifier: CLIPPED_EMAIL },
    });
    expect(attempt).toMatchObject({ success: false, reason: 'NO_SUCH_ACCOUNT' });
  });
});

describe('a search query longer than its log column once normalised (A-023, the same class)', () => {
  // 120 characters, the most a query may have; decomposed for matching it is 360.
  const KOREAN = '\uD55C'.repeat(120);

  it('is logged with the first 191 characters, and its click is still found by the query', async () => {
    const response = await request(app).get(`${API}/search`).query({ q: KOREAN });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.queryLogId).toEqual(expect.any(String));

    const logged = await prisma.searchQueryLog.findUniqueOrThrow({
      where: { id: response.body.data.queryLogId as string },
    });
    expect(logged.rawQuery).toBe(KOREAN);
    expect(Array.from(logged.normalizedQuery)).toHaveLength(191);

    const click = await request(app)
      .post(`${API}/search/click`)
      .send({ query: KOREAN, entityType: 'PRODUCT', entityId: `a023${TAG}`, position: 1 });
    expect(click.status, JSON.stringify(click.body)).toBe(202);
    expect(click.body.data.recorded).toBe(true);
    const clicked = await prisma.searchQueryLog.findUniqueOrThrow({ where: { id: logged.id } });
    expect(clicked.clickedEntityId).toBe(`a023${TAG}`);
  });
});

describe('an address that is not one (A-023)', () => {
  it('signs an admin in behind a proxy that forwards junk, and stores no address', async () => {
    const email = `ip.signin.${TAG}@clearwood.local`;
    const id = await admin(email, 'CATALOG_MANAGER');

    const junk = await signIn(proxied, email, { 'X-Forwarded-For': JUNK_ADDRESS });
    expect(junk.status, JSON.stringify(junk.body)).toBe(200);

    const user = await prisma.adminUser.findUniqueOrThrow({ where: { id } });
    expect(user.lastLoginAt).not.toBeNull();
    expect(user.lastLoginIp).toBeNull();
    const attempt = await prisma.loginAttempt.findFirstOrThrow({
      where: { realm: 'ADMIN', identifier: email, success: true },
    });
    expect(attempt.ip).toBeNull();
    const audited = await vi.waitFor(
      () => prisma.auditLog.findFirstOrThrow({ where: { action: 'LOGIN', entityId: id } }),
      WAIT,
    );
    expect(audited.ip).toBeNull();

    // A real forwarded address is kept.
    const real = await signIn(proxied, email, { 'X-Forwarded-For': '203.0.113.9' });
    expect(real.status).toBe(200);
    expect((await prisma.adminUser.findUniqueOrThrow({ where: { id } })).lastLoginIp).toBe(
      '203.0.113.9',
    );
  });

  it('takes an enquiry behind a proxy that forwards junk: no address, the User-Agent clipped', async () => {
    const response = await request(proxied)
      .post(`${API}/enquiries`)
      .set('X-Forwarded-For', JUNK_ADDRESS)
      .set('User-Agent', LONG_UA)
      .send({
        formKey: 'contract-work',
        name: 'Context Tester',
        email: `enquiry.${TAG}@example.com`,
      });
    expect(response.status, JSON.stringify(response.body)).toBe(201);

    const stored = await prisma.enquiry.findUniqueOrThrow({
      where: { id: response.body.data.reference as string },
    });
    expect(stored.ip).toBeNull();
    expect(stored.userAgent).toBe(CLIPPED_UA);
  });

  it('sends a one-time code behind a proxy that forwards junk, and stores no address', async () => {
    const phone = `91982${String(Date.now()).slice(-7)}`;

    const response = await request(proxied)
      .post(`${API}/auth/otp/request`)
      .set('X-Forwarded-For', JUNK_ADDRESS)
      .send({ phone, purpose: 'LOGIN' });
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const challenge = await prisma.otpChallenge.findFirstOrThrow({ where: { destination: phone } });
    expect(challenge.ip).toBeNull();
  });

  it('logs a search behind a proxy that forwards junk, and stores no address', async () => {
    const response = await request(proxied)
      .get(`${API}/search`)
      .query({ q: 'chair' })
      .set('X-Forwarded-For', JUNK_ADDRESS);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.queryLogId).toEqual(expect.any(String));

    const logged = await prisma.searchQueryLog.findUniqueOrThrow({
      where: { id: response.body.data.queryLogId as string },
    });
    expect(logged.ip).toBeNull();
  });
});
