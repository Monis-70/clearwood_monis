import type { OtpChallenge, Prisma, VerificationToken } from '@prisma/client';

import type { OtpPurpose, PrincipalType, TokenPurpose } from '@shared/enums';

import { prisma } from '../config/prisma';

export const otpChallengeRepository = {
  findActive(destination: string, purpose: OtpPurpose): Promise<OtpChallenge | null> {
    return prisma.otpChallenge.findFirst({
      where: { destination, purpose, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: [{ createdAt: 'desc' }],
    });
  },

  findLatest(destination: string, purpose: OtpPurpose): Promise<OtpChallenge | null> {
    return prisma.otpChallenge.findFirst({
      where: { destination, purpose },
      orderBy: [{ createdAt: 'desc' }],
    });
  },

  countSince(destination: string, since: Date): Promise<number> {
    return prisma.otpChallenge.count({ where: { destination, createdAt: { gte: since } } });
  },

  /** A-020: codes one client was sent since `since` - for one destination, or for all of them. */
  countForClientSince(clientHash: string, since: Date, destination?: string): Promise<number> {
    return prisma.otpChallenge.count({
      where: { clientHash, createdAt: { gte: since }, ...(destination ? { destination } : {}) },
    });
  },

  /**
   * A-020: destinations sent at least `ceiling` codes since `since`, the busiest first. `expiresAt`
   * is never before `createdAt`, so its index bounds the scan to codes of the last hour and later.
   */
  async busyDestinations(
    since: Date,
    ceiling: number,
    take: number,
  ): Promise<{ destination: string; sent: number }[]> {
    const rows = await prisma.$queryRaw<{ destination: string; sent: bigint | number }[]>`
      SELECT destination, COUNT(*) AS sent
      FROM OtpChallenge
      WHERE expiresAt >= ${since} AND createdAt >= ${since}
      GROUP BY destination
      HAVING COUNT(*) >= ${ceiling}
      ORDER BY sent DESC, destination ASC
      LIMIT ${take}`;
    return rows.map((row) => ({ destination: row.destination, sent: Number(row.sent) }));
  },

  create(data: Prisma.OtpChallengeUncheckedCreateInput): Promise<OtpChallenge> {
    return prisma.otpChallenge.create({ data });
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
  async attemptsSince(destination: string, since: Date): Promise<number> {
    const { _sum } = await prisma.otpChallenge.aggregate({
      where: { destination, createdAt: { gte: since } },
      _sum: { attempts: true },
    });
    return _sum.attempts ?? 0;
  },

  findById(id: string): Promise<OtpChallenge | null> {
    return prisma.otpChallenge.findUnique({ where: { id } });
  },

  /** A new code supersedes any outstanding one for the same destination + purpose. */
  async consumeOutstanding(destination: string, purpose: OtpPurpose): Promise<number> {
    const result = await prisma.otpChallenge.updateMany({
      where: { destination, purpose, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    return result.count;
  },
};

export const verificationTokenRepository = {
  findByHash(tokenHash: string): Promise<VerificationToken | null> {
    return prisma.verificationToken.findUnique({ where: { tokenHash } });
  },

  create(data: Prisma.VerificationTokenUncheckedCreateInput): Promise<VerificationToken> {
    return prisma.verificationToken.create({ data });
  },

  consume(id: string): Promise<VerificationToken> {
    return prisma.verificationToken.update({
      where: { id },
      data: { consumedAt: new Date() },
    });
  },

  async invalidateOutstanding(
    principalType: PrincipalType,
    principalId: string,
    purpose: TokenPurpose,
  ): Promise<number> {
    const result = await prisma.verificationToken.updateMany({
      where: { principalType, principalId, purpose, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    return result.count;
  },
};
