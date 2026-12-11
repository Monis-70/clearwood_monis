import { randomBytes, randomInt, randomUUID } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { SessionDto } from '@shared/types/auth';
import type { CartMergeReportDto } from '@shared/types/cart';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { mailer } from '../src/container';
import type { MailDriver, MailMessage } from '../src/drivers/mail/mail.driver';
import { auditService } from '../src/modules/auth/audit.service';
import { otpService } from '../src/modules/auth/otp.service';
import { passwordService } from '../src/modules/auth/password.service';
import { tokenService } from '../src/modules/auth/token.service';
import { cartMergeService } from '../src/modules/cart/cartMerge.service';
import { customerRepository } from '../src/repositories/customer.repository';
import { verificationTokenRepository } from '../src/repositories/otpChallenge.repository';
import { refreshTokenRepository } from '../src/repositories/refreshToken.repository';

import { placeAndPayOrder } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * The storefront account after sign-in: signing out, refreshing a blocked account, changing and
 * resetting the password, confirming the email address. Everything goes through the API the way
 * the storefront calls it; mail is read from the log driver's `send` (MAIL_DRIVER=log).
 *
 * Deliberately not asserted, because open AUDIT findings call that behaviour wrong:
 *  - A-061: access tokens issued before a sign-out or password change are not revoked;
 *  - A-149: refusing a reset or confirmation token answers 400 rather than R2's 422, and
 *    ACCOUNT_DISABLED has two statuses, so those refusals pin the code and a 4xx only;
 *  - A-062 (an OTP-only account sets a first password with no proof) and A-020 (lockout) are not
 *    exercised; A-019's change-password limit is proven in `rate-limit-credentials.test.ts`.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Walnut-Dovetail-2026';
const NEW_PASSWORD = 'Sheesham-Mortise-2027';
const AUTH_COOKIES = ['cw_cus_at', 'cw_cus_rt', 'cw_cus_csrf'];
const RESET_MAIL = /reset your clearwood password/i;
const CONFIRM_MAIL = /confirm your clearwood email address/i;
const WAIT = { timeout: 10_000, interval: 25 };

interface Session {
  customerId: string;
  email: string;
  cookie: string;
  csrf: string;
  accessToken: string;
  refreshToken: string;
}

const uniqueEmail = (tag: string): string => `${tag}.${randomUUID()}@example.com`;
const uniquePhone = (): string => `91${randomInt(6_000_000_000, 10_000_000_000)}`;

function setCookies(response: request.Response): string[] {
  return (response.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
}

function cookieValue(response: request.Response, name: string): string {
  const cookie = setCookies(response).find((value) => value.startsWith(`${name}=`));
  return cookie?.split(';')[0]?.slice(name.length + 1) ?? '';
}

/** Names of the cookies a response tells the browser to delete. */
function clearedCookies(response: request.Response): string[] {
  return setCookies(response)
    .filter((cookie) => /^[^=]+=;/.test(cookie) && cookie.includes('Expires=Thu, 01 Jan 1970'))
    .map((cookie) => cookie.split('=')[0]!);
}

function sessionOf(response: request.Response, email: string): Session {
  return {
    customerId: response.body.data.customer.id as string,
    email,
    cookie: setCookies(response)
      .map((cookie) => cookie.split(';')[0])
      .join('; '),
    csrf: cookieValue(response, 'cw_cus_csrf'),
    accessToken: response.body.data.tokens.accessToken as string,
    refreshToken: cookieValue(response, 'cw_cus_rt'),
  };
}

async function register(email = uniqueEmail('account')): Promise<Session> {
  const response = await request(app)
    .post(`${API}/auth/register`)
    .send({ name: 'Account Holder', email, password: PASSWORD });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  // BC-43 - an account made with a password says so.
  expect(response.body.data.customer.hasPassword).toBe(true);
  return sessionOf(response, email);
}

const login = (identifier: string, password: string) =>
  request(app).post(`${API}/auth/login`).send({ identifier, password });

async function signIn(email: string): Promise<Session> {
  const response = await login(email, PASSWORD);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return sessionOf(response, email);
}

/** A cookie-authenticated write as the storefront sends it: the cookies plus the CSRF echo. */
const asBrowser = (session: Session, path: string): request.Test =>
  request(app)
    .post(`${API}${path}`)
    .set('Cookie', session.cookie)
    .set('X-CSRF-Token', session.csrf);

const refresh = (session: Session) =>
  request(app).post(`${API}/auth/refresh`).set('Cookie', session.cookie).send({});

const forgotPassword = (email: string) =>
  request(app).post(`${API}/auth/forgot-password`).send({ email });

const resetPassword = (token: string, newPassword: string) =>
  request(app).post(`${API}/auth/reset-password`).send({ token, newPassword });

const confirmEmail = (token: string) =>
  request(app).post(`${API}/auth/email/verify`).send({ token });

/** A refusal in the R3 envelope; where A-149 leaves the status open only its class is pinned. */
function expectRefused(response: request.Response, code: string): void {
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(response.status).toBeLessThan(500);
  expect(response.body).toMatchObject({ success: false, error: { code } });
  expect(response.body.error.traceId).toEqual(expect.any(String));
}

/**
 * Holds each of two requests once it has hashed its new password - by then it has read everything
 * it decides from - until both have: they race on the same reading every time, not when timing
 * allows.
 */
function bothHashFirst(): void {
  const hash = passwordService.hash.bind(passwordService);
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  vi.spyOn(passwordService, 'hash').mockImplementation(async (password: string) => {
    const hashed = await hash(password);
    if (arrived < 2) {
      arrived += 1;
      if (arrived === 2) release();
      await gate;
    }
    return hashed;
  });
}

let outbox: MockInstance<MailDriver['send']>;

beforeEach(() => {
  outbox = vi.spyOn(mailer, 'send');
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mailsTo(address: string, subject: RegExp): MailMessage[] {
  return outbox.mock.calls
    .map(([message]) => message)
    .filter((message) => message.to === address && subject.test(message.subject));
}

/** Tokens mailed so far, oldest first; each is the mail's last line, as a customer copies it. */
async function mailedTokens(address: string, subject: RegExp, count = 1): Promise<string[]> {
  const messages = await vi.waitFor(() => {
    const found = mailsTo(address, subject);
    expect(found).toHaveLength(count);
    return found;
  }, WAIT);

  const tokens = messages.map((message) => message.text?.trim().split('\n').at(-1) ?? '');
  for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return tokens;
}

async function mailedToken(address: string, subject: RegExp): Promise<string> {
  const [token] = await mailedTokens(address, subject);
  return token!;
}

/** A one-time code sent to `destination`, as its holder reads it. */
async function codeFor(destination: string, purpose: 'LOGIN' | 'CONTACT_CHANGE'): Promise<string> {
  const payload = destination.includes('@') ? { email: destination } : { phone: destination };
  const issued = await request(app)
    .post(`${API}/auth/otp/request`)
    .send({ ...payload, purpose });
  expect(issued.status, JSON.stringify(issued.body)).toBe(200);
  return issued.body.data.devCode as string;
}

/** Registered with an email, a number and a password: nothing on the account is proven. */
async function registerWithPhone(): Promise<Session & { phone: string }> {
  const email = uniqueEmail('unproven');
  const phone = uniquePhone();
  const response = await request(app)
    .post(`${API}/auth/register`)
    .send({ name: 'Two Ways In', email, phone, password: PASSWORD });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  expect(response.body.data.customer).toMatchObject({
    emailVerified: false,
    phoneVerified: false,
  });
  return { ...sessionOf(response, email), phone };
}

/** The signed-in holder stores a new number with the code sent to it: the number is proven. */
async function proveNewPhone(session: Session): Promise<string> {
  const phone = uniquePhone();
  const saved = await request(app)
    .patch(`${API}/auth/me`)
    .set('Authorization', `Bearer ${session.accessToken}`)
    .send({ phone, phoneCode: await codeFor(phone, 'CONTACT_CHANGE') });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.data.customer).toMatchObject({ phone, phoneVerified: true });
  return phone;
}

/**
 * The holder confirms their address with the link mailed to it, from their own signed-in browser
 * (A-246 sibling: an account whose number is proven needs that session).
 */
async function confirmOwnEmail(session: Session): Promise<void> {
  expect((await asBrowser(session, '/auth/email/send-verification').send({})).status).toBe(200);
  const token = await mailedToken(session.email, CONFIRM_MAIL);
  const confirmed = await asBrowser(session, '/auth/email/verify').send({ token });
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  expect(confirmed.body.data.customer.emailVerified).toBe(true);
}

const accountOf = (id: string) => prisma.customer.findUniqueOrThrow({ where: { id } });

/* -------------------------------------------------------------- signing out */

describe('signing out (POST /auth/logout)', () => {
  it('ends a cookie session: clears the auth cookies, revokes the refresh family and audits it', async () => {
    const session = await register();

    const response = await asBrowser(session, '/auth/logout').send({});

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, data: { loggedOut: true }, meta: null });
    expect(clearedCookies(response)).toEqual(expect.arrayContaining(AUTH_COOKIES));

    const after = await refresh(session);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('TOKEN_INVALID');

    const tokens = await prisma.refreshToken.findMany({
      where: { principalId: session.customerId },
    });
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every((token) => token.revokedAt !== null)).toBe(true);

    await vi.waitFor(async () => {
      expect(
        await prisma.auditLog.count({ where: { action: 'LOGOUT', entityId: session.customerId } }),
      ).toBe(1);
    }, WAIT);
  });

  it('refuses a cookie sign-out without the CSRF echo, and the session lives on', async () => {
    const session = await register();

    const forged = await request(app)
      .post(`${API}/auth/logout`)
      .set('Cookie', session.cookie)
      .send({});

    expect(forged.status).toBe(403);
    expect(forged.body.error.code).toBe('CSRF_TOKEN_INVALID');
    expect(clearedCookies(forged)).toEqual([]);
    expect((await refresh(session)).status).toBe(200);
  });

  it('signs a Bearer session out by its session id when no refresh cookie is sent', async () => {
    const session = await register();

    const response = await request(app)
      .post(`${API}/auth/logout`)
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ loggedOut: true });

    // That session's refresh token no longer rotates (the body field is allowed outside production).
    const after = await request(app)
      .post(`${API}/auth/refresh`)
      .send({ refreshToken: session.refreshToken });
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('TOKEN_INVALID');
  });

  it('lets a browser with nothing left to revoke clear its cookies anyway', async () => {
    const response = await request(app).post(`${API}/auth/logout`).send({});

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, data: { loggedOut: true }, meta: null });
    expect(clearedCookies(response)).toEqual(expect.arrayContaining(AUTH_COOKIES));
  });
});

