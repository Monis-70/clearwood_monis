import { createHash, randomBytes } from 'node:crypto';
import { utimes } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { istDateString } from '@shared/time';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { logger } from '../src/config/logger';
import { prisma } from '../src/config/prisma';
import { privateStorage } from '../src/container';
import { privateLocalDir } from '../src/drivers/storage/private.storage';
import { outbox } from '../src/events/outbox';
import { deliver } from '../src/events/outboxDelivery';
import { JOB_CODES } from '../src/jobs/codes';
import { adminJobsJob, scheduledJobs } from '../src/jobs/definitions';
import { runJob, type JobDefinition } from '../src/jobs/jobRunner';
import { passwordService } from '../src/modules/auth/password.service';
import {
  importService,
  keptImportFileKey,
} from '../src/modules/catalog-admin/import-export/import.service';
import type { ReapRun } from '../src/modules/lifecycle/reaper.service';
import {
  PURGE_TARGETS,
  retentionService,
  type PurgeCursor,
  type PurgedPage,
  type PurgeRun,
} from '../src/modules/lifecycle/retention.service';
import { mediaService } from '../src/modules/media/media.service';
import { codLimits, guardKeysOf } from '../src/modules/orders/codLimits';
import { searchAdminService } from '../src/modules/storefront/searchAdmin.service';
import { idempotencyKeyRepository } from '../src/repositories/idempotencyKey.repository';
import { otpSendGuardRepository } from '../src/repositories/otpChallenge.repository';
import { refreshTokenRepository } from '../src/repositories/refreshToken.repository';

/**
 * A-114, S8 - operational tables are purged by age on a leased schedule (SYSTEM_DESIGN §9), a
 * bounded batch at a time, one table's failure never stopping the others; work a crash left in
 * progress is recovered by a reaper. Every assertion checks both sides: what is past its
 * retention (or stuck) is gone (or failed), what is inside it (or alive) is untouched.
 */

const TAG = randomBytes(4).toString('hex');
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const PASSWORD = 'Rosewood-Teak-2026';

const app = createApp();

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

function reap() {
  return runJob(scheduled(JOB_CODES.stuckJobReaper) as JobDefinition<ReapRun, never>, {
    owner: `reaper-${unique()}`,
    force: true,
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

/**
 * How long a guest session's rows outlive its last activity: the cookie's lifetime from the request
 * that last slid it, and the day by which a visit that changed nothing may be recorded late.
 */
const GUEST_WINDOW = env.CART_GUEST_TTL_DAYS * DAY + DAY;

type Shopper = { customerId: string } | { sessionId: string };

const viewed = (shopper: Shopper, viewedAt: Date) =>
  prisma.recentlyViewed.create({
    data: { ...shopper, productId: `product-${unique()}`, viewedAt, createdAt: viewedAt },
  });

const wishlist = (
  shopper: Shopper,
  updatedAt: Date,
  options: { items?: number; shared?: boolean; deleted?: boolean } = {},
) =>
  prisma.wishlist.create({
    data: {
      ...shopper,
      itemCount: options.items ?? 0,
      createdAt: updatedAt,
      updatedAt,
      ...(options.shared ? { isPublic: true, shareToken: `share-${unique()}` } : {}),
      ...(options.deleted ? { deletedAt: updatedAt } : {}),
      items: {
        create: Array.from({ length: options.items ?? 0 }, () => ({
          productId: `product-${unique()}`,
          lineKey: digest(),
          createdAt: updatedAt,
          updatedAt,
        })),
      },
    },
    include: { items: true },
  });

/** A seeded product a guest can save: a save of it is refused only by the list it is sent to. */
async function savable(): Promise<{ productId: string; variantId: string }> {
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug: 'nilgiri-rocking-chair' },
    include: {
      variants: { where: { deletedAt: null, isActive: true }, orderBy: { sku: 'asc' }, take: 1 },
    },
  });
  return { productId: product.id, variantId: product.variants[0]!.id };
}

/** The guest cookie a response set (`<session>.<expiry>.<signature>`), if it set one. */
function setGuestCookie(response: request.Response): string | null {
  const raw = response.headers['set-cookie'] as string[] | string | undefined;
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const set = cookies.find((value) => value.startsWith(`${env.CART_COOKIE_NAME}=`));
  return set ? set.split(';')[0]! : null;
}

/** The guest cookie a response set, and the session it names. */
function guestCookieOf(response: request.Response): { cookie: string; sessionId: string } {
  const cookie = setGuestCookie(response);
  expect(cookie, 'the response set the guest cookie').not.toBeNull();
  return { cookie: cookie!, sessionId: cookie!.split('=')[1]!.split('.')[0]! };
}

/**
 * A-202 - a browser in a scenario counted in days. It sends the last guest cookie a response set,
 * which lasts as long as the server signed it for, counted from the day it was set.
 */
class GuestBrowser {
  cookie = '';
  private lastsUntilDay = Number.NEGATIVE_INFINITY;

  take(response: request.Response, day: number): request.Response {
    const cookie = setGuestCookie(response);
    if (cookie) {
      const expiresAtMs = Number(cookie.split('=')[1]!.split('.')[1]);
      this.cookie = cookie;
      this.lastsUntilDay = day + (expiresAtMs - Date.now()) / DAY;
    }
    return response;
  }

  readsOn(day: number): boolean {
    return this.cookie !== '' && day < this.lastsUntilDay;
  }

  get sessionId(): string {
    return this.cookie.split('=')[1]!.split('.')[0]!;
  }
}

