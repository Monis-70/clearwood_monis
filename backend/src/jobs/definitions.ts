import { env } from '../config/env';
import { deliver, type DeliveryRun } from '../events/outboxDelivery';
import {
  cartExpiryService,
  type CartCleanupOptions,
  type CartCleanupRun,
} from '../modules/cart/cartExpiry.service';
import { pagePublicationService } from '../modules/cms/pagePublication.service';
import { reaperService, type ReapRun } from '../modules/lifecycle/reaper.service';
import { retentionService, type PurgeRun } from '../modules/lifecycle/retention.service';
import { checkoutService } from '../modules/orders/checkout.service';
import { orderFollowUpService, type FollowUpRun } from '../modules/orders/orderFollowUp.service';
import { reconciliationService } from '../modules/orders/reconciliation.service';
import { webhookService, type WebhookRun } from '../modules/orders/webhook.service';
import { refundService } from '../modules/payments/refund/refund.service';
import { listingReconciler } from '../modules/storefront/listingReconciler.service';
import {
  searchIndexerService,
  type SearchReconcileRun,
} from '../modules/storefront/searchIndexer.service';
import { ADMIN_JOB_MAX_TIMEOUT_SECONDS } from '../modules/jobs/adminJobKinds';

import { ADMIN_JOB_LEASE_SECONDS, adminJobRunner, type AdminJobTick } from './adminJobRunner';
import { JOB_CODES } from './codes';
import type { JobDefinition } from './jobRunner';
import { popularityRecomputeJob } from './popularity.job';
import { paymentReconciliationJob } from './reconciliation.job';

export { paymentReconciliationJob, popularityRecomputeJob };

/**
 * A-028 - the jobs the clearwood-worker runs (D6), one MaintenanceTask row each. The same table is
 * in infra/README.md and SYSTEM_DESIGN §1; keep the three together. Intervals are seconds; every
 * run is bounded by its batch and stopped by its timeout, which is shorter than its lease.
 */

/** Refunds and reversals Razorpay never answered, read back (H4, A-034). */
export const refundVerificationJob: JobDefinition<{
  refunds: { checked: number; resolved: number };
  reversals: { checked: number; resolved: number };
}> = {
  code: JOB_CODES.refundVerification,
  description: 'Reads back from Razorpay the refunds and reversals it never answered.',
  intervalSeconds: 120,
  jitterSeconds: 15,
  leaseSeconds: 300,
  timeoutSeconds: 240,
  batchSize: 100,
  run: async (context) => ({
    refunds: await reconciliationService.verifyPendingRefunds({
      limit: context.batchSize,
      keepAlive: context.keepAlive,
    }),
    reversals: await refundService.verifyPendingReversals(new Date(), {
      limit: context.batchSize,
      keepAlive: context.keepAlive,
    }),
  }),
};

/** Checkout sessions past their expiry end (orders are never expired here: A-015). */
export const checkoutSessionExpiryJob: JobDefinition<{ expired: number }> = {
  code: JOB_CODES.checkoutSessionExpiry,
  description: 'Ends checkout sessions past their expiry.',
  intervalSeconds: 300,
  jitterSeconds: 30,
  leaseSeconds: 120,
  timeoutSeconds: 60,
  batchSize: 1_000,
  run: async (context) => ({
    expired: await checkoutService.expireStaleSessions(new Date(), context.batchSize),
  }),
};

/**
 * A-033 - the stored Razorpay events: new ones, FAILED ones whose next attempt is due, and ones
 * whose processor stopped; each on its own lease. The interval bounds how long a confirmation only
 * a webhook brings can wait (webhook.service.ts, "worst-case delay").
 */
export const webhookProcessingJob: JobDefinition<Omit<WebhookRun, 'results'>> = {
  code: JOB_CODES.webhookProcessing,
  description:
    'Processes stored Razorpay events: new ones, failed ones due a retry, and ones whose processor stopped.',
  intervalSeconds: 10,
  jitterSeconds: 5,
  leaseSeconds: 300,
  timeoutSeconds: 240,
  batchSize: 50,
  run: async (context) => {
    const { results: _results, ...counts } = await webhookService.processDue({
      limit: context.batchSize,
      keepAlive: context.keepAlive,
    });
    return counts;
  },
};

