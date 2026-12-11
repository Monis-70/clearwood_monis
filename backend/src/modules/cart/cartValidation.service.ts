import type { CartIssueSeverity, CartItemState } from '@shared/enums';
import type { CartIssueDto, CartValidationDto } from '@shared/types/cart';

import { env } from '../../config/env';
import type { CartWithItems } from '../../repositories/cart.repository';
import { cartRepository } from '../../repositories/cart.repository';
import { AppError } from '../../utils/AppError';
import type { BuyerContact } from '../pricing/buyer';
import { pricingContextLoader } from '../pricing/pricingContext.loader';
import { pricingFacade } from '../pricing/pricing.facade';
import { shippingService } from '../pricing/shipping.service';

import { cartPricingService, type QuoteOutcome } from './cartPricing.service';
import { writeCart } from './cartWriter';
import { activeLines, factsForLines, type LineFacts } from './lineFacts';

export type { LineFacts } from './lineFacts';

/**
 * Everything that can be wrong with a cart, in one pass.
 *
 * This is the gate Prompt 9 will call with `autoFix: false` before it reserves stock. It READS
 * availability (`stockQty - reservedQty`) and never reserves anything — reservation is a checkout
 * concern, not a browsing one.
 *
 * Coupon validity is delegated to `pricingFacade.validateCoupon`, which delegates to
 * `discount.service`. The coupon rules are not re-implemented here, and the rejection code the
 * shopper sees is the one the pricing engine produced.
 */

function issue(
  code: CartIssueDto['code'],
  severity: CartIssueSeverity,
  message: string,
  extra: Partial<CartIssueDto> = {},
): CartIssueDto {
  return { lineId: null, code, severity, message, ...extra };
}

/**
 * A-092's class - how many times autoFix plans again on a cart another write changed first, before
 * it answers that write's 409 CART_CONFLICT (one shopper's tabs, not a crowd).
 */
const FIX_ATTEMPTS = 3;

