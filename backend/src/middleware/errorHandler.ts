import { Prisma } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

import type { ApiErrorBody } from '@shared/types/api';

import { isProduction } from '../config/env';
import { logger } from '../config/logger';
import { AppError, isAppError } from '../utils/AppError';
import { validationIssue } from '../utils/validationIssue';

import { getRequestId } from './requestId';
import { toUploadError } from './upload';

interface NormalisedError {
  statusCode: number;
  code: string;
  message: string;
  details: unknown | null;
  isOperational: boolean;
}

/**
 * S5 / A-053: how long a client should wait before trying a request the server could not serve.
 * Every 503 carries it; an error may name its own (`retryAfterSeconds`), and a 429 that names one
 * (a sign-in cooldown, A-020) carries it too.
 */
const DEFAULT_RETRY_AFTER_SECONDS = 5;

/**
 * The database is unreachable, slow or out of connections: the server's failure, never the
 * client's. Prisma's own codes, and MySQL's error numbers when a raw query fails (P2010).
 */
const UNAVAILABLE_PRISMA_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028']);
const UNAVAILABLE_MYSQL_CODES = new Set(['1040', '1053', '2002', '2003', '2006', '2013']);
/** Deadlock and lock-wait timeout: nothing committed, the same request may simply be retried. */
const CONFLICT_MYSQL_CODES = new Set(['1205', '1213']);

function serviceUnavailable(): NormalisedError {
  return {
    statusCode: 503,
    code: 'SERVICE_UNAVAILABLE',
    message: 'The service is briefly unavailable - try again in a moment',
    details: null,
    isOperational: true,
  };
}

function writeConflict(): NormalisedError {
  return {
    statusCode: 409,
    code: 'WRITE_CONFLICT',
    message: 'Another change to the same record landed first - retry the request',
    details: null,
    isOperational: true,
  };
}

/** The column a unique index covers, when it covers one: `Brand_slug_key` → `slug` (UX-58). */
function uniqueField(meta: Record<string, unknown> | undefined): string | null {
  const target = meta?.target;
  if (Array.isArray(target)) return typeof target[0] === 'string' ? target[0] : null;
  if (typeof target !== 'string') return null;
  const model = typeof meta?.modelName === 'string' ? meta.modelName : '';
  const name = target.startsWith(`${model}_`) ? target.slice(model.length + 1) : target;
  const field = name.replace(/_key$/, '');
  return /^[A-Za-z][A-Za-z0-9]*$/.test(field) ? field : null;
}

function fromZodError(error: ZodError): NormalisedError {
  return {
    statusCode: 422,
    code: 'VALIDATION_ERROR',
    message: 'Request validation failed',
    details: error.issues.map((issue) => validationIssue(issue)),
    isOperational: true,
  };
}

function fromPrismaKnownError(error: Prisma.PrismaClientKnownRequestError): NormalisedError {
  if (UNAVAILABLE_PRISMA_CODES.has(error.code)) return serviceUnavailable();

  switch (error.code) {
    case 'P2002':
      return {
        statusCode: 409,
        code: 'DUPLICATE_RESOURCE',
        message: 'A record with these unique values already exists',
        details: { target: error.meta?.target ?? null, field: uniqueField(error.meta) },
        isOperational: true,
      };
    case 'P2025':
      return {
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'The requested record does not exist',
        details: null,
        isOperational: true,
      };
    case 'P2003':
      return {
        statusCode: 409,
        code: 'FOREIGN_KEY_CONSTRAINT',
        message: 'A related record prevents this operation',
        details: { field: error.meta?.field_name ?? null },
        isOperational: true,
      };
    // A value longer than its column: the caller's input, named so a form can show it.
    case 'P2000':
      return {
        statusCode: 422,
        code: 'VALUE_TOO_LONG',
        message: 'A value is longer than this field allows',
        details: { field: error.meta?.column_name ?? null },
        isOperational: true,
      };
    // A deadlock or write conflict: nothing was committed, so the same request can be retried.
    case 'P2034':
      return writeConflict();
    // A raw query failed: MySQL's own error number says whose failure it is.
    case 'P2010': {
      const mysqlCode = String(error.meta?.code ?? '');
      if (UNAVAILABLE_MYSQL_CODES.has(mysqlCode)) return serviceUnavailable();
      if (CONFLICT_MYSQL_CODES.has(mysqlCode)) return writeConflict();
      break;
    }
    default:
      break;
  }

  // A missing table or column (a skipped migration) and any code nobody mapped are the server's
  // failure: never a 400 that blames the client.
  return {
    statusCode: 500,
    code: 'DATABASE_ERROR',
    message: 'The database could not complete this operation',
    details: { prismaCode: error.code },
    isOperational: false,
  };
}

interface BodyRefusal {
  statusCode: number;
  code: string;
  message: string;
  details?: (error: Record<string, unknown>) => unknown;
}

/**
 * Every way body-parser refuses a body, by the `type` it puts on the error. Each one is the client's
 * doing, so each keeps its 4xx: before A-024 only the first two did, and the rest answered 500
 * INTERNAL_SERVER_ERROR and were logged as server faults.
 */
