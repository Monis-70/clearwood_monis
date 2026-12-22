import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import type { Request } from 'express';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { OTP_PURPOSES } from '@shared/enums';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { logger } from '../src/config/logger';
import { prisma } from '../src/config/prisma';
import { mailer, otpSender } from '../src/container';
import { otpService } from '../src/modules/auth/otp.service';
import { passwordService } from '../src/modules/auth/password.service';
import { ALERT_LEVEL } from '../src/modules/auth/signInThrottle.service';
import { maskRecipient } from '../src/modules/notifications/maskRecipient';
import { signInThrottleRepository } from '../src/repositories/signInThrottle.repository';
import { resetClock, setClock } from '../src/utils/clock';

import { expectNoInfrastructureFailures, runConcurrently } from './helpers/concurrency';

/**
 * AUDIT A-020, lead decision D5 - sign-in throttling that can never lock the real owner out.
 *
 *  - A failed sign-in never ends or refuses a session; only a staff block, a password change or
 *    logout-all do.
 *  - Password sign-in (and one-time-code sign-in, and the password checks of change-password and
 *    close-account) is throttled per account AND client - the canonical limiter key, an IPv4
 *    address or an IPv6 /64. The attempt is counted before it is checked, by one statement.
 *  - After LOGIN_MAX_ATTEMPTS (5) failures a cooldown of LOGIN_COOLDOWN_SECONDS (60); the next 5
 *    give twice as long, up to LOGIN_LOCK_MINUTES (15); 24 hours without a failure forget the
 *    level; a success forgets everything; failures during a cooldown do not extend it.
 *  - During a cooldown: 429 SIGN_IN_COOLDOWN with Retry-After and `details { retryAfterSeconds,
 *    until }`, whether or not the account exists.
 *
 * Every test moves the injectable clock (`utils/clock.ts`), never `Date`, and uses addresses of its
 * own: the API below trusts its loopback proxy, so `X-Forwarded-For` decides who the client is.
 */

const app = createApp();
const proxied = createApp();
proxied.set('trust proxy', ['loopback']);

const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const WRONG = 'Wrong-Guess-Walnut-2026';
const T0 = new Date('2027-02-01T06:30:00.000Z');

let passwordHash = '';
let nextClient = 1;

/** A client nobody else in this file uses. */
function client(): string {
  nextClient += 1;
  return `203.0.113.${nextClient}`;
}

beforeAll(async () => {
  passwordHash = await passwordService.hash(PASSWORD);
});

afterEach(() => {
  resetClock();
  vi.restoreAllMocks();
});

const at = (instant: Date, plusMs = 0): Date => new Date(instant.getTime() + plusMs);

