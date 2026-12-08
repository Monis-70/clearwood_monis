import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';

/**
 * A-185 - the settings register: every setting the seeds create is read by something.
 *
 * A setting nothing reads is worse than none: an admin who changes it changes nothing, and a client
 * that shows it shows a figure the server does not act on (the return window was one, the old
 * contact keys another). The keys are this file's database, filled by the seed
 * (tests/global-setup.ts). A key is read when:
 *  - server code names it (`backend/src`, or a constant in `shared/src`; a comment, and the OpenAPI
 *    examples in `src/routes` and `src/docs`, are not readers);
 *  - it is public and a client reads it from `GET /settings/public` (CLIENT_READ, with the reader);
 *  - it is a seed marker, which only the seed's create-only guard reads.
 * A key stored now for a later phase is allowed only in READ_LATER, with the AUDIT item that brings
 * its reader, and only while nothing reads it: a reader arriving strikes the entry.
 */

const backendSrc = path.resolve(__dirname, '..', 'src');
const sharedSrc = path.resolve(__dirname, '..', '..', 'shared', 'src');
const NOT_READERS = [path.join(backendSrc, 'routes'), path.join(backendSrc, 'docs')];

/** Public keys a client reads and the server only serves. */
const CLIENT_READ: Record<string, string> = {
  'site.name': 'storefront src/lib/data/settings.ts: the shop name',
  'site.usp_line':
    'storefront src/lib/data/settings.ts: the USP line while site.usp_lines is absent',
};

/** Stored now, read later: the AUDIT item that brings the reader. */
const READ_LATER: Record<string, string> = {
  'fulfilment.courier_strategy': 'A-166 (Phase 10): courier quotes rank by it',
  'fulfilment.auto_ndr_policy': 'A-091 (Phase 10): the NDR decisions a courier carries out',
  'fulfilment.tracking_poll_minutes': 'A-089 (Phase 10): the leased tracking poller',
};

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (NOT_READERS.includes(full)) return [];
    if (statSync(full).isDirectory()) return sources(full);
    return full.endsWith('.ts') ? [withoutComments(readFileSync(full, 'utf8'))] : [];
  });
}

/** A key a comment mentions is not read: block comments and whole-line comments go. */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const code = [...sources(backendSrc), ...sources(sharedSrc)];

function namedByServer(key: string): boolean {
  return code.some((text) => [`'${key}'`, `"${key}"`, `\`${key}\``].some((q) => text.includes(q)));
}

describe('the settings register (A-185)', () => {
  it('reads every setting the seeds create', async () => {
    const seeded = await prisma.appSetting.findMany({ orderBy: { key: 'asc' } });

    // G1: an empty seed, or no source to search, would make every check below vacuous.
    expect(seeded.length).toBeGreaterThan(40);
    expect(code.length).toBeGreaterThan(100);
    expect(namedByServer('payment.cod.enabled')).toBe(true);

    const unread = seeded
      .filter((row) => row.group !== 'seed')
      .map((row) => row.key)
      .filter((key) => !namedByServer(key) && !CLIENT_READ[key] && !READ_LATER[key]);

    expect(
      unread,
      'These seeded settings are read by nothing: read each where it acts, stop seeding it, or ' +
        'say which AUDIT item will read it (READ_LATER). Never store a setting nothing can read.',
    ).toEqual([]);
  });

  it('keeps every register entry true: seeded, and read only by whom it says', async () => {
    const rows = new Map(
      (await prisma.appSetting.findMany()).map((row) => [row.key, row] as const),
    );

    for (const key of Object.keys(CLIENT_READ)) {
      // A client can only read what GET /settings/public serves.
      expect(rows.get(key), `${key} is not seeded`).toMatchObject({ isPublic: true });
    }

    for (const [key, reader] of Object.entries(READ_LATER)) {
      expect(rows.has(key), `${key} is not seeded`).toBe(true);
      expect(reader, key).toMatch(/\bA-\d{3}\b/);
      expect(namedByServer(key), `${key} is read now: strike it from READ_LATER`).toBe(false);
    }

    // Seed markers are private and belong to the seed alone.
    const markers = [...rows.values()].filter((row) => row.group === 'seed');
    expect(markers.length).toBeGreaterThan(0);
    for (const marker of markers) {
      expect(marker.key.startsWith('seed.'), marker.key).toBe(true);
      expect(marker.isPublic, marker.key).toBe(false);
    }
  });
});
