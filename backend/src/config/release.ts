import path from 'node:path';

import { readPackageVersion } from '../utils/packageInfo';

import { RELEASE_STAMP_NAME, resolveRelease, type Release } from './buildIdentity';
import { env } from './env';

/** `src/` and `dist/` sit at the same depth under backend/, so these hold for `tsx` and the build. */
const BACKEND_ROOT = path.resolve(__dirname, '..', '..');
/** `dist/release.json` when this runs compiled; under `tsx` it does not exist. */
export const RELEASE_STAMP_FILE = path.resolve(__dirname, '..', RELEASE_STAMP_NAME);

let resolved: Release | null = null;

/**
 * A-180 — this process's release (`resolveRelease`), resolved once, on first use: only the Redis
 * cache needs it.
 */
export function currentRelease(): Release {
  if (!resolved) {
    resolved = resolveRelease({
      appRelease: env.APP_RELEASE,
      stampFile: RELEASE_STAMP_FILE,
      checkoutDir: BACKEND_ROOT,
      version: readPackageVersion(),
      production: env.NODE_ENV === 'production',
    });
  }
  return resolved;
}
