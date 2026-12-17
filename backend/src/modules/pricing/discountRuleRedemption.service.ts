import type { Prisma } from '@prisma/client';

import { runInTransaction } from '../../events/outbox';
import { discountRuleRedemptionRepository as uses } from '../../repositories/discountRuleRedemption.repository';
import { AppError } from '../../utils/AppError';

/**
 * Answered by a placement's claim when another order took a rule's last use first. The placement
 * turns it into the PRICE_CHANGED every client already handles; it never reaches a client itself.
 */
export const DISCOUNT_RULE_USED_UP = 'DISCOUNT_RULE_USED_UP';

/**
 * F2 - an automatic discount rule's `usageLimit`, A-005's pattern as `couponRedemptionService`:
 *
 *   reserve  with the order, in its placement's transaction, beside the coupon's slot: one
 *            predicated increment per rule the order's price used, taken in rule-id order, so two
 *            placements never deadlock on each other's rules and never both spend a last use.
 *   confirm  when the order is confirmed: the use is kept; no counter moves.
 *   release  on every path that releases the coupon: each RESERVED use goes back exactly once.
 *            A release that failed after its order closed is tried again by reconciliation's
 *            orphan step (A-276), as the coupon's slot is (L5).
 *
 * A rule that has no use left is not offered by the next quote (`activeDiscountRules`).
 */
export const discountRuleRedemptionService = {
  async reserveIn(
    tx: Prisma.TransactionClient,
    orderId: string,
    appliedIds: readonly string[],
  ): Promise<void> {
    const ruleIds = (await uses.ruleIdsAmong(tx, [...new Set(appliedIds)])).sort();
    const now = new Date();

    for (const ruleId of ruleIds) {
      if (!(await uses.claimUse(tx, ruleId, now))) {
        throw new AppError(409, DISCOUNT_RULE_USED_UP, 'An offer on this order has just run out', {
          ruleId,
        });
      }
      await uses.recordReserved(tx, ruleId, orderId);
    }
  },

  async confirm(orderId: string): Promise<void> {
    await uses.confirmFor(orderId, new Date());
  },

  /** Idempotent: releasing an order's uses twice, or twice at once, hands each back once. */
  async release(orderId: string): Promise<number> {
    const held = await uses.heldFor(orderId);
    if (held.length === 0) return 0;

    return runInTransaction(async (tx) => {
      const now = new Date();
      let released = 0;
      for (const use of held) {
        if (await uses.releaseOne(tx, use, now)) released += 1;
      }
      return released;
    });
  },
};
