import { importCommitJobOptionsSchema } from '@shared/schemas/jobs';
import type { ImportRowErrorDto } from '@shared/types/catalogAdmin';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { stuckWorkRepository } from '../../repositories/lifecycle.repository';
import { maintenanceTaskRepository } from '../../repositories/maintenanceTask.repository';
import { clock } from '../../utils/clock';
import { jsonColumn } from '../../utils/jsonColumn';

/**
 * A-114 - the `stuck-job-reaper` job: work a crash, a deploy or a restart left in progress is
 * recovered, so it can run again. Nothing else ever moves these rows on: an import left IMPORTING
 * by a request can never be committed, a reindex left RUNNING shows as running forever, an upload
 * left PROCESSING is handed back to everyone who uploads the same file (A-055).
 *
 * "Stuck" means in progress and silent for REAPER_STALE_MINUTES: a running import marks every chunk
 * (`markImportProgress`), a reindex every batch and an upload every step it stores, so a live one
 * is never taken; and what the job form still holds (a QUEUED or RUNNING admin job, A-132) is its
 * runner's to resume or settle. Each is failed with the reason and the next step in the words staff
 * read; a job lease whose holder stopped that long ago is cleared. One step's failure never stops
 * the others.
 */

const importErrors = jsonColumn<ImportRowErrorDto[]>(undefined, 'ImportJob.errorsJson');
const reindexErrors = jsonColumn<string[]>(undefined, 'SearchIndexJob.errorsJson');
const importCommitOptions = jsonColumn(importCommitJobOptionsSchema, 'AdminJob.optionsJson');

/** What staff read on the failed row: why it stopped, and what to do now. */
export const STUCK_WORK_MESSAGES = {
  import:
    'This import stopped part-way: the server restarted while it ran. Rows imported before it ' +
    'stopped are kept; validate and import the same file again to finish (rows already imported ' +
    'are updated, not duplicated).',
  validation:
    'This validation stopped part-way: the server restarted while it ran. Nothing was imported; ' +
    'upload the file again to validate it.',
  reindex:
    'This reindex stopped part-way: the server restarted while it ran. Search may miss products ' +
    'until a reindex finishes: start it again.',
  unstoredUpload:
    'This upload stopped before its file was stored: the server restarted while it ran. Delete ' +
    'it and upload the file again.',
  storedUpload:
    "Building this file's sizes stopped part-way: the server restarted while it ran. Reprocess it " +
    'to build them again.',
} as const;

/** What one run recovered: the job's metric (MaintenanceTask.lastResultJson). */
export interface ReapRun {
  /** Imports left VALIDATING or IMPORTING, now failed with the reason. */
  imports: number;
  /** Reindexes left RUNNING, now FAILED. */
  reindexes: number;
  /** Uploads left PROCESSING, now FAILED. */
  uploads: number;
  /** The jobs whose lease, left by a holder that stopped, was cleared. */
  leases: string[];
  /** Steps that failed in this run, with the error; the others still ran. */
  failed: Record<string, string>;
}

/** An import's failure as its one row error: row 0 is the file as a whole. */
function wholeFile(message: string): string {
  return importErrors.serialize([{ row: 0, column: null, message }]) ?? '[]';
}

/** The imports a queued or running `catalog.import.commit` will resume. */
async function importsHeldByJobs(): Promise<string[]> {
  const jobs = await stuckWorkRepository.heldByAdminJobs(['catalog.import.commit']);
  return jobs
    .map((job) => importCommitOptions.parseOrNull(job.optionsJson)?.importJobId)
    .filter((id): id is string => typeof id === 'string');
}

/** The reindexes a queued or running `search.reindex` will run on: its row shares the job's id. */
async function reindexesHeldByJobs(): Promise<string[]> {
  return (await stuckWorkRepository.heldByAdminJobs(['search.reindex'])).map((job) => job.id);
}

export const reaperService = {
  async run(options: {
    limit: number;
    /** Between steps: renews the job's lease (the runner's keepAlive). */
    keepAlive?: () => Promise<void>;
    now?: Date;
  }): Promise<ReapRun> {
    const now = options.now ?? clock.now();
    const staleBefore = new Date(now.getTime() - env.REAPER_STALE_MINUTES * 60_000);
    const run: ReapRun = { imports: 0, reindexes: 0, uploads: 0, leases: [], failed: {} };

    const steps: [string, () => Promise<void>][] = [
      [
        'imports',
        async () => {
          run.imports = await stuckWorkRepository.failImports(
            staleBefore,
            options.limit,
            await importsHeldByJobs(),
            {
              at: now,
              validationErrorsJson: wholeFile(STUCK_WORK_MESSAGES.validation),
              importErrorsJson: wholeFile(STUCK_WORK_MESSAGES.import),
            },
          );
        },
      ],
      [
        'reindexes',
        async () => {
          run.reindexes = await stuckWorkRepository.failReindexes(
            staleBefore,
            options.limit,
            await reindexesHeldByJobs(),
            {
              at: now,
              errorsJson: reindexErrors.serialize([STUCK_WORK_MESSAGES.reindex]) ?? '[]',
            },
          );
        },
      ],
      [
        'uploads',
        async () => {
          run.uploads = await stuckWorkRepository.failUploads(staleBefore, options.limit, {
            unstored: STUCK_WORK_MESSAGES.unstoredUpload,
            stored: STUCK_WORK_MESSAGES.storedUpload,
          });
        },
      ],
      [
        'leases',
        async () => {
          run.leases = await maintenanceTaskRepository.clearStaleLeases(
            staleBefore,
            options.limit,
            now,
          );
        },
      ],
    ];

    for (const [name, step] of steps) {
      // Outside the step's try: a lost lease stops the whole run.
      await options.keepAlive?.();
      try {
        await step();
      } catch (error) {
        run.failed[name] = (error instanceof Error ? error.message : String(error)).slice(0, 200);
        logger.error({ err: error, step: name }, 'stuck-job reaper step failed; the others go on');
      }
    }

    if (run.imports + run.reindexes + run.uploads + run.leases.length > 0) {
      // Something died part-way: worth a look at what stopped the process.
      logger.warn({ ...run }, 'recovered work a stopped process left in progress');
    }
    return run;
  },
};
