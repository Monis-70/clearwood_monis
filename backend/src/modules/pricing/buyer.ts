import {
  buyerHistoryRepository,
  type Buyer,
  type BuyerContact,
} from '../../repositories/buyerHistory.repository';
import { requestScope } from '../../utils/requestScope';

export type { BuyerContact };

/** One buyer per request, so the key is constant for the request (see utils/requestScope). */
function buyerKey(customerId: string | null, contact: BuyerContact | null | undefined): string {
  return customerId ? `c:${customerId}` : `g:${contact?.email ?? ''}|${contact?.phone ?? ''}`;
}

/** Who is buying (repositories/buyerHistory.repository): `null` while a guest is anonymous. */
export function buyerFor(
  customerId: string | null,
  contact?: BuyerContact | null,
): Promise<Buyer | null> {
  return requestScope.once(`pricing:buyer:${buyerKey(customerId, contact)}`, () =>
    buyerHistoryRepository.resolve(customerId, contact ?? null),
  );
}

/**
 * A-005 — a buyer is on their first order until one of their orders has really happened (placed
 * and not failed, cancelled or expired), whether or not it used a coupon. A guest nobody has
 * identified yet (a cart before checkout asks who they are) is priced as a first-time buyer:
 * checkout knows the contact and decides, and `couponRedemptionService.reserve` decides again.
 */
export function isFirstOrderFor(
  customerId: string | null,
  contact?: BuyerContact | null,
): Promise<boolean> {
  return requestScope.once(`pricing:firstOrder:${buyerKey(customerId, contact)}`, async () => {
    const buyer = await buyerFor(customerId, contact);
    return buyer ? !(await buyerHistoryRepository.hasPriorOrder(buyer)) : true;
  });
}

/** Uses per buyer. A first-order coupon is once per buyer, whatever `perCustomerLimit` says. */
export function perBuyerLimit(coupon: {
  perCustomerLimit: number | null;
  firstOrderOnly: boolean;
}): number | null {
  if (coupon.firstOrderOnly) return Math.min(coupon.perCustomerLimit ?? 1, 1);
  return coupon.perCustomerLimit;
}