/* ------------------------------------------------------------------ refresh */

describe('refreshing a blocked account (POST /auth/refresh)', () => {
  it('refuses with ACCOUNT_DISABLED, clears the cookies and leaves no live token behind', async () => {
    const session = await register();
    // No admin route changes a customer's status yet, so the block goes straight to this file's database.
    await prisma.customer.update({
      where: { id: session.customerId },
      data: { status: 'BLOCKED' },
    });

    const response = await refresh(session);

    expectRefused(response, 'ACCOUNT_DISABLED');
    expect(clearedCookies(response)).toEqual(expect.arrayContaining(AUTH_COOKIES));
    expect(cookieValue(response, 'cw_cus_rt')).toBe('');

    // Every token of the family, including one the rotation may already have issued, is dead.
    const tokens = await prisma.refreshToken.findMany({
      where: { principalId: session.customerId },
    });
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every((token) => token.revokedAt !== null)).toBe(true);
  });
});

/* -------------------------------------------------------------- my sessions */

describe('my sessions (BC-27)', () => {
  /** The session an access token belongs to: its `sid`, the refresh-token family. */
  const familyOf = (session: Session): string =>
    (
      JSON.parse(Buffer.from(session.accessToken.split('.')[1]!, 'base64url').toString()) as {
        sid: string;
      }
    ).sid;

  const sessions = (session: Session, query = '') =>
    request(app).get(`${API}/auth/sessions${query}`).set('Cookie', session.cookie);

  const end = (session: Session, id: string) =>
    request(app)
      .delete(`${API}/auth/sessions/${id}`)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrf);

  it('lists where the customer is signed in, this one flagged, paginated and sorted', async () => {
    // Every key the shared type declares: the compiler keeps this list equal to the type.
    const declared = {
      id: true,
      familyId: true,
      deviceLabel: true,
      ip: true,
      userAgent: true,
      createdAt: true,
      expiresAt: true,
      lastUsedAt: true,
      isCurrent: true,
    } satisfies Record<keyof SessionDto, true>;

    expect((await request(app).get(`${API}/auth/sessions`)).status).toBe(401);

    const first = await register();
    const second = await signIn(first.email);

    const listed = await sessions(first);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const rows = listed.body.data as SessionDto[];
    expect(rows.map((row) => row.id).sort()).toEqual([familyOf(first), familyOf(second)].sort());
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(Object.keys(declared).sort());
    expect(rows.filter((row) => row.isCurrent).map((row) => row.id)).toEqual([familyOf(first)]);
    expect(listed.body.meta).toMatchObject({ page: 1, total: 2, totalPages: 1, hasNext: false });

    const paged = await sessions(first, '?limit=1');
    expect(paged.body.data).toHaveLength(1);
    expect(paged.body.meta).toMatchObject({ total: 2, totalPages: 2, hasNext: true });

    // createdAt is the sign-in: a renewal moves lastUsedAt and leaves createdAt alone.
    const before = rows.find((row) => row.id === familyOf(second))!;
    expect(before.lastUsedAt).toBeNull();
    expect((await refresh(second)).status).toBe(200);
    const after = ((await sessions(first)).body.data as SessionDto[]).find(
      (row) => row.id === familyOf(second),
    )!;
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.lastUsedAt).toEqual(expect.any(String));

    // Newest renewal first by default; by sign-in, oldest first, on request.
    expect(((await sessions(first)).body.data as SessionDto[])[0]!.id).toBe(familyOf(second));
    const bySignIn = (await sessions(first, '?sort=createdAt&order=asc')).body.data as SessionDto[];
    expect(bySignIn.map((row) => row.id)).toEqual([familyOf(first), familyOf(second)]);
  });

  it('signs every other device out, counting sessions, and keeps this one', async () => {
    const kept = await register();
    const phone = await signIn(kept.email);
    const laptop = await signIn(kept.email);
    // A renewed session has two live tokens: it still counts once.
    const renewed = await refresh(laptop);
    expect(renewed.status).toBe(200);

    const ended = await asBrowser(kept, '/auth/sessions/revoke-others').send({});
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.data).toEqual({ sessionsRevoked: 2 });

    expectRefused(await refresh(phone), 'TOKEN_INVALID');
    const laptopNow = { ...laptop, cookie: sessionOf(renewed, laptop.email).cookie };
    expectRefused(await refresh(laptopNow), 'TOKEN_INVALID');

    const left = (await sessions(kept)).body.data as SessionDto[];
    expect(left.map((row) => [row.id, row.isCurrent])).toEqual([[familyOf(kept), true]]);
    expect((await refresh(kept)).status).toBe(200);

    await vi.waitFor(async () => {
      const audit = await prisma.auditLog.findMany({
        where: { action: 'SESSION_REVOKED', entityId: kept.customerId },
      });
      expect(audit.map((row) => row.meta)).toEqual([
        expect.stringContaining('"sessionsRevoked":2'),
      ]);
    }, WAIT);
  });

  it('signs one device out; somebody else\u2019s session is 404, and ending this one clears it', async () => {
    const owner = await register();
    const other = await signIn(owner.email);
    const stranger = await register();

    const foreign = await end(owner, familyOf(stranger));
    expectRefused(foreign, 'NOT_FOUND');
    expect(foreign.status).toBe(404);
    expect((await refresh(stranger)).status).toBe(200);

    // A cookie caller must echo the CSRF token.
    const forged = await request(app)
      .delete(`${API}/auth/sessions/${familyOf(other)}`)
      .set('Cookie', owner.cookie);
    expect(forged.status).toBe(403);

    const ended = await end(owner, familyOf(other));
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.data).toEqual({ revoked: true });
    expectRefused(await refresh(other), 'TOKEN_INVALID');

    const own = await end(owner, familyOf(owner));
    expect(own.status).toBe(200);
    expect(clearedCookies(own)).toEqual(expect.arrayContaining(AUTH_COOKIES));
    expectRefused(await refresh(owner), 'TOKEN_INVALID');
  });
});

/* ---------------------------------------------------------- closing an account */

