import { createHash } from 'node:crypto';

import { Prisma } from '@prisma/client';
import type {
  CheckoutUnavailableCode,
  OrderChannel,
  OrderStatus,
  PaymentProvider,
  VerifyPaymentOutcome,
} from '@shared/enums';
import type { AddressCreateInput } from '@shared/schemas/cart';
import type {
  CheckoutContactVerifyInput,
  CheckoutInitInput,
  CheckoutPatchInput,
  PlaceOrderInput,
} from '@shared/schemas/order';
import type { CartIssueDto } from '@shared/types/cart';
import type {
  CheckoutContactCodeDto,
  CheckoutPaymentMethodDto,
  CheckoutSessionDto,
  OrderAddressDto,
  PaymentSettingsDto,
  PlaceOrderResultDto,
  VerifyPaymentResultDto,
} from '@shared/types/order';
import type { PriceBreakdown } from '@shared/types/pricing';

import { env, onlinePaymentsEnabled } from '../../config/env';
import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { payment as paymentDriver } from '../../container';
import type { ProviderPayment } from '../../drivers/payment';
import { outbox, runInTransaction, type OutboxTx } from '../../events/outbox';
import { cartService } from '../cart/cart.service';
import { cartPricingService } from '../cart/cartPricing.service';
import { cartValidationService } from '../cart/cartValidation.service';
import { inventoryService, type ReserveOutcome } from '../catalog-admin/inventory.service';
import type { BuyerContact } from '../pricing/buyer';
import { couponRedemptionService } from '../pricing/coupon.redemption.service';
import { discountService } from '../pricing/discount.service';
import {
  DISCOUNT_RULE_USED_UP,
  discountRuleRedemptionService,
} from '../pricing/discountRuleRedemption.service';
import { shippingService } from '../pricing/shipping.service';
import { paymentSettingsService } from '../payments/paymentSettings.service';
import { refundService } from '../payments/refund/refund.service';
import { splitService } from '../payments/split/split.service';
import {
  addressRepository,
  cartRepository,
  type CartWithItems,
} from '../../repositories/cart.repository';
import {
  checkoutSessionRepository,
  orderRepository,
  stockReservationRepository,
  type CodIdentityKeys,
  type OrderWithDetail,
} from '../../repositories/order.repository';
import { paymentRepository, refundRepository } from '../../repositories/payment.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { auditService } from '../auth/audit.service';
import { jsonColumn } from '../../utils/jsonColumn';
import { requestScope } from '../../utils/requestScope';
import { otpService } from '../auth/otp.service';

import { codLimits, isPhoneVerified, maskPhone, type CodCapKind } from './codLimits';
import { orderNumberService } from './orderNumber.service';
import { COMMITTED_STATUSES, orderStateMachine, type TransitionContext } from './orderStateMachine';

/**
 * Checkout.
 *
 * THE FIVE LAWS LIVE HERE:
 *
 *  L1 the client never sends an amount. `placeOrder` takes a provider and nothing else that could
 *     influence money; the total is recomputed from the cart by the Prompt 6 engine at the instant
 *     the order is created.
 *  L2 the order freezes that breakdown. Every amount written to Order/OrderItem is copied out of
 *     the engine's output, and `breakdownJson` keeps the whole thing verbatim for replay.
 *  L3 the webhook is the source of truth. `verifyPayment` and the webhook handler funnel into the
 *     same `confirmPayment`, which is idempotent, so whichever arrives first wins and the other is
 *     a happy no-op.
 *  L4 money movement is double-entry. Allocations are persisted with the order; transfers are
 *     created from them after capture; the ledger check must balance.
 *  L5 nothing is held without a release path. Every reservation made here is released by payment
 *     failure, abandonment, cancellation or the expiry sweep — `releaseHolds` is the single exit.
 *
 * STOCK IS RESERVED HERE, NOT IN THE CART. The cart deliberately never touches `reservedQty`; this
 * is the first moment the shopper has committed enough for a hold to be fair to other shoppers.
 */

type SessionRow = Awaited<ReturnType<typeof checkoutSessionRepository.findById>>;

/** Who confirmed a payment: the browser's verify, a webhook, or the reconciliation sweep. */
export type ConfirmationSource = 'VERIFY' | 'WEBHOOK' | 'RECONCILIATION';

/**
 * What one confirmation did (A-029): CONFIRMED the order; asked for the payment back because the
 * order did not take it (REFUND_REQUESTED, A-016); or nothing, because it was done already.
 */
export type ConfirmationOutcome = 'CONFIRMED' | 'REFUND_REQUESTED' | 'UNCHANGED';

/** A placement claim older than this belonged to a request that died; another may take over. */
const PLACEMENT_LEASE_MS = 120_000;
/**
 * A-092's class - how many times an amendment is decided again after another write moved the
 * session first, before it answers 409 WRITE_CONFLICT (one shopper's tabs, not a crowd).
 */
const AMEND_ATTEMPTS = 3;
/**
 * A-080 - orders a checkout can no longer take payment for. A session pinned to one lets go of it,
 * so the shopper places a new order rather than being answered with a dead one.
 */
const CLOSED_FOR_PAYMENT: readonly string[] = ['PAYMENT_FAILED', 'EXPIRED', 'CANCELLED'];
/** How long a concurrent submit waits for the placement in flight before answering 409. */
const PLACEMENT_WAIT_MS = 15_000;

/** Another request is placing this session's order now: nothing else may change the session. */
function placementInProgress(sessionId: string): AppError {
  return new AppError(
    409,
    'CHECKOUT_PLACEMENT_IN_PROGRESS',
    'Your order is still being placed. Check your orders in a moment before trying again.',
    { sessionId },
  );
}
/**
 * A-027 - the placement's one transaction: how long it may wait for a pooled connection, and run.
 * It holds one connection (A-083) and row locks on the cart's variants and the coupon, so other
 * placements of the same stock queue behind it rather than fail.
 */
const PLACEMENT_TX_MAX_WAIT_MS = 10_000;
const PLACEMENT_TX_TIMEOUT_MS = 15_000;

/** The ids of the rules (and the coupon) an order's price applied, as the order froze them. */
const appliedIdsColumn = jsonColumn<string[]>(undefined, 'Order.appliedRuleIdsJson');

/** F1 - the reservation's refusals that mean an automatic coupon can no longer be had. */
const AUTO_COUPON_REFUSALS = new Set([
  'COUPON_EXHAUSTED',
  'COUPON_NOT_ACTIVE',
  'COUPON_NOT_ELIGIBLE',
]);

export interface CheckoutOwner {
  customerId: string | null;
  sessionId: string | null;
}

export interface RequestMeta {
  ip?: string | null;
  userAgent?: string | null;
  referrer?: string | null;
  channel?: OrderChannel;
}

interface ResolvedAddresses {
  shipping: OrderAddressDto;
  billing: OrderAddressDto;
  shippingAddressId: string | null;
  billingAddressId: string | null;
}

/**
 * A-026 (D2) - what stands between this buyer and cash on delivery beyond the shop's switches: a
 * cap they reached (a forecast while showing the session; place decides in its transaction) and,
 * for a guest, a mobile number not yet confirmed by a code.
 */
interface CodGates {
  capReached: CodCapKind | null;
  needsCode: boolean;
  phoneMissing: boolean;
}

const NO_GATES: CodGates = { capReached: null, needsCode: false, phoneMissing: false };

/** The words a shopper reads when the open-order cap stops cash on delivery. */
const OPEN_ORDER_LIMIT_MESSAGE =
  'Cash on delivery isn’t available for this order: too many cash-on-delivery orders are ' +
  'already waiting to be delivered. It opens again once an earlier order arrives.';

function contactCodeMessage(phoneMissing: boolean): string {
  return phoneMissing
    ? 'Add your mobile number and confirm it with the code we send you to pay on delivery.'
    : 'Confirm your mobile number with the code we send you to pay on delivery.';
}

/**
 * A-005 — the contact a guest gave is how "first order" and "once per customer" recognise them; a
 * signed-in customer is recognised by their account instead, so their contact is not passed.
 */
function buyerContactOf(
  owner: CheckoutOwner,
  contact: { email?: string | null; phone?: string | null } | null | undefined,
): BuyerContact | null {
  if (owner.customerId || !contact) return null;
  const email = contact.email ?? null;
  const phone = contact.phone ?? null;
  return email || phone ? { email, phone } : null;
}

function sessionContactOf(owner: CheckoutOwner, session: NonNullable<SessionRow>) {
  return buyerContactOf(owner, { email: session.contactEmail, phone: session.contactPhone });
}

/**
 * The quote the shopper agreed to, reduced to one comparable string. A-037 - the cash on delivery
 * fee the session offered is part of it, so a fee changed mid-checkout is a PRICE_CHANGED, never a
 * different total charged on delivery; without a fee the hash is what it always was.
 */
function hashQuote(breakdown: PriceBreakdown, codFeePaise = 0): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        grand: breakdown.grandTotalPaise,
        sub: breakdown.subtotalPaise,
        discount: breakdown.discountPaise,
        shipping: breakdown.shippingPaise,
        tax: breakdown.taxPaise,
        rounding: breakdown.roundingPaise,
        coupon: breakdown.appliedCouponCode ?? null,
        lines: breakdown.lines.map((line) => [line.lineId, line.qty, line.totalPaise]),
        ...(codFeePaise > 0 ? { codFee: codFeePaise } : {}),
      }),
    )
    .digest('hex')
    .slice(0, 32);
}

function toOrderAddress(
  input: AddressCreateInput | Record<string, unknown>,
  type: 'SHIPPING' | 'BILLING',
): OrderAddressDto {
  const source = input as Record<string, unknown>;
  const text = (key: string): string => String(source[key] ?? '');
  const nullable = (key: string): string | null =>
    source[key] === undefined || source[key] === null || source[key] === ''
      ? null
      : String(source[key]);

  return {
    type,
    fullName: text('fullName'),
    phone: text('phone'),
    altPhone: nullable('altPhone'),
    line1: text('line1'),
    line2: nullable('line2'),
    landmark: nullable('landmark'),
    city: text('city'),
    state: text('state'),
    stateCode: text('stateCode'),
    pincode: text('pincode'),
    country: String(source.country ?? 'IN'),
    deliveryInstructions: nullable('deliveryInstructions'),
  };
}