/** The scenario's clock moves on: a guest session's stored rows move `days` into the past. */
async function age(sessionId: string, days: number): Promise<void> {
  const back = (at: Date): Date => new Date(at.getTime() - days * DAY);
  const lists = await prisma.wishlist.findMany({ where: { sessionId }, include: { items: true } });
  for (const list of lists) {
    await prisma.wishlist.update({
      where: { id: list.id },
      data: { createdAt: back(list.createdAt), updatedAt: back(list.updatedAt) },
    });
    for (const item of list.items) {
      await prisma.wishlistItem.update({
        where: { id: item.id },
        data: {
          addedAt: back(item.addedAt),
          createdAt: back(item.createdAt),
          updatedAt: back(item.updatedAt),
        },
      });
    }
  }
  for (const view of await prisma.recentlyViewed.findMany({ where: { sessionId } })) {
    await prisma.recentlyViewed.update({
      where: { id: view.id },
      data: { viewedAt: back(view.viewedAt), createdAt: back(view.createdAt) },
    });
  }
}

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

  // A guest's rows go once nothing of their session changed for the cookie's lifetime and a day,
  // a list they shared by its link with the rest; a customer's never do (account closure, BC-29).
  const quiet = `quiet-${unique()}`;
  const awake = `awake-${unique()}`;
  add(
    expired,
    'RecentlyViewed',
    (await viewed({ sessionId: quiet }, ago(GUEST_WINDOW + MINUTE))).id,
  );
  add(
    kept,
    'RecentlyViewed',
    (await viewed({ sessionId: awake }, ago(GUEST_WINDOW - MINUTE))).id,
    (await viewed({ customerId: `customer-${unique()}` }, ago(400 * DAY))).id,
  );
  add(
    expired,
    'Wishlist',
    (await wishlist({ sessionId: quiet }, ago(GUEST_WINDOW + MINUTE), { items: 2 })).id,
    (await wishlist({ sessionId: quiet }, ago(GUEST_WINDOW + MINUTE), { shared: true })).id,
  );
  add(
    kept,
    'Wishlist',
    (await wishlist({ sessionId: awake }, ago(GUEST_WINDOW - MINUTE))).id,
    (await wishlist({ sessionId: awake }, ago(GUEST_WINDOW - MINUTE), { shared: true })).id,
    (await wishlist({ customerId: `customer-${unique()}` }, ago(400 * DAY))).id,
    (await wishlist({ customerId: `customer-${unique()}` }, ago(400 * DAY), { shared: true })).id,
  );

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

  // A job-form job goes 90 days after it finishes; one still queued or running never does.
  const adminJob = (status: string, at: Date, finished: boolean) =>
    prisma.adminJob.create({
      data: {
        kind: 'collections.evaluate-all',
        status,
        optionsJson: '{}',
        queuedAt: at,
        startedAt: at,
        finishedAt: finished ? at : null,
      },
    });
  add(
    expired,
    'AdminJob',
    (await adminJob('SUCCEEDED', ago(91 * DAY), true)).id,
    (await adminJob('FAILED', ago(91 * DAY), true)).id,
  );
  add(
    kept,
    'AdminJob',
    (await adminJob('SUCCEEDED', ago(89 * DAY), true)).id,
    (await adminJob('QUEUED', ago(100 * DAY), false)).id,
    (await adminJob('RUNNING', ago(100 * DAY), false)).id,
  );

  // An outbox event goes 7 days after its delivery (its last change when it records none), a DEAD
  // one 90 days after it died; a PENDING one never does, however old (A-129).
  const outboxEvent = (
    status: string,
    at: { due: Date; delivered?: Date | null; updated?: Date },
  ) =>
    prisma.outboxEvent.create({
      data: {
        topic: 'product.changed',
        aggregateType: 'Product',
        aggregateId: `product-${unique()}`,
        payloadJson: '{}',
        dedupeKey: `retention-${unique()}`,
        status,
        nextAttemptAt: at.due,
        deliveredAt: at.delivered ?? null,
        createdAt: at.due,
        updatedAt: at.updated ?? at.delivered ?? at.due,
      },
    });
  add(
    expired,
    'OutboxEvent',
    (await outboxEvent('DONE', { due: ago(8 * DAY), delivered: ago(8 * DAY) })).id,
    (await outboxEvent('DONE', { due: ago(9 * DAY), delivered: null, updated: ago(8 * DAY) })).id,
    (await outboxEvent('DEAD', { due: ago(91 * DAY) })).id,
  );
  add(
    kept,
    'OutboxEvent',
    (await outboxEvent('DONE', { due: ago(6 * DAY), delivered: ago(6 * DAY) })).id,
    // Due before the window but delivered inside it (the worker was away): the delivery counts.
    (await outboxEvent('DONE', { due: ago(10 * DAY), delivered: ago(6 * DAY) })).id,
    (await outboxEvent('DEAD', { due: ago(89 * DAY) })).id,
    (await outboxEvent('PENDING', { due: ago(400 * DAY) })).id,
  );

  // A-020: a sign-in throttle goes once idle LOGIN_THROTTLE_DECAY_HOURS (24) with no cooldown
  // running - a client's row, the row of an identifier no account has and an account's alarm
  // alike. A client still cooling down, a recent row and an alarm inside its 24 hours on the
  // attention queue (its quiet window over or not) stay.
  const throttle = (kind: 'client' | 'unknown' | 'alarm', at: Date, cooldownUntil: Date | null) =>
    prisma.signInThrottle.create({
      data: {
        realm: kind === 'alarm' ? 'CUSTOMER:ALARM' : 'CUSTOMER',
        accountKey: kind === 'unknown' ? `~${digest().slice(0, 48)}` : `retention-${unique()}`,
        clientHash: kind === 'alarm' ? '*' : digest(),
        clientLabel: kind === 'alarm' ? 'many clients' : '203.0.113.9',
        failures: 5,
        level: 1,
        cooldownUntil,
        lastFailureAt: at,
        createdAt: at,
        updatedAt: at,
      },
    });
  const decay = env.LOGIN_THROTTLE_DECAY_HOURS * HOUR;
  const alarmWindow = env.LOGIN_ALARM_WINDOW_MINUTES * MINUTE;
  const idleSince = ago(decay + MINUTE);
  const lately = ago(decay - MINUTE);
  add(
    expired,
    'SignInThrottle',
    (await throttle('client', idleSince, new Date(idleSince.getTime() + MINUTE))).id,
    (await throttle('unknown', idleSince, null)).id,
    (await throttle('alarm', idleSince, new Date(idleSince.getTime() + alarmWindow))).id,
  );
  add(
    kept,
    'SignInThrottle',
    // Its last failure is a day old, but the cooldown it started still runs.
    (await throttle('client', idleSince, ahead(MINUTE))).id,
    (await throttle('client', lately, null)).id,
    (await throttle('alarm', lately, new Date(lately.getTime() + alarmWindow))).id,
    (await throttle('alarm', ago(MINUTE), ahead(alarmWindow - MINUTE))).id,
  );

  // A-020 (S3): a one-time code send's guard row goes a day after a send last locked it.
  const sendGuard = (updatedAt: Date) =>
    prisma.otpSendGuard.create({ data: { keyHash: digest(), updatedAt } });
  add(expired, 'OtpSendGuard', (await sendGuard(ago(DAY + MINUTE))).id);
  add(kept, 'OtpSendGuard', (await sendGuard(ago(DAY - MINUTE))).id);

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
    expect(run.result!.unfinished).toBe(false);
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
    expect(JSON.parse(row.lastResultJson!)).toMatchObject({ unfinished: false });
    // Nothing for a later test's worker tick to pick up.
    await prisma.adminJob.deleteMany({ where: { id: { in: kept.AdminJob! } } });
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

  it('logs a run that found nothing to delete at debug, and one that deleted something at info (A-129)', async () => {
    // Whatever earlier tests left past its retention goes first.
    await purge();
    const info = vi.spyOn(logger, 'info');
    const debug = vi.spyOn(logger, 'debug');
    const completed = (spy: typeof info) =>
      spy.mock.calls.filter(
        ([context, message]) =>
          message === 'job run completed' &&
          (context as { job?: string }).job === JOB_CODES.retentionPurge,
      ).length;

    const idle = await purge();
    expect(idle.result).toMatchObject({ deleted: 0, failed: {} });
    expect(completed(debug)).toBe(1);
    expect(completed(info)).toBe(0);

    await loginAttempt(ago(91 * DAY));
    const busy = await purge();
    expect(busy.result!.deleted).toBeGreaterThan(0);
    expect(completed(info)).toBe(1);
    expect(completed(debug)).toBe(1);
  });

  it('says a run whose time was up left the rest for the next run', async () => {
    const attempt = await loginAttempt(ago(91 * DAY));

    const run = await retentionService.purge({ batchSize: 10, stopAt: Date.now() - 1 });

    expect(run).toMatchObject({ unfinished: true, deleted: 0 });
    expect(await prisma.loginAttempt.count({ where: { id: attempt.id } })).toBe(1);
  });

  it("goes on with the other tables when one table's purge fails, and says which", async () => {
    const attempt = await loginAttempt(ago(91 * DAY));
    vi.spyOn(refreshTokenRepository, 'deleteExpired').mockRejectedValueOnce(
      new Error('Lock wait timeout exceeded'),
    );

    const run = await purge();

    expect(run.ran).toBe(true);
    expect(run.result!.unfinished).toBe(false);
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

  it('never purges the guard row of a one-time code send that is about to lock it (A-020)', async () => {
    const keyHash = digest();
    // A guard no send has locked for two days: past its retention until a send uses it again.
    const guard = await prisma.otpSendGuard.create({ data: { keyHash, updatedAt: ago(2 * DAY) } });

    // A send makes sure of its rows, marking them used, before its transaction locks them.
    await otpSendGuardRepository.ensure([keyHash], new Date());
    await purge();

    expect(await prisma.otpSendGuard.findUnique({ where: { id: guard.id } })).not.toBeNull();
  });
});

