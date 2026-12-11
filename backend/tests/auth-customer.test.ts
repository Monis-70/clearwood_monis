import type * as cryptoModule from 'node:crypto';
import { randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { prisma } from '../src/config/prisma';
import { createApp } from '../src/app';
import { mailer } from '../src/container';
import { requireCapability } from '../src/middleware/capability';
import { otpService } from '../src/modules/auth/otp.service';
import { passwordService } from '../src/modules/auth/password.service';
import { customerRepository } from '../src/repositories/customer.repository';

import { expectNoInfrastructureFailures, runConcurrently } from './helpers/concurrency';

/** A-182: `randomBytes` is node:crypto's own until a test chooses what a referral draw gets. */
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof cryptoModule>();
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});

const app = createApp();
/** The same API behind a proxy it trusts: `X-Forwarded-For` decides who the client is. */
const proxied = createApp();
proxied.set('trust proxy', ['loopback']);

async function requestOtp(destination: string, purpose = 'LOGIN') {
  const payload = destination.includes('@') ? { email: destination } : { phone: destination };
  return request(app)
    .post('/api/v1/auth/otp/request')
    .send({ ...payload, purpose });
}

/** The cooldown is real, so tests that need a second code clear the previous challenge first. */
async function clearChallenges(destination: string): Promise<void> {
  await prisma.otpChallenge.deleteMany({ where: { destination } });
}

