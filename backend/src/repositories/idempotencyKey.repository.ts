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

  purgeExpired(now: Date) {
    return prisma.idempotencyKey.deleteMany({ where: { expiresAt: { lt: now } } });
  },
};
