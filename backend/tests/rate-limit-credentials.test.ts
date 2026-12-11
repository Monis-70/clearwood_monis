import { randomUUID } from 'node:crypto';

import express, { type RequestHandler } from 'express';
import request from 'supertest';
import type { ZodTypeAny } from 'zod';
import { describe, expect, it } from 'vitest';

import { customerLoginSchema, otpVerifySchema } from '@shared/schemas/auth';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import {
  createAuthRateLimit,
  IDENTIFY,
  RATE_LIMIT_META,
  rateLimitKey,
  type RateLimitMeta,
} from '../src/middleware/authRateLimit';
import { errorHandler } from '../src/middleware/errorHandler';
import { validate, VALIDATES } from '../src/middleware/validate';
import { passwordService } from '../src/modules/auth/password.service';

import { routeChains } from './helpers/routes';

/**
 * AUDIT A-019 - credential limits an attacker cannot reset per request.
 *
 *  - Every credential limiter keys on the canonical identifier the route acts on, read after
 *    validation; the credential schemas are strict, so a decoy field is a 422, never a new bucket.
 *  - OTP verification also counts per destination alone, whatever the client. Password sign-in
 *    does not (A-020, lead decision D5): a bucket per account, whatever the client, is a lever
 *    anyone can pull to keep the owner out of every browser; the throttle per account and client
 *    and the many-clients alarm take its place.
 *  - IPv6 clients are one client per /64.
 *  - Change-password is limited per signed-in account, and a wrong current password counts toward
 *    the same sign-in throttle (per account and client, A-020) as a wrong sign-in.
 *
 * The suite skips every limiter (`isTest`), so behaviour is proven on the real limiter factory
 * with its skip switched off, and wiring is proven on the real app's mounted route chains.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Walnut-Dovetail-2026';
const NEW_PASSWORD = 'Sheesham-Mortise-2027';

interface Expected {
  bucket: string;
  keyBy: RateLimitMeta['keyBy'];
  identifierOnly?: boolean;
}

const LIMITED: Record<string, Expected> = {
  'POST /api/v1/auth/register': { bucket: 'customer-register', keyBy: 'ip+identifier' },
  // A-020: per client and account only - never one bucket per account from every client.
  'POST /api/v1/auth/login': { bucket: 'customer-login', keyBy: 'ip+identifier' },
  'POST /api/v1/auth/otp/request': { bucket: 'customer-otp', keyBy: 'ip+identifier' },
  'POST /api/v1/auth/otp/verify': {
    bucket: 'customer-otp-verify',
    keyBy: 'ip+identifier',
    identifierOnly: true,
  },
  'POST /api/v1/auth/refresh': { bucket: 'customer-refresh', keyBy: 'ip' },
  'POST /api/v1/auth/forgot-password': { bucket: 'customer-forgot', keyBy: 'ip+identifier' },
  'POST /api/v1/auth/reset-password': { bucket: 'customer-reset', keyBy: 'ip+identifier' },
  'POST /api/v1/auth/email/verify': { bucket: 'customer-verify-email', keyBy: 'ip+identifier' },
  'POST /api/v1/auth/change-password': { bucket: 'customer-change-password', keyBy: 'principal' },
  // A-019 class: every call mails the account's address, which nobody has to have proven.
  'POST /api/v1/auth/email/send-verification': {
    bucket: 'customer-send-verification',
    keyBy: 'principal',
  },
  'POST /api/v1/auth/me/close': { bucket: 'customer-close-account', keyBy: 'principal' },
  'POST /api/v1/admin/auth/login': { bucket: 'admin-login', keyBy: 'ip+identifier' },
  'POST /api/v1/admin/auth/refresh': { bucket: 'admin-refresh', keyBy: 'ip' },
  'POST /api/v1/admin/auth/forgot-password': { bucket: 'admin-forgot', keyBy: 'ip+identifier' },
  'POST /api/v1/admin/auth/reset-password': { bucket: 'admin-reset', keyBy: 'ip+identifier' },
  'POST /api/v1/admin/auth/change-password': {
    bucket: 'admin-change-password',
    keyBy: 'principal',
  },
  'POST /api/v1/orders/track': { bucket: 'order-track', keyBy: 'ip' },
  'GET /api/v1/track/shipments/{awb}': { bucket: 'shipment-track', keyBy: 'ip' },
  'POST /api/v1/enquiries': { bucket: 'enquiry', keyBy: 'ip' },
};

const limiterOf = (handler: unknown): RateLimitMeta | undefined =>
  (handler as Record<string, RateLimitMeta | undefined>)[RATE_LIMIT_META];

const validatesBody = (handler: unknown): boolean =>
  ((handler as Record<string, string[] | undefined>)[VALIDATES] ?? []).includes('body');

describe('how every credential route is limited (A-019)', () => {
  const chains = routeChains(app);

  for (const [route, expected] of Object.entries(LIMITED)) {
    it(route, () => {
      const chain = chains.get(route);
      expect(chain, `${route} is not mounted`).toBeDefined();
      expect(chain!.map(limiterOf).filter(Boolean)).toEqual([
        {
          bucket: expected.bucket,
          keyBy: expected.keyBy,
          identifierOnly: expected.identifierOnly ?? false,
        },
      ]);
    });
  }

  it('reads an identifier only from a validated body, on every mounted route', () => {
    const keyed: string[] = [];
    const unvalidated: string[] = [];

    for (const [route, chain] of chains) {
      const limiter = chain.findIndex((handler) => limiterOf(handler)?.keyBy === 'ip+identifier');
      if (limiter === -1) continue;
      keyed.push(route);
      const validation = chain.findIndex(validatesBody);
      if (validation === -1 || validation > limiter) unvalidated.push(route);
    }

    expect(unvalidated).toEqual([]);
    expect(keyed.sort()).toEqual(
      Object.keys(LIMITED)
        .filter((route) => LIMITED[route]!.keyBy === 'ip+identifier')
        .sort(),
    );
  });
});

describe('the credential key', () => {
  const key = (body: Record<string, unknown>, ip = '203.0.113.9') =>
    rateLimitKey('customer-otp-verify', { ip, body }, { identify: IDENTIFY.destination });

  it('is one key for every spelling of one email address', () => {
    const keys = ['victim@example.com', '  Victim@Example.com ', 'VICTIM@EXAMPLE.COM'].map(
      (destination) => key({ destination }),
    );
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).not.toBe(key({ destination: 'someone-else@example.com' }));
  });

  it('is one key for every spelling of one phone number', () => {
    const keys = ['919876543210', '+91 98765 43210', '+91-98765-43210', '(91) 98765 43210'].map(
      (destination) => key({ destination }),
    );
    expect(new Set(keys).size).toBe(1);
  });

  it('reads only the field the route acts on, so a decoy beside it changes nothing', () => {
    expect(key({ destination: 'victim@example.com', email: 'decoy-1@example.com' })).toBe(
      key({ destination: 'victim@example.com', email: 'decoy-2@example.com' }),
    );
  });

  it('never holds the identifier in clear', () => {
    expect(key({ destination: 'victim@example.com' })).not.toMatch(/victim|example/);
  });

  it('is one client for every address in one IPv6 /64, and another for the next /64', () => {
    const body = { destination: 'victim@example.com' };
    expect(key(body, '2001:db8:1:2::1')).toBe(key(body, '2001:db8:1:2:ffff:ffff:ffff:ffff'));
    expect(key(body, '2001:db8:1:2::1')).not.toBe(key(body, '2001:db8:1:3::1'));
  });
});

describe('a decoy field on a credential body', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['/auth/otp/verify', { destination: 'victim@example.com', code: '123456', email: 'd@x.io' }],
    ['/auth/login', { identifier: 'victim@example.com', password: PASSWORD, email: 'd@x.io' }],
    ['/auth/otp/request', { phone: '919876543210', destination: 'd@x.io' }],
    ['/auth/forgot-password', { email: 'victim@example.com', identifier: 'd@x.io' }],
    ['/auth/reset-password', { token: 'a'.repeat(43), newPassword: PASSWORD, email: 'd@x.io' }],
    ['/auth/email/verify', { token: 'a'.repeat(43), email: 'd@x.io' }],
    ['/admin/auth/login', { email: 'victim@clearwood.local', password: PASSWORD, phone: '1' }],
    ['/admin/auth/forgot-password', { email: 'victim@clearwood.local', identifier: 'd@x.io' }],
    ['/orders/track', { orderNumber: 'CW/2026-27/1', phone: '919876543210', identifier: 'd' }],
  ];

  for (const [path, body] of cases) {
    it(`is refused with 422 by ${path}`, async () => {
      const response = await request(app).post(`${API}${path}`).send(body);
      expect(response.status, JSON.stringify(response.body)).toBe(422);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    });
  }
});

/** One route as mounted for real - validation, then the limiter - with the suite's skip off. */
function limitedRoute(schema: ZodTypeAny, limiter: RequestHandler) {
  const server = express();
  server.set('trust proxy', true);
  server.use(express.json());
  server.post('/', validate({ body: schema }), limiter, (_req, res) => {
    res.json({ ok: true });
  });
  server.use(errorHandler);
  return server;
}

