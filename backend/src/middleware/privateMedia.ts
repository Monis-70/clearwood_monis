import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { RequestHandler } from 'express';

import { asyncHandler } from './asyncHandler';
import { notFound } from './notFound';

/** Key families that are never served from the public upload root, whatever is on disk there. */
export const PRIVATE_KEY_FAMILIES: readonly string[] = ['documents'];

export interface MediaRoots {
  /** The folder `/media` serves (LOCAL_UPLOAD_DIR). */
  publicRoot: string;
  /** The private store's folder, which nothing may serve even through a link pointing into it. */
  privateRoot: string;
}

/**
 * Reads the first segment of a request path the way the filesystem would open it: percent-decoded,
 * either slash, dot segments resolved, case folded, and with the trailing dots, spaces and `:stream`
 * suffixes that Windows ignores (`Documents.`, `documents::$DATA`) dropped.
 */
export function namesPrivateFamily(requestPath: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    // The static server would refuse a malformed path too; refusing here never serves less.
    return true;
  }

  const first =
    path.posix
      .normalize(`/${decoded.replace(/\\/g, '/')}`)
      .split('/')
      .find(Boolean) ?? '';
  const canonical = (first.split(':')[0] ?? '').replace(/[. ]+$/, '').toLowerCase();

  return PRIVATE_KEY_FAMILIES.includes(canonical);
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * The spelling-proof check: resolve the file the static server would open (links, 8.3 short names
 * and case included) and refuse it if it really lives in a private family or the private store.
 */
export async function resolvesIntoPrivate(
  roots: MediaRoots,
  requestPath: string,
): Promise<boolean> {
  let target: string;
  try {
    target = await fs.realpath(path.join(roots.publicRoot, decodeURIComponent(requestPath)));
  } catch {
    return false; // nothing on disk there, so there is nothing to serve either
  }

  const privateRoots = await Promise.all(
    [
      ...PRIVATE_KEY_FAMILIES.map((family) => path.join(roots.publicRoot, family)),
      roots.privateRoot,
    ].map((root) => fs.realpath(root).catch(() => null)),
  );

  return privateRoots.some((root) => root !== null && isWithin(root, target));
}

/**
 * AUDIT A-009 — mounted in front of `/media` and `/media-signed`. Invoices and credit notes are
 * written to private storage; this is the second line for a copy that is still in the public root
 * (issued before the move, or put there by hand). The refusal is the ordinary 404 of a missing
 * route, so it does not reveal whether such a file exists.
 */
export function refusePrivateMedia(roots: MediaRoots): RequestHandler {
  return asyncHandler(async (req, res, next) => {
    if (namesPrivateFamily(req.path) || (await resolvesIntoPrivate(roots, req.path))) {
      notFound(req, res, next);
      return;
    }
    next();
  });
}
