import { isIP } from 'node:net';

import type { Request } from 'express';

import { clip, IP_MAX, REFERRER_MAX, USER_AGENT_MAX } from '../db/columnSizes';

/**
 * What a request says about itself, ready to be written next to whatever it did (AUDIT A-023).
 *
 * The ONE place it is read from a request: sign-in, sessions, the audit trail, checkout,
 * enquiries, one-time codes and search all take it from here. Each value fits every column that
 * keeps it (`db/columnSizes.ts`), so a long header can never fail the write it rides on.
 */
export interface RequestContext {
  /** The `x-request-id` the requestId middleware settled on, also returned as `traceId`. */
  requestId: string | null;
  /**
   * The caller's address: `req.ip` (TRUST_PROXY decides whose X-Forwarded-For counts) when it is
   * a real IPv4 or IPv6 address, else null - never whatever text a forwarded-for header carried.
   */
  ip: string | null;
  /** The User-Agent, its first `USER_AGENT_MAX` characters. */
  userAgent: string | null;
  /** The Referer, its first `REFERRER_MAX` characters. */
  referrer: string | null;
}

/** `raw` when it is an IPv4 or IPv6 address short enough for an address column, else null. */
export function validIp(raw: string | null | undefined): string | null {
  if (!raw || raw.length > IP_MAX) return null;
  return isIP(raw) === 0 ? null : raw;
}

export function requestContext(req: Request): RequestContext {
  return {
    requestId: req.requestId ?? null,
    ip: validIp(req.ip ?? req.socket?.remoteAddress),
    userAgent: clip(req.get('user-agent'), USER_AGENT_MAX),
    referrer: clip(req.get('referer'), REFERRER_MAX),
  };
}
