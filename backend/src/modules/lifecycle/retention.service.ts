import { istDateString } from '@shared/time';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { privateStorage } from '../../container';
import { purgeExpiredIdempotencyKeys } from '../../middleware/idempotency';
import {
  PartialBatchError,
  retentionRepository,
  type PurgeCursor,
  type PurgedPage,
} from '../../repositories/lifecycle.repository';
import { OTP_SEND_GUARD_KEEP_MS } from '../../repositories/otpChallenge.repository';
import { refreshTokenRepository } from '../../repositories/refreshToken.repository';
import { clock } from '../../utils/clock';
import { guestSessionsIdleBefore } from '../cart/cartIdentity';
import {
  KEPT_IMPORT_FILE_PREFIX,
  keptImportJobIdOf,
} from '../catalog-admin/import-export/import.service';
import { COD_CAP_WINDOW_MS } from '../orders/codLimits';

import { importsHeldByJobs } from './heldByJobs';

export type { PurgeCursor, PurgedPage };

/**
 * A-114, S8 - the `retention-purge` job (SYSTEM_DESIGN §9): every operational table loses the rows
 * past its retention, the kept import files theirs, and a guest's wishlists and recently viewed
 * products go once no browser can read them any more, a bounded batch at a time.
 * `src/db/retentionRegister.ts` says which these are and for how long, and
 * `tests/retention-register.test.ts` holds the two together. Statutory records, configuration and
 * a customer's own data are never deleted here. One customer table is anonymised instead (A-179,
 * lead decision D8): a closed enquiry loses the person in it RETENTION_ENQUIRY_MONTHS after its
 * last change, and keeps its product, status and dates for counts.
 *
 * A run is fair and bounded: each target takes up to BATCHES_PER_TURN batches, then the next has
 * its turn, round after round until nothing expired is left or the run's time is up (what is left
 * waits for the next run). One target's failure is recorded and logged, and the others go on.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** Batches one table takes before the next has its turn. */
const BATCHES_PER_TURN = 10;

const daysBefore = (now: Date, days: number): Date => new Date(now.getTime() - days * DAY_MS);

/**
 * `months` calendar months before `now`, at the same time of day (on the month's last day when it
 * is shorter). An instant nobody reads as a date, so UTC months serve.
 */
function monthsBefore(now: Date, months: number): Date {
  const shifted = new Date(now.getTime());
  const day = shifted.getUTCDate();
  shifted.setUTCDate(1);
  shifted.setUTCMonth(shifted.getUTCMonth() - months);
  const lastDay = new Date(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0),
  ).getUTCDate();
  shifted.setUTCDate(Math.min(day, lastDay));
  return shifted;
}

export interface PurgeTarget {
  /**
   * What the target empties, as the retention register names it: a Prisma model, or a set of kept
   * files (`STORED_FILE_REGISTER`).
   */
  name: string;
  /**
   * True when the target anonymises the rows past their retention instead of deleting them (A-179:
   * an enquiry keeps its product, status and dates for counts). Its counts are the run's
   * `anonymised`, never `deleted`.
   */
  anonymises?: boolean;
  /**
   * Deletes (or anonymises) one batch of at most `limit` rows (or files) past their retention: how
   * many went. A target that skips rows it must keep (a guest session still in use) pages instead:
   * it starts `after` the cursor its previous batch in this run returned, and returns the next one.
   * A batch that did part of its work before failing throws PartialBatchError with what it did.
   */
  purge(now: Date, limit: number, after: PurgeCursor | null): Promise<number | PurgedPage>;
}

