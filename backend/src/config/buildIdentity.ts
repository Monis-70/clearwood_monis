import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * A-180 — what identifies the code a process runs: the release segment every cache key ends with.
 * Pure (no env, no logger), because `scripts/stamp-release.cjs` runs its compiled form at build
 * time, before any `.env` exists.
 */

/** Safe inside a Redis key, a file and a log line: no `@`, `:`, `*` or whitespace. */
export const RELEASE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/** The file `npm run build` writes beside the compiled code. */
export const RELEASE_STAMP_NAME = 'release.json';

export interface ReleaseStamp {
  release: string;
  version: string;
  /** The commit the code came from; null when it was built without git. */
  commit: string | null;
}

/** Maps any text onto RELEASE_PATTERN: other characters become `-`. */
export function toRelease(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._+-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  return (cleaned === '' ? '0' : cleaned).slice(0, 64);
}

/**
 * `<version>+<commit, 12 hex>` for a git checkout, plus `.dirty-<8 hex>` - a digest of everything
 * that differs from that commit - when the tree has uncommitted changes, so an edited tree is a
 * release of its own. The same tree gives the same value in every process. Null when `dir` is not
 * inside a checkout or git cannot run.
 */
export function checkoutRelease(version: string, dir: string): ReleaseStamp | null {
  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    });

  let commit: string;
  let changes: string;
  try {
    commit = git('rev-parse', 'HEAD').trim();
    changes = git('status', '--porcelain', '--untracked-files=normal');
  } catch {
    // Not a checkout, or no git: the caller falls back to the next source.
    return null;
  }

  let release = `${version}+${commit.slice(0, 12)}`;
  if (changes.trim() !== '') {
    let diff = '';
    try {
      diff = git('diff', 'HEAD', '--binary');
    } catch {
      // Safe to go without: the status lines alone still give an edited tree its own release.
    }
    const digest = createHash('sha256').update(changes).update(diff).digest('hex').slice(0, 8);
    release += `.dirty-${digest}`;
  }
  return { release: toRelease(release), version, commit };
}

/**
 * `<version>+dist-<12 hex>`: a digest of every file under `dir` (the stamp itself excepted), for a
 * build made without git. The same output always gives the same value.
 */
export function contentRelease(version: string, dir: string): ReleaseStamp {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && full !== path.join(dir, RELEASE_STAMP_NAME)) files.push(full);
    }
  };
  walk(dir);

  const hash = createHash('sha256');
  for (const file of files
    .map((full) => path.relative(dir, full).split(path.sep).join('/'))
    .sort()) {
    hash
      .update(`${file}\0`)
      .update(readFileSync(path.join(dir, file)))
      .update('\0');
  }
  return {
    release: toRelease(`${version}+dist-${hash.digest('hex').slice(0, 12)}`),
    version,
    commit: null,
  };
}

/** The stamp beside the compiled code; null when there is none (the code runs from source). */
export function readReleaseStamp(file: string): ReleaseStamp | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }

  let parsed: Partial<ReleaseStamp> | null = null;
  try {
    parsed = JSON.parse(text) as Partial<ReleaseStamp>;
  } catch {
    parsed = null;
  }
  if (typeof parsed?.release !== 'string' || !RELEASE_PATTERN.test(parsed.release)) {
    // A build that was cut short: refuse rather than guess which release this code is.
    throw new Error(`${file} is not a release stamp: rebuild with \`npm run build\``);
  }
  return {
    release: parsed.release,
    version: typeof parsed.version === 'string' ? parsed.version : '',
    commit: typeof parsed.commit === 'string' ? parsed.commit : null,
  };
}

export type ReleaseSource = 'APP_RELEASE' | 'build' | 'checkout' | 'version';

export interface Release {
  value: string;
  source: ReleaseSource;
}

export interface ReleaseInputs {
  appRelease: string | undefined;
  /** The stamp beside the running code (`dist/release.json`); absent when run from source. */
  stampFile: string;
  checkoutDir: string;
  version: string;
  production: boolean;
}

/**
 * The release segment of every cache key. One value for every process of one deploy and never a
 * per-process one (no pid, start time or random part), so a deploy never reads the DTOs the
 * previous release cached:
 *   1. APP_RELEASE, when the deploy names its release;
 *   2. the stamp `npm run build` writes beside the compiled code: the backend version and commit;
 *   3. run from source (`tsx`: development, `npm run job`), the same pair read from the checkout.
 * Production refuses to guess: with none of them, every deploy would share one segment.
 */
export function resolveRelease(inputs: ReleaseInputs): Release {
  if (inputs.appRelease) return { value: inputs.appRelease, source: 'APP_RELEASE' };

  const stamp = readReleaseStamp(inputs.stampFile);
  if (stamp) return { value: stamp.release, source: 'build' };

  const checkout = checkoutRelease(inputs.version, inputs.checkoutDir);
  if (checkout) return { value: checkout.release, source: 'checkout' };

  if (inputs.production) {
    throw new Error(
      'Cannot tell which release this is, so a deploy would serve the cached answers of the one ' +
        'before it (A-180). Build with `npm run build` (it writes dist/release.json) or set ' +
        'APP_RELEASE at deploy.',
    );
  }
  return { value: toRelease(inputs.version), source: 'version' };
}