describe("a guest's wishlists and recently viewed products (A-114)", () => {
  it('goes once no browser can read them: nothing of their session changed for the cookie lifetime and a day', async () => {
    const old = ago(40 * DAY);
    const recent = ago(2 * DAY);
    const cookieless = (prefix: string): string => `${prefix}-${unique()}`;

    // Sessions still in use somewhere: a cart, an item on a list, a product viewed.
    const shopping = cookieless('shopping');
    const shoppingView = await viewed({ sessionId: shopping }, old);
    const shoppingList = await wishlist({ sessionId: shopping }, old, { items: 1 });
    await prisma.cart.create({ data: { sessionId: shopping, updatedAt: recent } });

    const editing = cookieless('editing');
    const editingList = await wishlist({ sessionId: editing }, old, { items: 1 });
    await prisma.wishlistItem.update({
      where: { id: editingList.items[0]!.id },
      data: { updatedAt: recent },
    });

    const browsing = cookieless('browsing');
    const browsingOld = await viewed({ sessionId: browsing }, old);
    const browsingList = await wishlist({ sessionId: browsing }, old);
    await viewed({ sessionId: browsing }, recent);

    // A session whose cookie is gone: its lists (deleted, shared or neither, with their items) and
    // its views go; its cart is the cart clean-up's (A-051).
    const gone = cookieless('gone');
    const goneView = await viewed({ sessionId: gone }, old);
    const goneList = await wishlist({ sessionId: gone }, old, { items: 2 });
    const goneDeleted = await wishlist({ sessionId: gone }, old, { deleted: true });
    const goneShared = await wishlist({ sessionId: gone }, old, { shared: true });
    const goneCart = await prisma.cart.create({ data: { sessionId: gone, updatedAt: old } });
    const nobodys = await prisma.recentlyViewed.create({
      data: { productId: `product-${unique()}`, viewedAt: old },
    });
    // Someone holding the link reads the shared list; that does not keep it.
    const sharedLink = `/api/v1/wishlists/shared/${goneShared.shareToken!}`;
    expect((await request(app).get(sharedLink)).status).toBe(200);

    // A customer's rows are never the purge's, however old, shared or not (account closure, BC-29).
    const customerId = `customer-${unique()}`;
    const customerView = await viewed({ customerId }, ago(400 * DAY));
    const customerList = await wishlist({ customerId }, ago(400 * DAY), { items: 1 });
    const customerShared = await wishlist({ customerId }, ago(400 * DAY), { shared: true });

    const run = await purge();

    expect(run.result!.failed).toEqual({});
    const views = (ids: string[]) => prisma.recentlyViewed.count({ where: { id: { in: ids } } });
    const lists = (ids: string[]) => prisma.wishlist.count({ where: { id: { in: ids } } });
    const items = (ids: string[]) =>
      prisma.wishlistItem.count({ where: { wishlistId: { in: ids } } });

    expect(await views([shoppingView.id, browsingOld.id, customerView.id])).toBe(3);
    expect(
      await lists([
        shoppingList.id,
        editingList.id,
        browsingList.id,
        customerList.id,
        customerShared.id,
      ]),
    ).toBe(5);
    expect(await items([shoppingList.id, editingList.id, customerList.id])).toBe(3);

    expect(await views([goneView.id, nobodys.id])).toBe(0);
    expect(await lists([goneList.id, goneDeleted.id, goneShared.id])).toBe(0);
    expect(await items([goneList.id])).toBe(0);
    expect((await request(app).get(sharedLink)).status).toBe(404);
    expect(await prisma.cart.count({ where: { id: goneCart.id } })).toBe(1);
  });

  it('recounts the products a purged guest list held, so popularity never counts a list that is gone (A-129)', async () => {
    const product = (key: string) =>
      prisma.product.create({
        data: {
          sku: `RT-${key}-${unique()}`,
          slug: `rt-${key}-${unique()}`,
          name: `Retained ${key}`,
        },
      });
    const held = await product('held');
    const forgotten = await product('forgotten');
    const old = ago(GUEST_WINDOW + MINUTE);
    const list = (productId: string, deletedAt: Date | null) =>
      prisma.wishlist.create({
        data: {
          sessionId: `gone-${unique()}`,
          itemCount: 1,
          createdAt: old,
          updatedAt: old,
          deletedAt,
          items: { create: { productId, lineKey: digest(), createdAt: old, updatedAt: old } },
        },
      });
    // The counts the storefront ranks by: a live list's item counts, a deleted list's does not.
    const live = await list(held.id, null);
    const deleted = await list(forgotten.id, old);
    await prisma.productStat.create({ data: { productId: held.id, wishlistCount: 1 } });
    const since = new Date(Date.now() - 1_000);

    await purge();
    await outbox.settled();
    await deliver({ owner: `retention-${unique()}`, includeWorkerOnly: true });

    expect(await prisma.wishlist.count({ where: { id: { in: [live.id, deleted.id] } } })).toBe(0);
    const stat = await prisma.productStat.findUniqueOrThrow({ where: { productId: held.id } });
    expect(stat.wishlistCount).toBe(0);
    // A deleted list's items counted for nothing: its purge announces no recount.
    const announced = (
      await prisma.outboxEvent.findMany({
        where: { topic: 'wishlist.changed', createdAt: { gte: since } },
        select: { payloadJson: true },
      })
    ).flatMap((row) => (JSON.parse(row.payloadJson) as { productIds: string[] }).productIds);
    expect(announced).toContain(held.id);
    expect(announced).not.toContain(forgotten.id);
  });

  it('never takes the rows a guest cookie still reads: a refused save renews no cookie (A-202)', async () => {
    // The review's scenario. Day 0: three guests keep a list and view a product.
    const guests = {
      refused: new GuestBrowser(),
      saved: new GuestBrowser(),
      silent: new GuestBrowser(),
    };
    const lists: Record<string, string> = {};
    for (const [name, browser] of Object.entries(guests)) {
      const first = browser.take(await request(app).get('/api/v1/wishlists'), 0);
      expect(first.status).toBe(200);
      // A-201: the first visit's read sets the cookie and stores nothing; a save keeps the list.
      const kept = browser.take(
        await request(app)
          .post('/api/v1/wishlists')
          .set('Cookie', browser.cookie)
          .send({ name: 'Kept on day zero' }),
        0,
      );
      expect(kept.status).toBe(201);
      lists[name] = (kept.body as { data: { id: string } }).data.id;
      await viewed({ sessionId: browser.sessionId }, new Date());
      await age(browser.sessionId, 20);
    }

    // Day 20: one guest's saves are refused - their list is full, then a list that is not theirs.
    // The product is one they could save anywhere else, so each list is what refuses it.
    await prisma.wishlistItem.createMany({
      data: Array.from({ length: env.WISHLIST_MAX_ITEMS }, () => ({
        wishlistId: lists.refused!,
        productId: `product-${unique()}`,
        lineKey: digest(),
        addedAt: ago(20 * DAY),
        createdAt: ago(20 * DAY),
        updatedAt: ago(20 * DAY),
      })),
    });
    await prisma.wishlist.update({
      where: { id: lists.refused! },
      data: { itemCount: env.WISHLIST_MAX_ITEMS, updatedAt: ago(20 * DAY) },
    });
    const product = await savable();
    for (const url of [
      `/api/v1/wishlists/${lists.refused!}/items`,
      `/api/v1/wishlists/missing-${unique()}/items`,
    ]) {
      const refusal = await request(app)
        .post(url)
        .set('Cookie', guests.refused.cookie)
        .send(product);
      expect([404, 422]).toContain(refusal.status);
      guests.refused.take(refusal, 20);
    }
    // Another guest's save succeeds and is stored.
    const renamed = await request(app)
      .patch(`/api/v1/wishlists/${lists.saved!}`)
      .set('Cookie', guests.saved.cookie)
      .send({ name: 'Day twenty', version: 0 });
    expect(renamed.status).toBe(200);
    guests.saved.take(renamed, 20);

    // Day 31: the purge runs.
    for (const browser of Object.values(guests)) await age(browser.sessionId, 11);
    await purge();

    // Whatever cookie a browser still holds reads every row it read before the purge.
    for (const [name, browser] of Object.entries(guests)) {
      const rows =
        (await prisma.wishlist.count({ where: { id: lists[name]! } })) +
        (await prisma.recentlyViewed.count({ where: { sessionId: browser.sessionId } }));
      expect(rows, `${name}: the list and the product viewed`).toBe(browser.readsOn(31) ? 2 : 0);
    }
    // The save that succeeded kept its guest's rows; the refused ones kept the day-0 cookie, which
    // expired at day 30, so that guest's rows went like those of the guest who never came back.
    expect(guests.saved.readsOn(31)).toBe(true);
    expect(guests.refused.readsOn(31)).toBe(false);
    expect(guests.silent.readsOn(31)).toBe(false);
  });

  it('sets no guest cookie on a refused request, first visit or not, and records an empty item patch like any change (A-202)', async () => {
    const guest = new GuestBrowser();
    const first = guest.take(await request(app).get('/api/v1/wishlists'), 0);
    expect(setGuestCookie(first) !== null, 'a request that succeeded sets it').toBe(true);
    const listId = (first.body as { data: { id: string }[] }).data[0]!.id;
    const fullList = await wishlist({ sessionId: guest.sessionId }, new Date(), {
      items: env.WISHLIST_MAX_ITEMS,
    });
    // A product the guest could save to any list with room, so each list is what refuses it.
    const product = await savable();
    const gone = { productId: `product-${unique()}` };

    const refusals: Array<[string, () => request.Test]> = [
      [
        'a list that is not theirs',
        () => request(app).post(`/api/v1/wishlists/missing-${unique()}/items`).send(product),
      ],
      [
        'a full list',
        () => request(app).post(`/api/v1/wishlists/${fullList.id}/items`).send(product),
      ],
      [
        'a stale version',
        () =>
          request(app).patch(`/api/v1/wishlists/${listId}`).send({ name: 'Stale', version: 99 }),
      ],
      ['the default list deleted', () => request(app).delete(`/api/v1/wishlists/${listId}`)],
      [
        'a product that does not exist',
        () =>
          request(app)
            .post('/api/v1/cart/items')
            .send({ ...gone, qty: 1 }),
      ],
    ];
    for (const [refusal, send] of refusals) {
      const response = await send().set('Cookie', guest.cookie);
      expect(response.status, refusal).toBeGreaterThanOrEqual(400);
      expect(setGuestCookie(response) !== null, `${refusal}: a cookie renewed`).toBe(false);
    }
    // A first visit whose request is refused gets no cookie either.
    const stranger = await request(app)
      .post('/api/v1/cart/items')
      .send({ ...gone, qty: 1 });
    expect(stranger.status).toBeGreaterThanOrEqual(400);
    expect(setGuestCookie(stranger) !== null, 'a first visit refused: a cookie minted').toBe(false);

    // An item patch that changes nothing still succeeds and renews the cookie, so it is recorded.
    const item = fullList.items[0]!;
    await prisma.wishlistItem.update({ where: { id: item.id }, data: { updatedAt: ago(3 * DAY) } });
    const patched = await request(app)
      .patch(`/api/v1/wishlists/${fullList.id}/items/${item.id}`)
      .set('Cookie', guest.cookie)
      .send({});
    expect(patched.status).toBe(200);
    expect(setGuestCookie(patched) !== null).toBe(true);
    const recorded = await prisma.wishlistItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(recorded.updatedAt.getTime()).toBeGreaterThan(Date.now() - MINUTE);
  });

  it('pages past the rows of sessions still in use within one run, a bounded batch at a time', async () => {
    // The oldest rows belong to a session still in use: a batch that only counted what it deleted
    // would stop there and never reach the rows behind them.
    const live = `live-${unique()}`;
    const liveViews = await Promise.all(
      [62, 61, 60].map((days) => viewed({ sessionId: live }, ago(days * DAY))),
    );
    await viewed({ sessionId: live }, ago(DAY));
    await Promise.all([62, 61, 60].map((days) => wishlist({ sessionId: live }, ago(days * DAY))));

    const quiet = `quiet-${unique()}`;
    const quietViews = await Promise.all(
      [35, 34, 33].map((days) => viewed({ sessionId: quiet }, ago(days * DAY))),
    );
    // Each list weighs three rows with its items: more than a batch of two, so one a batch.
    const quietLists = await Promise.all(
      [35, 34, 33].map((days) => wishlist({ sessionId: quiet }, ago(days * DAY), { items: 2 })),
    );

    const pages: Record<string, PurgedPage[]> = { RecentlyViewed: [], Wishlist: [] };
    const targets = PURGE_TARGETS.filter((target) => target.name in pages).map((target) => ({
      name: target.name,
      purge: async (now: Date, limit: number, after: PurgeCursor | null) => {
        const page = (await target.purge(now, limit, after)) as PurgedPage;
        pages[target.name]!.push(page);
        return page;
      },
    }));

    const run = await retentionService.purge({ batchSize: 2, targets });

    expect(run.unfinished).toBe(false);
    expect(run.failed).toEqual({});
    const quietIds = quietLists.map((list) => list.id);
    expect(
      await prisma.recentlyViewed.count({ where: { id: { in: quietViews.map((row) => row.id) } } }),
    ).toBe(0);
    expect(await prisma.wishlist.count({ where: { id: { in: quietIds } } })).toBe(0);
    expect(await prisma.wishlistItem.count({ where: { wishlistId: { in: quietIds } } })).toBe(0);
    expect(
      await prisma.recentlyViewed.count({ where: { id: { in: liveViews.map((row) => row.id) } } }),
    ).toBe(3);
    expect(await prisma.wishlist.count({ where: { sessionId: live } })).toBe(3);

    expect(pages.RecentlyViewed!.length).toBeGreaterThanOrEqual(3);
    for (const page of pages.RecentlyViewed!) expect(page.deleted).toBeLessThanOrEqual(2);
    expect(pages.Wishlist!.length).toBeGreaterThanOrEqual(3);
    for (const page of pages.Wishlist!) expect(page.deleted).toBeLessThanOrEqual(1);
  });

  it('counts a visit that slides the cookie and stores nothing as activity, written at most once a day', async () => {
    // A first visit sets the cookie; a save stores the list (A-201: the read stores none).
    const first = await request(app).get('/api/v1/wishlists');
    expect(first.status).toBe(200);
    const { cookie, sessionId } = guestCookieOf(first);
    const kept = await request(app)
      .post('/api/v1/wishlists')
      .set('Cookie', cookie)
      .send({ name: 'Visited' });
    expect(kept.status).toBe(201);
    const listId = (kept.body as { data: { id: string } }).data.id;
    const listUpdatedAt = async () =>
      (await prisma.wishlist.findUniqueOrThrow({ where: { id: listId } })).updatedAt;

    // Reading the lists slides the cookie: a list idle for more than a day records the visit...
    await prisma.wishlist.update({ where: { id: listId }, data: { updatedAt: ago(3 * DAY) } });
    expect((await request(app).get('/api/v1/wishlists').set('Cookie', cookie)).status).toBe(200);
    expect((await listUpdatedAt()).getTime()).toBeGreaterThan(Date.now() - MINUTE);

    // ...and one recorded within the day is not written again.
    const withinTheDay = ago(2 * 60 * MINUTE);
    await prisma.wishlist.update({ where: { id: listId }, data: { updatedAt: withinTheDay } });
    expect((await request(app).get('/api/v1/wishlists').set('Cookie', cookie)).status).toBe(200);
    expect(await listUpdatedAt()).toEqual(withinTheDay);

    // Validating the cart slides it too; the visit never moves the abandoned-cart clock. (Setting a
    // pincode opens the cart: a request that finds no cart opens none.)
    const opened = await request(app)
      .put('/api/v1/cart/pincode')
      .set('Cookie', cookie)
      .send({ pincode: '400001' });
    expect(opened.status).toBe(200);
    expect((await request(app).post('/api/v1/cart/validate').set('Cookie', cookie)).status).toBe(
      200,
    );
    const cart = await prisma.cart.findFirstOrThrow({ where: { sessionId, status: 'ACTIVE' } });
    const lastActivityAt = ago(3 * DAY);
    await prisma.cart.update({
      where: { id: cart.id },
      data: { updatedAt: ago(3 * DAY), lastActivityAt },
    });
    expect((await request(app).post('/api/v1/cart/validate').set('Cookie', cookie)).status).toBe(
      200,
    );
    const seen = await prisma.cart.findUniqueOrThrow({ where: { id: cart.id } });
    expect(seen.updatedAt.getTime()).toBeGreaterThan(Date.now() - MINUTE);
    expect(seen.lastActivityAt).toEqual(lastActivityAt);

    await prisma.cart.update({ where: { id: cart.id }, data: { updatedAt: withinTheDay } });
    expect((await request(app).post('/api/v1/cart/validate').set('Cookie', cookie)).status).toBe(
      200,
    );
    expect((await prisma.cart.findUniqueOrThrow({ where: { id: cart.id } })).updatedAt).toEqual(
      withinTheDay,
    );
  });
});

