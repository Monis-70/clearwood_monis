import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  RELEASE_PATTERN,
  checkoutRelease,
  contentRelease,
  readReleaseStamp,
  resolveRelease,
} from '../src/config/buildIdentity';

/**
 * A-180 — the release every Redis cache key ends with. It must be one value for every process of
 * one deploy (APP_RELEASE, else the version and commit stamped at build, else the checkout's) and
 * never a per-process one, or the workers of one deploy would not share their cache.
 */

const backendRoot = path.resolve(__dirname, '..');
const tsxCli = path.resolve(backendRoot, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');

let root: string;
let repo: string;
let outside: string;
let commit: string;
const ceiling = process.env.GIT_CEILING_DIRECTORIES;

function git(...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Release Test', '-c', 'user.email=release@test.local', ...args],
    { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();
}

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'cw-release-'));
  // Git must not find a checkout above the scratch folder (a home directory under git, say).
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(root);
  repo = path.join(root, 'repo');
  outside = path.join(root, 'outside');
  mkdirSync(repo);
  mkdirSync(outside);
  writeFileSync(path.join(repo, 'server.js'), 'module.exports = 1;\n');
  git('init', '--quiet');
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'release');
  commit = git('rev-parse', 'HEAD');
});

afterAll(() => {
  if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  rmSync(root, { recursive: true, force: true });
});

describe('the release a checkout runs', () => {
  it('is the version and the commit, the same in another process', () => {
    const release = checkoutRelease('1.2.3', repo);

    expect(release).toEqual({ release: `1.2.3+${commit.slice(0, 12)}`, version: '1.2.3', commit });
    expect(RELEASE_PATTERN.test(release!.release)).toBe(true);

    const script = `import('./src/config/buildIdentity').then((m) => {
      process.stdout.write(m.checkoutRelease('1.2.3', process.env.CW_REPO).release);
    });`;
    const elsewhere = execFileSync(process.execPath, [tsxCli, '-e', script], {
      cwd: backendRoot,
      env: { ...process.env, CW_REPO: repo },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(elsewhere).toBe(release!.release);
  }, 60_000);

  it('is a release of its own while the tree has uncommitted changes, and the same for the same edit', () => {
    const clean = checkoutRelease('1.2.3', repo)!.release;
    try {
      writeFileSync(path.join(repo, 'server.js'), 'module.exports = 2;\n');
      const edited = checkoutRelease('1.2.3', repo)!.release;
      expect(edited).toMatch(
        new RegExp(`^1\\.2\\.3\\+${commit.slice(0, 12)}\\.dirty-[0-9a-f]{8}$`),
      );
      expect(checkoutRelease('1.2.3', repo)!.release).toBe(edited);

      writeFileSync(path.join(repo, 'server.js'), 'module.exports = 3;\n');
      expect(checkoutRelease('1.2.3', repo)!.release).not.toBe(edited);
    } finally {
      writeFileSync(path.join(repo, 'server.js'), 'module.exports = 1;\n');
    }
    expect(checkoutRelease('1.2.3', repo)!.release).toBe(clean);
  });

  it('is unknown outside a checkout', () => {
    expect(checkoutRelease('1.2.3', outside)).toBeNull();
  });
});

describe('the release of a build made without git', () => {
  it('is a digest of the build that ignores its own stamp', () => {
    const dist = path.join(root, 'dist');
    mkdirSync(path.join(dist, 'config'), { recursive: true });
    writeFileSync(path.join(dist, 'server.js'), 'require("./config/env");\n');
    writeFileSync(path.join(dist, 'config', 'env.js'), 'module.exports = {};\n');

    const first = contentRelease('1.2.3', dist);
    expect(first.release).toMatch(/^1\.2\.3\+dist-[0-9a-f]{12}$/);
    expect(first.commit).toBeNull();

    writeFileSync(path.join(dist, 'release.json'), JSON.stringify(first));
    expect(contentRelease('1.2.3', dist).release).toBe(first.release);

    writeFileSync(path.join(dist, 'config', 'env.js'), 'module.exports = { changed: true };\n');
    expect(contentRelease('1.2.3', dist).release).not.toBe(first.release);
  });
});

describe('the build stamp', () => {
  it('is absent when the code runs from source, and refused when a build was cut short', () => {
    const file = path.join(root, 'stamp.json');
    expect(readReleaseStamp(file)).toBeNull();

    writeFileSync(file, JSON.stringify({ release: '1.2.3+abc', version: '1.2.3', commit: 'abc' }));
    expect(readReleaseStamp(file)).toEqual({
      release: '1.2.3+abc',
      version: '1.2.3',
      commit: 'abc',
    });

    writeFileSync(file, '{"release":');
    expect(() => readReleaseStamp(file)).toThrow('rebuild with `npm run build`');
    writeFileSync(file, JSON.stringify({ release: 'two words' }));
    expect(() => readReleaseStamp(file)).toThrow('is not a release stamp');
  });
});

describe('which release a process takes', () => {
  const stampFile = (): string => path.join(root, 'dist-release.json');
  const inputs = (overrides: Partial<Parameters<typeof resolveRelease>[0]> = {}) => ({
    appRelease: undefined,
    stampFile: stampFile(),
    checkoutDir: repo,
    version: '1.2.3',
    production: true,
    ...overrides,
  });

  afterEach(() => {
    rmSync(stampFile(), { force: true });
  });

  it('takes APP_RELEASE first, then the build stamp, then the checkout', () => {
    writeFileSync(stampFile(), JSON.stringify({ release: '1.2.3+built', version: '1.2.3' }));

    expect(resolveRelease(inputs({ appRelease: 'deploy-42' }))).toEqual({
      value: 'deploy-42',
      source: 'APP_RELEASE',
    });
    expect(resolveRelease(inputs())).toEqual({ value: '1.2.3+built', source: 'build' });

    rmSync(stampFile());
    expect(resolveRelease(inputs())).toEqual({
      value: `1.2.3+${commit.slice(0, 12)}`,
      source: 'checkout',
    });
  });

  it('refuses to guess in production, and falls back to the version elsewhere', () => {
    expect(() => resolveRelease(inputs({ checkoutDir: outside }))).toThrow(/A-180/);
    expect(resolveRelease(inputs({ checkoutDir: outside, production: false }))).toEqual({
      value: '1.2.3',
      source: 'version',
    });
  });
});

describe("this process's release", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('is the checkout it runs from, unless APP_RELEASE names the release at deploy', async () => {
    const { readPackageVersion } = await import('../src/utils/packageInfo');
    const { currentRelease } = await import('../src/config/release');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: backendRoot, encoding: 'utf8' });
    const version = readPackageVersion().replace(/\./g, '\\.');

    // Other test files may write to this tree meanwhile, so the digest is matched, not recomputed.
    expect(currentRelease().source).toBe('checkout');
    expect(currentRelease().value).toMatch(
      new RegExp(`^${version}\\+${head.trim().slice(0, 12)}(\\.dirty-[0-9a-f]{8})?$`),
    );
    expect(currentRelease()).toBe(currentRelease());

    vi.stubEnv('APP_RELEASE', 'deploy-42');
    vi.resetModules();
    const named = await import('../src/config/release');
    expect(named.currentRelease()).toEqual({ value: 'deploy-42', source: 'APP_RELEASE' });
  });
});
