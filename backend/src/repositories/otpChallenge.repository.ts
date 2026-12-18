import { Prisma, type OtpChallenge, type VerificationToken } from '@prisma/client';

import type { OtpPurpose, PrincipalType, TokenPurpose } from '@shared/enums';

import { prisma } from '../config/prisma';

import { cappedRows, type CappedRows } from './helpers';

type Db = Prisma.TransactionClient | typeof prisma;

/** The codes of the last hour each send budget counts (A-020). */
export interface OtpBudgetCounts {
  /** Sent to this destination at this client's request. */
  clientHere: number;
  /** Sent at this client's request, to any destination. */
  client: number;
  /** Sent to this destination, whoever asked. */
  destination: number;
}

export const otpChallengeRepository = {
  findActive(destination: string, purpose: OtpPurpose): Promise<OtpChallenge | null> {
    return prisma.otpChallenge.findFirst({
      where: { destination, purpose, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: [{ createdAt: 'desc' }],
    });
  },

  findLatest(
    destination: string,
    purpose: OtpPurpose,
    db: Db = prisma,
  ): Promise<OtpChallenge | null> {
    return db.otpChallenge.findFirst({
      where: { destination, purpose },
      orderBy: [{ createdAt: 'desc' }],
    });
  },

  /**
   * A-020 (S3): what each budget has counted since `since`. Read in the send's transaction under
   * the lock of its destination's and its client's guard rows (`otpSendGuardRepository.lockIn`),
   * so no other send for either is counting at the same time.
   */
  async budgetCounts(
    destination: string,
    clientHash: string,
    since: Date,
    db: Db = prisma,
  ): Promise<OtpBudgetCounts> {
    const recent = { createdAt: { gte: since } };
    const clientHere = await db.otpChallenge.count({
      where: { ...recent, destination, clientHash },
    });
    const client = await db.otpChallenge.count({ where: { ...recent, clientHash } });
    const all = await db.otpChallenge.count({ where: { ...recent, destination } });
    return { clientHere, client, destination: all };
  },

  /**
   * A-020: destinations sent at least `ceiling` codes since `since`, the busiest `take`, and how
   * many there are in all (A-318's class). `expiresAt` is never before `createdAt`, so its index
   * bounds the scan to codes of the last hour and later.
   */
  async busyDestinations(
    since: Date,
    ceiling: number,
    take: number,
  ): Promise<CappedRows<{ destination: string; sent: number }>> {
    return cappedRows(
      prisma.$queryRaw<{ destination: string; sent: bigint | number }[]>`
        SELECT destination, COUNT(*) AS sent
        FROM OtpChallenge
        WHERE expiresAt >= ${since} AND createdAt >= ${since}
        GROUP BY destination
        HAVING COUNT(*) >= ${ceiling}
        ORDER BY sent DESC, destination ASC
        LIMIT ${take}`.then((rows) =>
        rows.map((row) => ({ destination: row.destination, sent: Number(row.sent) })),
      ),
      prisma.$queryRaw<{ busy: bigint | number }[]>`
        SELECT COUNT(*) AS busy FROM (
          SELECT destination
          FROM OtpChallenge
          WHERE expiresAt >= ${since} AND createdAt >= ${since}
          GROUP BY destination
          HAVING COUNT(*) >= ${ceiling}
        ) AS at_ceiling`.then((rows) => Number(rows[0]?.busy ?? 0)),
    );
  },

  create(data: Prisma.OtpChallengeUncheckedCreateInput, db: Db = prisma): Promise<OtpChallenge> {
    return db.otpChallenge.create({ data });
  },

  /**
   * AUDIT A-002 — spends one attempt on a live challenge, or nothing. The increment is predicated
   * on the row's own columns (`attempts < maxAttempts`, not consumed, not expired), so N guesses
   * sent at once spend N attempts; the count read back is this caller's alone, because the row
   * stays locked by the update until the transaction commits. `null`: nothing was spent.
   */
  claimAttempt(id: string): Promise<number | null> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.otpChallenge.updateMany({
        where: {
          id,
          consumedAt: null,
          expiresAt: { gt: new Date() },
          attempts: { lt: prisma.otpChallenge.fields.maxAttempts },
        },
        data: { attempts: { increment: 1 } },
      });
      if (count === 0) return null;

      const row = await tx.otpChallenge.findUniqueOrThrow({
        where: { id },
        select: { attempts: true },
      });
      return row.attempts;
    });
  },

  /** Ends a challenge exactly once; false when somebody else already ended it. */
  async consume(id: string): Promise<boolean> {
    const { count } = await prisma.otpChallenge.updateMany({
      where: { id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    return count === 1;
  },

  /** Guesses spent on a destination since `since`, across every challenge sent to it. */
  async attemptsSince(destination: string, since: Date, db: Db = prisma): Promise<number> {
    const { _sum } = await db.otpChallenge.aggregate({
      where: { destination, createdAt: { gte: since } },
      _sum: { attempts: true },
    });
    return _sum.attempts ?? 0;
  },

  findById(id: string): Promise<OtpChallenge | null> {
    return prisma.otpChallenge.findUnique({ where: { id } });
  },

  /** A new code supersedes any outstanding one for the same destination + purpose. */
  async consumeOutstanding(
    destination: string,
    purpose: OtpPurpose,
    db: Db = prisma,
  ): Promise<number> {
    const result = await db.otpChallenge.updateMany({
      where: { destination, purpose, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    return result.count;
  },
};

/**
 * A-020 (S3), A-114 - how long a guard row is kept after a send last locked it. The row holds
 * nothing but a lock: the hourly budgets count the codes of the last hour and the resend cooldown
 * (at most OTP_RESEND_COOLDOWN_SECONDS, 10 minutes) reads the latest code, both in OtpChallenge
 * and never here; and `ensure` writes a purged row back, marked used, before the send locks it,
 * while the purge's delete checks the age again. So the row need only outlive the moment between
 * a send's `ensure` and its lock; a day is far longer than any window a lock serialises, and keeps
 * the table to the numbers, addresses and clients of the last day.
 */
export const OTP_SEND_GUARD_KEEP_MS = 24 * 60 * 60_000;

/**
 * A-020 (S3) - the rows sending a one-time code locks: one per destination and one per client
 * asking, named only by a SHA-256 of it, so the budgets of the last hour are counted one send
 * after another (the A-026 `codGuardRepository` pattern).
 */
export const otpSendGuardRepository = {
  /**
   * Every key has its row before a transaction locks it, marked used by the same statement, so a
   * purge of rows unused for OTP_SEND_GUARD_KEEP_MS never takes the row of a send in flight. Keys
   * in order: two sends never take each other's rows the other way round.
   */
  async ensure(keyHashes: readonly string[], now: Date): Promise<void> {
    if (keyHashes.length === 0) return;
    const rows = [...keyHashes]
      .sort()
      .map((keyHash) => Prisma.sql`(REPLACE(UUID(), '-', ''), ${keyHash}, ${now}, ${now})`);
    await prisma.$executeRaw`
      INSERT INTO OtpSendGuard (id, keyHash, createdAt, updatedAt)
      VALUES ${Prisma.join(rows)}
      ON DUPLICATE KEY UPDATE updatedAt = ${now}`;
  },

  /**
   * Locks the keys' rows until `tx` ends, one point update each in key order, so sends that share
   * a key always take them in the same order and never deadlock on one another.
   */
  async lockIn(tx: Prisma.TransactionClient, keyHashes: readonly string[]): Promise<void> {
    for (const keyHash of [...keyHashes].sort()) {
      await tx.otpSendGuard.updateMany({ where: { keyHash }, data: { updatedAt: new Date() } });
    }
  },
};

export const verificationTokenRepository = {
  findByHash(tokenHash: string): Promise<VerificationToken | null> {
    return prisma.verificationToken.findUnique({ where: { tokenHash } });
  },

  create(
    data: Prisma.VerificationTokenUncheckedCreateInput,
    db: Db = prisma,
  ): Promise<VerificationToken> {
    return db.verificationToken.create({ data });
  },

  /**
   * A-212 sibling (S3): spends a reset, invite or confirmation link once, by one compare-and-set
   * on its own columns (unspent, unexpired), before anything it allows is written: of two requests
   * with one link at once, one acts on it. False: another spent it first, or it expired. Pass `db`
   * to spend it inside the write it allows (the email confirmation), so a refusal leaves it unspent.
   */
  async claim(id: string, db: Db = prisma): Promise<boolean> {
    const now = new Date();
    const { count } = await db.verificationToken.updateMany({
      where: { id, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });
    return count === 1;
  },

  /**
   * Spends every unspent link of `purpose` the principal holds. Pass `db` to end them inside a
   * write's own transaction, so the write and the end of its links commit together (A-223 class).
   */
  async invalidateOutstanding(
    principalType: PrincipalType,
    principalId: string,
    purpose: TokenPurpose,
    db: Db = prisma,
  ): Promise<number> {
    const result = await db.verificationToken.updateMany({
      where: { principalType, principalId, purpose, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    return result.count;
  },
};
