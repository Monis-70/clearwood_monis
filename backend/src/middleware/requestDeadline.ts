import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { env } from '../config/env';
import { logger } from '../config/logger';
import { ClientClosedError, DeadlineExceededError, openDeadline } from '../utils/deadline';

/**
 * A-132 (S7) - every request runs under a deadline (`REQUEST_DEADLINE_MS`, well under the proxy's
 * 60 s), held in its async context (`utils/deadline.ts`). Its signal aborts at the deadline, or as
 * soon as the client goes away before the answer; every outbound call takes it, so a slow provider
 * can no longer keep working for a client that gave up (or retried).
 *
 * The request itself is never answered by the timer: what it already wrote would be invisible to
 * the client, which would retry it. Answered, the deadline is released.
 */
export function createRequestDeadline(deadlineMs: number): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const handle = openDeadline(deadlineMs);

    handle.deadline.signal.addEventListener(
      'abort',
      () => {
        const reason: unknown = handle.deadline.signal.reason;
        const fields = { requestId: req.requestId, method: req.method, url: req.originalUrl };
        if (reason instanceof DeadlineExceededError) {
          logger.warn({ ...fields, deadlineMs }, 'request passed its deadline');
        } else {
          logger.debug(fields, 'client went away before the answer');
        }
      },
      { once: true },
    );

    res.once('finish', () => handle.release());
    res.once('close', () => {
      if (res.writableFinished) handle.release();
      else handle.abort(new ClientClosedError());
    });

    handle.run(next);
  };
}

export const requestDeadline: RequestHandler = createRequestDeadline(env.REQUEST_DEADLINE_MS);
