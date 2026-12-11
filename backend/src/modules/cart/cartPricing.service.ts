import type { PriceBreakdown } from '@shared/types/pricing';
import type { PriceChangeDto } from '@shared/types/cart';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import type { CartWithItems } from '../../repositories/cart.repository';
import { cartRepository } from '../../repositories/cart.repository';
import { pricingFacade, type QuoteInput } from '../pricing/pricing.facade';
import type { BuyerContact } from '../pricing/buyer';

import { activeLines, factsForLines, type CartLine, type LineFacts } from './lineFacts';

/**
 * RULE 1 — the cart never stores authoritative money.
 *
 * This file owns exactly one job: turn a cart into a `QuoteInput`, hand it to the Prompt 6 engine,
 * and hand the resulting `PriceBreakdown` back untouched. There is no arithmetic here — not a sum,
 * not a multiplication. The breakdown the API returns IS the engine's breakdown, which is why a
 * cart response and `/pricing/quote` agree on subtotal, discount, shipping, tax, rounding and the
 * grand total, and not merely on the grand total.
 *
 * The `added*`/`last*` columns on a line are historical snapshots. They are used to detect drift
 * and nothing else; `priceChanges[]` is how that drift reaches the shopper instead of being
 * silently papered over.
 *
 * A-049: only the lines that can still be bought reach the engine. A line whose product was trashed,
 * archived, unpublished or hidden, or whose variant was deleted or switched off, is UNAVAILABLE: it
 * stays on the cart for the shopper to remove, outside the totals, and never makes a quote fail.
 */

export interface QuoteOutcome {
  breakdown: PriceBreakdown;
  /** Cart item id -> breakdown line, so callers never zip by position themselves. */
  byLineId: Map<string, PriceBreakdown['lines'][number]>;
  priceChanges: PriceChangeDto[];
  /** A-049 - the IN_CART lines the engine priced, in the breakdown's order. */
  priced: CartLine[];
  /** What the quote read about each active line's product and variant (A-049, BC-78). */
  facts: LineFacts[];
}

type RequestOptions = {
  customerId?: string | null;
  includeCoupon?: boolean;
  contact?: BuyerContact | null;
  codFeePaise?: number;
};

