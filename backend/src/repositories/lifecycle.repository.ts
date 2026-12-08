import type { ImportStatus, SearchIndexJobStatus } from '@shared/enums';

import { prisma } from '../config/prisma';

/**
 * A-114 - the retention purge's statements (SYSTEM_DESIGN §9), R1.
 *
 * Each call deletes ONE bounded batch, oldest first: it reads the ids of at most `limit` rows past
 * the cutoff through an index on their age, then deletes those ids with the age predicate checked
 * again. No statement locks more than `limit` rows or a range of the table, and a row that changed
 * since it was read (an expiry moved, a guard used again) stays. Each answers how many rows went;
 * the retention service calls again while a batch comes back full.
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
};