describe('customer OTP flow', () => {
  it('issues a code and returns devCode outside production', async () => {
    const destination = '919820000101';
    await clearChallenges(destination);

    const response = await requestOtp(destination);

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ destination, channel: 'SMS' });
    expect(response.body.data.devCode).toMatch(/^[0-9]{6}$/);
    expect(response.body.data.expiresInSeconds).toBe(300);
  });

  it('signs in and creates the account when the destination is new', async () => {
    const destination = '919820000102';
    await clearChallenges(destination);
    await prisma.customer.deleteMany({ where: { phone: destination } });

    const issued = await requestOtp(destination);
    const verified = await request(app).post('/api/v1/auth/otp/verify').send({
      destination,
      code: issued.body.data.devCode,
      purpose: 'LOGIN',
      name: 'Otp Newcomer',
    });

    expect(verified.status).toBe(200);
    expect(verified.body.data.isNewAccount).toBe(true);
    expect(verified.body.data.customer.phone).toBe(destination);
    expect(verified.body.data.customer.phoneVerified).toBe(true);
    expect(JSON.stringify(verified.body)).not.toContain('refreshToken');

    const cookies = verified.headers['set-cookie'] as unknown as string[];
    expect(
      cookies.some((cookie) => cookie.startsWith('cw_cus_rt=') && cookie.includes('HttpOnly')),
    ).toBe(true);
  });

  it('is single-use — the same code cannot be replayed', async () => {
    const destination = '919820000103';
    await clearChallenges(destination);

    const issued = await requestOtp(destination);
    const code = issued.body.data.devCode as string;

    const first = await request(app)
      .post('/api/v1/auth/otp/verify')
      .send({ destination, code, purpose: 'LOGIN' });
    expect(first.status).toBe(200);

    const replay = await request(app)
      .post('/api/v1/auth/otp/verify')
      .send({ destination, code, purpose: 'LOGIN' });
    expect(replay.status).toBe(400);
    expect(replay.body.error.code).toBe('OTP_INVALID');
  });

  it('counts wrong attempts and blocks after the cap', async () => {
    const destination = '919820000104';
    await clearChallenges(destination);
    await requestOtp(destination);

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const response = await request(app)
        .post('/api/v1/auth/otp/verify')
        .send({ destination, code: '000000', purpose: 'LOGIN' });
      expect(response.status).toBe(400);
      expect(response.body.error.details.attemptsRemaining).toBe(5 - attempt);
      // UX-58: the refusal names the field it is about.
      expect(response.body.error.details.field).toBe('code');
    }

    const fifth = await request(app)
      .post('/api/v1/auth/otp/verify')
      .send({ destination, code: '000000', purpose: 'LOGIN' });
    expect(fifth.status).toBe(429);
    expect(fifth.body.error.code).toBe('OTP_ATTEMPTS_EXCEEDED');

    // The code is burnt, and five failures cooled this client down on the account (A-020).
    const challenge = await prisma.otpChallenge.findFirstOrThrow({ where: { destination } });
    expect(challenge.consumedAt).not.toBeNull();
    const sixth = await request(app)
      .post('/api/v1/auth/otp/verify')
      .send({ destination, code: '000000', purpose: 'LOGIN' });
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe('SIGN_IN_COOLDOWN');
  });

  it('enforces the resend cooldown', async () => {
    const destination = '919820000105';
    await clearChallenges(destination);

    expect((await requestOtp(destination)).status).toBe(200);

    const tooSoon = await requestOtp(destination);
    expect(tooSoon.status).toBe(429);
    expect(tooSoon.body.error.code).toBe('OTP_RESEND_TOO_SOON');
    expect(tooSoon.body.error.details.resendAfterSeconds).toBeGreaterThan(0);
  });

  it('rejects an expired challenge', async () => {
    const destination = '919820000106';
    await clearChallenges(destination);

    const issued = await otpService.issue({ destination, purpose: 'LOGIN' });
    await prisma.otpChallenge.updateMany({
      where: { destination },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const response = await request(app)
      .post('/api/v1/auth/otp/verify')
      .send({ destination, code: issued.devCode, purpose: 'LOGIN' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('OTP_INVALID');
    expect(response.body.error.details).toEqual({ field: 'code' });
  });

  it('refuses to sign in a blocked customer', async () => {
    const destination = '919810000003';
    await clearChallenges(destination);

    const response = await requestOtp(destination);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('ACCOUNT_DISABLED');
  });
});

/* -------------------------------------------- A-002: guesses spent atomically */

describe('one-time code guesses are spent atomically (A-002)', () => {
  /**
   * Every guess from a client of its own: one client is cooled down after five failures (A-020),
   * and what is measured here is the code's own attempt count, whoever guesses.
   */
  let guesser = 0;
  const verify = (destination: string, code: string) => {
    guesser += 1;
    return request(proxied)
      .post('/api/v1/auth/otp/verify')
      .set('X-Forwarded-For', `198.51.100.${guesser % 250}`)
      .send({ destination, code, purpose: 'LOGIN' })
      .then((response) => response);
  };

  const wrongFor = (code: string) => (code === '000000' ? '111111' : '000000');

  it('spends one attempt per guess when 25 wrong guesses arrive at once, and burns the code', async () => {
    const destination = '919820000201';
    await clearChallenges(destination);
    const code = (await requestOtp(destination)).body.data.devCode as string;

    const result = await runConcurrently(25, () => verify(destination, wrongFor(code)));
    expectNoInfrastructureFailures(result);

    const challenge = await prisma.otpChallenge.findFirstOrThrow({
      where: { destination },
      orderBy: { createdAt: 'desc' },
    });
    const answers = result.values.map((response) => response.body.error?.code as string);

    // At most one comparison per attempt; every other guess was refused before comparing.
    expect(answers.filter((answer) => answer === 'OTP_INVALID').length).toBeLessThan(
      challenge.maxAttempts,
    );
    expect(new Set(answers)).toEqual(new Set(['OTP_INVALID', 'OTP_ATTEMPTS_EXCEEDED']));
    expect(challenge.attempts).toBe(challenge.maxAttempts);
    expect(challenge.consumedAt).not.toBeNull();

    // The burst used the code up: the right code no longer signs anybody in.
    const right = await verify(destination, code);
    expect(right.status).toBe(400);
  }, 60_000);

  it('signs in once when the right code arrives twice at once', async () => {
    const destination = '919820000202';
    await clearChallenges(destination);
    await prisma.customer.deleteMany({ where: { phone: destination } });
    const code = (await requestOtp(destination)).body.data.devCode as string;

    const answers = await Promise.all([verify(destination, code), verify(destination, code)]);

    expect(answers.map((response) => response.status).sort()).toEqual([200, 400]);
    expect(await prisma.customer.count({ where: { phone: destination } })).toBe(1);
  });

  it('does not let a fresh code buy a fresh set of guesses', async () => {
    const destination = '919820000203';
    await clearChallenges(destination);

    for (let code = 0; code < 2; code += 1) {
      const issued = await requestOtp(destination);
      expect(issued.status, JSON.stringify(issued.body)).toBe(200);
      // Guess wrong until the code is burnt (five attempts by default).
      for (let guess = 0; guess < 10; guess += 1) {
        const response = await verify(destination, wrongFor(issued.body.data.devCode as string));
        if (response.status === 429) break;
      }
      // The resend cooldown is real; step past it as time would.
      await prisma.otpChallenge.updateMany({
        where: { destination },
        data: { lastSentAt: new Date(Date.now() - 600_000) },
      });
    }

    const third = await requestOtp(destination);
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('OTP_RATE_LIMITED');
  });

  it('switches the code endpoints off where codes cannot be delivered', () => {
    const outcomes: unknown[] = [];
    const next = (error?: unknown) => outcomes.push(error ?? 'next');

    requireCapability(true, 'One-time codes')({} as never, {} as never, next as never);
    requireCapability(false, 'One-time codes')({} as never, {} as never, next as never);

    expect(outcomes[0]).toBe('next');
    expect(outcomes[1]).toMatchObject({ statusCode: 404, code: 'CAPABILITY_OFF' });
  });
});

describe('customer password auth', () => {
  it('signs in the seeded demo customer and returns a cookie session', async () => {
    const response = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'aarav.mehta@example.com', password: 'CustomerDemo@2026' });

    expect(response.status).toBe(200);
    expect(response.body.data.customer.email).toBe('aarav.mehta@example.com');
    expect(response.body.data.tokens.tokenType).toBe('Bearer');

    const cookies = response.headers['set-cookie'] as unknown as string[];
    expect(cookies.map((cookie) => cookie.split('=')[0])).toEqual(
      expect.arrayContaining(['cw_cus_at', 'cw_cus_rt', 'cw_cus_csrf']),
    );
  });

  it('answers identically for a wrong password and an unknown account', async () => {
    const wrong = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'aarav.mehta@example.com', password: 'not-the-password' });
    const unknown = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'nobody@example.com', password: 'not-the-password' });

    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });

  it('exposes /me only to a valid customer token', async () => {
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'aarav.mehta@example.com', password: 'CustomerDemo@2026' });

    const me = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${login.body.data.tokens.accessToken}`);

    expect(me.status).toBe(200);
    expect(me.body.data.customer.name).toBe('Aarav Mehta');

    const anonymous = await request(app).get('/api/v1/auth/me');
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe('NOT_AUTHENTICATED');
  });

  it('registers a new customer and enforces the password policy', async () => {
    await prisma.customer.deleteMany({ where: { email: 'new.signup@example.com' } });

    const weak = await request(app).post('/api/v1/auth/register').send({
      name: 'Weak Password',
      email: 'new.signup@example.com',
      password: 'password123',
    });
    expect(weak.status).toBe(422);

    const created = await request(app).post('/api/v1/auth/register').send({
      name: 'New Signup',
      email: 'new.signup@example.com',
      password: 'Boucle-Linen-2026',
    });

    expect(created.status).toBe(201);
    expect(created.body.data.customer.email).toBe('new.signup@example.com');

    const duplicate = await request(app).post('/api/v1/auth/register').send({
      name: 'New Signup',
      email: 'new.signup@example.com',
      password: 'Boucle-Linen-2026',
    });
    expect(duplicate.status).toBe(409);
  });

  it('requires an email address or a phone number', async () => {
    const response = await request(app).post('/api/v1/auth/register').send({ name: 'Nameless' });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('customer session rotation', () => {
  it('rotates over the cookie and kills the family on replay', async () => {
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: 'aarav.mehta@example.com', password: 'CustomerDemo@2026' });

    const cookies = login.headers['set-cookie'] as unknown as string[];
    const header = cookies.map((cookie) => cookie.split(';')[0]).join('; ');
    const csrf = cookies
      .find((cookie) => cookie.startsWith('cw_cus_csrf='))!
      .split(';')[0]
      .split('=')[1];

    const rotated = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', header)
      .set('X-CSRF-Token', csrf)
      .send({});
    expect(rotated.status).toBe(200);

    const replay = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', header)
      .set('X-CSRF-Token', csrf)
      .send({});

    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('TOKEN_REUSE');
  });
});

/* -------------------------------------------- A-001: unproven identifiers */

describe('an identifier belongs to whoever proves it (A-001)', () => {
  interface Client {
    cookie: string;
    csrf: string;
  }

  function clientOf(response: request.Response): Client {
    const cookies = (response.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
    return {
      cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
      csrf:
        cookies
          .find((cookie) => cookie.startsWith('cw_cus_csrf='))
          ?.split(';')[0]
          ?.split('=')[1] ?? '',
    };
  }

  const PASSWORD = 'Squatter-Teak-2026';
  let sequence = 0;
  const unique = () => `${Date.now()}${(sequence += 1)}`.slice(-7);

  async function register(body: { email: string; phone?: string }): Promise<Client> {
    const response = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Registrant', password: PASSWORD, ...body });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return clientOf(response);
  }

  async function proveByCode(destination: string) {
    await clearChallenges(destination);
    const issued = await requestOtp(destination);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    return request(app)
      .post('/api/v1/auth/otp/verify')
      .send({ destination, code: issued.body.data.devCode, purpose: 'LOGIN' });
  }

  const refresh = (client: Client) =>
    request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', client.cookie)
      .set('X-CSRF-Token', client.csrf)
      .send({});

  it('hands an email registered with someone else’s password to whoever proves it', async () => {
    const email = `squatted.${unique()}@example.com`;
    const squatter = await register({ email });

    const owner = await proveByCode(email);
    expect(owner.status).toBe(200);

    // The squatter's session and password are both gone.
    expect((await refresh(squatter)).status).toBe(401);
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: email, password: PASSWORD });
    expect(login.status).toBe(401);
    expect(login.body.error.code).toBe('INVALID_CREDENTIALS');

    expect(owner.body.data).toMatchObject({ isNewAccount: false, claimed: true });
    expect(owner.body.data.customer).toMatchObject({ email, emailVerified: true });
  });

  it('removes the other unproven contact detail when a claimed phone changes hands', async () => {
    const email = `registrant.${unique()}@example.com`;
    const phone = `9198${unique()}1`.slice(0, 12);
    const squatter = await register({ email, phone });

    const owner = await proveByCode(phone);

    expect(owner.status, JSON.stringify(owner.body)).toBe(200);
    expect((await refresh(squatter)).status).toBe(401);
    expect(await prisma.customer.count({ where: { email } })).toBe(0);
    expect(owner.body.data.claimed).toBe(true);
    expect(owner.body.data.customer).toMatchObject({ phone, phoneVerified: true, email: null });
  });

  it('gives the prover an account of their own when the account already has a proven identifier', async () => {
    const phone = `9197${unique()}2`.slice(0, 12);
    const email = `proven.${unique()}@example.com`;
    const original = await prisma.customer.create({
      data: {
        name: 'Proven Owner',
        email,
        phone,
        emailVerifiedAt: new Date(),
        passwordHash: await passwordService.hash(PASSWORD),
        referralCode: `CWT${unique()}`,
      },
    });

    const prover = await proveByCode(phone);

    expect(prover.status).toBe(200);
    expect(prover.body.data.customer.id).not.toBe(original.id);
    expect(prover.body.data).toMatchObject({ isNewAccount: true, claimed: false });
    expect(prover.body.data.customer).toMatchObject({ phone, phoneVerified: true });

    // The owner of the proven email keeps the account and its password, minus the stray phone.
    const kept = await prisma.customer.findUniqueOrThrow({ where: { id: original.id } });
    expect(kept).toMatchObject({ email, phone: null });
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ identifier: email, password: PASSWORD });
    expect(login.status).toBe(200);
  });

  /** The reset link `forgot-password` mails to `email`, as its owner reads it. */
  async function resetLinkFor(email: string): Promise<string> {
    const mailed = vi.spyOn(mailer, 'send');
    const asked = await request(app).post('/api/v1/auth/forgot-password').send({ email });
    expect(asked.status).toBe(200);
    const link = mailed.mock.calls
      .map(([message]) => message)
      .find((m) => m.to === email)?.devToken;
    mailed.mockRestore();
    expect(link).toEqual(expect.any(String));
    return link!;
  }

  const resetWith = (token: string, newPassword: string) =>
    request(app).post('/api/v1/auth/reset-password').send({ token, newPassword });
  const signIn = (identifier: string, password: string) =>
    request(app).post('/api/v1/auth/login').send({ identifier, password });

  it('spends the squatter’s reset link when the phone’s owner claims the account (A-212 class)', async () => {
    const email = `squatter.${unique()}@example.com`;
    const phone = `9193${unique()}6`.slice(0, 12);
    await register({ email, phone });
    // The squatter asks for a reset link to the address they typed: it is theirs.
    const link = await resetLinkFor(email);

    const owner = await proveByCode(phone);
    expect(owner.status, JSON.stringify(owner.body)).toBe(200);
    expect(owner.body.data).toMatchObject({ claimed: true, customer: { email: null } });

    // The link sets no password on the account its address has left ...
    const reset = await resetWith(link, 'Squatter-Back-In-2027');
    expect(reset.status).toBe(400);
    expect(reset.body.error.code).toBe('RESET_TOKEN_INVALID');
    // ... so the squatter cannot sign in with the owner's number.
    expect((await signIn(phone, 'Squatter-Back-In-2027')).status).toBe(401);
  });

  it('spends the links of an address detached from an account with a proven number (A-212 class)', async () => {
    const phone = `9192${unique()}7`.slice(0, 12);
    const email = `stray.${unique()}@example.com`;
    const original = await prisma.customer.create({
      data: {
        name: 'Proven Number',
        email,
        phone,
        phoneVerifiedAt: new Date(),
        passwordHash: await passwordService.hash(PASSWORD),
        referralCode: `CWT${unique()}`,
      },
    });
    // A-246: no reset link goes to the unproven address; the number's holder may still ask for a
    // confirmation link to it (it is their profile's address, as far as they know).
    const mailed = vi.spyOn(mailer, 'send');
    expect((await request(app).post('/api/v1/auth/forgot-password').send({ email })).status).toBe(
      200,
    );
    const holder = await signIn(phone, PASSWORD);
    expect(holder.status, JSON.stringify(holder.body)).toBe(200);
    const sent = await request(app)
      .post('/api/v1/auth/email/send-verification')
      .set('Authorization', `Bearer ${holder.body.data.tokens.accessToken as string}`)
      .send({});
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const toStray = mailed.mock.calls.map(([message]) => message).filter((m) => m.to === email);
    mailed.mockRestore();
    expect(toStray.map((message) => message.subject)).toEqual([
      'Confirm your ClearWood email address',
    ]);
    const link = toStray[0]!.devToken!;

    // The address's owner proves it: it leaves the account, and they get one of their own.
    const prover = await proveByCode(email);
    expect(prover.status, JSON.stringify(prover.body)).toBe(200);
    expect(prover.body.data).toMatchObject({ isNewAccount: true, claimed: false });
    expect(prover.body.data.customer.id).not.toBe(original.id);

    const confirmed = await request(app).post('/api/v1/auth/email/verify').send({ token: link });
    expect(confirmed.status).toBe(400);
    expect(confirmed.body.error.code).toBe('VERIFY_TOKEN_INVALID');
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({
      email: null,
      emailVerifiedAt: null,
    });
    expect((await signIn(phone, PASSWORD)).status).toBe(200);
  });

  it('keeps a block that lands while a proven number signs in to a pending account (A-225)', async () => {
    const phone = `9191${unique()}8`.slice(0, 12);
    // A row from before sign-ups stopped waiting for verification: its number proven, pending.
    const pending = await prisma.customer.create({
      data: {
        name: 'Pending Holder',
        phone,
        phoneVerifiedAt: new Date(),
        status: 'PENDING_VERIFICATION',
        referralCode: `CWT${unique()}`,
      },
    });
    await clearChallenges(phone);
    const issued = await requestOtp(phone);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);

    // The proof reads the account after the code checks out; staff block it before it writes.
    const verify = otpService.verify.bind(otpService);
    let verified = false;
    vi.spyOn(otpService, 'verify').mockImplementation(async (destination, code, purpose, field) => {
      await verify(destination, code, purpose, field);
      verified = true;
    });
    const findByPhone = customerRepository.findByPhone.bind(customerRepository);
    let blocked = false;
    vi.spyOn(customerRepository, 'findByPhone').mockImplementation(async (value: string) => {
      const row = await findByPhone(value);
      if (verified && !blocked && value === phone) {
        blocked = true;
        await prisma.customer.update({ where: { id: pending.id }, data: { status: 'BLOCKED' } });
      }
      return row;
    });

    const proof = await request(app)
      .post('/api/v1/auth/otp/verify')
      .send({ destination: phone, code: issued.body.data.devCode, purpose: 'LOGIN' });
    vi.restoreAllMocks();

    expect(blocked).toBe(true);
    expect(proof.status).toBe(403);
    expect(proof.body.error.code).toBe('ACCOUNT_DISABLED');
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({
      status: 'BLOCKED',
    });
  });

  it('refuses to create an account without a password', async () => {
    const phone = `9196${unique()}3`.slice(0, 12);
    const email = `nopassword.${unique()}@example.com`;

    for (const body of [{ phone }, { email }]) {
      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({ name: 'No Password', ...body });

      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe('PASSWORD_REQUIRED');
      expect(response.body.error.details).toEqual({ field: 'password' });
      expect(clientOf(response).cookie).not.toContain('cw_cus_rt=');
    }
    expect(await prisma.customer.count({ where: { OR: [{ phone }, { email }] } })).toBe(0);
  });

  it('names the field of an email or a phone number another account holds (UX-58)', async () => {
    const holderEmail = `holder.${unique()}@example.com`;
    const holderPhone = `9194${unique()}5`.slice(0, 12);
    await register({ email: holderEmail, phone: holderPhone });

    const again = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Second Holder', email: holderEmail, password: PASSWORD });
    expect(again.status).toBe(409);
    expect(again.body.error.details).toEqual({ field: 'email' });

    const me = await register({ email: `mover.${unique()}@example.com` });
    const patch = (body: Record<string, unknown>) =>
      request(app)
        .patch('/api/v1/auth/me')
        .set('Cookie', me.cookie)
        .set('X-CSRF-Token', me.csrf)
        .send(body);

    const email = await patch({ email: holderEmail });
    expect(email.status).toBe(409);
    expect(email.body.error.details).toEqual({ field: 'email' });

    const phone = await patch({ phone: holderPhone });
    expect(phone.status).toBe(409);
    expect(phone.body.error.details).toEqual({ field: 'phone' });
  });

  it('stores a new email or phone on the profile only with a code sent to it', async () => {
    const email = `profile.${unique()}@example.com`;
    const me = await register({ email });
    const patch = (body: Record<string, unknown>) =>
      request(app)
        .patch('/api/v1/auth/me')
        .set('Cookie', me.cookie)
        .set('X-CSRF-Token', me.csrf)
        .send(body);

    // The profile form sends the stored email back with every save: that is not a change.
    const renamed = await patch({ name: 'Renamed Customer', email });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.customer).toMatchObject({ name: 'Renamed Customer', email });

    const newEmail = `moved.${unique()}@example.com`;
    const newPhone = `9195${unique()}4`.slice(0, 12);
    for (const [field, body] of [
      ['email', { email: newEmail }],
      ['phone', { phone: newPhone }],
    ] as const) {
      const refused = await patch(body);
      expect(refused.status).toBe(422);
      expect(refused.body.error).toMatchObject({
        code: 'CONTACT_VERIFICATION_REQUIRED',
        details: { field, purpose: 'CONTACT_CHANGE' },
      });
    }
    expect(await prisma.customer.count({ where: { email } })).toBe(1);

    await clearChallenges(newPhone);
    const code = (await requestOtp(newPhone, 'CONTACT_CHANGE')).body.data.devCode as string;

    // The code proves the number; it is not a way to sign in to anything.
    const asSignIn = await request(app)
      .post('/api/v1/auth/otp/verify')
      .send({ destination: newPhone, code, purpose: 'CONTACT_CHANGE' });
    expect(asSignIn.status).toBe(422);

    const wrong = await patch({ phone: newPhone, phoneCode: '000000' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('OTP_INVALID');
    // UX-58: the code that was wrong is the phone's, so the refusal sits under that field.
    expect(wrong.body.error.details).toMatchObject({ field: 'phoneCode' });

    const moved = await patch({ phone: newPhone, phoneCode: code });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data.customer).toMatchObject({ phone: newPhone, phoneVerified: true });
  });

  describe('when two proofs of one account arrive at once (A-212)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** Every request from a browser of its own: no client's code budget or throttle is shared. */
    let browser = 0;
    const nextBrowser = () => `203.0.113.${(browser += 1)}`;

    async function codeFor(destination: string): Promise<string> {
      const payload = destination.includes('@') ? { email: destination } : { phone: destination };
      const issued = await request(proxied)
        .post('/api/v1/auth/otp/request')
        .set('X-Forwarded-For', nextBrowser())
        .send({ ...payload, purpose: 'LOGIN' });
      expect(issued.status, JSON.stringify(issued.body)).toBe(200);
      return issued.body.data.devCode as string;
    }

    const proveWith = (destination: string, code: string) =>
      request(proxied)
        .post('/api/v1/auth/otp/verify')
        .set('X-Forwarded-For', nextBrowser())
        .send({ destination, code, purpose: 'LOGIN' })
        .then((response) => response);

    /**
     * Holds each prover once it has read the account its code proved, until both have: both
     * decide from the same unproven row before either writes, every time, not when timing allows.
     */
    function bothReadAfterTheirCodes(): void {
      const proven = new Set<string>();
      const verify = otpService.verify.bind(otpService);
      vi.spyOn(otpService, 'verify').mockImplementation(
        async (destination, code, purpose, field) => {
          await verify(destination, code, purpose, field);
          proven.add(destination);
        },
      );

      let arrived = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      // Never hang the suite: a prover that fails before its read lets the other go.
      setTimeout(() => release(), 15_000).unref();

      for (const method of ['findByEmail', 'findByPhone'] as const) {
        const read = customerRepository[method].bind(customerRepository);
        vi.spyOn(customerRepository, method).mockImplementation(async (value: string) => {
          const row = await read(value);
          if (proven.delete(value)) {
            arrived += 1;
            if (arrived === 2) release();
            await gate;
          }
          return row;
        });
      }
    }

    it('lets exactly one claim it; the other prover gets an account of their own', async () => {
      const email = `contested.${unique()}@example.com`;
      const phone = `9193${unique()}6`.slice(0, 12);
      const registered = await request(app)
        .post('/api/v1/auth/register')
        .send({ name: 'Registrant', email, phone, password: PASSWORD });
      expect(registered.status, JSON.stringify(registered.body)).toBe(201);
      const registrant = clientOf(registered);
      const accountId = registered.body.data.customer.id as string;

      const emailCode = await codeFor(email);
      const phoneCode = await codeFor(phone);
      bothReadAfterTheirCodes();

      const proofs = await Promise.all([proveWith(email, emailCode), proveWith(phone, phoneCode)]);

      for (const proof of proofs) expect(proof.status, JSON.stringify(proof.body)).toBe(200);
      const claims = proofs.filter((proof) => proof.body.data.claimed === true);
      expect(claims).toHaveLength(1);
      const winner = claims[0]!;
      const loser = proofs.find((proof) => proof !== winner)!;
      expect(winner.body.data.customer.id).toBe(accountId);
      expect(loser.body.data).toMatchObject({ isNewAccount: true, claimed: false });
      expect(loser.body.data.customer.id).not.toBe(accountId);

      // The account keeps the winner's identifier, proven, and nothing else; the loser's identifier
      // is on the loser's own account, proven.
      const wonByEmail = winner === proofs[0];
      const account = await prisma.customer.findUniqueOrThrow({ where: { id: accountId } });
      expect(account).toMatchObject(
        wonByEmail ? { email, phone: null, phoneVerifiedAt: null } : { phone, email: null },
      );
      expect(wonByEmail ? account.emailVerifiedAt : account.phoneVerifiedAt).not.toBeNull();
      expect(account.passwordHash).toBeNull();
      expect(loser.body.data.customer).toMatchObject(
        wonByEmail ? { phone, phoneVerified: true } : { email, emailVerified: true },
      );

      // No session of the loser (nor the registrant's) can read the account; the winner's can.
      const loserSession = clientOf(loser);
      const me = await request(app).get('/api/v1/auth/me').set('Cookie', loserSession.cookie);
      expect(me.status).toBe(200);
      expect(me.body.data.customer.id).toBe(loser.body.data.customer.id);
      const renewed = await refresh(loserSession);
      expect(renewed.status, JSON.stringify(renewed.body)).toBe(200);
      expect(renewed.body.data.customer.id).toBe(loser.body.data.customer.id);
      expect((await refresh(registrant)).status).toBe(401);

      const live = await prisma.refreshToken.findMany({
        where: { principalType: 'CUSTOMER', principalId: accountId, revokedAt: null },
        select: { familyId: true },
        distinct: ['familyId'],
      });
      expect(live).toHaveLength(1);
      const kept = await refresh(clientOf(winner));
      expect(kept.status, JSON.stringify(kept.body)).toBe(200);
      expect(kept.body.data.customer.id).toBe(accountId);
    });

    it('answers 409 WRITE_CONFLICT, having written nothing, when the account changes under every reading', async () => {
      const email = `restless.${unique()}@example.com`;
      const registered = await request(app)
        .post('/api/v1/auth/register')
        .send({ name: 'Registrant', email, password: PASSWORD });
      expect(registered.status, JSON.stringify(registered.body)).toBe(201);
      const accountId = registered.body.data.customer.id as string;
      const code = await codeFor(email);
      // Another write lands before every claim this proof makes.
      const claim = vi.spyOn(customerRepository, 'claimUnproven').mockResolvedValue(null);

      const proof = await proveWith(email, code);

      expect(proof.status, JSON.stringify(proof.body)).toBe(409);
      expect(proof.body.error.code).toBe('WRITE_CONFLICT');
      expect(claim).toHaveBeenCalledTimes(3);
      const account = await prisma.customer.findUniqueOrThrow({ where: { id: accountId } });
      expect(account).toMatchObject({ email, emailVerifiedAt: null });
      expect(account.passwordHash).not.toBeNull();
      expect(await prisma.customer.count({ where: { email } })).toBe(1);
    });

    /** Holds the prover once it has read the account its code proved, until `go` is called. */
    function holdAfterTheirRead(phone: string): { reached: Promise<void>; go: () => void } {
      let proven = false;
      const verify = otpService.verify.bind(otpService);
      vi.spyOn(otpService, 'verify').mockImplementation(
        async (destination, code, purpose, field) => {
          await verify(destination, code, purpose, field);
          if (destination === phone && purpose === 'LOGIN') proven = true;
        },
      );

      let arrived!: () => void;
      const reached = new Promise<void>((resolve) => (arrived = resolve));
      let go!: () => void;
      const gate = new Promise<void>((resolve) => (go = resolve));
      const read = customerRepository.findByPhone.bind(customerRepository);
      vi.spyOn(customerRepository, 'findByPhone').mockImplementation(async (value: string) => {
        const row = await read(value);
        if (proven && value === phone) {
          proven = false;
          arrived();
          await gate;
        }
        return row;
      });
      return { reached, go };
    }

    it('takes a stray number off an account only while it is still there, unproven (A-212 sibling)', async () => {
      const email = `holder.${unique()}@example.com`;
      const phone = `9192${unique()}7`.slice(0, 12);
      const newPhone = `9191${unique()}8`.slice(0, 12);
      const holder = await prisma.customer.create({
        data: {
          name: 'Proven Holder',
          email,
          phone,
          emailVerifiedAt: new Date(),
          passwordHash: await passwordService.hash(PASSWORD),
          referralCode: `CWT${unique()}`,
        },
      });
      const signedIn = await request(app)
        .post('/api/v1/auth/login')
        .send({ identifier: email, password: PASSWORD });
      expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
      const session = clientOf(signedIn);

      const proverCode = await codeFor(phone);
      const changing = await request(proxied)
        .post('/api/v1/auth/otp/request')
        .set('X-Forwarded-For', nextBrowser())
        .send({ phone: newPhone, purpose: 'CONTACT_CHANGE' });
      expect(changing.status, JSON.stringify(changing.body)).toBe(200);
      const { reached, go } = holdAfterTheirRead(phone);

      // The stranger proves the holder's stray number; while that proof decides, the holder
      // moves the account to a new number, proven by its own code.
      const proof = proveWith(phone, proverCode);
      await reached;
      const moved = await request(app)
        .patch('/api/v1/auth/me')
        .set('Cookie', session.cookie)
        .set('X-CSRF-Token', session.csrf)
        .send({ phone: newPhone, phoneCode: changing.body.data.devCode });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      go();
      const proven = await proof;

      expect(proven.status, JSON.stringify(proven.body)).toBe(200);
      expect(proven.body.data).toMatchObject({
        isNewAccount: true,
        claimed: false,
        customer: { phone, phoneVerified: true },
      });
      expect(proven.body.data.customer.id).not.toBe(holder.id);
      // The holder's new, proven number is not taken away with the stray one.
      const kept = await prisma.customer.findUniqueOrThrow({ where: { id: holder.id } });
      expect(kept).toMatchObject({ email, phone: newPhone });
      expect(kept.phoneVerifiedAt).not.toBeNull();
    });
  });
});

describe('referral codes (A-182)', () => {
  let realRandomBytes: typeof randomBytes;

  beforeAll(async () => {
    ({ randomBytes: realRandomBytes } = await vi.importActual<typeof cryptoModule>('node:crypto'));
  });

  afterEach(() => {
    vi.mocked(randomBytes).mockImplementation(realRandomBytes);
  });

  /** The next referral draws - 8 random bytes each - get these, in turn; nothing else changes. */
  function referralDraws(...drawn: string[]): void {
    const buffers = drawn.map((hex) => Buffer.from(hex, 'hex'));
    vi.mocked(randomBytes).mockImplementation(((size: number, ...rest: unknown[]) => {
      if (size === 8 && rest.length === 0 && buffers.length > 0) return buffers.shift();
      return (realRandomBytes as (...args: unknown[]) => unknown)(size, ...rest);
    }) as typeof randomBytes);
  }

  /** Another account already holds the code `hex` spells. */
  async function heldBy(hex: string): Promise<void> {
    await prisma.customer.create({
      data: {
        name: 'Referral Holder',
        email: `referral.holder.${hex}@example.com`,
        status: 'ACTIVE',
        referralCode: `CW${hex.toUpperCase()}`,
      },
    });
  }

  it('gives a registration 64 random bits, drawn again when another account holds them', async () => {
    await heldBy('a1b2c3d4e5f60718');
    referralDraws('a1b2c3d4e5f60718', '0f1e2d3c4b5a6978');

    const created = await request(app).post('/api/v1/auth/register').send({
      name: 'Referral Newcomer',
      email: 'referral.register@example.com',
      password: 'Boucle-Linen-2026',
    });

    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.customer.referralCode).toBe('CW0F1E2D3C4B5A6978');
  });

  it('does the same for an account a one-time code creates', async () => {
    const destination = '919820000177';
    await clearChallenges(destination);
    await prisma.customer.deleteMany({ where: { phone: destination } });
    await heldBy('1122334455667788');
    referralDraws('1122334455667788', '99aabbccddeeff00');

    const issued = await requestOtp(destination);
    const verified = await request(app).post('/api/v1/auth/otp/verify').send({
      destination,
      code: issued.body.data.devCode,
      purpose: 'LOGIN',
      name: 'Referral By Code',
    });

    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.data.isNewAccount).toBe(true);
    expect(verified.body.data.customer.referralCode).toBe('CW99AABBCCDDEEFF00');
  });
});