const BODY_REFUSALS: Record<string, BodyRefusal> = {
  'entity.parse.failed': {
    statusCode: 400,
    code: 'INVALID_JSON',
    message: 'Request body is not valid JSON',
  },
  'entity.too.large': {
    statusCode: 413,
    code: 'PAYLOAD_TOO_LARGE',
    message: 'Request body exceeds the 2mb limit',
  },
  'parameters.too.many': {
    statusCode: 413,
    code: 'PAYLOAD_TOO_LARGE',
    message: 'Request body has too many fields',
  },
  'request.size.invalid': {
    statusCode: 400,
    code: 'MALFORMED_BODY',
    message: 'Request body does not match its Content-Length',
  },
  'request.aborted': {
    statusCode: 400,
    code: 'REQUEST_ABORTED',
    message: 'The request body was not received in full',
  },
  'encoding.unsupported': {
    statusCode: 415,
    code: 'UNSUPPORTED_CONTENT_ENCODING',
    message: 'Send the request body uncompressed, or as gzip or deflate',
    details: (error) => ({ encoding: error.encoding ?? null }),
  },
  'charset.unsupported': {
    statusCode: 415,
    code: 'UNSUPPORTED_CHARSET',
    message: 'Send the request body as UTF-8',
    details: (error) => ({ charset: error.charset ?? null }),
  },
};

function fromBodyParserError(error: Record<string, unknown>): NormalisedError | null {
  const refusal =
    typeof error.type === 'string' && Object.hasOwn(BODY_REFUSALS, error.type)
      ? BODY_REFUSALS[error.type]
      : undefined;
  if (refusal) {
    return {
      statusCode: refusal.statusCode,
      code: refusal.code,
      message: refusal.message,
      details: refusal.details?.(error) ?? null,
      isOperational: true,
    };
  }

  // A compressed body that does not decode arrives as zlib's own error, which body-parser marks 400.
  if (error.status === 400 && typeof error.code === 'string' && error.code.startsWith('Z_')) {
    return {
      statusCode: 400,
      code: 'MALFORMED_BODY',
      message: 'Request body could not be decompressed',
      details: null,
      isOperational: true,
    };
  }

  return null;
}

function normalise(raw: unknown): NormalisedError {
  const error = toUploadError(raw);

  if (isAppError(error)) {
    return {
      statusCode: error.statusCode,
      code: error.code,
      message: error.message,
      details: error.details,
      isOperational: error.isOperational,
    };
  }

  if (error instanceof ZodError) return fromZodError(error);

  if (error instanceof Prisma.PrismaClientKnownRequestError) return fromPrismaKnownError(error);

  if (
    error instanceof Prisma.PrismaClientInitializationError ||
    error instanceof Prisma.PrismaClientRustPanicError
  ) {
    return serviceUnavailable();
  }

  // The query the code built is invalid: a defect in the server, not the caller's input.
  if (error instanceof Prisma.PrismaClientValidationError) {
    return {
      statusCode: 500,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Something went wrong',
      details: null,
      isOperational: false,
    };
  }

  if (typeof error === 'object' && error !== null) {
    const refused = fromBodyParserError(error as Record<string, unknown>);
    if (refused) return refused;
  }

  // Express could not decode a `%` escape in a path parameter and marked it 400: the caller's
  // input, so 422 like any other invalid parameter (R2), never the 500 it fell through to.
  if (error instanceof URIError && (error as { status?: unknown }).status === 400) {
    return {
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details: [
        {
          location: 'params',
          path: '',
          code: 'invalid_encoding',
          message: 'A path segment is not valid percent-encoding',
        },
      ],
      isOperational: true,
    };
  }

  return {
    statusCode: 500,
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Something went wrong',
    details: null,
    isOperational: false,
  };
}

/**
 * R3 + R4 — the ONE place an error becomes a response. Nothing else in the codebase may write an
 * error body. Stack traces are logged, never returned (and never returned at all in production).
 */
export function errorHandler(
  error: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const traceId = getRequestId(req);
  const normalised = normalise(error);

  const logPayload = {
    traceId,
    method: req.method,
    url: req.originalUrl,
    statusCode: normalised.statusCode,
    code: normalised.code,
    err: error instanceof Error ? { message: error.message, stack: error.stack } : error,
  };

  if (normalised.statusCode >= 500 || !normalised.isOperational) {
    logger.error(logPayload, 'request failed');
  } else {
    logger.warn(logPayload, 'request rejected');
  }

  const details =
    !isProduction && !normalised.isOperational && error instanceof Error
      ? { hint: error.message }
      : normalised.details;

  const body: ApiErrorBody = {
    success: false,
    error: {
      code: normalised.code,
      message: normalised.message,
      details: details ?? null,
      traceId,
    },
  };

  if (res.headersSent) {
    // A-150: the status and some of the body are out. Ending it cleanly would pass a short body
    // off as whole (a CSV with only its header); destroying the connection tells the client the
    // answer is incomplete.
    if (!res.writableEnded) res.destroy();
    return;
  }

  if (normalised.statusCode === 503 || normalised.statusCode === 429) {
    const named = (error as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
    const seconds =
      typeof named === 'number' && Number.isInteger(named) && named > 0
        ? named
        : normalised.statusCode === 503
          ? DEFAULT_RETRY_AFTER_SECONDS
          : null;
    if (seconds !== null) res.setHeader('Retry-After', String(seconds));
  }

  res.status(normalised.statusCode).json(body);
}

/** Re-exported so callers can build the same envelope shape from outside a route (e.g. CORS). */
export { AppError };
