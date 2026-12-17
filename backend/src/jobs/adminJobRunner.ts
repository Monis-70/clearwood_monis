import type { AdminJob } from '@prisma/client';

import type { JobErrorDto, JobProgressDto } from '@shared/types/jobs';

import { logger } from '../config/logger';
import {
  adminJobKind,
  type AdminJobContext,
  type AnyAdminJobKind,
} from '../modules/jobs/adminJobKinds';
import { adminJobRepository } from '../repositories/adminJob.repository';
import { maintenanceTaskRepository } from '../repositories/maintenanceTask.repository';
import { AppError } from '../utils/AppError';

import { JOB_CODES } from './codes';
import { JobLeaseLostError, JobTimeoutError } from './jobRunner';

/**
 * A-132 (lead decision D12) - runs the admin jobs staff queued (`POST /api/v1/admin/jobs` and the
 * routes it replaces), one tick of the `admin-jobs` job at a time:
 *
 *  1. jobs whose worker died - RUNNING with an expired lease - are queued again, or FAILED with
 *     JOB_WORKER_LOST once they have used ADMIN_JOB_MAX_ATTEMPTS;
 *  2. the oldest QUEUED job of a kind with no job running is claimed by one predicated UPDATE (the
 *     unique `runningKind` lets one job of a kind run at a time, however many runners race);
 *  3. it runs on its own lease, renewed between its batches, with its progress written as it goes;
 *  4. its result, or its error with a stable code, is recorded - only while this runner still
 *     holds it, so a runner that lost the job writes nothing.
 */

export const ADMIN_JOB_LEASE_SECONDS = 60;
export const ADMIN_JOB_MAX_ATTEMPTS = 3;
const PROGRESS_EVERY_MS = 1_000;
const RECOVER_BATCH = 20;
const CLAIM_CANDIDATES = 10;

export type AdminJobRunOutcome = 'SUCCEEDED' | 'FAILED' | 'LEASE_LOST';

export interface AdminJobTick {
  requeued: number;
  givenUp: number;
  ran: { id: string; kind: string; outcome: AdminJobRunOutcome } | null;
}

/** What a failed run stores: a stable code and words for the person who asked. */
export function jobErrorOf(error: unknown): JobErrorDto {
  if (error instanceof JobTimeoutError) {
    return {
      code: 'JOB_TIMED_OUT',
      message: 'The job ran past the time it is allowed and was stopped. Start it again.',
    };
  }
  if (error instanceof AppError && error.isOperational) {
    return { code: error.code, message: error.message };
  }
  return { code: 'JOB_FAILED', message: 'The job stopped on an unexpected error.' };
}

const json = (value: unknown): string => JSON.stringify(value ?? null);

