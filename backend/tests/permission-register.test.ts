import { describe, expect, it } from 'vitest';

import { PERMISSION_CODES, type Permission } from '@shared/enums';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { GUARD_META, type GuardMeta } from '../src/middleware/requirePermission';
import { anyKindRequires } from '../src/modules/jobs/adminJobKinds';

import { routeChains } from './helpers/routes';

/**
 * A-175 - a permission a role can be given is a promise that it guards something: a seeded code no
 * mounted route requires is a checkbox in the role editor that does nothing. Every seeded code is
 * required by a route's guard, or is listed below as reserved, with the reason it guards no route.
 * Read from the routes Express has actually mounted and the rows the seed wrote, never from a
 * second copy of either.
 */

/** None today: every seeded code guards a route. A code added ahead of its route is listed here. */
const RESERVED: Partial<Record<Permission, string>> = {};

const guardOf = (handler: unknown): GuardMeta | undefined =>
  (handler as Record<string, GuardMeta | undefined>)[GUARD_META];

/** Every permission code a mounted route's guards require, with the routes requiring it. */
function guardedCodes(): Map<string, string[]> {
  const guarded = new Map<string, string[]>();
  for (const [route, chain] of routeChains(createApp())) {
    for (const meta of chain.map(guardOf)) {
      if (meta?.kind !== 'permission') continue;
      for (const code of meta.codes) guarded.set(code, [...(guarded.get(code) ?? []), route]);
    }
  }
  return guarded;
}

describe('the permission register (A-175)', () => {
  const guarded = guardedCodes();

  it('reads the guards off the mounted routes (G1: not empty)', () => {
    expect(guarded.size).toBeGreaterThan(20);
    expect(guarded.get('order.customer.read')).toContain('GET /api/v1/admin/customers');
  });

  it('every seeded permission guards a route, or is reserved with a reason', async () => {
    const seeded = (await prisma.permission.findMany({ select: { code: true } })).map(
      (row) => row.code,
    );
    expect(seeded.sort()).toEqual([...PERMISSION_CODES].sort());

    const unguarded = seeded.filter((code) => !guarded.has(code) && !(code in RESERVED));
    expect(unguarded, 'seeded codes no mounted route requires').toEqual([]);

    for (const [code, reason] of Object.entries(RESERVED)) {
      expect(guarded.get(code), `${code} guards a route: it is no longer reserved`).toBeUndefined();
      expect(reason.length, `${code} needs a reason`).toBeGreaterThan(20);
    }
  });

  it('a guard requires only registered codes', () => {
    const unknown = [...guarded.keys()].filter(
      (code) => !(PERMISSION_CODES as readonly string[]).includes(code),
    );
    expect(unknown).toEqual([]);
  });

  it('the background jobs ask only for codes some route also requires', () => {
    expect(anyKindRequires().filter((code) => !guarded.has(code))).toEqual([]);
  });
});
