import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import type { Prisma } from '@prisma/client';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { catalogEvents } from '../src/events/catalogEvents';
import { passwordService } from '../src/modules/auth/password.service';
import { cartRepository } from '../src/repositories/cart.repository';
import {
  splitAccountRepository,
  splitRuleRepository,
} from '../src/repositories/payment.repository';
import { settingRepository } from '../src/repositories/setting.repository';
import { CONTENTION_CODES } from '../src/utils/conflictCodes';

import { hold, raceAgainst } from './helpers/heldRace';

/**
 * Keeps the contention register honest.
 *
 * The register in `src/utils/conflictCodes.ts` is only worth having if the codes in it are the
 * codes the services actually throw, and if the sweep of predicated writes behind it was real. A
 * list that drifts from the code is worse than no list, because it looks authoritative.
 *
 * The per-site review lives in PROJECT_CONTEXT §37. What is mechanised here is the part a reviewer
 * cannot hold in their head: that every registered code exists, that the classifier reads the
 * register rather than a copy, and that the number of predicated writes has not quietly changed.
 */

const srcDir = path.resolve(__dirname, '..', 'src');

function collect(dir: string): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...collect(full));
    else if (full.endsWith('.ts')) files.push(full);
  }

  return files;
}

const sources = collect(srcDir).map((file) => ({
  path: path.relative(srcDir, file),
  text: readFileSync(file, 'utf8'),
}));