export const checkoutService = {
  /* -------------------------------------------------------------- init */

  /**
   * Opens a checkout for a cart.
   *
   * Refuses on ANY blocking cart issue — `autoFix` is deliberately false, because silently
   * changing what somebody is about to pay for is worse than making them look at it. A shopper
   * with no cart (`null`: none is opened for them, A-066's class) or an empty one is refused 422
   * CART_EMPTY.
   */
  async init(
    cart: CartWithItems | null,
    input: CheckoutInitInput,
    owner: CheckoutOwner,
    meta: RequestMeta = {},
  ): Promise<CheckoutSessionDto> {
    if (!cart || cartPricingService.activeItems(cart).length === 0) {
      throw new AppError(422, 'CART_EMPTY', 'There is nothing in your cart to check out');
    }

    // BC-33: the address comes first. The cart is validated against the pincode the order will be
    // delivered to, so a pincode typed into the cart's delivery check never blocks a good address.
    const addresses = await this.resolveAddresses(input, owner);

    // BC-31 (A-026): a guest order must be reachable, so a guest names an email or a mobile number.
    if (!owner.customerId && !input.contact?.email && !input.contact?.phone) {
      throw new AppError(
        422,
        'CONTACT_REQUIRED',
        'Give an email address or a mobile number so we can reach you about this order',
        { field: 'contact.email' },
      );
    }

    // The shipping pincode decides both the delivery promise and whether COD is on the table.
    const serviceability = await this.assertServiceable(
      addresses.shipping.pincode,
      input.shippingAddressId ? 'shippingAddressId' : 'shippingAddress.pincode',
    );

    if (cart.pincode !== addresses.shipping.pincode) {
      await cartService.setPincode(cart, addresses.shipping.pincode);
      cart = await cartService.reload(cart.id);
    }

    const contact = buyerContactOf(owner, input.contact);
    const validation = await cartValidationService.validate(cart, {
      autoFix: false,
      customerId: owner.customerId,
      contact,
    });

    if (!validation.isCheckoutReady) {
      throw new AppError(
        422,
        'CART_NOT_CHECKOUT_READY',
        'Some items need attention before you can check out',
        { issues: validation.issues },
      );
    }

    const breakdown = await this.quote(cart, owner.customerId, contact);
    const settings = await paymentSettingsService.read();

    // A-080 - a session whose order failed, expired or was cancelled starts over.
    await this.releaseClosedOrder(await checkoutSessionRepository.findActiveForCart(cart.id));
    const payload = {
      cartId: cart.id,
      customerId: owner.customerId,
      sessionId: owner.sessionId,
      step: 'REVIEW',
      shippingAddressId: addresses.shippingAddressId,
      billingAddressId: addresses.billingAddressId,
      sameAsShipping: input.sameAsShipping,
      addressesJson: JSON.stringify({
        shipping: addresses.shipping,
        billing: addresses.billing,
      }),
      contactEmail: input.contact?.email ?? null,
      contactPhone: input.contact?.phone ?? null,
      customerNote: input.customerNote ?? null,
      giftMessage: input.giftMessage ?? null,
      quoteHash: hashQuote(breakdown, settings.codFeePaise),
      quotedTotalPaise: breakdown.grandTotalPaise,
      quotedAt: new Date(),
      // A-037 - the admin's hold, not the env's.
      expiresAt: paymentSettingsService.holdUntil(settings),
      status: 'ACTIVE',
    };

    // A-096's class - one open session per cart: it is found or created under the cart's row
    // lock, so two checkouts opened at once meet on one session, and a session whose order is
    // being placed is never replaced by a second one that could place another order.
    const placingSince = Date.now() - PLACEMENT_LEASE_MS;
    const cartId = cart.id;
    const session = await runInTransaction(
      async (tx) => {
        await cartRepository.lockRow(cartId, tx);
        const open = await checkoutSessionRepository.findOpenForCart(cartId, tx);
        if (open?.status === 'PLACING' && open.updatedAt.getTime() > placingSince) {
          throw placementInProgress(open.id);
        }
        return open
          ? checkoutSessionRepository.update(open.id, payload, tx)
          : checkoutSessionRepository.create(payload, tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    return this.present(session, owner, cart, {
      breakdown,
      issues: validation.issues,
      serviceability,
      settings,
      ip: meta.ip ?? null,
    });
  },

  /** Re-quotes on every read, so "the price changed while you were away" is always detectable. */
  async get(
    sessionId: string,
    owner: CheckoutOwner,
    meta: RequestMeta = {},
  ): Promise<CheckoutSessionDto> {
    const session = await this.owned(sessionId, owner);
    const cart = await cartService.reload(session.cartId);
    const contact = sessionContactOf(owner, session);

    const [breakdown, validation, settings] = await Promise.all([
      this.quote(cart, owner.customerId, contact),
      cartValidationService.validate(cart, {
        autoFix: false,
        customerId: owner.customerId,
        contact,
      }),
      paymentSettingsService.read(),
    ]);

    const addresses = this.addressesOf(session);
    const serviceability = addresses.shipping
      ? await shippingService.serviceability(addresses.shipping.pincode)
      : null;

    return this.present(session, owner, cart, {
      breakdown,
      issues: validation.issues,
      serviceability,
      settings,
      ip: meta.ip ?? null,
    });
  },

  /**
   * A-092's class - an amendment is decided on the session as it was read, and lands only on that
   * version (`updateFromVersion`): of two amendments made at once, the one that finds the version
   * moved is decided again on what the other wrote, so neither loses the other; one that finds a
   * placement holding the session is refused (409 CHECKOUT_PLACEMENT_IN_PROGRESS), because the
   * order being placed is made from the session as the placement read it.
   */
  async patch(
    sessionId: string,
    input: CheckoutPatchInput,
    owner: CheckoutOwner,
    meta: RequestMeta = {},
  ): Promise<CheckoutSessionDto> {
    let written: { version: number; resolved: ResolvedAddresses | null } | null = null;
    for (let attempt = 1; written === null; attempt += 1) {
      const session = await this.releaseClosedOrder(await this.owned(sessionId, owner));
      if (session.orderId) {
        throw new AppError(
          409,
          'CHECKOUT_ALREADY_PLACED',
          'This checkout already created an order',
        );
      }
      if (
        session.status === 'PLACING' &&
        session.updatedAt.getTime() > Date.now() - PLACEMENT_LEASE_MS
      ) {
        throw placementInProgress(session.id);
      }

      const { data, resolved } = await this.amendment(session, input, owner);
      if (await checkoutSessionRepository.updateFromVersion(session.id, session.version, data)) {
        written = { version: session.version + 1, resolved };
      } else if (attempt >= AMEND_ATTEMPTS) {
        throw new AppError(
          409,
          'WRITE_CONFLICT',
          'Your checkout changed while we saved this. Please try again.',
          { sessionId },
        );
      }
    }
    const { resolved } = written;

    // A changed address can change shipping and tax, so the agreed quote is re-established here.
    const refreshed = await this.owned(sessionId, owner);
    const cart = await cartService.reload(refreshed.cartId);

    if (resolved && cart.pincode !== resolved.shipping.pincode) {
      await cartService.setPincode(cart, resolved.shipping.pincode);
    }

    const reloaded = await cartService.reload(refreshed.cartId);
    const [breakdown, settings] = await Promise.all([
      this.quote(reloaded, owner.customerId, sessionContactOf(owner, refreshed)),
      paymentSettingsService.read(),
    ]);

    // Only on the session this amendment wrote: a later write (another amendment, which quotes
    // again itself, or a placement's claim, which compares the quote itself) is left as it is.
    await checkoutSessionRepository.updateFromVersion(sessionId, written.version, {
      quoteHash: hashQuote(breakdown, settings.codFeePaise),
      quotedTotalPaise: breakdown.grandTotalPaise,
      quotedAt: new Date(),
    });

    return this.get(sessionId, owner, meta);
  },

  /** What an amendment writes, decided on the session as read (`patch`). */
  async amendment(
    session: NonNullable<SessionRow>,
    input: CheckoutPatchInput,
    owner: CheckoutOwner,
  ): Promise<{
    data: Prisma.CheckoutSessionUpdateManyMutationInput;
    resolved: ResolvedAddresses | null;
  }> {
    const current = this.addressesOf(session);
    const resolved =
      input.shippingAddressId ||
      input.shippingAddress ||
      input.billingAddressId ||
      input.billingAddress
        ? await this.resolveAddresses(
            {
              ...input,
              sameAsShipping: input.sameAsShipping ?? session.sameAsShipping,
            } as CheckoutInitInput,
            owner,
            {
              ...current,
              shippingAddressId: session.shippingAddressId,
              billingAddressId: session.billingAddressId,
            },
          )
        : null;

    // BC-33: a new delivery address is refused here, as init refuses it, not first at place.
    if (resolved && resolved.shipping.pincode !== current.shipping?.pincode) {
      await this.assertServiceable(
        resolved.shipping.pincode,
        input.shippingAddressId ? 'shippingAddressId' : 'shippingAddress.pincode',
      );
    }

    const data: Prisma.CheckoutSessionUpdateManyMutationInput = {
      ...(input.contact?.email !== undefined ? { contactEmail: input.contact.email } : {}),
      ...(input.contact?.phone !== undefined ? { contactPhone: input.contact.phone } : {}),
      ...(input.paymentProvider ? { paymentProvider: input.paymentProvider } : {}),
      ...(input.paymentMethodHint ? { paymentMethodHint: input.paymentMethodHint } : {}),
      ...(input.customerNote !== undefined ? { customerNote: input.customerNote } : {}),
      ...(input.giftMessage !== undefined ? { giftMessage: input.giftMessage } : {}),
      ...(input.sameAsShipping !== undefined ? { sameAsShipping: input.sameAsShipping } : {}),
      ...(resolved
        ? {
            shippingAddressId: resolved.shippingAddressId,
            billingAddressId: resolved.billingAddressId,
            addressesJson: JSON.stringify({
              shipping: resolved.shipping,
              billing: resolved.billing,
            }),
          }
        : {}),
    };

    return { data, resolved };
  },

  /* ------------------------------------------------------------- place */

  /**
   * Creates the order.
   *
   * A-027 - local state is written in ONE transaction: the order with its items, addresses and
   * history, its stock holds and their reservation rows, the coupon slot, the split allocations
   * and the session's link to it. A failure anywhere leaves none of it. Two reads come before it
   * opens: the order number (a failed placement leaves a gap in order numbers, never in invoice
   * numbers) and the split, computed from rules and catalog facts so the transaction holds one
   * connection (A-083). The provider call happens AFTER it commits, because an external call
   * inside a transaction holds a database lock for as long as the internet takes - and if that
   * call fails the order row still exists, so its holds are released deliberately.
   */
  async place(
    sessionId: string,
    input: PlaceOrderInput,
    owner: CheckoutOwner,
    meta: RequestMeta = {},
  ): Promise<PlaceOrderResultDto> {
    return this.placeAttempt(sessionId, input, owner, meta, 1);
  },

  /**
   * A-003 — one order per checkout session, whatever the race. The session row is claimed with a
   * conditional update before anything is created, so of N simultaneous submits (double click,
   * client retry, two tabs) exactly one places; the others wait for it and answer with the same
   * order. The idempotency middleware is a convenience on top, not the guarantee.
   */
  async placeAttempt(
    sessionId: string,
    input: PlaceOrderInput,
    owner: CheckoutOwner,
    meta: RequestMeta,
    attempt: number,
  ): Promise<PlaceOrderResultDto> {
    const session = await this.releaseClosedOrder(await this.owned(sessionId, owner));

    if (session.orderId) {
      // Idempotent by nature: the same session must never create two orders.
      const existing = await orderRepository.findById(session.orderId);
      if (existing) {
        // A-202: answering again renews a guest's cookie, so the answer is the session's activity.
        const cart = await cartRepository.findById(session.cartId);
        if (cart) await cartService.markGuestActive(owner, cart);
        return this.toPlaceResult(existing, session.contactEmail);
      }
    }

    const claimed = await checkoutSessionRepository.claimForPlacement(
      session.id,
      new Date(Date.now() - PLACEMENT_LEASE_MS),
    );
    if (!claimed) return this.awaitPlacement(sessionId, input, owner, meta, attempt);

    try {
      return await this.placeClaimed(session, input, owner, meta);
    } finally {
      await checkoutSessionRepository
        .releasePlacementClaim(session.id)
        .catch((error: unknown) =>
          logger.error({ err: error, sessionId }, 'could not release a placement claim'),
        );
    }
  },

  /**
   * Another request holds the claim: wait until it lets go, then answer with its order. If it
   * failed before creating one, try once more ourselves - the same refusal comes back, or the
   * cart is fine now.
   */
  async awaitPlacement(
    sessionId: string,
    input: PlaceOrderInput,
    owner: CheckoutOwner,
    meta: RequestMeta,
    attempt: number,
  ): Promise<PlaceOrderResultDto> {
    const deadline = Date.now() + PLACEMENT_WAIT_MS;
    let delay = 25;

    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 250);

      const session = await this.owned(sessionId, owner);
      const held =
        session.status === 'PLACING' &&
        session.updatedAt.getTime() > Date.now() - PLACEMENT_LEASE_MS;
      if (held) continue;

      if (session.orderId) {
        const order = await orderRepository.findById(session.orderId);
        if (order) return this.toPlaceResult(order, session.contactEmail);
      }

      if (attempt < 2) return this.placeAttempt(sessionId, input, owner, meta, attempt + 1);
      break;
    }

    throw new AppError(
      409,
      'CHECKOUT_PLACEMENT_IN_PROGRESS',
      'Your order is still being placed. Check your orders in a moment before trying again.',
      { sessionId },
    );
  },

  async placeClaimed(
    session: NonNullable<SessionRow>,
    input: PlaceOrderInput,
    owner: CheckoutOwner,
    meta: RequestMeta,
  ): Promise<PlaceOrderResultDto> {
    const cart = await cartService.reload(session.cartId);
    const contact = sessionContactOf(owner, session);

    const validation = await cartValidationService.validate(cart, {
      autoFix: false,
      customerId: owner.customerId,
      contact,
    });
    if (!validation.isCheckoutReady) {
      throw new AppError(422, 'CART_NOT_CHECKOUT_READY', 'Some items need attention', {
        issues: validation.issues,
      });
    }

    const [breakdown, settings] = await Promise.all([
      this.quote(cart, owner.customerId, contact),
      paymentSettingsService.read(),
    ]);

    // L1/L2: what the shopper agreed to is compared with what the engine says NOW, and a difference
    // stops the order rather than quietly charging a different number.
    if (hashQuote(breakdown, settings.codFeePaise) !== session.quoteHash) {
      throw new AppError(409, 'PRICE_CHANGED', 'The price changed while you were checking out', {
        previousTotalPaise: session.quotedTotalPaise,
        currentTotalPaise: breakdown.grandTotalPaise,
        breakdown,
      });
    }

    const provider = (input.paymentProvider ?? 'RAZORPAY') as PaymentProvider;
    // A-037 - a COD order is priced with its fee, exactly as the session's methods[] showed it.
    const priced =
      provider === 'COD'
        ? await this.codQuote(cart, owner.customerId, contact, breakdown, settings)
        : breakdown;
    const codAvailable =
      provider === 'COD' && cart.pincode
        ? (await shippingService.serviceability(cart.pincode)).codAvailable
        : true;
    // A-026 (D2) - the buyer's caps and a guest's confirmed number. The cap is counted again in the
    // placement's transaction, under the guard of each key: that count decides.
    const cod =
      provider === 'COD'
        ? await this.codGates(
            owner,
            session,
            settings,
            meta.ip,
            codAvailable,
            priced.grandTotalPaise,
          )
        : { gates: NO_GATES, identity: null };
    await this.assertProviderAllowed(
      provider,
      priced.grandTotalPaise,
      codAvailable,
      settings,
      cod.gates,
    );

    const addresses = this.addressesOf(session);
    if (!addresses.shipping) {
      throw new AppError(422, 'ADDRESS_REQUIRED', 'A shipping address is needed to place an order');
    }

    // BC-36: a note sent with place is the shopper's last word; the order copies the session's.
    const note = input.customerNote === undefined ? undefined : input.customerNote || null;
    if (note !== undefined && note !== session.customerNote) {
      await checkoutSessionRepository.update(session.id, { customerNote: note });
      session = { ...session, customerNote: note };
    }

    const order = await this.createOrder({
      cart,
      session,
      breakdown: priced,
      addresses: addresses as { shipping: OrderAddressDto; billing: OrderAddressDto },
      owner,
      provider,
      meta,
      settings,
      codIdentity: cod.identity,
    }).catch(async (error: unknown) => {
      // F1, F2 - an automatic offer this placement was priced with is gone: another order placed
      // at the same moment took a rule's or an automatic coupon's last use, or the buyer can no
      // longer use that coupon. The shopper chose neither, so this is a price change like any
      // other (L1/L2): the placement rolled back whole and is priced again without it, in a fresh
      // request scope so the offers are read again rather than taken from this request's memo.
      const offerGone =
        error instanceof AppError &&
        (error.code === DISCOUNT_RULE_USED_UP ||
          (priced.appliedCouponAutomatic === true && AUTO_COUPON_REFUSALS.has(error.code)));
      if (!offerGone) throw error;
      const current = await requestScope.run(() => this.quote(cart, owner.customerId, contact));
      throw new AppError(409, 'PRICE_CHANGED', 'The price changed while you were checking out', {
        previousTotalPaise: session.quotedTotalPaise,
        currentTotalPaise: current.grandTotalPaise,
        breakdown: current,
      });
    });

    if (provider === 'COD') return this.confirmCod(order, owner);

    // Everything above is committed; only now do we talk to the outside world.
    try {
      const providerOrder = await paymentDriver.createOrder({
        amountPaise: order.grandTotalPaise,
        currency: 'INR',
        receipt: order.orderNumber,
        notes: { orderId: order.id, orderNumber: order.orderNumber },
        // A-015 - the order carries its capture policy, so Razorpay and reconciliation share it.
        capture: { mode: settings.captureMode, windowMinutes: settings.captureWindowMinutes },
      });

      const paymentRow = await paymentRepository.create({
        orderId: order.id,
        provider: 'RAZORPAY',
        status: 'PENDING',
        attemptNumber: (await paymentRepository.countAttempts(order.id)) + 1,
        amountPaise: order.grandTotalPaise,
        providerOrderId: providerOrder.providerOrderId,
        idempotencyKey: order.orderNumber,
      });

      await checkoutSessionRepository.update(session.id, {
        step: 'PAYMENT',
        paymentProvider: provider,
      });

      return {
        orderId: order.id,
        orderNumber: order.orderNumber,
        status: order.status as PlaceOrderResultDto['status'],
        paymentStatus: 'PENDING',
        provider,
        providerOrderId: providerOrder.providerOrderId,
        amountPaise: order.grandTotalPaise,
        currency: 'INR',
        keyId: env.RAZORPAY_KEY_ID ?? 'rzp_test_mock0000000000',
        prefill: {
          name: addresses.shipping.fullName,
          email: session.contactEmail,
          contact: addresses.shipping.phone,
        },
        requiresPayment: true,
        ...(paymentRow ? {} : {}),
      };
    } catch (error) {
      // L5: the provider refused, so nothing may stay held.
      logger.error({ err: error, orderId: order.id }, 'provider order creation failed');
      await this.failOrder(order, 'PROVIDER_ORDER_FAILED');
      throw error;
    }
  },

  /* ------------------------------------------------------------ verify */

  /**
   * The browser's optimistic confirmation. Everything it does is also reachable from the webhook,
   * so this is a convenience, never the only path (L3).
   *
   * A-031 - a valid signature proves the shopper finished Razorpay's checkout, not that the money
   * was captured. So verify reads the payment back - one bounded call (M6) - and confirms only a
   * payment Razorpay reports captured. An authorised one is recorded AUTHORIZED and the order
   * waits (A-015) for Razorpay to capture it (AUTOMATIC) or the worker to (MANUAL); the worker is
   * asked to look now. A read that fails is never a 5xx hiding a payment: the shopper is told it
   * is pending and may ask again, and the webhook or the worker settles it.
   */
  async verifyPayment(input: {
    providerOrderId: string;
    providerPaymentId: string;
    signature: string;
  }): Promise<VerifyPaymentResultDto> {
    const valid = paymentDriver.verifyPaymentSignature(input);

    if (!valid) {
      // Logged as a security event: a bad signature is either a bug or an attack, never routine.
      logger.warn(
        { providerOrderId: input.providerOrderId, providerPaymentId: input.providerPaymentId },
        'payment signature verification failed',
      );
      throw new AppError(400, 'INVALID_PAYMENT_SIGNATURE', 'That payment could not be verified');
    }

    const anchor = await paymentRepository.findByProviderOrderId(input.providerOrderId);
    if (!anchor) {
      throw AppError.notFound('No payment is waiting for that provider order', {
        providerOrderId: input.providerOrderId,
      });
    }

    const order = await orderRepository.findById(anchor.orderId);
    if (!order) throw AppError.notFound('Order not found', { orderId: anchor.orderId });

    // A-014 - the attempt the shopper just paid with, by its Razorpay payment id.
    const paymentRow = await paymentRepository.attemptFor({
      orderId: order.id,
      providerOrderId: input.providerOrderId,
      providerPaymentId: input.providerPaymentId,
      amountPaise: order.grandTotalPaise,
    });

    const alreadyConfirmed = order.paymentStatus === 'CAPTURED';
    const confirmWith = async (provider: ProviderPayment | null) => {
      const { order: after, outcome } = await this.confirmPayment({
        orderId: order.id,
        paymentId: paymentRow.id,
        providerPaymentId: input.providerPaymentId,
        signature: input.signature,
        ...(provider
          ? {
              method: provider.method,
              methodDetail: provider.methodDetail,
              // Razorpay captures the whole authorised amount or nothing.
              capturedPaise: provider.amountPaise,
              feePaise: provider.feePaise,
            }
          : {}),
        source: 'VERIFY',
      });
      return this.verifyAnswer(after, paymentRow.id, outcome, alreadyConfirmed);
    };

    // The webhook recorded the capture first: there is nothing to ask Razorpay.
    if (paymentRow.status === 'CAPTURED') return confirmWith(null);

    let provider: ProviderPayment;
    try {
      provider = await paymentDriver.fetchPayment(input.providerPaymentId);
    } catch (error) {
      logger.warn(
        { err: error, orderId: order.id, providerPaymentId: input.providerPaymentId },
        'verify could not read the payment from Razorpay; the webhook or the worker settles it',
      );
      await orderRepository.schedulePaymentCheck(order.id, new Date());
      return this.verifyAnswer(order, paymentRow.id, 'PENDING', alreadyConfirmed);
    }

    switch (provider.status) {
      case 'captured':
      case 'refunded':
        return confirmWith(provider);
      case 'failed':
        // A-014 - this attempt failed; the order stays payable with another.
        await paymentRepository.advance(paymentRow.id, 'FAILED', {
          failedAt: new Date(),
          errorCode: provider.errorCode,
          errorDescription: provider.errorDescription,
          errorSource: provider.errorSource,
          errorStep: provider.errorStep,
          errorReason: provider.errorReason,
        });
        return this.verifyAnswer(order, paymentRow.id, 'FAILED', alreadyConfirmed);
      default:
        if (provider.status === 'authorized') {
          await paymentRepository.advance(paymentRow.id, 'AUTHORIZED', {
            authorizedAt: new Date(),
            providerSignature: input.signature,
            ...(provider.method ? { method: provider.method } : {}),
          });
        }
        // AUTOMATIC: Razorpay captures it and its webhook confirms the order; MANUAL: the worker
        // captures it. Either way reconciliation looks at it on its next run, not after the hold.
        await orderRepository.schedulePaymentCheck(order.id, new Date());
        return this.verifyAnswer(order, paymentRow.id, 'PENDING', alreadyConfirmed);
    }
  },

  /** A-031 - what verify answers, from what happened to this payment and the order as it is now. */
  async verifyAnswer(
    order: OrderWithDetail,
    paymentId: string,
    happened: ConfirmationOutcome | 'PENDING' | 'FAILED',
    alreadyConfirmed: boolean,
  ): Promise<VerifyPaymentResultDto> {
    const refund = await refundRepository.findByClientReference(
      `${order.orderNumber}/${paymentId}/REFUND`,
    );
    const paidByThis =
      COMMITTED_STATUSES.includes(order.status as OrderStatus) &&
      (order.confirmedPaymentId ?? paymentId) === paymentId;

    const outcome: VerifyPaymentOutcome =
      happened === 'FAILED'
        ? 'PAYMENT_FAILED'
        : happened === 'REFUND_REQUESTED' || (happened !== 'PENDING' && refund)
          ? 'REFUND_REQUESTED'
          : happened === 'CONFIRMED' || (happened === 'UNCHANGED' && paidByThis)
            ? 'CONFIRMED'
            : 'PAYMENT_PENDING';

    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: order.status as VerifyPaymentResultDto['status'],
      paymentStatus: order.paymentStatus as VerifyPaymentResultDto['paymentStatus'],
      alreadyConfirmed,
      outcome,
      refundPaise: outcome === 'REFUND_REQUESTED' ? (refund?.amountPaise ?? null) : null,
    };
  },
  /**
   * The one place a payment confirms an order. Called by verify, by the webhook and by
   * reconciliation, any number of times (L3).
   *
   * A-029 - ONE TRANSACTION holds the payment's compare-and-set and the order's: the order's row
   * lock, then the payment into CAPTURED, then the order into CONFIRMED with its money and its
   * history row - or, when the order no longer waits for this money (A-016), the capture recorded
   * on it and its refund asked for. A crash leaves all of that or none of it. A payment an earlier
   * call captured, which stopped before the order moved, still confirms the order; otherwise a
   * repeat changes nothing.
   *
   * What follows - the holds becoming the sale, the Route transfers, the confirmation email - is
   * made due in the same transaction (`followUpAt`) and run by the worker (`orderFollowUp.service`)
   * as steps keyed on the order's state, each safe to run again. Here only the holds become the
   * sale, so a shopper waiting on verify sees their order complete; the worker's own callers (the
   * webhook, reconciliation) then run every step at once.
   */
  async confirmPayment(input: {
    orderId: string;
    paymentId: string;
    providerPaymentId: string;
    signature?: string;
    method?: string | null;
    methodDetail?: string | null;
    capturedPaise?: number;
    feePaise?: number | null;
    source: ConfirmationSource;
  }): Promise<{ order: OrderWithDetail; outcome: ConfirmationOutcome }> {
    const before = await orderRepository.findById(input.orderId);
    if (!before) throw AppError.notFound('Order not found', { orderId: input.orderId });

    const capturedPaise = input.capturedPaise ?? before.grandTotalPaise;
    const via = input.source.toLowerCase();

    const outcome = await runInTransaction(
      async (tx): Promise<ConfirmationOutcome> => {
        await orderRepository.lockForUpdate(before.id, tx);

        const won = await paymentRepository.markCaptured(
          input.paymentId,
          {
            providerPaymentId: input.providerPaymentId,
            ...(input.signature ? { providerSignature: input.signature } : {}),
            ...(input.method ? { method: input.method } : {}),
            ...(input.methodDetail ? { methodDetail: input.methodDetail } : {}),
            capturedPaise,
            ...(input.feePaise !== undefined && input.feePaise !== null
              ? { feePaise: input.feePaise }
              : {}),
          },
          tx,
        );
        // Lost: an earlier call captured it. Carried on only if that call stopped before the
        // order took the money - the next write matches nothing otherwise.
        if (!won && (await paymentRepository.statusOf(input.paymentId, tx)) !== 'CAPTURED') {
          return 'UNCHANGED';
        }

        const confirmed = await orderStateMachine.confirmCaptureIn(
          tx,
          before.id,
          {
            paymentStatus: 'CAPTURED',
            paidPaise: capturedPaise,
            duePaise: Math.max(before.grandTotalPaise - capturedPaise, 0),
            confirmedAt: new Date(),
            expiresAt: null,
            paymentCheckAt: null,
            confirmedPaymentId: input.paymentId,
            followUpAt: new Date(),
            followUpAttempts: 0,
            followUpError: null,
          },
          `payment captured via ${via}`,
        );
        if (confirmed) {
          // A-129: the confirmation's counters commit with it.
          await orderStateMachine.announceConfirmedIn(tx, before);
          return 'CONFIRMED';
        }

        // A-016 - the order closed first, or another payment paid it. Only the call that captured
        // this payment records it on the order and asks for it back, so a repeat never adds it
        // twice; the refund is keyed on the payment besides.
        if (!won) return 'UNCHANGED';
        await this.recordClosedCaptureIn(tx, before.id, input.paymentId, capturedPaise, via);
        return 'REFUND_REQUESTED';
      },
      // Reads under the lock see what the previous holder committed.
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    const order = (await orderRepository.findById(before.id))!;

    if (outcome === 'CONFIRMED') {
      logger.info({ orderId: order.id, to: 'CONFIRMED' }, 'order confirmed');
      // DB-only, and run again by the follow-up steps should it fail here: the confirmation made
      // them due in its own transaction, so a failure is left to them, never the shopper's.
      await this.commitHolds(order).catch((error: unknown) =>
        logger.warn(
          { err: error, orderId: order.id },
          'what follows the confirmation is left for the order-follow-up job',
        ),
      );
    } else if (outcome === 'REFUND_REQUESTED') {
      logger.error(
        { orderId: order.id, paymentId: input.paymentId, status: order.status },
        'payment captured for an order that did not take it; refund requested',
      );
    } else {
      logger.debug(
        { orderId: order.id, source: input.source },
        'payment was already captured; confirmation is a no-op',
      );
    }

    return { order, outcome };
  },

  /**
   * A-016 — money captured for an order that did not take it (closed first, or paid already by
   * another attempt), inside the capture's transaction. It is recorded on the order, so
   * `paid_equals_captured` and `closed_order_holds_no_money` see it, and a full refund is
   * requested at once; the order keeps its status and the refund waits on
   * `/admin/payments/attention` until it is executed.
   */
  async recordClosedCaptureIn(
    tx: Prisma.TransactionClient,
    orderId: string,
    paymentId: string,
    capturedPaise: number,
    via: string,
  ): Promise<void> {
    const order = await orderRepository.paymentStateIn(tx, orderId);
    const alreadyPaid = order.paymentStatus === 'CAPTURED';

    await orderRepository.recordClosedCapture(orderId, capturedPaise, tx);
    await refundService.recordAmountRefundIn(tx, orderId, {
      paymentId,
      amountPaise: capturedPaise,
      reason: alreadyPaid ? 'DUPLICATE_PAYMENT' : 'ORDER_CANCELLED',
      note: alreadyPaid
        ? `A second payment captured via ${via} for an order already paid`
        : `Captured via ${via} after the order was ${order.status}`,
      requestedByType: 'SYSTEM',
      clientReference: `${order.orderNumber}/${paymentId}/REFUND`,
    });
  },
  /* -------------------------------------------------------------- COD */

  async confirmCod(order: OrderWithDetail, owner: CheckoutOwner): Promise<PlaceOrderResultDto> {
    // Its PENDING COD payment row was written with the order, in the placement's transaction. The
    // confirmation commits with its follow-up steps due (A-029), and those make the holds the sale:
    // a process that dies in between leaves a confirmed order the worker finishes, never sold
    // units on an order the expiry sweep would close without giving them back (the Phase 3 sweep).
    const confirmed = await orderStateMachine.transition(order, 'CONFIRMED', {
      note: 'cash on delivery — confirmed without a payment',
      actorType: 'SYSTEM',
      unpaidConfirmation: true,
      data: { followUpAt: new Date() },
    });

    const { runFollowUpNow } = await import('./orderFollowUp.service');
    await runFollowUpNow(confirmed.id);

    await this.completeSessionFor(confirmed, owner);

    return {
      orderId: confirmed.id,
      orderNumber: confirmed.orderNumber,
      status: confirmed.status as PlaceOrderResultDto['status'],
      paymentStatus: 'PENDING',
      provider: 'COD',
      providerOrderId: null,
      amountPaise: confirmed.grandTotalPaise,
      currency: 'INR',
      keyId: null,
      prefill: { name: null, email: null, contact: null },
      requiresPayment: false,
    };
  },

  /* ------------------------------------------------------------- holds */

  /**
   * Turns reservations into a real stock movement and spends the coupon.
   *
   * `inventory.service` is the ONLY thing that writes stock: `consume` settles each reservation
   * and records the sale (reason ORDER_FULFILLED) under one row lock, so `stockQty` and
   * `reservedQty` drop together and the unit is never free for another checkout in between
   * (A-010). The money has already moved, so a failure is not a rollback of the order - but it is
   * never silent either: the hold stays RESERVED on a confirmed order, which the ledger check and
   * the needs-attention queue report and the reconciliation sweep retries.
   */
  async commitHolds(order: OrderWithDetail): Promise<void> {
    const reservations = await stockReservationRepository.active(order.id);

    for (const reservation of reservations) {
      try {
        await inventoryService.consume(
          reservation,
          { refType: 'ORDER', refId: order.id, note: `order ${order.orderNumber}` },
          { actorType: 'SYSTEM', actorId: null },
        );
      } catch (error) {
        logger.error(
          { err: error, orderId: order.id, variantId: reservation.variantId },
          'could not consume a stock reservation for a confirmed order; it stays held for the sweep',
        );
      }
    }

    // A-029 (S2) - the coupon and discount rules spent (F2) and the cart converted are this
    // confirmation's to finish: both are tried, and a failure fails the step, so the order's
    // follow-up runs it again after its back-off instead of leaving them held and the cart open
    // for good.
    const failures: unknown[] = [];
    for (const settle of [
      () => this.settleDiscounts(order, 'CONFIRM'),
      () => this.markCartConverted(order),
    ]) {
      await settle().catch((error: unknown) => failures.push(error));
    }
    if (failures.length > 0) throw failures[0];
  },

  /** L5's single exit: everything this order is holding goes back. Safe to call twice. */
  async releaseHolds(order: OrderWithDetail, reason: string): Promise<void> {
    const reservations = await stockReservationRepository.active(order.id);

    for (const reservation of reservations) {
      // Settled and given back in one transaction (the Phase 3 sweep): a release that fails
      // leaves the hold RESERVED on this closed order, and reconciliation gives it back.
      await inventoryService
        .releaseHold(reservation, reason === 'EXPIRED' ? 'EXPIRED' : 'RELEASED', reason)
        .catch((error: unknown) =>
          logger.error(
            { err: error, orderId: order.id, variantId: reservation.variantId },
            'could not give a stock reservation back; reconciliation releases it',
          ),
        );
    }

    await this.settleDiscounts(order, 'RELEASE');
  },

  /**
   * The order's coupon slot and the uses of its discount rules (F2) settle together, on every path
   * that confirms or lets go of the order: kept on confirmation, handed back exactly once on
   * release. One that fails does not stop the other. A confirmation either missed fails the step,
   * so the order's follow-up runs it again after its back-off (A-029; the Part F sweep for the
   * rule uses); what a closed order still holds after a failed release, reconciliation's orphan
   * step gives back (L5, A-276).
   */
  async settleDiscounts(order: OrderWithDetail, action: 'CONFIRM' | 'RELEASE'): Promise<void> {
    const unsettled: unknown[] = [];
    await (
      action === 'CONFIRM'
        ? discountRuleRedemptionService.confirm(order.id)
        : discountRuleRedemptionService.release(order.id)
    ).catch((error: unknown) => {
      logger.error(
        { err: error, orderId: order.id, action },
        'discount rule uses could not settle',
      );
      unsettled.push(error);
    });

    await this.settleCoupon(order, action);

    if (action === 'CONFIRM' && unsettled.length > 0) throw unsettled[0];
  },

  /** The order's coupon slot: spent on confirmation (a failure throws), handed back on release. */
  async settleCoupon(order: OrderWithDetail, action: 'CONFIRM' | 'RELEASE'): Promise<void> {
    if (!order.couponCode) return;

    const redemption = await prisma.couponRedemption.findFirst({
      where: { orderId: order.id, status: 'RESERVED' },
    });
    if (!redemption) return;

    if (action === 'CONFIRM') {
      // A failure is the follow-up's to retry (`commitHolds`); a reservation the order's close
      // released meanwhile is settled, and never spent.
      await couponRedemptionService.confirm(redemption.id, order.id).catch((error: unknown) => {
        if (error instanceof AppError && error.code === 'REDEMPTION_RELEASED') return;
        throw error;
      });
      return;
    }

    try {
      await couponRedemptionService.release(redemption.id);
    } catch (error) {
      logger.error({ err: error, orderId: order.id, action }, 'coupon redemption could not settle');
    }
  },

  async markCartConverted(order: OrderWithDetail): Promise<void> {
    if (!order.cartId) return;

    // A-051 - an idle (ABANDONED) cart is still its owner's: it converts as an ACTIVE one does.
    await cartRepository.markConverted(order.cartId, order.id);
  },

  /* ----------------------------------------------------- failure paths */

  /**
   * A-016 — closes an unpaid order. The status moves FIRST, and only while the payment is still
   * PENDING; only the caller that moved it releases the holds. A capture that claimed the order
   * first keeps them, and money that arrives after the close is refunded (`recordClosedCaptureIn`),
   * never used to revive an order without its holds. `null` when it was no longer this caller's.
   */
  async closeUnpaid(
    order: OrderWithDetail,
    to: 'PAYMENT_FAILED' | 'EXPIRED' | 'CANCELLED',
    context: TransitionContext,
  ): Promise<OrderWithDetail | null> {
    try {
      return await orderStateMachine.transition(order, to, {
        ...context,
        expect: { paymentStatus: 'PENDING' },
      });
    } catch (error) {
      if (error instanceof AppError && error.code === 'ORDER_CHANGED') return null;
      throw error;
    }
  },

  async failOrder(order: OrderWithDetail, reason: string): Promise<OrderWithDetail> {
    const failed = await this.closeUnpaid(order, 'PAYMENT_FAILED', {
      note: reason,
      actorType: 'SYSTEM',
      data: { paymentStatus: 'FAILED' },
      // A-085 (S2) - the customer's message commits with the failure, by the caller that made it:
      // keyed by the order as it failed, so a later failure after another attempt is a new one.
      within: async (tx) => {
        await outbox.enqueue(tx, {
          topic: 'notification.order',
          aggregateType: 'Order',
          aggregateId: order.id,
          payload: { event: 'PAYMENT_FAILED', orderId: order.id, shipmentId: null, context: {} },
          dedupeKey: `notify:PAYMENT_FAILED:${order.id}:${order.version}`,
        });
      },
    });
    if (!failed) return (await orderRepository.findById(order.id))!;

    await this.releaseHolds(failed, reason);

    return failed;
  },

  async abandon(sessionId: string, owner: CheckoutOwner): Promise<{ released: boolean }> {
    const session = await this.owned(sessionId, owner);

    // S1 - only a session nobody is placing is given up, by compare-and-set: a placement in flight
    // has written its order and is asking Razorpay for it, and failing that order now would hand
    // the shopper a payment for an order already closed. One that ended already keeps its status.
    const staleBefore = new Date(Date.now() - PLACEMENT_LEASE_MS);
    if (!(await checkoutSessionRepository.abandon(session.id, staleBefore))) {
      const current = await checkoutSessionRepository.findById(session.id);
      if (current?.status === 'PLACING') {
        throw new AppError(
          409,
          'CHECKOUT_PLACEMENT_IN_PROGRESS',
          'Your order is still being placed. Check your orders in a moment before trying again.',
          { sessionId },
        );
      }
    }

    if (!session.orderId) return { released: false };

    const order = await orderRepository.findById(session.orderId);
    // A confirmed order is never unwound by somebody closing a tab.
    if (!order || order.status !== 'PENDING_PAYMENT') return { released: false };

    await this.failOrder(order, 'ABANDONED');
    return { released: true };
  },

  /**
   * Checkout sessions past their expiry end. Unpaid ORDERS are not expired here, on the clock
   * alone: one is given up only after Razorpay has been asked (reconciliation, A-015).
   */
  async expireStaleSessions(now = new Date(), limit = 1_000): Promise<number> {
    const { count } = await checkoutSessionRepository.expireStale(now, limit);
    return count;
  },

  /* ------------------------------------- a guest's mobile number (A-026, D2) */

  /**
   * Sends a one-time code to the session's mobile number, when this checkout needs one before
   * paying on delivery (methods[] COD says CONTACT_UNVERIFIED). The code is otp.service's: hashed,
   * single-use, limited per number and per hour. Where no code can be delivered the route is off.
   */
  async requestContactCode(
    sessionId: string,
    owner: CheckoutOwner,
    meta: RequestMeta = {},
  ): Promise<CheckoutContactCodeDto> {
    const session = await this.releaseClosedOrder(await this.owned(sessionId, owner));
    if (session.orderId) {
      throw new AppError(409, 'CHECKOUT_ALREADY_PLACED', 'This checkout already created an order');
    }

    const settings = await paymentSettingsService.read();
    if (!codLimits.needsCode(owner, session, settings)) {
      throw new AppError(
        409,
        'CONTACT_CODE_NOT_NEEDED',
        isPhoneVerified(session)
          ? 'Your mobile number is already confirmed'
          : 'This checkout does not need a code',
        { contactPhoneVerified: isPhoneVerified(session) },
      );
    }
    if (!session.contactPhone) {
      throw new AppError(
        422,
        'CONTACT_PHONE_REQUIRED',
        'Add your mobile number first, then ask for a code',
        { field: 'contact.phone' },
      );
    }

    const issued = await otpService.issue({
      destination: session.contactPhone,
      purpose: 'ORDER_CONFIRM',
      channel: 'SMS',
      ip: meta.ip ?? null,
    });

    return {
      destination: maskPhone(session.contactPhone),
      channel: 'SMS',
      expiresInSeconds: issued.expiresInSeconds,
      resendAfterSeconds: issued.resendAfterSeconds,
      ...(issued.devCode ? { devCode: issued.devCode } : {}),
    };
  },

  /** Checks the code; the session's number is then confirmed until it is changed. */
  async verifyContact(
    sessionId: string,
    input: CheckoutContactVerifyInput,
    owner: CheckoutOwner,
    meta: RequestMeta = {},
  ): Promise<CheckoutSessionDto> {
    const session = await this.releaseClosedOrder(await this.owned(sessionId, owner));
    if (session.orderId) {
      throw new AppError(409, 'CHECKOUT_ALREADY_PLACED', 'This checkout already created an order');
    }
    if (!session.contactPhone) {
      throw new AppError(
        422,
        'CONTACT_PHONE_REQUIRED',
        'Add your mobile number first, then ask for a code',
        { field: 'contact.phone' },
      );
    }

    await otpService.verify(session.contactPhone, input.code, 'ORDER_CONFIRM');
    // The number the code went to. Changed meanwhile, the session's number differs from it and is
    // simply not confirmed (isPhoneVerified compares the two).
    await checkoutSessionRepository.update(session.id, {
      contactVerifiedPhone: session.contactPhone,
      contactVerifiedAt: new Date(),
    });

    return this.get(sessionId, owner, meta);
  },

  /* ------------------------------------------------------------ helpers */

  /**
   * The session's quote: the engine's breakdown, its money untouched (RULE 1); BC-78 - each line
   * also says whether its product is made in the shop's own workshop, from what the quote read
   * about the line (no further read).
   */
  async quote(
    cart: CartWithItems,
    customerId: string | null,
    contact: BuyerContact | null = null,
    codFeePaise = 0,
  ): Promise<PriceBreakdown> {
    const { breakdown, priced, facts } = await cartPricingService.quote(cart, {
      customerId,
      ...(contact ? { contact } : {}),
      ...(codFeePaise > 0 ? { codFeePaise } : {}),
    });
    const workshop = new Map(facts.map((fact) => [fact.lineId, fact.manufacturedInHouse]));
    return {
      ...breakdown,
      lines: breakdown.lines.map((line, index) => ({
        ...line,
        manufacturedInHouse: workshop.get(priced[index]?.id ?? '') ?? false,
      })),
    };
  },

  /**
   * A-037 - what a cash-on-delivery order costs: the engine's quote with the payment settings' fee,
   * or the session's own quote when there is no fee to charge.
   */
  async codQuote(
    cart: CartWithItems,
    customerId: string | null,
    contact: BuyerContact | null,
    breakdown: PriceBreakdown,
    settings: PaymentSettingsDto,
  ): Promise<PriceBreakdown> {
    if (settings.codFeePaise <= 0 || breakdown.lines.length === 0) return breakdown;
    return this.quote(cart, customerId, contact, settings.codFeePaise);
  },

  async owned(sessionId: string, owner: CheckoutOwner): Promise<NonNullable<SessionRow>> {
    const session = await checkoutSessionRepository.findById(sessionId);

    // A miss and a mismatch answer the same way, so session ids cannot be enumerated.
    const mine = session
      ? owner.customerId
        ? session.customerId === owner.customerId
        : session.sessionId === owner.sessionId
      : false;

    if (!session || !mine) throw AppError.notFound('Checkout session not found', { sessionId });
    return session;
  },

  addressesOf(session: NonNullable<SessionRow>): {
    shipping: OrderAddressDto | null;
    billing: OrderAddressDto | null;
  } {
    if (!session.addressesJson) return { shipping: null, billing: null };

    try {
      const parsed = JSON.parse(session.addressesJson) as {
        shipping?: OrderAddressDto;
        billing?: OrderAddressDto;
      };
      return { shipping: parsed.shipping ?? null, billing: parsed.billing ?? null };
    } catch {
      return { shipping: null, billing: null };
    }
  },

  /**
   * Saved addresses are re-read from the book (and ownership enforced); guests may pass one inline.
   * Either way the result is a SNAPSHOT — the order never points at a mutable address row.
   *
   * A-168 - an edit (`current`: the session's addresses and the saved ones they came from) keeps
   * what it does not replace: a billing-only edit keeps the delivery address and its saved id, and
   * a delivery-only edit keeps a separate billing address and its saved id.
   */
  async resolveAddresses(
    input: CheckoutInitInput,
    owner: CheckoutOwner,
    current?: {
      shipping: OrderAddressDto | null;
      billing: OrderAddressDto | null;
      shippingAddressId: string | null;
      billingAddressId: string | null;
    },
  ): Promise<ResolvedAddresses> {
    let shipping: OrderAddressDto | null = current?.shipping ?? null;
    let shippingAddressId: string | null = current?.shippingAddressId ?? null;

    if (input.shippingAddressId) {
      if (!owner.customerId) {
        throw new AppError(401, 'AUTH_REQUIRED', 'Sign in to use a saved address', {
          field: 'shippingAddressId',
        });
      }
      const row = await addressRepository.findOwned(owner.customerId, input.shippingAddressId);
      if (!row) throw AppError.notFound('That address is not in your address book');

      shipping = toOrderAddress(row, 'SHIPPING');
      shippingAddressId = row.id;
    } else if (input.shippingAddress) {
      shipping = toOrderAddress(input.shippingAddress, 'SHIPPING');
      shippingAddressId = null;
    }

    if (!shipping) {
      throw new AppError(422, 'ADDRESS_REQUIRED', 'A shipping address is needed to check out', {
        field: 'shippingAddressId',
      });
    }

    let billing: OrderAddressDto = { ...shipping, type: 'BILLING' };
    let billingAddressId: string | null = shippingAddressId;

    if (!input.sameAsShipping) {
      if (input.billingAddressId) {
        if (!owner.customerId) {
          throw new AppError(401, 'AUTH_REQUIRED', 'Sign in to use a saved address', {
            field: 'billingAddressId',
          });
        }
        const row = await addressRepository.findOwned(owner.customerId, input.billingAddressId);
        if (!row) throw AppError.notFound('That address is not in your address book');

        billing = toOrderAddress(row, 'BILLING');
        billingAddressId = row.id;
      } else if (input.billingAddress) {
        billing = toOrderAddress(input.billingAddress, 'BILLING');
        billingAddressId = null;
      } else if (current?.billing) {
        billing = current.billing;
        billingAddressId = current.billingAddressId;
      }
    }

    return { shipping, billing, shippingAddressId, billingAddressId };
  },

  /**
   * The delivery promise for a pincode; 422 NOT_SERVICEABLE when the shop does not deliver there.
   * `field` is where the address came from: a saved one, or the pincode of an inline one.
   */
  async assertServiceable(
    pincode: string,
    field: 'shippingAddressId' | 'shippingAddress.pincode' = 'shippingAddress.pincode',
  ) {
    const serviceability = await shippingService.serviceability(pincode);
    if (!serviceability.isServiceable) {
      throw new AppError(422, 'NOT_SERVICEABLE', 'We do not deliver to that pincode yet', {
        pincode,
        field,
      });
    }
    return serviceability;
  },

  /**
   * BC-37 and A-037 - why a method is not offered now, by the admin's payment settings and what
   * this server can do; null when it is. One rule for methods[] and for place, so the session
   * never offers what place refuses.
   */
  onlineRefusal(settings: PaymentSettingsDto): [CheckoutUnavailableCode, string] | null {
    // Razorpay is on hold, and the mock cannot vouch for a payment in production.
    if (!onlinePaymentsEnabled)
      return ['ONLINE_UNAVAILABLE', 'Online payment is not available yet'];
    if (!settings.methodsEnabled.includes('RAZORPAY')) {
      return ['DISABLED', 'Online payment is switched off'];
    }
    return null;
  },

  codRefusal(
    amountPaise: number,
    codAvailable: boolean,
    settings: PaymentSettingsDto,
    gates: CodGates = NO_GATES,
  ): [CheckoutUnavailableCode, string] | null {
    if (!settings.codEnabled || !settings.methodsEnabled.includes('COD')) {
      return ['DISABLED', 'Cash on delivery is switched off'];
    }
    if (!codAvailable) return ['PINCODE', 'Not offered at this pincode'];
    if (amountPaise > settings.codMaxOrderPaise) {
      return ['LIMIT', 'This order is too large for cash on delivery'];
    }
    // A-026 (D2): a cap the buyer reached outranks the code - confirming a number cannot lift it.
    if (gates.capReached) {
      return ['OPEN_ORDER_LIMIT', 'Too many cash-on-delivery orders are waiting to be delivered'];
    }
    if (gates.needsCode) {
      return [
        'CONTACT_UNVERIFIED',
        gates.phoneMissing
          ? 'Add your mobile number and confirm it with a code to pay on delivery'
          : 'Confirm your mobile number with a code to pay on delivery',
      ];
    }
    return null;
  },

  /**
   * A-026 (D2) - the gates of a COD order for this buyer, asked only when the shop's switches
   * would offer it. While showing a session the cap count is a forecast; place counts again in its
   * transaction, under the guard of each key, and that count decides.
   */
  async codGates(
    owner: CheckoutOwner,
    session: NonNullable<SessionRow>,
    settings: PaymentSettingsDto,
    ip: string | null | undefined,
    codAvailable: boolean,
    amountPaise: number,
  ): Promise<{ gates: CodGates; identity: CodIdentityKeys | null }> {
    if (this.codRefusal(amountPaise, codAvailable, settings) !== null) {
      return { gates: NO_GATES, identity: null };
    }
    const identity = await codLimits.identityOf(
      owner,
      { email: session.contactEmail, phone: session.contactPhone },
      ip,
    );
    return {
      identity,
      gates: {
        capReached: await codLimits.reached(identity, settings),
        needsCode: codLimits.needsCode(owner, session, settings),
        phoneMissing: !session.contactPhone,
      },
    };
  },

  async assertProviderAllowed(
    provider: PaymentProvider,
    amountPaise: number,
    codAvailable: boolean,
    settings: PaymentSettingsDto,
    gates: CodGates = NO_GATES,
  ): Promise<void> {
    // Every refusal below is about the method the shopper chose (UX-58).
    const field = 'paymentProvider';
    if (provider !== 'COD') {
      const refusal = this.onlineRefusal(settings);
      if (refusal?.[0] === 'ONLINE_UNAVAILABLE') {
        throw new AppError(
          422,
          'ONLINE_PAYMENT_UNAVAILABLE',
          'Online payment is not available yet — please choose cash on delivery',
          { field },
        );
      }
      if (refusal) {
        throw new AppError(
          422,
          'ONLINE_PAYMENT_UNAVAILABLE',
          'Online payment is switched off right now — choose another way to pay',
          { unavailableCode: refusal[0], field },
        );
      }
      return;
    }

    const refusal = this.codRefusal(amountPaise, codAvailable, settings, gates);
    if (!refusal) return;
    switch (refusal[0]) {
      case 'DISABLED':
        throw new AppError(422, 'COD_UNAVAILABLE', 'Cash on delivery is switched off', {
          unavailableCode: refusal[0],
          field,
        });
      case 'PINCODE':
        throw new AppError(
          422,
          'COD_UNAVAILABLE',
          'Cash on delivery is not offered at that pincode',
          { unavailableCode: refusal[0], field },
        );
      case 'LIMIT':
        throw new AppError(
          422,
          'COD_LIMIT_EXCEEDED',
          'This order is too large for cash on delivery',
          { maxPaise: settings.codMaxOrderPaise, amountPaise, field },
        );
      case 'OPEN_ORDER_LIMIT':
        throw new AppError(422, 'COD_UNAVAILABLE', OPEN_ORDER_LIMIT_MESSAGE, {
          unavailableCode: refusal[0],
          field,
        });
      default:
        throw new AppError(422, 'COD_UNAVAILABLE', contactCodeMessage(gates.phoneMissing), {
          unavailableCode: refusal[0],
          field,
        });
    }
  },
  methodsFor(view: {
    breakdown: PriceBreakdown;
    codBreakdown: PriceBreakdown;
    codAvailable: boolean;
    settings: PaymentSettingsDto;
    gates: CodGates;
  }): CheckoutPaymentMethodDto[] {
    // BC-37: the code says why, so a client never has to read the English reason.
    const online = this.onlineRefusal(view.settings);
    const cod = this.codRefusal(
      view.codBreakdown.grandTotalPaise,
      view.codAvailable,
      view.settings,
      view.gates,
    );

    return [
      {
        provider: 'RAZORPAY',
        label: 'Card, UPI, netbanking or wallet',
        isAvailable: online === null,
        unavailableReason: online?.[1] ?? null,
        unavailableCode: online?.[0] ?? null,
        feePaise: 0,
        grandTotalPaise: view.breakdown.grandTotalPaise,
      },
      {
        provider: 'COD',
        label: 'Cash on delivery',
        isAvailable: cod === null,
        unavailableReason: cod?.[1] ?? null,
        unavailableCode: cod?.[0] ?? null,
        feePaise: view.codBreakdown.codFeePaise ?? 0,
        grandTotalPaise: view.codBreakdown.grandTotalPaise,
      },
    ];
  },

  /** The session as the shopper sees it: both quotes, the COD gates, every method's answer. */
  async present(
    session: NonNullable<SessionRow>,
    owner: CheckoutOwner,
    cart: CartWithItems,
    view: {
      breakdown: PriceBreakdown;
      issues: CartIssueDto[];
      serviceability: Awaited<ReturnType<typeof shippingService.serviceability>> | null;
      settings: PaymentSettingsDto;
      ip?: string | null;
    },
  ): Promise<CheckoutSessionDto> {
    const codBreakdown = await this.codQuote(
      cart,
      owner.customerId,
      sessionContactOf(owner, session),
      view.breakdown,
      view.settings,
    );
    const { gates } = await this.codGates(
      owner,
      session,
      view.settings,
      view.ip,
      view.serviceability?.codAvailable ?? false,
      codBreakdown.grandTotalPaise,
    );
    return this.toDto(session, { ...view, codBreakdown, gates });
  },

  toDto(
    session: NonNullable<SessionRow>,
    view: {
      breakdown: PriceBreakdown;
      /** The quote with the COD fee; the same as `breakdown` when there is none. */
      codBreakdown: PriceBreakdown;
      issues: CartIssueDto[];
      serviceability: Awaited<ReturnType<typeof shippingService.serviceability>> | null;
      settings: PaymentSettingsDto;
      gates: CodGates;
    },
  ): CheckoutSessionDto {
    const { breakdown, issues, serviceability, settings } = view;
    const addresses = this.addressesOf(session);
    const codAvailable = serviceability?.codAvailable ?? false;

    return {
      id: session.id,
      step: session.step as CheckoutSessionDto['step'],
      cartId: session.cartId,
      orderId: session.orderId,
      orderNumber: session.orderNumber,
      contactEmail: session.contactEmail,
      contactPhone: session.contactPhone,
      customerNote: session.customerNote,
      shippingAddress: addresses.shipping,
      billingAddress: addresses.billing,
      sameAsShipping: session.sameAsShipping,
      breakdown,
      quotedTotalPaise: session.quotedTotalPaise,
      quoteHash: session.quoteHash,
      priceChanged: hashQuote(breakdown, settings.codFeePaise) !== session.quoteHash,
      methods: this.methodsFor({
        breakdown,
        codBreakdown: view.codBreakdown,
        codAvailable,
        settings,
        gates: view.gates,
      }),
      issues,
      isCheckoutReady: issues.every((issue) => issue.severity !== 'BLOCKING'),
      etaMinDays: serviceability?.etaMinDays ?? null,
      etaMaxDays: serviceability?.etaMaxDays ?? null,
      codAvailable: codAvailable && settings.codEnabled && settings.methodsEnabled.includes('COD'),
      contactPhoneVerified: isPhoneVerified(session),
      expiresAt: session.expiresAt.toISOString(),
      status: session.status,
      version: session.version,
    };
  },
  async toPlaceResult(
    order: OrderWithDetail,
    contactEmail: string | null,
  ): Promise<PlaceOrderResultDto> {
    // The answer a second caller gets must describe the same order the first one got: the
    // provider it was placed with, its provider order and who pays it (A-003, A-080).
    const payments = await paymentRepository.forOrder(order.id);
    const payment = payments[payments.length - 1];
    const provider = (payment?.provider ?? 'RAZORPAY') as PaymentProvider;
    const online = provider !== 'COD';
    const shipping = order.addresses.find((address) => address.type === 'SHIPPING');
    // A-080 - payment is asked for only while the order can still take it on that provider order:
    // not once it is paid or authorised, nor after it failed, expired or was cancelled.
    const payable =
      online &&
      order.status === 'PENDING_PAYMENT' &&
      order.paymentStatus === 'PENDING' &&
      Boolean(payment?.providerOrderId);

    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: order.status as PlaceOrderResultDto['status'],
      paymentStatus: order.paymentStatus as PlaceOrderResultDto['paymentStatus'],
      provider,
      providerOrderId: payment?.providerOrderId ?? null,
      amountPaise: order.grandTotalPaise,
      currency: 'INR',
      keyId: online ? (env.RAZORPAY_KEY_ID ?? 'rzp_test_mock0000000000') : null,
      prefill: {
        name: shipping?.fullName ?? null,
        email: contactEmail,
        contact: shipping?.phone ?? null,
      },
      requiresPayment: payable,
    };
  },

  /**
   * A-080 - a session pinned to an order that failed, expired or was cancelled lets go of it, so
   * the shopper can place again from the same cart; an order still payable, or paid, stays linked
   * and a place replays it.
   */
  async releaseClosedOrder<T extends { id: string; orderId: string | null } | null>(
    session: T,
  ): Promise<T> {
    if (!session?.orderId) return session;

    const order = await orderRepository.paymentStateIn(prisma, session.orderId);
    if (!CLOSED_FOR_PAYMENT.includes(order.status)) return session;

    if (await checkoutSessionRepository.releaseClosedOrder(session.id, session.orderId)) {
      logger.info(
        { sessionId: session.id, orderNumber: order.orderNumber, status: order.status },
        'checkout session let go of an order that can no longer be paid',
      );
    }
    return (await checkoutSessionRepository.findById(session.id)) as T;
  },

  async completeSessionFor(order: OrderWithDetail, _owner: CheckoutOwner): Promise<void> {
    await prisma.checkoutSession.updateMany({
      where: { orderId: order.id },
      data: { step: 'COMPLETE', status: 'COMPLETED' },
    });
  },

  /* --------------------------------------------------- order creation */

  /** The single transaction. Everything in here commits together or not at all. */
  async createOrder(args: {
    cart: CartWithItems;
    session: NonNullable<SessionRow>;
    breakdown: PriceBreakdown;
    addresses: { shipping: OrderAddressDto; billing: OrderAddressDto };
    owner: CheckoutOwner;
    provider: PaymentProvider;
    meta: RequestMeta;
    /** A-037 - the payment settings this placement was checked against. */
    settings: PaymentSettingsDto;
    /** A-026 - a COD placement's buyer, whose caps the transaction checks under their guards. */
    codIdentity?: CodIdentityKeys | null;
  }): Promise<OrderWithDetail> {
    const { cart, session, breakdown, addresses, owner, meta, settings } = args;
    const codIdentity = args.provider === 'COD' ? (args.codIdentity ?? null) : null;

    const items = cartPricingService.activeItems(cart);
    // A-049 - a cart quote prices only the lines that can still be bought. Placement validated
    // every line and compared this quote with the session's, so a line missing here means the cart
    // changed under the placement: never price one line with another's figures.
    if (breakdown.lines.length !== items.length) {
      throw new AppError(409, 'PRICE_CHANGED', 'The price changed while you were checking out', {
        previousTotalPaise: session.quotedTotalPaise,
        currentTotalPaise: breakdown.grandTotalPaise,
        breakdown,
      });
    }
    const byLineId = new Map(breakdown.lines.map((line, index) => [items[index]!.id, line]));

    const [snapshots, coupon, serviceability] = await Promise.all([
      orderRepository.productSnapshotFacts(items.map((item) => item.productId)),
      // The coupon the breakdown APPLIED, not the one the cart holds: an ineligible code must not
      // take a slot it was never priced with (A-004).
      breakdown.appliedCouponCode
        ? discountService.findCouponByCode(breakdown.appliedCouponCode)
        : Promise.resolve(null),
      shippingService.serviceability(addresses.shipping.pincode),
    ]);

    const snapshotById = new Map(snapshots.map((row) => [row.id, row]));
    const lineDtos = await cartService.linesToDto(cart, 'IN_CART', byLineId);
    const lineDtoById = new Map(lineDtos.map((line) => [line.id, line]));

    // One instant for the order's number and its date, so the two agree on its financial year.
    const placedAt = clock.now();
    const { orderNumber } = await orderNumberService.allocate(placedAt);

    const orderItems: Prisma.OrderItemUncheckedCreateWithoutOrderInput[] = items.map(
      (item, index) => {
        const line = byLineId.get(item.id)!;
        const snapshot = snapshotById.get(item.productId);
        const dto = lineDtoById.get(item.id);

        return {
          productId: item.productId,
          variantId: item.variantId,
          sku: dto?.sku ?? item.skuSnapshot,
          productName: dto?.name ?? item.productNameSnapshot,
          variantName: dto?.variantName ?? item.variantNameSnapshot,
          brandName: snapshot?.brand?.name ?? null,
          primaryCategoryPath: snapshot?.categories[0]?.category.path ?? null,
          imageMediaId: dto?.image?.mediaId ?? item.imageMediaIdSnapshot,
          imageUrlSnapshot: dto?.image?.url ?? null,
          // The line's own options as the cart shows them: an id its variant does not carry is
          // never frozen onto the order as the build instruction (A-006).
          selectedOptionsJson: dto
            ? JSON.stringify(dto.options.map((option) => option.valueId))
            : item.selectedOptionsJson,
          optionLabelsJson: JSON.stringify(
            (dto?.options ?? []).map((option) => ({
              label: option.attributeName,
              value: option.label,
            })),
          ),
          customizationJson: item.customizationJson,
          customizationHash: item.customizationHash,
          qty: item.qty,
          unitPricePaise: line.unitPricePaise,
          baseUnitPricePaise: line.baseUnitPaise,
          lineSubtotalPaise: line.subtotalPaise,
          lineDiscountPaise: line.discountPaise,
          taxablePaise: line.taxablePaise,
          taxPaise: line.taxPaise,
          taxRateBp: line.taxRateBp,
          cgstPaise: line.taxSplit.cgstPaise,
          sgstPaise: line.taxSplit.sgstPaise,
          igstPaise: line.taxSplit.igstPaise,
          hsnCode: line.hsnCode ?? null,
          lineTotalPaise: line.totalPaise,
          // L2 — the engine's own components, frozen.
          componentsJson: JSON.stringify(line.components),
          isMadeToOrder: line.isMadeToOrder,
          leadTimeDays: line.leadTimeDays ?? null,
          weightGrams: snapshot?.weightGrams ?? null,
          position: index,
        };
      },
    );

    // A-037 - the admin's hold, not the env's.
    const expiresAt = paymentSettingsService.holdUntil(settings, placedAt);

    // A-083 - read before the transaction opens, so it holds one connection and only writes.
    const splitPlan = await splitService.planForPlacement(
      {
        subtotalPaise: breakdown.subtotalPaise,
        grandTotalPaise: breakdown.grandTotalPaise,
        lines: items.map((item) => ({
          productId: item.productId,
          lineSubtotalPaise: byLineId.get(item.id)!.subtotalPaise,
          lineTotalPaise: byLineId.get(item.id)!.totalPaise,
        })),
      },
      breakdown.grandTotalPaise,
    );
    if (codIdentity) await codLimits.prepare(codIdentity);

    const order = await runInTransaction(
      async (tx) => {
        // A-026 (D2) - first, the buyer's guards: a placement for the same phone, email, device or
        // connection waits here until this one commits, then counts this order too (M3).
        if (codIdentity) {
          const reached = await codLimits.reachedIn(tx, codIdentity, settings);
          if (reached) {
            logger.info({ sessionId: session.id, cap: reached }, 'COD refused: open-order cap');
            throw new AppError(422, 'COD_UNAVAILABLE', OPEN_ORDER_LIMIT_MESSAGE, {
              unavailableCode: 'OPEN_ORDER_LIMIT',
              field: 'paymentProvider',
            });
          }
        }

        const created = (await tx.order.create({
          data: {
            orderNumber,
            customerId: owner.customerId,
            cartId: cart.id,
            isGuest: owner.customerId === null,
            guestEmail: owner.customerId ? null : session.contactEmail,
            guestPhone: owner.customerId ? null : session.contactPhone,
            guestName: owner.customerId ? null : addresses.shipping.fullName,
            // A-027 - born waiting for its payment: a DRAFT that a crash leaves behind holding
            // stock can no longer exist, because the order and its holds commit together.
            status: 'PENDING_PAYMENT',
            paymentStatus: 'PENDING',
            fulfillmentStatus: 'UNFULFILLED',
            channel: meta.channel ?? 'WEB',
            currency: 'INR',
            customerGroupCode: cart.customerGroupIdSnapshot,
            placeOfSupply: breakdown.placeOfSupply.buyerStateCode,
            sellerStateCode: breakdown.placeOfSupply.sellerStateCode,
            subtotalPaise: breakdown.subtotalPaise,
            discountPaise: breakdown.discountPaise,
            shippingPaise: breakdown.shippingPaise,
            taxPaise: breakdown.taxPaise,
            cgstPaise: breakdown.taxSplit.cgstPaise,
            sgstPaise: breakdown.taxSplit.sgstPaise,
            igstPaise: breakdown.taxSplit.igstPaise,
            roundingPaise: breakdown.roundingPaise,
            grandTotalPaise: breakdown.grandTotalPaise,
            totalSavingsPaise: breakdown.totalSavingsPaise,
            duePaise: breakdown.grandTotalPaise,
            couponCode: breakdown.appliedCouponCode ?? null,
            appliedRuleIdsJson: JSON.stringify(breakdown.appliedRuleIds),
            breakdownJson: JSON.stringify(breakdown),
            pricingEngineVersion: String(breakdown.engineVersion),
            pricingContextHash: breakdown.contextHash,
            customerNote: session.customerNote,
            giftMessage: session.giftMessage,
            ipAddress: meta.ip ?? null,
            // A-026 - the guest's device (the signed cart cookie), for the per-device COD cap.
            deviceId: owner.customerId ? null : owner.sessionId,
            userAgent: meta.userAgent ?? null,
            referrer: meta.referrer ?? null,
            placedAt,
            expiresAt,
            estimatedDeliveryMinDays: serviceability.etaMinDays,
            estimatedDeliveryMaxDays: serviceability.etaMaxDays,
            items: { create: orderItems },
            addresses: {
              create: [
                { ...addresses.shipping, sourceAddressId: session.shippingAddressId },
                { ...addresses.billing, sourceAddressId: session.billingAddressId },
              ],
            },
            history: {
              create: [
                {
                  toStatus: 'DRAFT',
                  note: 'order created',
                  actorType: owner.customerId ? 'CUSTOMER' : 'GUEST',
                  actorId: owner.customerId,
                  isCustomerVisible: false,
                  createdAt: placedAt,
                },
                {
                  fromStatus: 'DRAFT',
                  toStatus: 'PENDING_PAYMENT',
                  note: 'awaiting payment',
                  actorType: 'SYSTEM',
                  isCustomerVisible: false,
                  createdAt: new Date(placedAt.getTime() + 1),
                },
              ],
            },
          },
          include: {
            items: { orderBy: { position: 'asc' } },
            addresses: true,
            history: { orderBy: { createdAt: 'asc' } },
          },
        })) as OrderWithDetail;

        // A-026 - a COD order is a COD order from the moment it exists: its payment row commits
        // with it, so the next placement's cap count sees it before this one is even confirmed.
        if (args.provider === 'COD') {
          await paymentRepository.create(
            {
              orderId: created.id,
              provider: 'COD',
              method: 'COD',
              status: 'PENDING',
              attemptNumber: 1,
              amountPaise: created.grandTotalPaise,
              // Cash never passes through the provider, so there is nothing to transfer.
              isTransferable: false,
            },
            tx,
          );
        }

        await this.takeHolds(created, coupon?.id ?? null, owner, expiresAt, tx);
        await splitService.persistPlan(splitPlan, created, tx);

        // UX-45 - the order's first move (it is born waiting for its payment) is in its History
        // too, written with the order.
        await auditService.recordStatusChangeIn(tx, {
          entity: 'Order',
          entityId: created.id,
          from: 'DRAFT',
          to: 'PENDING_PAYMENT',
          actor: {
            actorType: owner.customerId ? 'CUSTOMER' : 'SYSTEM',
            actorId: owner.customerId,
            request: {
              requestId: null,
              ip: meta.ip ?? null,
              userAgent: meta.userAgent ?? null,
              referrer: null,
            },
          },
          meta: { orderNumber, note: 'order placed' },
        });

        // A-003 - only reachable when this placement outlived its claim and a retry placed first:
        // the first order stands, and everything this one wrote rolls back with it.
        if (!(await checkoutSessionRepository.linkOrder(session.id, created.id, orderNumber, tx))) {
          throw new AppError(
            409,
            'CHECKOUT_PLACEMENT_IN_PROGRESS',
            'Your order is still being placed. Check your orders in a moment before trying again.',
            { sessionId: session.id },
          );
        }

        // A-085 (S2) - "order placed" commits with the order. A cash-on-delivery order is
        // confirmed at once and its confirmation is its only email (A-183): "we will confirm it
        // as soon as the payment is settled" would not be true of it.
        if (args.provider !== 'COD') {
          await outbox.enqueue(tx, {
            topic: 'notification.order',
            aggregateType: 'Order',
            aggregateId: created.id,
            payload: { event: 'ORDER_PLACED', orderId: created.id, shipmentId: null, context: {} },
            dedupeKey: `notify:ORDER_PLACED:${created.id}`,
          });
        }
        return created;
      },
      {
        // The coupon's buyer checks read what a previous lock holder committed.
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: PLACEMENT_TX_MAX_WAIT_MS,
        timeout: PLACEMENT_TX_TIMEOUT_MS,
      },
    );

    logger.info({ orderId: order.id, orderNumber }, 'order placed, awaiting payment');

    return order;
  },

  /**
   * Reserves stock, the coupon slot and the discount rules' uses (F2), inside the placement's
   * transaction (A-027): they commit with the order or not at all, so a failure here - stock gone,
   * the coupon's or a rule's last use taken - leaves nothing held and nothing to give back.
   * Variants are locked in one order (by id), then the coupon, then the rules (by id), so two
   * placements can never deadlock on each other's rows. A hold that flips a variant's
   * availability is announced in the same transaction (A-129).
   */
  async takeHolds(
    order: OrderWithDetail,
    couponId: string | null,
    owner: CheckoutOwner,
    expiresAt: Date,
    tx: OutboxTx,
  ): Promise<ReserveOutcome[]> {
    const lines = order.items
      .filter((item): item is typeof item & { variantId: string } => item.variantId !== null)
      .sort((left, right) => left.variantId.localeCompare(right.variantId));

    const outcomes: ReserveOutcome[] = [];
    for (const item of lines) {
      outcomes.push(await inventoryService.reserveIn(tx, item.variantId, item.qty));
    }

    await stockReservationRepository.createMany(
      lines.map((item) => ({
        orderId: order.id,
        orderItemId: item.id,
        variantId: item.variantId,
        qty: item.qty,
        status: 'RESERVED',
        expiresAt,
      })),
      tx,
    );

    if (couponId) {
      await couponRedemptionService.reserve(
        {
          couponId,
          customerId: owner.customerId,
          contact: owner.customerId ? null : { email: order.guestEmail, phone: order.guestPhone },
          orderId: order.id,
          amountPaise: order.discountPaise,
        },
        tx,
      );
    }

    // F2 - each automatic discount rule the order's price used takes one of its uses here too,
    // after the coupon's slot (one lock order for every placement), so two placements can never
    // both spend a rule's last use.
    await discountRuleRedemptionService.reserveIn(
      tx,
      order.id,
      appliedIdsColumn.parse(order.appliedRuleIdsJson, []),
    );

    return outcomes;
  },
};
