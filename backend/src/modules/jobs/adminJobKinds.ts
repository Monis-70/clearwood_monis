import type { Prisma } from '@prisma/client';
import type { z } from 'zod';

import type { AuditSeverity, JobKind, Permission } from '@shared/enums';
import {
  cartCleanupJobOptionsSchema,
  evaluateAllJobOptionsSchema,
  importCommitJobOptionsSchema,
  mediaRenditionsBackfillJobOptionsSchema,
  ordersReconcileJobOptionsSchema,
  popularityRecomputeJobOptionsSchema,
  retentionPurgeJobOptionsSchema,
  searchReindexJobOptionsSchema,
} from '@shared/schemas/jobs';
import type { JobErrorDto } from '@shared/types/jobs';
import type { CollectionEvaluationDto } from '@shared/types/storefront';

import { PROCESS_OWNER, runJob, runJobWhenFree } from '../../jobs/jobRunner';
import { popularityRecomputeJob } from '../../jobs/popularity.job';
import { paymentReconciliationJob } from '../../jobs/reconciliation.job';
import type { AuthContext } from '../../types/express';
import { AppError } from '../../utils/AppError';
import { rbacService } from '../auth/rbac.service';
import { assertCleanupThresholds, cartCleanupRunning } from '../cart/cartExpiry.service';
import { importService, mayImportAnything } from '../catalog-admin/import-export/import.service';
import { collectionRulesService } from '../storefront/collectionRules.service';
import { searchAdminService } from '../storefront/searchAdmin.service';

/**
 * A-132 (lead decision D12) - the kinds of long admin work the job runner does instead of a
 * request. Each kind names the permission of the route it replaces, its options (validated again
 * when it runs), the longest a run may take (S7), and how to run it: in batches, calling
 * `keepAlive` between them (which renews the job's lease and stops a run past its time) and
 * `progress` as it goes. One item's failure never fails its batch; a run that ended with items
 * refused reports a `failure` beside its result.
 */

/** What a running kind may do. */
export interface AdminJobContext {
  readonly jobId: string;
  /** 1 on the first run; more when a dead worker's job is run again. */
  readonly attempt: number;
  /**
   * The resume point the job's previous attempt last stored with its progress (its worker died),
   * or null: a kind that can carry on from it does, instead of starting over.
   */
  readonly resumeFrom: unknown;
  /**
   * Between batches: renews the job's lease when due; throws JobLeaseLostError (the job was taken
   * from this runner) or JobTimeoutError (past the kind's time) - the run must let both through.
   */
  keepAlive(): Promise<void>;
  /** Before a final write: proves the lease is still held now (throws JobLeaseLostError if not). */
  assertLease(): Promise<void>;
  /**
   * How far the run is; stored at most once a second, and at the end. `resume`: where a later
   * attempt may carry on from, stored with it and never answered (only `processed` and `total`
   * are the job's progress).
   */
  progress(processed: number, total: number | null, resume?: unknown): Promise<void>;
}

export interface AdminJobOutcome {
  result: unknown;
  /** The run reached its end, but not everything succeeded: the job is FAILED with this. */
  failure?: JobErrorDto;
}

export interface AdminJobKindDefinition<TOptions extends Record<string, unknown>> {
  kind: JobKind;
  options: z.ZodType<TOptions, z.ZodTypeDef, unknown>;
  /** The permissions of the route this kind replaces: holding them shows its jobs. */
  required: readonly Permission[];
  /** Whether `auth` may see and request jobs of this kind (default: holds every `required`). */
  visibleTo?(auth: AuthContext): boolean;
  /** Checks the options need (the record exists, can run, needs a further permission). */
  authorise?(auth: AuthContext, options: TOptions): Promise<void>;
  /** The audit row of a request for this kind. */
  auditSeverity: AuditSeverity;
  /** S7 - the longest one run may take; past it the run stops at its next `keepAlive`. */
  timeoutSeconds: number;
  /** Rows that belong to the job, written in the transaction that queues it. */
  prepare?(
    tx: Prisma.TransactionClient,
    jobId: string,
    options: TOptions,
    requestedById: string | null,
  ): Promise<void>;
  run(context: AdminJobContext, options: TOptions): Promise<AdminJobOutcome>;
  /** The job was given up (its workers died on every attempt): settle the kind's own records. */
  abandoned?(jobId: string, options: TOptions): Promise<void>;
}

