import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import { logger } from '../config/logger';
import { maintenanceTaskRepository } from '../repositories/maintenanceTask.repository';

/**
 * A-028 - the scheduled work, on MaintenanceTask leases (SYSTEM_DESIGN §1, the job table in
 * infra/README.md).
 *
 * A job is one row of MaintenanceTask, named by its code. A run takes the row's lease with one
 * compare-and-set UPDATE, so of any number of runners - the clearwood-worker, an API hosting the
 * runner in development, the admin's "run now" - exactly one runs a job at a time, and a scheduled
 * run happens once per interval however many runners offer it (`nextRunAt`). A holder that dies
 * leaves a lease that expires; nothing waits on it forever.
 *
 * Each run gets a batch size and `keepAlive`, which a job calls between items: it renews the lease
 * and stops the run (JobTimeoutError) once its time is up, so a slow run never outlives its lease
 * and overlaps the next. Items are isolated by the job itself; a run that throws is counted and
 * logged, frees its lease, and is retried at its next interval. Every run leaves its metric on the
 * row (duration, what it did, failures) and one log line: at debug for a run that found nothing to
 * do (`reportsNothing`), at info or error otherwise.
 */

/** What a run may do between items. */
export interface JobContext {
  owner: string;
  batchSize: number;
  /** Renews the lease when due; throws JobTimeoutError once the run's time is up. */
  keepAlive(): Promise<void>;
}

export interface JobDefinition<TResult = unknown, TInput = void> {
  /** The MaintenanceTask name: stable, seeded create-only. */
  code: string;
  description: string;
  intervalSeconds: number;
  /** A random 0..jitter is added to every interval, so runners never fire in lockstep. */
  jitterSeconds: number;
  leaseSeconds: number;
  /** Must be shorter than the lease: a run stops itself before anyone may take its lease. */
  timeoutSeconds: number;
  batchSize: number;
  /** The job takes a lease of its own (the listing reconciler); the runner only schedules it. */
  selfLeased?: boolean;
  run(context: JobContext, input?: TInput): Promise<TResult>;
}

export class JobTimeoutError extends Error {
  constructor(code: string, seconds: number) {
    super(`job ${code} ran past its ${seconds}s timeout and stopped`);
    this.name = 'JobTimeoutError';
  }
}

export class JobLeaseLostError extends Error {
  constructor(code: string) {
    super(`job ${code} lost its lease and stopped`);
    this.name = 'JobLeaseLostError';
  }
}

export interface JobRun<TResult> {
  /** False: another runner holds the job, or it is not due yet. */
  ran: boolean;
  owner: string;
  result?: TResult;
  durationMs?: number;
}

/** Names this process in every lease it takes. */
export const PROCESS_OWNER = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

/** The run's result as stored on its row: a short JSON summary, never a whole payload. */
function summarise(result: unknown): string {
  const text = JSON.stringify(result ?? null) ?? 'null';
  return text.length > 4_000 ? `${text.slice(0, 3_990)}…(cut)` : text;
}

/**
 * A-129 - whether a run's result reports nothing done: every count zero, every flag false, every
 * list empty, nothing named (an id or a status is something). Such a run - most runs of a job that
 * polls every few seconds - logs at debug, so the log keeps the runs that did something.
 */
export function reportsNothing(result: unknown): boolean {
  if (result === null || result === undefined) return true;
  if (typeof result === 'number') return result === 0;
  if (typeof result === 'boolean') return !result;
  if (Array.isArray(result)) return result.length === 0;
  if (typeof result === 'object') return Object.values(result).every(reportsNothing);
  return false;
}

/**
 * One leased run of a job. `force` is the admin's run-now: it ignores the schedule but never a
 * live lease. `preview` is a run that changes nothing (a dry run): it holds the lease like any
 * run, so it never runs beside one, and leaves the row's schedule and metric as the last real run
 * left them. The error of a failed run is rethrown for the caller (the scheduler logs it).
 * `keepAlive`: the host's own, when the run happens inside work that holds a lease of its own (an
 * admin job, A-187): it runs between the job's items too.
 */
