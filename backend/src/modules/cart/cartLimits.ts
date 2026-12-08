import { env } from '../../config/env';
import type { LineRow } from '../../repositories/cart.repository';
import { AppError } from '../../utils/AppError';

/**
 * A-097 - the limits a cart write keeps. Each is decided on the cart's lines as read under the
 * write's own claim (cartWriter), so two writes can never both pass a check the other then breaks:
 *
 *  - CART_MAX_LINES counts every line, in the cart or saved for later;
 *  - one line holds at most CART_MAX_QTY_PER_LINE units;
 *  - a product's `maxOrderQty` holds across all of its lines in the cart, whatever their options.
 *
 * A refusal is 422 with `details { limit, field }` (UX-58).
 */

export interface ProductLimit {
  id: string;
  name: string;
  maxOrderQty: number | null;
}

export interface Room {
  /** Units of the product the cart's other IN_CART lines hold. */
  others: number;
  /** The most one more line of it may hold now. */
  max: number;
  /** The limit that binds: the product's maximum, or the per-line one. */
  limit: number;
}

export function tooManyLines(): AppError {
  return new AppError(
    422,
    'CART_TOO_MANY_LINES',
    `A cart can hold at most ${env.CART_MAX_LINES} different items`,
    { max: env.CART_MAX_LINES, limit: env.CART_MAX_LINES, field: 'lines' },
  );
}

/** What a line of `product` may hold beside the cart's other IN_CART lines (`exceptLineId`'s not). */
export function roomFor(
  lines: readonly LineRow[],
  product: ProductLimit,
  exceptLineId: string | null,
): Room {
  const others = lines
    .filter(
      (line) =>
        line.productId === product.id && line.saveState === 'IN_CART' && line.id !== exceptLineId,
    )
    .reduce((total, line) => total + line.qty, 0);

  const perLine = env.CART_MAX_QTY_PER_LINE;
  const byProduct = product.maxOrderQty === null ? Infinity : product.maxOrderQty - others;
  return {
    others,
    max: Math.max(0, Math.min(perLine, byProduct)),
    limit: byProduct < perLine ? product.maxOrderQty! : perLine,
  };
}

export function qtyLimit(product: ProductLimit, room: Room, inCart: number): AppError {
  return new AppError(
    422,
    'CART_QTY_LIMIT',
    `You can order at most ${room.limit} of ${product.name}`,
    { limit: room.limit, field: 'qty', productId: product.id, inCart },
  );
}