export type AnyAdminJobKind = AdminJobKindDefinition<Record<string, unknown>>;

function define<TOptions extends Record<string, unknown>>(
  definition: AdminJobKindDefinition<TOptions>,
): AnyAdminJobKind {
  return definition as unknown as AnyAdminJobKind;
}

/** The error a failed item is reported with: its own code when it has one. */
function itemError(error: unknown): JobErrorDto {
  return error instanceof AppError
    ? { code: error.code, message: error.message }
    : { code: 'INTERNAL_SERVER_ERROR', message: 'Something went wrong' };
}

/**
 * `POST /api/v1/admin/search/reindex`, as a job - that route now queues this kind too. Its
 * SearchIndexJob row shares the job's id.
 */
const searchReindex = define({
  kind: 'search.reindex',
  options: searchReindexJobOptionsSchema,
  required: ['catalog.product.update'],
  auditSeverity: 'NOTICE',
  timeoutSeconds: 1_800,
  prepare: (tx, jobId, options, requestedById) =>
    searchAdminService.pendingRow(tx, jobId, options, requestedById).then(() => undefined),
  run: (context, options) => searchAdminService.runReindex(context, options),
  abandoned: (jobId) => searchAdminService.abandonReindex(jobId),
});

/**
 * `POST /api/v1/admin/catalog/import/jobs/{id}/commit`, as a job: an import that passed validation
 * is committed from the file it validated, which was kept, so nothing is attached again. Visible to
 * anyone who may import some entity; queuing it needs that import's own permissions, as the
 * synchronous commit does. Rows refused end it FAILED, with the import job (and its row errors) as
 * the result.
 */
const importCommit = define({
  kind: 'catalog.import.commit',
  options: importCommitJobOptionsSchema,
  required: ['catalog.product.import'],
  visibleTo: (auth) => mayImportAnything(auth.permissions),
  authorise: (auth, options) =>
    importService.assertCommittable(options.importJobId, auth.permissions),
  auditSeverity: 'CRITICAL',
  timeoutSeconds: 1_800,
  async run(context, options): Promise<AdminJobOutcome> {
    const imported = await importService.commitKept(options.importJobId, context);
    if (imported.status === 'COMPLETED') return { result: imported };
    return {
      result: imported,
      failure: {
        code: 'IMPORT_ROWS_FAILED',
        message: `${imported.errorRows} of ${imported.totalRows} rows were not imported; the result lists each with its reason.`,
      },
    };
  },
  abandoned: (_jobId, options) => importService.failImporting(options.importJobId),
});

/** `POST /api/v1/admin/collections/evaluate-all`, as a job. */
const evaluateAllCollections = define({
  kind: 'collections.evaluate-all',
  options: evaluateAllJobOptionsSchema,
  required: ['catalog.collection.update'],
  auditSeverity: 'NOTICE',
  timeoutSeconds: 900,
  async run(context): Promise<AdminJobOutcome> {
    const failed: ({ collectionId: string } & JobErrorDto)[] = [];
    const evaluated: CollectionEvaluationDto[] = await collectionRulesService.evaluateAll({
      keepAlive: context.keepAlive,
      progress: context.progress,
      failed: (collectionId, error) => failed.push({ collectionId, ...itemError(error) }),
    });

    const result = { evaluated, failed };
    if (failed.length === 0) return { result };
    return {
      result,
      failure: {
        code: 'COLLECTIONS_NOT_EVALUATED',
        message: `${failed.length} of ${failed.length + evaluated.length} automatic collections could not be evaluated; the result names them.`,
      },
    };
  },
});

/**
 * A-114 - the retention purge, now: what the hourly `retention-purge` job does (every operational
 * row and kept import file past its retention; A-179: closed enquiries past theirs anonymised),
 * under that job's own lease, so it never runs beside the hourly run; system maintenance, so
 * `system.setting.update`. Tables that could not be purged end it FAILED, with the run as its
 * result.
 */
