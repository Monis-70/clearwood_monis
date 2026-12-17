import { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';

type Db = Prisma.TransactionClient;

export interface HeldRuleUse {
  id: string;
  ruleId: string;
}

/**
 * F2 - an automatic discount rule's uses (`DiscountRuleRedemption`) and the counter they move,
 * `DiscountRule.usedCount`. The counter moves only here: up through a write whose WHERE clause
 * carries the limit, down only through the write that turned a use from RESERVED to RELEASED, so
 * neither a burst of placements nor a release repeated at once can move it wrongly.
 */
export const discountRuleRedemptionRepository = {
  /** The ids among these that name discount rules: an order's applied ids also name its coupon. */
  async ruleIdsAmong(db: Db, ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await db.discountRule.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  },

  /**
   * One use of the rule, when it still has one: live, inside its window and below its limit,
   * judged against the row's own current values by the one statement that takes its row lock.
   */
  async claimUse(db: Db, ruleId: string, now: Date): Promise<boolean> {
    const { count } = await db.discountRule.updateMany({
      where: {
        id: ruleId,
        deletedAt: null,
        isActive: true,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
          {
            OR: [
              { usageLimit: null },
              { usedCount: { lt: prisma.discountRule.fields.usageLimit } },
            ],
          },
        ],
      },
      data: { usedCount: { increment: 1 } },
    });
    return count === 1;
  },

  async recordReserved(db: Db, ruleId: string, orderId: string): Promise<void> {
    await db.discountRuleRedemption.create({ data: { ruleId, orderId, status: 'RESERVED' } });
  },

  /** The order's uses become permanent; the counter already moved when they were claimed. */
  async confirmFor(orderId: string, now: Date): Promise<number> {
    const { count } = await prisma.discountRuleRedemption.updateMany({
      where: { orderId, status: 'RESERVED' },
      data: { status: 'CONFIRMED', confirmedAt: now },
    });
    return count;
  },

  heldFor(orderId: string): Promise<HeldRuleUse[]> {
    return prisma.discountRuleRedemption.findMany({
      where: { orderId, status: 'RESERVED' },
      select: { id: true, ruleId: true },
      orderBy: { ruleId: 'asc' },
    });
  },

  /**
   * A-276 - orders closed in one of `statuses` that still hold a RESERVED use: their release failed
   * after the close. The oldest use first, a bounded batch; what reconciliation gives back.
   */
  async ordersHoldingUsesIn(statuses: readonly string[], limit = 100): Promise<string[]> {
    const rows = await prisma.$queryRaw<{ orderId: string }[]>`
      SELECT r.orderId AS orderId
      FROM DiscountRuleRedemption r JOIN \`Order\` o ON o.id = r.orderId
      WHERE r.status = 'RESERVED' AND o.status IN (${Prisma.join([...statuses])})
      GROUP BY r.orderId
      ORDER BY MIN(r.createdAt) ASC, r.orderId ASC
      LIMIT ${limit}`;
    return rows.map((row) => row.orderId);
  },

  /** RESERVED to RELEASED once; only the write that made that change hands the use back. */
  async releaseOne(db: Db, use: HeldRuleUse, now: Date): Promise<boolean> {
    const { count } = await db.discountRuleRedemption.updateMany({
      where: { id: use.id, status: 'RESERVED' },
      data: { status: 'RELEASED', releasedAt: now },
    });
    if (count === 0) return false;

    await db.discountRule.updateMany({
      where: { id: use.ruleId, usedCount: { gt: 0 } },
      data: { usedCount: { decrement: 1 } },
    });
    return true;
  },
};
