import { isIP } from 'node:net';

import type { AuthRealm } from '@shared/enums';

/**
 * A-021 (ADM-44) - which browser origins each realm answers.
 *
 * The admin realm (`/api/v1/admin/**`) answers the admin panel's origins only, and every other
 * `/api/v1` route the storefront's only: a script on the storefront can never read an admin
 * response, nor one on the admin a shopper's. A request without an `Origin` header is no
 * browser's (the storefront's server, curl, the health checks) and is not concerned.
 *
 * The keys, all exact origins (`scheme://host[:port]`, no path, no trailing slash):
 *   - `ADMIN_ORIGIN` and `ADMIN_ORIGINS` (comma-separated): the admin realm's origins;
 *   - `WEB_ORIGIN` and `WEB_ORIGINS`: the storefront's (the CUSTOMER realm);
 *   - `CORS_ORIGINS`, optional: when set, an origin must also be listed there to be answered at
 *     all - it narrows, it never adds (a process that serves one client only).
 *
 * Pure: `env.ts` refuses a contradiction at boot with it, `realm.config.ts` holds the lists and
 * `middleware/realmCors.ts` decides each request.
 */

export interface OriginSettings {
  ADMIN_ORIGIN: string;
  WEB_ORIGIN: string;
  ADMIN_ORIGINS: readonly string[];
  WEB_ORIGINS: readonly string[];
  CORS_ORIGINS?: readonly string[] | undefined;
  /** The admin session cookies' Domain; `localhost` sets none (`cookie.service`). */
  ADMIN_COOKIE_DOMAIN?: string | undefined;
}

export interface OriginIssue {
  key: keyof OriginSettings;
  message: string;
}

const BOTH_REALMS: readonly AuthRealm[] = ['ADMIN', 'CUSTOMER'];

/**
 * The storefront routes the admin panel reads too (its `EXTERNAL_ROUTES_USED`,
 * `admin_clearwood/src/config/api-coverage.ts`): the version on System status, the live search
 * test on Synonyms, "Check this old URL" on redirect panels, and "What customers see" on a
 * product's gallery. Public reads, listed one by one; every other storefront route refuses the
 * admin's origin, as every admin route refuses the storefront's.
 */
const STOREFRONT_READS_OF_THE_ADMIN: readonly RegExp[] = [
  /^\/version$/,
  /^\/search$/,
  /^\/catalog\/resolve$/,
  /^\/catalog\/products\/[^/]+\/gallery$/,
];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Comma-separated origins as written in the environment; blanks dropped. */
export function originList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** `scheme://host[:port]` exactly as a browser sends it in `Origin`: http(s), lower case, no path. */
export function isExactOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value;
  } catch {
    return false;
  }
}