/**
 * A-029 - what follows a confirmation (holds, Route transfers, the confirmation email), for every
 * order whose steps are due: confirmed by verify since the last run, or whose steps failed or
 * whose runner died. Each order on its own lease; each step safe to run again.
 */
export const orderFollowUpJob: JobDefinition<FollowUpRun> = {
  code: JOB_CODES.orderFollowUp,
  description:
    'Runs what follows a confirmation: holds become the sale, Route transfers, the confirmation email.',
  intervalSeconds: 15,
  jitterSeconds: 5,
  leaseSeconds: 300,
  timeoutSeconds: 240,
  batchSize: 50,
  run: (context) =>
    orderFollowUpService.runDue({ limit: context.batchSize, keepAlive: context.keepAlive }),
};

/** The listing index and the clock-driven catalog facts (PROJECT_CONTEXT §45, §47). */
export const listingReconcileJob: JobDefinition<{ ran: boolean }> = {
  code: JOB_CODES.listingReconcile,
  description: 'Re-prices the listing index as price windows open and close.',
  intervalSeconds: env.LISTING_RECONCILE_INTERVAL_SECONDS,
  jitterSeconds: 10,
  leaseSeconds: env.LISTING_RECONCILE_LEASE_SECONDS,
  timeoutSeconds: env.LISTING_RECONCILE_LEASE_SECONDS,
  batchSize: 1,
  // It leases its own row ('listing-index') and renews it between batches.
  selfLeased: true,
  run: async () => ({ ran: (await listingReconciler.run()).ran }),
};

/**
 * A-132 (D12) - the admin jobs staff queued (`POST /api/v1/admin/jobs`): a dead worker's job is
 * queued again, then the oldest queued job of a kind with none running is claimed and run, one per
 * tick, on a lease of its own renewed between its batches (`adminJobRunner`).
 */
export const adminJobsJob: JobDefinition<AdminJobTick> = {
  code: JOB_CODES.adminJobs,
  description:
    'Runs the admin jobs staff queued: the search reindex, an import commit, evaluating every collection, the retention purge, the cart clean-up, the renditions backfill, recomputing popularity, reconciling payments.',
  intervalSeconds: 5,
  jitterSeconds: 2,
  // Each AdminJob row's own lease; a run is bounded by its kind's timeout.
  leaseSeconds: ADMIN_JOB_LEASE_SECONDS,
  timeoutSeconds: ADMIN_JOB_MAX_TIMEOUT_SECONDS,
  batchSize: 1,
  selfLeased: true,
  run: (context) => adminJobRunner.tick(context.owner),
};

/**
 * A-129 - the outbox's drain (SYSTEM_DESIGN §3): every outbox event that is due - one no process
 * delivered after its commit (a crash, a deploy), a failed one whose back-off has passed, a
 * worker-only topic, one whose deliverer died holding it - through the one leased delivery path
 * the API's fast path uses too. Each event on its own lease; one that fails OUTBOX_MAX_ATTEMPTS
 * times goes DEAD (logged at error, on the attention queue). The interval bounds how long a
 * worker-only update (a catalogue-wide re-index or re-price) waits.
 */
export const outboxDrainJob: JobDefinition<DeliveryRun> = {
  code: JOB_CODES.outboxDrain,
  description:
    'Delivers due outbox events: the search documents, cache drops, recounts and counters that follow a write.',
  intervalSeconds: 5,
  jitterSeconds: 2,
  leaseSeconds: 120,
  timeoutSeconds: 90,
  batchSize: 100,
  run: (context) =>
    deliver({
      owner: `drain:${context.owner}`,
      limit: context.batchSize,
      includeWorkerOnly: true,
      keepAlive: context.keepAlive,
    }),
};

