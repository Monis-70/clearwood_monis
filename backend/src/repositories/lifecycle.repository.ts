import { Prisma } from '@prisma/client';

import type { ImportStatus, JobKind, JobStatus, SearchIndexJobStatus } from '@shared/enums';

import { prisma } from '../config/prisma';
import { catalogOutbox } from '../events/catalogOutbox';
import { runInTransaction, type RunInTransactionOptions } from '../events/outbox';

import { CLOSED_ENQUIRY_STATUSES, withoutThePerson } from './enquiry.repository';

/**
 * A-114 - the retention purge's statements (SYSTEM_DESIGN §9) and the stuck-job reaper's, R1.
 *
 * Each purge call deletes ONE bounded batch, oldest first: it reads the ids of at most `limit` rows
 * past the cutoff through an index on their age, then deletes those ids with the age predicate
 * checked again. No statement locks more than `limit` rows or a range of the table, and a row that
 * changed since it was read (an expiry moved, a guard used again) stays. Each answers how many rows
 * went; the retention service calls again while a batch comes back full. A purge that skips rows
 * it must keep (a guest session still in use) pages instead, and answers where its next batch
 * starts (`PurgedPage`).
 *
 * Where the age index leads with a column of few values (a status, an event, an entity type), the
 * batch is filled one value at a time, so the index serves both the range and the order.
 */

type Id = { id: string };

/** Fills one batch from several index ranges in turn, until it holds `limit` ids. */
async function collect<P>(
  partitions: readonly P[],
  limit: number,
  read: (partition: P, take: number) => Promise<Id[]>,
): Promise<string[]> {
  const ids: string[] = [];
  for (const partition of partitions) {
    if (ids.length >= limit) break;
    ids.push(...(await read(partition, limit - ids.length)).map((row) => row.id));
  }
  return ids;
}

async function deleteIds(
  ids: string[],
  remove: (ids: string[]) => Promise<{ count: number }>,
): Promise<number> {
  return ids.length === 0 ? 0 : (await remove(ids)).count;
}

/** Work in progress is never purged, however old: the stuck-work reaper decides what stopped. */
const IMPORTS_IN_PROGRESS: ImportStatus[] = ['PENDING', 'VALIDATING', 'IMPORTING'];
const REINDEXES_IN_PROGRESS: SearchIndexJobStatus[] = ['PENDING', 'RUNNING'];

/** An admin job its runner still looks after (A-132): never purged, never the reaper's. */
const LIVE_ADMIN_JOBS: JobStatus[] = ['QUEUED', 'RUNNING'];

/** READ COMMITTED, like every write that recounts wishlists: a recount reads what committed. */
const READ_COMMITTED: RunInTransactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
};

/**
 * Where a purge that skips rows it must keep starts its next batch: just after the last row its
 * previous batch looked at, in (age, id) order. Its index ends in the age column and InnoDB appends
 * the id, so the next batch reads on from there instead of reading the kept rows again.
 */
export interface PurgeCursor {
  at: Date;
  id: string;
}

/** One batch of such a purge: how many rows went, and where the next batch starts (null: done). */
export interface PurgedPage {
  deleted: number;
  next: PurgeCursor | null;
}

/**
 * A batch that did part of its work before some of it failed: `done` rows went (or were
 * anonymised); the retention purge counts them and reports the failure.
 */
export class PartialBatchError extends Error {
  constructor(
    message: string,
    readonly done: number,
  ) {
    super(message);
    this.name = 'PartialBatchError';
  }
}

/**
 * The guest sessions among `sessionIds` with anything stored at or after `since`: a product viewed,
 * a list or one of its items changed, a cart opened (cart.service `markGuestActive`). Only a guest
 * request that succeeded slides the cookie (A-202), and each stores one of these or records its
 * visit, so a session with none has no live cookie. The cart clean-up asks the same before it
 * expires a guest's cart (A-051).
 */