const tenPerMinute = { limit: 10, windowMs: 60_000, skip: () => false };

describe('the public AWB lookup (BC-32)', () => {
  it('stops the 11th lookup from one client with draft-7 headers, and leaves another client alone', async () => {
    const server = express();
    server.set('trust proxy', true);
    server.get(
      '/track/shipments/:awb',
      createAuthRateLimit(`shipment-track-${randomUUID()}`, { keyBy: 'ip' }, tenPerMinute),
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    server.use(errorHandler);

    const statuses: number[] = [];
    let last: request.Response | undefined;
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      // A different AWB every time: guessing numbers must not buy a fresh allowance.
      last = await request(server)
        .get(`/track/shipments/AWB${1000 + attempt}`)
        .set('X-Forwarded-For', '203.0.113.7');
      statuses.push(last.status);
    }
    expect(statuses).toEqual([...Array<number>(10).fill(200), 429]);
    expect(last!.body.error.code).toBe('RATE_LIMITED');
    expect(last!.headers['ratelimit-policy']).toBe('10;w=60');
    expect(last!.headers.ratelimit).toMatch(/limit=10, remaining=0/);

    const other = await request(server)
      .get('/track/shipments/AWB2000')
      .set('X-Forwarded-For', '203.0.113.8');
    expect(other.status).toBe(200);
  });
});

