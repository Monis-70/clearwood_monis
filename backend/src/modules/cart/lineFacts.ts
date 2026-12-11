import type { CartWithItems } from '../../repositories/cart.repository';
import { cartRepository } from '../../repositories/cart.repository';
import { isReachable } from '../../repositories/storefront.repository';
import { AppError } from '../../utils/AppError';

/**
 * What the cart knows about each line's product and variant: availability is READ here and never
 * reserved (reservation is checkout's). Shared by validation, pricing and the line DTOs, so the three
 * can never disagree about which lines can still be bought.
 */

export type CartLine = CartWithItems['items'][number];

export interface LineFacts {
  lineId: string;
  productId: string;
  variantId: string | null;
  qty: number;
  availableQty: number;
  allowBackorder: boolean;
  isSellable: boolean;
  isMadeToOrder: boolean;
  /** BC-78 - the product is made in the shop's own workshop. */
  manufacturedInHouse: boolean;
  leadTimeDays: number | null;
  minOrderQty: number;
  maxOrderQty: number | null;
  productName: string;
}

/** IN_CART lines in the cart's order: a saved-for-later line is not part of the order. */
export function activeLines(cart: CartWithItems): CartLine[] {
  return cart.items
    .filter((item) => item.saveState === 'IN_CART')
    .sort((a, b) => a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime());
}

/**
 * A-049 - whether a line can still be bought: its product reachable (not trashed, archived,
 * unpublished, scheduled or hidden) and its variant, when it names one, neither deleted nor switched
 * off. A line that cannot is UNAVAILABLE: it stays in the cart, priced at nothing.
 */
export function isLineSellable(
  line: { variantId: string | null },
  product:
    | { deletedAt: Date | null; status: string; visibility: string; publishedAt: Date | null }
    | undefined,
  variant: { isActive: boolean; deletedAt: Date | null } | undefined,
  now = new Date(),
): boolean {
  if (product === undefined || !isReachable(product, now)) return false;
  return (
    line.variantId === null ||
    (variant !== undefined && variant.isActive && variant.deletedAt === null)
  );
}

export async function factsForLines(items: CartLine[]): Promise<LineFacts[]> {
  if (items.length === 0) return [];

  const variantIds = items.map((item) => item.variantId).filter((id): id is string => id !== null);
  const [products, variants] = await Promise.all([
    cartRepository.findProductFacts([...new Set(items.map((item) => item.productId))]),
    cartRepository.findVariantFacts([...new Set(variantIds)]),
  ]);
  const productById = new Map(products.map((product) => [product.id, product]));
  const variantById = new Map(variants.map((variant) => [variant.id, variant]));

  const now = new Date();

  return items.map((item) => {
    const product = productById.get(item.productId);
    const variant = item.variantId ? variantById.get(item.variantId) : undefined;

    return {
      lineId: item.id,
      productId: item.productId,
      variantId: item.variantId,
      qty: item.qty,
      availableQty: variant ? Math.max(variant.stockQty - variant.reservedQty, 0) : 0,
      allowBackorder: variant?.allowBackorder ?? false,
      isSellable: isLineSellable(item, product, variant, now),
      isMadeToOrder: product?.isMadeToOrder ?? false,
      manufacturedInHouse: product?.manufacturedInHouse ?? false,
      leadTimeDays: variant?.leadTimeDays ?? product?.leadTimeDays ?? null,
      minOrderQty: product?.minOrderQty ?? 1,
      maxOrderQty: product?.maxOrderQty ?? null,
      productName: product?.name ?? item.productNameSnapshot,
    };
  });
}

/**
 * A-049 - a line or a saved item is about to become a cart line (or a wishlist item) again: a
 * product that can no longer be bought is refused with 422 and the record in the way, never 404.
 */
export async function assertBuyable(
  line: { productId: string; variantId: string | null },
  where: { lineId: string } | { itemId: string },
): Promise<void> {
  const [products, variants] = await Promise.all([
    cartRepository.findProductFacts([line.productId]),
    cartRepository.findVariantFacts(line.variantId ? [line.variantId] : []),
  ]);
  if (isLineSellable(line, products[0], variants[0])) return;

  throw new AppError(422, 'PRODUCT_UNAVAILABLE', 'This piece is no longer available', {
    productId: line.productId,
    variantId: line.variantId,
    name: products[0]?.name ?? null,
    ...where,
  });
}