/** A write whose effect depends on a WHERE clause the caller then inspects. */
const predicatedWrites = sources.flatMap((file) => {
  const hits: string[] = [];

  file.text.split(/\r?\n/).forEach((line, index) => {
    if (/\.updateMany\(|\$executeRaw|updateVersioned\(/.test(line)) {
      hits.push(`${file.path}:${index + 1}`);
    }
  });

  return hits;
});

describe('the contention register', () => {
  it('is non-empty and every code in it is thrown somewhere', () => {
    // G1: an empty register would make the assertions below prove nothing.
    expect(CONTENTION_CODES.length).toBeGreaterThan(3);

    const missing = CONTENTION_CODES.filter(
      (code) => !sources.some((file) => file.text.includes(`'${code}'`)),
    );

    expect(
      missing,
      'These codes are registered as meaning contention but nothing throws them. Either the ' +
        'service that used them is gone, or the register is stale.',
    ).toEqual([]);
  });

  it('is the only copy — the classifier must not keep its own list', () => {
    const helper = readFileSync(path.resolve(__dirname, 'helpers', 'concurrency.ts'), 'utf8');

    expect(helper).toContain('conflictCodes');
    expect(
      /const CONTENTION_APP_CODES = new Set\(\[[\s\S]*?'[A-Z_]+'/.test(helper),
      'the classifier has grown a second copy of the register',
    ).toBe(false);
  });

  it('swept a realistic number of predicated writes', () => {
    // G1: the review in PROJECT_CONTEXT §37 is meaningless if there was nothing to review.
    expect(predicatedWrites.length).toBeGreaterThan(20);
    expect(
      predicatedWrites.some((site) => site.includes('refundReservation')),
      'the site that started all this is no longer a predicated write',
    ).toBe(true);
  });

  it('leaves no read-then-CAS that reports contention as a business refusal', () => {
    /*
     * The shape that caused the defect: a WHERE clause pinning a MUTABLE column to a value the
     * caller read a moment earlier. `refundedPaise: order.refundedPaise` cannot be told apart from
     * a refusal when it matches nothing. `id: existing.id` is not that - an identity is not a
     * snapshot - so primary keys are excluded.
     */
    const IDENTITY = /^(id|key|variantId|orderId|transferId|couponId)$/;

    /*
     * The order number allocator pins deliberately and RETRIES on a miss rather than throwing a
     * business code, so a lost race is never reported as a refusal. It is measured concurrently by
     * tests/concurrency-numbering.test.ts. (Document numbers no longer read-then-CAS: A-079 takes
     * them with one atomic increment inside the issuing transaction.)
     */
    const EXEMPT = new Set(['repositories\\order.repository.ts']);

    const offenders: string[] = [];

    for (const file of sources) {
      if (EXEMPT.has(file.path) || EXEMPT.has(file.path.replace(/\\/g, '/'))) continue;

      const flat = file.text.replace(/\r?\n/g, ' ');
      // Only a WRITE whose row count the caller inspects; a `count()` filter is not a predicate.
      const pattern =
        /updateMany\(\s*\{\s*where:\s*\{[^}]*?\b(\w+):\s*(?:current|existing|order|transfer|coupon|variant|refund)\.\1\b/g;

      for (const match of flat.matchAll(pattern)) {
        if (IDENTITY.test(match[1]!)) continue;
        offenders.push(`${file.path}: ${match[0].slice(0, 90)}`);
      }
    }

    expect(
      offenders,
      'A predicate pinned to a value the caller already read cannot tell a lost race from a ' +
        "refusal. Compare against the row's own columns instead — see PROJECT_CONTEXT §37.",
    ).toEqual([]);
  });

  it('moves no money status with a plain update (M2)', () => {
    /*
     * Payments, refunds, transfers, reversals and webhook events change status only through a
     * predicated write - `advance` (the predecessor tables in paymentStates.ts), a claim, or the
     * undoing of one - so a stale writer matches nothing instead of moving a row backwards. A
     * plain `update` of `status` is what the refund paths did before the Phase 3 sweep.
     */
    const SCOPE = /^(modules[\\/]payments[\\/]|repositories[\\/]payment\.repository\.ts$)/;
    // The courier events' old release, used by tracking.service only: A-181, Phase 4.
    const KNOWN = new Set(['webhookEvent']);

    const scoped = sources.filter((file) => SCOPE.test(file.path));
    const offenders: string[] = [];

    for (const file of scoped) {
      const flat = file.text.replace(/\r?\n/g, ' ');
      const viaRepository = /\b(\w+Repository)\.update\(\s*[\w.!?]+,\s*\{([^}]*)\}/g;
      const viaClient =
        /\b(?:prisma|tx)\.(\w+)\.update\(\s*\{\s*where:\s*\{[^}]*\},\s*data:\s*\{([^}]*)\}/g;

      for (const match of [...flat.matchAll(viaRepository), ...flat.matchAll(viaClient)]) {
        if (!/\bstatus\b/.test(match[2]!) || KNOWN.has(match[1]!)) continue;
        offenders.push(`${file.path}: ${match[0].slice(0, 90)}`);
      }
    }

    // G1: the scope is the money code, and its predicated helper is in it.
    expect(scoped.length).toBeGreaterThan(10);
    expect(scoped.some((file) => file.text.includes('refundRepository.advance('))).toBe(true);
    expect(
      offenders,
      "A status written by a plain update can move a row backwards: use the entity's `advance` " +
        '(paymentStates.ts) or a claim - see PROJECT_CONTEXT §37.',
    ).toEqual([]);
  });

  it('moves no parcel or return status with a plain update (A-041)', () => {
    /*
     * A parcel's and a return's status change only through their compare-and-set
     * (`transitionStatus`, the return's completion claim), predicated on the status the move was
     * decided from and written in one transaction with the timeline and audit rows: a stale writer
     * matches nothing instead of moving a delivered parcel back or approving a rejected return.
     */
    const SCOPE =
      /^(modules[\\/]fulfilment[\\/]|repositories[\\/](shipment|return)\.repository\.ts$)/;
    const scoped = sources.filter((file) => SCOPE.test(file.path));
    const offenders: string[] = [];

    for (const file of scoped) {
      const flat = file.text.replace(/\r?\n/g, ' ');
      const viaRepository =
        /\b((?:shipment|return)Repository)\.update\(\s*[\w.!?]+,\s*\{([^}]*)\}/g;
      const viaClient =
        /\b(?:prisma|tx)\.(shipment|returnRequest)\.update\(\s*\{\s*where:\s*\{[^}]*\},\s*data:\s*\{([^}]*)\}/g;

      for (const match of [...flat.matchAll(viaRepository), ...flat.matchAll(viaClient)]) {
        if (!/\bstatus\b/.test(match[2]!)) continue;
        offenders.push(`${file.path}: ${match[0].slice(0, 90)}`);
      }
    }

    // G1: the scope is the fulfilment code, and both compare-and-sets have callers in it.
    expect(scoped.length).toBeGreaterThan(5);
    expect(scoped.some((file) => file.text.includes('shipmentRepository.transitionStatus('))).toBe(
      true,
    );
    expect(scoped.some((file) => file.text.includes('returnRepository.transitionStatus('))).toBe(
      true,
    );
    expect(
      offenders,
      'A parcel or return status written by a plain update can move it backwards: use its ' +
        '`transitionStatus` (the one writer) - see PROJECT_CONTEXT §37.',
    ).toEqual([]);
  });
});

/* ---------------------------------- A-164: payout edits claim the version they were made from */

describe('two edits of one payout row from the same version: one lands (A-164)', () => {
  const app = createApp();
  const TAG = randomBytes(4).toString('hex');
  const PASSWORD = 'Rosewood-Teak-2026';
  let session: { cookie: string; csrf: string };

  beforeAll(async () => {
    const email = `predicated.${TAG}@clearwood.local`;
    const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
    const user = await prisma.adminUser.create({
      data: {
        email,
        name: 'Predicated writes',
        passwordHash: await passwordService.hash(PASSWORD),
        status: 'ACTIVE',
      },
    });
    await prisma.adminUserRole.create({ data: { adminUserId: user.id, roleId: role.id } });

    const login = await request(app)
      .post('/api/v1/admin/auth/login')
      .send({ email, password: PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const raw = login.headers['set-cookie'];
    const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
    session = {
      cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
      csrf:
        cookies
          .find((cookie) => cookie.startsWith('cw_adm_csrf='))
          ?.split(';')[0]
          ?.split('=')[1] ?? '',
    };
  });

  const write = (method: 'post' | 'patch', url: string, body: object) =>
    request(app)
      [method](`/api/v1/admin/payments${url}`)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrf)
      .send(body);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Holds each of the first two reads of the row until both have happened, so both edits check
   * the same version before either writes: the race is real every time, not when timing allows.
   */
  function bothReadFirst(repository: {
    findById(id: string, client?: Prisma.TransactionClient): Promise<unknown>;
  }) {
    const real = repository.findById.bind(repository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    vi.spyOn(repository, 'findById').mockImplementation(async (id, client) => {
      const row = await real(id, client);
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return row as never;
    });
  }

  /** Two edits sent together, both from `version`: their statuses. */
  async function race(url: string, version: number, edits: [object, object]) {
    const answers = await Promise.all(
      edits.map((edit) => write('patch', url, { ...edit, version })),
    );
    return answers.map((answer) => answer.status).sort();
  }

  it('lets one of two simultaneous split account edits through and refuses the other', async () => {
    const created = await write('post', '/split-accounts', {
      key: `RACE_${TAG}`,
      name: 'Race workshop',
      providerAccountId: `acc_test_race_${TAG}`,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const account = created.body.data as { id: string; version: number };

    bothReadFirst(splitAccountRepository);
    const statuses = await race(`/split-accounts/${account.id}`, account.version, [
      { name: 'First edit' },
      { name: 'Second edit' },
    ]);

    expect(statuses).toEqual([200, 409]);
    expect(
      await prisma.splitAccount.findUniqueOrThrow({ where: { id: account.id } }),
    ).toMatchObject({ version: account.version + 1 });
  });

  it('lets one of two simultaneous split rule edits through and refuses the other', async () => {
    const created = await write('post', '/split-rules', {
      code: `race-${TAG}`,
      name: 'Race rule',
      mode: 'FIXED',
      valuePaise: 25_000,
      recipientKey: 'PARTNER_A',
      priority: 50,
      isActive: false,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const rule = created.body.data as { id: string; version: number };

    bothReadFirst(splitRuleRepository);
    const statuses = await race(`/split-rules/${rule.id}`, rule.version, [
      { valuePaise: 30_000 },
      { valuePaise: 40_000 },
    ]);

    expect(statuses).toEqual([200, 409]);
    expect(await prisma.splitRule.findUniqueOrThrow({ where: { id: rule.id } })).toMatchObject({
      version: rule.version + 1,
    });
  });
});

/* ------------------------------ A-092: two cart writes from the same If-Match, one lands */

describe('two cart writes from the same If-Match: one lands (A-092)', () => {
  const app = createApp();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A guest cart with a sofa and a table: its cookie, its id, its version and its two lines. */
  async function cartWithTwoLines() {
    const products = await prisma.product.findMany({
      where: { slug: { in: ['kabir-3-seater-fabric-sofa', 'banyan-live-edge-coffee-table'] } },
      include: { variants: { where: { deletedAt: null }, orderBy: { sku: 'asc' }, take: 1 } },
    });
    expect(products).toHaveLength(2);

    let cookie = '';
    let cart: { id: string; version: number; lines: { id: string }[] } | null = null;
    for (const product of products) {
      const added = await request(app)
        .post('/api/v1/cart/items')
        .set('Cookie', cookie)
        .send({ productId: product.id, variantId: product.variants[0]!.id });
      expect(added.status, JSON.stringify(added.body)).toBe(201);
      const raw = added.headers['set-cookie'];
      const minted = (Array.isArray(raw) ? raw : raw ? [raw] : []).find((value) =>
        value.startsWith('cw_cart='),
      );
      if (minted) cookie = minted.split(';')[0]!;
      cart = added.body.data as typeof cart;
    }
    expect(cart!.lines).toHaveLength(2);
    return { cookie, ...cart! };
  }

  /**
   * Holds each of the next two reads of the guest's cart until both have happened, so both writes
   * hold the same version before either writes: the race is real every time.
   */
  function bothReadTheCartFirst() {
    const real = cartRepository.findActiveByOwnerKey.bind(cartRepository);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    vi.spyOn(cartRepository, 'findActiveByOwnerKey').mockImplementation(async (key: string) => {
      const row = await real(key);
      if (arrived < 2) {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
      }
      return row;
    });
  }

  it('lets one of two simultaneous removals sent with the same If-Match through', async () => {
    const cart = await cartWithTwoLines();

    bothReadTheCartFirst();
    const answers = await Promise.all(
      cart.lines.map((line) =>
        request(app)
          .delete(`/api/v1/cart/items/${line.id}`)
          .set('Cookie', cart.cookie)
          .set('If-Match', String(cart.version)),
      ),
    );

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const refused = answers.find((answer) => answer.status === 409)!;
    expect(refused.body.error.code).toBe('CART_CONFLICT');
    const stored = await prisma.cart.findUniqueOrThrow({
      where: { id: cart.id },
      include: { items: true },
    });
    expect(stored.items).toHaveLength(1);
    expect(refused.body.error.details.currentVersion).toBe(stored.version);
    expect(stored.version).toBeGreaterThan(cart.version);
  });
});

/* -------------------- A-338: two first saves of a settings key both land, on one row */

describe('two first saves of a settings key that has no row: both land, on one row (A-338)', () => {
  const app = createApp();
  const TAG = randomBytes(4).toString('hex');
  const PASSWORD = 'Rosewood-Teak-2026';
  let session: { cookie: string; csrf: string };

  beforeAll(async () => {
    const email = `settings-race.${TAG}@clearwood.local`;
    const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
    await prisma.adminUser.create({
      data: {
        email,
        name: 'Settings race',
        passwordHash: await passwordService.hash(PASSWORD),
        status: 'ACTIVE',
        roles: { create: { roleId: role.id } },
      },
    });
    const login = await request(app)
      .post('/api/v1/admin/auth/login')
      .send({ email, password: PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const raw = login.headers['set-cookie'];
    const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
    session = {
      cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
      csrf:
        cookies
          .find((cookie) => cookie.startsWith('cw_adm_csrf='))
          ?.split(';')[0]
          ?.split('=')[1] ?? '',
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const save = (url: string, body: object) =>
    request(app)
      .put(`/api/v1/admin${url}`)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrf)
      .send(body)
      .then((answer) => answer);

  /** Every settings screen that saves through `setting.repository.ts`, and a key of it. */
  const SCREENS = [
    {
      screen: 'catalog',
      url: '/catalog/settings',
      key: 'catalog.show_out_of_stock',
      bodies: [{ showOutOfStock: true }, { showOutOfStock: false }],
    },
    {
      screen: 'pricing',
      url: '/pricing/settings',
      key: 'pricing.show_savings_badge',
      bodies: [{ showSavingsBadge: true }, { showSavingsBadge: false }],
    },
    {
      screen: 'payment',
      url: '/payments/settings',
      key: 'payment.capture_window_minutes',
      bodies: [{ captureWindowMinutes: 720 }, { captureWindowMinutes: 1440 }],
    },
    {
      screen: 'shipping',
      url: '/shipping/settings',
      key: 'fulfilment.return_window_days',
      bodies: [{ returnWindowDays: 7 }, { returnWindowDays: 14 }],
    },
    {
      screen: 'content',
      url: '/content/settings',
      key: 'site.address',
      bodies: [
        { 'site.address': 'Kirti Nagar, New Delhi' },
        { 'site.address': 'Okhla, New Delhi' },
      ],
    },
  ];

  it.each(SCREENS)(
    '$screen: both answer 200, one row holds the key, and each save has its own audit row',
    async ({ url, key, bodies }) => {
      // A key never stored: the seed's row, if it has one, goes first (this file's own database).
      await prisma.appSetting.deleteMany({ where: { key } });
      // The previous save's delivery waits for locks too, and would let the held save go early.
      await catalogEvents.settled();

      // A save reads its keys under their locks (`lockValues`); for a key with no row that is a
      // lock on the gap, which the other save takes as well. The first is held there until the
      // second waits to insert into that gap; then the first inserts too: MySQL's deadlock.
      const held = hold();
      const real = settingRepository.lockValues.bind(settingRepository);
      let reads = 0;
      vi.spyOn(settingRepository, 'lockValues').mockImplementation(async (keys, tx) => {
        const values = await real(keys, tx);
        reads += 1;
        if (reads === 1) {
          held.reach();
          await held.released;
        }
        return values;
      });

      const first = save(url, bodies[0]!);
      const heldFirst = await Promise.race([
        held.reached.then(() => true),
        first.then(() => false),
      ]);
      expect(heldFirst, 'the first save ended before it read its key').toBe(true);
      const second = save(url, bodies[1]!);
      await raceAgainst(held, [second]);
      const answers = await Promise.all([first, second]);

      expect(
        answers.map((answer) => answer.status),
        JSON.stringify(answers.map((answer) => answer.body)),
      ).toEqual([200, 200]);
      expect(await prisma.appSetting.count({ where: { key } })).toBe(1);
      // The deadlock's victim wrote nothing the first time: one row per save, from its request.
      for (const answer of answers) {
        const rows = await prisma.auditLog.findMany({
          where: { requestId: answer.headers['x-request-id'] as string },
        });
        expect(rows.map((row) => row.action)).toEqual([
          expect.stringMatching(/^(SETTING_CHANGED|UPDATE)$/),
        ]);
      }
    },
  );
});
