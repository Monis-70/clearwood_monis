import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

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
