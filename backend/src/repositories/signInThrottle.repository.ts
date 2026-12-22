import type { Prisma, SignInThrottle } from '@prisma/client';

import type { SignInThrottleListQuery } from '@shared/schemas/auth';

import { prisma } from '../config/prisma';

import {
  cappedRows,
  orderBy,
  pageResult,
  skipTake,
  type CappedRows,
  type PageResult,
} from './helpers';

/**
 * R1 - `SignInThrottle` (A-020, lead decision D5): one row per realm, account and client.
 *
 * The decision whether an attempt may be checked and the count it adds are ONE statement: an
 * UPDATE predicated on the row's own `cooldownUntil`, so fifty attempts sent at once from one
 * client cannot all see "no cooldown" - MySQL hands the row to them one at a time, and those that
 * arrive after the LOGIN_MAX_ATTEMPTS-th match nothing (PROJECT_CONTEXT §37). Times come from the
 * caller (the injectable clock).
 *
 * An account's many-clients alarm is a row of its own in the realm `<realm>:ALARM` (client "*"),
 * so a query for a realm's clients can never count it: `cooldownUntil` is when it may sound again,
 * `failures` the clients it counted, `level` how often it sounded, `lastFailureAt` the last time.
 */

/** The realm an account's alarm row lives in, beside its clients' rows. */
export function alarmRealm(realm: string): string {
  return `${realm}:ALARM`;
}

const ALARM_CLIENT = '*';

export interface ThrottleKey {
  realm: string;
  accountKey: string;
  clientHash: string;
}

/** What the environment decides, in milliseconds. */
export interface ThrottleRules {
  /** Failures that start a cooldown (LOGIN_MAX_ATTEMPTS). */
  maxFailures: number;
  /** The first cooldown; each later one doubles it. */
  baseMs: number;
  /** The longest a cooldown lasts. */
  capMs: number;
  /** How long without a failure forgets the count and the level. */
  decayMs: number;
}

export type ThrottleState = Pick<
  SignInThrottle,
  'failures' | 'level' | 'cooldownUntil' | 'lastFailureAt'
>;

export interface ThrottleClaim {
  /** True: this attempt was counted and may be checked. False: a cooldown is running. */
  admitted: boolean;
  /** The row as this claim left it (admitted) or found it (refused). */
  state: ThrottleState;
}

/** Doubling past 2^30 changes nothing a cap can show, and keeps the shift inside 64 bits. */
const MAX_DOUBLINGS = 30;

const SORTABLE = ['lastFailureAt', 'cooldownUntil', 'level'] as const;

export type ThrottleRow = Pick<
  SignInThrottle,
  'id' | 'clientLabel' | 'failures' | 'level' | 'cooldownUntil' | 'lastFailureAt'
>;