describe('the identifier-only bucket', () => {
  it('stops the 11th OTP verification for one destination, from 11 clients and 11 spellings', async () => {
    const server = limitedRoute(
      otpVerifySchema,
      createAuthRateLimit(
        `otp-verify-${randomUUID()}`,
        { identify: IDENTIFY.destination, identifierOnly: true },
        tenPerMinute,
      ),
    );
    const spellings = ['victim@example.com', ' Victim@example.com', 'VICTIM@EXAMPLE.COM '];

    const statuses: number[] = [];
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      const response = await request(server)
        .post('/')
        .set('X-Forwarded-For', `198.51.100.${attempt}`)
        .send({ destination: spellings[attempt % spellings.length], code: '123456' });
      statuses.push(response.status);
    }
    expect(statuses).toEqual([...Array<number>(10).fill(200), 429]);

    // Another destination is not caught by the victim's bucket.
    const other = await request(server)
      .post('/')
      .set('X-Forwarded-For', '198.51.100.99')
      .send({ destination: 'someone-else@example.com', code: '123456' });
    expect(other.status).toBe(200);
  });

  it('limits sign-in per client and account, never per account from every client (A-020)', async () => {
    // The options the two sign-in routes mount (their wiring is asserted above).
    const server = limitedRoute(
      customerLoginSchema,
      createAuthRateLimit(`login-${randomUUID()}`, { identify: IDENTIFY.identifier }, tenPerMinute),
    );
    const tryFrom = (client: string, attempt: number) =>
      request(server)
        .post('/')
        .set('X-Forwarded-For', client)
        .send({ identifier: '+91 98765 43210', password: `Guess-${attempt}` });

    // Eleven clients at one account: nobody can use up the owner's sign-in from elsewhere...
    const spread: number[] = [];
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      spread.push((await tryFrom(`2001:db8:${attempt}::1`, attempt)).status);
    }
    expect(spread).toEqual(Array<number>(11).fill(200));

    // ...while one client is still limited on its own.
    const one: number[] = [];
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      one.push((await tryFrom('2001:db8:99::1', attempt)).status);
    }
    expect(one).toEqual([...Array<number>(10).fill(200), 429]);
  });
});

