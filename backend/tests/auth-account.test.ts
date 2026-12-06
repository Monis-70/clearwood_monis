import { randomInt, randomUUID } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { CartMergeReportDto } from '@shared/types/cart';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { mailer } from '../src/container';
import type { MailDriver, MailMessage } from '../src/drivers/mail/mail.driver';
import { cartMergeService } from '../src/modules/cart/cartMerge.service';

/**
 * The storefront account after sign-in: signing out, refreshing a blocked account, changing and
 * resetting the password, confirming the email address. Everything goes through the API the way
 * the storefront calls it; mail is read from the log driver's `send` (MAIL_DRIVER=log).
 *
 * Deliberately not asserted, because open AUDIT findings call that behaviour wrong:
 *  - A-061: access tokens issued before a sign-out or password change are not revoked;
 *  - A-063: the confirmation token is not bound to the address and forces `status: ACTIVE`;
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
      error: { code: 'INVALID_CREDENTIALS', message: 'Your current password is incorrect' },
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
      details: { field: 'password', issues: expect.arrayContaining(['is too common']) },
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
      details: { field: 'password' },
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
