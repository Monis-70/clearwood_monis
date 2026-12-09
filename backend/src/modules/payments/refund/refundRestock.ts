import type { RefundRestockDto } from '@shared/types/order';

/**
 * A-165 - a refund's units going back on sale, as staff are shown it (the admin's refund and the
 * attention queue): units of its lines with stock (a made-to-order piece has none to put back),
 * how many went back, and whether a booked refund is still short of some. Null when staff did not
 * ask for a restock. Pure: the caller reads the rows.
 */
export function refundRestock(refund: {
  status: string;
  capacityConfirmed: boolean;
  restockRequested: boolean;
  restockedAt: Date | null;
  /** Each line, and whether it has stock to go back to (a variant). */
  items: { qty: number; restockedQty: number; hasStock: boolean }[];
}): RefundRestockDto | null {
  if (!refund.restockRequested) return null;

  const lines = refund.items.filter((item) => item.hasStock);
  return {
    units: lines.reduce((total, item) => total + item.qty, 0),
    restockedUnits: lines.reduce((total, item) => total + item.restockedQty, 0),
    restockedAt: refund.restockedAt?.toISOString() ?? null,
    incomplete:
      refund.status === 'PROCESSED' && refund.capacityConfirmed && refund.restockedAt === null,
  };
}
