import type { NextFunction, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';

import { env, isTest } from '../config/env';
import { AppError } from '../utils/AppError';

import { canonicalIdentifier, clientKey, digest, principalKey } from './rateLimitKeys';
import { rateLimitStore } from './rateLimitStore';

/**
 * Named limiters: credential endpoints, public forms and lookups, shopping actions.
 *
 * A credential limiter keys on the client (IPv4, or IPv6 by /64) and the CANONICAL identifier the
 * route acts on, read from the body AFTER validation (A-019): trimmed, lower-cased emails and
 * normalised phone numbers, so padding, case or formatting cannot buy a fresh allowance, and the
 * credential schemas are strict, so a decoy field is refused rather than keyed on. OTP
 * verification also keeps one bucket per destination alone, whatever the client; password sign-in
 * does not, since a bucket per account from every client is a lever to keep its owner out (A-020).
 * Identifiers and tokens are digested: no key holds one in clear.
 */

export type RateLimitKeyMode = 'ip' | 'ip+identifier' | 'principal';

/** The identifier each credential route acts on, from its validated body. */
export const IDENTIFY = {
  email: (body: Record<string, unknown>) => body.email,
  /** Register and OTP request: the email if given, else the phone. */
  contact: (body: Record<string, unknown>) => body.email ?? body.phone,
  /** Customer sign-in: an email or a phone number in one field. */
  identifier: (body: Record<string, unknown>) => body.identifier,
  destination: (body: Record<string, unknown>) => body.destination,
  token: (body: Record<string, unknown>) => body.token,
} satisfies Record<string, (body: Record<string, unknown>) => unknown>;

type Identify = (body: Record<string, unknown>) => unknown;

export interface AuthRateLimitOptions {
  /**
   * `ip+identifier` (when `identify` is given): the credential rule above. `ip`: a public form or
   * lookup, keyed on the client alone - what it carries is typed by the sender, and rotating it
   * must not buy a fresh allowance. `principal` (BC-5): the shopper - customer or admin, verified
   * guest cart, else the client.
   */
  keyBy?: RateLimitKeyMode;
  identify?: Identify;
  /**
   * Also count per identifier alone, whatever the client (OTP verification). Never on an account's
   * sign-in: anyone could use it up and keep the owner out (A-020).
   */
  identifierOnly?: boolean;
}

/** What the environment decides; tests pass their own to exercise a limiter directly. */
export interface RateLimitTuning {
  limit: number;
  windowMs: number;
  /** The suite skips every limiter, so concurrency tests are not throttled. */
  skip: () => boolean;
}

/** Read by `tests/rate-limit-credentials.test.ts` to prove how every route is limited. */
export interface RateLimitMeta {
  bucket: string;
  keyBy: RateLimitKeyMode;
  identifierOnly: boolean;
}

export const RATE_LIMIT_META = 'clearwoodRateLimit';

const defaultTuning = (): RateLimitTuning => ({
  limit: env.AUTH_RATE_LIMIT_MAX,
  windowMs: env.AUTH_RATE_LIMIT_WINDOW_MS,
  skip: () => isTest,
});

function modeOf(options: AuthRateLimitOptions): RateLimitKeyMode {
  return options.keyBy ?? (options.identify ? 'ip+identifier' : 'ip');
}

function identifierOf(req: { body?: unknown }, identify: Identify | undefined): string | null {
  if (!identify) return null;
  return canonicalIdentifier(identify((req.body ?? {}) as Record<string, unknown>));
}

/** The bucket key a request is counted under (`identifierOnly` has a second one, below). */
export function rateLimitKey(
  bucket: string,
  req: Pick<Request, 'ip' | 'body'> & Partial<Pick<Request, 'auth' | 'cookies'>>,
  options: AuthRateLimitOptions = {},
): string {
  switch (modeOf(options)) {
    case 'principal':
      return `${bucket}:${principalKey(req as Pick<Request, 'auth' | 'cookies' | 'ip'>)}`;
    case 'ip':
      return `${bucket}:${clientKey(req.ip)}`;
    case 'ip+identifier': {
      const identifier = identifierOf(req, options.identify);
      return `${bucket}:${clientKey(req.ip)}:${identifier ? digest(identifier) : '-'}`;
    }
  }
}

function tooMany(tuning: RateLimitTuning) {
  return (_req: Request, _res: Response, next: NextFunction): void => {
    next(
      AppError.tooManyRequests(
        `Too many attempts — try again in ${Math.round(tuning.windowMs / 1000)}s.`,
      ),
    );
  };
}

/**
 * A named limiter (see the file comment). Never skipped for the trusted SSR token: only the
 * global API limiter is (BC-5). Mount it AFTER `validate()` when it keys on an identifier.
 */
export function createAuthRateLimit(
  bucket: string,
  options: AuthRateLimitOptions = {},
  tuning: RateLimitTuning = defaultTuning(),
): RequestHandler {
  const common = {
    windowMs: tuning.windowMs,
    limit: tuning.limit,
    standardHeaders: 'draft-7' as const,
    legacyHeaders: false,
    skip: tuning.skip,
    handler: tooMany(tuning),
  };

  const byClient = rateLimit({
    ...common,
    store: rateLimitStore(`auth:${bucket}`),
    keyGenerator: (req) => rateLimitKey(bucket, req, options),
  });

  const byIdentifier = options.identifierOnly
    ? rateLimit({
        ...common,
        store: rateLimitStore(`auth:${bucket}:id`),
        // No identifier, no identifier bucket: the client bucket above still counts it.
        skip: (req) => tuning.skip() || identifierOf(req, options.identify) === null,
        keyGenerator: (req) => `${bucket}:id:${digest(identifierOf(req, options.identify)!)}`,
      })
    : null;

  const middleware: RequestHandler = byIdentifier
    ? (req, res, next) =>
        byClient(req, res, (error?: unknown) =>
          error === undefined ? byIdentifier(req, res, next) : next(error),
        )
    : byClient;

  const meta: RateLimitMeta = {
    bucket,
    keyBy: modeOf(options),
    identifierOnly: Boolean(byIdentifier),
  };
  return Object.assign(middleware, { [RATE_LIMIT_META]: meta });
}

export function authRateLimit(bucket: string, options: AuthRateLimitOptions = {}): RequestHandler {
  return createAuthRateLimit(bucket, options);
}
