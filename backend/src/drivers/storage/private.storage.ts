import path from 'node:path';

import type { ListResult, PutOptions, StatResult, StorageDriver } from './storage.driver';

/**
 * Storage for bytes that must never have a public URL. Tax invoices and credit notes carry the
 * customer's name, address, phone and GSTIN, so they live on a root (local) or prefix (S3) that
 * `/media` and the CDN never serve (AUDIT A-009).
 *
 * It deliberately has no `url()` and no `signedUrl()`: the only way out is an authenticated route
 * that reads the bytes and checks who is asking.
 */
export interface PrivateStorageDriver {
  readonly name: StorageDriver['name'];
  put(
    key: string,
    body: Buffer | Uint8Array | string,
    options?: PutOptions,
  ): Promise<{ key: string; size: number }>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  stat(key: string): Promise<StatResult | null>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<ListResult>;
}

/** Narrows a full driver to the private surface, so no URL ever leaves it, not even from put(). */
export class PrivateStorage implements PrivateStorageDriver {
  constructor(private readonly inner: StorageDriver) {}

  get name(): StorageDriver['name'] {
    return this.inner.name;
  }

  async put(
    key: string,
    body: Buffer | Uint8Array | string,
    options?: PutOptions,
  ): Promise<{ key: string; size: number }> {
    const stored = await this.inner.put(key, body, options);
    return { key: stored.key, size: stored.size };
  }

  get(key: string): Promise<Buffer> {
    return this.inner.get(key);
  }

  exists(key: string): Promise<boolean> {
    return this.inner.exists(key);
  }

  stat(key: string): Promise<StatResult | null> {
    return this.inner.stat(key);
  }

  delete(key: string): Promise<void> {
    return this.inner.delete(key);
  }

  list(prefix: string): Promise<ListResult> {
    return this.inner.list(prefix);
  }
}

/**
 * `./storage/uploads` -> `<abs>/storage/uploads-private`. A sibling of the upload root rather than a
 * folder inside it, so the static `/media` mount cannot reach it whatever the request path says.
 */
export function privateLocalDir(uploadDir: string): string {
  return `${path.resolve(uploadDir)}-private`;
}

/** `clearwood/` -> `clearwood-private/`, outside the prefix the CDN serves; no prefix -> `private/`. */
export function privateS3Prefix(prefix: string): string {
  const trimmed = prefix.replace(/^\/+|\/+$/g, '');
  return trimmed ? `${trimmed}-private/` : 'private/';
}