async function adminAccount(roleCode = 'CATALOG_MANAGER'): Promise<{ id: string; email: string }> {
  const email = `throttle.${randomUUID().slice(0, 8)}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: 'Throttle Test',
      passwordHash,
      status: 'ACTIVE',
      roles: { create: { roleId: role.id } },
    },
  });
  return { id: user.id, email };
}

async function customerAccount(): Promise<{ id: string; email: string; phone: string }> {
  const tag = randomUUID().slice(0, 8);
  const phone = `9198${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  const customer = await prisma.customer.create({
    data: {
      email: `throttle.${tag}@example.com`,
      phone,
      name: 'Throttle Shopper',
      passwordHash,
      status: 'ACTIVE',
    },
  });
  return { id: customer.id, email: customer.email!, phone };
}

function adminSignIn(email: string, password: string, from: string) {
  return request(proxied)
    .post(`${API}/admin/auth/login`)
    .set('X-Forwarded-For', from)
    .send({ email, password });
}

function customerSignIn(identifier: string, password: string, from: string) {
  return request(proxied)
    .post(`${API}/auth/login`)
    .set('X-Forwarded-For', from)
    .send({ identifier, password });
}

function cookieOf(response: request.Response): string {
  const raw = response.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return cookies.map((cookie) => cookie.split(';')[0]).join('; ');
}

/** Five wrong passwords from `from`: each a plain 401, the fifth starting a cooldown. */
async function fiveWrong(email: string, from: string): Promise<void> {
  for (let attempt = 1; attempt <= env.LOGIN_MAX_ATTEMPTS; attempt += 1) {
    const response = await adminSignIn(email, WRONG, from);
    expect(response.status, JSON.stringify(response.body)).toBe(401);
    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');
  }
}

/** The cooldown a refused sign-in names: its seconds and its end. */
function cooldownOf(response: request.Response): { seconds: number; until: Date } {
  expect(response.status, JSON.stringify(response.body)).toBe(429);
  expect(response.body.error.code).toBe('SIGN_IN_COOLDOWN');
  const details = response.body.error.details as { retryAfterSeconds: number; until: string };
  expect(response.headers['retry-after']).toBe(String(details.retryAfterSeconds));
  return { seconds: details.retryAfterSeconds, until: new Date(details.until) };
}

/* ------------------------------------------------- the session survives (A-020's Test) */

describe('a failed sign-in never ends a session (A-020)', () => {
  it("keeps an admin signed in through an attacker's wrong passwords", async () => {
    const owner = await adminAccount();
    const ownerClient = client();
    const signedIn = await adminSignIn(owner.email, PASSWORD, ownerClient);
    expect(signedIn.status).toBe(200);

    const attacker = client();
    await fiveWrong(owner.email, attacker);
    cooldownOf(await adminSignIn(owner.email, WRONG, attacker));

    // The owner's open session keeps working, and their own browser still signs in.
    const me = await request(app).get(`${API}/admin/auth/me`).set('Cookie', cookieOf(signedIn));
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect((await adminSignIn(owner.email, PASSWORD, ownerClient)).status).toBe(200);

    // Nothing account-wide was written.
    const row = await prisma.adminUser.findUniqueOrThrow({ where: { id: owner.id } });
    expect(row.lockedUntil).toBeNull();
  });

  it("keeps a customer signed in through an attacker's wrong passwords", async () => {
    const owner = await customerAccount();
    const ownerClient = client();
    const signedIn = await customerSignIn(owner.email, PASSWORD, ownerClient);
    expect(signedIn.status).toBe(200);

    const attacker = client();
    for (let attempt = 1; attempt <= env.LOGIN_MAX_ATTEMPTS; attempt += 1) {
      expect((await customerSignIn(owner.email, WRONG, attacker)).status).toBe(401);
    }
    cooldownOf(await customerSignIn(owner.email, WRONG, attacker));

    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${signedIn.body.data.tokens.accessToken as string}`);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect((await customerSignIn(owner.email, PASSWORD, ownerClient)).status).toBe(200);
  });
});

/* -------------------------------------------------- per account and client, growing cooldowns */

describe('sign-in is throttled per account and client (A-020, D5)', () => {
  it('answers 429 SIGN_IN_COOLDOWN after five failures; once it ends, one wrong then the right password signs in', async () => {
    const { email } = await adminAccount();
    const from = client();
    setClock(T0);

    await fiveWrong(email, from);
    // The right password is not even checked during the cooldown.
    const verify = vi.spyOn(passwordService, 'verify');
    const refused = await adminSignIn(email, PASSWORD, from);
    expect(cooldownOf(refused)).toEqual({
      seconds: env.LOGIN_COOLDOWN_SECONDS,
      until: at(T0, env.LOGIN_COOLDOWN_SECONDS * 1000),
    });
    expect(verify).not.toHaveBeenCalled();
    expect(refused.body.error.message).toMatch(/try again in 1 minute/);

    setClock(at(T0, env.LOGIN_COOLDOWN_SECONDS * 1000));
    expect((await adminSignIn(email, WRONG, from)).status).toBe(401);
    const signedIn = await adminSignIn(email, PASSWORD, from);
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);

    // A success forgets this client entirely.
    expect(await prisma.signInThrottle.count({ where: { clientLabel: from } })).toBe(0);
  });

  it('doubles each cooldown up to LOGIN_LOCK_MINUTES, and audits and logs each from level 3', async () => {
    const { id, email } = await adminAccount();
    const from = client();
    const errorLog = vi.spyOn(logger, 'error');
    let now = T0;
    const waits: number[] = [];

    for (let round = 1; round <= 6; round += 1) {
      setClock(now);
      await fiveWrong(email, from);
      const cooldown = cooldownOf(await adminSignIn(email, WRONG, from));
      waits.push(cooldown.seconds);
      now = cooldown.until;
    }

    expect(waits).toEqual([60, 120, 240, 480, 900, 900]);
    expect(env.LOGIN_LOCK_MINUTES * 60).toBe(900);

    // Levels 3, 4, 5 and 6: someone persisting on one client is for a person to see.
    const logged = errorLog.mock.calls.filter((call) => call[1] === 'sign-in throttled');
    expect(logged.map((call) => (call[0] as { level: number }).level)).toEqual([3, 4, 5, 6]);
    const throttled = () =>
      prisma.auditLog.count({ where: { action: 'SIGN_IN_THROTTLED', entityId: id } });
    expect(await eventually(throttled, 4)).toBe(4);
    const latest = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'SIGN_IN_THROTTLED', entityId: id },
      orderBy: { createdAt: 'desc' },
    });
    expect(latest).toMatchObject({
      entity: 'AdminUser',
      severity: 'WARNING',
      // A-342 (A-231): the address typed, masked; never whole.
      actorEmail: maskRecipient(email),
    });
    expect(maskRecipient(email)).not.toBe(email);
    expect(JSON.parse(latest.meta!)).toMatchObject({ client: from, knownAccount: true });
    expect(JSON.parse(latest.meta!)).not.toHaveProperty('identifier');
  });

  it('forgets the count and the level after 24 hours without a failure', async () => {
    const { email } = await adminAccount();
    const [forgetting, remembering] = [client(), client()];
    const day = env.LOGIN_THROTTLE_DECAY_HOURS * 3_600_000;

    // Two cooldowns each (1 and 2 minutes), the last failures counted at `second`.
    let second = T0;
    for (const from of [forgetting, remembering]) {
      setClock(T0);
      await fiveWrong(email, from);
      second = cooldownOf(await adminSignIn(email, WRONG, from)).until;
      setClock(second);
      await fiveWrong(email, from);
      expect(cooldownOf(await adminSignIn(email, WRONG, from)).seconds).toBe(120);
    }

    // A day later the level is gone: the next cooldown is the first one again...
    setClock(at(second, day));
    await fiveWrong(email, forgetting);
    expect(cooldownOf(await adminSignIn(email, WRONG, forgetting)).seconds).toBe(60);

    // ...while a minute short of a day it is kept, and the third cooldown is four minutes.
    setClock(at(second, day - 60_000));
    await fiveWrong(email, remembering);
    expect(cooldownOf(await adminSignIn(email, WRONG, remembering)).seconds).toBe(240);

    // And a count that never reached a cooldown is forgotten too.
    const third = client();
    setClock(T0);
    for (let attempt = 1; attempt < env.LOGIN_MAX_ATTEMPTS; attempt += 1) {
      expect((await adminSignIn(email, WRONG, third)).status).toBe(401);
    }
    setClock(at(T0, day));
    expect((await adminSignIn(email, WRONG, third)).status).toBe(401);
    expect((await adminSignIn(email, WRONG, third)).status).toBe(401);
  });

  it('does not extend a cooldown for the failures made during it', async () => {
    const { email } = await adminAccount();
    const from = client();
    setClock(T0);
    await fiveWrong(email, from);
    const { until } = cooldownOf(await adminSignIn(email, WRONG, from));

    setClock(at(T0, 30_000));
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const refused = cooldownOf(await adminSignIn(email, attempt % 2 ? PASSWORD : WRONG, from));
      expect(refused).toEqual({ seconds: 30, until });
    }

    setClock(until);
    expect((await adminSignIn(email, WRONG, from)).status).toBe(401);
  });

  it('leaves another browser or network alone, and counts an IPv6 /64 as one', async () => {
    const { email } = await adminAccount();
    const throttled = client();
    setClock(T0);
    await fiveWrong(email, throttled);
    cooldownOf(await adminSignIn(email, WRONG, throttled));

    const other = client();
    expect((await adminSignIn(email, WRONG, other)).status).toBe(401);
    expect((await adminSignIn(email, PASSWORD, other)).status).toBe(200);
    cooldownOf(await adminSignIn(email, PASSWORD, throttled));

    // Rotating addresses inside one /64 buys nothing; the next /64 is another client.
    for (let attempt = 1; attempt <= env.LOGIN_MAX_ATTEMPTS; attempt += 1) {
      expect((await adminSignIn(email, WRONG, `2001:db8:20:1::${attempt}`)).status).toBe(401);
    }
    cooldownOf(await adminSignIn(email, PASSWORD, '2001:db8:20:1:ffff:ffff:ffff:ffff'));
    expect((await adminSignIn(email, PASSWORD, '2001:db8:20:2::1')).status).toBe(200);
  });

  it('slows an unknown account exactly like a real one, so the answer tells nothing', async () => {
    const real = await adminAccount();
    const unknown = `nobody.${randomUUID().slice(0, 8)}@clearwood.local`;
    const from = client();
    setClock(T0);

    await fiveWrong(real.email, from);
    await fiveWrong(unknown, from);
    const refusedReal = await adminSignIn(real.email, WRONG, from);
    const refusedUnknown = await adminSignIn(unknown, WRONG, from);

    expect(cooldownOf(refusedUnknown)).toEqual(cooldownOf(refusedReal));
    expect(refusedUnknown.body.error.message).toBe(refusedReal.body.error.message);
    // The identifier is never stored in clear.
    const rows = await prisma.signInThrottle.findMany({ where: { clientLabel: from } });
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(unknown);
  });
});

/* ------------------------------------------------------------- one statement decides */

describe('the decision and the count are one statement (A-020, S3)', () => {
  it('lets at most five of fifty parallel wrong passwords reach the password check', async () => {
    const { id, email } = await adminAccount();
    const from = client();
    const verify = vi.spyOn(passwordService, 'verify');

    const answers = await Promise.all(
      Array.from({ length: 50 }, () => adminSignIn(email, WRONG, from)),
    );

    const statuses = answers.map((answer) => answer.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(env.LOGIN_MAX_ATTEMPTS);
    expect(statuses.filter((status) => status === 429)).toHaveLength(50 - env.LOGIN_MAX_ATTEMPTS);
    expect(verify).toHaveBeenCalledTimes(env.LOGIN_MAX_ATTEMPTS);

    const row = await prisma.signInThrottle.findFirstOrThrow({
      where: { realm: 'ADMIN', accountKey: id, clientLabel: from },
    });
    expect(row).toMatchObject({ failures: env.LOGIN_MAX_ATTEMPTS, level: 1 });
  }, 60_000);

  it('measures the claim on MySQL: five admitted, the rest refused, nothing contended', async () => {
    const { signInThrottleService } = await import('../src/modules/auth/signInThrottle.service');
    const { id, email } = await adminAccount();
    const req = { ip: client() } as unknown as Request;

    const result = await runConcurrently(50, () =>
      signInThrottleService.claim(req, { realm: 'ADMIN', accountId: id, identifier: email }),
    );

    expectNoInfrastructureFailures(result);
    expect([result.ok, result.refused, result.contended]).toEqual([
      env.LOGIN_MAX_ATTEMPTS,
      50 - env.LOGIN_MAX_ATTEMPTS,
      0,
    ]);
    expect(result.reasons).toEqual(['AppError SIGN_IN_COOLDOWN']);
    // Exactly one of the admitted attempts started the cooldown.
    expect(result.values.filter((attempt) => attempt.startedCooldown !== null)).toHaveLength(1);
  }, 60_000);
});

/* --------------------------------------------------------------- the customer realm */

describe('the customer realm (A-020)', () => {
  it('throttles an account as one, whether the email or the phone is typed', async () => {
    const { email, phone } = await customerAccount();
    const from = client();
    setClock(T0);

    for (const identifier of [email, phone, email, ` ${phone} `, email.toUpperCase()]) {
      expect((await customerSignIn(identifier, WRONG, from)).status).toBe(401);
    }
    cooldownOf(await customerSignIn(phone, PASSWORD, from));
  });

  it('counts a wrong one-time code in the same throttle, and still against its own code', async () => {
    const { phone } = await customerAccount();
    const from = client();
    setClock(T0);

    const issued = await request(proxied)
      .post(`${API}/auth/otp/request`)
      .set('X-Forwarded-For', from)
      .send({ phone, purpose: 'LOGIN' });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const code = issued.body.data.devCode as string;
    const wrong = code === '000000' ? '111111' : '000000';

    for (let attempt = 1; attempt < env.LOGIN_MAX_ATTEMPTS; attempt += 1) {
      const guess = await request(proxied)
        .post(`${API}/auth/otp/verify`)
        .set('X-Forwarded-For', from)
        .send({ destination: phone, code: wrong, purpose: 'LOGIN' });
      expect(guess.status).toBe(400);
      expect(guess.body.error.details.attemptsRemaining).toBe(env.OTP_MAX_ATTEMPTS - attempt);
    }
    // A wrong password is the fifth failure of the same account and client.
    expect((await customerSignIn(phone, WRONG, from)).status).toBe(401);

    const right = await request(proxied)
      .post(`${API}/auth/otp/verify`)
      .set('X-Forwarded-For', from)
      .send({ destination: phone, code, purpose: 'LOGIN' });
    cooldownOf(right);

    // From another client the code still works: the cooldown is this client's, not the account's.
    const elsewhere = await request(proxied)
      .post(`${API}/auth/otp/verify`)
      .set('X-Forwarded-For', client())
      .send({ destination: phone, code, purpose: 'LOGIN' });
    expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(200);
  });

  it('keeps nothing of what was typed when it is no address or number: a password typed as one (A-342)', async () => {
    // A password typed into the sign-in field: an "@" in it, and no email address or number.
    const typed = 'Rosewood@Teak 2026!';
    const from = client();
    let now = T0;

    // A cooldown from level 3 is audited (D5): three rounds of five wrong tries.
    for (let round = 1; round <= ALERT_LEVEL; round += 1) {
      setClock(now);
      for (let attempt = 1; attempt <= env.LOGIN_MAX_ATTEMPTS; attempt += 1) {
        expect((await customerSignIn(typed, WRONG, from)).status).toBe(401);
      }
      now = cooldownOf(await customerSignIn(typed, WRONG, from)).until;
    }

    const throttled = () =>
      prisma.auditLog.count({
        where: { action: 'SIGN_IN_THROTTLED', meta: { contains: `"client":"${from}"` } },
      });
    expect(await eventually(throttled, 1)).toBe(1);
    const row = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'SIGN_IN_THROTTLED', meta: { contains: `"client":"${from}"` } },
    });
    expect(row).toMatchObject({ entity: 'Customer', entityId: null, actorEmail: null });
    expect(JSON.parse(row.meta!)).toMatchObject({
      identifier: 'malformed',
      knownAccount: false,
      level: ALERT_LEVEL,
    });
    expect(JSON.stringify(row).toLowerCase()).not.toContain('rosewood');
  });
});

/* ----------------------------------- no spelling of an identifier tells whether it is taken */

describe('no spelling of an identifier tells whether an account has it (A-020, V1)', () => {
  const passwordTry = (identifier: string, from: string) => customerSignIn(identifier, WRONG, from);
  const codeTry = (destination: string, from: string) =>
    request(proxied)
      .post(`${API}/auth/otp/verify`)
      .set('X-Forwarded-For', from)
      .send({ destination, code: '000000', purpose: 'LOGIN' });

  /** LOGIN_MAX_ATTEMPTS tries as `first`, then one as `then`, from a client of their own. */
  async function statuses(
    attempt: (identifier: string, from: string) => Promise<request.Response>,
    first: string,
    then: string,
  ): Promise<number[]> {
    const from = client();
    const seen: number[] = [];
    for (let n = 0; n < env.LOGIN_MAX_ATTEMPTS; n += 1) {
      seen.push((await attempt(first, from)).status);
    }
    seen.push((await attempt(then, from)).status);
    return seen;
  }

  const times = (status: number, count = env.LOGIN_MAX_ATTEMPTS): number[] =>
    Array<number>(count).fill(status);

  // A wrong password answers 401, a wrong code 400, until the client's cooldown answers 429.
  const ways = [
    { by: 'a password', attempt: passwordTry, wrong: 401 },
    { by: 'a one-time code', attempt: codeTry, wrong: 400 },
  ] as const;

  for (const { by, attempt, wrong } of ways) {
    it(`answers ${by} for a number typed with + and then without it the same, whether an account has it or not`, async () => {
      const { phone } = await customerAccount();
      const nobody = `9195${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
      setClock(T0);

      // One number however it is typed: the sixth try is refused, an account's or not.
      for (const number of [phone, nobody]) {
        expect(await statuses(attempt, `+${number}`, number), number).toEqual([
          ...times(wrong),
          429,
        ]);
      }
    });

    it(`answers ${by} for an address with an accent like one no account has, whether the plain one is taken or not`, async () => {
      const taken = `alice.${randomUUID().slice(0, 8)}@example.com`;
      await prisma.customer.create({
        data: { email: taken, name: 'Alice Throttle', passwordHash, status: 'ACTIVE' },
      });
      const free = `alice.${randomUUID().slice(0, 8)}@example.com`;
      setClock(T0);

      // `á` is not `a` to the sign-in, though the database compares them as equal: an address with
      // an accent is never looked up, so it never shares the plain address's cooldown.
      for (const address of [taken, free]) {
        const accented = `\u00e1${address.slice(1)}`;
        expect(await statuses(attempt, address, accented), address).toEqual(
          times(wrong, env.LOGIN_MAX_ATTEMPTS + 1),
        );
      }
    });
  }

  it('signs a customer in by a number typed with +, a space and a dash, with a password or a code', async () => {
    const { phone } = await customerAccount();
    const typed = `+${phone.slice(0, 2)} ${phone.slice(2, 7)}-${phone.slice(7)}`;

    const byPassword = await customerSignIn(typed, PASSWORD, client());
    expect(byPassword.status, JSON.stringify(byPassword.body)).toBe(200);

    const from = client();
    const issued = await request(proxied)
      .post(`${API}/auth/otp/request`)
      .set('X-Forwarded-For', from)
      .send({ phone, purpose: 'LOGIN' });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const byCode = await request(proxied)
      .post(`${API}/auth/otp/verify`)
      .set('X-Forwarded-For', from)
      .send({ destination: typed, code: issued.body.data.devCode, purpose: 'LOGIN' });
    expect(byCode.status, JSON.stringify(byCode.body)).toBe(200);
    expect(byCode.body.data.isNewAccount).toBe(false);
  });
});

/* ---------------------------------------------------------- a new password starts afresh */

describe('a new password lifts every cooldown on the account (A-020)', () => {
  it('signs in at once after a password reset, from the browser that was cooling down', async () => {
    const { email } = await adminAccount();
    const from = client();
    setClock(T0);
    await fiveWrong(email, from);
    cooldownOf(await adminSignIn(email, PASSWORD, from));

    const send = vi.spyOn(mailer, 'send');
    const asked = await request(app).post(`${API}/admin/auth/forgot-password`).send({ email });
    expect(asked.status).toBe(200);
    const mail = send.mock.calls.map(([message]) => message).find((sent) => sent.to === email);
    const token = mail?.devToken ?? '';
    expect(token.length).toBeGreaterThan(20);

    const reset = await request(app)
      .post(`${API}/admin/auth/reset-password`)
      .send({ token, newPassword: 'Sheesham-Mortise-2027' });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);

    const signedIn = await adminSignIn(email, 'Sheesham-Mortise-2027', from);
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
  });
});