const PURGE_TIMEOUT_SECONDS = 600;

/**
 * A-114, S8 - operational rows past their retention (SYSTEM_DESIGN §9, src/db/retentionRegister.ts),
 * a bounded batch per statement, every table in turn; one table's failure never stops the others.
 * A-179: closed enquiries past RETENTION_ENQUIRY_MONTHS are anonymised, never deleted. A run stops
 * taking batches a minute before its timeout and leaves the rest for the next hour.
 */
export const retentionPurgeJob: JobDefinition<PurgeRun> = {
  code: JOB_CODES.retentionPurge,
  description:
    'Deletes what is past its retention (tokens, logs, journals, finished jobs, settled outbox events, idle guest wishlists and views), a bounded batch at a time, and removes the person from closed enquiries RETENTION_ENQUIRY_MONTHS after their last change; statutory records are never touched.',
  intervalSeconds: 3_600,
  jitterSeconds: 300,
  leaseSeconds: 900,
  timeoutSeconds: PURGE_TIMEOUT_SECONDS,
  batchSize: 500,
  run: (context) =>
    retentionService.purge({
      batchSize: context.batchSize,
      keepAlive: context.keepAlive,
      stopAt: Date.now() + (PURGE_TIMEOUT_SECONDS - 60) * 1_000,
    }),
};

/**
 * A-114 - work a crash left in progress: imports, reindexes, uploads and notifications silent for
 * REAPER_STALE_MINUTES are failed with a reason staff read, so they can run again; leases whose
 * holder stopped that long ago are cleared. Every move is predicated on "still in progress, still
 * silent", so a live one is never taken.
 */
export const stuckJobReaperJob: JobDefinition<ReapRun> = {
  code: JOB_CODES.stuckJobReaper,
  description:
    'Fails imports, reindexes, uploads and notifications a crash left in progress, with a reason staff can read, and clears job leases whose holder stopped.',
  intervalSeconds: 300,
  jitterSeconds: 30,
  leaseSeconds: 120,
  timeoutSeconds: 60,
  batchSize: 100,
  run: (context) => reaperService.run({ limit: context.batchSize, keepAlive: context.keepAlive }),
};

const CART_CLEANUP_TIMEOUT_SECONDS = 300;

/** What the admin's run of the clean-up may ask for (the scheduled run asks for nothing). */
export type CartCleanupJobInput = Pick<
  CartCleanupOptions,
  'dryRun' | 'abandonAfterHours' | 'expireGuestAfterDays' | 'stopAt'
>;

/**
 * E3 (A-028's cart part, A-051, A-116) - the cart clean-up (src/modules/cart/cartExpiry.service.ts):
 * carts with lines idle past CART_ABANDON_AFTER_HOURS are marked ABANDONED and stay their owners',
 * guests' carts no browser can open any more are marked EXPIRED, and (S8) carts no one can open any
 * more are deleted RETENTION_ANALYTICS_DAYS after their last change, converted ones after their
 * conversion (A-254); in cursor pages of the batch,
 * each cart in its own transaction. A run stops taking pages half a minute before its timeout and
 * leaves the rest for the next hour. The admin's run (`POST /admin/carts/cleanup`, the job form's
 * `carts.cleanup`) takes the same lease: while one runs, the other is refused. A dry run holds the
 * lease too, as a preview (`runJob`), and leaves the schedule and the metric alone.
 */
export const cartCleanupJob: JobDefinition<CartCleanupRun, CartCleanupJobInput> = {
  code: JOB_CODES.cartCleanup,
  description:
    "Marks carts idle past CART_ABANDON_AFTER_HOURS abandoned - their owners keep them - expires guests' carts no browser can open any more, and deletes the carts no one can open past their retention.",
  intervalSeconds: 3_600,
  jitterSeconds: 300,
  leaseSeconds: 600,
  timeoutSeconds: CART_CLEANUP_TIMEOUT_SECONDS,
  batchSize: 500,
  run: (context, input) =>
    cartExpiryService.cleanup({
      ...input,
      batchSize: context.batchSize,
      keepAlive: context.keepAlive,
      stopAt: Math.min(
        input?.stopAt ?? Number.POSITIVE_INFINITY,
        Date.now() + (CART_CLEANUP_TIMEOUT_SECONDS - 30) * 1_000,
      ),
    }),
};

