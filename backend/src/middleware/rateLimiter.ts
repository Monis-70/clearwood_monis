import type { Request } from 'express';
import rateLimit, { type RateLimitRequestHandler } from 'express-rate-limit';

import { env, isTest } from '../config/env';
import { AppError } from '../utils/AppError';

import { clientKey, isTrustedSsrRequest } from './rateLimitKeys';
import { rateLimitStore } from './rateLimitStore';

export interface ApiRateLimiterOptions {
  limit: number;
  windowMs: number;
  /** BC-5: `INTERNAL_SSR_TOKEN`; unset means nothing is ever skipped. */
  internalToken: string | undefined;
  /** The suite skips every limiter; a test exercising this one passes false. */
  skipInTest: boolean;
}

/**
 * R10 — the global per-client guard in front of /api. The one exception is a server render from
 * the storefront on this machine (BC-5, `isTrustedSsrRequest`): token AND loopback socket. With
 * `INTERNAL_SSR_TOKEN` unset it counts exactly as it always did. The named limiters
 * (`authRateLimit`) are never skipped.
 */
export function createApiRateLimiter(options: ApiRateLimiterOptions): RateLimitRequestHandler {
  return rateLimit({
    windowMs: options.windowMs,
    limit: options.limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    store: rateLimitStore('api'),
    // IPv6 clients by their /64, so rotating addresses inside one allocation buys nothing (A-019).
    keyGenerator: (req: Request) => clientKey(req.ip),
    skip: (req: Request) =>
      (options.skipInTest && isTest) || isTrustedSsrRequest(req, options.internalToken),
    handler: (_req, _res, next) => {
      next(
        AppError.tooManyRequests(
          `Too many requests — the limit is ${options.limit} per ${Math.round(
            options.windowMs / 1000,
          )}s.`,
        ),
      );
    },
  });
}

export const apiRateLimiter: RateLimitRequestHandler = createApiRateLimiter({
  limit: env.RATE_LIMIT_MAX,
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  internalToken: env.INTERNAL_SSR_TOKEN,
  skipInTest: true,
});
