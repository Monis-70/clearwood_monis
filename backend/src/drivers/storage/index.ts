import type { Env } from '../../config/env';
import { logger } from '../../config/logger';

import { LocalStorageDriver } from './local.storage';
import {
  PrivateStorage,
  privateLocalDir,
  privateS3Prefix,
  type PrivateStorageDriver,
} from './private.storage';
import { S3StorageDriver, type S3StorageOptions } from './s3.storage';
import type { StorageDriver } from './storage.driver';

export type {
  ListResult,
  PutOptions,
  PutResult,
  StatResult,
  StorageDriver,
} from './storage.driver';
export { normaliseStorageKey } from './storage.driver';
export { LocalStorageDriver } from './local.storage';
export { S3StorageDriver } from './s3.storage';
export {
  PrivateStorage,
  privateLocalDir,
  privateS3Prefix,
  type PrivateStorageDriver,
} from './private.storage';
export {
  buildStorageKey,
  extensionFor,
  keyFamilyPrefix,
  safeBaseName,
  sha256,
  signKey,
  verifyKeySignature,
} from './keys';

/** Derived from PUBLIC_MEDIA_BASE_URL so the signed route lives on the same origin. */
function signedBaseUrl(env: Env): string {
  return env.PUBLIC_MEDIA_BASE_URL.replace(/\/media\/?$/, '/media-signed');
}

/** The connection settings both S3 drivers share; prefix, ACL and CDN are decided per driver. */
function s3Connection(env: Env): Omit<S3StorageOptions, 'prefix' | 'acl' | 'cdnBaseUrl'> {
  return {
    bucket: env.S3_BUCKET!,
    region: env.AWS_REGION!,
    publicBaseUrl: env.S3_PUBLIC_BASE_URL!,
    forcePathStyle: env.S3_FORCE_PATH_STYLE === 'true',
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
    ...(env.AWS_ACCESS_KEY_ID ? { accessKeyId: env.AWS_ACCESS_KEY_ID } : {}),
    ...(env.AWS_SECRET_ACCESS_KEY ? { secretAccessKey: env.AWS_SECRET_ACCESS_KEY } : {}),
    defaultSignedTtlSeconds: env.MEDIA_SIGNED_URL_TTL,
  };
}

export function createStorage(env: Env): StorageDriver {
  switch (env.STORAGE_DRIVER) {
    case 's3':
      logger.debug({ driver: 's3', bucket: env.S3_BUCKET }, 'storage driver ready');
      return new S3StorageDriver({
        ...s3Connection(env),
        prefix: env.S3_UPLOAD_PREFIX,
        ...(env.MEDIA_CDN_BASE_URL ? { cdnBaseUrl: env.MEDIA_CDN_BASE_URL } : {}),
        acl: env.S3_ACL,
      });
    case 'local':
    default:
      logger.debug({ driver: 'local', dir: env.LOCAL_UPLOAD_DIR }, 'storage driver ready');
      return new LocalStorageDriver({
        uploadDir: env.LOCAL_UPLOAD_DIR,
        publicBaseUrl: env.MEDIA_CDN_BASE_URL ?? env.PUBLIC_MEDIA_BASE_URL,
        signedBaseUrl: signedBaseUrl(env),
        signingSecret: env.MEDIA_SIGNING_SECRET,
        defaultSignedTtlSeconds: env.MEDIA_SIGNED_URL_TTL,
      });
  }
}

/**
 * The private store derives from the public settings instead of adding env keys: a sibling folder
 * on the local driver, a sibling prefix with a forced `private` ACL on S3. Neither is reachable
 * through `/media`, `/media-signed` or a CDN that serves `S3_UPLOAD_PREFIX` (AUDIT A-009).
 */
export function createPrivateStorage(env: Env): PrivateStorageDriver {
  switch (env.STORAGE_DRIVER) {
    case 's3':
      return new PrivateStorage(
        new S3StorageDriver({
          ...s3Connection(env),
          prefix: privateS3Prefix(env.S3_UPLOAD_PREFIX),
          acl: 'private',
        }),
      );
    case 'local':
    default:
      return new PrivateStorage(
        new LocalStorageDriver({
          uploadDir: privateLocalDir(env.LOCAL_UPLOAD_DIR),
          // Never handed out: PrivateStorage strips URLs, and nothing serves this root.
          publicBaseUrl: 'private:',
          signedBaseUrl: 'private:',
          signingSecret: env.MEDIA_SIGNING_SECRET,
          defaultSignedTtlSeconds: env.MEDIA_SIGNED_URL_TTL,
        }),
      );
  }
}
