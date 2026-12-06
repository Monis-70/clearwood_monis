import express, { type Request, type RequestHandler } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { env } from '../src/config/env';
import { findPlaceholderSecrets } from '../src/config/productionSecrets';
import { createAuthRateLimit } from '../src/middleware/authRateLimit';
import { errorHandler } from '../src/middleware/errorHandler';
import { clientKey, isTrustedSsrRequest, principalKey } from '../src/middleware/rateLimitKeys';
import { createApiRateLimiter } from '../src/middleware/rateLimiter';
import { cartIdentity } from '../src/modules/cart/cartIdentity';

/**
 * BC-5 (AUDIT A-058) - rate limits that work behind a server-rendered storefront and carrier NAT.
 *
 *  - The global per-IP limiter is skipped ONLY for a request with the configured token in
 *    `x-cw-internal` on a loopback socket; the socket, never `req.ip`, so X-Forwarded-For cannot
 *    fake it. Unset token: exactly the old behaviour. Named limiters are never skipped.
 *  - `cart-write` and `product-view` key on the shopper: customer, verified guest cart, else IP.
 */

const TOKEN = 'ssr-token-'.padEnd(48, 'x');

/** A request as the limiter sees it: socket peer, headers, req.ip. */
function fakeRequest(peer: string, headers: Record<string, string> = {}, ip = peer): Request {
  return { socket: { remoteAddress: peer }, headers, ip } as unknown as Request;
}

function app(limiter: RequestHandler, before: RequestHandler[] = []) {
  const server = express();
  server.set('trust proxy', ['loopback']);
  server.use(cookieParser());
  for (const step of before) server.use(step);
  server.use(limiter);
  server.get('/', (_req, res) => {
    res.json({ ok: true });
  });
  server.use(errorHandler);
  return server;
}

const globalLimiter = (internalToken: string | undefined) =>
  createApiRateLimiter({ limit: 1, windowMs: 60_000, internalToken, skipInTest: false });

const shoppingLimiter = () =>
  createAuthRateLimit(
    'cart-write',
    { keyBy: 'principal' },
    { limit: 1, windowMs: 60_000, skip: () => false },
  );

/** A real, signed guest cart cookie, minted the way the cart does it. */
function guestCookie(sessionId: string): string {
  let value = '';
  const res = {
    cookie: (_name: string, cookieValue: string) => {
      value = cookieValue;
    },
  } as unknown as Parameters<typeof cartIdentity.persist>[0];
  cartIdentity.persist(res, { customerId: null, sessionId, isNewSession: true });
  return `${env.CART_COOKIE_NAME}=${encodeURIComponent(value)}`;
}

describe('the trusted SSR skip', () => {
  it('holds only with the token on a loopback socket', () => {
    for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      expect(isTrustedSsrRequest(fakeRequest(peer, { 'x-cw-internal': TOKEN }), TOKEN), peer).toBe(
        true,
      );
    }
  });

  it('does not hold for the same header from a non-loopback socket', () => {
    expect(isTrustedSsrRequest(fakeRequest('203.0.113.7', { 'x-cw-internal': TOKEN }), TOKEN)).toBe(
      false,
    );
  });

  it('does not hold when X-Forwarded-For claims loopback: the socket decides', () => {
    const spoofed = fakeRequest(
      '203.0.113.7',
      { 'x-cw-internal': TOKEN, 'x-forwarded-for': '127.0.0.1' },
      '127.0.0.1',
    );

    expect(isTrustedSsrRequest(spoofed, TOKEN)).toBe(false);
  });

  it('does not hold with a wrong token, a token of another length, or none configured', () => {
    const wrong = TOKEN.replace(/x$/, 'y');
    expect(isTrustedSsrRequest(fakeRequest('127.0.0.1', { 'x-cw-internal': wrong }), TOKEN)).toBe(
      false,
    );
    expect(
      isTrustedSsrRequest(fakeRequest('127.0.0.1', { 'x-cw-internal': `${TOKEN}x` }), TOKEN),
    ).toBe(false);
    expect(isTrustedSsrRequest(fakeRequest('127.0.0.1', {}), TOKEN)).toBe(false);
    expect(
      isTrustedSsrRequest(fakeRequest('127.0.0.1', { 'x-cw-internal': TOKEN }), undefined),
    ).toBe(false);
  });

  it('lets a server render with the token past the global limit (supertest is a loopback socket)', async () => {
    const server = app(globalLimiter(TOKEN));

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await request(server).get('/').set('x-cw-internal', TOKEN).expect(200);
    }
    await request(server).get('/').expect(200);
    await request(server).get('/').expect(429);
  });

  it('counts exactly as before when the token is unset, header or not', async () => {
    const server = app(globalLimiter(undefined));

    await request(server).get('/').set('x-cw-internal', TOKEN).expect(200);
    await request(server).get('/').set('x-cw-internal', TOKEN).expect(429);
  });

  it('never skips a named limiter, token or not', async () => {
    const server = app(shoppingLimiter());

    await request(server).get('/').set('x-cw-internal', TOKEN).expect(200);
    await request(server).get('/').set('x-cw-internal', TOKEN).expect(429);
  });
});