export async function liveGuestSessions(
  sessionIds: readonly (string | null)[],
  since: Date,
): Promise<Set<string>> {
  const ids = [...new Set(sessionIds.filter((id): id is string => id !== null))];
  if (ids.length === 0) return new Set();

  const [views, lists, items, carts] = await Promise.all([
    prisma.recentlyViewed.findMany({
      where: { sessionId: { in: ids }, viewedAt: { gte: since } },
      select: { sessionId: true },
    }),
    prisma.wishlist.findMany({
      where: { sessionId: { in: ids }, updatedAt: { gte: since } },
      select: { sessionId: true },
    }),
    prisma.wishlistItem.findMany({
      where: { updatedAt: { gte: since }, wishlist: { sessionId: { in: ids } } },
      select: { wishlist: { select: { sessionId: true } } },
    }),
    prisma.cart.findMany({
      where: { sessionId: { in: ids }, updatedAt: { gte: since } },
      select: { sessionId: true },
    }),
  ]);

  return new Set(
    [...views, ...lists, ...carts, ...items.map((item) => item.wishlist)]
      .map((row) => row.sessionId)
      .filter((id): id is string => id !== null),
  );
}

export const retentionRepository = {
  async otpChallenges(expiredBefore: Date, limit: number): Promise<number> {
    const rows = await prisma.otpChallenge.findMany({
      where: { expiresAt: { lt: expiredBefore } },
      select: { id: true },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
    return deleteIds(
      rows.map((row) => row.id),
      (ids) =>
        prisma.otpChallenge.deleteMany({
          where: { id: { in: ids }, expiresAt: { lt: expiredBefore } },
        }),
    );
  },

  async verificationTokens(expiredBefore: Date, limit: number): Promise<number> {
    const rows = await prisma.verificationToken.findMany({
      where: { expiresAt: { lt: expiredBefore } },
      select: { id: true },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
    return deleteIds(
      rows.map((row) => row.id),
      (ids) =>
        prisma.verificationToken.deleteMany({
          where: { id: { in: ids }, expiresAt: { lt: expiredBefore } },
        }),
    );
  },

  /** Through `LoginAttempt_createdAt_idx` (migration 20261208200000). */
  async loginAttempts(before: Date, limit: number): Promise<number> {
    const rows = await prisma.loginAttempt.findMany({
      where: { createdAt: { lt: before } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    return deleteIds(
      rows.map((row) => row.id),
      (ids) =>
        prisma.loginAttempt.deleteMany({ where: { id: { in: ids }, createdAt: { lt: before } } }),
    );
  },

  /** Through `(hasResults, createdAt)`, one value of `hasResults` at a time. */
  async searchQueryLogs(before: Date, limit: number): Promise<number> {
    const ids = await collect([false, true], limit, (hasResults, take) =>
      prisma.searchQueryLog.findMany({
        where: { hasResults, createdAt: { lt: before } },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take,
      }),
    );
    return deleteIds(ids, (batch) =>
      prisma.searchQueryLog.deleteMany({ where: { id: { in: batch }, createdAt: { lt: before } } }),
    );
  },

  /** `dayKey` is an IST day (`YYYY-MM-DD`), so days sort as text; through `(entityType, dayKey)`. */
  async contentViews(beforeDay: string, limit: number): Promise<number> {
    const types = await prisma.contentView.groupBy({ by: ['entityType'] });
    const ids = await collect(
      types.map((row) => row.entityType),
      limit,
      (entityType, take) =>
        prisma.contentView.findMany({
          where: { entityType, dayKey: { lt: beforeDay } },
          select: { id: true },
          orderBy: { dayKey: 'asc' },
          take,
        }),
    );
    return deleteIds(ids, (batch) =>
      prisma.contentView.deleteMany({ where: { id: { in: batch }, dayKey: { lt: beforeDay } } }),
    );
  },

  /** Through `CartEvent_createdAt_idx` (migration 20261208200000). */
  async cartEvents(before: Date, limit: number): Promise<number> {
    const rows = await prisma.cartEvent.findMany({
      where: { createdAt: { lt: before } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    return deleteIds(
      rows.map((row) => row.id),
      (ids) =>
        prisma.cartEvent.deleteMany({ where: { id: { in: ids }, createdAt: { lt: before } } }),
    );
  },

  /** Through `(status, receivedAt)`, one status at a time, whatever statuses the table holds. */
  async webhookEvents(before: Date, limit: number): Promise<number> {
    const statuses = await prisma.webhookEvent.groupBy({ by: ['status'] });
    const ids = await collect(
      statuses.map((row) => row.status),
      limit,
      (status, take) =>
        prisma.webhookEvent.findMany({
          where: { status, receivedAt: { lt: before } },
          select: { id: true },
          orderBy: { receivedAt: 'asc' },
          take,
        }),
    );
    return deleteIds(ids, (batch) =>
      prisma.webhookEvent.deleteMany({ where: { id: { in: batch }, receivedAt: { lt: before } } }),
    );
  },

  /** Through `(status, startedAt)`, one status at a time, whatever statuses the table holds. */
  async providerOperations(before: Date, limit: number): Promise<number> {
    const statuses = await prisma.providerOperation.groupBy({ by: ['status'] });
    const ids = await collect(
      statuses.map((row) => row.status),
      limit,
      (status, take) =>
        prisma.providerOperation.findMany({
          where: { status, startedAt: { lt: before } },
          select: { id: true },
          orderBy: { startedAt: 'asc' },
          take,
        }),
    );
    return deleteIds(ids, (batch) =>
      prisma.providerOperation.deleteMany({
        where: { id: { in: batch }, startedAt: { lt: before } },
      }),
    );
  },

  /** Through `(event, createdAt)`, one event at a time. */
  async notificationLogs(before: Date, limit: number): Promise<number> {
    const events = await prisma.notificationLog.groupBy({ by: ['event'] });
    const ids = await collect(
      events.map((row) => row.event),
      limit,
      (event, take) =>
        prisma.notificationLog.findMany({
          where: { event, createdAt: { lt: before } },
          select: { id: true },
          orderBy: { createdAt: 'asc' },
          take,
        }),
    );
    return deleteIds(ids, (batch) =>
      prisma.notificationLog.deleteMany({
        where: { id: { in: batch }, createdAt: { lt: before } },
      }),
    );
  },

  /** Through `(status, expiresAt)`, one status at a time: a session past its expiry in any state. */
  async checkoutSessions(expiredBefore: Date, limit: number): Promise<number> {
    const statuses = await prisma.checkoutSession.groupBy({ by: ['status'] });
    const ids = await collect(
      statuses.map((row) => row.status),
      limit,
      (status, take) =>
        prisma.checkoutSession.findMany({
          where: { status, expiresAt: { lt: expiredBefore } },
          select: { id: true },
          orderBy: { expiresAt: 'asc' },
          take,
        }),
    );
    return deleteIds(ids, (batch) =>
      prisma.checkoutSession.deleteMany({
        where: { id: { in: batch }, expiresAt: { lt: expiredBefore } },
      }),
    );
  },

  /**
   * A-026's guard rows unused since `unusedSince`. The delete checks `updatedAt` again, and a
   * placement marks its rows used before it locks them (`codGuardRepository.ensure`), so a row a
   * placement is about to lock is never taken.
   */
  async codGuards(unusedSince: Date, limit: number): Promise<number> {
    const rows = await prisma.codGuard.findMany({
      where: { updatedAt: { lt: unusedSince } },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    return deleteIds(
      rows.map((row) => row.id),
      (ids) =>
        prisma.codGuard.deleteMany({ where: { id: { in: ids }, updatedAt: { lt: unusedSince } } }),
    );
  },

  /**
   * A-020's sign-in throttles idle since `idleBefore` with no cooldown running at `now`: a client's
   * row, the row of an identifier no account has and an account's alarm (whose `cooldownUntil` is
   * the end of its quiet window) alike; through `SignInThrottle_updatedAt_idx`. The delete checks
   * both again, so a row a sign-in counted or cooled down since it was read stays.
   */
  async signInThrottles(idleBefore: Date, now: Date, limit: number): Promise<number> {
    const idle = {
      updatedAt: { lt: idleBefore },
      OR: [{ cooldownUntil: null }, { cooldownUntil: { lte: now } }],
    } satisfies Prisma.SignInThrottleWhereInput;
    const rows = await prisma.signInThrottle.findMany({
      where: idle,
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    return deleteIds(
      rows.map((row) => row.id),
      (ids) => prisma.signInThrottle.deleteMany({ where: { id: { in: ids }, ...idle } }),
    );
  },

  /**
   * A-020 (S3)'s one-time code guard rows no send has locked since `unusedSince`. The delete checks
   * `updatedAt` again, and a send marks its rows used before it locks them
   * (`otpSendGuardRepository.ensure`), so a row a send is about to lock is never taken.
   */
  async otpSendGuards(unusedSince: Date, limit: number): Promise<number> {
    const rows = await prisma.otpSendGuard.findMany({
      where: { updatedAt: { lt: unusedSince } },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    return deleteIds(
      rows.map((row) => row.id),
      (ids) =>
        prisma.otpSendGuard.deleteMany({
          where: { id: { in: ids }, updatedAt: { lt: unusedSince } },
        }),
    );
  },

  /** Imports that finished before `finishedBefore`; through `createdAt` (a job starts before it ends). */
  async importJobs(finishedBefore: Date, limit: number): Promise<number> {
    const finished = {
      finishedAt: { lt: finishedBefore },
      status: { notIn: IMPORTS_IN_PROGRESS },
    };
    const rows = await prisma.importJob.findMany({
      where: { createdAt: { lt: finishedBefore }, ...finished },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    return deleteIds(
      rows.map((row) => row.id),
      (ids) => prisma.importJob.deleteMany({ where: { id: { in: ids }, ...finished } }),
    );
  },

  /** Reindexes that finished before `finishedBefore`; through `(status, createdAt)`. */
  async searchIndexJobs(finishedBefore: Date, limit: number): Promise<number> {
    const statuses = (await prisma.searchIndexJob.groupBy({ by: ['status'] }))
      .map((row) => row.status)
      .filter((status) => !REINDEXES_IN_PROGRESS.includes(status as SearchIndexJobStatus));
    const ids = await collect(statuses, limit, (status, take) =>
      prisma.searchIndexJob.findMany({
        where: { status, createdAt: { lt: finishedBefore }, finishedAt: { lt: finishedBefore } },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take,
      }),
    );
    return deleteIds(ids, (batch) =>
      prisma.searchIndexJob.deleteMany({
        where: {
          id: { in: batch },
          finishedAt: { lt: finishedBefore },
          status: { notIn: REINDEXES_IN_PROGRESS },
        },
      }),
    );
  },

  /** Job-form jobs that finished before `finishedBefore`; through `(status, queuedAt)`. */
  async adminJobs(finishedBefore: Date, limit: number): Promise<number> {
    const statuses = (await prisma.adminJob.groupBy({ by: ['status'] }))
      .map((row) => row.status)
      .filter((status) => !LIVE_ADMIN_JOBS.includes(status as JobStatus));
    const ids = await collect(statuses, limit, (status, take) =>
      prisma.adminJob.findMany({
        where: { status, queuedAt: { lt: finishedBefore }, finishedAt: { lt: finishedBefore } },
        select: { id: true },
        orderBy: { queuedAt: 'asc' },
        take,
      }),
    );
    return deleteIds(ids, (batch) =>
      prisma.adminJob.deleteMany({
        where: {
          id: { in: batch },
          finishedAt: { lt: finishedBefore },
          status: { notIn: LIVE_ADMIN_JOBS },
        },
      }),
    );
  },

  /**
   * A-129's outbox events, through its `(status, nextAttemptAt)` index, one status at a time. A DEAD
   * event's `nextAttemptAt` is when it died, so DEAD ones go by it directly. A delivered (DONE) one
   * goes by its `deliveredAt` (its `updatedAt` if it records none); its `nextAttemptAt` is when the
   * claim that delivered it became due, never later than the delivery, so the index range holds
   * every DONE event delivered before the cutoff and the delivery decides. PENDING never goes.
   */
  async outboxEvents(deliveredBefore: Date, diedBefore: Date, limit: number): Promise<number> {
    const delivered = {
      status: 'DONE',
      nextAttemptAt: { lt: deliveredBefore },
      OR: [
        { deliveredAt: { lt: deliveredBefore } },
        { deliveredAt: null, updatedAt: { lt: deliveredBefore } },
      ],
    } satisfies Prisma.OutboxEventWhereInput;
    const died = {
      status: 'DEAD',
      nextAttemptAt: { lt: diedBefore },
    } satisfies Prisma.OutboxEventWhereInput;

    const ids = await collect([died, delivered], limit, (where, take) =>
      prisma.outboxEvent.findMany({
        where,
        select: { id: true },
        orderBy: { nextAttemptAt: 'asc' },
        take,
      }),
    );
    return deleteIds(ids, (batch) =>
      prisma.outboxEvent.deleteMany({ where: { id: { in: batch }, OR: [died, delivered] } }),
    );
  },

  /** The imports kept files belong to: what decides how long each file stays (A-132). */
  importJobsFor(
    ids: readonly string[],
  ): Promise<{ id: string; status: string; finishedAt: Date | null; createdAt: Date }[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.importJob.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, status: true, finishedAt: true, createdAt: true },
    });
  },

  /**
   * A guest's recently viewed products (no customer) whose session stored nothing since
   * `idleBefore`; through `(customerId, viewedAt)`. A row of a session still in use is skipped, and
   * the next batch starts after it.
   */
  async guestRecentlyViewed(
    idleBefore: Date,
    limit: number,
    after: PurgeCursor | null,
  ): Promise<PurgedPage> {
    const rows = await prisma.recentlyViewed.findMany({
      where: {
        customerId: null,
        viewedAt: { lt: idleBefore, ...(after ? { gte: after.at } : {}) },
        ...(after ? { OR: [{ viewedAt: { gt: after.at } }, { id: { gt: after.id } }] } : {}),
      },
      select: { id: true, sessionId: true, viewedAt: true },
      orderBy: [{ viewedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    const last = rows[rows.length - 1];
    if (!last) return { deleted: 0, next: null };

    const live = await liveGuestSessions(
      rows.map((row) => row.sessionId),
      idleBefore,
    );
    const deleted = await deleteIds(
      rows.filter((row) => !row.sessionId || !live.has(row.sessionId)).map((row) => row.id),
      (ids) =>
        prisma.recentlyViewed.deleteMany({
          where: { id: { in: ids }, customerId: null, viewedAt: { lt: idleBefore } },
        }),
    );
    return { deleted, next: rows.length < limit ? null : { at: last.viewedAt, id: last.id } };
  },

  /**
   * A guest's lists (no customer), deleted, shared or neither, whose session stored nothing since
   * `idleBefore`; their items go with them (cascade), and the products the live ones held are
   * recounted without them (A-129, `wishlist.changed` in the delete's transaction, as every other
   * removal does). Through `(customerId, updatedAt)` (migration 20261208210000). A shared list
   * goes with its session too: reading it by its link stores nothing, so it never keeps the list
   * (lead decision, Phases 4-5). A batch holds at most `limit` rows, lists and items together, and
   * at least one list.
   */
  async guestWishlists(
    idleBefore: Date,
    limit: number,
    after: PurgeCursor | null,
  ): Promise<PurgedPage> {
    const lists = await prisma.wishlist.findMany({
      where: {
        customerId: null,
        updatedAt: { lt: idleBefore, ...(after ? { gte: after.at } : {}) },
        ...(after ? { OR: [{ updatedAt: { gt: after.at } }, { id: { gt: after.id } }] } : {}),
      },
      select: { id: true, sessionId: true, updatedAt: true, itemCount: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    if (lists.length === 0) return { deleted: 0, next: null };

    const live = await liveGuestSessions(
      lists.map((list) => list.sessionId),
      idleBefore,
    );
    const ids: string[] = [];
    let room = limit;
    let more = lists.length === limit;
    let last = lists[0]!;
    for (const list of lists) {
      if (!list.sessionId || !live.has(list.sessionId)) {
        const rows = 1 + list.itemCount;
        if (ids.length > 0 && rows > room) {
          more = true;
          break;
        }
        ids.push(list.id);
        room -= rows;
      }
      last = list;
    }

    const deleted =
      ids.length === 0
        ? 0
        : await runInTransaction(async (tx) => {
            const purgeable = { customerId: null, updatedAt: { lt: idleBefore } };
            // A-129: the products these lists held stop counting with them; a deleted list's
            // items counted for nothing (`recountWishlists`), so they announce nothing.
            const wishedFor = await tx.wishlistItem.findMany({
              where: { wishlistId: { in: ids }, wishlist: { ...purgeable, deletedAt: null } },
              select: { productId: true },
              distinct: ['productId'],
            });
            const { count } = await tx.wishlist.deleteMany({
              where: { id: { in: ids }, ...purgeable },
            });
            await catalogOutbox.wishlistCounts(
              tx,
              { type: 'Wishlist', id: ids[0]! },
              wishedFor.map((row) => row.productId),
            );
            return count;
          }, READ_COMMITTED);
    return { deleted, next: more ? { at: last.updatedAt, id: last.id } : null };
  },

  /**
   * A-179 - one page of closed enquiries (CLOSED, SPAM) the person is still in whose last change
   * was before `changedBefore`, oldest first, starting after `after`; through
   * `(anonymisedAt, updatedAt)` (migration 20261211174900), so an anonymised one is never read
   * again.
   */
  staleEnquiries(
    changedBefore: Date,
    limit: number,
    after: PurgeCursor | null,
  ): Promise<{ id: string; updatedAt: Date }[]> {
    return prisma.enquiry.findMany({
      where: {
        anonymisedAt: null,
        status: { in: [...CLOSED_ENQUIRY_STATUSES] },
        updatedAt: { lt: changedBefore, ...(after ? { gte: after.at } : {}) },
        ...(after ? { OR: [{ updatedAt: { gt: after.at } }, { id: { gt: after.id } }] } : {}),
      },
      select: { id: true, updatedAt: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  },

  /**
   * A-179 - removes the person from one enquiry, predicated again on "closed, not anonymised,
   * unchanged since `changedBefore`": one reopened or worked on since it was read is left alone.
   * Answers 1, or 0 for one left alone.
   */
  async anonymiseEnquiry(id: string, changedBefore: Date, now: Date): Promise<number> {
    const { count } = await prisma.enquiry.updateMany({
      where: {
        id,
        anonymisedAt: null,
        status: { in: [...CLOSED_ENQUIRY_STATUSES] },
        updatedAt: { lt: changedBefore },
      },
      data: withoutThePerson(now),
    });
    return count;
  },
};

/** The states a running import writes, and so the ones a crash can leave behind. */
const RUNNING_IMPORTS: ImportStatus[] = ['VALIDATING', 'IMPORTING'];

/** media.service names an upload's row `pending/<sha256>/<attempt>` until its file is stored. */
const UNSTORED_MEDIA_PREFIX = 'pending/';

/**
 * A-114 - the stuck-job reaper's statements, R1. Each reads at most `limit` rows still in progress
 * but silent since `staleBefore` (no progress, so their process died), then moves them on with a
 * predicated update that repeats "still in progress, still silent": a row that made progress since
 * it was read is left alone. Each answers how many rows it moved.
 */
export const stuckWorkRepository = {
  /** A running import's sign of life after each chunk, so it is never taken for a stuck one. */
  async markImportProgress(id: string): Promise<void> {
    await prisma.importJob.updateMany({
      where: { id, status: { in: RUNNING_IMPORTS } },
      data: { updatedAt: new Date() },
    });
  },

  /**
   * A-132 - the admin jobs of these kinds still QUEUED or RUNNING: the job form's runner queues a
   * dead worker's job again and settles one it gives up, so what they hold is not the reaper's.
   */
  heldByAdminJobs(
    kinds: readonly JobKind[],
  ): Promise<{ id: string; kind: string; optionsJson: string }[]> {
    return prisma.adminJob.findMany({
      where: { kind: { in: [...kinds] }, status: { in: LIVE_ADMIN_JOBS } },
      select: { id: true, kind: true, optionsJson: true },
    });
  },

  /**
   * Imports a crash left VALIDATING or IMPORTING (but `held`): a validation becomes
   * FAILED_VALIDATION and an import FAILED, each with the one error (`errorsJson`, as given) that
   * says why and what next.
   */
  async failImports(
    staleBefore: Date,
    limit: number,
    held: readonly string[],
    failure: { at: Date; validationErrorsJson: string; importErrorsJson: string },
  ): Promise<number> {
    const stuck = {
      status: { in: RUNNING_IMPORTS },
      updatedAt: { lt: staleBefore },
      ...(held.length > 0 ? { id: { notIn: [...held] } } : {}),
    };
    const rows = await prisma.importJob.findMany({
      where: stuck,
      select: { id: true, dryRun: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });

    let failed = 0;
    for (const dryRun of [true, false]) {
      const ids = rows.filter((row) => row.dryRun === dryRun).map((row) => row.id);
      if (ids.length === 0) continue;
      const { count } = await prisma.importJob.updateMany({
        where: {
          id: { in: ids },
          dryRun,
          status: { in: RUNNING_IMPORTS },
          updatedAt: { lt: staleBefore },
        },
        data: {
          status: dryRun ? 'FAILED_VALIDATION' : 'FAILED',
          finishedAt: failure.at,
          errorRows: 1,
          errorsJson: dryRun ? failure.validationErrorsJson : failure.importErrorsJson,
        },
      });
      failed += count;
    }
    return failed;
  },

  /** Reindexes a crash left RUNNING (but `held`): FAILED, with the error that says why. */
  async failReindexes(
    staleBefore: Date,
    limit: number,
    held: readonly string[],
    failure: { at: Date; errorsJson: string },
  ): Promise<number> {
    const rows = await prisma.searchIndexJob.findMany({
      where: {
        status: 'RUNNING',
        updatedAt: { lt: staleBefore },
        ...(held.length > 0 ? { id: { notIn: [...held] } } : {}),
      },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;

    const { count } = await prisma.searchIndexJob.updateMany({
      where: {
        id: { in: rows.map((row) => row.id) },
        status: 'RUNNING',
        updatedAt: { lt: staleBefore },
      },
      data: { status: 'FAILED', finishedAt: failure.at, errorsJson: failure.errorsJson },
    });
    return count;
  },

  /**
   * Uploads a crash left PROCESSING: FAILED, with what to do - upload again when the file was never
   * stored (its path is still the placeholder), reprocess when only its sizes were being built.
   */
  async failUploads(
    staleBefore: Date,
    limit: number,
    failure: { unstored: string; stored: string },
  ): Promise<number> {
    const rows = await prisma.media.findMany({
      where: { status: 'PROCESSING', updatedAt: { lt: staleBefore } },
      select: { id: true, path: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });

    let failed = 0;
    for (const unstored of [true, false]) {
      const ids = rows
        .filter((row) => row.path.startsWith(UNSTORED_MEDIA_PREFIX) === unstored)
        .map((row) => row.id);
      if (ids.length === 0) continue;
      const { count } = await prisma.media.updateMany({
        where: {
          id: { in: ids },
          status: 'PROCESSING',
          updatedAt: { lt: staleBefore },
          path: unstored
            ? { startsWith: UNSTORED_MEDIA_PREFIX }
            : { not: { startsWith: UNSTORED_MEDIA_PREFIX } },
        },
        data: { status: 'FAILED', processingError: unstored ? failure.unstored : failure.stored },
      });
      failed += count;
    }
    return failed;
  },

  /**
   * Notifications a crash left QUEUED (logged before the send, A-029): FAILED with `error`, the
   * outcome unknown. Never sent again: a row of any status is what stops a second send.
   */
  async failNotifications(staleBefore: Date, limit: number, error: string): Promise<number> {
    const rows = await prisma.notificationLog.findMany({
      where: { status: 'QUEUED', createdAt: { lt: staleBefore } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;

    const { count } = await prisma.notificationLog.updateMany({
      where: { id: { in: rows.map((row) => row.id) }, status: 'QUEUED' },
      data: { status: 'FAILED', error },
    });
    return count;
  },
};
