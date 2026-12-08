import { createHash } from 'node:crypto';

import type { IdempotencyKey } from '@prisma/client';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { env } from '../config/env';
import { logger } from '../config/logger';
import { idempotencyKeyRepository } from '../repositories/idempotencyKey.repository';
import { AppError } from '../utils/AppError';
import { isUniqueViolation } from '../utils/prismaErrors';

/**
 * Optional `Idempotency-Key` support for mutations that would otherwise duplicate work when a
 * client retries (product create/duplicate, stock adjustment, bulk actions, import commit).
 *
 * Contract:
 *  - the key is scoped per principal + route, so two admins may use the same key safely;
 *  - the first request runs normally and its response body is stored until `expiresAt`;
 *  - a retry with the SAME key and SAME payload replays the stored response with
 *    `Idempotent-Replay: true` and never re-executes the handler;
 *  - the same key with a DIFFERENT payload is a client bug and is rejected with 409;
 *  - a request that is still running answers 409 IDEMPOTENCY_IN_PROGRESS rather than racing -
 *    including a twin that read "no such key" at the same moment and lost the insert (A-003);
 *  - failures (4xx/5xx) release the key so the caller can correct the request and retry.
 */

const HEADER = 'idempotency-key';
const REPLAY_HEADER = 'Idempotent-Replay';
const DEFAULT_WAIT_MS = 2_000;

interface Claim {
  scope: string;
  key: string;
  principalId: string | null;
  requestHash: string;
  waitMs: number;
}

function hashPayload(req: Request): string {
  return createHash('sha256')
    .update(JSON.stringify({ body: req.body ?? null, query: req.query ?? null }))
    .digest('hex');
}

/**
 * `waitMs` is how long a twin waits for the first request's outcome before answering
 * IDEMPOTENCY_IN_PROGRESS; raise it for a handler that legitimately takes longer (placing an order).
 * `required` refuses a request without a key (422): for an action that records money, where a
 * retried click must never be a second record.
 */
export function idempotency(
  scope: string,
  options: { waitMs?: number; required?: boolean } = {},
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.get(HEADER);
    if (!key) {
      if (options.required) {
        next(
          AppError.validation('This action needs an Idempotency-Key header', { header: HEADER }),
        );
        return;
      }
      next();
      return;
    }

    if (key.length < 8 || key.length > 200) {
      next(
        AppError.validation('Idempotency-Key must be between 8 and 200 characters', {
          header: HEADER,
        }),
      );
      return;
    }

    void run(req, res, next, {
      scope,
      key,
      principalId: req.auth?.principalId ?? null,
      requestHash: hashPayload(req),
      waitMs: options.waitMs ?? DEFAULT_WAIT_MS,
    });
  };
}

async function run(req: Request, res: Response, next: NextFunction, claim: Claim): Promise<void> {
  const { scope, key } = claim;
  const expiresAt = new Date(Date.now() + env.IDEMPOTENCY_TTL_HOURS * 3_600_000);

  try {
    const existing = await idempotencyKeyRepository.find(scope, key);

    if (existing && existing.expiresAt.getTime() > Date.now()) {
      await answerTwin(res, next, existing, claim);
      return;
    }

    if (existing) await idempotencyKeyRepository.removeById(existing.id);

    await idempotencyKeyRepository.create({
      key,
      scope,
      principalType: req.auth?.principalType ?? 'SYSTEM',
      principalId: claim.principalId,
      method: req.method,
      path: req.originalUrl.split('?')[0] ?? req.path,
      requestHash: claim.requestHash,
      status: 'IN_PROGRESS',
      expiresAt,
    });
  } catch (error) {
    if (isUniqueViolation(error, 'scope')) {
      // A twin read "no such key" at the same moment and won the insert: it is running now, so
      // this request answers as its twin and never reaches the handler a second time (A-003).
      await answerLostClaim(res, next, claim);
      return;
    }

    // A broken ledger must never block a legitimate write; fall through without replay support.
    logger.error({ err: error, scope, key }, 'idempotency ledger unavailable');
    next();
    return;
  }

  captureResponse(req, res, scope, key);
  next();
}

async function answerLostClaim(res: Response, next: NextFunction, claim: Claim): Promise<void> {
  try {
    const winner = await idempotencyKeyRepository.find(claim.scope, claim.key);
    if (winner) {
      await answerTwin(res, next, winner, claim);
      return;
    }
  } catch (error) {
    logger.error({ err: error, scope: claim.scope, key: claim.key }, 'idempotency twin unreadable');
  }

  // The winner already failed and released the key; the caller retries with nothing to replay.
  next(inProgress(claim));
}

/** A key already on record: replay its outcome, wait for it, or refuse. */
async function answerTwin(
  res: Response,
  next: NextFunction,
  existing: IdempotencyKey,
  claim: Claim,
): Promise<void> {
  if (existing.principalId !== claim.principalId || existing.requestHash !== claim.requestHash) {
    next(
      new AppError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used with a different request',
        { key: claim.key, scope: claim.scope },
      ),
    );
    return;
  }

  // The outcome is written after the first response is flushed, so a retry that arrives in that
  // window waits for it rather than being told the key is busy.
  const settled =
    existing.status === 'IN_PROGRESS'
      ? await waitForOutcome(claim.scope, claim.key, claim.waitMs)
      : existing;

  if (!settled || settled.status === 'IN_PROGRESS') {
    next(inProgress(claim));
    return;
  }

  res.setHeader(REPLAY_HEADER, 'true');
  res.status(settled.responseStatus ?? 200).json(JSON.parse(settled.responseJson ?? 'null'));
}

function inProgress(claim: Claim): AppError {
  return new AppError(
    409,
    'IDEMPOTENCY_IN_PROGRESS',
    'An identical request is still being processed',
    { key: claim.key, scope: claim.scope },
  );
}

/** Polls, backing off, for a concurrent request's outcome so a retry replays instead of 409ing. */
async function waitForOutcome(
  scope: string,
  key: string,
  timeoutMs: number,
): Promise<IdempotencyKey | null> {
  const deadline = Date.now() + timeoutMs;
  let delay = 25;

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 250);

    const row = await idempotencyKeyRepository.find(scope, key);
    if (!row || row.status !== 'IN_PROGRESS') return row;
  }
  return null;
}

/** Records the outcome once the response is on the wire. */
function captureResponse(req: Request, res: Response, scope: string, key: string): void {
  const originalJson = res.json.bind(res);
  let captured: unknown = null;

  res.json = (body: unknown) => {
    captured = body;
    return originalJson(body);
  };

  res.on('finish', () => {
    const settled =
      res.statusCode >= 200 && res.statusCode < 300
        ? idempotencyKeyRepository.complete(
            scope,
            key,
            res.statusCode,
            JSON.stringify(captured ?? null),
          )
        : // Not a success: drop the key so the caller can fix the request and retry.
          idempotencyKeyRepository.release(scope, key);

    void settled.catch((error: unknown) =>
      logger.error({ err: error, scope, key }, 'failed to settle idempotency key'),
    );
  });
}

/**
 * Housekeeping for expired rows: one bounded batch, the `retention-purge` job's IdempotencyKey step
 * (A-114). Answers how many rows went.
 */
export async function purgeExpiredIdempotencyKeys(
  now: Date = new Date(),
  limit = 500,
): Promise<number> {
  return idempotencyKeyRepository.purgeExpired(now, limit);
}