const retentionPurge = define({
  kind: 'retention.purge',
  options: retentionPurgeJobOptionsSchema,
  required: ['system.setting.update'],
  auditSeverity: 'WARNING',
  // Longer than the purge's own timeout (600 s): the purge stops itself first.
  timeoutSeconds: 900,
  async run(context): Promise<AdminJobOutcome> {
    // Loaded when it runs: src/jobs/definitions.ts reads this module's kinds as it loads.
    const { retentionPurgeJob } = await import('../../jobs/definitions');
    const run = await runJob(retentionPurgeJob, {
      owner: `admin-job:${context.jobId}`,
      force: true,
      keepAlive: context.keepAlive,
    });
    if (!run.ran || !run.result) {
      return {
        result: null,
        failure: {
          code: 'RETENTION_PURGE_RUNNING',
          message:
            'The hourly retention purge is running right now and doing this work. There is nothing more to start.',
        },
      };
    }

    const failed = Object.keys(run.result.failed);
    if (failed.length === 0) return { result: run.result };
    const tables =
      Object.keys(run.result.tables).length + Object.keys(run.result.anonymised).length;
    return {
      result: run.result,
      failure: {
        code: 'RETENTION_PURGE_INCOMPLETE',
        message: `${failed.length} of ${tables} tables could not be purged; the result names them. The hourly purge tries them again.`,
      },
    };
  },
});

/**
 * E3 (A-172) - `POST /api/v1/admin/carts/cleanup` (deprecated), as a job: what the hourly
 * `cart-cleanup` job does, under that job's own lease, so it never runs beside the hourly run (a
 * dry run takes it as a preview: the schedule and metric stay the last real run's); `dryRun`
 * answers the counts and changes nothing. The route's permission, and its thresholds' floors at
 * request time and again at run time. Carts that could not be changed end it FAILED, with the run
 * as its result.
 */
const cartsCleanup = define({
  kind: 'carts.cleanup',
  options: cartCleanupJobOptionsSchema,
  required: ['order.customer.update'],
  authorise(_auth, options) {
    assertCleanupThresholds(options);
    return Promise.resolve();
  },
  auditSeverity: 'NOTICE',
  // Longer than the clean-up's own timeout (300 s): the run stops itself first.
  timeoutSeconds: 600,
  async run(context, options): Promise<AdminJobOutcome> {
    assertCleanupThresholds(options);
    // Loaded when it runs: src/jobs/definitions.ts reads this module's kinds as it loads.
    const { cartCleanupJob } = await import('../../jobs/definitions');
    const run = await runJob(cartCleanupJob, {
      owner: `admin-job:${context.jobId}`,
      force: true,
      preview: options.dryRun,
      keepAlive: context.keepAlive,
      input: {
        dryRun: options.dryRun,
        ...(options.abandonAfterHours === undefined
          ? {}
          : { abandonAfterHours: options.abandonAfterHours }),
        ...(options.expireGuestAfterDays === undefined
          ? {}
          : { expireGuestAfterDays: options.expireGuestAfterDays }),
      },
    });
    if (!run.ran || !run.result) {
      const running = cartCleanupRunning();
      return { result: null, failure: { code: running.code, message: running.message } };
    }

    if (run.result.failed === 0) return { result: run.result };
    return {
      result: run.result,
      failure: {
        code: 'CART_CLEANUP_INCOMPLETE',
        message: `${run.result.failed} carts could not be changed; the hourly clean-up tries them again.`,
      },
    };
  },
});

/**
 * D9 (BC-46) - gives images uploaded before the FULL_BLEED and MOBILE_LARGE renditions existed the
 * ones they lack, from each stored original (src/modules/media/renditionBackfill.service.ts).
 * `dryRun` (the default) writes nothing and reports what a real run would write; media staff
 * (`media.asset.update`, the reprocess route's permission). It stops itself 150 s before its time
 * so it can report how far it got; running it again carries on.
 */
const mediaRenditionsBackfill: AnyAdminJobKind = define({
  kind: 'media.renditions.backfill',
  options: mediaRenditionsBackfillJobOptionsSchema,
  required: ['media.asset.update'],
  auditSeverity: 'NOTICE',
  timeoutSeconds: 1_800,
  async run(context, options): Promise<AdminJobOutcome> {
    // Loaded when it runs, like the other heavy services a kind reaches.
    const { renditionBackfillService } = await import('../media/renditionBackfill.service');
    const result = await renditionBackfillService.run(context, {
      dryRun: options.dryRun,
      budgetMs: Math.max(0, mediaRenditionsBackfill.timeoutSeconds - 150) * 1_000,
    });

    if (!result.complete) {
      return {
        result,
        failure: {
          code: 'MEDIA_RENDITIONS_INCOMPLETE',
          message: `This run stopped after ${result.scanned} images to stay within its time. Run it again: the images already done are skipped.`,
        },
      };
    }
    if (result.failedCount > 0) {
      return {
        result,
        failure: {
          code: 'MEDIA_RENDITIONS_FAILED',
          message: `${result.failedCount} images could not be given their new sizes; the result names them. Reprocess each one or replace its file, then run this again.`,
        },
      };
    }
    return { result };
  },
});