export const PURGE_TARGETS: readonly PurgeTarget[] = [
  // At its own expiry: IDEMPOTENCY_TTL_HOURS after it was created.
  { name: 'IdempotencyKey', purge: (now, limit) => purgeExpiredIdempotencyKeys(now, limit) },
  {
    name: 'RefreshToken',
    purge: (now, limit) =>
      refreshTokenRepository.deleteExpired(daysBefore(now, env.RETENTION_TOKEN_DAYS), limit),
  },
  {
    name: 'OtpChallenge',
    purge: (now, limit) =>
      retentionRepository.otpChallenges(daysBefore(now, env.RETENTION_TOKEN_DAYS), limit),
  },
  {
    // A-020 (S3): a lock row that holds nothing, kept a day after a send last locked it.
    name: 'OtpSendGuard',
    purge: (now, limit) =>
      retentionRepository.otpSendGuards(new Date(now.getTime() - OTP_SEND_GUARD_KEEP_MS), limit),
  },
  {
    name: 'VerificationToken',
    purge: (now, limit) =>
      retentionRepository.verificationTokens(daysBefore(now, env.RETENTION_TOKEN_DAYS), limit),
  },
  {
    name: 'LoginAttempt',
    purge: (now, limit) =>
      retentionRepository.loginAttempts(daysBefore(now, env.RETENTION_LOGIN_ATTEMPT_DAYS), limit),
  },
  {
    // A-020: idle past LOGIN_THROTTLE_DECAY_HOURS, after which a sign-in forgets its count and
    // level anyway (or past LOGIN_ALARM_WINDOW_MINUTES when that is longer, so an alarm still
    // counts every client that failed within its window), and no cooldown - for an alarm, no
    // quiet window - running. An alarm so stays its 24 hours on the attention queue.
    name: 'SignInThrottle',
    purge: (now, limit) =>
      retentionRepository.signInThrottles(
        new Date(
          now.getTime() -
            Math.max(
              env.LOGIN_THROTTLE_DECAY_HOURS * HOUR_MS,
              env.LOGIN_ALARM_WINDOW_MINUTES * MINUTE_MS,
            ),
        ),
        now,
        limit,
      ),
  },
  {
    name: 'SearchQueryLog',
    purge: (now, limit) =>
      retentionRepository.searchQueryLogs(daysBefore(now, env.RETENTION_ANALYTICS_DAYS), limit),
  },
  {
    // A day's counter goes once its whole IST day is past the retention.
    name: 'ContentView',
    purge: (now, limit) =>
      retentionRepository.contentViews(
        istDateString(daysBefore(now, env.RETENTION_ANALYTICS_DAYS)),
        limit,
      ),
  },
  {
    name: 'CartEvent',
    purge: (now, limit) =>
      retentionRepository.cartEvents(daysBefore(now, env.RETENTION_ANALYTICS_DAYS), limit),
  },
  {
    name: 'WebhookEvent',
    purge: (now, limit) =>
      retentionRepository.webhookEvents(daysBefore(now, env.RETENTION_PROVIDER_LOG_DAYS), limit),
  },
  {
    name: 'ProviderOperation',
    purge: (now, limit) =>
      retentionRepository.providerOperations(
        daysBefore(now, env.RETENTION_PROVIDER_LOG_DAYS),
        limit,
      ),
  },
  {
    name: 'NotificationLog',
    purge: (now, limit) =>
      retentionRepository.notificationLogs(
        daysBefore(now, env.RETENTION_NOTIFICATION_LOG_DAYS),
        limit,
      ),
  },
  {
    name: 'CheckoutSession',
    purge: (now, limit) =>
      retentionRepository.checkoutSessions(
        daysBefore(now, env.RETENTION_CHECKOUT_SESSION_DAYS),
        limit,
      ),
  },
  {
    // Unused for the caps' longest window, then the retention on top of it.
    name: 'CodGuard',
    purge: (now, limit) =>
      retentionRepository.codGuards(
        new Date(daysBefore(now, env.RETENTION_COD_GUARD_DAYS).getTime() - COD_CAP_WINDOW_MS),
        limit,
      ),
  },
  {
    name: 'ImportJob',
    purge: (now, limit) =>
      retentionRepository.importJobs(daysBefore(now, env.RETENTION_FINISHED_JOB_DAYS), limit),
  },
  {
    name: 'SearchIndexJob',
    purge: (now, limit) =>
      retentionRepository.searchIndexJobs(daysBefore(now, env.RETENTION_FINISHED_JOB_DAYS), limit),
  },
  {
    name: 'AdminJob',
    purge: (now, limit) =>
      retentionRepository.adminJobs(daysBefore(now, env.RETENTION_FINISHED_JOB_DAYS), limit),
  },
  {
    name: 'OutboxEvent',
    purge: (now, limit) =>
      retentionRepository.outboxEvents(
        daysBefore(now, env.RETENTION_OUTBOX_DONE_DAYS),
        daysBefore(now, env.RETENTION_OUTBOX_DEAD_DAYS),
        limit,
      ),
  },
  // A guest's (never a customer's: account closure, BC-29) once no browser can read them any more.
  {
    name: 'RecentlyViewed',
    purge: (now, limit, after) =>
      retentionRepository.guestRecentlyViewed(guestSessionsIdleBefore(now), limit, after),
  },
  {
    name: 'Wishlist',
    purge: (now, limit, after) =>
      retentionRepository.guestWishlists(guestSessionsIdleBefore(now), limit, after),
  },
  // After ImportJob: the file of an import purged in this run goes in this run too.
  { name: 'ImportJob kept file', purge: (now, limit) => purgeKeptImportFiles(now, limit) },
  // A-179 (lead decision D8): anonymised, never deleted.
  {
    name: 'Enquiry',
    anonymises: true,
    purge: (now, limit, after) => anonymiseStaleEnquiries(now, limit, after),
  },
];

