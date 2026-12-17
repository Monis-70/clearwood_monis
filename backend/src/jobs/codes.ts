/**
 * A-028 - every scheduled job's MaintenanceTask name. Stable: a code is never renamed or reused,
 * because the row holds the job's lease, schedule and metric. The seed creates one row per code
 * (create-only) and `definitions.ts` runs them.
 */
export const JOB_CODES = {
  paymentReconciliation: 'payment-reconciliation',
  refundVerification: 'refund-verification',
  checkoutSessionExpiry: 'checkout-session-expiry',
  webhookProcessing: 'webhook-processing',
  orderFollowUp: 'order-follow-up',
  /** The listing reconciler leases this row itself ('listing-index'); the runner schedules it. */
  listingReconcile: 'listing-index',
  /**
   * A-132 - the admin jobs staff queue; each AdminJob row carries its own lease, and this row the
   * runner's metric.
   */
  adminJobs: 'admin-jobs',
  /** A-129 - the outbox's drain: every due outbox event, worker-only topics and retries included. */
  outboxDrain: 'outbox-drain',
  /** A-114 - operational rows past their retention (SYSTEM_DESIGN §9). */
  retentionPurge: 'retention-purge',
  /** A-114 - work a crash left in progress (imports, reindexes, uploads) and stale job leases. */
  stuckJobReaper: 'stuck-job-reaper',
  /**
   * E3 (A-051, A-116) - idle carts marked ABANDONED (their owners keep them), guests' carts no
   * browser can open marked EXPIRED, and (S8) carts no one can open deleted past their retention.
   */
  cartCleanup: 'cart-cleanup',
  /** A-187 - the storefront's popularity scores, daily; the admin's click runs under its lease. */
  popularityRecompute: 'popularity-recompute',
  /**
   * D3 (A-052) - gives each page the previous release published, scheduled or unpublished its
   * live revision from its rows; idle once every page has one.
   */
  cmsSnapshotLive: 'cms-snapshot-live',
  /**
   * A-054 - the search index against what is findable, per entity type: a document missing for an
   * entity that qualifies is written, one left for an entity that no longer does is removed.
   */
  searchReconcile: 'search-reconcile',
} as const;

export type JobCode = (typeof JOB_CODES)[keyof typeof JOB_CODES];
