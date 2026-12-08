import { randomBytes } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { istDateString } from '@shared/time';

import { prisma } from '../src/config/prisma';
import { JOB_CODES } from '../src/jobs/codes';
import { scheduledJobs } from '../src/jobs/definitions';
import { runJob, type JobDefinition } from '../src/jobs/jobRunner';
import type { PurgeRun } from '../src/modules/lifecycle/retention.service';
import { codLimits, guardKeysOf } from '../src/modules/orders/codLimits';
import { idempotencyKeyRepository } from '../src/repositories/idempotencyKey.repository';
import { refreshTokenRepository } from '../src/repositories/refreshToken.repository';

/**
 * A-114, S8 - operational tables are purged by age on a leased schedule (SYSTEM_DESIGN §9), a
 * bounded batch at a time, one table's failure never stopping the others. Every assertion checks
 * both sides: what is past its retention is gone, what is inside it is still there.
 */

const TAG = randomBytes(4).toString('hex');
const MINUTE = 60_000;
const DAY = 86_400_000;

const ago = (ms: number): Date => new Date(Date.now() - ms);
const ahead = (ms: number): Date => new Date(Date.now() + ms);
const digest = (): string => randomBytes(32).toString('hex');
const unique = (): string => `${TAG}-${randomBytes(4).toString('hex')}`;

afterEach(() => {
  vi.restoreAllMocks();
});

function scheduled(code: string): JobDefinition<unknown, never> {
  const job = scheduledJobs().find((entry) => entry.code === code);
  expect(job, `the worker schedules no ${code} job (A-114)`).toBeDefined();
  return job!;
}

function purge(options: { batchSize?: number } = {}) {
  return runJob(scheduled(JOB_CODES.retentionPurge) as JobDefinition<PurgeRun, never>, {
    owner: `purger-${unique()}`,
    force: true,
    ...options,
  });
}

type Delegate = { count(args: { where: { id: { in: string[] } } }): Promise<number> };

function table(model: string): Delegate {
  const name = model.charAt(0).toLowerCase() + model.slice(1);
  return (prisma as unknown as Record<string, Delegate>)[name]!;
}

const idempotencyKey = (expiresAt: Date) =>
  prisma.idempotencyKey.create({
    data: {
      key: `retention-${unique()}`,
      scope: 'retention-test',
      principalType: 'SYSTEM',
      method: 'POST',
      path: '/retention',
      requestHash: digest(),
      expiresAt,
    },
  });

const refreshToken = (familyId: string, parentId: string | null, expiresAt: Date) =>
  prisma.refreshToken.create({
    data: {
      principalType: 'CUSTOMER',
      principalId: `retention-${TAG}`,
      tokenHash: digest(),
      familyId,
      parentId,
      expiresAt,
      createdAt: new Date(expiresAt.getTime() - 30 * DAY),
    },
  });

const loginAttempt = (createdAt: Date) =>
  prisma.loginAttempt.create({
    data: { realm: 'CUSTOMER', identifier: `retention-${unique()}`, success: false, createdAt },
  });