export const cartValidationService = {
  /** The availability read. Deliberately a read: nothing in Prompt 8 touches `reservedQty`. */
  factsFor(cart: CartWithItems): Promise<LineFacts[]> {
    return factsForLines(activeLines(cart));
  },

  async validate(
    cart: CartWithItems,
    options: {
      autoFix?: boolean;
      customerId?: string | null;
      /** A guest's checkout contact (A-005): the coupon check recognises a returning guest. */
      contact?: BuyerContact | null;
      /** A caller that already reads this cart's facts or quote passes them instead of re-reading. */
      facts?: Promise<LineFacts[]>;
      quoted?: Promise<QuoteOutcome>;
    } = {},
    attempt = 1,
  ): Promise<CartValidationDto> {
    const issues: CartIssueDto[] = [];
    const fixes: CartValidationDto['fixes'] = [];
    let droppedCoupon: string | null = null;
    let rejectionCode: string | null = null;

    const facts = await (options.facts ?? this.factsFor(cart));

    if (facts.length > env.CART_MAX_LINES) {
      issues.push(
        issue(
          'TOO_MANY_LINES',
          'BLOCKING',
          `A cart can hold at most ${env.CART_MAX_LINES} different items`,
          { meta: { max: env.CART_MAX_LINES, actual: facts.length } },
        ),
      );
    }

    const serviceability = cart.pincode ? await shippingService.serviceability(cart.pincode) : null;
    // A-097 - a product's maximum holds across its lines: each gets what the lines before it left.
    const usedByProduct = new Map<string, number>();

    for (const fact of facts) {
      const line = (
        code: CartItemState,
        severity: CartIssueSeverity,
        message: string,
        extra = {},
      ) => issues.push({ lineId: fact.lineId, code, severity, message, ...extra });

      if (!fact.isSellable) {
        line('UNAVAILABLE', 'BLOCKING', `${fact.productName} is no longer available`);
        if (options.autoFix) fixes.push({ lineId: fact.lineId, action: 'REMOVED' });
        continue;
      }

      if (fact.isMadeToOrder) {
        line(
          'MADE_TO_ORDER',
          'INFO',
          fact.leadTimeDays
            ? `${fact.productName} is built to order — about ${fact.leadTimeDays} days`
            : `${fact.productName} is built to order`,
        );
      } else if (!fact.allowBackorder) {
        if (fact.availableQty <= 0) {
          line('OUT_OF_STOCK', 'BLOCKING', `${fact.productName} is out of stock`, {
            availableQty: 0,
          });
          if (options.autoFix) fixes.push({ lineId: fact.lineId, action: 'REMOVED' });
          continue;
        }

        if (fact.qty > fact.availableQty) {
          line(
            'INSUFFICIENT_STOCK',
            'BLOCKING',
            `Only ${fact.availableQty} of ${fact.productName} left`,
            { availableQty: fact.availableQty, suggestedQty: fact.availableQty },
          );
          if (options.autoFix) {
            fixes.push({
              lineId: fact.lineId,
              action: 'CLAMPED',
              fromQty: fact.qty,
              toQty: fact.availableQty,
            });
            continue;
          }
        }
      }

      if (fact.qty < fact.minOrderQty) {
        line(
          'BELOW_MIN_QTY',
          'BLOCKING',
          `${fact.productName} is sold in minimums of ${fact.minOrderQty}`,
          { suggestedQty: fact.minOrderQty },
        );
        if (options.autoFix) {
          fixes.push({
            lineId: fact.lineId,
            action: 'CLAMPED',
            fromQty: fact.qty,
            toQty: fact.minOrderQty,
          });
        }
      }

      const used = usedByProduct.get(fact.productId) ?? 0;
      const byProduct = fact.maxOrderQty === null ? Infinity : fact.maxOrderQty - used;
      const ceiling = Math.max(0, Math.min(byProduct, env.CART_MAX_QTY_PER_LINE));
      const limit =
        byProduct < env.CART_MAX_QTY_PER_LINE ? fact.maxOrderQty! : env.CART_MAX_QTY_PER_LINE;
      usedByProduct.set(fact.productId, used + Math.min(fact.qty, ceiling));
      if (fact.qty > ceiling) {
        line('ABOVE_MAX_QTY', 'BLOCKING', `You can order at most ${limit} of ${fact.productName}`, {
          suggestedQty: ceiling,
        });
        if (options.autoFix) {
          fixes.push(
            ceiling === 0
              ? { lineId: fact.lineId, action: 'REMOVED' }
              : { lineId: fact.lineId, action: 'CLAMPED', fromQty: fact.qty, toQty: ceiling },
          );
        }
      }

      if (serviceability && !serviceability.isServiceable) {
        line(
          'NOT_SERVICEABLE',
          'BLOCKING',
          `We do not deliver ${fact.productName} to ${cart.pincode} yet`,
        );
      }
    }

    /* Cart-level: minimum order value, straight from the pricing settings. */
    if (facts.length > 0) {
      const settings = await pricingContextLoader.readSettings();
      const { breakdown } = await (options.quoted ??
        cartPricingService.quote(cart, {
          ...(options.customerId === undefined ? {} : { customerId: options.customerId }),
          ...(options.contact ? { contact: options.contact } : {}),
          facts,
        }));

      if (
        settings.minOrderValuePaise > 0 &&
        breakdown.subtotalPaise < settings.minOrderValuePaise
      ) {
        issues.push(
          issue(
            'BELOW_MIN_ORDER_VALUE',
            'BLOCKING',
            `Orders start at ${(settings.minOrderValuePaise / 100).toFixed(0)} rupees`,
            { meta: { minOrderValuePaise: settings.minOrderValuePaise } },
          ),
        );
      }

      /*
       * A coupon can become invalid after the cart changes; say so instead of dropping it silently.
       * A-049: judged against the lines that can still be bought, as the quote is.
       */
      const request = cartPricingService.sellableRequest(cart, facts, {
        includeCoupon: false,
        ...(options.contact ? { contact: options.contact } : {}),
      });
      if (cart.couponCode && request.items.length > 0) {
        const result = await pricingFacade.validateCoupon(cart.couponCode, request);

        if (!result.valid) {
          issues.push(
            issue('COUPON_INVALID', 'WARNING', result.message ?? 'This coupon is no longer valid', {
              meta: { code: cart.couponCode, rejectionCode: result.rejectionCode },
            }),
          );

          if (options.autoFix) droppedCoupon = cart.couponCode;
          rejectionCode = result.rejectionCode ?? null;
        }
      }
    }

    const blockingCount = issues.filter((entry) => entry.severity === 'BLOCKING').length;

    /*
     * A-092 - the fixes are one write: on the cart's claim, so they never interleave with another
     * write to it, and its version moves once. A-092's class: they were planned on the cart as read,
     * so they land only on that version; a cart another write changed meanwhile (the shopper
     * lowered a line, saved one for later) is validated again as it is now, and the answer lists
     * the fixes that were made.
     */
    if (fixes.length > 0 || droppedCoupon) {
      try {
        await writeCart(cart.id, cart.version, async (tx) => {
          for (const fix of fixes) {
            if (fix.action === 'REMOVED') await cartRepository.removeLine(cart.id, fix.lineId, tx);
            else await cartRepository.setLineQty(cart.id, fix.lineId, fix.toQty!, tx);
          }
          if (droppedCoupon) {
            await cartRepository.updateCart(cart.id, { couponCode: null }, tx);
            await cartRepository.recordEvent(
              cart.id,
              'COUPON_DROPPED',
              { code: droppedCoupon, rejectionCode },
              tx,
            );
          }
          if (fixes.length > 0) {
            await cartRepository.recount(cart.id, tx);
            await cartRepository.recordEvent(cart.id, 'AUTO_FIXED', { fixes }, tx);
          }
        });
      } catch (error) {
        const moved = error instanceof AppError && error.code === 'CART_CONFLICT';
        const current = moved && attempt < FIX_ATTEMPTS && (await cartRepository.findById(cart.id));
        if (!current) throw error;
        const { facts: _facts, quoted: _quoted, ...again } = options;
        return this.validate(current, again, attempt + 1);
      }
    }

    return {
      issues,
      isCheckoutReady: blockingCount === 0 && facts.length > 0,
      blockingCount,
      fixes,
      droppedCoupon,
    };
  },
};
