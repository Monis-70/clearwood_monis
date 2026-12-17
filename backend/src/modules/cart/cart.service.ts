import type { SaveState } from '@shared/enums';
import type { CartAddItemInput, CartUpdateItemInput } from '@shared/schemas/cart';
import type {
  CartCouponDto,
  CartDeliveryDto,
  CartDto,
  CartLineDto,
  CartLineOptionDto,
  CartSummaryDto,
} from '@shared/types/cart';
import type { LineBreakdown } from '@shared/types/pricing';

import { env } from '../../config/env';
import { outbox, type OutboxTx } from '../../events/outbox';
import { cartRepository, type CartWithItems } from '../../repositories/cart.repository';
import { storefrontRepository } from '../../repositories/storefront.repository';
import { AppError } from '../../utils/AppError';
import { galleryResolver } from '../media/gallery.resolver';
import { pricingContextLoader } from '../pricing/pricingContext.loader';
import { pricingFacade } from '../pricing/pricing.facade';
import { shippingService } from '../pricing/shipping.service';
import { optionAvailabilityService } from '../storefront/optionAvailability.service';

import type { CartOwner } from './cartIdentity';
import { cartIdentity, isGuestActivityStale } from './cartIdentity';
import { assertCustomizationBounded, qtyLimit, roomFor, tooManyLines } from './cartLimits';
import { cartPricingService, parseOptions } from './cartPricing.service';
import { cartValidationService, type LineFacts } from './cartValidation.service';
import { assertVersion, writeCart } from './cartWriter';
import { isLineSellable } from './lineFacts';
import { buildLineKey, canonicalKeyOf, hashCustomization } from './lineKey';

/**
 * The cart.
 *
 * Two invariants this file exists to hold:
 *  - RULE 1: nothing here computes money. Every read re-quotes through the Prompt 6 engine and
 *    returns that breakdown verbatim.
 *  - one cart per owner, guaranteed by the unique index on `Cart.activeOwnerKey`. Concurrent
 *    first requests race at the database and exactly one insert wins; the losers re-read. The key
 *    stays on the cart while it is ACTIVE, and while it is ABANDONED (idle: A-051).
 */

const CONFLICT_RETRIES = 5;

/** An add request turned into a concrete line (`resolveLine`), before any cart is touched. */
export interface ResolvedLine {
  productId: string;
  productName: string;
  productSlug: string;
  variantId: string | null;
  variantName: string | null;
  sku: string;
  imageMediaId: string | null;
  optionValueIds: string[];
  customizationHash: string | null;
  minOrderQty: number;
  maxOrderQty: number | null;
  unitPricePaise: number;
  lineKey: string;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002'
  );
}

/** A coupon needs a line it could apply to: a cart with none, or no cart at all, is refused. */
export function cartEmptyForCoupon(): AppError {
  return new AppError(422, 'CART_EMPTY', 'Add something to your cart before using a coupon');
}

