import type { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';

/** R1 — the idempotency ledger behind `middleware/idempotency.ts` reaches Prisma only here. */
export const idempotencyKeyRepository = {
  find(scope: string, key: string) {
    return prisma.idempotencyKey.findUnique({ where: { scope_key: { scope, key } } });
  },

  /** Throws P2002 when an identical request inserted the same key first. */
  create(data: Prisma.IdempotencyKeyCreateInput) {
    return prisma.idempotencyKey.create({ data });
  },

  /** An expired row; a twin that already removed it is not an error. */
  removeById(id: string) {
    return prisma.idempotencyKey.deleteMany({ where: { id } });
  },

  complete(scope: string, key: string, responseStatus: number, responseJson: string) {
    return prisma.idempotencyKey.updateMany({
      where: { scope, key },
      data: { status: 'COMPLETED', responseStatus, responseJson, completedAt: new Date() },
    });
  },

  release(scope: string, key: string) {
    return prisma.idempotencyKey.deleteMany({ where: { scope, key } });
  },

  /**
   * A-114 - one bounded batch of expired rows, oldest first: their ids, then a delete of those ids
   * that checks the expiry again, so no statement locks more than `limit` rows and a key a request
   * has just re-claimed (a new row) stays. Answers how many went.
   */
  async purgeExpired(now: Date, limit: number): Promise<number> {
    const rows = await prisma.idempotencyKey.findMany({
      where: { expiresAt: { lt: now } },
      select: { id: true },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;

    const { count } = await prisma.idempotencyKey.deleteMany({
      where: { id: { in: rows.map((row) => row.id) }, expiresAt: { lt: now } },
    });
    return count;
  },
};
