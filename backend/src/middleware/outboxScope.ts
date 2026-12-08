import type { NextFunction, Request, Response } from 'express';

import { env } from '../config/env';
import { outbox } from '../events/outbox';

/**
 * A-129 - the outbox's fast path. What the request's transactions enqueued is delivered by this
 * process once the response has been sent, within OUTBOX_FAST_PATH_BUDGET_MS and leaving
 * worker-only topics to the worker, so it never delays the answer; anything it does not finish,
 * the worker's `outbox-drain` job delivers.
 */
export function outboxRequestScope(_req: Request, res: Response, next: NextFunction): void {
  outbox.requestScope(res, next, env.OUTBOX_FAST_PATH_BUDGET_MS);
}
