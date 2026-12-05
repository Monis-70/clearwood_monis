import { createHash } from 'node:crypto';

import type { Request, Response } from 'express';

export interface CacheHeaderOptions {
  maxAgeSeconds: number;
  /** Added to anonymous answers only: a browser may show a stale copy while it revalidates. */
  staleWhileRevalidateSeconds?: number;
  /** The answer was chosen by a device inferred from the User-Agent (BC-7). */
  variesOnUserAgent?: boolean;
}

/**
 * The HTTP caching contract of every cacheable public read (BC-7, AUDIT A-102).
 *
 * A weak ETag over the payload, honoured with a 304. `Cache-Control` is `public` for an anonymous
 * request and `private` (same max-age) as soon as the request is signed in, because a signed-in
 * shopper's prices are their group's: a shared cache must never hand them to anybody else. An
 * answer whose device came from the User-Agent says `Vary: User-Agent`, so a shared cache cannot
 * serve the mobile layout to a desktop. Returns true when the 304 has been sent.
 */
export function sendCacheHeaders(
  req: Request,
  res: Response,
  body: unknown,
  options: CacheHeaderOptions,
): boolean {
  const etag = `W/"${createHash('sha1').update(JSON.stringify(body)).digest('base64url')}"`;
  const maxAge = `max-age=${options.maxAgeSeconds}`;

  res.setHeader('ETag', etag);
  res.setHeader(
    'Cache-Control',
    req.auth
      ? `private, ${maxAge}`
      : options.staleWhileRevalidateSeconds
        ? `public, ${maxAge}, stale-while-revalidate=${options.staleWhileRevalidateSeconds}`
        : `public, ${maxAge}`,
  );
  if (options.variesOnUserAgent) res.vary('User-Agent');

  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return true;
  }
  return false;
}
