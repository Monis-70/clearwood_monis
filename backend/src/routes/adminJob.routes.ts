import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import { idParamSchema } from '@shared/schemas/common';
import {
  adminJobCreateSchema,
  adminJobListQuerySchema,
  jobStatusDtoSchema,
} from '@shared/schemas/jobs';

import { adminJobController } from '../controllers/adminJob.controller';
import {
  commonErrorResponses,
  errorBodySchema,
  jsonContent,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import { asyncHandler, authRateLimit, authenticate, idempotency, validate } from '../middleware';
import { csrfProtection } from '../modules/auth/csrf.service';

/**
 * A-132 (lead decision D12) - the job form: long admin work queued for the job runner instead of
 * done inside a request. `POST /admin/jobs` answers 202 with the job at once; the admin polls
 * `GET /admin/jobs/{id}` (every 2 s while QUEUED or RUNNING). Each kind needs the permission of
 * the route it replaces; the list shows only the kinds the caller holds.
 */

const ADMIN_PREFIX = `${API_PREFIX}/admin`;

export const adminJobRouter: Router = Router();

/* ----------------------------------------------------------- OpenAPI docs */

const jobStatusSchema = registry.register(
  'JobStatus',
  jobStatusDtoSchema.extend({
    options: z.record(z.any()).openapi({ description: "The kind's options, as validated" }),
    progress: jobStatusDtoSchema.shape.progress.openapi({
      description: '`{ processed, total }` as the run reports it; null until it does',
    }),
    result: z
      .any()
      .openapi({ description: 'What the run produced (per kind); null until it ends' }),
    error: jobStatusDtoSchema.shape.error.openapi({
      description: 'Set when FAILED: a stable code and words for the person who asked',
    }),
  }),
);

const forbidden = {
  403: jsonContent(errorBodySchema, "FORBIDDEN: the kind's permission (`details.required`)"),
};

registry.registerPath({
  method: 'post',
  path: `${ADMIN_PREFIX}/jobs`,
  tags: ['Admin jobs'],
  summary: 'Admin: queue long admin work for the job runner (202)',
  description:
    'A-132, lead decision D12. `{ kind, options }`; each kind needs the permission of the route it ' +
    'replaces - `search.reindex` (options `entityType`, `full`) `catalog.product.update`, ' +
    '`catalog.import.commit` (options `importJobId`, an import that passed validation: the file ' +
    'it validated is kept, so nothing is attached; the import entity\u2019s own permissions; 409 ' +
    'IMPORT_NOT_VALIDATED, or IMPORT_FILE_MISSING for a job validated before files were kept), ' +
    '`collections.evaluate-all` (no options) `catalog.collection.update`, `retention.purge` (no ' +
    'options, A-114) `system.setting.update`: the hourly retention purge, now - FAILED with ' +
    'RETENTION_PURGE_RUNNING while the hourly run holds it, RETENTION_PURGE_INCOMPLETE naming the ' +
    'tables it could not purge in `result.failed`, `carts.cleanup` (options `dryRun`, ' +
    '`abandonAfterHours`, `expireGuestAfterDays`; E3, A-172) `order.customer.update`: the hourly ' +
    'cart clean-up, now - idle carts marked ABANDONED and kept by their owners, guests\u2019 carts ' +
    'no browser can open EXPIRED, carts no one can open deleted past their retention; `dryRun` ' +
    'changes nothing and answers the counts the real run ' +
    'would report (`result`: `CartCleanupReportDto`); a threshold below the server\u2019s own is ' +
    '422 with `details.field` and `details.min`; FAILED with CART_CLEANUP_RUNNING while the hourly ' +
    'run holds it, CART_CLEANUP_INCOMPLETE when carts could not be changed (`result.failed`); ' +
    '`media.renditions.backfill` (options `dryRun`, ' +
    'default true; D9, BC-46) `media.asset.update`: gives images uploaded before the FULL_BLEED ' +
    'and MOBILE_LARGE renditions existed the ones they lack, from each stored original - a dry run ' +
    'writes nothing and reports in `result` how many renditions and roughly how many bytes a real ' +
    'run would write; FAILED with MEDIA_RENDITIONS_INCOMPLETE when it stopped at its time (run it ' +
    'again: done images are skipped) or MEDIA_RENDITIONS_FAILED naming the images it could not do ' +
    'in `result.failed`; `popularity.recompute` (no options; A-187) ' +
    '`catalog.product.update`: the daily `popularity-recompute` job run now under its own lease - ' +
    'while the worker\u2019s run holds it the job waits, then runs; `result` is `{ updated }`; ' +
    '`orders.reconcile` (options `olderThanMinutes`, `limit`; A-191) `order.order.update`: the ' +
    'payment-reconciliation run now, under its lease and within its batch - the job waits ' +
    'likewise; `result` is the `ReconciliationReportDto`. Answers 202 ' +
    'with the job at once; the job runner (the `admin-jobs` job, every 5 s) runs it. Poll ' +
    '`GET /admin/jobs/{id}` every 2 s while it is QUEUED or RUNNING. Asking again for the same work ' +
    'while it is queued or running answers that job (same id) instead of queueing another. CSRF; ' +
    'audited; optional `Idempotency-Key`. An unknown kind or an option the kind does not take is ' +
    '422.\n\nIt replaces five synchronous routes, now **deprecated**: ' +
    '`POST /admin/catalog/import/jobs/{id}/commit` (kind `catalog.import.commit`), ' +
    '`POST /admin/collections/evaluate-all` (kind `collections.evaluate-all`), ' +
    '`POST /admin/carts/cleanup` (kind `carts.cleanup`), ' +
    '`POST /admin/search/popularity/recompute` (kind `popularity.recompute`; 409 ' +
    'POPULARITY_RECOMPUTE_RUNNING beside a running recompute) and ' +
    '`POST /admin/orders/reconcile` (kind `orders.reconcile`; 409 RECONCILIATION_RUNNING beside a ' +
    'running reconciliation). They keep their ' +
    "status codes and shapes until the admin's final pass (Phase 8), then go. " +
    '`POST /admin/search/reindex` stays: it queues a `search.reindex` job itself.',
  security: [{ adminCookie: [] }],
  request: { body: jsonContent(adminJobCreateSchema, 'The kind and its options') },
  responses: {
    202: jsonContent(successBodySchema(jobStatusSchema), 'The job, queued or already under way'),
    401: jsonContent(errorBodySchema, 'Not authenticated'),
    ...forbidden,
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/jobs/{id}`,
  tags: ['Admin jobs'],
  summary: 'Admin: one job - poll it while QUEUED or RUNNING',
  description:
    'A-132. QUEUED: waiting for the runner. RUNNING: `progress` says how far it is. SUCCEEDED: ' +
    '`result` holds what it did. FAILED: `error.code` and `error.message` say why (and `result` ' +
    'what it did before, when it reached its end). A job of a kind the caller does not hold is 403.',
  security: [{ adminCookie: [] }],
  request: { params: idParamSchema },
  responses: {
    200: jsonContent(successBodySchema(jobStatusSchema), 'The job'),
    401: jsonContent(errorBodySchema, 'Not authenticated'),
    ...forbidden,
    404: jsonContent(errorBodySchema, 'NOT_FOUND'),
    ...commonErrorResponses,
  },
});

registry.registerPath({
  method: 'get',
  path: `${ADMIN_PREFIX}/jobs`,
  tags: ['Admin jobs'],
  summary: 'Admin: the jobs of the kinds the caller holds, newest first (paginated)',
  description:
    'A-132. Filter by `kind` and `status`; `sort` is queuedAt (default), startedAt or finishedAt. ' +
    'A `kind` the caller does not hold, or a caller who holds no kind, is 403.',
  security: [{ adminCookie: [] }],
  request: { query: adminJobListQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(z.array(jobStatusSchema)), 'Jobs (paginated)'),
    401: jsonContent(errorBodySchema, 'Not authenticated'),
    ...forbidden,
    ...commonErrorResponses,
  },
});

/* ------------------------------------------------------------------ routes */

adminJobRouter.post(
  '/jobs',
  authenticate('ADMIN'),
  csrfProtection('ADMIN'),
  authRateLimit('admin-jobs', { keyBy: 'principal' }),
  idempotency('admin-job'),
  validate({ body: adminJobCreateSchema }),
  asyncHandler(adminJobController.create),
);

adminJobRouter.get(
  '/jobs',
  authenticate('ADMIN'),
  validate({ query: adminJobListQuerySchema }),
  asyncHandler(adminJobController.list),
);

adminJobRouter.get(
  '/jobs/:id',
  authenticate('ADMIN'),
  validate({ params: idParamSchema }),
  asyncHandler(adminJobController.get),
);