/**
 * A-187 - `POST /api/v1/admin/search/popularity/recompute`, as a job: the daily
 * `popularity-recompute` job run now, under that job's own lease - while the worker's run holds it
 * this waits, then runs. Its result is the route's answer, `{ updated }`.
 */
const popularityRecompute = define({
  kind: 'popularity.recompute',
  options: popularityRecomputeJobOptionsSchema,
  required: ['catalog.product.update'],
  auditSeverity: 'NOTICE',
  // A worker's run to wait out, then this one: each at most the job's own timeout.
  timeoutSeconds: popularityRecomputeJob.timeoutSeconds * 2 + 60,
  async run(context): Promise<AdminJobOutcome> {
    const result = await runJobWhenFree(popularityRecomputeJob, {
      owner: `admin-job:${context.jobId}@${PROCESS_OWNER}`,
      keepAlive: context.keepAlive,
    });
    return { result };
  },
});

/**
 * A-191 - `POST /api/v1/admin/orders/reconcile`, as a job: the payment-reconciliation run, now,
 * under that job's own lease - while the worker's scheduled run holds it this waits, then runs -
 * within the job's batch (`limit` cuts it further). Its result is the route's answer, the
 * `ReconciliationReportDto`. Run in a request, a backlog read Razorpay past the request deadline.
 */
const ordersReconcile = define({
  kind: 'orders.reconcile',
  options: ordersReconcileJobOptionsSchema,
  required: ['order.order.update'],
  auditSeverity: 'NOTICE',
  timeoutSeconds: paymentReconciliationJob.timeoutSeconds * 2 + 60,
  async run(context, options): Promise<AdminJobOutcome> {
    const result = await runJobWhenFree(
      paymentReconciliationJob,
      { owner: `admin-job:${context.jobId}@${PROCESS_OWNER}`, keepAlive: context.keepAlive },
      {
        input:
          options.olderThanMinutes === undefined
            ? {}
            : { olderThanMinutes: options.olderThanMinutes },
        ...(options.limit === undefined ? {} : { batchSize: options.limit }),
      },
    );
    return { result };
  },
});

const KINDS: Record<JobKind, AnyAdminJobKind> = {
  'search.reindex': searchReindex,
  'catalog.import.commit': importCommit,
  'collections.evaluate-all': evaluateAllCollections,
  'retention.purge': retentionPurge,
  'carts.cleanup': cartsCleanup,
  'media.renditions.backfill': mediaRenditionsBackfill,
  'popularity.recompute': popularityRecompute,
  'orders.reconcile': ordersReconcile,
};

/** The definition of `kind`, or null for a kind this release does not know. */
export function adminJobKind(kind: string): AnyAdminJobKind | null {
  return Object.prototype.hasOwnProperty.call(KINDS, kind) ? KINDS[kind as JobKind] : null;
}

/** Whether `auth` may see and request jobs of `definition`'s kind. */
export function mayRunKind(definition: AnyAdminJobKind, auth: AuthContext): boolean {
  return definition.visibleTo
    ? definition.visibleTo(auth)
    : definition.required.every((permission) => rbacService.can(auth, permission));
}

/** Every kind `auth` may see. */
export function kindsVisibleTo(auth: AuthContext): JobKind[] {
  return (Object.keys(KINDS) as JobKind[]).filter((kind) => mayRunKind(KINDS[kind], auth));
}

/** What a caller holding no kind at all is told it needs: any one kind's permissions. */
export function anyKindRequires(): Permission[] {
  return [...new Set(Object.values(KINDS).flatMap((definition) => definition.required))];
}

/** The longest any kind may run: the job runner's own timeout. */
export const ADMIN_JOB_MAX_TIMEOUT_SECONDS = Math.max(
  ...Object.values(KINDS).map((definition) => definition.timeoutSeconds),
);