describe('a new password and the end of its cooldowns are one write (A-361, S2)', () => {
  const NEXT = 'Sheesham-Mortise-2027';

  /** The token mailed to `email` by a forgotten-password request. */
  async function resetToken(url: string, body: object, email: string): Promise<string> {
    const send = vi.spyOn(mailer, 'send');
    expect((await request(app).post(`${API}${url}`).send(body)).status).toBe(200);
    const deadline = Date.now() + 5_000;
    for (;;) {
      const mail = send.mock.calls.map(([message]) => message).find((sent) => sent.to === email);
      if (mail?.devToken) return mail.devToken;
      if (Date.now() > deadline) throw new Error('no reset mail');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const bearer = (response: request.Response) => ({
    Authorization: `Bearer ${response.body.data.tokens.accessToken as string}`,
  });

  interface PasswordCase {
    route: string;
    account(): Promise<{ id: string; email: string }>;
    prepare(account: { email: string }): Promise<{ headers: Record<string, string>; body: object }>;
    url(id: string): string;
    stored(id: string): Promise<string | null>;
  }

  const adminHash = async (id: string) =>
    (await prisma.adminUser.findUniqueOrThrow({ where: { id } })).passwordHash;
  const customerHash = async (id: string) =>
    (await prisma.customer.findUniqueOrThrow({ where: { id } })).passwordHash;

  const cases: PasswordCase[] = [
    {
      route: 'an admin changing their own',
      account: () => adminAccount(),
      prepare: async ({ email }) => ({
        headers: bearer(await adminSignIn(email, PASSWORD, client())),
        body: { currentPassword: PASSWORD, newPassword: NEXT },
      }),
      url: () => '/admin/auth/change-password',
      stored: adminHash,
    },
    {
      route: 'an admin by a reset link',
      account: () => adminAccount(),
      prepare: async ({ email }) => ({
        headers: {},
        body: {
          token: await resetToken('/admin/auth/forgot-password', { email }, email),
          newPassword: NEXT,
        },
      }),
      url: () => '/admin/auth/reset-password',
      stored: adminHash,
    },
    {
      route: 'an admin by a super admin',
      account: () => adminAccount(),
      prepare: async () => ({ headers: await superAdmin(), body: { newPassword: NEXT } }),
      url: (id) => `/admin/users/${id}/password`,
      stored: adminHash,
    },
    {
      route: 'a customer changing their own',
      account: () => customerAccount(),
      prepare: async ({ email }) => ({
        headers: bearer(await customerSignIn(email, PASSWORD, client())),
        body: { currentPassword: PASSWORD, newPassword: NEXT },
      }),
      url: () => '/auth/change-password',
      stored: customerHash,
    },
    {
      route: 'a customer by a reset link',
      account: async () => {
        const account = await customerAccount();
        await prisma.customer.update({
          where: { id: account.id },
          data: { emailVerifiedAt: new Date() },
        });
        return account;
      },
      prepare: async ({ email }) => ({
        headers: {},
        body: {
          token: await resetToken('/auth/forgot-password', { email }, email),
          newPassword: NEXT,
        },
      }),
      url: () => '/auth/reset-password',
      stored: customerHash,
    },
  ];

  it.each(cases)(
    'sets no password for $route while its cooldowns cannot be lifted; asked again, it does both',
    async ({ account, prepare, url, stored }) => {
      const who = await account();
      const first = await prepare(who);
      const before = await stored(who.id);

      const refusal = vi
        .spyOn(signInThrottleRepository, 'forgetClients')
        .mockRejectedValue(new Error('throttle table offline'));
      const refused = await request(app)
        .post(`${API}${url(who.id)}`)
        .set(first.headers)
        .send(first.body);
      refusal.mockRestore();
      expect(refused.status, JSON.stringify(refused.body)).toBeGreaterThanOrEqual(500);
      expect(await stored(who.id)).toBe(before);

      const again = await prepare(who);
      const done = await request(app)
        .post(`${API}${url(who.id)}`)
        .set(again.headers)
        .send(again.body);
      expect(done.status, JSON.stringify(done.body)).toBeLessThan(300);
      expect(await stored(who.id)).not.toBe(before);
    },
  );
});

/* ------------------------------------------------------- failures from many clients alarm */

/** Audit writes are fire-and-forget, so a count is read until it settles. */
async function eventually(read: () => Promise<number>, expected: number): Promise<number> {
  const deadline = Date.now() + 5_000;
  let value = await read();
  while (value !== expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

/** A SUPER_ADMIN's bearer header, signed in from a client of its own. */
async function superAdmin(): Promise<{ Authorization: string }> {
  return staff('SUPER_ADMIN');
}

/** A bearer header for an admin holding `roleCode`, signed in from a client of its own. */
async function staff(roleCode: string): Promise<{ Authorization: string }> {
  const { email } = await adminAccount(roleCode);
  const signedIn = await adminSignIn(email, PASSWORD, client());
  expect(signedIn.status).toBe(200);
  return { Authorization: `Bearer ${signedIn.body.data.tokens.accessToken as string}` };
}

describe('failures from many clients raise an alarm, never a lock (A-020, D5)', () => {
  const alarms = (accountId: string) =>
    prisma.auditLog.count({ where: { action: 'SIGN_IN_ALARM', entityId: accountId } });
  const alarmLogs = (log: { mock: { calls: unknown[][] } }) =>
    log.mock.calls.filter((call) => call[1] === 'sign-in alarm: failures from many clients');

  it('writes one audit row, one error log and an attention entry when more than LOGIN_ALARM_CLIENTS clients fail', async () => {
    const auth = await superAdmin();
    const { id, email } = await adminAccount();
    const errorLog = vi.spyOn(logger, 'error');
    setClock(T0);

    for (let n = 1; n <= env.LOGIN_ALARM_CLIENTS; n += 1) {
      expect((await adminSignIn(email, WRONG, `198.18.0.${n}`)).status).toBe(401);
    }
    expect(await alarms(id)).toBe(0);

    // One client more within the window sounds it; three more do not sound it again.
    for (let n = 1; n <= 4; n += 1) {
      expect((await adminSignIn(email, WRONG, `198.18.1.${n}`)).status).toBe(401);
    }
    expect(await eventually(() => alarms(id), 1)).toBe(1);
    expect(alarmLogs(errorLog)).toHaveLength(1);
    const row = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'SIGN_IN_ALARM', entityId: id },
    });
    expect(row).toMatchObject({ entity: 'AdminUser', severity: 'CRITICAL', realm: 'ADMIN' });
    expect(JSON.parse(row.meta!)).toMatchObject({ clients: env.LOGIN_ALARM_CLIENTS + 1 });

    const queue = await request(app).get(`${API}/admin/payments/attention`).set(auth);
    expect(queue.status, JSON.stringify(queue.body)).toBe(200);
    const entry = (queue.body.data.signIns as { accountId: string }[]).find(
      (candidate) => candidate.accountId === id,
    );
    expect(entry).toMatchObject({
      kind: 'SIGN_IN_MANY_CLIENTS',
      realm: 'ADMIN',
      account: email,
      clients: env.LOGIN_ALARM_CLIENTS + 1,
      orderId: null,
      orderNumber: null,
      canRetry: false,
    });
    expect((entry as unknown as { reason: string }).reason).toContain(email);
    expect(queue.body.data.total).toBeGreaterThanOrEqual(1);

    // Nobody is locked out: the owner signs in from a browser of their own.
    expect((await adminSignIn(email, PASSWORD, client())).status).toBe(200);

    // After the window, failures from many clients sound it again.
    setClock(at(T0, env.LOGIN_ALARM_WINDOW_MINUTES * 60_000));
    for (let n = 1; n <= env.LOGIN_ALARM_CLIENTS + 1; n += 1) {
      expect((await adminSignIn(email, WRONG, `198.18.2.${n}`)).status).toBe(401);
    }
    expect(await eventually(() => alarms(id), 2)).toBe(2);
  });

  it('counts only the clients that failed within the window', async () => {
    const { id, email } = await adminAccount();
    setClock(T0);
    for (let n = 1; n <= env.LOGIN_ALARM_CLIENTS; n += 1) {
      expect((await adminSignIn(email, WRONG, `198.18.3.${n}`)).status).toBe(401);
    }
    setClock(at(T0, env.LOGIN_ALARM_WINDOW_MINUTES * 60_000 + 1_000));
    expect((await adminSignIn(email, WRONG, '198.18.4.1')).status).toBe(401);

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await alarms(id)).toBe(0);
  });

  it('sounds for customers too, and never for an identifier no account has', async () => {
    const { id, email } = await customerAccount();
    const unknown = `nobody.${randomUUID().slice(0, 8)}@example.com`;
    const before = await prisma.auditLog.count({ where: { action: 'SIGN_IN_ALARM' } });
    setClock(T0);

    for (let n = 1; n <= env.LOGIN_ALARM_CLIENTS + 1; n += 1) {
      expect((await customerSignIn(email, WRONG, `198.18.5.${n}`)).status).toBe(401);
      expect((await customerSignIn(unknown, WRONG, `198.18.5.${n}`)).status).toBe(401);
    }

    expect(await eventually(() => alarms(id), 1)).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'SIGN_IN_ALARM' } })).toBe(before + 1);
  });
});