/** A stored JSON column, or undefined when it does not parse (the options schema then refuses it). */
function stored(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * What a job's progress column holds: `{ processed, total, resume? }`. `resume` is where a later
 * attempt may carry on from (`context.progress`'s third argument), kept for the attempt that runs
 * the job again after its worker died; only `processed` and `total` are answered
 * (`toJobStatusDto`), and the end of a run drops it.
 */
function storedProgress(progressJson: string | null): {
  progress: JobProgressDto | null;
  resume: unknown;
} {
  const value = progressJson === null ? undefined : stored(progressJson);
  if (typeof value !== 'object' || value === null) return { progress: null, resume: null };
  const { processed, total, resume } = value as Record<string, unknown>;
  return {
    progress:
      typeof processed === 'number' && (typeof total === 'number' || total === null)
        ? { processed, total }
        : null,
    resume: resume ?? null,
  };
}

async function finish(
  job: AdminJob,
  owner: string,
  outcome: {
    status: 'SUCCEEDED' | 'FAILED';
    result: unknown;
    error: JobErrorDto | null;
    progress: JobProgressDto | null;
  },
): Promise<AdminJobRunOutcome> {
  const recorded = await adminJobRepository.finish(job.id, owner, {
    status: outcome.status,
    finishedAt: new Date(),
    resultJson:
      outcome.result === undefined || outcome.result === null ? null : json(outcome.result),
    errorJson: outcome.error ? json(outcome.error) : null,
    ...(outcome.progress ? { progressJson: json(outcome.progress) } : {}),
  });
  if (!recorded) {
    logger.warn({ jobId: job.id, kind: job.kind, owner }, 'admin job ended after losing its lease');
    return 'LEASE_LOST';
  }
  return outcome.status;
}

export const adminJobRunner = {
  /** One tick: recover dead workers' jobs, then claim and run one job. */
  async tick(owner: string): Promise<AdminJobTick> {
    const startedAt = new Date();
    const { requeued, givenUp } = await this.recover(startedAt);
    const job = await this.claim(owner);
    const outcome = job ? await this.execute(job, owner) : null;
    const tick: AdminJobTick = {
      requeued,
      givenUp,
      ran: job && outcome ? { id: job.id, kind: job.kind, outcome } : null,
    };

    if (tick.ran || requeued > 0 || givenUp > 0) {
      const completedAt = new Date();
      await maintenanceTaskRepository.ensure(JOB_CODES.adminJobs);
      await maintenanceTaskRepository
        .recordRun(JOB_CODES.adminJobs, {
          startedAt,
          completedAt,
          durationMs: completedAt.getTime() - startedAt.getTime(),
          resultJson: json(tick),
          error: tick.ran?.outcome === 'FAILED' ? `admin job ${tick.ran.id} failed` : null,
        })
        // The jobs' own rows hold what happened; this is only the runner's metric.
        .catch((error: unknown) =>
          logger.warn({ err: error }, 'could not record the admin-jobs run'),
        );
    }
    return tick;
  },

  /** Jobs whose worker died: queued again, or given up once they have used their attempts. */
  async recover(now: Date): Promise<{ requeued: number; givenUp: number }> {
    let requeued = 0;
    let givenUp = 0;

    for (const job of await adminJobRepository.findExpired(now, RECOVER_BATCH)) {
      if (job.attempts < ADMIN_JOB_MAX_ATTEMPTS) {
        if (await adminJobRepository.requeue(job.id, now)) {
          requeued += 1;
          logger.warn(
            { jobId: job.id, kind: job.kind, attempts: job.attempts, owner: job.leaseOwner },
            'admin job queued again: its worker stopped holding it',
          );
        }
        continue;
      }

      const error: JobErrorDto = {
        code: 'JOB_WORKER_LOST',
        message: `The worker running this job stopped ${job.attempts} times, so it was given up. Start it again.`,
      };
      if (!(await adminJobRepository.abandon(job.id, now, json(error)))) continue;
      givenUp += 1;
      logger.error(
        { jobId: job.id, kind: job.kind, attempts: job.attempts },
        'admin job given up: its workers stopped on every attempt',
      );

      const definition = adminJobKind(job.kind);
      const options = definition?.options.safeParse(stored(job.optionsJson));
      if (definition?.abandoned && options?.success) {
        await definition
          .abandoned(job.id, options.data)
          .catch((settleError: unknown) =>
            logger.error({ err: settleError, jobId: job.id }, 'could not settle a given-up job'),
          );
      }
    }

    return { requeued, givenUp };
  },

  /** Claims the oldest queued job of a kind with none running; null when there is nothing to do. */
  async claim(owner: string): Promise<AdminJob | null> {
    for (const candidate of await adminJobRepository.claimable(CLAIM_CANDIDATES)) {
      const now = new Date();
      const until = new Date(now.getTime() + ADMIN_JOB_LEASE_SECONDS * 1_000);
      if (await adminJobRepository.claim(candidate.id, candidate.kind, owner, now, until)) {
        return adminJobRepository.findById(candidate.id);
      }
    }
    return null;
  },

  /** Runs a claimed job to its end on its lease, and records how it ended. */
  async execute(job: AdminJob, owner: string): Promise<AdminJobRunOutcome> {
    const definition: AnyAdminJobKind | null = adminJobKind(job.kind);
    if (!definition) {
      return finish(job, owner, {
        status: 'FAILED',
        result: null,
        progress: null,
        error: {
          code: 'JOB_KIND_UNKNOWN',
          message: `This release cannot run jobs of kind "${job.kind}".`,
        },
      });
    }

    const parsed = definition.options.safeParse(stored(job.optionsJson));
    if (!parsed.success) {
      return finish(job, owner, {
        status: 'FAILED',
        result: null,
        progress: null,
        error: {
          code: 'JOB_OPTIONS_INVALID',
          message: 'The job was queued with options it no longer accepts.',
        },
      });
    }

    const leaseMs = ADMIN_JOB_LEASE_SECONDS * 1_000;
    const startedAt = Date.now();
    const stopAt = startedAt + definition.timeoutSeconds * 1_000;
    let renewedAt = startedAt;
    // A job run again after its worker died starts from what its last attempt stored.
    const previous = storedProgress(job.progressJson);
    let progress: JobProgressDto | null = previous.progress;
    // Where a later attempt may carry on from: stored with the progress, dropped at the end.
    let resume: unknown = undefined;
    let progressDirty = false;
    let progressWrittenAt = 0;

    const touch = async (force: boolean): Promise<void> => {
      const now = Date.now();
      const leaseDue = force || now - renewedAt >= leaseMs / 3;
      const progressDue = progressDirty && (force || now - progressWrittenAt >= PROGRESS_EVERY_MS);
      if (!leaseDue && !progressDue) return;

      const held = await adminJobRepository.touch(job.id, owner, {
        ...(leaseDue ? { leaseExpiresAt: new Date(now + leaseMs) } : {}),
        ...(progressDue
          ? { progressJson: json(resume === undefined ? progress : { ...progress, resume }) }
          : {}),
      });
      if (!held) throw new JobLeaseLostError(`${job.kind} ${job.id}`);
      if (leaseDue) renewedAt = now;
      if (progressDue) {
        progressWrittenAt = now;
        progressDirty = false;
      }
    };

    const context: AdminJobContext = {
      jobId: job.id,
      attempt: job.attempts,
      resumeFrom: previous.resume,
      keepAlive: async () => {
        if (Date.now() > stopAt) {
          throw new JobTimeoutError(`${job.kind} ${job.id}`, definition.timeoutSeconds);
        }
        await touch(false);
      },
      assertLease: () => touch(true),
      progress: async (processed, total, resumePoint) => {
        progress = { processed, total };
        if (resumePoint !== undefined) resume = resumePoint;
        progressDirty = true;
        await touch(false);
      },
    };

    try {
      const outcome = await definition.run(context, parsed.data);
      const ended = await finish(job, owner, {
        status: outcome.failure ? 'FAILED' : 'SUCCEEDED',
        result: outcome.result,
        error: outcome.failure ?? null,
        progress,
      });
      logger.info(
        { jobId: job.id, kind: job.kind, outcome: ended, durationMs: Date.now() - startedAt },
        'admin job finished',
      );
      return ended;
    } catch (error) {
      if (error instanceof JobLeaseLostError) {
        logger.warn(
          { jobId: job.id, kind: job.kind, owner },
          'admin job lost its lease and stopped',
        );
        return 'LEASE_LOST';
      }

      const failure = jobErrorOf(error);
      if (failure.code === 'JOB_FAILED') {
        logger.error({ err: error, jobId: job.id, kind: job.kind }, 'admin job failed');
      } else {
        logger.warn({ jobId: job.id, kind: job.kind, code: failure.code }, 'admin job failed');
      }
      return finish(job, owner, { status: 'FAILED', result: null, error: failure, progress });
    }
  },
};
