import type { Readable } from 'node:stream';

import type { StorageDriver as StorageDriverName } from '@shared/enums';

import { logger } from '../../config/logger';
import { AppError } from '../../utils/AppError';

export interface PutOptions {
  contentType?: string;
  cacheControl?: string;
  /** Extra key/value metadata; the local driver ignores it, S3 stores it. */
  metadata?: Record<string, string>;
}

export interface PutResult {
  key: string;
  url: string;
  size: number;
}

export interface StatResult {
  key: string;
  size: number;
  contentType: string | null;
  lastModified: Date | null;
  etag: string | null;
}

export interface ListResult {
  keys: string[];
  truncated: boolean;
}

/**
 * The complete storage contract. Everything that touches bytes goes through this interface, so the
 * Prompt 17 switch from `local` to `s3` is a config change. Never build a URL by string
 * concatenation anywhere except `url()` / `signedUrl()`.
 */
export interface StorageDriver {
  readonly name: StorageDriverName;
  /** Whether the driver can hand a browser a direct-to-storage upload ticket. */
  readonly supportsPresignedUpload: boolean;
  put(key: string, body: Buffer | Uint8Array | string, options?: PutOptions): Promise<PutResult>;
  putStream(key: string, body: Readable, options?: PutOptions): Promise<PutResult>;
  get(key: string): Promise<Buffer>;
  getStream(key: string): Promise<Readable>;
  delete(key: string): Promise<void>;
  deleteMany(keys: string[]): Promise<number>;
  exists(key: string): Promise<boolean>;
  copy(sourceKey: string, targetKey: string): Promise<void>;
  move(sourceKey: string, targetKey: string): Promise<void>;
  list(prefix: string): Promise<ListResult>;
  stat(key: string): Promise<StatResult | null>;
  /** Public URL for a stored object. */
  url(key: string): string;
  /** Time-limited URL for a private object. */
  signedUrl(key: string, ttlSeconds?: number): Promise<string>;
}

/** Windows refuses these names even with an extension — they would break a local disk store. */
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

/** The Retry-After of every 503 a failing store causes: how long a client waits to try again. */
export const STORAGE_RETRY_AFTER_SECONDS = 60;

/**
 * S5 - the store could not do its work: a full or read-only disk, an I/O error, a bucket answering
 * 5xx or throttling, a call past its deadline. That is an availability failure, never the caller's
 * input: 503 STORAGE_UNAVAILABLE with Retry-After. The driver's own error, which can name a server
 * path or a bucket, stays the `cause`, for the log only.
 */
export class StorageUnavailableError extends AppError {
  readonly operation: string;

  constructor(operation: string, cause: unknown) {
    super(
      503,
      'STORAGE_UNAVAILABLE',
      'File storage is unavailable right now. Try again in a minute.',
    );
    this.name = 'StorageUnavailableError';
    this.retryAfter(STORAGE_RETRY_AFTER_SECONDS);
    this.operation = operation;
    this.cause = cause;
  }
}

/**
 * One I/O call of a driver. An error `unavailable` recognises as the store's failure is logged at
 * error, with its cause, and becomes StorageUnavailableError; anything else - a key the driver
 * refused, an object that does not exist - goes on unchanged.
 */
export async function storageCall<T>(
  driver: StorageDriverName,
  operation: string,
  unavailable: (error: unknown) => boolean,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof StorageUnavailableError || !unavailable(error)) throw error;
    logger.error({ err: error, driver, operation }, 'file storage is unavailable');
    throw new StorageUnavailableError(operation, error);
  }
}

/**
 * R10 — object keys come from user input (uploaded file names), so they are normalised and any
 * traversal attempt is rejected before it ever reaches the filesystem or a bucket.
 */
export function normaliseStorageKey(key: string): string {
  const cleaned = key.replace(/\\/g, '/').replace(/^\/+/, '').trim();

  if (!cleaned) {
    throw new Error('storage key must not be empty');
  }
  if (cleaned.includes('\0')) {
    throw new Error('storage key must not contain null bytes');
  }
  if (/(^|\/)\.\.(\/|$)/.test(cleaned)) {
    throw new Error('storage key must not traverse outside the storage root');
  }
  if (/^[A-Za-z]:/.test(cleaned)) {
    throw new Error('storage key must be relative');
  }
  if (cleaned.split('/').some((segment) => RESERVED_WINDOWS_NAMES.test(segment))) {
    throw new Error('storage key must not use a reserved name');
  }
  if (cleaned.length > 900) {
    throw new Error('storage key is too long');
  }

  return cleaned;
}
