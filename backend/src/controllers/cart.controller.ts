import type { Request, Response } from 'express';

import { DEFAULT_WISHLIST_ID } from '@shared/constants';
import type { IdParam } from '@shared/schemas/common';
import type {
  AddressCreateInput,
  AddressDefaultQuery,
  AddressUpdateInput,
  AdminCartListQuery,
  CartAcknowledgePricesInput,
  CartAddItemInput,
  CartCouponInput,
  CartCleanupInput,
  CartMergeInput,
  CartPincodeInput,
  CartReorderInput,
  CartUpdateItemInput,
  CartValidateQuery,
  RecentlyViewedQuery,
  RecentlyViewedRecordInput,
  WishlistAddItemInput,
  WishlistCreateInput,
  WishlistMoveToCartInput,
  WishlistUpdateInput,
  WishlistUpdateItemInput,
} from '@shared/schemas/cart';

import { cartCleanupJob } from '../jobs/definitions';
import { PROCESS_OWNER, runJob } from '../jobs/jobRunner';
import { addressService } from '../modules/address/address.service';
import { auditService } from '../modules/auth/audit.service';
import { cartAdminService } from '../modules/cart/cartAdmin.service';
import { assertCleanupThresholds, cartCleanupRunning } from '../modules/cart/cartExpiry.service';
import { cartIdentity, type CartOwner } from '../modules/cart/cartIdentity';
import { cartMergeService } from '../modules/cart/cartMerge.service';
import { cartEmptyForCoupon, cartService } from '../modules/cart/cart.service';
import { cartValidationService } from '../modules/cart/cartValidation.service';
import { assertVersion } from '../modules/cart/cartWriter';
import { recentlyViewedService } from '../modules/cart/recentlyViewed.service';
import { wishlistService } from '../modules/wishlist/wishlist.service';
import type { CartWithItems } from '../repositories/cart.repository';
import { AppError } from '../utils/AppError';
import { currentDeadline } from '../utils/deadline';
import { ok, onSuccess, paginated } from '../utils/response';

/** R1 — thin: resolve the owner, call a service, answer through the one envelope. */

function customerIdOf(req: Request): string | null {
  return req.auth?.realm === 'CUSTOMER' ? req.auth.principalId : null;
}

function requireCustomer(req: Request): string {
  const customerId = customerIdOf(req);
  if (!customerId) throw new AppError(401, 'NOT_AUTHENTICATED', 'Sign in to continue');
  return customerId;
}

/**
 * A write path may mint a guest session. A-202: the cookie is written (minted or renewed) only once
 * the write has succeeded - a refused one stores nothing, so it must not keep the guest's rows
 * readable for longer than the retention purge measures (`lifecycle.repository` `liveGuestSessions`).
 */
function ownerForWrite(req: Request, res: Response): CartOwner {
  const owner = cartIdentity.resolve(req);
  if (!owner.customerId) onSuccess(res, () => cartIdentity.persist(res, owner));
  return owner;
}

const IF_MATCH = /^\s*(?:W\/)?"?(\d{1,9})"?\s*$/;

/**
 * BC-24: a write may name the cart version the shopper saw (`If-Match`). A-092: the write claims
 * that version in its own transaction (cartWriter), so of two writes made from one version exactly
 * one lands and the other is 409 CART_CONFLICT with `details.currentVersion`.
 */
function ifMatchOf(req: Request): number | null {
  const header = req.get('If-Match');
  if (header === undefined) return null;

  const match = IF_MATCH.exec(header);
  if (!match)
    throw AppError.validation('If-Match must be the cart version', { header: 'If-Match' });
  return Number(match[1]);
}

/**
 * A-095 - the options a write's answer is built with: the quote the shopper is shown is
 * remembered, and so are the prices of the lines this write changed (`seen`).
 */
function written(owner: CartOwner, seen: readonly string[] = []) {
  return { customerId: owner.customerId, afterWrite: { seen } };
}