export async function runJob<TResult, TInput>(
  job: JobDefinition<TResult, TInput>,
  options: {
    owner?: string;
    force?: boolean;
    preview?: boolean;
    batchSize?: number;
    input?: TInput;
    /**
     * Also called between items: a run the job form started (A-132) renews its admin job's
     * lease here, and stops when that is lost or past its time.
     */
    keepAlive?: () => Promise<void>;
  } = {},
): Promise<JobRun<TResult>> {
  const owner = options.owner ?? PROCESS_OWNER;
  const batchSize = Math.max(1, Math.min(options.batchSize ?? job.batchSize, job.batchSize));
  const startedAt = new Date();
  const start = startedAt.getTime();
  const leaseMs = job.leaseSeconds * 1_000;
  const deadline = start + job.timeoutSeconds * 1_000;
  let renewedAt = start;

  const context: JobContext = {
    owner,
    batchSize,
    keepAlive: async () => {
      await options.keepAlive?.();
      const now = Date.now();
      if (now > deadline) throw new JobTimeoutError(job.code, job.timeoutSeconds);
      if (job.selfLeased || now - renewedAt < leaseMs / 3) return;
      const held = await maintenanceTaskRepository.renew(
        job.code,
        owner,
        new Date(now),
        new Date(now + leaseMs),
      );
      if (!held) throw new JobLeaseLostError(job.code);
      renewedAt = now;
    },
  };

  if (job.selfLeased) {
    const result = await job.run(context, options.input);
    return { ran: true, owner, result, durationMs: Date.now() - start };
  }

  await maintenanceTaskRepository.ensure(job.code);
  const leaseUntil = new Date(start + leaseMs);
  if (options.preview) {
    const held = await maintenanceTaskRepository.tryAcquirePreview(
      job.code,
      owner,
      startedAt,
      leaseUntil,
    );
    if (!held) return { ran: false, owner };
    try {
      const result = await job.run(context, options.input);
      return { ran: true, owner, result, durationMs: Date.now() - start };
    } finally {
      await maintenanceTaskRepository
        .release(job.code, owner, new Date())
        // Safe to drop: the lease then expires on its own.
        .catch((error: unknown) =>
          logger.warn({ err: error, job: job.code }, 'could not free a preview lease'),
        );
    }
  }

  const acquired = await maintenanceTaskRepository.tryAcquireJob(
    job.code,
    owner,
    startedAt,
    leaseUntil,
    options.force ?? false,
  );
  if (!acquired) return { ran: false, owner };

  const nextRunAt = new Date(start + job.intervalSeconds * 1_000);
  try {
    const result = await job.run(context, options.input);
    const durationMs = Date.now() - start;
    const resultJson = summarise(result);
    const recorded = await maintenanceTaskRepository.completeJob(job.code, owner, {
      completedAt: new Date(),
      nextRunAt,
      durationMs,
      resultJson,
    });
    if (!recorded) logger.warn({ job: job.code, owner }, 'job finished after losing its lease');
    const level = reportsNothing(result) ? 'debug' : 'info';
    logger[level]({ job: job.code, owner, durationMs, result: resultJson }, 'job run completed');
    return { ran: true, owner, result, durationMs };
  } catch (error) {
    const durationMs = Date.now() - start;
    await maintenanceTaskRepository
      .failJob(job.code, owner, {
        at: new Date(),
        nextRunAt,
        durationMs,
        error: error instanceof Error ? error.message : String(error),
      })
      // Safe to drop: the lease then expires on its own and the job runs at a later interval.
      .catch((recordError: unknown) =>
        logger.warn({ err: recordError, job: job.code }, 'could not record a failed job run'),
      );
    logger.error({ err: error, job: job.code, owner, durationMs }, 'job run failed');
    throw error;
  }
}

/** How often work waiting for a job's lease tries again. */
export const LEASE_WAIT_MS = 1_000;

/**
 * A-187, A-191 - a scheduled job run from inside other leased work (a job-form kind): under the
 * job's own MaintenanceTask lease, ignoring its schedule (`force`), so it never runs beside the
 * worker's scheduled run or a click. While another runner holds that lease it WAITS - calling the
 * host's `keepAlive` (which renews the host's lease, and stops the wait at the host's time) - and
 * runs as soon as the lease is free; the host's `keepAlive` also runs between the job's items.
 */
export async function runJobWhenFree<TResult, TInput>(
  job: JobDefinition<TResult, TInput>,
  host: { owner: string; keepAlive(): Promise<void> },
  run: { input?: TInput; batchSize?: number } = {},
): Promise<TResult> {
  for (;;) {
    const attempt = await runJob(job, {
      owner: host.owner,
      force: true,
      keepAlive: host.keepAlive,
      ...(run.input === undefined ? {} : { input: run.input }),
      ...(run.batchSize === undefined ? {} : { batchSize: run.batchSize }),
    });
    if (attempt.ran) return attempt.result as TResult;
    await host.keepAlive();
    await new Promise((resolve) => setTimeout(resolve, LEASE_WAIT_MS));
  }
}

/**
 * Offers every job at its interval (plus jitter) in this process. The clearwood-worker runs one;
 * in development the API may host one (JOBS_IN_PROCESS). The first offer of each job comes within
 * its jitter of `start()`, so a restarted worker catches up at once.
 */
export class JobRunner {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly running = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(
    private readonly jobs: JobDefinition<unknown, never>[],
    private readonly options: {
      owner?: string;
      /** False in a host that has nothing else keeping it alive (the worker). */
      unrefTimers?: boolean;
      random?: () => number;
    } = {},
  ) {}

  get owner(): string {
    return this.options.owner ?? PROCESS_OWNER;
  }

  start(): void {
    this.stopped = false;
    for (const job of this.jobs) this.schedule(job, 0);
  }

  /** Stops offering jobs and waits for the runs in progress to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await this.idle();
  }

  /** Resolves once no run of this runner is in progress (tests; shutdown). */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.running]);
  }

  private schedule(job: JobDefinition<unknown, never>, intervalSeconds: number): void {
    if (this.stopped) return;
    const random = this.options.random ?? Math.random;
    const delay = (intervalSeconds + random() * job.jitterSeconds) * 1_000;
    const timer = setTimeout(() => this.offer(job), delay);
    if (this.options.unrefTimers ?? true) timer.unref();
    this.timers.set(job.code, timer);
  }

  private offer(job: JobDefinition<unknown, never>): void {
    const run: Promise<unknown> = runJob(job, { owner: this.owner })
      .catch(() => undefined) // counted, logged and recorded on its row by runJob
      .finally(() => {
        this.running.delete(run);
        this.schedule(job, job.intervalSeconds);
      });
    this.running.add(run);
  }
}