/**
 * D3 (A-052) - a page the previous release published, scheduled or unpublished without a revision
 * pointer is served from its rows until it is settled; this settles up to a batch of them per run
 * (`npm run cms:snapshot-live` settles every one at once), so nothing has to be run by hand after
 * a deploy. Its work is its first run, within the jitter of the worker's start; from then on a run
 * is one indexed read that finds nothing, logged at debug. Hourly takes up anything the previous
 * release published during a slow reload, after that first run.
 */
export const cmsSnapshotLiveJob: JobDefinition<{
  visited: number;
  live: number;
  scheduled: number;
  cleared: number;
  failed: number;
}> = {
  code: JOB_CODES.cmsSnapshotLive,
  description:
    'Gives each page the previous release published, scheduled or unpublished its live revision from its rows; idle once every page has one.',
  intervalSeconds: 3_600,
  jitterSeconds: 120,
  leaseSeconds: 120,
  timeoutSeconds: 90,
  batchSize: 100,
  run: (context) =>
    pagePublicationService.snapshotLegacyPages({
      batchSize: context.batchSize,
      maxBatches: 1,
      keepAlive: context.keepAlive,
    }),
};

const SEARCH_RECONCILE_TIMEOUT_SECONDS = 600;

/**
 * A-054 - the search index against what is findable, entity type by entity type: an entity that
 * qualifies but has no document is indexed, a document whose entity no longer qualifies is removed
 * (never one written after that was read), at most 1,000 of each kind per type and run; past that,
 * and in the last minute of its time, a run only counts. What it found is its result. Drift means a
 * write's search document was lost on the way (A-129), so a run that finds some logs at warn.
 */
export const searchReconcileJob: JobDefinition<SearchReconcileRun> = {
  code: JOB_CODES.searchReconcile,
  description:
    'Indexes what should be findable but has no search entry, and removes the entries of what no longer is, entity type by entity type, a bounded number a run.',
  intervalSeconds: 86_400,
  jitterSeconds: 600,
  leaseSeconds: 900,
  timeoutSeconds: SEARCH_RECONCILE_TIMEOUT_SECONDS,
  batchSize: 500,
  run: (context) =>
    searchIndexerService.reconcile({
      batchSize: context.batchSize,
      keepAlive: context.keepAlive,
      stopAt: Date.now() + (SEARCH_RECONCILE_TIMEOUT_SECONDS - 60) * 1_000,
    }),
};

/** Every job the runner offers; a listing interval of 0 switches that one off. */
export function scheduledJobs(): JobDefinition<unknown, never>[] {
  const jobs: JobDefinition<unknown, never>[] = [
    webhookProcessingJob as JobDefinition<unknown, never>,
    orderFollowUpJob as JobDefinition<unknown, never>,
    outboxDrainJob as JobDefinition<unknown, never>,
    paymentReconciliationJob as JobDefinition<unknown, never>,
    refundVerificationJob as JobDefinition<unknown, never>,
    checkoutSessionExpiryJob as JobDefinition<unknown, never>,
    adminJobsJob as JobDefinition<unknown, never>,
    retentionPurgeJob as JobDefinition<unknown, never>,
    stuckJobReaperJob as JobDefinition<unknown, never>,
    cartCleanupJob as JobDefinition<unknown, never>,
    popularityRecomputeJob as JobDefinition<unknown, never>,
    cmsSnapshotLiveJob as JobDefinition<unknown, never>,
    searchReconcileJob as JobDefinition<unknown, never>,
  ];
  if (env.LISTING_RECONCILE_INTERVAL_SECONDS > 0) {
    jobs.push(listingReconcileJob as JobDefinition<unknown, never>);
  }
  return jobs;
}
