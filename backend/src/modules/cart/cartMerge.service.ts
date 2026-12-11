import { Prisma } from '@prisma/client';

import type { MergeStrategy } from '@shared/enums';
import type { CartMergeReportDto } from '@shared/types/cart';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction } from '../../events/outbox';
import {
  cartRepository,
  recentlyViewedRepository,
  wishlistRepository,
  type CartWithItems,
} from '../../repositories/cart.repository';
import { isUniqueViolation } from '../../utils/prismaErrors';
import { pricingFacade } from '../pricing/pricing.facade';

import { cartIdentity } from './cartIdentity';
import { roomFor } from './cartLimits';
import { cartPricingService } from './cartPricing.service';
import { cartService } from './cart.service';
import { cartValidationService } from './cartValidation.service';
import { writeCart, writeCartPair } from './cartWriter';
import { isLineSellable } from './lineFacts';
import { canonicalKeyOf, hashCustomization } from './lineKey';

/**
 * Folding a guest's cart into their account at login.
 *
 * Rules, in the order they are applied:
 *  - lines are matched by `lineKey`, so the same sofa in the same fabric is one line, not two;
 *  - SUM_QUANTITIES adds them and then clamps to maxOrderQty and to what is actually in stock,
 *    recording every clamp, with the limit that made it, so the UI can say what happened; a line
 *    with nothing in stock is left out (`skipped`, OUT_OF_STOCK);
 *  - the customer's coupon wins if it is still valid; otherwise the guest's is tried; otherwise the
 *    cart ends up with no coupon and a reason;
 *  - the most recently set pincode survives;
 *  - the guest cart is marked MERGED with `mergedIntoCartId`, never deleted by the merge; the cart
 *    clean-up deletes it `RETENTION_ANALYTICS_DAYS` after its last change (S8).
 *
 * Idempotent: running it twice produces the same cart, because the second run finds no guest cart
 * (the first released its owner key) and returns a no-op report. A guest cart the clean-up marked
 * ABANDONED is still the guest's, and merges as an ACTIVE one does (A-051).
 */

const EMPTY_REPORT = (cartId: string): CartMergeReportDto => ({
  merged: false,
  cartId,
  guestCartId: null,
  added: 0,
  incremented: 0,
  clamped: [],
  skipped: [],
  couponOutcome: 'NONE',
  couponReason: null,
  wishlistItemsMoved: 0,
  recentlyViewedMerged: 0,
});

