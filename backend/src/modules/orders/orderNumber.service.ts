import { financialYearKey } from '@shared/time';

import { env } from '../../config/env';
import { orderSequenceRepository } from '../../repositories/order.repository';
import { clock } from '../../utils/clock';

/**
 * Order numbers: `CW/2026-27/000001`.
 *
 * The financial year is the Indian one (April to March), because that is the boundary every
 * accountant, GST return and auditor in the country works to — a calendar-year sequence would have
 * to be reconciled by hand every April. It is the year of the IST date (A-035): an order placed at
 * 00:30 IST on 1 April opens the new series on a UTC server too.
 *
 * Allocation is a compare-and-set on `OrderSequence.lastNumber`, the same pattern inventory already
 * uses, so two concurrent checkouts can never be handed the same number. There is no lock and no
 * `SELECT ... FOR UPDATE`, which keeps it portable to MySQL unchanged.
 */

const PAD = 6;

/** April 2026 → "2026-27"; March 2026 → "2025-26", by the IST date. */
export { financialYearKey };

export const orderNumberService = {
  financialYearKey,

  /** `now` is the instant the order is placed at, so its number and its date agree. */
  async allocate(
    now = clock.now(),
  ): Promise<{ orderNumber: string; sequence: number; key: string }> {
    const key = financialYearKey(now);
    const sequence = await orderSequenceRepository.next(key);

    return {
      key,
      sequence,
      orderNumber: `${env.ORDER_NUMBER_PREFIX}/${key}/${String(sequence).padStart(PAD, '0')}`,
    };
  },

  /** Used by the guest-tracking route so a malformed number never reaches the database. */
  looksValid(orderNumber: string): boolean {
    return new RegExp(`^${env.ORDER_NUMBER_PREFIX}/\\d{4}-\\d{2}/\\d{${PAD},}$`).test(orderNumber);
  },
};