/* ------------------------------------------------- one-time codes: per-requester budgets */

describe('one-time codes are budgeted per requester, with a high destination ceiling (A-020)', () => {
  let nextPhone = 0;
  /** A number nobody else in this file asks codes for. */
  const freshPhone = (): string => {
    nextPhone += 1;
    return `91977${String(Date.now() % 1e5).padStart(5, '0')}${String(nextPhone).padStart(3, '0')}`;
  };

  const ask = (phone: string, from: string) =>
    request(proxied)
      .post(`${API}/auth/otp/request`)
      .set('X-Forwarded-For', from)
      .send({ phone, purpose: 'LOGIN' });

  /** The resend cooldown is real and per number: step past it as time would. */
  const pastResend = (phone: string) =>
    prisma.otpChallenge.updateMany({
      where: { destination: phone },
      data: { lastSentAt: new Date(Date.now() - 600_000) },
    });

  it('lets another client ask for a code after one client used up its budget for the number', async () => {
    const phone = freshPhone();
    const [spender, owner] = [client(), client()];

    for (let sent = 1; sent <= env.OTP_MAX_PER_HOUR; sent += 1) {
      expect((await ask(phone, spender)).status).toBe(200);
      await pastResend(phone);
    }
    const refused = await ask(phone, spender);
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('OTP_RATE_LIMITED');

    const own = await ask(phone, owner);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
  });

  it('gives one client OTP_CLIENT_MAX_PER_HOUR codes an hour, whatever the numbers', async () => {
    const from = client();
    for (let sent = 1; sent <= env.OTP_CLIENT_MAX_PER_HOUR; sent += 1) {
      const answer = await ask(freshPhone(), from);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    }
    const refused = await ask(freshPhone(), from);
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('OTP_RATE_LIMITED');

    expect((await ask(freshPhone(), client())).status).toBe(200);
  }, 60_000);

  it('stops at the destination ceiling, with an error log and an attention entry', async () => {
    const auth = await superAdmin();
    const phone = freshPhone();
    const errorLog = vi.spyOn(logger, 'error');

    let sent = 0;
    while (sent < env.OTP_DESTINATION_MAX_PER_HOUR) {
      const from = client();
      for (let n = 0; n < env.OTP_MAX_PER_HOUR && sent < env.OTP_DESTINATION_MAX_PER_HOUR; n += 1) {
        expect((await ask(phone, from)).status).toBe(200);
        await pastResend(phone);
        sent += 1;
      }
    }

    const refused = await ask(phone, client());
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('OTP_RATE_LIMITED');
    expect(
      errorLog.mock.calls.filter((call) => call[1] === 'one-time code ceiling reached'),
    ).toHaveLength(1);

    const queue = await request(app).get(`${API}/admin/payments/attention`).set(auth);
    expect(queue.status, JSON.stringify(queue.body)).toBe(200);
    const entry = (queue.body.data.oneTimeCodes as { destination: string }[]).find(
      (candidate) => candidate.destination === phone,
    );
    expect(entry).toMatchObject({
      kind: 'OTP_CEILING_REACHED',
      sent: env.OTP_DESTINATION_MAX_PER_HOUR,
      ceiling: env.OTP_DESTINATION_MAX_PER_HOUR,
      orderId: null,
      canRetry: false,
    });
    expect((entry as unknown as { reason: string }).reason).toContain(phone);
  }, 60_000);

  /*
   * S3 - whether a code is sent is decided under the lock of what it counts, so requests sent at
   * once are decided one after another. The budget tests ask for different purposes, so the
   * resend cooldown (one code per number and purpose) is never what stops them.
   */
  describe('the budgets are claimed, not counted (A-020, S3)', () => {
    let nextAddress = 0;
    /** Addresses no other test uses, so no other budget is in the way. */
    const address = (): string => {
      nextAddress += 1;
      return `198.51.100.${nextAddress}`;
    };
    const issue = (destination: string, ip: string, index = 0) =>
      otpService.issue({ destination, purpose: OTP_PURPOSES[index % OTP_PURPOSES.length]!, ip });
    const REFUSALS = ['AppError OTP_RATE_LIMITED', 'AppError OTP_RESEND_TOO_SOON'];
    /** Two codes left: fewer than the purposes, so a budget is what refuses the rest. */
    const ROOM = 2;

    it('sends one client at most OTP_MAX_PER_HOUR codes for a number, however many ask at once', async () => {
      expect(OTP_PURPOSES.length).toBeGreaterThan(env.OTP_MAX_PER_HOUR);
      const phone = freshPhone();
      const from = address();
      const send = vi.spyOn(otpSender, 'send');

      const result = await runConcurrently(10, (index) => issue(phone, from, index));

      expectNoInfrastructureFailures(result);
      expect([result.ok, result.refused, result.contended]).toEqual([
        env.OTP_MAX_PER_HOUR,
        10 - env.OTP_MAX_PER_HOUR,
        0,
      ]);
      expect(result.reasons).toContain('AppError OTP_RATE_LIMITED');
      expect(result.reasons.filter((reason) => !REFUSALS.includes(reason))).toEqual([]);
      expect(send).toHaveBeenCalledTimes(env.OTP_MAX_PER_HOUR);
      expect(await prisma.otpChallenge.count({ where: { destination: phone } })).toBe(
        env.OTP_MAX_PER_HOUR,
      );
    }, 60_000);

    it('sends a number at most OTP_DESTINATION_MAX_PER_HOUR codes, however many clients ask at once', async () => {
      const phone = freshPhone();
      for (let sent = 0; sent < env.OTP_DESTINATION_MAX_PER_HOUR - ROOM; sent += 1) {
        await issue(phone, address());
        await pastResend(phone);
      }
      const send = vi.spyOn(otpSender, 'send');

      const result = await runConcurrently(10, (index) => issue(phone, address(), index));

      expectNoInfrastructureFailures(result);
      expect([result.ok, result.refused, result.contended]).toEqual([ROOM, 10 - ROOM, 0]);
      expect(result.reasons).toContain('AppError OTP_RATE_LIMITED');
      expect(result.reasons.filter((reason) => !REFUSALS.includes(reason))).toEqual([]);
      expect(send).toHaveBeenCalledTimes(ROOM);
      expect(await prisma.otpChallenge.count({ where: { destination: phone } })).toBe(
        env.OTP_DESTINATION_MAX_PER_HOUR,
      );
    }, 60_000);

    it('sends one client at most OTP_CLIENT_MAX_PER_HOUR codes, however many numbers it asks for at once', async () => {
      const from = address();
      for (let sent = 0; sent < env.OTP_CLIENT_MAX_PER_HOUR - ROOM; sent += 1) {
        await issue(freshPhone(), from);
      }
      const phones = Array.from({ length: 10 }, () => freshPhone());
      const send = vi.spyOn(otpSender, 'send');

      const result = await runConcurrently(10, (index) => issue(phones[index]!, from, index));

      expectNoInfrastructureFailures(result);
      expect([result.ok, result.refused, result.contended]).toEqual([ROOM, 10 - ROOM, 0]);
      expect(result.reasons).toEqual(['AppError OTP_RATE_LIMITED']);
      expect(send).toHaveBeenCalledTimes(ROOM);
    }, 60_000);

    it('never makes sends for other numbers from other clients fail on one another', async () => {
      const phones = Array.from({ length: 20 }, () => freshPhone());

      const result = await runConcurrently(20, (index) => issue(phones[index]!, address(), index));

      expectNoInfrastructureFailures(result);
      expect([result.ok, result.refused, result.contended]).toEqual([20, 0, 0]);
    }, 60_000);

    it('holds the resend cooldown too: one code per number and purpose, however many clients ask at once', async () => {
      const phone = freshPhone();
      const send = vi.spyOn(otpSender, 'send');

      const result = await runConcurrently(10, () => issue(phone, address()));

      expectNoInfrastructureFailures(result);
      expect([result.ok, result.refused, result.contended]).toEqual([1, 9, 0]);
      expect(result.reasons).toEqual(['AppError OTP_RESEND_TOO_SOON']);
      expect(send).toHaveBeenCalledTimes(1);
      expect(await prisma.otpChallenge.count({ where: { destination: phone } })).toBe(1);
    }, 60_000);
  });
});

