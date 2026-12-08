import type { AdminJob, Prisma } from '@prisma/client';

import type { SortOrder } from '@shared/enums';

import { prisma } from '../config/prisma';
import { isUniqueViolation } from '../utils/prismaErrors';

import { orderBy, pageResult, skipTake, type PageResult } from './helpers';

/**
 * R1 - `AdminJob`, long admin work done by the job runner (A-132, D12).
 *
 * Every status write is ONE predicated UPDATE, so MySQL decides each step: a claim moves a job
 * from QUEUED only while it is QUEUED, and the unique `runningKind` refuses a second job of a kind
 * while one runs; a renewal, a progress note or the end of a run lands only while its owner still
 * holds the lease; a dead worker's job is taken back only while its lease is the expired one. The
 * unique `dedupeHash` makes a second request for the same queued or running work find the first.
 */

export const ADMIN_JOB_SORTS = ['queuedAt', 'startedAt', 'finishedAt'] as const;

export interface AdminJobInsert {
  id?: string;
  kind: string;
  optionsJson: string;
  dedupeHash: string;
  requestedById: string | null;
}

export interface AdminJobPageQuery {
  kinds: readonly string[];
  status?: string;
  page: number;
  limit: number;
  sort?: string;
  order: SortOrder;
}

export const adminJobRepository = {
  /**
   * Queues a job and, in the same transaction, the rows that belong to it (`alongside`). A unique
   * violation on `dedupeHash`: the same work is already queued or running, and nothing was written.
   */
  queue(
    data: AdminJobInsert,
    alongside?: (tx: Prisma.TransactionClient, job: AdminJob) => Promise<void>,
  ): Promise<AdminJob> {
    return prisma.$transaction(async (tx) => {
      const job = await tx.adminJob.create({ data: { ...data, status: 'QUEUED' } });
      if (alongside) await alongside(tx, job);
      return job;
    });
  },

  findById(id: string): Promise<AdminJob | null> {
    return prisma.adminJob.findUnique({ where: { id } });
  },

  /** The queued or running job doing this work, if there is one. */
  findActive(dedupeHash: string): Promise<AdminJob | null> {
    return prisma.adminJob.findUnique({ where: { dedupeHash } });
  },

  findByIds(ids: readonly string[]): Promise<AdminJob[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.adminJob.findMany({ where: { id: { in: [...ids] } } });
  },

  async list(query: AdminJobPageQuery): Promise<PageResult<AdminJob>> {
    const where: Prisma.AdminJobWhereInput = {
      kind: { in: [...query.kinds] },
      ...(query.status ? { status: query.status } : {}),
    };

    const [items, total] = await Promise.all([
      prisma.adminJob.findMany({
        where,
        orderBy: orderBy(query.sort, query.order, ADMIN_JOB_SORTS, [{ queuedAt: 'desc' }]),
        ...skipTake(query),
      }),
      prisma.adminJob.count({ where }),
    ]);

    return pageResult(items, total, query);
  },

  /** QUEUED jobs, oldest first, of kinds with no job running: what a runner may try to claim. */
  async claimable(limit: number): Promise<{ id: string; kind: string }[]> {
    const running = await prisma.adminJob.findMany({
      where: { status: 'RUNNING' },
      select: { kind: true },
    });

    return prisma.adminJob.findMany({
      where: {
        status: 'QUEUED',
        ...(running.length > 0 ? { kind: { notIn: running.map((job) => job.kind) } } : {}),
      },
      orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true, kind: true },
    });
  },

  /**
   * Takes a QUEUED job for `owner` until `until`. False: another runner took it first, or a job of
   * its kind is running (the unique `runningKind` refused it).
   */
  async claim(id: string, kind: string, owner: string, now: Date, until: Date): Promise<boolean> {
    try {
      const { count } = await prisma.adminJob.updateMany({
        where: { id, status: 'QUEUED' },
        data: {
          status: 'RUNNING',
          runningKind: kind,
          leaseOwner: owner,
          leaseExpiresAt: until,
          startedAt: now,
          attempts: { increment: 1 },
        },
      });
      return count === 1;
    } catch (error) {
      if (isUniqueViolation(error, 'runningKind')) return false;
      throw error;
    }
  },

  /**
   * Renews the lease and/or records progress while `owner` holds the job. False: the job was taken
   * from it (its lease expired and it was queued again), so the run must stop.
   */
  async touch(
    id: string,
    owner: string,
    change: { leaseExpiresAt?: Date; progressJson?: string },
  ): Promise<boolean> {
    const { count } = await prisma.adminJob.updateMany({
      where: { id, status: 'RUNNING', leaseOwner: owner },
      data: change,
    });
    return count === 1;
  },

  /** Ends a run `owner` still holds; frees the lease and the job's two unique slots. */
  async finish(
    id: string,
    owner: string,
    outcome: {
      status: 'SUCCEEDED' | 'FAILED';
      finishedAt: Date;
      resultJson: string | null;
      errorJson: string | null;
      progressJson?: string;
    },
  ): Promise<boolean> {
    const { count } = await prisma.adminJob.updateMany({
      where: { id, status: 'RUNNING', leaseOwner: owner },
      data: {
        ...outcome,
        runningKind: null,
        dedupeHash: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });
    return count === 1;
  },

  /** RUNNING jobs whose lease ran out: their worker died (or stalled past its lease). */
  findExpired(now: Date, limit: number): Promise<AdminJob[]> {
    return prisma.adminJob.findMany({
      where: { status: 'RUNNING', leaseExpiresAt: { lt: now } },
      orderBy: [{ leaseExpiresAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  },

  /** Queues a dead worker's job again - only while its lease is still expired. */
  async requeue(id: string, now: Date): Promise<boolean> {
    const { count } = await prisma.adminJob.updateMany({
      where: { id, status: 'RUNNING', leaseExpiresAt: { lt: now } },
      data: { status: 'QUEUED', runningKind: null, leaseOwner: null, leaseExpiresAt: null },
    });
    return count === 1;
  },

  /** Gives up a job whose workers died on every attempt - only while its lease is still expired. */
  async abandon(id: string, now: Date, errorJson: string): Promise<boolean> {
    const { count } = await prisma.adminJob.updateMany({
      where: { id, status: 'RUNNING', leaseExpiresAt: { lt: now } },
      data: {
        status: 'FAILED',
        finishedAt: now,
        errorJson,
        runningKind: null,
        dedupeHash: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });
    return count === 1;
  },
};
