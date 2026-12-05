import { logger } from '../../config/logger';
import { privateStorage, storage } from '../../container';
import type { PrivateStorageDriver, StorageDriver } from '../../drivers/storage';

import { checksumOf } from './pdf.renderer';

/** Every issued document lives under this key family, in private storage (AUDIT A-009). */
export const DOCUMENT_KEY_PREFIX = 'documents/';

export function documentStorageKey(orderId: string, documentNumber: string): string {
  return `${DOCUMENT_KEY_PREFIX}${orderId}/${documentNumber.replace(/\//g, '-')}.pdf`;
}

/**
 * Private storage first. A document issued before A-009 may still sit in the public store until
 * `npm run documents:privatise -- --apply` moves it; it stays readable through the authenticated
 * routes (never through /media), and every such read is logged so the move is not forgotten.
 */
export async function readDocumentBytes(storageKey: string): Promise<Buffer> {
  if (await privateStorage.exists(storageKey)) return privateStorage.get(storageKey);

  logger.warn(
    { storageKey },
    'document read from public storage - run `npm run documents:privatise -- --apply`',
  );
  return storage.get(storageKey);
}

export interface PrivatiseReport {
  apply: boolean;
  /** Public copies moved into private storage (on a dry run: that would be moved). */
  moved: string[];
  /** Public copies whose identical twin is already private; the public one is (would be) deleted. */
  duplicates: string[];
  /** Public copies that differ from the private one: both are left alone for a person to judge. */
  conflicts: string[];
  /** Documents on record whose bytes are in neither store. */
  missing: string[];
  /** The public listing stopped short (S3 answers 1,000 keys a page): run the command again. */
  truncated: boolean;
}

export interface PrivatiseOptions {
  publicStore: Pick<StorageDriver, 'list' | 'get' | 'exists' | 'delete'>;
  privateStore: PrivateStorageDriver;
  /** Every `OrderDocument.storageKey`, to prove each issued document is still somewhere. */
  recordedKeys: string[];
  /** Without it nothing is written or deleted. */
  apply: boolean;
}

/**
 * Moves every document out of the public store: copy, read the private copy back and compare the
 * SHA-256, and only then delete the public one, so a failure part-way never loses a document.
 * Running it again is a no-op.
 */
export async function privatiseDocuments(options: PrivatiseOptions): Promise<PrivatiseReport> {
  const { publicStore, privateStore, apply } = options;
  const listing = await publicStore.list(DOCUMENT_KEY_PREFIX);
  const report: PrivatiseReport = {
    apply,
    moved: [],
    duplicates: [],
    conflicts: [],
    missing: [],
    truncated: listing.truncated,
  };

  for (const key of listing.keys) {
    const bytes = await publicStore.get(key);
    const checksum = checksumOf(bytes);

    if (await privateStore.exists(key)) {
      if (checksumOf(await privateStore.get(key)) !== checksum) {
        report.conflicts.push(key);
        continue;
      }
      report.duplicates.push(key);
    } else {
      report.moved.push(key);
      if (apply) {
        await privateStore.put(key, bytes, { contentType: 'application/pdf' });
        if (checksumOf(await privateStore.get(key)) !== checksum) {
          throw new Error(`the private copy of ${key} does not match; the public copy was kept`);
        }
      }
    }

    if (apply) await publicStore.delete(key);
  }

  for (const key of options.recordedKeys) {
    if (!(await privateStore.exists(key)) && !(await publicStore.exists(key))) {
      report.missing.push(key);
    }
  }

  return report;
}