/* ------------------------------------------------------------ change-password */

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function customerSession(): Promise<{ id: string; email: string; token: string }> {
  const email = `change.${randomUUID()}@example.com`;
  const response = await request(app)
    .post(`${API}/auth/register`)
    .send({ name: 'Change Password', email, password: PASSWORD });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return {
    id: response.body.data.customer.id as string,
    email,
    token: response.body.data.tokens.accessToken as string,
  };
}

async function adminSession(): Promise<{ id: string; email: string; token: string }> {
  const email = `change.${randomUUID()}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'CATALOG_MANAGER' } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: 'Change Password',
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
      mustChangePassword: false,
      roles: { create: { roleId: role.id } },
    },
  });
  const response = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return { id: user.id, email, token: response.body.data.tokens.accessToken as string };
}

const realms = [
  {
    realm: 'CUSTOMER',
    path: '/auth/change-password',
    me: '/auth/me',
    session: customerSession,
    signIn: (email: string) =>
      request(app).post(`${API}/auth/login`).send({ identifier: email, password: PASSWORD }),
  },
  {
    realm: 'ADMIN',
    path: '/admin/auth/change-password',
    me: '/admin/auth/me',
    session: adminSession,
    signIn: (email: string) =>
      request(app).post(`${API}/admin/auth/login`).send({ email, password: PASSWORD }),
  },
] as const;

/** A-020: the failures this test's client has counted against the account (its throttle row). */
async function failures(realm: string, accountKey: string): Promise<number> {
  const row = await prisma.signInThrottle.findFirst({ where: { realm, accountKey } });
  return row?.failures ?? 0;
}

describe('a wrong current password on change-password', () => {
  for (const { realm, path, me, session, signIn } of realms) {
    it(`counts toward the sign-in throttle, and the session survives it (${realm})`, async () => {
      const { email, token } = await session();
      const change = (currentPassword: string) =>
        request(app)
          .post(`${API}${path}`)
          .set(bearer(token))
          .send({ currentPassword, newPassword: NEW_PASSWORD });

      for (let attempt = 1; attempt <= env.LOGIN_MAX_ATTEMPTS; attempt += 1) {
        const wrong = await change(`Wrong-Guess-${attempt}-2026`);
        expect(wrong.status).toBe(401);
        expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
      }

      // This client cools down: even the right password is not checked, here or at the sign-in
      // form (A-020)...
      const cooling = await change(PASSWORD);
      expect(cooling.status).toBe(429);
      expect(cooling.body.error.code).toBe('SIGN_IN_COOLDOWN');

      const signedIn = await signIn(email);
      expect(signedIn.status).toBe(429);
      expect(signedIn.body.error.code).toBe('SIGN_IN_COOLDOWN');

      // ...while the session itself keeps working: a failure never ends one.
      const stillIn = await request(app).get(`${API}${me}`).set(bearer(token));
      expect(stillIn.status, JSON.stringify(stillIn.body)).toBe(200);

      const recorded = await prisma.loginAttempt.findMany({
        where: { realm, identifier: email, reason: { startsWith: 'CHANGE_PASSWORD_' } },
        select: { reason: true, success: true },
      });
      expect(recorded).toHaveLength(env.LOGIN_MAX_ATTEMPTS);
      expect(recorded.every((attempt) => !attempt.success)).toBe(true);
      expect(recorded.filter((attempt) => attempt.reason === 'CHANGE_PASSWORD_COOLDOWN')).toEqual([
        { reason: 'CHANGE_PASSWORD_COOLDOWN', success: false },
      ]);
    });

    it(`is forgiven by the right one, as a sign-in forgives (${realm})`, async () => {
      const { id, token } = await session();
      const change = (currentPassword: string) =>
        request(app)
          .post(`${API}${path}`)
          .set(bearer(token))
          .send({ currentPassword, newPassword: NEW_PASSWORD });

      expect((await change('Wrong-Guess-1-2026')).status).toBe(401);
      expect((await change('Wrong-Guess-2-2026')).status).toBe(401);
      expect(await failures(realm, id)).toBe(2);

      const changed = await change(PASSWORD);
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      expect(await failures(realm, id)).toBe(0);
    });
  }
});
