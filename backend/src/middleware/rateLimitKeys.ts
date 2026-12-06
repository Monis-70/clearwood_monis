import { createHash, timingSafeEqual } from 'node:crypto';
import { isIPv6 } from 'node:net';

import type { Request } from 'express';

import { env } from '../config/env';
import { parseCartCookie } from '../modules/cart/cartIdentity';

/**
 * Who a rate-limit bucket belongs to (BC-5, AUDIT A-058). Every key is built here so the limiters
 * cannot disagree about it, and none of them ever holds a secret in clear.
 */

/** The socket peers that are this machine: nginx and the storefront's server, never a shopper. */
const LOOPBACK_SOCKETS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export const INTERNAL_HEADER = 'x-cw-internal';

export function isLoopbackSocket(req: Pick<Request, 'socket'>): boolean {
  return LOOPBACK_SOCKETS.has(req.socket?.remoteAddress ?? '');
}

/**
 * BC-5 - a server render from the storefront on this machine. True only when ALL three hold: the
 * token is configured; `x-cw-internal` equals it (constant time, equal lengths); and the TCP peer
 * is loopback. The socket is checked, never `req.ip`, so `X-Forwarded-For` cannot fake it; nginx
 * strips the header from every public request (`proxy_set_header X-CW-Internal "";`).
 */
export function isTrustedSsrRequest(
  req: Pick<Request, 'socket' | 'headers'>,
  token: string | undefined,
): boolean {
  if (!token) return false;

  const sent = req.headers[INTERNAL_HEADER];
  if (typeof sent !== 'string') return false;

  const expected = Buffer.from(token);
  const provided = Buffer.from(sent);
  // The length is not a secret; timingSafeEqual throws on unequal lengths.
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return false;

  return isLoopbackSocket(req);
}

/**
 * The client a request comes from: an IPv4 address as is, an IPv6 address by its /64 (one
 * subscriber's allocation, which rotating addresses inside it cannot escape).
 */
export function clientKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!isIPv6(ip)) return ip;

  const [head = '', tail = ''] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::')
    ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
    : left;
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/** A short, stable stand-in for a value that must not sit in a key in clear. */
export function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 22);
}

/**
 * A credential identifier the way the account stores it (A-019): trimmed; an email lower-cased; a
 * phone number without spaces, brackets, dashes or a leading `+` (as `phoneSchema` stores it).
 * Anything else - a reset token, say - is kept exactly, case and all. `null` when absent.
 */
export function canonicalIdentifier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  if (value.includes('@')) return value.toLowerCase();

  const phone = value.replace(/[\s()-]/g, '').replace(/^\+/, '');
  return /^[0-9]{6,15}$/.test(phone) ? phone : value;
}

/**
 * BC-5 - the shopper behind a shopping action: the customer when signed in, else the guest cart
 * proven by a valid signed `cw_cart` cookie, else the client IP. Shoppers behind one carrier NAT
 * get a budget each; a forged or expired cookie is no identity at all and counts against the IP.
 * A signed-in admin (change-password) is keyed on the admin.
 */
export function principalKey(req: Pick<Request, 'auth' | 'cookies' | 'ip'>): string {
  if (req.auth?.realm === 'CUSTOMER') return `c:${req.auth.principalId}`;
  if (req.auth?.realm === 'ADMIN') return `a:${req.auth.principalId}`;

  const sessionId = parseCartCookie(req.cookies?.[env.CART_COOKIE_NAME] as string | undefined);
  if (sessionId) return `s:${digest(sessionId)}`;

  return `ip:${clientKey(req.ip)}`;
}