describe('the stuck-job reaper (A-114)', () => {
  it('fails an import a crash left in progress, with a reason staff can read, and leaves a live one alone', async () => {
    const importJob = (status: string, dryRun: boolean, lastProgress: Date) =>
      prisma.importJob.create({
        data: {
          entity: 'PRODUCT',
          status,
          dryRun,
          fileName: `${status.toLowerCase()}.csv`,
          totalRows: 40,
          processedRows: 40,
          successRows: 40,
          startedAt: ago(50 * MINUTE),
          updatedAt: lastProgress,
        },
      });
    const importing = await importJob('IMPORTING', false, ago(45 * MINUTE));
    const validating = await importJob('VALIDATING', true, ago(45 * MINUTE));
    const live = await importJob('IMPORTING', false, ago(MINUTE));

    const run = await reap();

    expect(run.ran).toBe(true);
    expect(run.result!.imports).toBeGreaterThanOrEqual(2);
    // What the admin reads: a failed import that says why and what to do, and can run again.
    const failed = await importService.get(importing.id);
    expect(failed).toMatchObject({
      status: 'FAILED',
      errorRows: 1,
      errors: [{ row: 0, column: null, message: expect.stringContaining('stopped part-way') }],
    });
    expect(failed.errors[0]!.message).toContain('import the same file again');
    expect(failed.finishedAt).not.toBeNull();
    expect(await importService.get(validating.id)).toMatchObject({
      status: 'FAILED_VALIDATION',
      errors: [{ row: 0, column: null, message: expect.stringContaining('Nothing was imported') }],
    });
    expect(await importService.get(live.id)).toMatchObject({ status: 'IMPORTING', errors: [] });
  });

  it('leaves an import or a reindex the job form still holds to its runner, which resumes it (A-132)', async () => {
    const importing = await prisma.importJob.create({
      data: {
        entity: 'PRODUCT',
        status: 'IMPORTING',
        dryRun: false,
        fileName: 'queued-again.csv',
        startedAt: ago(50 * MINUTE),
        updatedAt: ago(45 * MINUTE),
      },
    });
    const reindex = await prisma.searchIndexJob.create({
      data: { status: 'RUNNING', startedAt: ago(50 * MINUTE), updatedAt: ago(45 * MINUTE) },
    });
    // Their worker died; the admin-jobs runner queued both again and will run them on.
    await prisma.adminJob.create({
      data: {
        kind: 'catalog.import.commit',
        status: 'QUEUED',
        optionsJson: JSON.stringify({ importJobId: importing.id }),
        attempts: 1,
      },
    });
    await prisma.adminJob.create({
      data: {
        id: reindex.id,
        kind: 'search.reindex',
        status: 'QUEUED',
        optionsJson: JSON.stringify({ full: true }),
        attempts: 1,
      },
    });

    const run = await reap();

    expect(run.ran).toBe(true);
    expect((await prisma.importJob.findUniqueOrThrow({ where: { id: importing.id } })).status).toBe(
      'IMPORTING',
    );
    expect(
      (await prisma.searchIndexJob.findUniqueOrThrow({ where: { id: reindex.id } })).status,
    ).toBe('RUNNING');
    // Nothing for a later test's worker tick to pick up.
    await prisma.adminJob.deleteMany({
      where: { kind: { in: ['catalog.import.commit', 'search.reindex'] }, status: 'QUEUED' },
    });
  });

  it('never takes an import that is still working, however long it has run', async () => {
    const job = await prisma.importJob.create({
      data: {
        entity: 'CATEGORY',
        status: 'VALIDATING',
        dryRun: true,
        fileName: 'long.csv',
        totalRows: 2,
        startedAt: ago(45 * MINUTE),
        updatedAt: ago(45 * MINUTE),
      },
    });
    let chunks = 0;
    let whileRunning: string | null = null;
    const chunkSize = env.IMPORT_CHUNK_SIZE;
    (env as { IMPORT_CHUNK_SIZE: number }).IMPORT_CHUNK_SIZE = 1;

    try {
      await importService.run(
        job.id,
        [
          { row: 2, data: { slug: `long-${unique()}`, name: 'Long one' } },
          { row: 3, data: { slug: `long-${unique()}`, name: 'Long two' } },
        ],
        'CATEGORY',
        true,
        {
          // Called after each chunk: the reaper runs between the first chunk and the second, and
          // must see a live import.
          keepAlive: async () => {
            chunks += 1;
            if (chunks !== 1) return;
            await reap();
            whileRunning = (await prisma.importJob.findUniqueOrThrow({ where: { id: job.id } }))
              .status;
          },
        },
      );
    } finally {
      (env as { IMPORT_CHUNK_SIZE: number }).IMPORT_CHUNK_SIZE = chunkSize;
    }

    // G1: the reaper really ran in the middle of the import.
    expect(chunks).toBeGreaterThanOrEqual(2);
    expect(whileRunning).toBe('VALIDATING');
  });

  it('fails a reindex a crash left RUNNING, and leaves a live one alone', async () => {
    const stuck = await prisma.searchIndexJob.create({
      data: {
        status: 'RUNNING',
        isFull: true,
        total: 900,
        processed: 200,
        startedAt: ago(50 * MINUTE),
        updatedAt: ago(45 * MINUTE),
      },
    });
    const live = await prisma.searchIndexJob.create({
      data: { status: 'RUNNING', startedAt: ago(50 * MINUTE), updatedAt: ago(MINUTE) },
    });

    const run = await reap();

    expect(run.result!.reindexes).toBeGreaterThanOrEqual(1);
    const failed = await searchAdminService.job(stuck.id);
    expect(failed).toMatchObject({
      status: 'FAILED',
      processed: 200,
      errors: [expect.stringContaining('stopped part-way')],
    });
    expect(failed.finishedAt).not.toBeNull();
    expect((await searchAdminService.job(live.id)).status).toBe('RUNNING');
  });

  it('fails an upload a crash left PROCESSING, saying what to do, and leaves the rest alone', async () => {
    const media = (path: string, status: string, updatedAt: Date) =>
      prisma.media.create({
        data: {
          disk: 'local',
          path,
          kind: 'IMAGE',
          status,
          mimeType: 'image/jpeg',
          originalName: 'teak-sofa.jpg',
          sizeBytes: 2_048,
          checksumSha256: digest(),
          updatedAt,
        },
      });
    // Stopped before the file was stored, and stopped after it, while building the sizes.
    const unstored = await media(`pending/${digest()}`, 'PROCESSING', ago(45 * MINUTE));
    const stored = await media(`uploads/${unique()}.jpg`, 'PROCESSING', ago(45 * MINUTE));
    const live = await media(`pending/${digest()}`, 'PROCESSING', ago(MINUTE));
    const ready = await media(`uploads/${unique()}.jpg`, 'READY', ago(45 * MINUTE));

    const run = await reap();

    expect(run.result!.uploads).toBeGreaterThanOrEqual(2);
    expect(await prisma.media.findUniqueOrThrow({ where: { id: unstored.id } })).toMatchObject({
      status: 'FAILED',
      processingError: expect.stringContaining('Upload the file again.'),
    });
    expect(await prisma.media.findUniqueOrThrow({ where: { id: stored.id } })).toMatchObject({
      status: 'FAILED',
      processingError: expect.stringContaining('Reprocess'),
    });
    expect((await prisma.media.findUniqueOrThrow({ where: { id: live.id } })).status).toBe(
      'PROCESSING',
    );
    expect((await prisma.media.findUniqueOrThrow({ where: { id: ready.id } })).status).toBe(
      'READY',
    );
  });

  it('leaves a stopped upload to the same file sent again, as its words say: nothing to delete first (A-055)', async () => {
    const bytes = await sharp({
      create: { width: 640, height: 480, channels: 3, background: `#${TAG.slice(0, 6)}` },
    })
      .png()
      .toBuffer();
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const stopped = await prisma.media.create({
      data: {
        disk: 'local',
        path: `pending/${checksum}/${randomBytes(6).toString('hex')}`,
        kind: 'IMAGE',
        status: 'PROCESSING',
        mimeType: 'image/png',
        originalName: 'teak-bench.png',
        sizeBytes: bytes.length,
        checksum,
        checksumSha256: checksum,
        updatedAt: ago(45 * MINUTE),
      },
    });

    await reap();

    expect(await prisma.media.findUniqueOrThrow({ where: { id: stopped.id } })).toMatchObject({
      status: 'FAILED',
      processingError:
        'This upload stopped before its file was stored: the server restarted while it ran. ' +
        'Upload the file again.',
    });
    const again = await mediaService.upload({ buffer: bytes, originalName: 'teak-bench.png' });
    expect(again).toMatchObject({
      deduplicated: false,
      media: { id: stopped.id, status: 'READY', processingError: null },
    });
    expect(again.media.variants.length).toBeGreaterThan(0);
  });

  it('clears a job lease its holder left behind long ago, never a live one, and says which', async () => {
    const task = (name: string, leaseOwner: string, leaseExpiresAt: Date) =>
      prisma.maintenanceTask.create({
        data: { name: `${name}-${TAG}`, leaseOwner, leaseExpiresAt, runCount: 3 },
      });
    const dead = await task('test-dead', 'worker-that-stopped', ago(45 * MINUTE));
    const late = await task('test-late', 'slow-worker', ago(2 * MINUTE));
    const live = await task('test-live', 'live-worker', ahead(5 * MINUTE));

    const run = await reap();

    expect(run.result!.leases).toContain(dead.name);
    expect(run.result!.leases).not.toContain(late.name);
    expect(run.result!.leases).not.toContain(live.name);
    expect(
      await prisma.maintenanceTask.findUniqueOrThrow({ where: { id: dead.id } }),
    ).toMatchObject({ leaseOwner: null, leaseExpiresAt: null, runCount: 3 });
    expect(
      await prisma.maintenanceTask.findUniqueOrThrow({ where: { id: late.id } }),
    ).toMatchObject({ leaseOwner: 'slow-worker' });
    expect(
      await prisma.maintenanceTask.findUniqueOrThrow({ where: { id: live.id } }),
    ).toMatchObject({ leaseOwner: 'live-worker' });

    // The reaper's own metric names what it recovered.
    const row = await prisma.maintenanceTask.findUniqueOrThrow({
      where: { name: JOB_CODES.stuckJobReaper },
    });
    expect(JSON.parse(row.lastResultJson!).leases).toContain(dead.name);
  });

  it('settles a notification a crash left QUEUED as FAILED, outcome unknown, and never sends it again', async () => {
    const notification = (status: string, createdAt: Date) =>
      prisma.notificationLog.create({
        data: {
          event: 'ORDER_CONFIRMED',
          channel: 'EMAIL',
          recipient: 'r***@example.com',
          status,
          orderId: `order-${unique()}`,
          createdAt,
        },
      });
    // Logged before the send: the process stopped between the row and the answer.
    const stranded = await notification('QUEUED', ago(45 * MINUTE));
    const sending = await notification('QUEUED', ago(MINUTE));
    const sent = await notification('SENT', ago(45 * MINUTE));

    const run = await reap();

    expect(run.result!.notifications).toBeGreaterThanOrEqual(1);
    expect(
      await prisma.notificationLog.findUniqueOrThrow({ where: { id: stranded.id } }),
    ).toMatchObject({
      status: 'FAILED',
      error: expect.stringContaining('may or may not have arrived'),
    });
    expect(
      (await prisma.notificationLog.findUniqueOrThrow({ where: { id: sending.id } })).status,
    ).toBe('QUEUED');
    expect(
      (await prisma.notificationLog.findUniqueOrThrow({ where: { id: sent.id } })).status,
    ).toBe('SENT');
  });
});

