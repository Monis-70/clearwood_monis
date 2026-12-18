/**
 * S8 - every table has a retention (SYSTEM_DESIGN §9, A-114).
 *
 * One entry per Prisma model: what kind of data it holds, how long a row is kept, and what enforces
 * that. `tests/retention-register.test.ts` reads `schema.prisma` and fails on a model with no entry
 * here (a new table is decided, never defaulted), on an entry whose model is gone, on an
 * operational table no scheduled job looks after, and on a purge the register does not promise.
 *
 * - STATUTORY: an order and everything that hangs off it, money, stock and the audit trail. At least
 *   eight years (CGST Act s.36: 72 months after the annual return for the year); never deleted.
 * - CONFIGURATION: configuration and the catalogue. Kept until an admin deletes it; a soft-deleted
 *   row stays (D6).
 * - CUSTOMER: a person's own data. Kept until they delete it or close the account (BC-29: the
 *   account is anonymised, never deleted, because its orders are statutory).
 * - DERIVED: rebuilt from other tables; goes with its source.
 * - OPERATIONAL: what the system writes to run - tokens, logs, journals, jobs. Purged by age.
 */

export const RETENTION_CLASSES = [
  'STATUTORY',
  'CONFIGURATION',
  'CUSTOMER',
  'DERIVED',
  'OPERATIONAL',
] as const;
export type RetentionClass = (typeof RETENTION_CLASSES)[number];

export interface RetentionEntry {
  model: string;
  class: RetentionClass;
  /** How long a row is kept, in the words SYSTEM_DESIGN §9 repeats. */
  retention: string;
  /** What enforces it, in words. */
  enforcedBy: string;
  /** The scheduled jobs (src/jobs/codes.ts) that enforce it; empty when no job does. */
  jobs: readonly string[];
}

/** The `retention-purge` job's code (JOB_CODES.retentionPurge), as `jobs` names it. */
export const PURGE_JOB = 'retention-purge';
/** The `stuck-job-reaper` job's code (JOB_CODES.stuckJobReaper). */
export const REAPER_JOB = 'stuck-job-reaper';
/** The `cart-cleanup` job's code (JOB_CODES.cartCleanup, E3). */
export const CART_CLEANUP_JOB = 'cart-cleanup';

const STATUTORY_KEPT =
  'at least 8 years (CGST Act s.36: 72 months after the annual return); never deleted';
const KEPT = 'nothing deletes it';

const statutory = (model: string, retention = STATUTORY_KEPT): RetentionEntry => ({
  model,
  class: 'STATUTORY',
  retention,
  enforcedBy: KEPT,
  jobs: [],
});

const configuration = (
  model: string,
  retention = 'kept until an admin deletes it',
): RetentionEntry => ({ model, class: 'CONFIGURATION', retention, enforcedBy: KEPT, jobs: [] });

const catalogue = (model: string): RetentionEntry =>
  configuration(model, 'kept until an admin deletes it; a soft-deleted row stays');

const follows = (
  model: string,
  owner: string,
  rowClass: RetentionClass = 'CONFIGURATION',
): RetentionEntry => ({
  model,
  class: rowClass,
  retention: `goes with its ${owner}`,
  enforcedBy: `its ${owner} (cascade)`,
  jobs: [],
});

const purged = (model: string, retention: string, reaped = false): RetentionEntry => ({
  model,
  class: 'OPERATIONAL',
  retention: reaped
    ? `${retention}; one a crash left in progress, and no admin job holds, is failed after REAPER_STALE_MINUTES (30) without progress`
    : retention,
  enforcedBy: reaped ? `the ${PURGE_JOB} and ${REAPER_JOB} jobs` : `the ${PURGE_JOB} job`,
  jobs: reaped ? [PURGE_JOB, REAPER_JOB] : [PURGE_JOB],
});