/**
 * A-179 (lead decision D8) - closed enquiries RETENTION_ENQUIRY_MONTHS after their last change lose
 * the person in them (`withoutThePerson`). One at a time, each predicated again, so one failure
 * never fails the batch: the others are anonymised, the batch reports the failure with what it
 * did, and the next run tries the failed one again.
 */
async function anonymiseStaleEnquiries(
  now: Date,
  limit: number,
  after: PurgeCursor | null,
): Promise<PurgedPage> {
  const changedBefore = monthsBefore(now, env.RETENTION_ENQUIRY_MONTHS);
  const rows = await retentionRepository.staleEnquiries(changedBefore, limit, after);
  const last = rows[rows.length - 1];
  if (!last) return { deleted: 0, next: null };

  let anonymised = 0;
  const failures: string[] = [];
  for (const row of rows) {
    try {
      anonymised += await retentionRepository.anonymiseEnquiry(row.id, changedBefore, now);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
      logger.error(
        { err: error, enquiryId: row.id },
        'an enquiry could not be anonymised; the next run tries it again',
      );
    }
  }
  if (failures.length > 0) {
    throw new PartialBatchError(
      `${failures.length} of ${rows.length} enquiries could not be anonymised (the next run tries them again): ${failures[0]}`,
      anonymised,
    );
  }
  return {
    deleted: anonymised,
    next: rows.length < limit ? null : { at: last.updatedAt, id: last.id },
  };
}

const IMPORT_IN_PROGRESS = new Set(['PENDING', 'VALIDATING', 'IMPORTING']);
const IMPORT_ENDED = new Set(['COMPLETED', 'FAILED']);

/**
 * A-132 - the files a passed dry run keeps privately for its commit (`imports/<id>.csv`). One goes
 * RETENTION_IMPORT_FILE_DAYS after its dry run, and at once when its import is COMPLETED or FAILED
 * (nothing commits it from the file again); a file whose import is gone goes once the file itself
 * is that old (the store may hold files of other databases, so a missing row alone proves
 * nothing). Never one whose import is in progress, or that a queued or running commit job will
 * read. At most `limit` files a call.
 */
