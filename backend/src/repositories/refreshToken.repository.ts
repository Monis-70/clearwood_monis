import type { Prisma, RefreshToken } from '@prisma/client';

import type { PrincipalType } from '@shared/enums';

import { prisma } from '../config/prisma';

const SESSION_ROW = {
  id: true,
  familyId: true,
  ip: true,
  userAgent: true,
  deviceLabel: true,
  createdAt: true,
  expiresAt: true,
} satisfies Prisma.RefreshTokenSelect;

export type SessionRow = Prisma.RefreshTokenGetPayload<{ select: typeof SESSION_ROW }>;

/**
 * A-223: the sessions a password write ends, in that write's transaction: every session of the
 * account but `exceptFamilyId`'s (the one that made a change keeps working).
 */
export interface EndSessions {
  reason: string;
  exceptFamilyId?: string;
}

/** Shared by both realms — the discriminator is `principalType` (see modules/auth/realm.config). */
export const refreshTokenRepository = {
  findByHash(tokenHash: string): Promise<RefreshToken | null> {
    return prisma.refreshToken.findUnique({ where: { tokenHash } });
  },

  findById(id: string): Promise<RefreshToken | null> {
    return prisma.refreshToken.findUnique({ where: { id } });
  },

  create(data: Prisma.RefreshTokenUncheckedCreateInput): Promise<RefreshToken> {
    return prisma.refreshToken.create({ data });
  },

  /**
   * Marks the token used only if nothing else has: the predicate is on the row's OWN columns, so
   * a zero count unambiguously means another request rotated or revoked it first. Exactly one
   * caller can ever win a given token, which is what stops two concurrent refreshes forking one
   * session into two live ones.
   */
  async claim(id: string): Promise<boolean> {
    const result = await prisma.refreshToken.updateMany({
      where: { id, usedAt: null, revokedAt: null },
      data: { usedAt: new Date() },
    });
    return result.count === 1;
  },

  /** `db`: the write's own transaction, which also stores its audit row (A-128). */
  async revokeFamily(
    familyId: string,
    reason: string,
    db: Prisma.TransactionClient = prisma,
  ): Promise<number> {
    const result = await db.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
    return result.count;
  },

  /**
   * Ends every session of the principal (but `exceptFamilyId`'s). Answers how many live sessions
   * ended - families with an unexpired token - never how many token rows changed: a session that
   * renewed twice is one session, not three (A-178). Pass `db` to end them inside a write's own
   * transaction, so the write and the end of the sessions commit together (A-223).
   */
  async revokeAllForPrincipal(
    principalType: PrincipalType,
    principalId: string,
    reason: string,
    exceptFamilyId?: string,
    db: Prisma.TransactionClient = prisma,
  ): Promise<number> {
    const where = {
      principalType,
      principalId,
      revokedAt: null,
      ...(exceptFamilyId ? { familyId: { not: exceptFamilyId } } : {}),
    };
    const live = await db.refreshToken.findMany({
      where: { ...where, expiresAt: { gt: new Date() } },
      select: { familyId: true },
      distinct: ['familyId'],
    });
    await db.refreshToken.updateMany({
      where,
      data: { revokedAt: new Date(), revokedReason: reason },
    });
    return live.length;
  },

  findFamilyRoot(familyId: string): Promise<RefreshToken | null> {
    return prisma.refreshToken.findFirst({
      where: { familyId },
      orderBy: [{ createdAt: 'asc' }],
    });
  },

  /**
   * BC-27: a principal's sessions, one per family, newest renewal first. A family's oldest token on
   * record is its sign-in, its newest the latest renewal (rotation marks a token used, never
   * revoked, so every renewal of a live session is still here). Index (principalType, principalId).
   */
  async listSessions(
    principalType: PrincipalType,
    principalId: string,
    includeExpired: boolean,
  ): Promise<{ signIn: SessionRow; latest: SessionRow }[]> {
    const rows = await prisma.refreshToken.findMany({
      where: { principalType, principalId, revokedAt: null },
      select: SESSION_ROW,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    const sessions = new Map<string, { signIn: SessionRow; latest: SessionRow }>();
    for (const row of rows) {
      const known = sessions.get(row.familyId);
      if (known) known.signIn = row;
      else sessions.set(row.familyId, { signIn: row, latest: row });
    }

    const now = Date.now();
    return [...sessions.values()].filter(
      (session) => includeExpired || session.latest.expiresAt.getTime() > now,
    );
  },

  /** BC-27: ends every session of the principal but one; answers how many sessions ended. */
  async revokeOtherSessions(
    principalType: PrincipalType,
    principalId: string,
    keepFamilyId: string,
    reason: string,
  ): Promise<number> {
    const where = {
      principalType,
      principalId,
      revokedAt: null,
      familyId: { not: keepFamilyId },
    };
    const live = await prisma.refreshToken.findMany({
      where: { ...where, expiresAt: { gt: new Date() } },
      select: { familyId: true },
      distinct: ['familyId'],
    });
    await prisma.refreshToken.updateMany({
      where,
      data: { revokedAt: new Date(), revokedReason: reason },
    });
    return live.length;
  },

  /**
   * A-114 - one bounded batch of tokens that expired before `before`, oldest first. A session's
   * sign-in row (its family's root) is the session list's "signed in" (BC-27), so it stays while
   * any other row of its family does and goes last, once the family is gone. Every delete checks
   * the expiry again; at most `limit` rows go. Answers how many went.
   */
  async deleteExpired(before: Date, limit: number): Promise<number> {
    const renewals = await prisma.refreshToken.findMany({
      where: { expiresAt: { lt: before }, parentId: { not: null } },
      select: { id: true },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
    const renewed =
      renewals.length === 0
        ? 0
        : (
            await prisma.refreshToken.deleteMany({
              where: { id: { in: renewals.map((row) => row.id) }, expiresAt: { lt: before } },
            })
          ).count;

    const room = limit - renewals.length;
    if (room <= 0) return renewed;

    // A root alone in its family: the session ended, and every renewal of it has gone already.
    const roots = await prisma.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM RefreshToken r
      WHERE r.parentId IS NULL AND r.expiresAt < ${before}
        AND NOT EXISTS (
          SELECT 1 FROM RefreshToken c WHERE c.familyId = r.familyId AND c.id <> r.id
        )
      ORDER BY r.expiresAt
      LIMIT ${room}`;
    if (roots.length === 0) return renewed;

    const { count } = await prisma.refreshToken.deleteMany({
      where: { id: { in: roots.map((row) => row.id) }, expiresAt: { lt: before } },
    });
    return renewed + count;
  },

  count(): Promise<number> {
    return prisma.refreshToken.count();
  },
};