describe('closing my account (BC-29)', () => {
  const close = (session: Session, body: Record<string, unknown>) =>
    asBrowser(session, '/auth/me/close').send(body);

  it('erases the person, keeps the orders as they were, and frees the email', async () => {
    const holder = await register();
    const otherDevice = await signIn(holder.email);
    const id = holder.customerId;

    // What the account holds: an address, a wishlist, a recently viewed piece, a cart and an order.
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'nilgiri-rocking-chair' },
      include: { variants: { where: { deletedAt: null }, take: 1 } },
    });
    await prisma.address.create({
      data: {
        customerId: id,
        fullName: 'Asha Rao',
        phone: '919845012345',
        line1: '12 Lavelle Road',
        city: 'Bengaluru',
        state: 'Karnataka',
        stateCode: 'KA',
        pincode: '560001',
      },
    });
    await prisma.wishlist.create({ data: { customerId: id, name: 'Saved', isDefault: true } });
    await prisma.recentlyViewed.create({ data: { customerId: id, productId: product.id } });
    const carted = await asBrowser(holder, '/cart/items').send({
      productId: product.id,
      variantId: product.variants[0]?.id ?? null,
      qty: 1,
    });
    expect(carted.status, JSON.stringify(carted.body)).toBe(201);
    await setStockForProduct('nilgiri-rocking-chair', 50);
    const order = await placeAndPayOrder({ qty: 1 });
    await prisma.order.update({ where: { id: order.orderId }, data: { customerId: id } });
    const orderBefore = await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } });
    const orderAddressesBefore = await prisma.orderAddress.findMany({
      where: { orderId: order.orderId },
    });
    expect(orderAddressesBefore.length).toBeGreaterThan(0);

    // Refused anonymously, without CSRF, without the typed words and with a wrong password.
    const body = { confirm: 'CLOSE MY ACCOUNT', password: PASSWORD };
    expect((await request(app).post(`${API}/auth/me/close`).send(body)).status).toBe(401);
    expect(
      (await request(app).post(`${API}/auth/me/close`).set('Cookie', holder.cookie).send(body))
        .status,
    ).toBe(403);
    expect((await close(holder, { ...body, confirm: 'close it' })).status).toBe(422);
    const wrongPassword = await close(holder, { ...body, password: 'Wrong-Password-2026' });
    expectRefused(wrongPassword, 'INVALID_CREDENTIALS');
    expect(wrongPassword.body.error.details).toEqual({ field: 'password' });
    expect((await prisma.customer.findUniqueOrThrow({ where: { id } })).email).toBe(holder.email);

    const closed = await close(holder, { ...body, confirm: ' close my account ' });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.data).toEqual({ closed: true });
    expect(clearedCookies(closed)).toEqual(expect.arrayContaining(AUTH_COOKIES));

    // The person is gone ...
    const row = await prisma.customer.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      email: null,
      phone: null,
      name: null,
      passwordHash: null,
      status: 'CLOSED',
      referralCode: null,
    });
    expect(row.deletedAt).not.toBeNull();
    expect(await prisma.address.count({ where: { customerId: id } })).toBe(0);
    expect(await prisma.wishlist.count({ where: { customerId: id } })).toBe(0);
    expect(await prisma.recentlyViewed.count({ where: { customerId: id } })).toBe(0);
    expect(await prisma.cart.count({ where: { customerId: id } })).toBe(0);
    expect(
      await prisma.cart.findUniqueOrThrow({ where: { id: carted.body.data.id as string } }),
    ).toMatchObject({ customerId: null, status: 'ABANDONED', activeOwnerKey: null });

    // ... every session and token with it ...
    expectRefused(await refresh(otherDevice), 'TOKEN_INVALID');
    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${holder.accessToken}`);
    expect(me.status).toBe(401);
    expectRefused(await login(holder.email, PASSWORD), 'INVALID_CREDENTIALS');

    // ... while the statutory record stays exactly as it was.
    expect(await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).toEqual(
      orderBefore,
    );
    expect(await prisma.orderAddress.findMany({ where: { orderId: order.orderId } })).toEqual(
      orderAddressesBefore,
    );

    // One audit row, written with the closure, carrying no contact detail.
    const audit = await prisma.auditLog.findMany({
      where: { entity: 'Customer', entityId: id, action: 'DELETE' },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorEmail: null, actorName: null, severity: 'CRITICAL' });
    expect(audit[0]!.meta).toContain('"scope":"ACCOUNT_CLOSED"');
    expect(audit[0]!.meta).toContain('"addressesRemoved":1');
    expect(audit[0]!.meta).not.toContain(holder.email);

    // The email is free for a new account.
    const again = await request(app)
      .post(`${API}/auth/register`)
      .send({ name: 'New Holder', email: holder.email, password: PASSWORD });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.data.customer.id).not.toBe(id);
  });

  it('changes nothing when any part of it fails: the closure is one transaction', async () => {
    const holder = await register();
    const id = holder.customerId;
    await prisma.address.create({
      data: {
        customerId: id,
        fullName: 'Kept Intact',
        phone: '919845054321',
        line1: '3 MG Road',
        city: 'Bengaluru',
        state: 'Karnataka',
        stateCode: 'KA',
        pincode: '560001',
      },
    });

    // The last statement of the transaction, the audit row, cannot be stored.
    const unstorable = vi
      .spyOn(auditService, 'rowFromRequest')
      .mockReturnValueOnce({ action: 'DELETE' } as never);

    const response = await close(holder, { confirm: 'CLOSE MY ACCOUNT', password: PASSWORD });
    expect(unstorable).toHaveBeenCalledOnce();
    // Refused (the stored-row error maps to a 4xx/5xx), and every earlier statement rolled back.
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body.success).toBe(false);

    expect(await prisma.customer.findUniqueOrThrow({ where: { id } })).toMatchObject({
      email: holder.email,
      status: 'ACTIVE',
      deletedAt: null,
    });
    expect(await prisma.address.count({ where: { customerId: id } })).toBe(1);
    expect((await refresh(holder)).status).toBe(200);
  });

  it('closes an account once when the closure arrives twice at once (S1, A-212 class)', async () => {
    const holder = await register();
    // Both requests have checked the password before either closes the account.
    const verify = passwordService.verify.bind(passwordService);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(passwordService, 'verify').mockImplementation(async (hash, plain) => {
      const right = await verify(hash, plain);
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return right;
    });

    const body = { confirm: 'CLOSE MY ACCOUNT', password: PASSWORD };
    const answers = await Promise.all([
      close(holder, body).then((response) => response),
      close(holder, body).then((response) => response),
    ]);

    // Both are told the account is closed; it was closed, and its history says so, once.
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(
      await prisma.auditLog.count({
        where: { entity: 'Customer', entityId: holder.customerId, action: 'DELETE' },
      }),
    ).toBe(1);
  });

  it('closes nothing when a block lands while the closure checks the password (S1, A-212 class)', async () => {
    const holder = await register();
    const verify = passwordService.verify.bind(passwordService);
    vi.spyOn(passwordService, 'verify').mockImplementation(async (hash, plain) => {
      const right = await verify(hash, plain);
      await prisma.customer.update({
        where: { id: holder.customerId },
        data: { status: 'BLOCKED', statusReason: 'Chargeback under review' },
      });
      return right;
    });

    const closed = await close(holder, { confirm: 'CLOSE MY ACCOUNT', password: PASSWORD });
    expectRefused(closed, 'ACCOUNT_DISABLED');
    // The block stands, and nothing was erased: staff still see whose account it is.
    expect(
      await prisma.customer.findUniqueOrThrow({ where: { id: holder.customerId } }),
    ).toMatchObject({ status: 'BLOCKED', email: holder.email, deletedAt: null });
  });

  it('signs nobody in to an account closed while the password was being checked (A-212 class)', async () => {
    const holder = await register();
    // The sign-in has read the account and checked the password; the account closes before the
    // sign-in is recorded.
    const verify = passwordService.verify.bind(passwordService);
    let closedOnce = false;
    vi.spyOn(passwordService, 'verify').mockImplementation(async (hash, plain) => {
      const right = await verify(hash, plain);
      if (!closedOnce) {
        closedOnce = true;
        const closed = await close(holder, { confirm: 'CLOSE MY ACCOUNT', password: PASSWORD });
        expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      }
      return right;
    });

    const signedIn = await login(holder.email, PASSWORD);
    expect(closedOnce).toBe(true);
    expectRefused(signedIn, 'INVALID_CREDENTIALS');
    expect(
      await prisma.customer.findUniqueOrThrow({ where: { id: holder.customerId } }),
    ).toMatchObject({ status: 'CLOSED', lastLoginAt: null });
    // No session was opened for the closed account, and none holds its browser and address.
    expect(
      await prisma.refreshToken.count({
        where: { principalType: 'CUSTOMER', principalId: holder.customerId, revokedAt: null },
      }),
    ).toBe(0);
  });

  it('keeps the person erased when a profile change was being saved as the account closed (A-212 class)', async () => {
    const holder = await register();
    const newEmail = uniqueEmail('late');
    const issued = await request(app)
      .post(`${API}/auth/otp/request`)
      .send({ email: newEmail, purpose: 'CONTACT_CHANGE' });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);

    // The change has read the account and proven the new address; the account closes before it
    // writes.
    const verify = otpService.verify.bind(otpService);
    vi.spyOn(otpService, 'verify').mockImplementation(async (destination, code, purpose, field) => {
      await verify(destination, code, purpose, field);
      const closed = await asBrowser(holder, '/auth/me/close').send({
        confirm: 'CLOSE MY ACCOUNT',
        password: PASSWORD,
      });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    });
    const saved = await request(app)
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${holder.accessToken}`)
      .send({ name: 'Asha Rao', email: newEmail, emailCode: issued.body.data.devCode });

    expectRefused(saved, 'NOT_FOUND');
    expect(
      await prisma.customer.findUniqueOrThrow({ where: { id: holder.customerId } }),
    ).toMatchObject({ status: 'CLOSED', name: null, email: null, emailVerifiedAt: null });
    expect(await prisma.customer.count({ where: { email: newEmail } })).toBe(0);
  });

  it('closes an account without a password with a fresh code sent to its own number', async () => {
    const phone = uniquePhone();
    const issued = await request(app)
      .post(`${API}/auth/otp/request`)
      .send({ phone, purpose: 'LOGIN' });
    const signedUp = await request(app).post(`${API}/auth/otp/verify`).send({
      destination: phone,
      code: issued.body.data.devCode,
      purpose: 'LOGIN',
      name: 'Code Only',
    });
    expect(signedUp.status, JSON.stringify(signedUp.body)).toBe(200);
    // BC-43 - the storefront offers "Set a password" and closes it by a code, not a password.
    expect(signedUp.body.data.customer.hasPassword).toBe(false);
    const holder = sessionOf(signedUp, phone);

    // There is no password to give.
    expect(
      (await close(holder, { confirm: 'CLOSE MY ACCOUNT', password: 'Anything-2026-x' })).status,
    ).toBe(422);

    const closing = await request(app)
      .post(`${API}/auth/otp/request`)
      .send({ phone, purpose: 'ACCOUNT_CLOSE' });
    expect(closing.status, JSON.stringify(closing.body)).toBe(200);
    const code = closing.body.data.devCode as string;
    const destination = closing.body.data.destination as string;

    // The code never signs anybody in, and it only closes the account it was sent to.
    expectRefused(
      await request(app)
        .post(`${API}/auth/otp/verify`)
        .send({ destination, code, purpose: 'ACCOUNT_CLOSE' }),
      'VALIDATION_ERROR',
    );
    expect(
      (await close(holder, { confirm: 'CLOSE MY ACCOUNT', destination: uniquePhone(), code }))
        .status,
    ).toBe(422);

    const closed = await close(holder, { confirm: 'CLOSE MY ACCOUNT', destination, code });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);

    // The number is free: the next code sign-in makes a new account.
    const fresh = await request(app)
      .post(`${API}/auth/otp/request`)
      .send({ phone, purpose: 'LOGIN' });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
    const reborn = await request(app).post(`${API}/auth/otp/verify`).send({
      destination: phone,
      code: fresh.body.data.devCode,
      purpose: 'LOGIN',
    });
    expect(reborn.status, JSON.stringify(reborn.body)).toBe(200);
    expect(reborn.body.data.isNewAccount).toBe(true);
    expect(reborn.body.data.customer.id).not.toBe(holder.customerId);
  });
});