/* -------------------------------------- the attention queue, by what each viewer may read */

describe('the attention queue lists an entry only to staff who may read its account (A-020)', () => {
  interface Queue {
    signIns: { realm: string; accountId: string }[];
    oneTimeCodes: { destination: string }[];
    counts: Record<string, { total: number; truncated: boolean }>;
    total: number;
    [kind: string]: unknown;
  }

  /** A role holding exactly `codes`. */
  async function roleWith(codes: string[]): Promise<string> {
    const code = `TEST_${randomUUID().slice(0, 8).toUpperCase()}`;
    const permissions = await prisma.permission.findMany({ where: { code: { in: codes } } });
    expect(permissions).toHaveLength(codes.length);
    await prisma.role.create({
      data: {
        code,
        name: code,
        isSystem: false,
        position: 90,
        permissions: { create: permissions.map((permission) => ({ permissionId: permission.id })) },
      },
    });
    return code;
  }

  async function queueOf(auth: { Authorization: string }): Promise<Queue> {
    const response = await request(app).get(`${API}/admin/payments/attention`).set(auth);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.data as Queue;
  }

  const ofRealm = (queue: Queue, realm: string) =>
    queue.signIns.filter((entry) => entry.realm === realm);
  /** Everything but the entries this rule is about, and their counts (A-318). */
  const rest = ({
    signIns: _signIns,
    oneTimeCodes: _codes,
    total: _total,
    counts,
    ...others
  }: Queue) => {
    const { signIns: _signInCount, oneTimeCodes: _codeCount, ...lists } = counts;
    return { ...others, counts: lists };
  };

  it("lists an admin's alarm to system.user.read, a customer's and a number to order.customer.read", async () => {
    const now = new Date();
    const quietUntil = new Date(now.getTime() + env.LOGIN_ALARM_WINDOW_MINUTES * 60_000);
    const admin = await adminAccount();
    const shopper = await customerAccount();
    const clients = env.LOGIN_ALARM_CLIENTS + 1;
    expect(
      await signInThrottleRepository.soundAlarm('ADMIN', admin.id, clients, now, quietUntil),
    ).toBe(true);
    expect(
      await signInThrottleRepository.soundAlarm('CUSTOMER', shopper.id, clients, now, quietUntil),
    ).toBe(true);
    const phone = `91966${String(Date.now() % 1e5).padStart(5, '0')}001`;
    for (let n = 1; n <= env.OTP_DESTINATION_MAX_PER_HOUR; n += 1) {
      await otpService.issue({ destination: phone, purpose: 'LOGIN', ip: `192.0.2.${n}` });
      await prisma.otpChallenge.updateMany({
        where: { destination: phone },
        data: { lastSentAt: new Date(Date.now() - 600_000) },
      });
    }

    const all = await queueOf(await superAdmin());
    const customers = await queueOf(await staff('ORDER_MANAGER'));
    const users = await queueOf(
      await staff(await roleWith(['order.refund.read', 'system.user.read'])),
    );
    const refundsOnly = await queueOf(await staff(await roleWith(['order.refund.read'])));

    expect(ofRealm(all, 'ADMIN').map((entry) => entry.accountId)).toContain(admin.id);
    expect(ofRealm(all, 'CUSTOMER').map((entry) => entry.accountId)).toContain(shopper.id);
    expect(all.oneTimeCodes.map((entry) => entry.destination)).toContain(phone);

    // order.customer.read, not system.user.read (the seeded ORDER_MANAGER): no admin account.
    expect(ofRealm(customers, 'ADMIN')).toEqual([]);
    expect(ofRealm(customers, 'CUSTOMER')).toEqual(ofRealm(all, 'CUSTOMER'));
    expect(customers.oneTimeCodes).toEqual(all.oneTimeCodes);
    expect(all.total - customers.total).toBe(ofRealm(all, 'ADMIN').length);

    // system.user.read, not order.customer.read: admin accounts only.
    expect(ofRealm(users, 'ADMIN')).toEqual(ofRealm(all, 'ADMIN'));
    expect(ofRealm(users, 'CUSTOMER')).toEqual([]);
    expect(users.oneTimeCodes).toEqual([]);
    expect(all.total - users.total).toBe(ofRealm(all, 'CUSTOMER').length + all.oneTimeCodes.length);

    // order.refund.read alone: neither, and the rest of the queue as everyone sees it.
    expect(refundsOnly.signIns).toEqual([]);
    expect(refundsOnly.oneTimeCodes).toEqual([]);
    expect(all.total - refundsOnly.total).toBe(all.signIns.length + all.oneTimeCodes.length);
    for (const viewer of [customers, users, refundsOnly]) {
      expect(rest(viewer)).toEqual(rest(all));
    }
    // A-318: the counts are as narrow as the lists - nobody is told how many they may not read.
    for (const viewer of [all, customers, users, refundsOnly]) {
      expect(viewer.counts.signIns).toEqual({ total: viewer.signIns.length, truncated: false });
      expect(viewer.counts.oneTimeCodes).toEqual({
        total: viewer.oneTimeCodes.length,
        truncated: false,
      });
    }
    expect(all.signIns.length).toBeGreaterThanOrEqual(2);
  }, 60_000);
});

