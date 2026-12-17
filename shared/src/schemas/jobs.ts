import { z } from 'zod';

import { JOB_KINDS, JOB_STATUSES, SEARCH_ENTITY_TYPES } from '../enums';
import { idSchema, listQuerySchema } from './common';
import { reconcileSchema } from './order';

/**
 * A-132 (lead decision D12) - the job form: `POST /api/v1/admin/jobs` queues long admin work for
 * the job runner and answers 202 with a `JobStatusDto`; `GET /api/v1/admin/jobs/{id}` is polled.
 * Each kind validates its own options; an unknown kind or a stray option is 422.
 */

/**
 * `search.reindex`: what `POST /api/v1/admin/search/reindex` does - one entity type, or every one.
 * A-054: the index is never cleared; `full` writes every document again, even an unchanged one.
 */
export const searchReindexJobOptionsSchema = z
  .object({
    entityType: z.enum(SEARCH_ENTITY_TYPES).optional(),
    full: z.boolean().default(false),
  })
  .strict();

/** `collections.evaluate-all`: every AUTOMATIC collection, materialised again. No options. */
export const evaluateAllJobOptionsSchema = z.object({}).strict();

/**
 * A-187 - `popularity.recompute`: what `POST /api/v1/admin/search/popularity/recompute` does, under
 * the daily job's lease (a run already under way is waited for). No options.
 */
export const popularityRecomputeJobOptionsSchema = z.object({}).strict();

/**
 * A-191 - `orders.reconcile`: what `POST /api/v1/admin/orders/reconcile` does (its options, the
 * same body), under the payment-reconciliation job's lease: while the worker's run holds it the
 * job waits. Its result is the `ReconciliationReportDto` the route answers.
 */
export const ordersReconcileJobOptionsSchema = reconcileSchema;

/**
 * `catalog.import.commit`: what `POST /api/v1/admin/catalog/import/jobs/{id}/commit` does, for an
 * import that passed validation - the file it validated is kept, so nothing is attached again.
 */
export const importCommitJobOptionsSchema = z.object({ importJobId: idSchema }).strict();

/**
 * `retention.purge` (A-114): what the hourly `retention-purge` job does, now - every operational
 * row and kept import file past its retention goes, and (A-179) every closed enquiry past its
 * retention loses the person in it. No options.
 */
export const retentionPurgeJobOptionsSchema = z.object({}).strict();

/**
 * `carts.cleanup` (E3, A-172): what the hourly `cart-cleanup` job does, now - what
 * `POST /api/v1/admin/carts/cleanup` (deprecated) did. `dryRun` answers how many carts it would
 * change, and changes nothing. A threshold may only be longer than the server's own
 * (`CART_ABANDON_AFTER_HOURS`, `CART_GUEST_TTL_DAYS`): a shorter one is 422.
 */
export const cartCleanupJobOptionsSchema = z
  .object({
    dryRun: z.boolean().default(false),
    abandonAfterHours: z.number().int().min(1).max(8_760).optional(),
    expireGuestAfterDays: z.number().int().min(1).max(3_650).optional(),
  })
  .strict();

/**
 * `media.renditions.backfill` (D9, BC-46): gives every image uploaded before a rendition label
 * existed the renditions it lacks (FULL_BLEED, MOBILE_LARGE), built from its stored original.
 * `dryRun` - the default - writes nothing and reports what a real run would write.
 */
export const mediaRenditionsBackfillJobOptionsSchema = z
  .object({ dryRun: z.boolean().default(true) })
  .strict();

export const adminJobCreateSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('search.reindex'),
      options: searchReindexJobOptionsSchema.default({}),
    })
    .strict(),
  z
    .object({
      kind: z.literal('catalog.import.commit'),
      options: importCommitJobOptionsSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('collections.evaluate-all'),
      options: evaluateAllJobOptionsSchema.default({}),
    })
    .strict(),
  z
    .object({
      kind: z.literal('retention.purge'),
      options: retentionPurgeJobOptionsSchema.default({}),
    })
    .strict(),
  z
    .object({
      kind: z.literal('carts.cleanup'),
      options: cartCleanupJobOptionsSchema.default({}),
    })
    .strict(),
  z
    .object({
      kind: z.literal('media.renditions.backfill'),
      options: mediaRenditionsBackfillJobOptionsSchema.default({}),
    })
    .strict(),
  z
    .object({
      kind: z.literal('popularity.recompute'),
      options: popularityRecomputeJobOptionsSchema.default({}),
    })
    .strict(),
  z
    .object({
      kind: z.literal('orders.reconcile'),
      options: ordersReconcileJobOptionsSchema.default({}),
    })
    .strict(),
]);
export type AdminJobCreateInput = z.infer<typeof adminJobCreateSchema>;

/** R5 - the jobs list, newest first; only the kinds the caller may run are listed. */
export const adminJobListQuerySchema = listQuerySchema.extend({
  kind: z.enum(JOB_KINDS).optional(),
  status: z.enum(JOB_STATUSES).optional(),
  sort: z.enum(['queuedAt', 'startedAt', 'finishedAt']).optional(),
});
export type AdminJobListQuery = z.infer<typeof adminJobListQuerySchema>;

/** The Zod twin of `JobStatusDto` (types/jobs.ts): what a client may parse an answer with. */
export const jobProgressDtoSchema = z.object({
  processed: z.number().int().min(0),
  total: z.number().int().min(0).nullable(),
});

export const jobErrorDtoSchema = z.object({
  code: z.string(),
  message: z.string(),
});

export const jobStatusDtoSchema = z.object({
  id: idSchema,
  kind: z.enum(JOB_KINDS),
  status: z.enum(JOB_STATUSES),
  options: z.record(z.unknown()),
  progress: jobProgressDtoSchema.nullable(),
  queuedAt: z.string().datetime(),
  startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  result: z.unknown(),
  error: jobErrorDtoSchema.nullable(),
});
