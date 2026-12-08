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

type CustomizationUnit = 'bytes' | 'depth' | 'keys';

const CUSTOMIZATION_LIMITS: Record<CustomizationUnit, () => { limit: number; message: string }> = {
  bytes: () => ({
    limit: env.CART_CUSTOMIZATION_MAX_BYTES,
    message: `A customization can take at most ${env.CART_CUSTOMIZATION_MAX_BYTES} bytes`,
  }),
  depth: () => ({
    limit: env.CART_CUSTOMIZATION_MAX_DEPTH,
    message: `A customization can nest at most ${env.CART_CUSTOMIZATION_MAX_DEPTH} levels deep`,
  }),
  keys: () => ({
    limit: env.CART_CUSTOMIZATION_MAX_KEYS,
    message: `A customization can hold at most ${env.CART_CUSTOMIZATION_MAX_KEYS} keys`,
  }),
};

function customizationTooLarge(unit: CustomizationUnit): AppError {
  const { limit, message } = CUSTOMIZATION_LIMITS[unit]();
  return new AppError(422, 'CUSTOMIZATION_TOO_LARGE', message, {
    field: 'customization',
    unit,
    limit,
  });
}

/**
 * A-025 - a line's customization is stored as it arrives (and copied onto the order), so it is
 * bounded before anything reads it, for a guest and a customer alike: its JSON in UTF-8 bytes, the
 * objects and arrays nested inside each other, and the object keys at every depth.
 */
export function assertCustomizationBounded(customization: unknown): void {
  if (customization === null || customization === undefined) return;

  if (Buffer.byteLength(JSON.stringify(customization), 'utf8') > env.CART_CUSTOMIZATION_MAX_BYTES) {
    throw customizationTooLarge('bytes');
  }

  let keys = 0;
  const walk = (value: unknown, depth: number): void => {
    if (value === null || typeof value !== 'object') return;
    if (depth > env.CART_CUSTOMIZATION_MAX_DEPTH) throw customizationTooLarge('depth');

    const children = Array.isArray(value) ? value : Object.values(value as object);
    if (!Array.isArray(value)) {
      keys += children.length;
      if (keys > env.CART_CUSTOMIZATION_MAX_KEYS) throw customizationTooLarge('keys');
    }
    for (const child of children) walk(child, depth + 1);
  };
  walk(customization, 1);
}
