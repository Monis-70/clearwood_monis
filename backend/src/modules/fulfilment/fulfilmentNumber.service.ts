import type { Prisma } from '@prisma/client';

import { financialYearKey } from '@shared/time';

import { env } from '../../config/env';
import { documentSequenceRepository } from '../../repositories/document.repository';
import { clock } from '../../utils/clock';

/**
 * Numbering for everything Prompt 9B issues.
 *
 * Shipments and returns are numbered per financial year like orders (`CWS/2026-27/000001`), because
 * that is the boundary Indian bookkeeping works to. Tax invoices and credit notes use the same
 * scheme for the same reason but with their own series, since GST requires an invoice series to be
 * unbroken and unique on its own — sharing a counter with shipments would put holes in it. The
 * year is the one of the IST date (A-035), read from the clock unless the caller names an instant.
 *
 * All four allocate through `DocumentSequence`, so concurrency cannot hand out a duplicate. A GST
 * number is allocated inside the transaction that inserts its document (A-079), so a document that
 * is not inserted gives its number back: the series has no gap. Its series is created, when new,
 * before that transaction opens (`prepareInvoice`, `prepareCreditNote`). A shipment or a return
 * number is taken in a short transaction of its own, as before.
 */

const PAD = 6;

/** The series a number of `series` comes from at `now`: one per kind and IST financial year. */
function seriesKey(series: string, now: Date): { key: string; fy: string } {
  const fy = financialYearKey(now);
  return { key: `${series}:${fy}`, fy };
}

async function allocate(
  prefix: string,
  series: string,
  now: Date,
  tx?: Prisma.TransactionClient,
): Promise<{ number: string; sequence: number; key: string }> {
  const { key, fy } = seriesKey(series, now);
  const sequence = await documentSequenceRepository.next(key, prefix, tx);

  return {
    key,
    sequence,
    number: `${prefix}/${fy}/${String(sequence).padStart(PAD, '0')}`,
  };
}

/** A-079 - creates the series `allocate` takes from at `now`, if it is new (see `ensure`). */
function prepare(prefix: string, series: string, now: Date): Promise<void> {
  return documentSequenceRepository.ensure(seriesKey(series, now).key, prefix);
}

export const fulfilmentNumberService = {
  financialYearKey,

  shipment(now = clock.now()) {
    return allocate(env.SHIPMENT_NUMBER_PREFIX, 'shipment', now);
  },

  return(now = clock.now()) {
    return allocate(env.RETURN_NUMBER_PREFIX, 'return', now);
  },

  /**
   * The GST tax invoice series. Never reused, never regenerated, and taken only inside the
   * transaction that inserts the invoice (A-079): a number is never issued without its document.
   */
  invoice(now: Date, tx: Prisma.TransactionClient) {
    return allocate(env.INVOICE_NUMBER_PREFIX, 'invoice', now, tx);
  },

  /** Its own series, taken the same way: a credit note corrects an invoice, it does not replace it. */
  creditNote(now: Date, tx: Prisma.TransactionClient) {
    return allocate(env.CREDIT_NOTE_PREFIX, 'credit-note', now, tx);
  },

  /**
   * A-079 - creates the tax-invoice series of `now`'s financial year if it is new, committed on its
   * own: call it before the transaction that takes the number, never inside it.
   */
  prepareInvoice(now: Date) {
    return prepare(env.INVOICE_NUMBER_PREFIX, 'invoice', now);
  },

  /** A-079 - the same for the credit-note series. */
  prepareCreditNote(now: Date) {
    return prepare(env.CREDIT_NOTE_PREFIX, 'credit-note', now);
  },

  looksValidShipment(value: string): boolean {
    return new RegExp(`^${env.SHIPMENT_NUMBER_PREFIX}/\\d{4}-\\d{2}/\\d{${PAD},}$`).test(value);
  },

  looksValidReturn(value: string): boolean {
    return new RegExp(`^${env.RETURN_NUMBER_PREFIX}/\\d{4}-\\d{2}/\\d{${PAD},}$`).test(value);
  },
};