describe('the import files a dry run keeps (A-114, A-132)', () => {
  it('forgets one 7 days after its dry run, and at once when its import ended or is gone, never one a commit still needs', async () => {
    const importJob = (status: string, finishedAt: Date | null) =>
      prisma.importJob.create({
        data: {
          entity: 'CATEGORY',
          status,
          dryRun: status === 'VALIDATED',
          fileName: 'kept.csv',
          startedAt: finishedAt ?? new Date(),
          finishedAt,
        },
      });
    const stale = await importJob('VALIDATED', ago(8 * DAY));
    const recent = await importJob('VALIDATED', ago(6 * DAY));
    const completed = await importJob('COMPLETED', ago(60 * MINUTE));
    const failed = await importJob('FAILED', ago(60 * MINUTE));
    const importing = await importJob('IMPORTING', null);
    const queued = await importJob('VALIDATED', ago(8 * DAY));
    // A commit staff queued for it is still waiting for the runner: its file is what it commits.
    const commit = await prisma.adminJob.create({
      data: {
        kind: 'catalog.import.commit',
        status: 'QUEUED',
        optionsJson: JSON.stringify({ importJobId: queued.id }),
      },
    });
    const goneLongAgo = `gone-${unique()}`;
    const goneJustNow = `gone-${unique()}`;

    const ids = [
      stale.id,
      recent.id,
      completed.id,
      failed.id,
      importing.id,
      queued.id,
      goneLongAgo,
      goneJustNow,
    ];
    for (const id of ids) {
      await privateStorage.put(keptImportFileKey(id), 'slug,name\nteak-chairs,Teak chairs\n', {
        contentType: 'text/csv',
      });
    }
    // A file with no import is as old as the file itself.
    const longAgo = ago(8 * DAY);
    await utimes(
      path.join(privateLocalDir(env.LOCAL_UPLOAD_DIR), keptImportFileKey(goneLongAgo)),
      longAgo,
      longAgo,
    );
    const kept = (id: string) => privateStorage.exists(keptImportFileKey(id));
    // G1: every file is really there before the run.
    for (const id of ids) expect(await kept(id), id).toBe(true);

    try {
      const run = await purge();

      expect(run.result!.tables['ImportJob kept file']).toBeGreaterThanOrEqual(4);
      expect(await kept(stale.id)).toBe(false);
      expect(await kept(completed.id)).toBe(false);
      expect(await kept(failed.id)).toBe(false);
      expect(await kept(goneLongAgo)).toBe(false);
      expect(await kept(recent.id)).toBe(true);
      expect(await kept(importing.id)).toBe(true);
      expect(await kept(queued.id)).toBe(true);
      expect(await kept(goneJustNow)).toBe(true);
    } finally {
      for (const id of ids) await privateStorage.delete(keptImportFileKey(id)).catch(() => {});
      await prisma.adminJob.delete({ where: { id: commit.id } });
    }
  });
});

