import { istDateString } from '@shared/time';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { purgeExpiredIdempotencyKeys } from '../../middleware/idempotency';
import { retentionRepository } from '../../repositories/lifecycle.repository';
import { refreshTokenRepository } from '../../repositories/refreshToken.repository';
import { clock } from '../../utils/clock';
import { COD_CAP_WINDOW_MS } from '../orders/codLimits';

/**
 * A-114, S8 - the `retention-purge` job (SYSTEM_DESIGN §9): every operational table loses the rows
 * past its retention, a bounded batch at a time. `src/db/retentionRegister.ts` says which tables
 * these are and for how long, and `tests/retention-register.test.ts` holds the two together.
 * Statutory records, configuration and a person's own data are never here.
 *
 * A run is fair and bounded: each table takes up to BATCHES_PER_TURN batches, then the next table
 * has its turn, round after round until no table has an expired row left or the run's time is up
 * (what is left waits for the next run). One table's failure is recorded and logged, and the
 * others go on.
 */

const DAY_MS = 86_400_000;

/** Batches one table takes before the next has its turn. */
const BATCHES_PER_TURN = 10;

const daysBefore = (now: Date, days: number): Date => new Date(now.getTime() - days * DAY_MS);

export interface PurgeTarget {
  /** The Prisma model the target empties, as the retention register names it. */
  model: string;
  /** Deletes one batch of at most `limit` rows past their retention at `now`; how many went. */
  purge(now: Date, limit: number): Promise<number>;
}

export const PURGE_TARGETS: readonly PurgeTarget[] = [
  // At its own expiry: IDEMPOTENCY_TTL_HOURS after it was created.
  { model: 'IdempotencyKey', purge: (now, limit) => purgeExpiredIdempotencyKeys(now, limit) },
  {
    model: 'RefreshToken',
    purge: (now, limit) =>
      refreshTokenRepository.deleteExpired(daysBefore(now, env.RETENTION_TOKEN_DAYS), limit),
  },
  {
    model: 'OtpChallenge',
    purge: (now, limit) =>
      retentionRepository.otpChallenges(daysBefore(now, env.RETENTION_TOKEN_DAYS), limit),
  },
  {
    model: 'VerificationToken',
    purge: (now, limit) =>
      retentionRepository.verificationTokens(daysBefore(now, env.RETENTION_TOKEN_DAYS), limit),
  },
  {
    model: 'LoginAttempt',
    purge: (now, limit) =>
      retentionRepository.loginAttempts(daysBefore(now, env.RETENTION_LOGIN_ATTEMPT_DAYS), limit),
  },
  {
    model: 'SearchQueryLog',
    purge: (now, limit) =>
      retentionRepository.searchQueryLogs(daysBefore(now, env.RETENTION_ANALYTICS_DAYS), limit),
  },
  {
    // A day's counter goes once its whole IST day is past the retention.
    model: 'ContentView',
    purge: (now, limit) =>
      retentionRepository.contentViews(
        istDateString(daysBefore(now, env.RETENTION_ANALYTICS_DAYS)),
        limit,
      ),
  },
  {
    model: 'CartEvent',
    purge: (now, limit) =>
      retentionRepository.cartEvents(daysBefore(now, env.RETENTION_ANALYTICS_DAYS), limit),
  },
  {
    model: 'WebhookEvent',
    purge: (now, limit) =>
      retentionRepository.webhookEvents(daysBefore(now, env.RETENTION_PROVIDER_LOG_DAYS), limit),
  },
  {
    model: 'ProviderOperation',
    purge: (now, limit) =>
      retentionRepository.providerOperations(
        daysBefore(now, env.RETENTION_PROVIDER_LOG_DAYS),
        limit,
      ),
  },
  {
    model: 'NotificationLog',
    purge: (now, limit) =>
      retentionRepository.notificationLogs(
        daysBefore(now, env.RETENTION_NOTIFICATION_LOG_DAYS),
        limit,
      ),
  },
  {
    model: 'CheckoutSession',
    purge: (now, limit) =>
      retentionRepository.checkoutSessions(
        daysBefore(now, env.RETENTION_CHECKOUT_SESSION_DAYS),
        limit,
      ),
  },
  {
    // Unused for the caps' longest window, then the retention on top of it.
    model: 'CodGuard',
    purge: (now, limit) =>
      retentionRepository.codGuards(
        new Date(daysBefore(now, env.RETENTION_COD_GUARD_DAYS).getTime() - COD_CAP_WINDOW_MS),
        limit,
      ),
  },
  {
    model: 'ImportJob',
    purge: (now, limit) =>
      retentionRepository.importJobs(daysBefore(now, env.RETENTION_FINISHED_JOB_DAYS), limit),
  },
  {
    model: 'SearchIndexJob',
    purge: (now, limit) =>
      retentionRepository.searchIndexJobs(daysBefore(now, env.RETENTION_FINISHED_JOB_DAYS), limit),
  },
];

/** What one run did: the job's metric (MaintenanceTask.lastResultJson). */
export interface PurgeRun {
  /** False when the run's time was up before every table had been emptied of expired rows. */
  complete: boolean;
  deleted: number;
  /** Rows deleted per table, every table named. */
  tables: Record<string, number>;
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
      complete: false,
      deleted: 0,
      tables: Object.fromEntries(targets.map((target) => [target.model, 0])),
      failed: {},
    };

    let pending = [...targets];
    while (pending.length > 0) {
      const again: PurgeTarget[] = [];

      for (const target of pending) {
        let full = true;
        for (let batch = 0; batch < BATCHES_PER_TURN && full; batch += 1) {
          if (options.stopAt !== undefined && Date.now() >= options.stopAt) return run;
          // Outside the table's try: a lost lease stops the whole run.
          await options.keepAlive?.();

          try {
            const deleted = await target.purge(now, options.batchSize);
            run.tables[target.model] = (run.tables[target.model] ?? 0) + deleted;
            run.deleted += deleted;
            full = deleted >= options.batchSize;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            run.failed[target.model] = message.slice(0, 200);
            logger.error(
              { err: error, table: target.model },
              'retention purge failed for one table; the others go on',
            );
            full = false;
          }
        }
        if (full && !(target.model in run.failed)) again.push(target);
      }

      pending = again;
    }

    run.complete = true;
    return run;
  },
};
