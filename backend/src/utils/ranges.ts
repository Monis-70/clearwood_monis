import { AppError } from './AppError';

/** What a write leaves in a field: one it omits keeps the stored value; null clears it. */
function after<T>(input: T | undefined, stored: T): T {
  return input === undefined ? stored : input;
}

/**
 * A window that ends at or before it starts is never live: a price list, rule or coupon stored
 * with one saves, shows as scheduled and never applies. On a change, `stored` is the row, so a
 * change of one end is judged against the other end as stored. 422 with `details.field` `endsAt`.
 */
export function assertWindow(
  input: { startsAt?: Date | null; endsAt?: Date | null },
  stored: { startsAt: Date | null; endsAt: Date | null } = { startsAt: null, endsAt: null },
): void {
  const startsAt = after(input.startsAt, stored.startsAt);
  const endsAt = after(input.endsAt, stored.endsAt);
  if (startsAt && endsAt && endsAt <= startsAt) {
    throw AppError.validation('endsAt must be after startsAt', { field: 'endsAt' });
  }
}

/** The same for a quantity band: a rule for 5 to 2 units matches no cart. `details.field` `maxQty`. */
export function assertQtyBand(
  input: { minQty?: number | null; maxQty?: number | null },
  stored: { minQty: number | null; maxQty: number | null } = { minQty: null, maxQty: null },
): void {
  const minQty = after(input.minQty, stored.minQty);
  const maxQty = after(input.maxQty, stored.maxQty);
  if (minQty != null && maxQty != null && maxQty < minQty) {
    throw AppError.validation('maxQty must be greater than or equal to minQty', {
      field: 'maxQty',
    });
  }
}