describe('per-shopper keys for shopping actions', () => {
  it('gives two guest carts behind one IP a budget each, and still limits each', async () => {
    const server = app(shoppingLimiter());
    const first = guestCookie('guestsessionfirst00001');
    const second = guestCookie('guestsessionsecond0002');

    await request(server).get('/').set('Cookie', first).expect(200);
    await request(server).get('/').set('Cookie', second).expect(200);
    await request(server).get('/').set('Cookie', first).expect(429);
    await request(server).get('/').set('Cookie', second).expect(429);
  });

  it('keys a forged cart cookie on the IP: rotating forgeries buys nothing', async () => {
    const server = app(shoppingLimiter());

    await request(server)
      .get('/')
      .set('Cookie', `${env.CART_COOKIE_NAME}=forged.1.abc`)
      .expect(200);
    await request(server)
      .get('/')
      .set('Cookie', `${env.CART_COOKIE_NAME}=forged.2.def`)
      .expect(429);
  });

  it('keys a signed-in customer on the customer, whatever cart cookie comes along', () => {
    const asCustomer = {
      auth: { realm: 'CUSTOMER', principalId: 'cus_1' },
      cookies: { [env.CART_COOKIE_NAME]: 'forged.1.abc' },
      ip: '198.51.100.4',
    } as unknown as Request;
    const guest = {
      cookies: {
        [env.CART_COOKIE_NAME]: decodeURIComponent(
          guestCookie('guestsessionthird00003').split('=')[1]!,
        ),
      },
      ip: '198.51.100.4',
    } as unknown as Request;
    const anonymous = { cookies: {}, ip: '198.51.100.4' } as unknown as Request;

    expect(principalKey(asCustomer)).toBe('c:cus_1');
    expect(principalKey(guest)).toMatch(/^s:/);
    // The session id never sits in a key in clear.
    expect(principalKey(guest)).not.toContain('guestsessionthird00003');
    expect(principalKey(anonymous)).toBe('ip:198.51.100.4');
  });

  it('keys an IPv6 client by its /64', () => {
    expect(clientKey('2001:db8:85a3:1::7')).toBe('2001:db8:85a3:1::/64');
    expect(clientKey('2001:db8:85a3:1:ffff::9')).toBe('2001:db8:85a3:1::/64');
    expect(clientKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(clientKey('203.0.113.9')).toBe('203.0.113.9');
  });
});

describe('the production guard', () => {
  const base = {
    JWT_ACCESS_SECRET: 'a'.repeat(40),
    JWT_REFRESH_SECRET: 'b'.repeat(40),
    ADMIN_JWT_ACCESS_SECRET: 'c'.repeat(40),
    ADMIN_JWT_REFRESH_SECRET: 'd'.repeat(40),
    CART_COOKIE_SECRET: 'e'.repeat(40),
    MEDIA_SIGNING_SECRET: 'f'.repeat(40),
    ADMIN_SEED_PASSWORD: 'Real-Password-2026',
    ADMIN_SEED_EMAIL: 'owner@example.com',
  };

  it('accepts INTERNAL_SSR_TOKEN unset, and a real one', () => {
    expect(findPlaceholderSecrets(base, new Map())).toEqual([]);
    expect(findPlaceholderSecrets({ ...base, INTERNAL_SSR_TOKEN: TOKEN }, new Map())).toEqual([]);
  });

  it('refuses a short one and a shipped placeholder', () => {
    expect(findPlaceholderSecrets({ ...base, INTERNAL_SSR_TOKEN: 'short' }, new Map())).toEqual([
      { key: 'INTERNAL_SSR_TOKEN', reason: 'too short to be a real secret' },
    ]);
    expect(
      findPlaceholderSecrets(
        { ...base, INTERNAL_SSR_TOKEN: TOKEN },
        new Map([['INTERNAL_SSR_TOKEN', TOKEN]]),
      ),
    ).toEqual([{ key: 'INTERNAL_SSR_TOKEN', reason: 'still the placeholder from .env.example' }]);
  });
});