/* ------------------------------------- staff see the throttles; a super admin clears them */

describe("staff see an account's sign-in throttles, and a super admin clears them (A-020, ADM-45)", () => {
  const throttlesOf = (kind: 'users' | 'customers', id: string) =>
    `${API}/admin/${kind}/${id}/sign-in-throttles`;

  it('for an admin account', async () => {
    const owner = await superAdmin();
    const manager = await staff('ADMIN');
    const target = await adminAccount();
    const [cooling, failing] = [client(), client()];
    setClock(T0);
    await fiveWrong(target.email, cooling);
    setClock(at(T0, 1_000));
    expect((await adminSignIn(target.email, WRONG, failing)).status).toBe(401);
    expect((await adminSignIn(target.email, WRONG, failing)).status).toBe(401);

    const listed = await request(app).get(throttlesOf('users', target.id)).set(manager);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.meta).toMatchObject({ page: 1, total: 2, hasNext: false });
    // The latest failure first.
    expect(listed.body.data).toEqual([
      {
        id: expect.any(String),
        client: failing,
        failures: 2,
        level: 0,
        cooldownUntil: null,
        lastFailureAt: at(T0, 1_000).toISOString(),
      },
      {
        id: expect.any(String),
        client: cooling,
        failures: env.LOGIN_MAX_ATTEMPTS,
        level: 1,
        cooldownUntil: at(T0, env.LOGIN_COOLDOWN_SECONDS * 1000).toISOString(),
        lastFailureAt: T0.toISOString(),
      },
    ]);

    // Only a SUPER_ADMIN clears them.
    const refused = await request(app).delete(throttlesOf('users', target.id)).set(manager);
    expect(refused.status).toBe(403);
    expect(refused.body.error.details.required).toEqual(['SUPER_ADMIN']);

    const cleared = await request(app).delete(throttlesOf('users', target.id)).set(owner);
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.data).toEqual({ cleared: 2 });
    const audited = await eventually(
      () =>
        prisma.auditLog.count({
          where: { action: 'SIGN_IN_THROTTLE_CLEARED', entityId: target.id },
        }),
      1,
    );
    expect(audited).toBe(1);
    expect((await adminSignIn(target.email, PASSWORD, cooling)).status).toBe(200);

    const unknown = await request(app)
      .get(throttlesOf('users', `nobody-${randomUUID().slice(0, 8)}`))
      .set(manager);
    expect(unknown.status).toBe(404);
  });

  it("for a customer, whose lockedUntil now says when the account's latest cooldown ends", async () => {
    const owner = await superAdmin();
    const { id, email } = await customerAccount();
    const from = client();
    setClock(T0);
    for (let attempt = 1; attempt <= env.LOGIN_MAX_ATTEMPTS; attempt += 1) {
      expect((await customerSignIn(email, WRONG, from)).status).toBe(401);
    }

    const until = at(T0, env.LOGIN_COOLDOWN_SECONDS * 1000).toISOString();
    const detail = await request(app).get(`${API}/admin/customers/${id}`).set(owner);
    expect(detail.status).toBe(200);
    expect(detail.body.data.lockedUntil).toBe(until);

    const listed = await request(app).get(throttlesOf('customers', id)).set(owner);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body.data).toMatchObject([{ client: from, cooldownUntil: until }]);

    const cleared = await request(app).delete(throttlesOf('customers', id)).set(owner);
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.data).toEqual({ cleared: 1 });
    const after = await request(app).get(`${API}/admin/customers/${id}`).set(owner);
    expect(after.body.data.lockedUntil).toBeNull();
    expect((await customerSignIn(email, PASSWORD, from)).status).toBe(200);
  });
});

