import { importCommitJobOptionsSchema } from '@shared/schemas/jobs';

import { stuckWorkRepository } from '../../repositories/lifecycle.repository';
import { jsonColumn } from '../../utils/jsonColumn';

/**
 * A-132 - what the job form still holds: a QUEUED or RUNNING admin job's import or reindex. Its
 * runner queues a dead worker's job again and settles one it gives up, so neither the stuck-job
 * reaper nor the retention purge (a kept import file) may take what such a job will need.
 */

const importCommitOptions = jsonColumn(importCommitJobOptionsSchema, 'AdminJob.optionsJson');

/** The imports a queued or running `catalog.import.commit` will commit or resume. */
export async function importsHeldByJobs(): Promise<string[]> {
  const jobs = await stuckWorkRepository.heldByAdminJobs(['catalog.import.commit']);
  return jobs
    .map((job) => importCommitOptions.parseOrNull(job.optionsJson)?.importJobId)
    .filter((id): id is string => typeof id === 'string');
}

/** The reindexes a queued or running `search.reindex` will run on: its row shares the job's id. */
export async function reindexesHeldByJobs(): Promise<string[]> {
  return (await stuckWorkRepository.heldByAdminJobs(['search.reindex'])).map((job) => job.id);
}