/**
 * A cart request that cannot create a cart (A-066's class): only adding a line, setting a pincode
 * and applying a coupon open one. It acts on the owner's cart when there is one, recording a
 * guest's visit as opening it always has (A-114) and renewing the cookie once it succeeds (A-202).
 * With none it stores nothing, so it starts no guest session and renews no cookie either.
 */
async function existingCart(
  req: Request,
  res: Response,
): Promise<{ owner: CartOwner; cart: CartWithItems | null }> {
  const owner = cartIdentity.resolveExisting(req);
  const cart = await cartService.find(owner);
  if (cart && !owner.customerId) {
    await cartService.markGuestActive(owner, cart);
    onSuccess(res, () => cartIdentity.persist(res, owner));
  }
  return { owner, cart };
}

/** The cart a request that found none answers with: empty, at version 0, which `If-Match` meets. */
function noCart(owner: CartOwner, expectedVersion: number | null): CartWithItems {
  const empty = emptyCart(owner);
  assertVersion(empty, expectedVersion);
  return empty;
}

const lineNotFound = (lineId: string) =>
  AppError.notFound('That item is not in your cart', { lineId });

export const cartController = {
  /** A read never mints a cookie: a first-time visitor browsing away leaves no trace. */
  async get(req: Request, res: Response): Promise<void> {
    const owner = cartIdentity.resolveExisting(req);
    const cart = await cartService.find(owner);

    ok(res, await cartService.toDto(cart ?? emptyCart(owner), { customerId: owner.customerId }));
  },

  async summary(req: Request, res: Response): Promise<void> {
    const owner = cartIdentity.resolveExisting(req);
    ok(res, await cartService.summary(await cartService.find(owner)));
  },

  async addItem(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const input = req.body as CartAddItemInput;
    // A-066's class: an add refused for its product or options opens no cart.
    const line = await cartService.resolveLine(input);
    const cart = await cartService.getOrCreate(owner);
    const added = await cartService.addItem(cart, input, line);

    ok(res, await cartService.toDto(added.cart, written(owner, [added.lineId])), null, 201);
  },

  async updateItem(req: Request, res: Response): Promise<void> {
    const version = ifMatchOf(req);
    const { owner, cart } = await existingCart(req, res);
    const { lineId } = req.params as { lineId: string };
    if (!cart) {
      noCart(owner, version);
      throw lineNotFound(lineId);
    }

    const updated = await cartService.updateItem(
      cart,
      lineId,
      req.body as CartUpdateItemInput,
      version,
    );
    ok(res, await cartService.toDto(updated, written(owner, [lineId])));
  },

  async removeItem(req: Request, res: Response): Promise<void> {
    const version = ifMatchOf(req);
    const { owner, cart } = await existingCart(req, res);
    const { lineId } = req.params as { lineId: string };
    if (!cart) {
      noCart(owner, version);
      throw lineNotFound(lineId);
    }

    const updated = await cartService.removeItem(cart, lineId, version);
    ok(res, await cartService.toDto(updated, written(owner)));
  },

  saveState(saveState: 'IN_CART' | 'SAVED_FOR_LATER') {
    return async (req: Request, res: Response): Promise<void> => {
      const version = ifMatchOf(req);
      const { owner, cart } = await existingCart(req, res);
      const { lineId } = req.params as { lineId: string };
      if (!cart) {
        noCart(owner, version);
        throw lineNotFound(lineId);
      }

      const updated = await cartService.setSaveState(cart, lineId, saveState, version);
      ok(res, await cartService.toDto(updated, written(owner, [lineId])));
    };
  },

  async moveToWishlist(req: Request, res: Response): Promise<void> {
    const version = ifMatchOf(req);
    const { owner, cart: found } = await existingCart(req, res);
    const cart = found ?? noCart(owner, version);
    // Before the list is touched: a stale view is refused while nothing has moved yet.
    assertVersion(cart, version);
    const { lineId } = req.params as { lineId: string };

    const item = cart.items.find((line) => line.id === lineId);
    if (!item) throw lineNotFound(lineId);

    const { wishlistId } = (req.body ?? {}) as { wishlistId?: string };

    // A-092's class: off the cart and onto the list in one write, on the version the shopper saw.
    await wishlistService.moveFromCart(owner, wishlistId ?? null, cart, item, version);

    const updated = await cartService.reload(cart.id);
    ok(res, await cartService.toDto(updated, written(owner)));
  },

  async reorder(req: Request, res: Response): Promise<void> {
    const version = ifMatchOf(req);
    const { owner, cart } = await existingCart(req, res);
    if (!cart) {
      ok(res, await cartService.toDto(noCart(owner, version), { customerId: owner.customerId }));
      return;
    }

    const updated = await cartService.reorder(cart, (req.body as CartReorderInput).items, version);
    ok(res, await cartService.toDto(updated, written(owner)));
  },

  async clear(req: Request, res: Response): Promise<void> {
    const version = ifMatchOf(req);
    const { owner, cart } = await existingCart(req, res);
    if (!cart) {
      ok(res, await cartService.toDto(noCart(owner, version), { customerId: owner.customerId }));
      return;
    }

    const updated = await cartService.clear(cart, version);
    ok(res, await cartService.toDto(updated, written(owner)));
  },

  async setPincode(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const cart = await cartService.getOrCreate(owner);

    const updated = await cartService.setPincode(
      cart,
      (req.body as CartPincodeInput).pincode,
      ifMatchOf(req),
    );
    ok(res, await cartService.toDto(updated, written(owner)));
  },

  async applyCoupon(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    // A-066's class: a coupon needs something to apply to, so it opens no cart.
    const cart = await cartService.find(owner);
    if (!cart) throw cartEmptyForCoupon();
    await cartService.markGuestActive(owner, cart);

    const outcome = await cartService.applyCoupon(
      cart,
      (req.body as CartCouponInput).code,
      ifMatchOf(req),
    );
    const updated = await cartService.reload(cart.id);

    // One envelope everywhere: a rejection rides on the cart's own `coupon` field.
    ok(res, await cartService.toDto(updated, { ...written(owner), coupon: outcome }));
  },

  async removeCoupon(req: Request, res: Response): Promise<void> {
    const version = ifMatchOf(req);
    const { owner, cart } = await existingCart(req, res);
    if (!cart) {
      ok(res, await cartService.toDto(noCart(owner, version), { customerId: owner.customerId }));
      return;
    }

    const updated = await cartService.removeCoupon(cart, version);
    ok(res, await cartService.toDto(updated, written(owner)));
  },

  /** A-095 - the shopper has seen the new prices: `priceChanges` measures from them from now on. */
  async acknowledgePrices(req: Request, res: Response): Promise<void> {
    const version = ifMatchOf(req);
    const { owner, cart } = await existingCart(req, res);
    if (!cart) {
      ok(res, await cartService.toDto(noCart(owner, version), { customerId: owner.customerId }));
      return;
    }

    const { lineIds } = req.body as CartAcknowledgePricesInput;
    const updated = await cartService.acknowledgePrices(cart, lineIds, owner.customerId, version);
    ok(res, await cartService.toDto(updated, { customerId: owner.customerId }));
  },

  async validate(req: Request, res: Response): Promise<void> {
    const { owner, cart } = await existingCart(req, res);
    const { autoFix } = req.query as unknown as CartValidateQuery;

    // An empty cart has nothing to fix: its validation writes nothing, whatever `autoFix` says.
    const result = await cartValidationService.validate(cart ?? emptyCart(owner), {
      autoFix,
      customerId: owner.customerId,
    });

    ok(res, result);
  },

  /** Explicit merge. The login flow calls the same service automatically. */
  async merge(req: Request, res: Response): Promise<void> {
    const customerId = requireCustomer(req);
    const guest = cartIdentity.resolveExisting({ ...req, auth: undefined } as Request);
    const { strategy } = req.body as CartMergeInput;

    const report = await cartMergeService.mergeGuestIntoCustomer(
      guest.sessionId,
      customerId,
      strategy,
    );

    // The guest cookie has served its purpose; keeping it would resurrect an empty guest cart.
    if (report.merged) cartIdentity.clear(res);

    ok(res, report);
  },
};