/* ---------------------------------------------------------- password change */

describe('changing the password (POST /auth/change-password)', () => {
  it('refuses a wrong current password and keeps the old one', async () => {
    const session = await register();

    const response = await asBrowser(session, '/auth/change-password').send({
      currentPassword: 'Not-The-Password-1',
      newPassword: NEW_PASSWORD,
    });

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_CREDENTIALS',
        message: 'Your current password is incorrect',
        // UX-58: the refusal names the field the form shows it under.
        details: { field: 'currentPassword' },
      },
    });
    expect((await login(session.email, PASSWORD)).status).toBe(200);
    expect((await login(session.email, NEW_PASSWORD)).status).toBe(401);
  });

  it('holds the new password to the strength policy', async () => {
    const session = await register();

    const response = await asBrowser(session, '/auth/change-password').send({
      currentPassword: PASSWORD,
      newPassword: 'password123',
    });

    expect(response.status).toBe(422);
    expect(response.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      // The field the request sent: this form has no `password`.
      details: { field: 'newPassword', issues: expect.arrayContaining(['is too common']) },
    });
    expect((await login(session.email, PASSWORD)).status).toBe(200);
  });

  it('replaces the password and signs every other device out', async () => {
    const session = await register();
    const otherDevice = await signIn(session.email);

    const response = await asBrowser(session, '/auth/change-password').send({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, data: { changed: true }, meta: null });

    expect((await login(session.email, NEW_PASSWORD)).status).toBe(200);
    const old = await login(session.email, PASSWORD);
    expect(old.status).toBe(401);
    expect(old.body.error.code).toBe('INVALID_CREDENTIALS');

    const stale = await refresh(otherDevice);
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('TOKEN_INVALID');
  });

  it('signs the other devices out in the change itself: when they cannot be, nothing changes (A-223)', async () => {
    const session = await register();
    const otherDevice = await signIn(session.email);
    vi.spyOn(refreshTokenRepository, 'revokeAllForPrincipal').mockRejectedValueOnce(
      new Error('the sessions could not be ended'),
    );

    const failed = await asBrowser(session, '/auth/change-password').send({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(failed.status).toBe(500);
    // Nothing changed: the old password still signs in, the new one does not.
    expect((await login(session.email, PASSWORD)).status).toBe(200);
    expect((await login(session.email, NEW_PASSWORD)).status).toBe(401);

    const changed = await asBrowser(session, '/auth/change-password').send({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect((await refresh(otherDevice)).status).toBe(401);
  });

  /** An account made by a one-time code: it has no password until the customer sets one. */
  async function signUpByCode(phone = uniquePhone()): Promise<Session> {
    const issued = await request(app)
      .post(`${API}/auth/otp/request`)
      .send({ phone, purpose: 'LOGIN' });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const signedUp = await request(app).post(`${API}/auth/otp/verify`).send({
      destination: phone,
      code: issued.body.data.devCode,
      purpose: 'LOGIN',
      name: 'Code Only',
    });
    expect(signedUp.status, JSON.stringify(signedUp.body)).toBe(200);
    expect(signedUp.body.data.customer.hasPassword).toBe(false);
    return sessionOf(signedUp, phone);
  }

  it('sets a first password without a current one, and ignores one sent (BC-76)', async () => {
    const holder = await signUpByCode();

    const first = await asBrowser(holder, '/auth/change-password').send({
      newPassword: NEW_PASSWORD,
    });

    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toEqual({ success: true, data: { changed: true }, meta: null });
    expect((await login(holder.email, NEW_PASSWORD)).status).toBe(200);
    const me = await request(app).get(`${API}/auth/me`).set('Cookie', holder.cookie);
    expect(me.body.data.customer.hasPassword).toBe(true);

    // What the storefront sent before BC-76, a placeholder, is still read as nothing.
    const other = await signUpByCode();
    const placeholder = await asBrowser(other, '/auth/change-password').send({
      currentPassword: 'placeholder',
      newPassword: NEW_PASSWORD,
    });
    expect(placeholder.status, JSON.stringify(placeholder.body)).toBe(200);
    expect((await login(other.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('asks an account with a password for it, and never counts that as a guess (BC-76)', async () => {
    const session = await register();
    const wrongTries = () =>
      prisma.loginAttempt.count({
        where: { identifier: session.email, reason: 'CHANGE_PASSWORD_BAD_CURRENT' },
      });

    // More than LOGIN_MAX_ATTEMPTS: had any been counted, this client would now be cooling down.
    for (let attempt = 0; attempt <= env.LOGIN_MAX_ATTEMPTS; attempt += 1) {
      const response = await asBrowser(session, '/auth/change-password').send({
        newPassword: NEW_PASSWORD,
      });
      expect(response.status, JSON.stringify(response.body)).toBe(401);
      expect(response.body.error).toMatchObject({
        code: 'INVALID_CREDENTIALS',
        message: 'Your account has a password now. Enter your current password to change it.',
        details: { field: 'currentPassword' },
      });
    }
    expect(await wrongTries()).toBe(0);
    expect((await login(session.email, PASSWORD)).status).toBe(200);
    expect((await login(session.email, NEW_PASSWORD)).status).toBe(401);

    // A wrong current password still counts.
    const wrong = await asBrowser(session, '/auth/change-password').send({
      currentPassword: 'Not-The-Password-1',
      newPassword: NEW_PASSWORD,
    });
    expect(wrong.status).toBe(401);
    expect(await wrongTries()).toBe(1);
  });

  /** Two changes sent together from one session; which password won, and the answers. */
  async function race(session: Session, bodies: [object, object], passwords: [string, string]) {
    bothHashFirst();
    const answers = await Promise.all(
      bodies.map((body) =>
        asBrowser(session, '/auth/change-password')
          .send(body)
          .then((response) => response),
      ),
    );
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 401]);
    const won = answers[0]!.status === 200 ? 0 : 1;
    return { won: passwords[won]!, lost: passwords[1 - won]!, refused: answers[1 - won]! };
  }

  it('lets one of two first passwords set at once land, and asks the other for it (BC-76)', async () => {
    const holder = await signUpByCode();
    const passwords: [string, string] = ['Mango-Joinery-Teak-2027', 'Rosewood-Inlay-Craft-2028'];

    const { won, lost, refused } = await race(
      holder,
      [{ newPassword: passwords[0] }, { newPassword: passwords[1] }],
      passwords,
    );

    expect(refused.body.error).toMatchObject({
      code: 'INVALID_CREDENTIALS',
      message: 'Your account has a password now. Enter your current password to change it.',
      details: { field: 'currentPassword' },
    });
    expect((await login(holder.email, won)).status).toBe(200);
    expect((await login(holder.email, lost)).status).toBe(401);
  });

  it('lets one of two changes from one proven password land, and asks the other again (BC-76 sibling)', async () => {
    const session = await register();
    const passwords: [string, string] = ['Mango-Joinery-Teak-2027', 'Rosewood-Inlay-Craft-2028'];

    const { won, lost, refused } = await race(
      session,
      [
        { currentPassword: PASSWORD, newPassword: passwords[0] },
        { currentPassword: PASSWORD, newPassword: passwords[1] },
      ],
      passwords,
    );

    expect(refused.body.error).toMatchObject({
      code: 'INVALID_CREDENTIALS',
      message: 'Your password has just been changed. Enter your current password to change it.',
      details: { field: 'currentPassword' },
    });
    expect((await login(session.email, won)).status).toBe(200);
    expect((await login(session.email, lost)).status).toBe(401);
    expect((await login(session.email, PASSWORD)).status).toBe(401);
  });
});

/* ------------------------------------------------------- forgotten password */

describe('resetting a forgotten password', () => {
  it('mails a reset token to a known address and answers an unknown one identically', async () => {
    const session = await register();
    const stranger = uniqueEmail('nobody');

    const forStranger = await forgotPassword(stranger);
    const forCustomer = await forgotPassword(session.email);

    const visible = (response: request.Response) => ({
      status: response.status,
      success: response.body.success,
      data: response.body.data,
      meta: response.body.meta,
    });
    expect(visible(forCustomer)).toEqual({
      status: 200,
      success: true,
      data: { sent: true },
      meta: null,
    });
    expect(visible(forStranger)).toEqual(visible(forCustomer));

    await mailedToken(session.email, RESET_MAIL);
    expect(mailsTo(stranger, /./)).toEqual([]);
  });

  it('sets the new password with the mailed token, once, and signs every session out', async () => {
    const session = await register();
    expect((await forgotPassword(session.email)).status).toBe(200);
    const token = await mailedToken(session.email, RESET_MAIL);

    // A weak choice is refused without spending the link.
    const weak = await resetPassword(token, 'password123');
    expect(weak.status).toBe(422);
    expect(weak.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { field: 'newPassword' },
    });

    const reset = await resetPassword(token, NEW_PASSWORD);
    expect(reset.status).toBe(200);
    expect(reset.body).toEqual({ success: true, data: { reset: true }, meta: null });

    expect((await login(session.email, NEW_PASSWORD)).status).toBe(200);
    expect((await login(session.email, PASSWORD)).status).toBe(401);
    expect((await refresh(session)).status).toBe(401);

    expectRefused(await resetPassword(token, 'Another-Teak-2028'), 'RESET_TOKEN_INVALID');
    expect((await login(session.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('honours only the latest reset link', async () => {
    const session = await register();
    expect((await forgotPassword(session.email)).status).toBe(200);
    expect((await forgotPassword(session.email)).status).toBe(200);

    const [earlier, latest] = await mailedTokens(session.email, RESET_MAIL, 2);
    expect(latest).not.toBe(earlier);

    expectRefused(await resetPassword(earlier!, NEW_PASSWORD), 'RESET_TOKEN_INVALID');
    expect((await login(session.email, PASSWORD)).status).toBe(200);

    expect((await resetPassword(latest!, NEW_PASSWORD)).status).toBe(200);
    expect((await login(session.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('keeps reset and confirmation tokens apart, and a wrong door spends neither', async () => {
    const session = await register();
    expect((await asBrowser(session, '/auth/email/send-verification').send({})).status).toBe(200);
    const confirmToken = await mailedToken(session.email, CONFIRM_MAIL);
    expect((await forgotPassword(session.email)).status).toBe(200);
    const resetToken = await mailedToken(session.email, RESET_MAIL);

    expectRefused(await resetPassword(confirmToken, NEW_PASSWORD), 'RESET_TOKEN_INVALID');
    expectRefused(await confirmEmail(resetToken), 'VERIFY_TOKEN_INVALID');

    expect((await confirmEmail(confirmToken)).status).toBe(200);
    expect((await resetPassword(resetToken, NEW_PASSWORD)).status).toBe(200);
    expect((await login(session.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('acts on a reset link once when it arrives twice at once (A-212 sibling)', async () => {
    const session = await register();
    expect((await forgotPassword(session.email)).status).toBe(200);
    const token = await mailedToken(session.email, RESET_MAIL);
    const passwords = ['Mango-Joinery-Teak-2027', 'Rosewood-Inlay-Craft-2028'];

    bothHashFirst();
    const answers = await Promise.all(
      passwords.map((password) => resetPassword(token, password).then((response) => response)),
    );

    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(1);
    const won = answers.findIndex((answer) => answer.status === 200);
    expectRefused(answers[1 - won]!, 'RESET_TOKEN_INVALID');
    expect((await login(session.email, passwords[won]!)).status).toBe(200);
    expect((await login(session.email, passwords[1 - won]!)).status).toBe(401);
  });

  it('signs every session out in the reset itself: when they cannot be, no password is set (A-223)', async () => {
    const session = await register();
    expect((await forgotPassword(session.email)).status).toBe(200);
    const token = await mailedToken(session.email, RESET_MAIL);
    vi.spyOn(refreshTokenRepository, 'revokeAllForPrincipal').mockRejectedValueOnce(
      new Error('the sessions could not be ended'),
    );

    expect((await resetPassword(token, NEW_PASSWORD)).status).toBe(500);
    // Nothing was set (the link is spent, so the customer asks for another): it fails closed.
    expect((await login(session.email, PASSWORD)).status).toBe(200);
    expect((await login(session.email, NEW_PASSWORD)).status).toBe(401);

    expect((await forgotPassword(session.email)).status).toBe(200);
    const [, again] = await mailedTokens(session.email, RESET_MAIL, 2);
    expect((await resetPassword(again!, NEW_PASSWORD)).status).toBe(200);
    expect((await refresh(session)).status).toBe(401);
  });

  it('sets no password on an account closed while its link was being used (A-212 class)', async () => {
    const session = await register();
    expect((await forgotPassword(session.email)).status).toBe(200);
    const token = await mailedToken(session.email, RESET_MAIL);

    // The reset has read the account and spent its link; the account closes before it writes.
    const claim = verificationTokenRepository.claim.bind(verificationTokenRepository);
    vi.spyOn(verificationTokenRepository, 'claim').mockImplementation(async (id: string) => {
      const claimed = await claim(id);
      const closed = await asBrowser(session, '/auth/me/close').send({
        confirm: 'CLOSE MY ACCOUNT',
        password: PASSWORD,
      });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      return claimed;
    });

    expectRefused(await resetPassword(token, NEW_PASSWORD), 'RESET_TOKEN_INVALID');
    expect(
      await prisma.customer.findUniqueOrThrow({ where: { id: session.customerId } }),
    ).toMatchObject({ status: 'CLOSED', email: null, passwordHash: null });
  });

  it('spends the links mailed to the old address when the email changes (A-212 class)', async () => {
    const session = await register();
    expect((await forgotPassword(session.email)).status).toBe(200);
    const resetLink = await mailedToken(session.email, RESET_MAIL);
    expect((await asBrowser(session, '/auth/email/send-verification').send({})).status).toBe(200);
    const confirmLink = await mailedToken(session.email, CONFIRM_MAIL);

    const newEmail = uniqueEmail('moved');
    const issued = await request(app)
      .post(`${API}/auth/otp/request`)
      .send({ email: newEmail, purpose: 'CONTACT_CHANGE' });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const moved = await request(app)
      .patch(`${API}/auth/me`)
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ email: newEmail, emailCode: issued.body.data.devCode });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);

    // Whoever reads the old inbox can no longer reset the account, nor confirm an address on it.
    expectRefused(await resetPassword(resetLink, NEW_PASSWORD), 'RESET_TOKEN_INVALID');
    expectRefused(await confirmEmail(confirmLink), 'VERIFY_TOKEN_INVALID');
    expect((await login(newEmail, PASSWORD)).status).toBe(200);
    expect((await login(newEmail, NEW_PASSWORD)).status).toBe(401);
  });
});

/* -------------------------------------- a reset link proves its address (A-246) */

describe('a reset link proves the email it was mailed to (A-246)', () => {
  /** The number's owner signs in with a code sent to it; A-001 decides what the proof claims. */
  async function proveByCode(phone: string): Promise<request.Response> {
    const code = await codeFor(phone, 'LOGIN');
    return request(app)
      .post(`${API}/auth/otp/verify`)
      .send({ destination: phone, code, purpose: 'LOGIN' });
  }

  const resetLinksOf = (customerId: string) =>
    prisma.verificationToken.count({
      where: { principalType: 'CUSTOMER', principalId: customerId, purpose: 'PASSWORD_RESET' },
    });

  it('mails nothing to an unproven email on an account whose number is proven, and answers as for an unknown address', async () => {
    // Signed up with an address that may be somebody else's (a typo), then proved their number.
    const holder = await register();
    const phone = await proveNewPhone(holder);
    const stranger = uniqueEmail('nobody');

    const forStranger = await forgotPassword(stranger);
    const forAccount = await forgotPassword(holder.email);

    expect(forAccount.status).toBe(200);
    expect(forAccount.body).toEqual({ success: true, data: { sent: true }, meta: null });
    expect({ status: forStranger.status, body: forStranger.body }).toEqual({
      status: forAccount.status,
      body: forAccount.body,
    });
    // No mail and no link: whoever reads that inbox has proven nothing about the number's owner.
    expect(mailsTo(holder.email, RESET_MAIL)).toEqual([]);
    expect(await resetLinksOf(holder.customerId)).toBe(0);
    expect((await login(phone, PASSWORD)).status).toBe(200);

    // Once the holder proves the address, a link goes to it again.
    await confirmOwnEmail(holder);
    expect((await forgotPassword(holder.email)).status).toBe(200);
    await mailedToken(holder.email, RESET_MAIL);
    expect(await resetLinksOf(holder.customerId)).toBe(1);
  });

  it('proves the email of an account with nothing proven: the unproven number goes and every session ends', async () => {
    const account = await registerWithPhone();
    expect((await forgotPassword(account.email)).status).toBe(200);
    const token = await mailedToken(account.email, RESET_MAIL);

    const reset = await resetPassword(token, NEW_PASSWORD);
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);

    const after = await accountOf(account.customerId);
    expect(after).toMatchObject({
      email: account.email,
      phone: null,
      phoneVerifiedAt: null,
      status: 'ACTIVE',
    });
    expect(after.emailVerifiedAt).toBeInstanceOf(Date);
    expect((await refresh(account)).status).toBe(401);
    // The number no longer signs in; the address does, with the password its link set.
    expect((await login(account.phone, NEW_PASSWORD)).status).toBe(401);
    expect((await login(account.email, NEW_PASSWORD)).status).toBe(200);
    // Audited in the reset's own transaction, as a claim by a code is (A-001).
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entity: 'Customer', entityId: account.customerId, action: 'SESSION_REVOKED' },
    });
    expect(audit.severity).toBe('CRITICAL');
    expect(JSON.parse(audit.meta ?? 'null')).toMatchObject({
      reason: 'OWNERSHIP_PROVEN',
      via: 'RESET_LINK',
      contactRemoved: true,
    });

    // A later proof of that number is somebody else's: it gets an account of its own and takes
    // nothing from this one (before, it claimed this account and removed the password just set).
    const prover = await proveByCode(account.phone);
    expect(prover.status, JSON.stringify(prover.body)).toBe(200);
    expect(prover.body.data).toMatchObject({ isNewAccount: true, claimed: false });
    expect(prover.body.data.customer.id).not.toBe(account.customerId);
    expect((await login(account.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('resets an account whose email is proven as before: its number stays, proven or not', async () => {
    // A proven email and a proven number.
    const both = await register();
    await confirmOwnEmail(both);
    const phone = await proveNewPhone(both);
    const before = await accountOf(both.customerId);
    expect((await forgotPassword(both.email)).status).toBe(200);
    const reset = await resetPassword(await mailedToken(both.email, RESET_MAIL), NEW_PASSWORD);
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);

    expect(await accountOf(both.customerId)).toMatchObject({
      email: both.email,
      emailVerifiedAt: before.emailVerifiedAt,
      phone,
      phoneVerifiedAt: before.phoneVerifiedAt,
    });
    expect(before.phoneVerifiedAt).toBeInstanceOf(Date);
    expect((await login(phone, NEW_PASSWORD)).status).toBe(200);
    expect((await refresh(both)).status).toBe(401);

    // A proven email and an unproven number: only a proof of the number decides about it (A-001).
    const typed = await registerWithPhone();
    await confirmOwnEmail(typed);
    expect((await forgotPassword(typed.email)).status).toBe(200);
    const again = await resetPassword(await mailedToken(typed.email, RESET_MAIL), NEW_PASSWORD);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(await accountOf(typed.customerId)).toMatchObject({
      phone: typed.phone,
      phoneVerifiedAt: null,
    });
    expect((await login(typed.phone, NEW_PASSWORD)).status).toBe(200);
    expect(
      await prisma.auditLog.count({
        where: { entityId: { in: [both.customerId, typed.customerId] }, action: 'SESSION_REVOKED' },
      }),
    ).toBe(0);
  });

  it.each([
    ['after reading the account', 'read'],
    ['after spending its link', 'spent'],
  ] as const)(
    'sets nothing when the number’s owner proves it while the reset is held %s',
    async (_, holdAt) => {
      const account = await registerWithPhone();
      expect((await forgotPassword(account.email)).status).toBe(200);
      const token = await mailedToken(account.email, RESET_MAIL);

      // The number's owner proves it by a code while the reset is held: they claim the account
      // (A-001), and the address the link was mailed to leaves it.
      let proof: request.Response | undefined;
      if (holdAt === 'read') {
        const findById = customerRepository.findById.bind(customerRepository);
        vi.spyOn(customerRepository, 'findById').mockImplementationOnce(async (id: string) => {
          const row = await findById(id);
          proof = await proveByCode(account.phone);
          return row;
        });
      } else {
        const claim = verificationTokenRepository.claim.bind(verificationTokenRepository);
        vi.spyOn(verificationTokenRepository, 'claim').mockImplementationOnce(
          async (id: string) => {
            const claimed = await claim(id);
            proof = await proveByCode(account.phone);
            return claimed;
          },
        );
      }

      expectRefused(await resetPassword(token, NEW_PASSWORD), 'RESET_TOKEN_INVALID');

      expect(proof?.status, JSON.stringify(proof?.body)).toBe(200);
      expect(proof!.body.data).toMatchObject({
        claimed: true,
        customer: {
          id: account.customerId,
          phone: account.phone,
          phoneVerified: true,
          email: null,
        },
      });
      // Nothing was set: the claimed account has no password, so the link's does not sign in.
      expect(await accountOf(account.customerId)).toMatchObject({
        email: null,
        passwordHash: null,
      });
      expect((await login(account.phone, NEW_PASSWORD)).status).toBe(401);
    },
  );

  it('sets nothing once the account proves a number while the address stays unproven', async () => {
    // The link went out while nothing was proven; then the holder proved a new number.
    const holder = await register();
    expect((await forgotPassword(holder.email)).status).toBe(200);
    const token = await mailedToken(holder.email, RESET_MAIL);
    const phone = await proveNewPhone(holder);

    expectRefused(await resetPassword(token, NEW_PASSWORD), 'RESET_TOKEN_INVALID');
    expect((await login(phone, NEW_PASSWORD)).status).toBe(401);
    expect((await login(phone, PASSWORD)).status).toBe(200);
    expect(await accountOf(holder.customerId)).toMatchObject({ phone, emailVerifiedAt: null });
  });

  it('sets nothing when the account proves a number while the reset is held after spending its link', async () => {
    const holder = await register();
    expect((await forgotPassword(holder.email)).status).toBe(200);
    const token = await mailedToken(holder.email, RESET_MAIL);

    let phone: string | undefined;
    const claim = verificationTokenRepository.claim.bind(verificationTokenRepository);
    vi.spyOn(verificationTokenRepository, 'claim').mockImplementationOnce(async (id: string) => {
      const claimed = await claim(id);
      phone = await proveNewPhone(holder);
      return claimed;
    });

    expectRefused(await resetPassword(token, NEW_PASSWORD), 'RESET_TOKEN_INVALID');

    expect(phone).toEqual(expect.any(String));
    expect(await accountOf(holder.customerId)).toMatchObject({ phone, emailVerifiedAt: null });
    expect((await login(phone!, NEW_PASSWORD)).status).toBe(401);
    expect((await login(phone!, PASSWORD)).status).toBe(200);
  });

  it('sets nothing with a link mailed to an unproven address after the number was proven (the release before)', async () => {
    const holder = await register();
    const phone = await proveNewPhone(holder);
    // The link the release before this rule mailed for that address (A-246's evidence).
    const token = randomBytes(32).toString('base64url');
    await prisma.verificationToken.create({
      data: {
        purpose: 'PASSWORD_RESET',
        principalType: 'CUSTOMER',
        principalId: holder.customerId,
        tokenHash: tokenService.hashToken(token),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    expectRefused(await resetPassword(token, NEW_PASSWORD), 'RESET_TOKEN_INVALID');
    expect((await login(phone, NEW_PASSWORD)).status).toBe(401);

    // It is spent: proving the address later does not bring it back.
    await confirmOwnEmail(holder);
    expectRefused(await resetPassword(token, NEW_PASSWORD), 'RESET_TOKEN_INVALID');
    expect((await login(phone, PASSWORD)).status).toBe(200);
  });

  it('honours no link mailed before the account proved a number, even once the address is proven', async () => {
    // Mailed while nothing was proven; the holder then proved a number, and later the address.
    const holder = await register();
    expect((await forgotPassword(holder.email)).status).toBe(200);
    const token = await mailedToken(holder.email, RESET_MAIL);
    const phone = await proveNewPhone(holder);
    await confirmOwnEmail(holder);

    expectRefused(await resetPassword(token, NEW_PASSWORD), 'RESET_TOKEN_INVALID');
    expect((await login(phone, NEW_PASSWORD)).status).toBe(401);
    expect((await login(phone, PASSWORD)).status).toBe(200);
  });
});

/* ------------------------------------------------------ email confirmation */

describe('confirming the email address', () => {
  it('confirms the address with the mailed token, once', async () => {
    const session = await register();

    const sent = await asBrowser(session, '/auth/email/send-verification').send({});
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ success: true, data: { sent: true }, meta: null });
    const token = await mailedToken(session.email, CONFIRM_MAIL);

    const confirmed = await confirmEmail(token);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data.customer).toMatchObject({
      id: session.customerId,
      email: session.email,
      emailVerified: true,
    });

    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${session.accessToken}`);
    expect(me.body.data.customer.emailVerified).toBe(true);

    expectRefused(await confirmEmail(token), 'VERIFY_TOKEN_INVALID');
  });

  it('sends nothing more once the address is confirmed', async () => {
    const session = await register();
    expect((await asBrowser(session, '/auth/email/send-verification').send({})).status).toBe(200);
    expect((await confirmEmail(await mailedToken(session.email, CONFIRM_MAIL))).status).toBe(200);

    const again = await asBrowser(session, '/auth/email/send-verification').send({});

    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ sent: true });
    expect(mailsTo(session.email, CONFIRM_MAIL)).toHaveLength(1);
  });

  it('asks an account without an email address to add one first', async () => {
    const phone = uniquePhone();
    const issued = await request(app)
      .post(`${API}/auth/otp/request`)
      .send({ phone, purpose: 'LOGIN' });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const signedUp = await request(app).post(`${API}/auth/otp/verify`).send({
      destination: phone,
      code: issued.body.data.devCode,
      purpose: 'LOGIN',
      name: 'Phone Only',
    });
    expect(signedUp.status).toBe(200);
    expect(signedUp.body.data).toMatchObject({ isNewAccount: true, customer: { email: null } });

    const response = await request(app)
      .post(`${API}/auth/email/send-verification`)
      .set('Authorization', `Bearer ${signedUp.body.data.tokens.accessToken as string}`)
      .send({});

    expect(response.status).toBe(422);
    expect(response.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Add an email address to your profile first',
    });
    expect(outbox.mock.calls.filter(([message]) => CONFIRM_MAIL.test(message.subject))).toEqual([]);
  });

  it('makes a code sign-in to the confirmed address an ordinary sign-in that claims nothing', async () => {
    const session = await register();
    expect((await asBrowser(session, '/auth/email/send-verification').send({})).status).toBe(200);
    expect((await confirmEmail(await mailedToken(session.email, CONFIRM_MAIL))).status).toBe(200);

    const issued = await request(app)
      .post(`${API}/auth/otp/request`)
      .send({ email: session.email, purpose: 'LOGIN' });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const signedIn = await request(app).post(`${API}/auth/otp/verify`).send({
      destination: session.email,
      code: issued.body.data.devCode,
      purpose: 'LOGIN',
    });

    expect(signedIn.status).toBe(200);
    expect(signedIn.body.data).toMatchObject({
      isNewAccount: false,
      claimed: false,
      customer: { id: session.customerId, email: session.email, emailVerified: true },
    });
    // Unlike a claim (A-001), the proof took nothing away: the password still signs in.
    expect((await login(session.email, PASSWORD)).status).toBe(200);
  });

  it('confirms an address without lifting a block (A-212 class)', async () => {
    // Blocked after the link was mailed: the link confirms the address, and the block stays.
    const blocked = await register();
    expect((await asBrowser(blocked, '/auth/email/send-verification').send({})).status).toBe(200);
    const link = await mailedToken(blocked.email, CONFIRM_MAIL);
    await prisma.customer.update({
      where: { id: blocked.customerId },
      data: { status: 'BLOCKED' },
    });
    const confirmed = await confirmEmail(link);
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.data.customer).toMatchObject({ status: 'BLOCKED', emailVerified: true });
    expect(
      await prisma.customer.findUniqueOrThrow({ where: { id: blocked.customerId } }),
    ).toMatchObject({ status: 'BLOCKED' });
  });

  it('touches no account closed while its confirmation link was being used (A-212 class)', async () => {
    // The account closes after the confirmation read its link and before it writes.
    const closing = await register();
    expect((await asBrowser(closing, '/auth/email/send-verification').send({})).status).toBe(200);
    const token = await mailedToken(closing.email, CONFIRM_MAIL);
    const findByHash = verificationTokenRepository.findByHash.bind(verificationTokenRepository);
    vi.spyOn(verificationTokenRepository, 'findByHash').mockImplementationOnce(
      async (hash: string) => {
        const record = await findByHash(hash);
        const closed = await asBrowser(closing, '/auth/me/close').send({
          confirm: 'CLOSE MY ACCOUNT',
          password: PASSWORD,
        });
        expect(closed.status, JSON.stringify(closed.body)).toBe(200);
        return record;
      },
    );
    expectRefused(await confirmEmail(token), 'VERIFY_TOKEN_INVALID');
    expect(
      await prisma.customer.findUniqueOrThrow({ where: { id: closing.customerId } }),
    ).toMatchObject({ status: 'CLOSED', emailVerifiedAt: null });
  });
});

/* ------------------------- a confirmation link where the number is proven (A-246 sibling) */

describe('a confirmation link on an account whose number is proven (A-246 sibling)', () => {
  const SIGN_IN_FIRST =
    'Sign in to your account, then open the link again to confirm this address.';

  /** Signed up with an address that may be somebody else's, proved their number, asked for a link. */
  async function provenNumberWithLink(): Promise<{ holder: Session; token: string }> {
    const holder = await register();
    await proveNewPhone(holder);
    expect((await asBrowser(holder, '/auth/email/send-verification').send({})).status).toBe(200);
    return { holder, token: await mailedToken(holder.email, CONFIRM_MAIL) };
  }

  const linkOf = (customerId: string) =>
    prisma.verificationToken.findFirstOrThrow({
      where: { principalType: 'CUSTOMER', principalId: customerId, purpose: 'EMAIL_VERIFY' },
    });

  function expectSignInFirst(response: request.Response): void {
    expect(response.status, JSON.stringify(response.body)).toBe(401);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: 'EMAIL_VERIFY_SIGN_IN_REQUIRED', message: SIGN_IN_FIRST },
    });
  }

  it('proves the email only for a signed-in session of that account, and keeps the link until then', async () => {
    const { holder, token } = await provenNumberWithLink();
    const other = await register();

    // Whoever reads the inbox, signed out; a session of another account; the holder's own cookie
    // without its CSRF echo (a page on another site can make a browser send the cookie, never
    // the echo).
    expectSignInFirst(await confirmEmail(token));
    expectSignInFirst(await asBrowser(other, '/auth/email/verify').send({ token }));
    expectSignInFirst(
      await request(app)
        .post(`${API}/auth/email/verify`)
        .set('Cookie', holder.cookie)
        .send({ token }),
    );

    // Nothing was set and the link is unspent; the address is still unproven, so no reset link.
    expect(await accountOf(holder.customerId)).toMatchObject({ emailVerifiedAt: null });
    expect((await linkOf(holder.customerId)).consumedAt).toBeNull();
    expect((await forgotPassword(holder.email)).status).toBe(200);
    expect(mailsTo(holder.email, RESET_MAIL)).toEqual([]);

    // Opened again from the holder's own signed-in browser: the address is proven, once.
    const confirmed = await asBrowser(holder, '/auth/email/verify').send({ token });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.data.customer).toMatchObject({
      id: holder.customerId,
      emailVerified: true,
      phoneVerified: true,
    });
    expectRefused(
      await asBrowser(holder, '/auth/email/verify').send({ token }),
      'VERIFY_TOKEN_INVALID',
    );

    // Only now does a reset link go to it.
    expect((await forgotPassword(holder.email)).status).toBe(200);
    await mailedToken(holder.email, RESET_MAIL);
  });

  it('confirms by the link alone on an account on which nothing else is proven', async () => {
    // An email-only account, opened with another account's session: the link alone proves it.
    const alone = await register();
    expect((await asBrowser(alone, '/auth/email/send-verification').send({})).status).toBe(200);
    const other = await register();
    const confirmed = await asBrowser(other, '/auth/email/verify').send({
      token: await mailedToken(alone.email, CONFIRM_MAIL),
    });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.data.customer).toMatchObject({
      id: alone.customerId,
      emailVerified: true,
    });

    // An unproven number counts for nothing: signed out, the link proves the address.
    const both = await registerWithPhone();
    expect((await asBrowser(both, '/auth/email/send-verification').send({})).status).toBe(200);
    const signedOut = await confirmEmail(await mailedToken(both.email, CONFIRM_MAIL));
    expect(signedOut.status, JSON.stringify(signedOut.body)).toBe(200);
    expect(signedOut.body.data.customer).toMatchObject({
      id: both.customerId,
      emailVerified: true,
      phoneVerified: false,
    });
  });

  it('sets nothing, and keeps the link, when the account proves a number while the confirmation is held after its read', async () => {
    const holder = await register();
    expect((await asBrowser(holder, '/auth/email/send-verification').send({})).status).toBe(200);
    const token = await mailedToken(holder.email, CONFIRM_MAIL);

    let phone: string | undefined;
    const findByHash = verificationTokenRepository.findByHash.bind(verificationTokenRepository);
    vi.spyOn(verificationTokenRepository, 'findByHash').mockImplementationOnce(
      async (hash: string) => {
        const record = await findByHash(hash);
        phone = await proveNewPhone(holder);
        return record;
      },
    );

    expectSignInFirst(await confirmEmail(token));
    expect(phone).toEqual(expect.any(String));
    expect(await accountOf(holder.customerId)).toMatchObject({ phone, emailVerifiedAt: null });
    expect((await linkOf(holder.customerId)).consumedAt).toBeNull();

    const confirmed = await asBrowser(holder, '/auth/email/verify').send({ token });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.data.customer).toMatchObject({
      emailVerified: true,
      phoneVerified: true,
    });
  });
});

/* -------------------------------------------------------------- guest cart */

describe('the guest cart on sign-in', () => {
  it('signs the shopper in even when their guest cart cannot be merged', async () => {
    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'kabir-3-seater-fabric-sofa' },
      include: { variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' }, take: 1 } },
    });
    const added = await request(app)
      .post(`${API}/cart/items`)
      .send({ productId: product.id, variantId: product.variants[0]!.id });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const guestCart = `${env.CART_COOKIE_NAME}=${cookieValue(added, env.CART_COOKIE_NAME)}`;

    const merge = vi
      .spyOn(cartMergeService, 'mergeGuestIntoCustomer')
      .mockRejectedValueOnce(new Error('cart store unavailable'));
    const email = uniqueEmail('merge');

    const response = await request(app)
      .post(`${API}/auth/register`)
      .set('Cookie', guestCart)
      .send({ name: 'Merge Shopper', email, password: PASSWORD });

    expect(response.status).toBe(201);
    expect(merge).toHaveBeenCalledWith(expect.any(String), response.body.data.customer.id);
    expect(cookieValue(response, 'cw_cus_rt')).not.toBe('');
    // BC-26: no report to give, and the guest cart stays on its cookie for the next sign-in.
    expect(response.body.data).toHaveProperty('mergeReport', null);
    expect(clearedCookies(response)).not.toContain(env.CART_COOKIE_NAME);

    const me = await request(app)
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${response.body.data.tokens.accessToken as string}`);
    expect(me.status).toBe(200);
    expect(me.body.data.customer.email).toBe(email);
  });

  it('answers what became of the guest cart on every sign-in, and null without one (BC-26)', async () => {
    // Every key the shared type declares: the compiler keeps this list equal to the type.
    const reportKeys = {
      merged: true,
      cartId: true,
      guestCartId: true,
      added: true,
      incremented: true,
      clamped: true,
      skipped: true,
      couponOutcome: true,
      couponReason: true,
      wishlistItemsMoved: true,
      recentlyViewedMerged: true,
    } satisfies Record<keyof CartMergeReportDto, true>;

    const product = await prisma.product.findUniqueOrThrow({
      where: { slug: 'kabir-3-seater-fabric-sofa' },
      include: { variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' }, take: 1 } },
    });
    const guestCart = async (): Promise<string> => {
      const added = await request(app)
        .post(`${API}/cart/items`)
        .send({ productId: product.id, variantId: product.variants[0]!.id });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
      return `${env.CART_COOKIE_NAME}=${cookieValue(added, env.CART_COOKIE_NAME)}`;
    };
    const expectMerged = (response: request.Response) => {
      const report = response.body.data.mergeReport as CartMergeReportDto;
      expect(Object.keys(report).sort()).toEqual(Object.keys(reportKeys).sort());
      expect(report.merged).toBe(true);
      expect(report.guestCartId).toEqual(expect.any(String));
      expect(report.added + report.incremented).toBe(1);
      // The guest identity is spent: the cookie is cleared in the same answer.
      expect(clearedCookies(response)).toContain(env.CART_COOKIE_NAME);
    };

    const email = uniqueEmail('merge.report');
    const registered = await request(app)
      .post(`${API}/auth/register`)
      .set('Cookie', await guestCart())
      .send({ name: 'Merge Report', email, password: PASSWORD });
    expect(registered.status, JSON.stringify(registered.body)).toBe(201);
    expectMerged(registered);
    expect(registered.body.data.mergeReport.added).toBe(1);

    const loggedIn = await request(app)
      .post(`${API}/auth/login`)
      .set('Cookie', await guestCart())
      .send({ identifier: email, password: PASSWORD });
    expect(loggedIn.status, JSON.stringify(loggedIn.body)).toBe(200);
    expectMerged(loggedIn);

    const phone = uniquePhone();
    const issued = await request(app)
      .post(`${API}/auth/otp/request`)
      .send({ phone, purpose: 'LOGIN' });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const verified = await request(app)
      .post(`${API}/auth/otp/verify`)
      .set('Cookie', await guestCart())
      .send({ destination: phone, code: issued.body.data.devCode, purpose: 'LOGIN', name: 'Code' });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expectMerged(verified);
    expect(verified.body.data.isNewAccount).toBe(true);

    // No guest cart cookie: the key is there, and null.
    const plain = await login(email, PASSWORD);
    expect(plain.status).toBe(200);
    expect(plain.body.data).toHaveProperty('mergeReport', null);

    // /docs says the same (the sign-in schema extends CustomerSession, so it renders as allOf).
    const docs = await request(app).get('/openapi.json');
    expect(JSON.stringify(docs.body.components.schemas.CustomerSignIn)).toContain('"mergeReport"');
    expect(Object.keys(docs.body.components.schemas.CartMergeReport.properties).sort()).toEqual(
      Object.keys(reportKeys).sort(),
    );
  });
});
