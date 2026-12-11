import type { CartStatus } from '@shared/enums';
import type { CartCleanupReportDto } from '@shared/types/cart';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { cartRepository, type CartCursor, type IdleCart } from '../../repositories/cart.repository';
import { liveGuestSessions } from '../../repositories/lifecycle.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';

import { GUEST_ACTIVITY_STEP_MS } from './cartIdentity';

/**
 * The cart clean-up (E3): the `cart-cleanup` job the worker runs every hour
 * (src/jobs/definitions.ts), and the admin's run of it now.
 *
 * A-051 - owners keep their carts. A cart with lines untouched for `CART_ABANDON_AFTER_HOURS` is
 * marked ABANDONED and stays its owner's: its key is kept, and their next write makes it ACTIVE
 * again. A customer's cart never expires because it is idle. A guest's expires (its key released)
 * only once no browser can open it: nothing of its guest session - a cart, a list, an item, a
 * product viewed - was stored for the cookie's lifetime (`CART_GUEST_TTL_DAYS`) and a day, the
 * rule the retention purge reads (A-114). A CONVERTED cart is never touched: it is the history
 * behind an order.
 *
 * A-116 - each step reads its candidates in bounded pages, oldest first, each page starting after
 * the last cart of the one before, so carts it leaves as they are never hold back the rest. Each
 * cart changes in its own transaction, re-checking what made it a candidate; a cart whose change
 * fails is logged and counted, and the run goes on (the next one tries it again). Between pages
 * the run renews its lease (`keepAlive`), and it takes no page at or after `stopAt`, reporting
 * `unfinished`.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A page when the caller names none; the job passes its batch. */
const DEFAULT_PAGE = 500;

export interface CartCleanupOptions {
  abandonAfterHours?: number;
  expireGuestAfterDays?: number;
  /** A-051: a customer's cart never expires because it is idle; accepted and not read. */
  expireCustomerAfterDays?: number;
  /** Carts per page (the job's batch). */
  batchSize?: number;
  /** Between pages: renews the job's lease, and throws once the run has lost it. */
  keepAlive?: () => Promise<void>;
  /** No page starts at or after this instant (epoch ms); what is left waits for the next run. */
  stopAt?: number;
}

export type CartCleanupRun = Required<CartCleanupReportDto>;

/**
 * A-172 - the admin's run of the clean-up meets the hourly one: it takes the same lease, so the
 * click is refused and changes nothing.
 */
export function cartCleanupRunning(): AppError {
  return new AppError(
    409,
    'CART_CLEANUP_RUNNING',
    'The cart clean-up is running right now. Try again in a few minutes.',
  );
}

/** The run's time is up: what is left waits for the next run. */
class OutOfTime extends Error {}

/** Every page of `statuses`' carts untouched since `idleBefore`, oldest first, in turn. */
async function eachIdlePage(
  statuses: readonly CartStatus[],
  idleBefore: Date,
  options: CartCleanupOptions,
  visit: (page: IdleCart[]) => Promise<void>,
): Promise<void> {
  const take = options.batchSize ?? DEFAULT_PAGE;

  for (const status of statuses) {
    let after: CartCursor | null = null;
    for (;;) {
      if (options.stopAt !== undefined && Date.now() >= options.stopAt) throw new OutOfTime();
      await options.keepAlive?.();

      const page = await cartRepository.idlePage(status, idleBefore, after, take);
      if (page.length > 0) await visit(page);
      if (page.length < take) break;
      const last = page[page.length - 1]!;
      after = { at: last.lastActivityAt, id: last.id };
    }
  }
}

export const cartExpiryService = {
  async cleanup(options: CartCleanupOptions = {}): Promise<CartCleanupRun> {
    const now = clock.now().getTime();
    const run: CartCleanupRun = { abandoned: 0, expired: 0, unfinished: false, failed: 0 };

    /** One cart's change: a failure is logged and counted, never the run's. */
    const attempt = async (cartId: string, change: () => Promise<boolean>): Promise<boolean> => {
      try {
        return await change();
      } catch (error) {
        run.failed += 1;
        logger.error({ err: error, cartId }, 'cart clean-up could not change a cart; it goes on');
        return false;
      }
    };

    const abandonBefore = new Date(
      now - (options.abandonAfterHours ?? env.CART_ABANDON_AFTER_HOURS) * HOUR_MS,
    );
    // The cookie lives the guest TTL from the request that last slid it, and that request stored
    // something no more than a step before (cartIdentity `guestSessionsIdleBefore`).
    const guestIdleBefore = new Date(
      now -
        (options.expireGuestAfterDays ?? env.CART_GUEST_TTL_DAYS) * DAY_MS -
        GUEST_ACTIVITY_STEP_MS,
    );

    try {
      await eachIdlePage(['ACTIVE'], abandonBefore, options, async (page) => {
        for (const cart of page) {
          if (cart.itemCount === 0) continue;
          if (await attempt(cart.id, () => cartRepository.markAbandoned(cart.id, abandonBefore))) {
            run.abandoned += 1;
          }
        }
      });

      // `lastActivityAt` never runs ahead of `updatedAt`, so these pages hold every candidate.
      await eachIdlePage(['ACTIVE', 'ABANDONED'], guestIdleBefore, options, async (page) => {
        const guests = page.filter(
          (cart) =>
            cart.customerId === null &&
            cart.activeOwnerKey !== null &&
            cart.updatedAt < guestIdleBefore,
        );
        if (guests.length === 0) return;

        const live = await liveGuestSessions(
          guests.map((cart) => cart.sessionId),
          guestIdleBefore,
        );
        for (const cart of guests) {
          if (cart.sessionId !== null && live.has(cart.sessionId)) continue;
          if (await attempt(cart.id, () => cartRepository.markExpired(cart.id, guestIdleBefore))) {
            run.expired += 1;
          }
        }
      });
    } catch (error) {
      if (!(error instanceof OutOfTime)) throw error;
      run.unfinished = true;
    }

    logger.debug({ ...run }, 'cart clean-up finished');
    return run;
  },
};