/** Rows past their retention, and rows inside it, per table, as the purge must leave them. */
async function seedEveryTable(): Promise<{
  expired: Record<string, string[]>;
  kept: Record<string, string[]>;
}> {
  const expired: Record<string, string[]> = {};
  const kept: Record<string, string[]> = {};
  const add = (side: Record<string, string[]>, model: string, ...ids: string[]): void => {
    side[model] = [...(side[model] ?? []), ...ids];
  };

  add(expired, 'IdempotencyKey', (await idempotencyKey(ago(MINUTE))).id);
  add(kept, 'IdempotencyKey', (await idempotencyKey(ahead(60 * MINUTE))).id);

  // A finished session goes whole; a live one keeps its sign-in row however old.
  const dead = `dead-${unique()}`;
  const deadRoot = await refreshToken(dead, null, ago(40 * DAY));
  const deadChild = await refreshToken(dead, deadRoot.id, ago(35 * DAY));
  const live = `live-${unique()}`;
  const liveRoot = await refreshToken(live, null, ago(40 * DAY));
  const liveChild = await refreshToken(live, liveRoot.id, ahead(20 * DAY));
  const recent = await refreshToken(`recent-${unique()}`, null, ago(10 * DAY));
  add(expired, 'RefreshToken', deadRoot.id, deadChild.id);
  add(kept, 'RefreshToken', liveRoot.id, liveChild.id, recent.id);

  const otp = (expiresAt: Date) =>
    prisma.otpChallenge.create({
      data: {
        channel: 'SMS',
        purpose: 'LOGIN',
        destination: `91${randomBytes(4).readUInt32BE(0)}`,
        codeHash: digest(),
        expiresAt,
      },
    });
  add(expired, 'OtpChallenge', (await otp(ago(31 * DAY))).id);
  add(kept, 'OtpChallenge', (await otp(ago(29 * DAY))).id);

  const link = (expiresAt: Date) =>
    prisma.verificationToken.create({
      data: {
        purpose: 'PASSWORD_RESET',
        principalType: 'CUSTOMER',
        principalId: `retention-${TAG}`,
        tokenHash: digest(),
        expiresAt,
      },
    });
  add(expired, 'VerificationToken', (await link(ago(31 * DAY))).id);
  add(kept, 'VerificationToken', (await link(ago(29 * DAY))).id);

  add(expired, 'LoginAttempt', (await loginAttempt(ago(91 * DAY))).id);
  add(kept, 'LoginAttempt', (await loginAttempt(ago(89 * DAY))).id);

  const query = (createdAt: Date, hasResults: boolean) =>
    prisma.searchQueryLog.create({
      data: {
        rawQuery: 'teak sofa',
        normalizedQuery: 'teak sofa',
        hasResults,
        resultCount: hasResults ? 3 : 0,
        createdAt,
      },
    });
  add(
    expired,
    'SearchQueryLog',
    (await query(ago(181 * DAY), false)).id,
    (await query(ago(181 * DAY), true)).id,
  );
  add(kept, 'SearchQueryLog', (await query(ago(179 * DAY), true)).id);

  const view = (entityType: string, at: Date) =>
    prisma.contentView.create({
      data: { entityType, entityId: `banner-${unique()}`, dayKey: istDateString(at), viewCount: 4 },
    });
  add(
    expired,
    'ContentView',
    (await view('BANNER_IMPRESSION', ago(182 * DAY))).id,
    (await view('BANNER_CLICK', ago(182 * DAY))).id,
  );
  add(kept, 'ContentView', (await view('BANNER_IMPRESSION', ago(178 * DAY))).id);

  const cart = await prisma.cart.create({ data: { sessionId: `retention-${unique()}` } });
  const cartEvent = (createdAt: Date) =>
    prisma.cartEvent.create({ data: { cartId: cart.id, type: 'ITEM_ADDED', createdAt } });
  add(expired, 'CartEvent', (await cartEvent(ago(181 * DAY))).id);
  add(kept, 'CartEvent', (await cartEvent(ago(179 * DAY))).id);

  const webhook = (status: string, receivedAt: Date) =>
    prisma.webhookEvent.create({
      data: {
        provider: 'RAZORPAY',
        providerEventId: `evt_${unique()}`,
        eventType: 'payment.captured',
        status,
        payloadJson: '{}',
        receivedAt,
      },
    });
  add(
    expired,
    'WebhookEvent',
    (await webhook('PROCESSED', ago(366 * DAY))).id,
    (await webhook('FAILED', ago(366 * DAY))).id,
  );
  add(kept, 'WebhookEvent', (await webhook('PROCESSED', ago(364 * DAY))).id);

  // `SUCCESS` is what the provider gateway journals today (A-166): a value outside the union.
  const operation = (startedAt: Date) =>
    prisma.providerOperation.create({
      data: {
        providerCode: 'manual',
        operation: 'createOrder',
        entityType: 'Shipment',
        entityId: `shp-${unique()}`,
        idempotencyKey: digest(),
        status: 'SUCCESS',
        startedAt,
      },
    });
  add(expired, 'ProviderOperation', (await operation(ago(366 * DAY))).id);
  add(kept, 'ProviderOperation', (await operation(ago(364 * DAY))).id);

  const notification = (event: string, createdAt: Date) =>
    prisma.notificationLog.create({
      data: {
        event,
        channel: 'EMAIL',
        recipient: 'retention@example.com',
        status: 'SENT',
        createdAt,
      },
    });
  add(
    expired,
    'NotificationLog',
    (await notification('ORDER_PLACED', ago(366 * DAY))).id,
    (await notification('ORDER_SHIPPED', ago(366 * DAY))).id,
  );
  add(kept, 'NotificationLog', (await notification('ORDER_PLACED', ago(364 * DAY))).id);

  const session = (status: string, expiresAt: Date) =>
    prisma.checkoutSession.create({
      data: { cartId: cart.id, quoteHash: digest(), quotedTotalPaise: 100_00, status, expiresAt },
    });
  add(
    expired,
    'CheckoutSession',
    (await session('EXPIRED', ago(31 * DAY))).id,
    (await session('PLACING', ago(31 * DAY))).id,
  );
  add(kept, 'CheckoutSession', (await session('EXPIRED', ago(29 * DAY))).id);

  // Kept a day (the caps' longest window) plus 30 days after its last use.
  const guard = (updatedAt: Date) =>
    prisma.codGuard.create({ data: { keyHash: digest(), updatedAt } });
  add(expired, 'CodGuard', (await guard(ago(32 * DAY))).id);
  add(kept, 'CodGuard', (await guard(ago(30 * DAY))).id);

  const importJob = (status: string, at: Date, finished: boolean) =>
    prisma.importJob.create({
      data: {
        entity: 'PRODUCT',
        status,
        fileName: 'retention.csv',
        createdAt: at,
        startedAt: at,
        finishedAt: finished ? at : null,
      },
    });
  add(
    expired,
    'ImportJob',
    (await importJob('COMPLETED', ago(91 * DAY), true)).id,
    (await importJob('FAILED_VALIDATION', ago(91 * DAY), true)).id,
  );
  // Work in progress is never purged, however old: the reaper decides what stopped.
  add(
    kept,
    'ImportJob',
    (await importJob('COMPLETED', ago(89 * DAY), true)).id,
    (await importJob('IMPORTING', ago(100 * DAY), false)).id,
  );

  const reindex = (status: string, at: Date, finished: boolean) =>
    prisma.searchIndexJob.create({
      data: { status, createdAt: at, startedAt: at, finishedAt: finished ? at : null },
    });
  add(expired, 'SearchIndexJob', (await reindex('COMPLETED', ago(91 * DAY), true)).id);
  add(
    kept,
    'SearchIndexJob',
    (await reindex('FAILED', ago(89 * DAY), true)).id,
    (await reindex('RUNNING', ago(100 * DAY), false)).id,
  );

  return { expired, kept };
}

