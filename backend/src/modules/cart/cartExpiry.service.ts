import type { CartCleanupReportDto } from '@shared/types/cart';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { cartRepository } from '../../repositories/cart.repository';
import { liveGuestSessions } from '../../repositories/lifecycle.repository';

import { GUEST_ACTIVITY_STEP_MS } from './cartIdentity';

/**
 * Cart lifecycle.
 *
 * ACTIVE -> ABANDONED after `CART_ABANDON_AFTER_HOURS` of silence. A-051: owners keep their carts.
 * An ABANDONED cart stays its owner's (its key is kept) and their next write makes it ACTIVE again;
 * a customer's cart never expires because it is idle; a guest's expires (its key released) only
 * once no browser can open it: nothing of its guest session was stored for the cookie's lifetime
 * (`CART_GUEST_TTL_DAYS`) and a day, the rule the retention purge reads (A-114). A CONVERTED cart
 * is never touched: it is the history behind an order.
 *
 * Invoked from the admin cleanup route today; Prompt 17 can schedule the same entry point.
 */

const BATCH = 500;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const cartExpiryService = {
  async markAbandoned(olderThan: Date): Promise<number> {
    const stale = await cartRepository.findStale('ACTIVE', olderThan, BATCH);

    let count = 0;
    for (const cart of stale.filter((row) => row.itemCount > 0)) {
      if (await cartRepository.markAbandoned(cart.id, olderThan)) count += 1;
    }
    return count;
  },

  /** Guests' carts whose session stored nothing since `idleBefore`: no browser can open them. */
  async expire(idleBefore: Date): Promise<number> {
    // `lastActivityAt` never runs ahead of `updatedAt`, so this reads every candidate.
    const stale = [
      ...(await cartRepository.findStale('ABANDONED', idleBefore, BATCH)),
      ...(await cartRepository.findStale('ACTIVE', idleBefore, BATCH)),
    ].filter(
      (cart) =>
        cart.customerId === null && cart.activeOwnerKey !== null && cart.updatedAt < idleBefore,
    );
    const live = await liveGuestSessions(
      stale.map((cart) => cart.sessionId),
      idleBefore,
    );

    let count = 0;
    for (const cart of stale) {
      if (cart.sessionId !== null && live.has(cart.sessionId)) continue;
      if (await cartRepository.markExpired(cart.id, idleBefore)) count += 1;
    }
    return count;
  },

  async cleanup(
    options: {
      abandonAfterHours?: number;
      expireGuestAfterDays?: number;
      /** A-051: a customer's cart never expires because it is idle; accepted and not read. */
      expireCustomerAfterDays?: number;
    } = {},
  ): Promise<CartCleanupReportDto> {
    const now = Date.now();

    const abandoned = await this.markAbandoned(
      new Date(now - (options.abandonAfterHours ?? env.CART_ABANDON_AFTER_HOURS) * HOUR_MS),
    );

    // The cookie lives the guest TTL from the request that last slid it, and that request stored
    // something no more than a step before (cartIdentity `guestSessionsIdleBefore`).
    const guestDays = options.expireGuestAfterDays ?? env.CART_GUEST_TTL_DAYS;
    const expired = await this.expire(new Date(now - guestDays * DAY_MS - GUEST_ACTIVITY_STEP_MS));

    logger.debug({ abandoned, expired }, 'cart cleanup finished');
    return { abandoned, expired };
  },
};
