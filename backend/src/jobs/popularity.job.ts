import { popularityService } from '../modules/storefront/popularity.service';

import { JOB_CODES } from './codes';
import type { JobDefinition } from './jobRunner';

/**
 * A-187 - the storefront's popularity scores (the POPULARITY sort, search tie-breaks), recomputed
 * daily from the last seven days of views, carts, purchases and wishlists. Bounded by its batch
 * (stat rows per page) and its timeout; the admin's click (`POST /admin/search/popularity/recompute`)
 * and the job-form kind `popularity.recompute` run it under this same lease.
 *
 * A module of its own (re-exported by `definitions.ts`), so the job-form kinds can run it without
 * importing the job runner's schedule, which imports them.
 */
export const popularityRecomputeJob: JobDefinition<{ updated: number }> = {
  code: JOB_CODES.popularityRecompute,
  description:
    'Recomputes every product popularity score from the last seven days, and drops the listings sorted by it.',
  intervalSeconds: 86_400,
  jitterSeconds: 600,
  leaseSeconds: 900,
  timeoutSeconds: 600,
  batchSize: 500,
  run: (context) =>
    popularityService.recomputeScores({
      batchSize: context.batchSize,
      keepAlive: context.keepAlive,
    }),
};