export const signInThrottleRepository = {
  /**
   * Counts one attempt unless a cooldown is running, in one transaction that holds the row:
   *
   *  1. the row exists (an insert that changes nothing when it does);
   *  2. ONE UPDATE, predicated on no cooldown running at `now`, that restarts the count when a
   *     cooldown has ended or nothing failed for `decayMs` (the level too, in the second case),
   *     adds this attempt, and starts the next cooldown when the count reaches `maxFailures` -
   *     `baseMs` doubled once per level already served, at most `capMs`;
   *  3. the row read back, as the UPDATE left it or as the cooldown that refused it.
   *
   * MySQL assigns left to right, each expression seeing the columns already assigned: `failures`
   * first (old values), then `cooldownUntil` and `level` (the new `failures`, the old rest), then
   * `lastFailureAt`.
   */
  async claim(
    key: ThrottleKey,
    clientLabel: string,
    now: Date,
    rules: ThrottleRules,
  ): Promise<ThrottleClaim> {
    const forgottenBefore = new Date(now.getTime() - rules.decayMs);

    const [, admitted, state] = await prisma.$transaction([
      prisma.$executeRaw`
        INSERT INTO SignInThrottle
          (id, realm, accountKey, clientHash, clientLabel, createdAt, updatedAt)
        VALUES
          (REPLACE(UUID(), '-', ''), ${key.realm}, ${key.accountKey}, ${key.clientHash},
           ${clientLabel}, ${now}, ${now})
        ON DUPLICATE KEY UPDATE id = id`,
      prisma.$executeRaw`
        UPDATE SignInThrottle
        SET failures = IF(lastFailureAt IS NULL OR lastFailureAt <= ${forgottenBefore}
              OR cooldownUntil IS NOT NULL, 0, failures) + 1,
          cooldownUntil = IF(failures >= ${rules.maxFailures},
            DATE_ADD(${now}, INTERVAL CAST(LEAST(${rules.capMs}, ${rules.baseMs} << LEAST(
              IF(lastFailureAt IS NULL OR lastFailureAt <= ${forgottenBefore}, 0, level),
              ${MAX_DOUBLINGS})) AS UNSIGNED) * 1000 MICROSECOND),
            NULL),
          level = IF(lastFailureAt IS NULL OR lastFailureAt <= ${forgottenBefore}, 0, level)
            + IF(failures >= ${rules.maxFailures}, 1, 0),
          lastFailureAt = ${now},
          updatedAt = ${now}
        WHERE realm = ${key.realm} AND accountKey = ${key.accountKey}
          AND clientHash = ${key.clientHash}
          AND (cooldownUntil IS NULL OR cooldownUntil <= ${now})`,
      prisma.signInThrottle.findUniqueOrThrow({
        where: { realm_accountKey_clientHash: key },
        select: { failures: true, level: true, cooldownUntil: true, lastFailureAt: true },
      }),
    ]);

    return { admitted: admitted === 1, state };
  },

  /** A success: this client starts afresh. */
  async forget(key: ThrottleKey): Promise<void> {
    await prisma.signInThrottle.deleteMany({ where: key });
  },

  /**
   * Every client's row on the account (a new password): its alarm stays for staff to see. `client`:
   * the password's own transaction (A-361).
   */
  async forgetClients(
    realm: string,
    accountKey: string,
    client: Prisma.TransactionClient = prisma,
  ): Promise<number> {
    const { count } = await client.signInThrottle.deleteMany({ where: { realm, accountKey } });
    return count;
  },

  /**
   * Every row of the account, its alarm included (a super admin, the operator). Answers how many
   * clients were cleared.
   */
  /**
   * `alongside` (A-128): more of the same write, in its transaction (its audit row), handed how
   * many clients were cleared.
   */
  async clearAccount(
    realm: string,
    accountKey: string,
    alongside?: (tx: Prisma.TransactionClient, cleared: number) => Promise<void>,
  ): Promise<number> {
    if (alongside) {
      return prisma.$transaction(async (tx) => {
        const clients = await tx.signInThrottle.deleteMany({ where: { realm, accountKey } });
        await tx.signInThrottle.deleteMany({ where: { realm: alarmRealm(realm), accountKey } });
        await alongside(tx, clients.count);
        return clients.count;
      });
    }
    const [clients] = await prisma.$transaction([
      prisma.signInThrottle.deleteMany({ where: { realm, accountKey } }),
      prisma.signInThrottle.deleteMany({ where: { realm: alarmRealm(realm), accountKey } }),
    ]);
    return clients.count;
  },

  /** How many clients failed to sign in to the account since `since`. */
  failingClients(realm: string, accountKey: string, since: Date): Promise<number> {
    return prisma.signInThrottle.count({
      where: { realm, accountKey, lastFailureAt: { gte: since } },
    });
  },

  /** ADM-45: the account's clients, one row each, the latest failure first by default (R5). */
  async listForAccount(
    realm: string,
    accountKey: string,
    query: SignInThrottleListQuery,
  ): Promise<PageResult<ThrottleRow>> {
    const where: Prisma.SignInThrottleWhereInput = { realm, accountKey };
    const [items, total] = await Promise.all([
      prisma.signInThrottle.findMany({
        where,
        select: {
          id: true,
          clientLabel: true,
          failures: true,
          level: true,
          cooldownUntil: true,
          lastFailureAt: true,
        },
        orderBy: orderBy(query.sort, query.order, SORTABLE, [{ lastFailureAt: 'desc' }]),
        ...skipTake(query),
      }),
      prisma.signInThrottle.count({ where }),
    ]);
    return pageResult(items, total, query);
  },

  /** When the latest cooldown running at `now` on any of the account's clients ends. */
  async latestCooldownEnd(realm: string, accountKey: string, now: Date): Promise<Date | null> {
    const { _max } = await prisma.signInThrottle.aggregate({
      where: { realm, accountKey, cooldownUntil: { gt: now } },
      _max: { cooldownUntil: true },
    });
    return _max.cooldownUntil;
  },

  /** True while the account's alarm has sounded and may not sound again yet. */
  async alarmQuiet(realm: string, accountKey: string, now: Date): Promise<boolean> {
    const alarm = await prisma.signInThrottle.findUnique({
      where: {
        realm_accountKey_clientHash: {
          realm: alarmRealm(realm),
          accountKey,
          clientHash: ALARM_CLIENT,
        },
      },
      select: { cooldownUntil: true },
    });
    return alarm?.cooldownUntil != null && alarm.cooldownUntil.getTime() > now.getTime();
  },

  /**
   * Sounds the account's alarm unless it sounded less than a window ago - ONE predicated UPDATE, so
   * of the many failing clients that cross the line together exactly one sounds it. True: this
   * caller did, and writes the audit row and the log.
   */
  async soundAlarm(
    realm: string,
    accountKey: string,
    clients: number,
    now: Date,
    quietUntil: Date,
  ): Promise<boolean> {
    const scope = alarmRealm(realm);
    const [, sounded] = await prisma.$transaction([
      prisma.$executeRaw`
        INSERT INTO SignInThrottle
          (id, realm, accountKey, clientHash, clientLabel, createdAt, updatedAt)
        VALUES
          (REPLACE(UUID(), '-', ''), ${scope}, ${accountKey}, ${ALARM_CLIENT}, 'many clients',
           ${now}, ${now})
        ON DUPLICATE KEY UPDATE id = id`,
      prisma.$executeRaw`
        UPDATE SignInThrottle
        SET failures = ${clients}, level = level + 1, cooldownUntil = ${quietUntil},
          lastFailureAt = ${now}, updatedAt = ${now}
        WHERE realm = ${scope} AND accountKey = ${accountKey} AND clientHash = ${ALARM_CLIENT}
          AND (cooldownUntil IS NULL OR cooldownUntil <= ${now})`,
    ]);
    return sounded === 1;
  },

  /**
   * Accounts whose alarm sounded since `since` in `realms` (ADMIN, CUSTOMER), the latest first
   * (the attention queue), and how many there are in all (A-318's class).
   */
  alarmsSince(
    realms: readonly string[],
    since: Date,
    take: number,
  ): Promise<
    CappedRows<Pick<SignInThrottle, 'realm' | 'accountKey' | 'failures' | 'lastFailureAt'>>
  > {
    const where: Prisma.SignInThrottleWhereInput = {
      realm: { in: realms.map(alarmRealm) },
      lastFailureAt: { gte: since },
    };
    return cappedRows(
      prisma.signInThrottle.findMany({
        where,
        select: { realm: true, accountKey: true, failures: true, lastFailureAt: true },
        orderBy: [{ lastFailureAt: 'desc' }, { id: 'asc' }],
        take,
      }),
      prisma.signInThrottle.count({ where }),
    );
  },

  /** What staff call the accounts: an admin's email; a customer's email, else phone. */
  async accountNames(realm: string, ids: string[]): Promise<Map<string, string | null>> {
    if (ids.length === 0) return new Map();
    if (realm === 'ADMIN') {
      const users = await prisma.adminUser.findMany({
        where: { id: { in: ids } },
        select: { id: true, email: true },
      });
      return new Map(users.map((user) => [user.id, user.email]));
    }
    const customers = await prisma.customer.findMany({
      where: { id: { in: ids } },
      select: { id: true, email: true, phone: true },
    });
    return new Map(customers.map((customer) => [customer.id, customer.email ?? customer.phone]));
  },
};
