import { Prisma } from '@prisma/client';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { logger } from '../src/config/logger';
import { errorHandler } from '../src/middleware/errorHandler';
import { requestId } from '../src/middleware/requestId';
import { AppError } from '../src/utils/AppError';

/**
 * AUDIT A-053 (S5): a database that is down, a pool that is exhausted or a transaction that timed
 * out is the server's failure, never the client's - 503 `SERVICE_UNAVAILABLE` with `Retry-After`,
 * logged at error - and a value too long for its column is the caller's (422 naming the field).
 * Before the fix every unmapped Prisma code answered 400 `DATABASE_ERROR`, logged as a warning.
 */

const clientVersion = Prisma.prismaVersion.client;

function known(code: string, meta?: Record<string, unknown>): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(`prisma ${code}`, {
    code,
    clientVersion,
    ...(meta ? { meta } : {}),
  });
}

function appThrowing(error: unknown) {
  const app = express();
  app.use(requestId);
  app.get('/boom', (_req: Request, _res: Response, next: NextFunction) => next(error));
  app.use(errorHandler);
  return app;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('database availability failures answer 503 with Retry-After (A-053)', () => {
  it.each([
    ['P1001 (database unreachable)', known('P1001')],
    ['P1002 (database timed out)', known('P1002')],
    ['P1008 (operations timed out)', known('P1008')],
    ['P1017 (server closed the connection)', known('P1017')],
    ['P2024 (connection pool exhausted)', known('P2024')],
    ['P2028 (transaction timed out)', known('P2028')],
    [
      'a client that could not initialise',
      new Prisma.PrismaClientInitializationError('down', clientVersion, 'P1001'),
    ],
    ['an engine panic', new Prisma.PrismaClientRustPanicError('panic', clientVersion)],
    [
      'a raw query refused for too many connections',
      known('P2010', { code: '1040', message: 'Too many connections' }),
    ],
    [
      'a raw query that lost the server',
      known('P2010', { code: '2013', message: 'Lost connection' }),
    ],
  ])('%s', async (_name, error) => {
    const errorLog = vi.spyOn(logger, 'error');
    const warnLog = vi.spyOn(logger, 'warn');

    const response = await request(appThrowing(error)).get('/boom');

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
    expect(response.body.error.traceId).toBe(response.headers['x-request-id']);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(warnLog).not.toHaveBeenCalled();
  });

  it('gives every other 503 a Retry-After too', async () => {
    const response = await request(
      appThrowing(AppError.serviceUnavailable('Search is not available')),
    ).get('/boom');

    expect(response.status).toBe(503);
    expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('sends the wait a 429 names as Retry-After, and none it does not name (A-020)', async () => {
    const named = await request(
      appThrowing(new AppError(429, 'SIGN_IN_COOLDOWN', 'Wait').retryAfter(89.2)),
    ).get('/boom');
    expect(named.status).toBe(429);
    expect(named.headers['retry-after']).toBe('90');

    const unnamed = await request(appThrowing(AppError.tooManyRequests())).get('/boom');
    expect(unnamed.status).toBe(429);
    expect(unnamed.headers['retry-after']).toBeUndefined();
  });
});

describe('the rest of the database errors say whose fault they are (A-053)', () => {
  it('answers a value too long for its column 422, naming the field', async () => {
    const response = await request(
      appThrowing(known('P2000', { column_name: 'userAgent', modelName: 'AuditLog' })),
    ).get('/boom');

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALUE_TOO_LONG');
    expect(response.body.error.details).toMatchObject({ field: 'userAgent' });
  });

  it.each([
    ['P2021 (a table is missing)', known('P2021', { table: 'Missing' })],
    ['P2022 (a column is missing)', known('P2022', { column: 'missing' })],
    [
      'an invalid query the code built',
      new Prisma.PrismaClientValidationError('bad', { clientVersion }),
    ],
    ['a code nothing maps', known('P2999')],
  ])('answers %s 500, logged at error', async (_name, error) => {
    const errorLog = vi.spyOn(logger, 'error');

    const response = await request(appThrowing(error)).get('/boom');

    expect(response.status).toBe(500);
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it('answers a deadlock in a raw query 409 WRITE_CONFLICT, like P2034', async () => {
    for (const error of [known('P2034'), known('P2010', { code: '1213', message: 'Deadlock' })]) {
      const response = await request(appThrowing(error)).get('/boom');
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('WRITE_CONFLICT');
    }
  });

  it('names the field a unique value clashed on (UX-58)', async () => {
    const response = await request(
      appThrowing(known('P2002', { modelName: 'Brand', target: 'Brand_slug_key' })),
    ).get('/boom');

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('DUPLICATE_RESOURCE');
    expect(response.body.error.details).toMatchObject({ field: 'slug', target: 'Brand_slug_key' });
  });

  it('names the first field of a unique target given as a list', async () => {
    const response = await request(
      appThrowing(known('P2002', { modelName: 'Coupon', target: ['code'] })),
    ).get('/boom');

    expect(response.body.error.details).toMatchObject({ field: 'code' });
  });
});

describe('a ZodError a service throws says the limit it broke (S5)', () => {
  it('answers 422 with the bound beside the path, like the validate middleware', async () => {
    const parsed = z
      .object({ items: z.array(z.string().max(5)).min(2) })
      .safeParse({ items: ['toolongvalue'] });
    expect(parsed.success).toBe(false);

    const response = await request(appThrowing(parsed.error)).get('/boom');

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(response.body.error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'items.0', code: 'too_big', type: 'string', maximum: 5 }),
        expect.objectContaining({ path: 'items', code: 'too_small', type: 'array', minimum: 2 }),
      ]),
    );
  });
});
describe('a failure after the answer has started (A-150)', () => {
  it('cuts the connection instead of ending a short body as if it were whole', async () => {
    const app = express();
    app.use(requestId);
    app.get('/download', (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.write('sku,name\r\n');
      next(new Error('the second batch failed'));
    });
    app.use(errorHandler);

    const outcome = await request(app)
      .get('/download')
      .then(
        (response) => ({ whole: true, status: response.status, text: String(response.text) }),
        (error: Error) => ({ whole: false, status: 0, text: error.message }),
      );
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ whole: false });
  });
});
