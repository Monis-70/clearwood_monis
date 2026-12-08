import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { compareVersions, floorOf, satisfiesNodeRange } from '../src/config/nodeVersion';

/**
 * A-024 — the runtime dependencies that parse what a request carries stay at or above the release
 * that closed each advisory reachable from a request (the triage is in docs/AUDIT.md, Appendix G).
 *
 * The INSTALLED version is read from each package's own package.json, found the way Node finds it
 * at runtime, never from a manifest range: `^0.33.5` with a lockfile pinned to 0.33.5 would look
 * fine in backend/package.json.
 */

const backendDir = path.resolve(__dirname, '..');

/** The directory Node loads `name` from when a module in `fromDir` requires it. */
function packageDir(name: string, fromDir: string): string {
  const lookup = createRequire(path.join(fromDir, 'noop.js')).resolve.paths(name) ?? [];

  for (const nodeModules of lookup) {
    const candidate = path.join(nodeModules, name);
    if (existsSync(path.join(candidate, 'package.json'))) return candidate;
  }

  throw new Error(`${name} is not installed where ${fromDir} would load it`);
}

function versionOf(dir: string): string {
  return (JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string })
    .version;
}

/** x.y.z order; a pre-release of the floor itself (0.35.5-rc.1) is still below the floor. */
function atLeast(installed: string, floor: string): boolean {
  const parse = (version: string) => {
    const [core = '', pre] = version.split('-', 2);
    return { parts: core.split('.').map(Number), pre: pre !== undefined };
  };
  const have = parse(installed);
  const need = parse(floor);

  for (let index = 0; index < 3; index += 1) {
    const difference = (have.parts[index] ?? 0) - (need.parts[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return !have.pre;
}

/** Each advisory names a patched release per major line; a newer line postdates them all. */
function meetsFloor(installed: string, floors: readonly string[]): boolean {
  const major = (version: string) => Number(version.split('.')[0]);
  const sameLine = floors.find((floor) => major(floor) === major(installed));
  if (sameLine) return atLeast(installed, sameLine);
  return floors.every((floor) => major(installed) > major(floor));
}

const FLOORS = [
  {
    name: 'body-parser',
    // express.json() and express.urlencoded() are body-parser, loaded from express's own tree.
    dir: packageDir('body-parser', packageDir('express', backendDir)),
    floors: ['1.20.9', '2.4.0'],
    advisories: 'GHSA-27r3-jxmh-p828',
  },
  {
    name: 'sharp',
    dir: packageDir('sharp', backendDir),
    floors: ['0.35.5'],
    advisories: 'GHSA-f88m-g3jw-g9cj, GHSA-rgj7-g3m4-5g8c, GHSA-wq5f-xc86-pv6w',
  },
  {
    name: 'sanitize-html',
    dir: packageDir('sanitize-html', backendDir),
    floors: ['2.18.0'],
    advisories: 'GHSA-x3q4-9hxx-gx8m, GHSA-374f-7chj-9948, GHSA-cv27-6wvh-8x7j',
  },
] as const;

describe('runtime dependency floors (A-024)', () => {
  it('orders versions the way the floors need', () => {
    expect(meetsFloor('1.20.9', FLOORS[0].floors)).toBe(true);
    expect(meetsFloor('1.20.10', FLOORS[0].floors)).toBe(true);
    expect(meetsFloor('1.20.8', FLOORS[0].floors)).toBe(false);
    // Above 1.20.9, yet inside the 2.x range the same advisory covers.
    expect(meetsFloor('2.3.0', FLOORS[0].floors)).toBe(false);
    expect(meetsFloor('2.4.0', FLOORS[0].floors)).toBe(true);
    expect(meetsFloor('0.35.5-rc.1', FLOORS[1].floors)).toBe(false);
    expect(meetsFloor('0.33.5', FLOORS[1].floors)).toBe(false);
    expect(meetsFloor('2.17.7', FLOORS[2].floors)).toBe(false);
  });

  it.each(FLOORS)('installs $name at or above its patched release ($advisories)', (entry) => {
    const installed = versionOf(entry.dir);

    // G1: a version that is not a version would compare as anything.
    expect(installed).toMatch(/^\d+\.\d+\.\d+/);
    expect(
      meetsFloor(installed, entry.floors),
      `${entry.name} ${installed} is below ${entry.floors.join(' / ')}`,
    ).toBe(true);
  });
});

/**
 * A-024's sibling: `engines.node` said `>=20` while sanitize-html (2.17.7 already) declares
 * `>=22.12.0` and its htmlparser2 12 `>=20.19.0` (ESM-only, loaded through require(esm)), so the
 * preflight passed a Node the sanitiser cannot load on - and it compared majors only.
 */
describe('the Node floor (A-024)', () => {
  const repoRoot = path.resolve(backendDir, '..');
  const read = <T>(file: string): T =>
    JSON.parse(readFileSync(path.join(repoRoot, file), 'utf8')) as T;

  it('reads engines ranges the way npm writes them, comparing x.y.z', () => {
    expect(satisfiesNodeRange('v22.12.0', '>=22.12.0')).toBe(true);
    expect(satisfiesNodeRange('v22.5.1', '>=22.12.0')).toBe(false);
    expect(satisfiesNodeRange('v20.19.0', '^18 || ^20 || >= 21')).toBe(true);
    expect(satisfiesNodeRange('v19.0.0', '^18 || ^20 || >= 21')).toBe(false);
    expect(satisfiesNodeRange('v22.12.0', '>= 0.8.0')).toBe(true);
    expect(satisfiesNodeRange('v22.12.0', '^20.17.0 || >=22.9.0')).toBe(true);
    expect(satisfiesNodeRange('v22.12.0', '>=14.0.0 <22')).toBe(false);
    expect(compareVersions('22.12.0', '22.9.9')).toBeGreaterThan(0);
  });

  it('declares a floor that every runtime dependency accepts', () => {
    const declared = read<{ engines?: { node?: string } }>('package.json').engines?.node ?? '';
    const floor = floorOf(declared);
    expect(floor, `engines.node is "${declared}", not ">=x.y.z"`).not.toBeNull();

    const lock = read<{
      packages: Record<
        string,
        { dev?: boolean; optional?: boolean; engines?: unknown; version?: string }
      >;
    }>('package-lock.json');
    // Platform builds (sharp's @img/* binaries) are optional and install only where they match;
    // sharp itself carries the floor they share.
    const runtime = Object.entries(lock.packages).flatMap(([key, entry]) => {
      const node = (entry.engines as { node?: unknown } | undefined)?.node;
      return key.startsWith('node_modules/') &&
        !entry.dev &&
        !entry.optional &&
        typeof node === 'string'
        ? [{ name: key.replace(/^.*node_modules\//, ''), version: entry.version, node }]
        : [];
    });
    // G1: the lockfile's runtime tree really was read.
    expect(runtime.length).toBeGreaterThan(20);
    expect(runtime.map((entry) => entry.name)).toContain('sanitize-html');

    const unmet = runtime
      .filter((entry) => !satisfiesNodeRange(floor!, entry.node))
      .map((entry) => `${entry.name}@${entry.version} needs node ${entry.node}`);
    expect(unmet, `engines.node ${declared} is below what these need`).toEqual([]);
  });
});
