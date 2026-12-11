import type { CartStatus } from '@shared/enums';
import type { CartCleanupReportDto } from '@shared/types/cart';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import {
  cartRepository,
  FINISHED_CART_STATUSES,
  isPastUse,
  type CartCursor,
  type IdleCart,
} from '../../repositories/cart.repository';
import { liveGuestSessions } from '../../repositories/lifecycle.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';

import { GUEST_ACTIVITY_STEP_MS, guestSessionsIdleBefore } from './cartIdentity';

/**
 * The cart clean-up (E3): the `cart-cleanup` job the worker runs every hour
 * (src/jobs/definitions.ts), and the admin's run of it now.
 *
 * A-051 - owners keep their carts. A cart with lines untouched for `CART_ABANDON_AFTER_HOURS` is
 * marked ABANDONED and stays its owner's: its key is kept, and their next write makes it ACTIVE
 * again. A customer's cart never expires because it is idle. A guest's expires (its key released)
 * only once no browser can open it: nothing of its guest session - a cart, a list, an item, a
 * product viewed - was stored for the cookie's lifetime (`CART_GUEST_TTL_DAYS`) and a day, the
 * rule the retention purge reads (A-114). A CONVERTED cart is never marked: it is the cart an order
 * was placed from.
 *
 * S8 - a cart no one can open any more (EXPIRED, MERGED into an account at sign-in, or unlinked
 * when its account was closed) is deleted with its lines and events `RETENTION_ANALYTICS_DAYS`
 * after its last change: the abandonment figures read it until then. A-254 - so is a CONVERTED
 * cart, a guest's or a customer's, `RETENTION_ANALYTICS_DAYS` after its conversion: its order holds
 * its own lines and addresses and is the record of what was bought. Never one changed inside the
 * guest window, however short that retention: the retention purge reads a guest's carts as the
 * session's activity before it forgets that guest's lists and views (A-114).
 *
 * A-116 - each step reads its candidates in bounded pages, oldest first, each page starting after
 * the last cart of the one before, so carts it leaves as they are never hold back the rest. Each
 * cart changes in its own transaction, re-checking what made it a candidate; a cart whose change
 * fails is logged and counted, and the run goes on (the next one tries it again). Between pages
 * the run renews its lease (`keepAlive`), and it takes no page at or after `stopAt`, reporting
 * `unfinished`.
 *
 * A-172 - a dry run reads as a run does and changes nothing: it answers the counts (and the oldest
 * carts of each) the real run after it reports.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A page when the caller names none; the job passes its batch. */
const DEFAULT_PAGE = 500;
/** A-172 - the carts a report names of each it counts. */
const SAMPLE_SIZE = 10;

export interface CartCleanupOptions {
  /** A-172 - count what a run would change now, and change nothing. */
  dryRun?: boolean;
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

/**
 * A-172 - a run asked for now may wait longer than the server's thresholds, never less: a cart is
 * not abandoned sooner than `CART_ABANDON_AFTER_HOURS` after its last change, and a guest's cart
 * does not expire while a cookie issued `CART_GUEST_TTL_DAYS` ago could still open it (A-051).
 * 422 with the field and the least it may be.
 */
export function assertCleanupThresholds(options: {
  abandonAfterHours?: number | undefined;
  expireGuestAfterDays?: number | undefined;
}): void {
  const hours = env.CART_ABANDON_AFTER_HOURS;
  if (options.abandonAfterHours !== undefined && options.abandonAfterHours < hours) {
    throw AppError.validation(
      `A cart is marked abandoned ${hours} hours after its last change at the soonest.`,
      { field: 'abandonAfterHours', min: hours },
    );
  }
  const days = env.CART_GUEST_TTL_DAYS;
  if (options.expireGuestAfterDays !== undefined && options.expireGuestAfterDays < days) {
    throw AppError.validation(
      `A guest's cart expires ${days} days after their last visit at the soonest: until then their browser can still open it.`,
      { field: 'expireGuestAfterDays', min: days },
    );
  }
}

/** The run's time is up: what is left waits for the next run. */
class OutOfTime extends Error {}

/**
 * The `SAMPLE_SIZE` oldest carts counted, in `(lastActivityAt, id)` order: what a dry run names is
 * what the real run after it names, whichever step and page each was counted in.
 */
class Sample {
  private readonly kept: { at: number; id: string }[] = [];