describe('the retention purge (A-114)', () => {
  it('deletes what is past its retention in one run and keeps what is inside it, table by table', async () => {
    const { expired, kept } = await seedEveryTable();
    const models = Object.keys(expired).sort();

    // G1: every operational table is seeded on both sides, and the rows are really there.
    expect(models.length).toBeGreaterThanOrEqual(15);
    expect(Object.keys(kept).sort()).toEqual(models);
    for (const model of models) {
      expect(await table(model).count({ where: { id: { in: expired[model]! } } }), model).toBe(
        expired[model]!.length,
      );
    }

    const run = await purge();

    expect(run.ran).toBe(true);
    expect(run.result!.complete).toBe(true);
    expect(run.result!.failed).toEqual({});
    for (const model of models) {
      expect(await table(model).count({ where: { id: { in: expired[model]! } } }), model).toBe(0);
      expect(await table(model).count({ where: { id: { in: kept[model]! } } }), model).toBe(
        kept[model]!.length,
      );
      expect(run.result!.tables[model], `${model}: rows deleted`).toBeGreaterThanOrEqual(
        expired[model]!.length,
      );
    }

    // The run's metric is on its row, like every job's.
    const row = await prisma.maintenanceTask.findUniqueOrThrow({
      where: { name: JOB_CODES.retentionPurge },
    });
    expect(row).toMatchObject({ leaseOwner: null, lastError: null });
    expect(JSON.parse(row.lastResultJson!)).toMatchObject({ complete: true });
  });

  it('keeps the sign-in of a session that is still alive, so its sign-in time stays true (BC-27)', async () => {
    const principalId = `session-${unique()}`;
    const familyId = `family-${unique()}`;
    const signIn = await prisma.refreshToken.create({
      data: {
        principalType: 'CUSTOMER',
        principalId,
        tokenHash: digest(),
        familyId,
        expiresAt: ago(45 * DAY),
        usedAt: ago(70 * DAY),
        createdAt: ago(75 * DAY),
      },
    });
    const renewed = await prisma.refreshToken.create({
      data: {
        principalType: 'CUSTOMER',
        principalId,
        tokenHash: digest(),
        familyId,
        parentId: signIn.id,
        expiresAt: ago(40 * DAY),
        usedAt: ago(10 * DAY),
        createdAt: ago(70 * DAY),
      },
    });
    const latest = await prisma.refreshToken.create({
      data: {
        principalType: 'CUSTOMER',
        principalId,
        tokenHash: digest(),
        familyId,
        parentId: renewed.id,
        expiresAt: ahead(20 * DAY),
        createdAt: ago(10 * DAY),
      },
    });

    await purge();

    // The renewal in between is past its retention; the sign-in row is what the session list reads.
    expect(await prisma.refreshToken.findUnique({ where: { id: renewed.id } })).toBeNull();
    const [session] = await refreshTokenRepository.listSessions('CUSTOMER', principalId, false);
    expect(session?.signIn.id).toBe(signIn.id);
    expect(session?.latest.id).toBe(latest.id);
  });

  it('deletes in bounded batches until nothing is left, through the existing purge helpers', async () => {
    const keys = await Promise.all([1, 2, 3, 4, 5].map(() => idempotencyKey(ago(MINUTE))));
    const ids = keys.map((key) => key.id);
    const keyPurge = vi.spyOn(idempotencyKeyRepository, 'purgeExpired');
    const tokenPurge = vi.spyOn(refreshTokenRepository, 'deleteExpired');

    const run = await purge({ batchSize: 2 });

    expect(run.ran).toBe(true);
    expect(await prisma.idempotencyKey.count({ where: { id: { in: ids } } })).toBe(0);
    // Five rows two at a time: three statements at least, none of them larger than its batch.
    expect(keyPurge.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const [, limit] of keyPurge.mock.calls) expect(limit).toBe(2);
    for (const result of keyPurge.mock.results) {
      expect((await result.value) as number).toBeLessThanOrEqual(2);
    }
    // The helpers that had no caller (A-114) are the scheduled purge's.
    expect(tokenPurge).toHaveBeenCalled();
  });

  it("goes on with the other tables when one table's purge fails, and says which", async () => {
    const attempt = await loginAttempt(ago(91 * DAY));
    vi.spyOn(refreshTokenRepository, 'deleteExpired').mockRejectedValueOnce(
      new Error('Lock wait timeout exceeded'),
    );

    const run = await purge();

    expect(run.ran).toBe(true);
    expect(run.result!.complete).toBe(true);
    expect(run.result!.failed).toEqual({ RefreshToken: 'Lock wait timeout exceeded' });
    expect(await prisma.loginAttempt.findUnique({ where: { id: attempt.id } })).toBeNull();
  });

  it('never purges the guard row of a cash-on-delivery placement that is about to lock it (A-026)', async () => {
    const identity = {
      phone: `9198${String(randomBytes(4).readUInt32BE(0)).padStart(8, '0').slice(0, 8)}`,
      email: null,
      deviceId: null,
      ip: null,
    };
    const [keyHash] = guardKeysOf(identity);
    // A guard unused for 60 days: past its retention until a placement uses it again.
    const guard = await prisma.codGuard.create({
      data: { keyHash: keyHash!, updatedAt: ago(60 * DAY) },
    });

    // The placement makes sure of its rows before its transaction locks them (codLimits.prepare).
    await codLimits.prepare(identity);
    await purge();

    expect(await prisma.codGuard.findUnique({ where: { id: guard.id } })).not.toBeNull();
  });
});