export const cartPricingService = {
  /** IN_CART lines only: a saved-for-later line is not part of the order. */
  activeItems(cart: CartWithItems): CartLine[] {
    return activeLines(cart);
  },

  /**
   * A-049 - the active lines the engine may price: every one that can still be bought. A-097 - a cart
   * from before the line cap was kept by its writes may hold more lines than one quote may price
   * (env refuses CART_MAX_LINES above PRICING_MAX_QUOTE_ITEMS): the first ones are priced and the
   * cart answers its TOO_MANY_LINES blocker instead of a failed quote.
   */
  sellableItems(cart: CartWithItems, facts: LineFacts[]): CartLine[] {
    const sellable = new Set(facts.filter((fact) => fact.isSellable).map((fact) => fact.lineId));
    return this.activeItems(cart)
      .filter((item) => sellable.has(item.id))
      .slice(0, env.PRICING_MAX_QUOTE_ITEMS);
  },

  /** The quote request for the lines that can still be bought (A-049). */
  sellableRequest(cart: CartWithItems, facts: LineFacts[], options: RequestOptions = {}) {
    return this.buildQuoteRequest(cart, this.sellableItems(cart, facts), options);
  },

  buildQuoteRequest(
    cart: CartWithItems,
    items: CartLine[],
    options: RequestOptions = {},
  ): QuoteInput {
    return {
      items: items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        optionValueIds: parseOptions(item.selectedOptionsJson),
        qty: item.qty,
      })),
      ...(options.includeCoupon === false || !cart.couponCode
        ? {}
        : { couponCode: cart.couponCode }),
      ...(cart.pincode ? { pincode: cart.pincode } : {}),
      channel: 'WEB',
      customerId: options.customerId ?? cart.customerId,
      ...(options.contact ? { buyerContact: options.contact } : {}),
      ...(options.codFeePaise ? { codFeePaise: options.codFeePaise } : {}),
    };
  },

  /**
   * Prices a cart. A read: nothing is written (A-095), so a price change stays in `priceChanges`
   * until the shopper acts on it (`rememberSeen`).
   *
   * An empty cart still gets a real breakdown — an all-zero one built by the engine for an empty
   * request — so the response shape never changes between an empty and a full cart.
   */
  async quote(
    cart: CartWithItems,
    options: {
      customerId?: string | null;
      includeCoupon?: boolean;
      /** A guest's checkout contact (A-005); only checkout knows it. */
      contact?: BuyerContact | null;
      /** A cash-on-delivery order's fee (A-037); only checkout passes it. */
      codFeePaise?: number;
      /** The lines' availability when the caller read it already (A-049). */
      facts?: LineFacts[] | Promise<LineFacts[]>;
    } = {},
  ): Promise<QuoteOutcome> {
    const active = this.activeItems(cart);
    const facts = active.length === 0 ? [] : await (options.facts ?? factsForLines(active));
    const items = this.sellableItems(cart, facts);

    if (items.length === 0) {
      return {
        breakdown: emptyBreakdown(),
        byLineId: new Map(),
        priceChanges: [],
        priced: [],
        facts,
      };
    }

    const breakdown = await pricingFacade.quoteCart(this.buildQuoteRequest(cart, items, options));

    const byLineId = new Map<string, PriceBreakdown['lines'][number]>();
    const priceChanges: PriceChangeDto[] = [];

    breakdown.lines.forEach((line, index) => {
      const item = items[index];
      if (!item) return;

      byLineId.set(item.id, line);

      const previous = item.lastUnitPricePaise ?? item.addedUnitPricePaise;
      if (previous > 0 && previous !== line.unitPricePaise) {
        priceChanges.push({
          lineId: item.id,
          lineKey: item.lineKey,
          productName: item.productNameSnapshot,
          previousUnitPricePaise: previous,
          currentUnitPricePaise: line.unitPricePaise,
          deltaPaise: line.unitPricePaise - previous,
          direction: line.unitPricePaise > previous ? 'UP' : 'DOWN',
          since: (item.updatedAt ?? item.addedAt).toISOString(),
        });
      }
    });

    return { breakdown, byLineId, priceChanges, priced: items, facts };
  },

  /**
   * A-095 - what the shopper was just shown, after a write of their own: the cart's quote (the
   * admin's cart value) and, for the lines they changed or acknowledged, the price a later change is
   * measured from. Never on a read: a GET writes nothing.
   */
  async rememberSeen(
    cart: CartWithItems,
    outcome: QuoteOutcome,
    lineIds: 'ALL' | readonly string[],
  ): Promise<void> {
    await cartRepository
      .rememberQuote(cart.id, this.seenLines(outcome, lineIds), this.quoteSeen(outcome))
      .catch((error: unknown) => {
        // A snapshot is a convenience, never the answer: failing to store it must not fail a write.
        logger.warn({ err: error, cartId: cart.id }, 'cart price snapshot not persisted');
      });
  },

  /** The snapshots `lineIds` move to: the price each priced line has in `outcome`. */
  seenLines(outcome: QuoteOutcome, lineIds: 'ALL' | readonly string[]) {
    return outcome.priced
      .filter((item) => lineIds === 'ALL' || lineIds.includes(item.id))
      .flatMap((item) => {
        const line = outcome.byLineId.get(item.id);
        if (
          !line ||
          (item.lastUnitPricePaise === line.unitPricePaise &&
            item.lastTotalPaise === line.totalPaise)
        ) {
          return [];
        }
        return [
          { id: item.id, lastUnitPricePaise: line.unitPricePaise, lastTotalPaise: line.totalPaise },
        ];
      });
  },

  quoteSeen(outcome: QuoteOutcome) {
    return {
      lastQuotedTotalPaise: outcome.breakdown.grandTotalPaise,
      lastQuoteContextHash: outcome.breakdown.contextHash,
      lastQuotedAt: new Date(),
    };
  },
};

export function parseOptions(raw: string | null): string[] {
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** The shape an empty cart answers with. Every figure is zero because there is nothing to price. */
export function emptyBreakdown(): PriceBreakdown {
  return {
    currency: 'INR',
    lines: [],
    components: [],
    subtotalPaise: 0,
    discountPaise: 0,
    shippingPaise: 0,
    taxPaise: 0,
    taxSplit: { cgstPaise: 0, sgstPaise: 0, igstPaise: 0 },
    roundingPaise: 0,
    grandTotalPaise: 0,
    totalSavingsPaise: 0,
    appliedRuleIds: [],
    placeOfSupply: {
      sellerStateCode: '',
      buyerStateCode: '',
      isIntraState: true,
      isFallback: true,
    },
    pricesIncludeTax: false,
    calculatedAt: new Date().toISOString(),
    engineVersion: 0,
    contextHash: 'empty',
  };
}