export const RETENTION_REGISTER: readonly RetentionEntry[] = [
  // --- configuration and the catalogue ---
  configuration('AppSetting', 'kept; an admin changes the value'),
  configuration('TaxClass'),
  catalogue('Brand'),
  {
    model: 'Media',
    class: 'CONFIGURATION',
    retention:
      'kept until an admin deletes it; a soft-deleted row stays; an upload a crash left PROCESSING is failed after REAPER_STALE_MINUTES (30) without progress',
    enforcedBy: `${KEPT}; the ${REAPER_JOB} job fails a stuck upload`,
    jobs: [REAPER_JOB],
  },
  catalogue('MediaFolder'),
  follows('MediaUsage', 'media'),
  follows('MediaVariant', 'media'),
  catalogue('Category'),
  configuration('AttributeGroup'),
  catalogue('Attribute'),
  catalogue('AttributeValue'),
  follows('CategoryAttribute', 'category'),
  catalogue('Product'),
  follows('ProductCategory', 'product'),
  follows('ProductAttributeValue', 'product'),
  catalogue('ProductVariant'),
  follows('VariantAttributeValue', 'variant'),
  follows('ProductMedia', 'product'),
  catalogue('PriceAdjustment'),
  catalogue('Collection'),
  follows('CollectionProduct', 'collection'),
  configuration('SlugRedirect', 'kept, so an old link keeps working; an admin may delete it'),
  follows('ProductRelation', 'product'),
  configuration('CustomerGroup'),
  {
    model: 'CustomerGroupMember',
    class: 'CONFIGURATION',
    retention: 'kept while the customer is in the group; deleted when the account is closed',
    enforcedBy: 'an admin removing the member; account closure (A-232)',
    jobs: [],
  },
  configuration('PriceList'),
  follows('PriceListItem', 'price list'),
  configuration('TierPrice'),
  catalogue('Coupon'),
  configuration('DiscountRule'),
  configuration('ShippingZone'),
  follows('ShippingPincode', 'zone'),
  follows('ShippingPincodeRange', 'zone'),
  follows('ShippingRate', 'zone'),
  configuration('NavigationMenu'),
  follows('NavigationItem', 'menu'),
  configuration(
    'AdminUser',
    'kept: a staff account is disabled, never deleted (the audit log names it)',
  ),
  configuration('Role'),
  configuration('Permission', 'seeded; kept'),
  follows('RolePermission', 'role'),
  configuration('AdminUserRole', 'kept while the staff member holds the role'),
  configuration('SearchSynonym'),
  configuration('SplitAccount', 'kept: payouts and their transfers name it'),
  configuration('SplitRule'),
  configuration('ShippingProvider'),
  follows('ShippingProviderConfig', 'provider'),
  configuration('PickupLocation'),
  configuration('NotificationTemplate'),
  catalogue('Page'),
  follows('PageBlock', 'page'),
  configuration(
    'PageRevision',
    'the newest CMS_MAX_REVISIONS (30) of each page, and always its live and its scheduled revision',
  ),
  catalogue('Banner'),
  catalogue('FaqCategory'),
  catalogue('Faq'),
  catalogue('HelpCategory'),
  catalogue('HelpArticle'),
  catalogue('Testimonial'),
  catalogue('StoreLocation'),
  catalogue('AnnouncementBar'),
  {
    model: 'MaintenanceTask',
    class: 'CONFIGURATION',
    retention:
      'one row per scheduled job, seeded, and one guard row per materialised-path tree (A-278) and per link table whose writes queue (A-099), made on its first write; kept while the job, tree or table exists; a lease that expired REAPER_STALE_MINUTES (30) ago is cleared',
    enforcedBy: `${KEPT}; the ${REAPER_JOB} job clears a lease its holder left behind`,
    jobs: [REAPER_JOB],
  },

  // --- derived: rebuilt from other tables ---
  {
    model: 'SearchDocument',
    class: 'DERIVED',
    retention: 'rebuilt from the catalogue and the CMS; a document whose source is gone is pruned',
    enforcedBy: 'the search indexer',
    jobs: [],
  },
  follows('ProductStat', 'product', 'DERIVED'),
  follows('ProductListingIndex', 'product', 'DERIVED'),
  follows('ProductListingAttribute', 'product', 'DERIVED'),

  // --- a person's own data ---
  {
    model: 'Customer',
    class: 'CUSTOMER',
    retention: 'kept until the account is closed, then anonymised (BC-29); never deleted',
    enforcedBy: 'account closure (BC-29)',
    jobs: [],
  },
  {
    model: 'Address',
    class: 'CUSTOMER',
    retention: 'kept until the customer deletes it (soft); deleted when the account is closed',
    enforcedBy: 'account closure (BC-29)',
    jobs: [],
  },
  {
    model: 'Wishlist',
    class: 'CUSTOMER',
    retention:
      "a customer's: kept until they delete it; deleted when the account is closed. A guest's (no customer), deleted, shared or neither: CART_GUEST_TTL_DAYS (30) and a day after its guest session last stored anything (a cart, a list, an item, a product viewed), when no browser has a cookie that reads it; reading a shared list by its link does not keep it",
    enforcedBy: `account closure (BC-29); the ${PURGE_JOB} job for a guest's`,
    jobs: [PURGE_JOB],
  },
  follows('WishlistItem', 'wishlist', 'CUSTOMER'),
  {
    model: 'RecentlyViewed',
    class: 'CUSTOMER',
    retention:
      "the newest RECENTLY_VIEWED_MAX (24) per shopper; a customer's are deleted when the account is closed; a guest's (no customer): CART_GUEST_TTL_DAYS (30) and a day after its guest session last stored anything, when no browser has a cookie that reads them",
    enforcedBy: `account closure (BC-29); the ${PURGE_JOB} job for a guest's`,
    jobs: [PURGE_JOB],
  },
  {
    model: 'Cart',
    class: 'CUSTOMER',
    retention:
      "a customer's: kept while the account is open - idle, it is marked ABANDONED and stays theirs (A-051) - and unlinked when the account is closed. A guest's: while their browser can open it, then EXPIRED (CART_GUEST_TTL_DAYS (30) and a day after its guest session last stored anything). A cart no one can open any more - EXPIRED, MERGED into an account at sign-in, or unlinked from a closed account - is deleted with its lines and events RETENTION_ANALYTICS_DAYS (180) after its last change, never inside the guest window; a CONVERTED cart, a guest's or a customer's, the same RETENTION_ANALYTICS_DAYS (180) after its conversion: its order is the record (A-254)",
    enforcedBy: `the ${CART_CLEANUP_JOB} job (E3); account closure (BC-29) unlinks a customer's`,
    jobs: [CART_CLEANUP_JOB],
  },
  follows('CartItem', 'cart', 'CUSTOMER'),
  {
    model: 'Enquiry',
    class: 'CUSTOMER',
    retention:
      'kept until an admin deletes it (soft); the person is removed from it (anonymised, never deleted: the form, product, status and dates stay for counts) when their account closes, if it is closed by then, or else as it closes; and RETENTION_ENQUIRY_MONTHS (24) months after its last change once closed (CLOSED or SPAM)',
    enforcedBy: `account closure (BC-29, A-179), the close of an enquiry of a closed account, and the ${PURGE_JOB} job (it anonymises, never deletes)`,
    jobs: [PURGE_JOB],
  },

  // --- statutory: orders, money, stock, the audit trail ---
  statutory('AuditLog', '8 years (it records changes to money and statutory records)'),
  statutory('InventoryLedger'),
  statutory('CouponRedemption'),
  statutory('DiscountRuleRedemption'),
  statutory('OrderSequence', 'one row per numbering series, kept (order numbers have no gaps)'),
  statutory('Order'),
  statutory('OrderItem'),
  statutory('OrderAddress'),
  statutory('OrderStatusHistory'),
  statutory('OrderNote'),
  statutory('Payment'),
  statutory('SplitAllocation'),
  statutory('PaymentTransfer'),
  statutory('Refund'),
  statutory('RefundItem'),
  statutory('TransferReversal'),
  statutory('Settlement'),
  statutory('SettlementEntry'),
  statutory('StockReservation'),
  statutory('Shipment'),
  statutory('ShipmentItem'),
  statutory('ShipmentEvent'),
  statutory('NdrRecord'),
  statutory('ReturnRequest'),
  statutory('ReturnItem'),
  statutory('DocumentSequence', 'one row per document series, kept (numbers have no gaps)'),
  statutory('OrderDocument'),

  // --- operational: purged by age ---
  purged('IdempotencyKey', 'IDEMPOTENCY_TTL_HOURS (24) hours after creation: once it expires'),
  purged(
    'RefreshToken',
    'RETENTION_TOKEN_DAYS (30) days after it expires; a session still alive keeps its sign-in row',
  ),
  purged('OtpChallenge', 'RETENTION_TOKEN_DAYS (30) days after it expires'),
  purged(
    'OtpSendGuard',
    'a day (OTP_SEND_GUARD_KEEP_MS) after a one-time code send last locked it: a lock row that holds nothing (A-020, S3)',
  ),
  purged('VerificationToken', 'RETENTION_TOKEN_DAYS (30) days after it expires'),
  purged('LoginAttempt', 'RETENTION_LOGIN_ATTEMPT_DAYS (90) days'),
  purged(
    'SignInThrottle',
    "LOGIN_THROTTLE_DECAY_HOURS (24) hours after its last attempt (LOGIN_ALARM_WINDOW_MINUTES if that is longer), never while its cooldown runs: a client's row, an unknown identifier's and an account's alarm alike, so an alarm stays its 24 hours on the attention queue; a success, a new password or a super admin's clear deletes rows at once (A-020)",
  ),
  purged(
    'SearchQueryLog',
    "RETENTION_ANALYTICS_DAYS (180) days; the totals stay in ProductStat; a customer's rows are deleted when the account is closed (A-179)",
  ),
  purged('ContentView', 'RETENTION_ANALYTICS_DAYS (180) days after its IST day'),
  purged('CartEvent', 'RETENTION_ANALYTICS_DAYS (180) days, or with its cart'),
  purged(
    'WebhookEvent',
    'RETENTION_PROVIDER_LOG_DAYS (365) days after it was received (provider disputes)',
  ),
  purged(
    'ProviderOperation',
    'RETENTION_PROVIDER_LOG_DAYS (365) days after the call started (provider disputes)',
  ),
  {
    model: 'NotificationLog',
    class: 'OPERATIONAL',
    retention:
      'RETENTION_NOTIFICATION_LOG_DAYS (365) days; one a crash left QUEUED is settled FAILED (outcome unknown, never sent again) after REAPER_STALE_MINUTES (30)',
    enforcedBy: `the ${PURGE_JOB} and ${REAPER_JOB} jobs`,
    jobs: [PURGE_JOB, REAPER_JOB],
  },
  purged('CheckoutSession', 'RETENTION_CHECKOUT_SESSION_DAYS (30) days after it expires'),
  purged(
    'CodGuard',
    "RETENTION_COD_GUARD_DAYS (30) days once the caps' one-day window has passed since a placement last used it",
  ),
  purged('ImportJob', 'RETENTION_FINISHED_JOB_DAYS (90) days after it finishes', true),
  purged('SearchIndexJob', 'RETENTION_FINISHED_JOB_DAYS (90) days after it finishes', true),
  {
    model: 'AdminJob',
    class: 'OPERATIONAL',
    retention:
      "RETENTION_FINISHED_JOB_DAYS (90) days after it finishes, never while QUEUED or RUNNING; a dead worker's job is queued again or given up (A-132)",
    enforcedBy: `the ${PURGE_JOB} job and the admin-jobs runner`,
    jobs: [PURGE_JOB, 'admin-jobs'],
  },
  {
    model: 'OutboxEvent',
    class: 'OPERATIONAL',
    retention:
      'delivered (DONE): RETENTION_OUTBOX_DONE_DAYS (7) days after its delivery; DEAD: RETENTION_OUTBOX_DEAD_DAYS (90) days after it died, on the attention queue until then; never while PENDING (the drain delivers it, or it goes DEAD after OUTBOX_MAX_ATTEMPTS)',
    enforcedBy: `the ${PURGE_JOB} job and the outbox-drain job`,
    jobs: [PURGE_JOB, 'outbox-drain'],
  },
];

/** A set of files kept outside the database: like a table, it has a retention (S8). */
export interface StoredFileEntry {
  /** The name the purge reports them by. */
  name: string;
  /** Where they are kept. */
  location: string;
  retention: string;
  enforcedBy: string;
  jobs: readonly string[];
}

export const STORED_FILE_REGISTER: readonly StoredFileEntry[] = [
  {
    name: 'ImportJob kept file',
    location:
      'private storage, imports/<importJobId>.csv: the file a passed dry run keeps for its commit (A-132)',
    retention:
      'RETENTION_IMPORT_FILE_DAYS (7) days after its dry run; at once when its import is COMPLETED or FAILED; a file whose import is gone once it is that old; never while its import is in progress or a commit job holds it',
    enforcedBy: `the ${PURGE_JOB} job`,
    jobs: [PURGE_JOB],
  },
];