export const wishlistController = {
  /**
   * A-201 - a read stores no list. A-202, A-114 - so it writes a guest's cookie (on success) only
   * when it stands for the session's activity: the session's stored lists, whose visit `list`
   * records, or a first visit, which has nothing stored that the cookie could outlive (and whose
   * first saves then share one session). A session that keeps no list keeps its cookie as it was.
   */
  async list(req: Request, res: Response): Promise<void> {
    const owner = cartIdentity.resolve(req);
    const lists = await wishlistService.list(owner);
    if (!owner.customerId && (owner.isNewSession || lists[0]!.id !== DEFAULT_WISHLIST_ID)) {
      onSuccess(res, () => cartIdentity.persist(res, owner));
    }
    ok(res, lists);
  },

  async create(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    ok(res, await wishlistService.create(owner, req.body as WishlistCreateInput), null, 201);
  },

  async update(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const { id } = req.params as unknown as IdParam;
    ok(res, await wishlistService.update(owner, id, req.body as WishlistUpdateInput));
  },

  async remove(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const { id } = req.params as unknown as IdParam;
    await wishlistService.remove(owner, id);
    ok(res, { deleted: true });
  },

  async addItem(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const { id } = req.params as unknown as IdParam;
    ok(res, await wishlistService.addItem(owner, id, req.body as WishlistAddItemInput), null, 201);
  },

  async updateItem(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const { id, itemId } = req.params as { id: string; itemId: string };
    ok(
      res,
      await wishlistService.updateItem(owner, id, itemId, req.body as WishlistUpdateItemInput),
    );
  },

  async removeItem(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const { id, itemId } = req.params as { id: string; itemId: string };
    ok(res, await wishlistService.removeItem(owner, id, itemId));
  },

  async moveToCart(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const { id, itemId } = req.params as { id: string; itemId: string };
    ok(
      res,
      await wishlistService.moveToCart(owner, id, itemId, req.body as WishlistMoveToCartInput),
    );
  },

  async share(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const { id } = req.params as unknown as IdParam;
    ok(res, await wishlistService.share(owner, id));
  },

  async revokeShare(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const { id } = req.params as unknown as IdParam;
    await wishlistService.revokeShare(owner, id);
    ok(res, { revoked: true });
  },

  async shared(req: Request, res: Response): Promise<void> {
    const { token } = req.params as { token: string };
    ok(res, await wishlistService.bySharedToken(token));
  },
};