export const cartMergeService = {
  async mergeGuestIntoCustomer(
    sessionId: string | null,
    customerId: string,
    strategy: MergeStrategy = 'SUM_QUANTITIES',
  ): Promise<CartMergeReportDto> {
    const customerCart = await cartService.getOrCreate({
      customerId,
      sessionId: null,
      isNewSession: false,
    });

    if (!sessionId) return EMPTY_REPORT(customerCart.id);

    const guestCart = await cartRepository.findActiveByOwnerKey(
      cartIdentity.ownerKey({ sessionId }),
    );

    const report: CartMergeReportDto = {
      ...EMPTY_REPORT(customerCart.id),
      guestCartId: guestCart?.id ?? null,
    };

    if (guestCart && (await this.mergeLines(guestCart, customerCart, strategy, report))) {
      report.merged = true;
      // Only the merge that took the guest cart judges its coupon, once its lines are in.
      await this.mergeCoupon(guestCart, customerCart, report);
    }

    report.wishlistItemsMoved = await this.mergeWishlists(sessionId, customerId);
    report.recentlyViewedMerged = await this.mergeRecentlyViewed(sessionId, customerId);

    return report;
  },

  /**
   * A-093 - the guest cart's lines move in ONE transaction that first takes the guest cart (ACTIVE
   * to MERGED, a predicated write) and then claims the account's cart (cartWriter's claim): of two
   * merges at once (two tabs, a doubled sign-in) one takes it and the other changes nothing, and a
   * failure part-way leaves the guest cart ACTIVE with nothing moved, for the next sign-in to
   * merge. The lines are read under both locks. False when another merge took the guest cart.
   */
  async mergeLines(
    guestCart: CartWithItems,
    customerCart: CartWithItems,
    strategy: MergeStrategy,
    report: CartMergeReportDto,
  ): Promise<boolean> {
    return writeCartPair(guestCart.id, customerCart.id, async (tx) => {
      const guestLines = await cartRepository.itemsOf(guestCart.id, tx);
      const lines = await cartRepository.linesOf(customerCart.id, tx);

      const [products, variants] = await Promise.all([
        cartRepository.findProductFacts([...new Set(guestLines.map((item) => item.productId))], tx),
        cartRepository.findVariantFacts(
          [...new Set(guestLines.map((item) => item.variantId))].filter(
            (id): id is string => id !== null,
          ),
          tx,
        ),
      ]);
      const productById = new Map(products.map((product) => [product.id, product]));
      const variantById = new Map(variants.map((variant) => [variant.id, variant]));

      for (const guestItem of guestLines) {
        const product = productById.get(guestItem.productId);
        const variant = guestItem.variantId ? variantById.get(guestItem.variantId) : undefined;

        if (!product || !isLineSellable(guestItem, product, variant)) {
          report.skipped.push({ lineKey: guestItem.lineKey, reason: 'PRODUCT_UNAVAILABLE' });
          continue;
        }

        // A-094 - matched by the key the formula gives today, so a line either cart stored under
        // the key that dropped nested customization keys still meets its twin.
        const key = canonicalKeyOf(guestItem);
        const match = lines.find((line) => canonicalKeyOf(line) === key);
        // A-097 - every line counts toward the cap, as for any other write to the cart.
        if (!match && lines.length >= env.CART_MAX_LINES) {
          report.skipped.push({ lineKey: guestItem.lineKey, reason: 'CART_FULL' });
          continue;
        }

        const requested = this.combine(strategy, match?.qty ?? 0, guestItem.qty);
        const inCart = (match?.saveState ?? guestItem.saveState) === 'IN_CART';
        const room = roomFor(
          inCart ? lines : [],
          { id: product.id, name: product.name, maxOrderQty: product.maxOrderQty },
          match?.id ?? null,
        );
        if (room.max < 1) {
          report.skipped.push({ lineKey: guestItem.lineKey, reason: 'MAX_ORDER_QTY' });
          continue;
        }

        // Stock limits only a line kept in stock (not made to order, no backorder). With none left
        // the guest's line is not merged, and the account's own line stays as it was.
        const available =
          variant && !product.isMadeToOrder && !variant.allowBackorder
            ? Math.max(variant.stockQty - variant.reservedQty, 0)
            : null;
        if (available === 0) {
          report.skipped.push({ lineKey: guestItem.lineKey, reason: 'OUT_OF_STOCK' });
          continue;
        }

        // A lowered line names the limit that lowered it: the stock left, or the most it may hold.
        const byStock = available !== null && available < room.max;
        const finalQty = Math.min(requested, byStock ? available : room.max);

        if (finalQty < requested) {
          report.clamped.push({
            lineKey: guestItem.lineKey,
            requestedQty: requested,
            finalQty,
            reason: byStock ? 'STOCK' : 'MAX_ORDER_QTY',
          });
        }

        if (match) {
          await cartRepository.updateItem(match.id, { qty: finalQty }, tx);
          match.qty = finalQty;
          report.incremented += 1;
          continue;
        }

        const created = await cartRepository.createItem(
          {
            cartId: customerCart.id,
            lineKey: key,
            productId: guestItem.productId,
            variantId: guestItem.variantId,
            qty: finalQty,
            selectedOptionsJson: guestItem.selectedOptionsJson,
            customizationJson: guestItem.customizationJson,
            customizationHash:
              key === guestItem.lineKey
                ? guestItem.customizationHash
                : hashCustomization(JSON.parse(guestItem.customizationJson!)),
            saveState: guestItem.saveState,
            addedUnitPricePaise: guestItem.addedUnitPricePaise,
            addedTotalPaise: guestItem.addedTotalPaise,
            lastUnitPricePaise: guestItem.lastUnitPricePaise,
            lastTotalPaise: guestItem.lastTotalPaise,
            productNameSnapshot: guestItem.productNameSnapshot,
            variantNameSnapshot: guestItem.variantNameSnapshot,
            skuSnapshot: guestItem.skuSnapshot,
            imageMediaIdSnapshot: guestItem.imageMediaIdSnapshot,
            note: guestItem.note,
            position: Math.max(-1, ...lines.map((line) => line.position)) + 1,
          },
          tx,
        );
        lines.push({
          id: created.id,
          lineKey: created.lineKey,
          productId: created.productId,
          variantId: created.variantId,
          qty: created.qty,
          saveState: created.saveState,
          position: created.position,
          productNameSnapshot: created.productNameSnapshot,
          selectedOptionsJson: created.selectedOptionsJson,
          customizationJson: created.customizationJson,
        });
        report.added += 1;
      }

      // The most recently set pincode survives.
      if (guestCart.pincode && guestCart.lastActivityAt >= customerCart.lastActivityAt) {
        await cartRepository.updateCart(customerCart.id, { pincode: guestCart.pincode }, tx);
      }

      await cartRepository.recordEvent(guestCart.id, 'MERGED_OUT', { into: customerCart.id }, tx);
      await cartRepository.recordEvent(
        customerCart.id,
        'MERGED_IN',
        { from: guestCart.id, added: report.added, incremented: report.incremented },
        tx,
      );
      await cartRepository.recount(customerCart.id, tx);
    });
  },

  combine(strategy: MergeStrategy, customerQty: number, guestQty: number): number {
    switch (strategy) {
      case 'KEEP_HIGHEST':
        return Math.max(customerQty, guestQty);
      case 'GUEST_WINS':
        return guestQty;
      case 'CUSTOMER_WINS':
        return customerQty > 0 ? customerQty : guestQty;
      case 'SUM_QUANTITIES':
      default:
        return customerQty + guestQty;
    }
  },

  /** The customer's coupon is tried first; the guest's is the fallback; neither survives invalid. */
  async mergeCoupon(
    guestCart: CartWithItems,
    customerCart: CartWithItems,
    report: CartMergeReportDto,
  ): Promise<void> {
    const merged = await cartService.reload(customerCart.id);
    // Each code with where it came from: the outcome names the cart whose coupon the account keeps,
    // never a position in this list (an account with no coupon leaves the guest's first).
    const candidates: { code: string; outcome: 'KEPT_CUSTOMER' | 'TOOK_GUEST' }[] = [];
    if (customerCart.couponCode) {
      candidates.push({ code: customerCart.couponCode, outcome: 'KEPT_CUSTOMER' });
    }
    if (guestCart.couponCode) {
      candidates.push({ code: guestCart.couponCode, outcome: 'TOOK_GUEST' });
    }

    if (candidates.length === 0) {
      report.couponOutcome = 'NONE';
      return;
    }

    // A-049 - judged against the lines that can still be bought, as every quote of the cart is.
    const request = cartPricingService.sellableRequest(
      merged,
      await cartValidationService.factsFor(merged),
      { includeCoupon: false },
    );
    if (request.items.length === 0) {
      // Nothing that can be bought to judge a coupon by: the account's own stays as it is.
      report.couponOutcome = customerCart.couponCode ? 'KEPT_CUSTOMER' : 'NONE';
      return;
    }

    for (const [index, candidate] of candidates.entries()) {
      const { code } = candidate;
      const result = await pricingFacade.validateCoupon(code, request).catch((error: unknown) => {
        logger.warn({ err: error, code }, 'coupon revalidation failed during merge');
        return null;
      });

      if (result?.valid) {
        // A-092 - a change to the account's cart is a claimed write; an unchanged code is none.
        if (result.code !== merged.couponCode) {
          await writeCart(customerCart.id, null, (tx) =>
            cartRepository.updateCart(customerCart.id, { couponCode: result.code }, tx),
          );
        }
        report.couponOutcome = candidate.outcome;
        report.couponReason = null;
        return;
      }

      if (index === candidates.length - 1) {
        report.couponOutcome = 'DROPPED';
        report.couponReason = result?.rejectionCode ?? 'COUPON_NOT_FOUND';
      }
    }

    if (report.couponOutcome === 'DROPPED') {
      const event = { reason: report.couponReason };
      if (!merged.couponCode) {
        await cartRepository.recordEvent(customerCart.id, 'COUPON_DROPPED', event);
        return;
      }
      await writeCart(customerCart.id, null, async (tx) => {
        await cartRepository.updateCart(customerCart.id, { couponCode: null }, tx);
        await cartRepository.recordEvent(customerCart.id, 'COUPON_DROPPED', event, tx);
      });
    }
  },

  /** Guest wishlist items land in the customer's default list, deduped by lineKey. */
  async mergeWishlists(sessionId: string, customerId: string): Promise<number> {
    const guestLists = await wishlistRepository.findForOwner({ customerId: null, sessionId });
    if (guestLists.length === 0) return 0;

    const { wishlistService } = await import('../wishlist/wishlist.service');
    const target = await wishlistService.defaultList({
      customerId,
      sessionId: null,
      isNewSession: false,
    });

    let moved = 0;
    for (const list of guestLists) {
      // A-129: the guest list's items move, it retires, and the products' counts are recounted
      // (a line the account already had now counts once), together.
      await runInTransaction(
        async (tx) => {
          for (const item of list.items) {
            await wishlistRepository.upsertItem(
              target.id,
              item.lineKey,
              {
                productId: item.productId,
                variantId: item.variantId,
                selectedOptionsJson: item.selectedOptionsJson,
                priority: item.priority,
                note: item.note,
                addedPricePaise: item.addedPricePaise,
                position: item.position,
              },
              tx,
            );
          }

          await wishlistRepository.softDelete(list.id, tx);
          await wishlistRepository.recount(target.id, tx);
          await catalogOutbox.wishlistCounts(
            tx,
            { type: 'Wishlist', id: target.id },
            await wishlistRepository.productIdsOn(list.id, tx),
          );
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
      moved += list.items.length;
    }

    return moved;
  },

  async mergeRecentlyViewed(sessionId: string, customerId: string): Promise<number> {
    const rows = await recentlyViewedRepository.findBySession(sessionId);
    let merged = 0;

    for (const row of rows) {
      try {
        if (await recentlyViewedRepository.reassign(row.id, customerId)) merged += 1;
      } catch (error) {
        if (!isUniqueViolation(error, 'customerId_productId')) throw error;
        // The account viewed it too: one row, at the later of the two views, counting both.
        await recentlyViewedRepository.foldInto(row, customerId);
      }
    }

    if (merged > 0) {
      await recentlyViewedRepository.trim({ customerId, sessionId: null }, env.RECENTLY_VIEWED_MAX);
    }
    return merged;
  },
};
