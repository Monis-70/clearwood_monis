import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { ZodIssue, ZodTypeAny } from 'zod';

import { AppError } from '../utils/AppError';
import { validationIssue } from '../utils/validationIssue';

export interface ValidationSchemas {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
  headers?: ZodTypeAny;
}

type Location = keyof ValidationSchemas;

/** Read by `tests/rate-limit-credentials.test.ts`: what a handler validates, so order is provable. */
export const VALIDATES = 'clearwoodValidates';

/**
 * H2 (A-106) - an unknown `sort` answers what every list answers for one, whichever layer holds the
 * list's allowlist: a schema enum here, `orderBy()` in its repository (`repositories/helpers.ts`).
 * 422 VALIDATION_ERROR naming the field and the keys it may be, `details { field, allowed }`.
 */
function unknownSort(issues: (ZodIssue & { location: Location })[]): AppError | null {
  const [issue] = issues;
  if (issues.length !== 1 || !issue || issue.location !== 'query') return null;
  if (issue.code !== 'invalid_enum_value' || issue.path.join('.') !== 'sort') return null;

  return AppError.validation(`Cannot sort by "${String(issue.received)}"`, {
    allowed: issue.options,
    field: 'sort',
  });
}

/**
 * R2 — the factory every route uses. Parsed (and coerced/defaulted) values replace the raw input,
 * so controllers only ever see validated data. Anything invalid becomes a 422 listing every issue.
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  const entries = Object.entries(schemas) as [Location, ZodTypeAny][];

  const handler = (req: Request, _res: Response, next: NextFunction): void => {
    const issues: (ZodIssue & { location: Location })[] = [];

    for (const [location, schema] of entries) {
      const result = schema.safeParse(req[location]);

      if (result.success) {
        // `req.query` / `req.params` are getters in Express 4.20+, so assign in place.
        Object.defineProperty(req, location, {
          value: result.data,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      } else {
        issues.push(...result.error.issues.map((issue) => ({ ...issue, location })));
      }
    }

    if (issues.length > 0) {
      next(
        unknownSort(issues) ??
          AppError.validation(
            'Request validation failed',
            issues.map((issue) => validationIssue(issue, issue.location)),
          ),
      );
      return;
    }

    next();
  };

  return Object.assign(handler, { [VALIDATES]: entries.map(([location]) => location) });
}