/* ------------------------------------------- the operator, when no admin can sign in at all */

describe('the operator clears a cooldown from the server (A-020)', () => {
  const tsxCli = path.resolve(process.cwd(), '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');

  /** Runs a backend script against this file's database, as `npm run <it>` would. */
  function runScript(
    script: string,
    args: string[],
  ): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [tsxCli, path.join('scripts', script), ...args], {
        cwd: process.cwd(),
        env: { ...process.env, LOG_LEVEL: 'silent' },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err }));
    });
  }

  it('clears an admin by email with npm run auth:clear-lock, audited as SYSTEM with the operator', async () => {
    const { id, email } = await adminAccount();
    const from = client();
    await fiveWrong(email, from);
    cooldownOf(await adminSignIn(email, PASSWORD, from));

    const run = await runScript('clear-sign-in-lock.ts', ['--email', ` ${email.toUpperCase()} `]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(`${email}: cleared 1 sign-in cooldown`);

    expect((await adminSignIn(email, PASSWORD, from)).status).toBe(200);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'SIGN_IN_THROTTLE_CLEARED', entityId: id },
    });
    expect(audit).toMatchObject({ actorType: 'SYSTEM', entity: 'AdminUser', realm: 'ADMIN' });
    expect(JSON.parse(audit.meta!)).toMatchObject({
      cleared: 1,
      clients: [from],
      operator: os.userInfo().username,
      via: 'npm run auth:clear-lock',
    });
  }, 120_000);

  it('clears a customer by phone, and changes nothing for an account that does not exist', async () => {
    const { phone } = await customerAccount();
    const from = client();
    for (let attempt = 1; attempt <= env.LOGIN_MAX_ATTEMPTS; attempt += 1) {
      expect((await customerSignIn(phone, WRONG, from)).status).toBe(401);
    }
    cooldownOf(await customerSignIn(phone, PASSWORD, from));

    const cleared = await runScript('clear-sign-in-lock.ts', ['--phone', phone]);
    expect(cleared.code, cleared.err).toBe(0);
    expect((await customerSignIn(phone, PASSWORD, from)).status).toBe(200);

    const nobody = `nobody.${randomUUID().slice(0, 8)}@example.com`;
    const missing = await runScript('clear-sign-in-lock.ts', [
      '--email',
      nobody,
      '--realm',
      'customer',
    ]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`no customer account for ${nobody}`);

    const wrongRealm = await runScript('clear-sign-in-lock.ts', [
      '--phone',
      phone,
      '--realm',
      'admin',
    ]);
    expect(wrongRealm.code).toBe(2);
    expect(wrongRealm.err).toContain('admins sign in by email');
  }, 120_000);

  it('lifts the cooldowns when npm run admin:reset-password resets an admin', async () => {
    const { email } = await adminAccount();
    const from = client();
    await fiveWrong(email, from);
    cooldownOf(await adminSignIn(email, PASSWORD, from));

    const reset = await runScript('reset-admin-password.ts', ['--email', email]);
    expect(reset.code, reset.err).toBe(0);

    const signedIn = await adminSignIn(email, env.ADMIN_SEED_PASSWORD, from);
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
  }, 120_000);
});
