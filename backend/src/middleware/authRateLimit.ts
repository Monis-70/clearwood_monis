import type { RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';

import { env, isTest } from '../config/env';
import { AppError } from '../utils/AppError';

import { principalKey } from './rateLimitKeys';
import { rateLimitStore } from './rateLimitStore';

/**
 * The limiter's bucket key. Credential endpoints key on ip + the identifier being attacked, so one
 * abusive client cannot lock every account and one targeted account cannot be sprayed from one IP.
 * A public form (`byIdentifier: false`) keys on the client alone: its "identifier" is whatever the
 * sender typed, and rotating it must not buy a fresh allowance.
 */
export function rateLimitKey(
  bucket: string,
  req: { ip?: string | undefined; body?: unknown },
  byIdentifier = true,
): string {
  if (!byIdentifier) return `${bucket}:${req.ip ?? 'unknown'}`;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const identifier =
    body.email ?? body.identifier ?? body.phone ?? body.destination ?? body.token ?? '';
  return `${bucket}:${req.ip ?? 'unknown'}:${String(identifier).toLowerCase().slice(0, 120)}`;
}

export interface AuthRateLimitOptions {
  /**
   * `ip+identifier` (the default): the credential rule above. `principal` (BC-5): the shopper -
   * customer, verified guest cart, else IP - for shopping actions behind a carrier NAT.
   */
  keyBy?: 'ip+identifier' | 'principal';
  /** `false`: a public form, keyed on the client alone. */
  byIdentifier?: boolean;
}

/** What the environment decides; tests pass their own to exercise a limiter directly. */
export interface RateLimitTuning {
  limit: number;
  windowMs: number;
  /** The suite skips every limiter, so concurrency tests are not throttled. */
  skip: () => boolean;
}

const defaultTuning = (): RateLimitTuning => ({
  limit: env.AUTH_RATE_LIMIT_MAX,
  windowMs: env.AUTH_RATE_LIMIT_WINDOW_MS,
  skip: () => isTest,
});

/**
 * A named limiter for credential endpoints, public forms and shopping actions (see rateLimitKey
 * and `keyBy`). Never skipped for the trusted SSR token: only the global API limiter is (BC-5).
 */
export function createAuthRateLimit(
  bucket: string,
  options: AuthRateLimitOptions = {},
  tuning: RateLimitTuning = defaultTuning(),
): RequestHandler {
  return rateLimit({
    windowMs: tuning.windowMs,
    limit: tuning.limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    store: rateLimitStore(`auth:${bucket}`),
    skip: tuning.skip,
    keyGenerator: (req) =>
      options.keyBy === 'principal'
        ? `${bucket}:${principalKey(req)}`
        : rateLimitKey(bucket, req, options.byIdentifier ?? true),
    handler: (_req, _res, next) => {
      next(
        AppError.tooManyRequests(
          `Too many attempts — try again in ${Math.round(tuning.windowMs / 1000)}s.`,
        ),
      );
    },
  });
}

export function authRateLimit(bucket: string, options: AuthRateLimitOptions = {}): RequestHandler {
  return createAuthRateLimit(bucket, options);
}
