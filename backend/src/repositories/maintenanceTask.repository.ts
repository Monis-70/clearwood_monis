import { prisma } from '../config/prisma';

/**
 * R1 - `MaintenanceTask`, the lease and watermark of a periodic job.
 *
 * Every transition is ONE conditional UPDATE, so MySQL decides who holds a lease: two processes
 * racing for it cannot both see "free", and a holder whose lease expired cannot write its
 * completion over the next holder's run. Times come from the caller (the application clock that
 * also stamps the rows the job reads).
 */

export interface MaintenanceTaskState {
  name: string;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  watermarkAt: Date | null;
  rebuildRequestedAt: Date | null;
  lastRebuiltAt: Date | null;
  lastStartedAt: Date | null;
  lastCompletedAt: Date | null;
  lastError: string | null;
  runCount: number;
}

export const maintenanceTaskRepository = {
  async ensure(name: string): Promise<void> {
    await prisma.$executeRaw`
      INSERT INTO MaintenanceTask (id, name, updatedAt)
      VALUES (REPLACE(UUID(), '-', ''), ${name}, CURRENT_TIMESTAMP(3))
      ON DUPLICATE KEY UPDATE name = name`;
  },

  read(name: string): Promise<MaintenanceTaskState | null> {
    return prisma.maintenanceTask.findUnique({
      where: { name },
      select: {
        name: true,
        leaseOwner: true,
        leaseExpiresAt: true,
        watermarkAt: true,
        rebuildRequestedAt: true,
        lastRebuiltAt: true,
        lastStartedAt: true,
        lastCompletedAt: true,
        lastError: true,
        runCount: true,
      },
    });
  },

  /** Takes the lease if nobody holds a live one. True means this caller now owns the run. */
  async tryAcquire(name: string, owner: string, now: Date, until: Date): Promise<boolean> {
    const taken = await prisma.$executeRaw`
      UPDATE MaintenanceTask
      SET leaseOwner = ${owner}, leaseExpiresAt = ${until}, lastStartedAt = ${now},
        runCount = runCount + 1, updatedAt = ${now}
      WHERE name = ${name} AND (leaseExpiresAt IS NULL OR leaseExpiresAt < ${now})`;
    return taken === 1;
  },

  /**
   * A-172 - the lease alone, for a run that changes nothing (a dry run): it never runs beside a
   * real run, and leaves the row's schedule and metric as the last real run left them.
   */
  async tryAcquirePreview(name: string, owner: string, now: Date, until: Date): Promise<boolean> {
    const taken = await prisma.$executeRaw`
      UPDATE MaintenanceTask
      SET leaseOwner = ${owner}, leaseExpiresAt = ${until}, updatedAt = ${now}
      WHERE name = ${name} AND (leaseExpiresAt IS NULL OR leaseExpiresAt < ${now})`;
    return taken === 1;
  },

  /** Frees a lease its owner still holds, recording nothing (the end of a preview). */
  async release(name: string, owner: string, now: Date): Promise<void> {
    await prisma.$executeRaw`
      UPDATE MaintenanceTask SET leaseOwner = NULL, leaseExpiresAt = NULL, updatedAt = ${now}
      WHERE name = ${name} AND leaseOwner = ${owner}`;
  },

  /** Extends a lease its owner still holds; false means it was lost and the run must stop. */
  async renew(name: string, owner: string, now: Date, until: Date): Promise<boolean> {
    const renewed = await prisma.$executeRaw`
      UPDATE MaintenanceTask SET leaseExpiresAt = ${until}, updatedAt = ${now}
      WHERE name = ${name} AND leaseOwner = ${owner} AND leaseExpiresAt >= ${now}`;
    return renewed === 1;
  },

  /** Records a finished run and frees the lease - only if this owner still holds it. */
  async complete(
    name: string,
    owner: string,
    done: { watermarkAt: Date; rebuiltAt: Date | null; completedAt: Date },
  ): Promise<boolean> {
    const written = await prisma.$executeRaw`
      UPDATE MaintenanceTask
      SET watermarkAt = ${done.watermarkAt},
        lastRebuiltAt = COALESCE(${done.rebuiltAt}, lastRebuiltAt),
        lastCompletedAt = ${done.completedAt}, lastError = NULL,
        leaseOwner = NULL, leaseExpiresAt = NULL, updatedAt = ${done.completedAt}
      WHERE name = ${name} AND leaseOwner = ${owner}`;
    return written === 1;
  },

  /** Frees the lease after a failure, leaving the watermark where it was so the work is retried. */
  async fail(name: string, owner: string, error: string, now: Date): Promise<void> {
    await prisma.$executeRaw`
      UPDATE MaintenanceTask
      SET lastError = ${error.slice(0, 1000)}, leaseOwner = NULL, leaseExpiresAt = NULL,
        updatedAt = ${now}
      WHERE name = ${name} AND leaseOwner = ${owner}`;
  },

  /** A durable "rebuild everything": only ever moves forward, so concurrent requests coalesce. */
  async requestRebuild(name: string, at: Date): Promise<void> {
    await prisma.$executeRaw`
      UPDATE MaintenanceTask
      SET rebuildRequestedAt = GREATEST(COALESCE(rebuildRequestedAt, ${at}), ${at}), updatedAt = ${at}
      WHERE name = ${name}`;
  },

  /**
   * A-028 - takes a scheduled job's lease: nobody holds a live one, and (unless `force`, the
   * admin's run-now) the job is due. True means this caller runs it now.
   */
  async tryAcquireJob(
    name: string,
    owner: string,
    now: Date,
    until: Date,
    force: boolean,
  ): Promise<boolean> {
    const taken = await prisma.$executeRaw`
      UPDATE MaintenanceTask
      SET leaseOwner = ${owner}, leaseExpiresAt = ${until}, lastStartedAt = ${now},
        runCount = runCount + 1, updatedAt = ${now}
      WHERE name = ${name} AND (leaseExpiresAt IS NULL OR leaseExpiresAt < ${now})
        AND (${force} OR nextRunAt IS NULL OR nextRunAt <= ${now})`;
    return taken === 1;
  },

  /** A finished run: the metric, when it is next due, and the lease freed - by its owner only. */
  async completeJob(
    name: string,
    owner: string,
    done: { completedAt: Date; nextRunAt: Date; durationMs: number; resultJson: string },
  ): Promise<boolean> {
    const written = await prisma.$executeRaw`
      UPDATE MaintenanceTask
      SET lastCompletedAt = ${done.completedAt}, nextRunAt = ${done.nextRunAt},
        lastDurationMs = ${done.durationMs}, lastResultJson = ${done.resultJson}, lastError = NULL,
        leaseOwner = NULL, leaseExpiresAt = NULL, updatedAt = ${done.completedAt}
      WHERE name = ${name} AND leaseOwner = ${owner}`;
    return written === 1;
  },

  /** A failed run: counted, its error kept, due again at `nextRunAt`, the lease freed. */
  async failJob(
    name: string,
    owner: string,
    failed: { at: Date; nextRunAt: Date; durationMs: number; error: string },
  ): Promise<void> {
    await prisma.$executeRaw`
      UPDATE MaintenanceTask
      SET lastError = ${failed.error.slice(0, 1000)}, failCount = failCount + 1,
        lastDurationMs = ${failed.durationMs}, nextRunAt = ${failed.nextRunAt},
        leaseOwner = NULL, leaseExpiresAt = NULL, updatedAt = ${failed.at}
      WHERE name = ${name} AND leaseOwner = ${owner}`;
  },

  /**
   * A-132 - the metric of a run of a job that leases its own rows (`admin-jobs` leases each
   * AdminJob): no lease of this row is involved, so it is recorded as it is.
   */
  async recordRun(
    name: string,
    run: {
      startedAt: Date;
      completedAt: Date;
      durationMs: number;
      resultJson: string;
      error: string | null;
    },
  ): Promise<void> {
    await prisma.$executeRaw`
      UPDATE MaintenanceTask
      SET lastStartedAt = ${run.startedAt}, lastCompletedAt = ${run.completedAt},
        lastDurationMs = ${run.durationMs}, lastResultJson = ${run.resultJson},
        lastError = ${run.error === null ? null : run.error.slice(0, 1000)},
        runCount = runCount + 1, failCount = failCount + ${run.error === null ? 0 : 1},
        updatedAt = ${run.completedAt}
      WHERE name = ${name}`;
  },

  /**
   * A-114 - clears leases that expired before `before`: their holders stopped (a lease is takeable
   * once it expires; this only stops a dead holder's name standing on the row). Each clear repeats
   * the expiry, so a lease taken meanwhile stays. Answers the jobs whose lease it cleared.
   */
  async clearStaleLeases(before: Date, limit: number, now: Date): Promise<string[]> {
    const stale = await prisma.maintenanceTask.findMany({
      where: { leaseExpiresAt: { lt: before } },
      select: { name: true },
      orderBy: { leaseExpiresAt: 'asc' },
      take: limit,
    });

    const cleared: string[] = [];
    for (const { name } of stale) {
      const changed = await prisma.$executeRaw`
        UPDATE MaintenanceTask SET leaseOwner = NULL, leaseExpiresAt = NULL, updatedAt = ${now}
        WHERE name = ${name} AND leaseExpiresAt < ${before}`;
      if (changed === 1) cleared.push(name);
    }
    return cleared;
  },
};
