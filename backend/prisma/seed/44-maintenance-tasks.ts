import { JOB_CODES } from '../../src/jobs/codes';

import { log, prisma } from './context';
import { SEED_EPOCH } from './epoch';

/**
 * A-028 - one MaintenanceTask row per scheduled job: its lease, schedule and per-run metric.
 *
 * CREATE-ONLY by its stable code. A re-run never touches a row a runner has used (its lease,
 * next run or counters), and the runner would create a missing row itself; seeding them means a
 * fresh install shows every job from the start, never run yet.
 *
 * The codes live in `src/jobs/codes.ts`, which the test template's fingerprint does not read
 * (`prisma/` only): a new code is announced here too, so the template is seeded again with its
 * row. Latest: `popularity-recompute` (A-187).
 */
export async function seedMaintenanceTasks(): Promise<void> {
  const { count } = await prisma.maintenanceTask.createMany({
    data: Object.values(JOB_CODES).map((name) => ({ name, createdAt: SEED_EPOCH })),
    skipDuplicates: true,
  });
  log('maintenance-tasks', `${count} job rows created`);
}