describe('the retention purge as a job-form kind (A-114, A-132)', () => {
  async function signIn(roleCode: string): Promise<{ cookie: string; csrf: string }> {
    const email = `retention.${roleCode.toLowerCase()}.${unique()}@clearwood.local`;
    const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
    await prisma.adminUser.create({
      data: {
        email,
        name: `Retention ${roleCode}`,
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
    return {
      cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
      csrf:
        cookies
          .find((cookie) => cookie.startsWith('cw_adm_csrf='))
          ?.split(';')[0]
          ?.split('=')[1] ?? '',
    };
  }

  const queue = (session: { cookie: string; csrf: string }) =>
    request(app)
      .post('/api/v1/admin/jobs')
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrf)
      .send({ kind: 'retention.purge' });

  it('runs in the worker for an admin who may change settings, and is refused to one who may not', async () => {
    const admin = await signIn('ADMIN');
    const cataloguer = await signIn('CATALOG_MANAGER');
    const attempt = await loginAttempt(ago(91 * DAY));

    const refused = await queue(cataloguer);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error.details).toMatchObject({ required: ['system.setting.update'] });

    const queued = await queue(admin);
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body.data).toMatchObject({ kind: 'retention.purge', status: 'QUEUED' });
    const id = queued.body.data.id as string;

    // The worker's ticks, as the clearwood-worker runs them: one job per tick.
    for (let tick = 0; tick < 5; tick += 1) {
      const job = await prisma.adminJob.findUniqueOrThrow({ where: { id } });
      if (job.status !== 'QUEUED' && job.status !== 'RUNNING') break;
      await runJob(adminJobsJob, { owner: `worker-${tick}` });
    }

    const polled = await request(app).get(`/api/v1/admin/jobs/${id}`).set('Cookie', admin.cookie);
    expect(polled.status, JSON.stringify(polled.body)).toBe(200);
    expect(polled.body.data).toMatchObject({
      kind: 'retention.purge',
      status: 'SUCCEEDED',
      error: null,
      result: { unfinished: false, failed: {} },
    });
    expect(polled.body.data.result.tables.LoginAttempt).toBeGreaterThanOrEqual(1);
    expect(await prisma.loginAttempt.findUnique({ where: { id: attempt.id } })).toBeNull();
  });
});