/** localhost (and its subdomains), 127.0.0.0/8, ::1 and the unspecified addresses. */
export function isLocalOrigin(origin: string): boolean {
  let host: string;
  try {
    host = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (isIP(host) === 4) return host.startsWith('127.') || host === '0.0.0.0';
  return host === '::1' || host === '::';
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** Whether a cookie set with `Domain=domain` goes with requests to `origin` (RFC 6265 5.1.3). */
export function cookieDomainCovers(domain: string, origin: string): boolean {
  const scope = domain.trim().toLowerCase().replace(/^\./, '');
  if (scope === '' || scope === 'localhost') return false;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === scope || host.endsWith(`.${scope}`);
  } catch {
    return false;
  }
}

/** Each realm's origins: its single key first, then its list. */
export function realmOrigins(settings: OriginSettings): Record<AuthRealm, string[]> {
  return {
    ADMIN: unique([settings.ADMIN_ORIGIN, ...settings.ADMIN_ORIGINS]),
    CUSTOMER: unique([settings.WEB_ORIGIN, ...settings.WEB_ORIGINS]),
  };
}

/**
 * What makes the origin keys contradict each other; `env.ts` refuses to boot on any of it, in
 * every environment: an entry that is not an exact origin (it would never match a browser's
 * `Origin`), an origin in both realms (the hole A-021 closes), a `CORS_ORIGINS` entry no realm
 * lists (it would be refused on every route while its operator believes it allowed), and an admin
 * cookie domain that covers a storefront origin: a page's request through its own host's `/api`
 * proxy carries no `Origin`, so the cookie's scope is all that keeps the admin session off it.
 */
export function findOriginConflicts(settings: OriginSettings): OriginIssue[] {
  const issues: OriginIssue[] = [];
  const entries: [OriginIssue['key'], readonly string[]][] = [
    ['ADMIN_ORIGIN', [settings.ADMIN_ORIGIN]],
    ['ADMIN_ORIGINS', settings.ADMIN_ORIGINS],
    ['WEB_ORIGIN', [settings.WEB_ORIGIN]],
    ['WEB_ORIGINS', settings.WEB_ORIGINS],
    ['CORS_ORIGINS', settings.CORS_ORIGINS ?? []],
  ];

  for (const [key, values] of entries) {
    for (const value of values) {
      if (!isExactOrigin(value)) {
        issues.push({
          key,
          message: `"${value}" is not an exact origin - write scheme://host[:port], no path, no trailing slash, never *`,
        });
      }
    }
  }

  const realms = realmOrigins(settings);
  for (const origin of realms.ADMIN.filter((value) => realms.CUSTOMER.includes(value))) {
    issues.push({
      key: settings.ADMIN_ORIGIN === origin ? 'ADMIN_ORIGIN' : 'ADMIN_ORIGINS',
      message: `${origin} is also a storefront origin (WEB_ORIGIN, WEB_ORIGINS) - an origin belongs to one realm`,
    });
  }

  for (const origin of settings.CORS_ORIGINS ?? []) {
    if (!realms.ADMIN.includes(origin) && !realms.CUSTOMER.includes(origin)) {
      issues.push({
        key: 'CORS_ORIGINS',
        message: `${origin} is neither an admin nor a storefront origin - add it to ADMIN_ORIGINS or WEB_ORIGINS`,
      });
    }
  }

  const adminCookieDomain = settings.ADMIN_COOKIE_DOMAIN ?? '';
  for (const origin of realms.CUSTOMER) {
    if (cookieDomainCovers(adminCookieDomain, origin)) {
      issues.push({
        key: 'ADMIN_COOKIE_DOMAIN',
        message: `${adminCookieDomain} covers the storefront origin ${origin} - the admin's session cookies would go with its requests; use the admin's own host`,
      });
    }
  }

  return issues;
}

/**
 * The realms whose origins may call `method path`. Express routes case-insensitively and forgives
 * one trailing slash, so the path is read the same way.
 *   - `/api/v1/admin` and below: the admin realm;
 *   - the storefront reads the admin makes too (`STOREFRONT_READS_OF_THE_ADMIN`): both;
 *   - every other `/api/v1` route (webhooks included): the storefront's;
 *   - outside the API (health, media, docs, sitemaps): both, as before - nothing there reads a
 *     session.
 */
export function realmsForRequest(
  apiPrefix: string,
  method: string,
  path: string,
): readonly AuthRealm[] {
  const prefix = apiPrefix.toLowerCase().replace(/\/+$/, '');
  const lower = path.toLowerCase();
  if (lower !== prefix && !lower.startsWith(`${prefix}/`)) return BOTH_REALMS;

  const route = lower.slice(prefix.length).replace(/\/$/, '');
  if (route === '/admin' || route.startsWith('/admin/')) return ['ADMIN'];

  const read = READ_METHODS.has(method.toUpperCase());
  if (read && STOREFRONT_READS_OF_THE_ADMIN.some((pattern) => pattern.test(route))) {
    return BOTH_REALMS;
  }
  return ['CUSTOMER'];
}