  add(cart: IdleCart): void {
    this.kept.push({ at: cart.lastActivityAt.getTime(), id: cart.id });
    this.kept.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    this.kept.length = Math.min(this.kept.length, SAMPLE_SIZE);
  }

  ids(): string[] {
    return this.kept.map((entry) => entry.id);
  }
}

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
    const now = clock.now();
    const dryRun = options.dryRun ?? false;
    const counted = { abandoned: new Sample(), expired: new Sample(), deleted: new Sample() };
    const run: CartCleanupRun = {
      abandoned: 0,
      expired: 0,
      deleted: 0,
      dryRun,
      unfinished: false,
      failed: 0,
      sample: { abandoned: [], expired: [], deleted: [] },
    };

    /**
     * One cart's change - in a dry run, none: the cart qualified when it was read, which is what
     * the change re-checks. A failure is logged and counted, never the run's.
     */
    const attempt = async (cartId: string, change: () => Promise<boolean>): Promise<boolean> => {
      if (dryRun) return true;
      try {
        return await change();
      } catch (error) {
        run.failed += 1;
        logger.error({ err: error, cartId }, 'cart clean-up could not change a cart; it goes on');
        return false;
      }
    };

    const abandonBefore = new Date(
      now.getTime() - (options.abandonAfterHours ?? env.CART_ABANDON_AFTER_HOURS) * HOUR_MS,
    );
    // The cookie lives the guest TTL from the request that last slid it, and that request stored
    // something no more than a step before (cartIdentity `guestSessionsIdleBefore`).
    const guestIdleBefore = new Date(
      now.getTime() -
        (options.expireGuestAfterDays ?? env.CART_GUEST_TTL_DAYS) * DAY_MS -
        GUEST_ACTIVITY_STEP_MS,
    );
    const deleteBefore = new Date(
      Math.min(
        now.getTime() - env.RETENTION_ANALYTICS_DAYS * DAY_MS,
        guestSessionsIdleBefore(now).getTime(),
      ),
    );

    try {
      await eachIdlePage(['ACTIVE'], abandonBefore, options, async (page) => {
        for (const cart of page) {
          if (cart.itemCount === 0) continue;
          if (await attempt(cart.id, () => cartRepository.markAbandoned(cart.id, abandonBefore))) {
            run.abandoned += 1;
            counted.abandoned.add(cart);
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
            counted.expired.add(cart);
            // A dry run changes nothing, so the next step would not see this cart finished: what
            // the real run expires (keeping `updatedAt`) and then deletes is counted here.
            if (dryRun && cart.updatedAt < deleteBefore) {
              run.deleted += 1;
              counted.deleted.add(cart);
            }
          }
        }
      });

      await eachIdlePage(FINISHED_CART_STATUSES, deleteBefore, options, async (page) => {
        for (const cart of page) {
          if (!isPastUse(cart) || cart.updatedAt >= deleteBefore) continue;
          if (await attempt(cart.id, () => cartRepository.deleteFinished(cart.id, deleteBefore))) {
            run.deleted += 1;
            counted.deleted.add(cart);
          }
        }
      });
    } catch (error) {
      if (!(error instanceof OutOfTime)) throw error;
      run.unfinished = true;
    }

    run.sample = {
      abandoned: counted.abandoned.ids(),
      expired: counted.expired.ids(),
      deleted: counted.deleted.ids(),
    };
    logger.debug({ ...run }, 'cart clean-up finished');
    return run;
  },
};