async function purgeKeptImportFiles(now: Date, limit: number): Promise<number> {
  const cutoff = daysBefore(now, env.RETENTION_IMPORT_FILE_DAYS);
  const files = (await privateStorage.list(KEPT_IMPORT_FILE_PREFIX)).keys.flatMap((key) => {
    const importJobId = keptImportJobIdOf(key);
    return importJobId ? [{ key, importJobId }] : [];
  });
  if (files.length === 0) return 0;

  const imports = new Map(
    (await retentionRepository.importJobsFor(files.map((file) => file.importJobId))).map((job) => [
      job.id,
      job,
    ]),
  );
  const held = new Set(await importsHeldByJobs());

  let deleted = 0;
  for (const file of files) {
    if (deleted >= limit) break;
    if (held.has(file.importJobId)) continue;

    const job = imports.get(file.importJobId);
    let expired: boolean;
    if (!job) {
      const stored = await privateStorage.stat(file.key);
      expired = stored?.lastModified ? stored.lastModified < cutoff : false;
    } else if (IMPORT_IN_PROGRESS.has(job.status)) {
      expired = false;
    } else {
      expired = IMPORT_ENDED.has(job.status) || (job.finishedAt ?? job.createdAt) < cutoff;
    }
    if (!expired) continue;

    await privateStorage.delete(file.key);
    deleted += 1;
  }
  return deleted;
}

/**
 * What one run did: the job's metric (MaintenanceTask.lastResultJson). A run that deleted nothing
 * reports nothing (every count zero, no flag set: `reportsNothing`), so it logs at debug (A-129).
 */
export interface PurgeRun {
  /** True when the run's time was up before every table had been emptied of expired rows. */
  unfinished: boolean;
  deleted: number;
  /** Rows deleted per table, every table named. */
  tables: Record<string, number>;
  /**
   * A-179: rows anonymised per table - kept for counts, the person removed - every table the purge
   * anonymises named (`Enquiry`). Never counted in `deleted` or `tables`.
   */
  anonymised: Record<string, number>;
  /** Tables whose purge failed in this run, with the error; the others still ran. */
  failed: Record<string, string>;
}

export const retentionService = {
  async purge(options: {
    batchSize: number;
    /** Between batches: renews the job's lease (the runner's keepAlive). */
    keepAlive?: () => Promise<void>;
    /** No batch starts at or after this instant (epoch ms); the rest waits for the next run. */
    stopAt?: number;
    now?: Date;
    targets?: readonly PurgeTarget[];
  }): Promise<PurgeRun> {
    const now = options.now ?? clock.now();
    const targets = options.targets ?? PURGE_TARGETS;
    const run: PurgeRun = {
      unfinished: false,
      deleted: 0,
      tables: Object.fromEntries(
        targets.filter((target) => !target.anonymises).map((target) => [target.name, 0]),
      ),
      anonymised: Object.fromEntries(
        targets.filter((target) => target.anonymises).map((target) => [target.name, 0]),
      ),
      failed: {},
    };
    const tally = (target: PurgeTarget, rows: number): void => {
      if (target.anonymises) {
        run.anonymised[target.name] = (run.anonymised[target.name] ?? 0) + rows;
        return;
      }
      run.tables[target.name] = (run.tables[target.name] ?? 0) + rows;
      run.deleted += rows;
    };

    let pending = [...targets];
    const cursors = new Map<string, PurgeCursor | null>();
    while (pending.length > 0) {
      const again: PurgeTarget[] = [];

      for (const target of pending) {
        let full = true;
        for (let batch = 0; batch < BATCHES_PER_TURN && full; batch += 1) {
          if (options.stopAt !== undefined && Date.now() >= options.stopAt) {
            run.unfinished = true;
            return run;
          }
          // Outside the table's try: a lost lease stops the whole run.
          await options.keepAlive?.();

          try {
            const result = await target.purge(
              now,
              options.batchSize,
              cursors.get(target.name) ?? null,
            );
            const done = typeof result === 'number' ? result : result.deleted;
            tally(target, done);
            if (typeof result === 'number') {
              full = done >= options.batchSize;
            } else {
              cursors.set(target.name, result.next);
              full = result.next !== null;
            }
          } catch (error) {
            // A batch that did part of its work counts it (A-179: an enquiry that could not be
            // anonymised fails its batch, never the others in it).
            if (error instanceof PartialBatchError) tally(target, error.done);
            const message = error instanceof Error ? error.message : String(error);
            run.failed[target.name] = message.slice(0, 200);
            logger.error(
              { err: error, table: target.name },
              'retention purge failed for one table; the others go on',
            );
            full = false;
          }
        }
        if (full && !(target.name in run.failed)) again.push(target);
      }

      pending = again;
    }

    return run;
  },
};