export const cartService = {
  /**
   * Returns the owner's ACTIVE cart, creating one if needed.
   *
   * The unique index does the arbitration: two simultaneous first requests both attempt an insert,
   * one succeeds, the other catches P2002 and reads the winner. Exactly one ACTIVE cart exists
   * afterwards, with no advisory lock and no read-then-write window.
   */
  async getOrCreate(owner: CartOwner): Promise<CartWithItems> {
    const activeOwnerKey = cartIdentity.ownerKey(owner);

    for (let attempt = 0; attempt < CONFLICT_RETRIES; attempt += 1) {
      const existing = await cartRepository.findActiveByOwnerKey(activeOwnerKey);
      if (existing) {
        await this.markGuestActive(owner, existing);
        return existing;
      }

      try {
        const cart = await cartRepository.create({
          customerId: owner.customerId,
          sessionId: owner.sessionId,
          activeOwnerKey,
          channel: 'WEB',
          expiresAt: this.expiryFor(owner),
        });
        await cartRepository.recordEvent(cart.id, 'CREATED', {
          owner: owner.customerId ? 'CUSTOMER' : 'GUEST',
        });
        return cart;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // Somebody else created it a microsecond earlier; loop and read theirs.
      }
    }

    const winner = await cartRepository.findActiveByOwnerKey(activeOwnerKey);
    if (winner) return winner;

    throw new AppError(409, 'CART_CONFLICT', 'Could not open a cart — try again');
  },

  /** Read-only: never creates a cart, so a GET by a first-time visitor sets no cookie. */
  async find(owner: Pick<CartOwner, 'customerId' | 'sessionId'>): Promise<CartWithItems | null> {
    if (!owner.customerId && !owner.sessionId) return null;
    return cartRepository.findActiveByOwnerKey(cartIdentity.ownerKey(owner));
  },

  /**
   * A-114 - every guest request that opens the cart and succeeds slides the guest's cookie (A-202),
   * so it is the session's activity even when it changes nothing (validating, starting a
   * checkout). Recorded at most once a step: the retention purge measures a guest session by what
   * it stored, and must never forget what a live cookie can still read.
   */
  async markGuestActive(owner: Pick<CartOwner, 'customerId'>, cart: CartWithItems): Promise<void> {
    if (owner.customerId || !isGuestActivityStale(cart.updatedAt)) return;
    await cartRepository.markSeen(cart.id);
  },

  expiryFor(owner: { customerId: string | null }): Date {
    const days = owner.customerId ? env.CART_CUSTOMER_TTL_DAYS : env.CART_GUEST_TTL_DAYS;
    return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  },

  /* ------------------------------------------------------------- mutations */

  /**
   * Answers the cart and the line the add made or topped up (A-095: the line the shopper changed).
   * A-066's class: the caller may resolve the line first (`resolveLine`), so an add it refuses (an
   * unknown product, an option it does not sell) is refused before any cart is opened for it.
   */
  async addItem(
    cart: CartWithItems,
    input: CartAddItemInput,
    line?: ResolvedLine,
  ): Promise<{ cart: CartWithItems; lineId: string }> {
    const resolved = line ?? (await this.resolveLine(input));
    const product = {
      id: resolved.productId,
      name: resolved.productName,
      maxOrderQty: resolved.maxOrderQty,
    };

    // A-129: the line, the cart's count, the add's event row and the counter it moves commit
    // together. Prompt 7 left ProductStat.cartAddCount at zero on purpose; this is where it starts
    // moving, once per add: the counter's row is keyed on the event row. A-092/A-096: on the cart's
    // claim, so a simultaneous add of this line waits for this one, then tops it up. A-097: the
    // limits are decided on the lines read under that claim.
    const lineId = await writeCart(cart.id, null, async (tx) => {
      const lines = await cartRepository.linesOf(cart.id, tx);
      // A-094 - a line stored before the hash read nested keys is the same line when its own
      // customization canonically is this one: it is found, and moves to today's key.
      const existing =
        lines.find((line) => line.lineKey === resolved.lineKey) ??
        lines.find(
          (line) => line.customizationJson !== null && canonicalKeyOf(line) === resolved.lineKey,
        );
      if (!existing && lines.length >= env.CART_MAX_LINES) throw tooManyLines();

      const room = roomFor(lines, product, existing?.id ?? null);
      const inCart = existing?.saveState === 'IN_CART' ? existing.qty : 0;
      const qty = Math.min(
        existing ? existing.qty + input.qty : Math.max(input.qty, resolved.minOrderQty),
        room.max,
      );
      // Nothing can be added: never a 201 that changed nothing.
      if (qty <= inCart || qty < resolved.minOrderQty) {
        throw qtyLimit(product, room, room.others + inCart);
      }

      const item = existing
        ? await cartRepository.updateItem(
            existing.id,
            {
              qty,
              saveState: 'IN_CART',
              note: input.note ?? null,
              ...(existing.lineKey === resolved.lineKey
                ? {}
                : { lineKey: resolved.lineKey, customizationHash: resolved.customizationHash }),
            },
            tx,
          )
        : await cartRepository.createItem(
            {
              cartId: cart.id,
              lineKey: resolved.lineKey,
              productId: resolved.productId,
              variantId: resolved.variantId,
              qty,
              selectedOptionsJson: JSON.stringify(resolved.optionValueIds),
              customizationJson: input.customization ? JSON.stringify(input.customization) : null,
              customizationHash: resolved.customizationHash,
              saveState: 'IN_CART',
              addedUnitPricePaise: resolved.unitPricePaise,
              addedTotalPaise: resolved.unitPricePaise * qty,
              productNameSnapshot: resolved.productName,
              variantNameSnapshot: resolved.variantName,
              skuSnapshot: resolved.sku,
              imageMediaIdSnapshot: resolved.imageMediaId,
              note: input.note ?? null,
              position: Math.max(-1, ...lines.map((line) => line.position)) + 1,
            },
            tx,
          );

      await cartRepository.recount(cart.id, tx);
      const eventId = await cartRepository.recordEvent(
        cart.id,
        existing ? 'ITEM_UPDATED' : 'ITEM_ADDED',
        { lineKey: resolved.lineKey, productId: resolved.productId, qty: item.qty },
        tx,
      );
      await outbox.enqueue(tx, {
        topic: 'cart.item.added',
        aggregateType: 'Cart',
        aggregateId: cart.id,
        payload: {
          productId: resolved.productId,
          variantId: resolved.variantId,
          qty: input.qty,
        },
        dedupeKey: `cart.item.added:${eventId}`,
      });
      return item.id;
    });

    return { cart: await this.reload(cart.id), lineId };
  },

  async updateItem(
    cart: CartWithItems,
    lineId: string,
    input: CartUpdateItemInput,
    expectedVersion: number | null = null,
  ): Promise<CartWithItems> {
    if (input.qty === 0) return this.removeItem(cart, lineId, expectedVersion);

    await writeCart(cart.id, expectedVersion, async (tx) => {
      const lines = await cartRepository.linesOf(cart.id, tx);
      const item = lines.find((line) => line.id === lineId);
      if (!item) throw AppError.notFound('That item is not in your cart', { lineId });

      if (input.qty !== undefined) {
        const [facts] = await cartRepository.findProductFacts([item.productId], tx);
        const product = {
          id: item.productId,
          name: facts?.name ?? item.productNameSnapshot,
          maxOrderQty: facts?.maxOrderQty ?? null,
        };
        // A-097 - a saved line keeps the per-line limit; one in the cart shares the product's.
        const room = roomFor(item.saveState === 'IN_CART' ? lines : [], product, item.id);
        const min = facts?.minOrderQty ?? 1;
        if (room.max < min) {
          throw qtyLimit(
            product,
            room,
            room.others + (item.saveState === 'IN_CART' ? item.qty : 0),
          );
        }

        // On the claim: no other write changes this line meanwhile, so nothing can be lost.
        const next = Math.min(Math.max(input.qty, min), room.max);
        await cartRepository.updateItem(item.id, { qty: next }, tx);
      }

      if (input.note !== undefined) {
        await cartRepository.updateItem(item.id, { note: input.note ?? null }, tx);
      }

      await cartRepository.recount(cart.id, tx);
      await cartRepository.recordEvent(cart.id, 'ITEM_UPDATED', { lineId, qty: input.qty }, tx);
    });

    return this.reload(cart.id);
  },

  async removeItem(
    cart: CartWithItems,
    lineId: string,
    expectedVersion: number | null = null,
  ): Promise<CartWithItems> {
    await writeCart(cart.id, expectedVersion, (tx) => this.removeLineIn(tx, cart.id, lineId));

    return this.reload(cart.id);
  },

  /** A line off a cart the caller claimed (`writeCart`), with the cart's counts and event. */
  async removeLineIn(tx: OutboxTx, cartId: string, lineId: string): Promise<void> {
    const item = await cartRepository.findItem(cartId, lineId, tx);
    if (!item) throw AppError.notFound('That item is not in your cart', { lineId });

    await cartRepository.removeItem(item.id, tx);
    await cartRepository.recount(cartId, tx);
    await cartRepository.recordEvent(
      cartId,
      'ITEM_REMOVED',
      { lineKey: item.lineKey, productId: item.productId },
      tx,
    );
  },

  async setSaveState(
    cart: CartWithItems,
    lineId: string,
    saveState: SaveState,
    expectedVersion: number | null = null,
  ): Promise<CartWithItems> {
    await writeCart(cart.id, expectedVersion, async (tx) => {
      const lines = await cartRepository.linesOf(cart.id, tx);
      const item = lines.find((line) => line.id === lineId);
      if (!item) throw AppError.notFound('That item is not in your cart', { lineId });

      // A-097 - a saved line coming back takes a place in the cart and its product's maximum.
      if (saveState === 'IN_CART' && item.saveState !== 'IN_CART') {
        const inCart = lines.filter((line) => line.saveState === 'IN_CART').length;
        if (inCart >= env.CART_MAX_LINES) throw tooManyLines();

        const [facts] = await cartRepository.findProductFacts([item.productId], tx);
        const product = {
          id: item.productId,
          name: facts?.name ?? item.productNameSnapshot,
          maxOrderQty: facts?.maxOrderQty ?? null,
        };
        const room = roomFor(lines, product, item.id);
        if (item.qty > room.max) throw qtyLimit(product, room, room.others);
      }

      await cartRepository.updateItem(item.id, { saveState }, tx);
      await cartRepository.recount(cart.id, tx);
      await cartRepository.recordEvent(
        cart.id,
        saveState === 'SAVED_FOR_LATER' ? 'SAVED_FOR_LATER' : 'MOVED_TO_CART',
        { lineId },
        tx,
      );
    });

    return this.reload(cart.id);
  },

  async clear(cart: CartWithItems, expectedVersion: number | null = null): Promise<CartWithItems> {
    await writeCart(cart.id, expectedVersion, async (tx) => {
      const removed = await cartRepository.removeAllItems(cart.id, tx);
      await cartRepository.recount(cart.id, tx);
      await cartRepository.updateCart(cart.id, { couponCode: null }, tx);
      await cartRepository.recordEvent(cart.id, 'CLEARED', { removed }, tx);
    });

    return this.reload(cart.id);
  },

  async reorder(
    cart: CartWithItems,
    items: { lineId: string; position: number }[],
    expectedVersion: number | null = null,
  ): Promise<CartWithItems> {
    await writeCart(cart.id, expectedVersion, (tx) =>
      cartRepository.reposition(cart.id, items, tx),
    );
    return this.reload(cart.id);
  },

  async setPincode(
    cart: CartWithItems,
    pincode: string,
    expectedVersion: number | null = null,
  ): Promise<CartWithItems> {
    await writeCart(cart.id, expectedVersion, async (tx) => {
      await cartRepository.updateCart(cart.id, { pincode }, tx);
      await cartRepository.recordEvent(cart.id, 'PINCODE_SET', { pincode }, tx);
    });
    return this.reload(cart.id);
  },

  /**
   * Applying a coupon runs the real validator first, so the shopper gets the specific reason
   * (`EXPIRED`, `MIN_SUBTOTAL_NOT_MET`, …) rather than a generic failure — and an invalid code is
   * never stored on the cart.
   */
  async applyCoupon(
    cart: CartWithItems,
    code: string,
    expectedVersion: number | null = null,
  ): Promise<CartCouponDto> {
    // A-049 - judged against the lines that can still be bought, as every quote of the cart is.
    const request = cartPricingService.sellableRequest(
      cart,
      await cartValidationService.factsFor(cart),
      { includeCoupon: false },
    );
    if (request.items.length === 0) throw cartEmptyForCoupon();

    const result = await pricingFacade.validateCoupon(code, request);

    if (!result.valid) {
      assertVersion(cart, expectedVersion);
      return {
        code: result.code,
        applied: false,
        discountPaise: 0,
        rejectionCode: result.rejectionCode ?? null,
        message: result.message ?? null,
      };
    }

    await writeCart(cart.id, expectedVersion, async (tx) => {
      await cartRepository.updateCart(cart.id, { couponCode: result.code }, tx);
      await cartRepository.recordEvent(cart.id, 'COUPON_APPLIED', { code: result.code }, tx);
    });

    return {
      code: result.code,
      applied: true,
      discountPaise: result.discountPaise ?? 0,
      rejectionCode: null,
      message: result.message ?? null,
    };
  },

  async removeCoupon(
    cart: CartWithItems,
    expectedVersion: number | null = null,
  ): Promise<CartWithItems> {
    const code = cart.couponCode;
    if (!code) {
      assertVersion(cart, expectedVersion);
      return cart;
    }

    await writeCart(cart.id, expectedVersion, async (tx) => {
      await cartRepository.updateCart(cart.id, { couponCode: null }, tx);
      await cartRepository.recordEvent(cart.id, 'COUPON_REMOVED', { code }, tx);
    });
    return this.reload(cart.id);
  },

  /**
   * A-095 - the shopper has seen the new prices (all of them, or `lineIds`): they become the ones
   * the next change is measured from, and leave `priceChanges`. Their own action, so it claims the
   * cart and the version moves; a read never does this.
   */
  async acknowledgePrices(
    cart: CartWithItems,
    lineIds: readonly string[] | undefined,
    customerId: string | null,
    expectedVersion: number | null = null,
  ): Promise<CartWithItems> {
    const outcome = await cartPricingService.quote(cart, { customerId });
    await writeCart(cart.id, expectedVersion, (tx) =>
      cartRepository.rememberQuote(
        cart.id,
        cartPricingService.seenLines(outcome, lineIds ?? 'ALL'),
        cartPricingService.quoteSeen(outcome),
        tx,
      ),
    );
    return this.reload(cart.id);
  },

  async reload(cartId: string): Promise<CartWithItems> {
    const cart = await cartRepository.findById(cartId);
    if (!cart) throw AppError.notFound('Cart not found', { cartId });
    return cart;
  },

  /* ------------------------------------------------------------- resolution */

  /**
   * Turns an add request into a concrete line.
   *
   * When only option values are given, the variant is resolved by Prompt 7's availability matrix —
   * this prompt does not re-derive variants from attribute values.
   *
   * A-050 - a line is any REACHABLE product (PROJECT_CONTEXT §45: its own page, explicit links,
   * the wishlist and the cart), CATALOG_ONLY included, not only the search set.
   */
  async resolveLine(input: CartAddItemInput): Promise<ResolvedLine> {
    assertCustomizationBounded(input.customization);

    const product = input.productId
      ? await storefrontRepository.findDetailById(input.productId)
      : await this.findBySlug(input.slug!);

    if (!product) {
      throw AppError.notFound('That product is not available', {
        productId: input.productId ?? null,
        slug: input.slug ?? null,
      });
    }

    let variantId = input.variantId ?? null;

    if (!variantId && input.optionValueIds.length > 0) {
      const matrix = await optionAvailabilityService.build(product, {
        optionValueIds: input.optionValueIds,
      });

      if (!matrix.resolvedVariantId) {
        const chosen = new Set(input.optionValueIds);
        const missing = matrix.attributes
          .filter((attribute) => !attribute.values.some((value) => chosen.has(value.valueId)))
          .map((attribute) => ({ attributeId: attribute.attributeId, name: attribute.name }));

        throw new AppError(
          422,
          'VARIANT_NOT_RESOLVABLE',
          missing.length > 0
            ? 'Choose every option before adding this to your cart'
            : 'That combination is not available',
          { missing, chosen: input.optionValueIds, field: 'optionValueIds' },
        );
      }
      variantId = matrix.resolvedVariantId;
    }

    if (!variantId) {
      // A-100 - the default a shopper can buy: the marked default while it is on sale, else the
      // first variant on sale by position (an import or an older row may leave the mark on one
      // switched off). A product whose variants are all switched off still answers 404 below.
      const onSale = product.variants.filter((variant) => variant.isActive);
      variantId =
        (
          onSale.find((variant) => variant.isDefault) ??
          onSale[0] ??
          product.variants.find((variant) => variant.isDefault)
        )?.id ?? null;
    }

    const variant = variantId
      ? product.variants.find((candidate) => candidate.id === variantId)
      : undefined;

    // A-097 - a variant switched off (named, or the default) is not for sale: never a line that is
    // UNAVAILABLE from the moment it is added.
    if (variantId && (!variant || !variant.isActive)) {
      throw AppError.notFound('That option is not available', { variantId });
    }

    // A-006 — options are the chosen variant's own values. Anything else would be priced (an
    // option-value price rule) and frozen onto the order as the build instruction.
    const ownValueIds = new Set(variant?.attributeValues.map((link) => link.attributeValueId));
    const foreign = input.optionValueIds.filter((id) => !ownValueIds.has(id));
    if (foreign.length > 0) {
      throw new AppError(
        422,
        'VARIANT_OPTIONS_MISMATCH',
        'Those options do not belong to the chosen variant',
        {
          variantId,
          invalid: foreign,
          field: `optionValueIds.${input.optionValueIds.indexOf(foreign[0]!)}`,
        },
      );
    }

    const optionValueIds =
      input.optionValueIds.length > 0
        ? input.optionValueIds
        : (variant?.attributeValues.map((link) => link.attributeValueId) ?? []);

    /* The price is the engine's, even at add time — the snapshot must never be a local guess. */
    const breakdown = await pricingFacade.quoteProduct({
      items: [{ productId: product.id, variantId, optionValueIds, qty: 1 }],
      channel: 'WEB',
    });

    const gallery = await galleryResolver.resolveProductGallery(product.id, {
      ...(variantId ? { variantId } : {}),
    });

    const customizationHash = hashCustomization(input.customization ?? null);

    return {
      productId: product.id,
      productName: product.name,
      productSlug: product.slug,
      variantId,
      variantName: variant?.name ?? null,
      sku: variant?.sku ?? product.sku,
      imageMediaId: gallery[0]?.mediaId ?? null,
      optionValueIds,
      customizationHash,
      minOrderQty: product.minOrderQty,
      maxOrderQty: product.maxOrderQty,
      unitPricePaise: breakdown.lines[0]?.unitPricePaise ?? product.basePricePaise,
      lineKey: buildLineKey({
        productId: product.id,
        variantId,
        optionValueIds,
        customizationHash,
      }),
    };
  },

  async findBySlug(slug: string) {
    const card = await storefrontRepository.findCardBySlug(slug);
    return card ? storefrontRepository.findDetailById(card.id) : null;
  },

  /**
   * A-006 — stored option ids (a wishlist item, an older line) re-entering the add path: the ones
   * the variant does not carry are dropped rather than failing the move, and are never priced.
   */
  async keepVariantOptions(variantId: string | null, optionValueIds: string[]): Promise<string[]> {
    if (optionValueIds.length === 0 || !variantId) return [];

    const own = new Set(
      (await cartRepository.findVariantOptionIds([variantId])).map((row) => row.attributeValueId),
    );
    return optionValueIds.filter((id) => own.has(id));
  },

  /* ------------------------------------------------------------ projection */

  /**
   * The wire shape.
   *
   * Every money field on a line comes from `breakdown`; the `added*`/`last*` columns are carried
   * through untouched purely so the UI can say "this changed since you added it".
   */
  async toDto(
    cart: CartWithItems,
    options: {
      customerId?: string | null;
      coupon?: CartDto['coupon'];
      /**
       * A-095 - the answer to a write of the shopper's: the quote they are shown is remembered, and
       * so are the prices of the lines that write changed (`seen`), which leave `priceChanges`. A
       * read passes nothing and writes nothing.
       */
      afterWrite?: { seen: 'ALL' | readonly string[] };
    } = {},
  ): Promise<CartDto> {
    const facts = cartValidationService.factsFor(cart);
    const quoted = cartPricingService.quote(cart, {
      ...(options.customerId === undefined ? {} : { customerId: options.customerId }),
      facts,
    });
    const [outcome, validation, settings] = await Promise.all([
      quoted,
      // The same cart, the same quote: validation reads the one already in flight.
      cartValidationService.validate(cart, { ...options, facts, quoted }),
      pricingContextLoader.readSettings(),
    ]);
    const { breakdown, byLineId } = outcome;

    const seen = options.afterWrite?.seen;
    if (seen) await cartPricingService.rememberSeen(cart, outcome, seen);
    const priceChanges = outcome.priceChanges.filter(
      (change) => !seen || (seen !== 'ALL' && !seen.includes(change.lineId)),
    );

    const [lines, saved, delivery] = await Promise.all([
      this.linesToDto(cart, 'IN_CART', byLineId, facts),
      this.linesToDto(cart, 'SAVED_FOR_LATER', byLineId, facts),
      this.deliveryFor(cart, facts),
    ]);

    return {
      id: cart.id,
      status: cart.status as CartDto['status'],
      currency: 'INR',
      isGuest: cart.customerId === null,
      itemCount: cart.itemCount,
      quantityTotal: cart.quantityTotal,
      lines,
      savedForLater: saved,
      breakdown,
      coupon:
        // A rejected coupon is never stored on the cart, so the outcome is passed in instead.
        options.coupon ??
        (cart.couponCode
          ? {
              code: cart.couponCode,
              applied: breakdown.appliedCouponCode === cart.couponCode,
              discountPaise: breakdown.discountPaise,
              rejectionCode: null,
              message: null,
            }
          : null),
      delivery,
      priceChanges,
      issues: validation.issues,
      isCheckoutReady: validation.isCheckoutReady,
      blockingCount: validation.blockingCount,
      minOrderValuePaise: settings.minOrderValuePaise,
      updatedAt: cart.updatedAt.toISOString(),
      version: cart.version,
    };
  },

  async linesToDto(
    cart: CartWithItems,
    saveState: SaveState,
    byLineId: Map<string, LineBreakdown>,
    preloadedFacts?: Promise<LineFacts[]>,
  ): Promise<CartLineDto[]> {
    const items = cart.items
      .filter((item) => item.saveState === saveState)
      .sort((a, b) => a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime());

    if (items.length === 0) return [];

    const [products, variants, values, facts, variantOptions] = await Promise.all([
      cartRepository.findProductFacts(items.map((item) => item.productId)),
      cartRepository.findVariantFacts(
        items.map((item) => item.variantId).filter((id): id is string => id !== null),
      ),
      cartRepository.findAttributeValues([
        ...new Set(items.flatMap((item) => parseOptions(item.selectedOptionsJson))),
      ]),
      preloadedFacts ?? cartValidationService.factsFor(cart),
      cartRepository.findVariantOptionIds([
        ...new Set(items.map((item) => item.variantId).filter((id): id is string => id !== null)),
      ]),
    ]);

    const productById = new Map(products.map((product) => [product.id, product]));
    const variantById = new Map(variants.map((variant) => [variant.id, variant]));
    const valueById = new Map(values.map((value) => [value.id, value]));
    const factsByLine = new Map(facts.map((fact) => [fact.lineId, fact]));
    // A-006 — a line written before options were checked may hold ids its variant does not carry;
    // they are dropped here, as they are from pricing and from the order.
    const ownOptions = new Set(
      variantOptions.map((row) => `${row.variantId}:${row.attributeValueId}`),
    );

    const galleries = await galleryResolver.resolveManyProductGalleries(
      items.map((item) => ({
        productId: item.productId,
        query: item.variantId ? { variantId: item.variantId } : {},
      })),
    );

    const images = items.map(
      (item) => galleries.get(`${item.productId}:${item.variantId ?? ''}`)?.[0] ?? null,
    );
    const now = new Date();

    return items.map((item, index) => {
      const product = productById.get(item.productId);
      const variant = item.variantId ? variantById.get(item.variantId) : undefined;
      const priced = byLineId.get(item.id);
      const fact = factsByLine.get(item.id);
      const media = images[index];
      // A-049 - a line that can no longer be bought stays on the cart, priced at nothing.
      const available = isLineSellable(item, product, variant, now);

      const options: CartLineOptionDto[] = parseOptions(item.selectedOptionsJson)
        .filter((valueId) => ownOptions.has(`${item.variantId ?? ''}:${valueId}`))
        .map((valueId) => valueById.get(valueId))
        .filter((value): value is NonNullable<typeof value> => value !== undefined)
        .map((value) => ({
          attributeId: value.attribute.id,
          attributeCode: value.attribute.code,
          attributeName: value.attribute.name,
          valueId: value.id,
          label: value.label,
          colorHex: value.colorHex,
        }));

      return {
        id: item.id,
        lineKey: item.lineKey,
        productId: item.productId,
        productSlug: product?.slug ?? '',
        variantId: item.variantId,
        sku: variant?.sku ?? item.skuSnapshot,
        name: product?.name ?? item.productNameSnapshot,
        variantName: variant?.name ?? item.variantNameSnapshot,
        qty: item.qty,
        saveState: item.saveState as SaveState,
        position: item.position,
        note: item.note,
        image: media
          ? {
              mediaId: media.mediaId,
              url: media.url,
              alt: media.alt ?? '',
              width: media.width,
              height: media.height,
              blurhash: media.blurhash,
              lqip: media.lqip,
              dominantColorHex: null,
              focalPoint: media.focalPoint,
              sources: media.sources.map((source) => ({
                label: source.label,
                format: source.format,
                url: source.url,
                width: source.width,
                height: source.height,
              })),
            }
          : null,
        options,

        unitPricePaise: priced?.unitPricePaise ?? 0,
        listPricePaise: priced?.listPricePaise ?? null,
        subtotalPaise: priced?.subtotalPaise ?? 0,
        discountPaise: priced?.discountPaise ?? 0,
        taxPaise: priced?.taxPaise ?? 0,
        totalPaise: priced?.totalPaise ?? 0,
        savingsPaise: priced?.savingsPaise ?? 0,

        addedUnitPricePaise: item.addedUnitPricePaise,
        lastUnitPricePaise: item.lastUnitPricePaise,
        addedAt: item.addedAt.toISOString(),

        availability: available ? 'AVAILABLE' : 'UNAVAILABLE',
        availableQty: fact?.availableQty ?? 0,
        inStock:
          available && fact
            ? fact.isMadeToOrder || fact.allowBackorder || fact.availableQty > 0
            : false,
        isMadeToOrder: fact?.isMadeToOrder ?? false,
        manufacturedInHouse: product?.manufacturedInHouse ?? false,
        leadTimeDays: fact?.leadTimeDays ?? null,
        minOrderQty: fact?.minOrderQty ?? 1,
        maxOrderQty: fact?.maxOrderQty ?? null,
        allowCustomization: product?.allowCustomization ?? false,
      };
    });
  },

  async deliveryFor(
    cart: CartWithItems,
    preloadedFacts?: Promise<LineFacts[]>,
  ): Promise<CartDeliveryDto | null> {
    if (!cart.pincode) return null;

    const result = await shippingService.serviceability(cart.pincode);
    const facts = await (preloadedFacts ?? cartValidationService.factsFor(cart));

    return {
      pincode: cart.pincode,
      isServiceable: result.isServiceable,
      codAvailable: result.codAvailable,
      zoneName: result.zoneName,
      city: result.city,
      state: result.state,
      stateCode: result.stateCode,
      etaMinDays: result.etaMinDays,
      etaMaxDays: result.etaMaxDays,
      lines: facts.map((fact) => ({
        lineId: fact.lineId,
        isServiceable: result.isServiceable,
        etaMinDays: result.etaMinDays,
        etaMaxDays: result.etaMaxDays,
        leadTimeDays: fact.leadTimeDays,
      })),
    };
  },

  async summary(cart: CartWithItems | null): Promise<CartSummaryDto> {
    if (!cart || cart.itemCount === 0) {
      return { itemCount: 0, quantityTotal: 0, grandTotalPaise: 0, currency: 'INR' };
    }

    const { breakdown } = await cartPricingService.quote(cart);

    return {
      itemCount: cart.itemCount,
      quantityTotal: cart.quantityTotal,
      grandTotalPaise: breakdown.grandTotalPaise,
      currency: 'INR',
    };
  },
};
