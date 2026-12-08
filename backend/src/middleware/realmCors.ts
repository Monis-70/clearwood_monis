import cors, { type CorsOptions } from 'cors';
import type { Request } from 'express';

import { env } from '../config/env';
import { realmsForRequest } from '../config/origins';
import { realmConfig } from '../modules/auth/realm.config';
import { AppError } from '../utils/AppError';

/** R10 - credentials are sent, so the allowlist is explicit and `*` is never acceptable. */
const CORS_OPTIONS: CorsOptions = {
  // Reflects the request's origin, once `answers` has let it through.
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Request-Id',
    'X-CSRF-Token',
    // Without this the browser cannot send the key at all, and a retried checkout would place a
    // second order.
    'Idempotency-Key',
    // Cart writes may carry the version the shopper saw (BC-24).
    'If-Match',
  ],
  exposedHeaders: ['X-Request-Id'],
  maxAge: 600,
};

/**
 * A-021: a browser on `origin` may call this route when the origin is one of the route's realm's
 * (`realmConfig(realm).allowedOrigins`) and, while CORS_ORIGINS narrows, listed there too.
 */
function answers(req: Request, origin: string): boolean {
  if (env.CORS_ORIGINS && !env.CORS_ORIGINS.includes(origin)) return false;
  return realmsForRequest(env.API_PREFIX, req.method, req.path).some((realm) =>
    realmConfig(realm).allowedOrigins.includes(origin),
  );
}

/**
 * R10 and A-021 - CORS per realm. A request without an Origin (curl, a server, a same-origin GET)
 * is no cross-origin browser call and passes. Any other origin must belong to the route's realm,
 * or the request - preflight included - is refused with 403 `CORS_ORIGIN_NOT_ALLOWED` before any
 * route runs, and without `Access-Control-Allow-Origin`.
 */
export const realmCors = cors<Request>((req, callback) => {
  const origin = req.headers.origin;
  if (origin && !answers(req, origin)) {
    callback(new AppError(403, 'CORS_ORIGIN_NOT_ALLOWED', `Origin ${origin} is not allowed`));
    return;
  }
  callback(null, CORS_OPTIONS);
});
