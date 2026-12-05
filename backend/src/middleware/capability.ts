import type { RequestHandler } from 'express';

import { AppError } from '../utils/AppError';

/**
 * Answers 404 CAPABILITY_OFF when a feature cannot work in this deployment - for example one-time
 * codes in production while OTP_DRIVER=log delivers nothing (AUDIT A-002): the endpoints would
 * only take guesses. `CAPABILITY_OFF` is the code the storefront already shows as "unavailable".
 */
export function requireCapability(available: boolean, what: string): RequestHandler {
  return (_req, _res, next) => {
    if (available) {
      next();
      return;
    }
    next(new AppError(404, 'CAPABILITY_OFF', `${what} are not available here`));
  };
}