export const addressController = {
  async list(req: Request, res: Response): Promise<void> {
    ok(res, await addressService.list(requireCustomer(req)));
  },

  async get(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    ok(res, await addressService.get(requireCustomer(req), id));
  },

  async create(req: Request, res: Response): Promise<void> {
    ok(
      res,
      await addressService.create(requireCustomer(req), req.body as AddressCreateInput),
      null,
      201,
    );
  },

  async update(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    ok(res, await addressService.update(requireCustomer(req), id, req.body as AddressUpdateInput));
  },

  async remove(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    await addressService.remove(requireCustomer(req), id);
    ok(res, { deleted: true });
  },

  async setDefault(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    const { usage } = req.query as unknown as AddressDefaultQuery;
    ok(res, await addressService.setDefault(requireCustomer(req), id, usage));
  },

  async lookupPincode(req: Request, res: Response): Promise<void> {
    const { pincode } = req.params as { pincode: string };
    ok(res, await addressService.lookupPincode(pincode));
  },
};

export const recentlyViewedController = {
  async list(req: Request, res: Response): Promise<void> {
    const owner = cartIdentity.resolveExisting(req);
    const { limit } = req.query as unknown as RecentlyViewedQuery;
    ok(res, await recentlyViewedService.list(owner, limit));
  },

  async clear(req: Request, res: Response): Promise<void> {
    const owner = cartIdentity.resolveExisting(req);
    ok(res, { cleared: await recentlyViewedService.clear(owner) });
  },

  /** A-169: the PDP beacon; records against whoever is browsing, guest or customer. */
  async record(req: Request, res: Response): Promise<void> {
    const owner = ownerForWrite(req, res);
    const { productId, variantId } = req.body as RecentlyViewedRecordInput;

    await recentlyViewedService.record(owner, productId, variantId ?? null);
    ok(res, { recorded: true }, null, 202);
  },
};

export const adminCartController = {
  async list(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as AdminCartListQuery;
    const page = await cartAdminService.list(query);
    paginated(res, page.items, { page: page.page, limit: page.limit, total: page.total });
  },

  async stats(_req: Request, res: Response): Promise<void> {
    ok(res, await cartAdminService.stats());
  },

  async detail(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    ok(res, await cartAdminService.detail(id));
  },

  /**
   * Deprecated (A-172): the job form's `carts.cleanup` replaces it. The clean-up now - or, with
   * `dryRun`, what it would change, changing nothing - as the `cart-cleanup` job's own run under
   * its lease, so it never runs beside the hourly one (409 CART_CLEANUP_RUNNING), and within this
   * request's deadline (S7): the hourly run does what did not fit (`unfinished`). A-128: a real
   * run, which no transaction can hold, writes its audit row before it starts (none, no run) and
   * its outcome after; a dry run changes nothing and writes none.
   */
  async cleanup(req: Request, res: Response): Promise<void> {
    const input = req.body as CartCleanupInput;
    assertCleanupThresholds(input);
    const dryRun = input.dryRun ?? false;
    const deadline = currentDeadline();

    const clean = async () => {
      const run = await runJob(cartCleanupJob, {
        owner: `admin:${req.auth?.principalId ?? 'unknown'}@${PROCESS_OWNER}`,
        force: true,
        preview: dryRun,
        input: {
          dryRun,
          ...(input.abandonAfterHours === undefined
            ? {}
            : { abandonAfterHours: input.abandonAfterHours }),
          ...(input.expireGuestAfterDays === undefined
            ? {}
            : { expireGuestAfterDays: input.expireGuestAfterDays }),
          ...(deadline ? { stopAt: Date.now() + Math.floor(deadline.remainingMs() * 0.8) } : {}),
        },
      });
      if (!run.ran || !run.result) throw cartCleanupRunning();
      return run.result;
    };

    const result = dryRun
      ? await clean()
      : await auditService.attempt(
          req,
          {
            action: 'UPDATE',
            entity: 'Cart',
            entityId: null,
            entityLabel: 'Cart clean-up',
            meta: { thresholds: input },
          },
          clean,
          (cleanup) => ({ cleanup }),
        );
    ok(res, result);
  },

  async wishlistStats(_req: Request, res: Response): Promise<void> {
    ok(res, await cartAdminService.wishlistStats());
  },

  async customerCart(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    ok(res, await cartAdminService.forCustomer(id));
  },
};

/** The shape a visitor who has never written anything sees. Nothing is persisted for them. */
function emptyCart(owner: CartOwner): CartWithItems {
  const now = new Date();

  return {
    id: 'anonymous',
    customerId: owner.customerId,
    sessionId: owner.sessionId,
    status: 'ACTIVE',
    activeOwnerKey: null,
    channel: 'WEB',
    currency: 'INR',
    couponCode: null,
    pincode: null,
    customerGroupIdSnapshot: null,
    itemCount: 0,
    quantityTotal: 0,
    lastQuotedTotalPaise: null,
    lastQuoteContextHash: null,
    lastQuotedAt: null,
    lastActivityAt: now,
    expiresAt: null,
    mergedIntoCartId: null,
    convertedOrderId: null,
    notesJson: null,
    version: 0,
    createdAt: now,
    updatedAt: now,
    items: [],
  };
}
