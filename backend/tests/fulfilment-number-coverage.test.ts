import type { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { invoiceService } from '../src/modules/documents/invoice.service';
import { fulfilmentNumberService } from '../src/modules/fulfilment/fulfilmentNumber.service';

/**
 * Prompt 9B numbering (`fulfilmentNumber.service`): shipments, returns, tax invoices and credit
 * notes are numbered per IST financial year, each kind in a series of its own, and the format
 * checks accept exactly the numbers the service issues. Every test names its own instant, in a
 * financial year nothing else numbers in, so each series it reads starts at 1.
 */

const numbers = fulfilmentNumberService;

/** A-079: a GST number is taken only inside the transaction that records its document. */
const inTransaction = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
  prisma.$transaction(fn);

/** Runs `fn` with the process in another zone, as the VPS runs (its TZ is not pinned). */
async function inZone<T>(zone: string, fn: () => Promise<T>): Promise<T> {
  const before = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = zone;
  try {
    return await fn();
  } finally {
    process.env.TZ = before;
  }
}

describe('fulfilment numbering', () => {
  it('numbers tax invoices and credit notes in series of their own, unbroken by the shipments and returns between them', async () => {
    const at = new Date('2031-06-15T06:30:00.000Z');

    const firstInvoice = await inTransaction((tx) => numbers.invoice(at, tx));
    const shipment = await numbers.shipment(at);
    const secondInvoice = await inTransaction((tx) => numbers.invoice(at, tx));
    const creditNote = await inTransaction((tx) => numbers.creditNote(at, tx));
    const ret = await numbers.return(at);
    const thirdInvoice = await inTransaction((tx) => numbers.invoice(at, tx));

    expect(firstInvoice).toEqual({
      key: 'invoice:2031-32',
      sequence: 1,
      number: `${env.INVOICE_NUMBER_PREFIX}/2031-32/000001`,
    });
    expect(secondInvoice.number).toBe(`${env.INVOICE_NUMBER_PREFIX}/2031-32/000002`);
    expect(thirdInvoice.number).toBe(`${env.INVOICE_NUMBER_PREFIX}/2031-32/000003`);
    expect(creditNote).toEqual({
      key: 'credit-note:2031-32',
      sequence: 1,
      number: `${env.CREDIT_NOTE_PREFIX}/2031-32/000001`,
    });
    expect(shipment).toEqual({
      key: 'shipment:2031-32',
      sequence: 1,
      number: `${env.SHIPMENT_NUMBER_PREFIX}/2031-32/000001`,
    });
    expect(ret).toEqual({
      key: 'return:2031-32',
      sequence: 1,
      number: `${env.RETURN_NUMBER_PREFIX}/2031-32/000001`,
    });

    // The documents service issues from the same two series: no GST number is ever issued twice.
    expect(await inTransaction((tx) => invoiceService.allocateNumber('TAX_INVOICE', at, tx))).toBe(
      `${env.INVOICE_NUMBER_PREFIX}/2031-32/000004`,
    );
    expect(await inTransaction((tx) => invoiceService.allocateNumber('CREDIT_NOTE', at, tx))).toBe(
      `${env.CREDIT_NOTE_PREFIX}/2031-32/000002`,
    );

    const series = await prisma.documentSequence.findMany({
      where: { key: { endsWith: ':2031-32' } },
      orderBy: { key: 'asc' },
    });
    expect(series.map((row) => [row.key, row.prefix, row.lastNumber])).toEqual([
      ['credit-note:2031-32', env.CREDIT_NOTE_PREFIX, 2],
      ['invoice:2031-32', env.INVOICE_NUMBER_PREFIX, 4],
      ['return:2031-32', env.RETURN_NUMBER_PREFIX, 1],
      ['shipment:2031-32', env.SHIPMENT_NUMBER_PREFIX, 1],
    ]);
  });

  it('keys a number by the IST financial year of the instant it is given, on a UTC host (A-035)', async () => {
    // 31 March 2033, 23:59:59.999 IST, and one millisecond later: 1 April 2033 in India.
    const lastOfYear = new Date('2033-03-31T18:29:59.999Z');
    const firstOfNext = new Date('2033-03-31T18:30:00.000Z');

    const [before, after] = await inZone('UTC', async () => {
      // G1: this process reads both instants as 31 March, so the IST answer is not the host's.
      expect([firstOfNext.getMonth(), firstOfNext.getDate()]).toEqual([2, 31]);
      return [
        await inTransaction((tx) => numbers.creditNote(lastOfYear, tx)),
        await inTransaction((tx) => numbers.creditNote(firstOfNext, tx)),
      ];
    });

    expect(before).toEqual({
      key: 'credit-note:2032-33',
      sequence: 1,
      number: `${env.CREDIT_NOTE_PREFIX}/2032-33/000001`,
    });
    // A new financial year starts its series again at 1.
    expect(after).toEqual({
      key: 'credit-note:2033-34',
      sequence: 1,
      number: `${env.CREDIT_NOTE_PREFIX}/2033-34/000001`,
    });
  });

  it('recognises the shipment and return numbers it issues, and nothing else', async () => {
    const at = new Date('2034-09-01T04:00:00.000Z');
    const shipment = await numbers.shipment(at);
    const ret = await numbers.return(at);
    expect(shipment.number).toBe(`${env.SHIPMENT_NUMBER_PREFIX}/2034-35/000001`);
    expect(ret.number).toBe(`${env.RETURN_NUMBER_PREFIX}/2034-35/000001`);

    expect(numbers.looksValidShipment(shipment.number)).toBe(true);
    expect(numbers.looksValidReturn(ret.number)).toBe(true);
    // Each refuses the other's numbers, and an invoice's.
    expect(numbers.looksValidShipment(ret.number)).toBe(false);
    expect(numbers.looksValidReturn(shipment.number)).toBe(false);
    expect(numbers.looksValidShipment(`${env.INVOICE_NUMBER_PREFIX}/2034-35/000001`)).toBe(false);

    const prefix = env.SHIPMENT_NUMBER_PREFIX;
    for (const malformed of [
      `${prefix}/2034-35/12345`,
      `${prefix}/2034/000001`,
      `${prefix}/34-35/000001`,
      `${prefix}-2034-35-000001`,
      `${prefix}/2034-35/00000A`,
      ` ${shipment.number}`,
      `${shipment.number} `,
      `X${shipment.number}`,
      shipment.number.toLowerCase(),
      '',
    ]) {
      expect(numbers.looksValidShipment(malformed), JSON.stringify(malformed)).toBe(false);
    }

    // A series past 999,999 is still a number the service issued: six digits is a floor, not a cap.
    expect(numbers.looksValidShipment(`${prefix}/2034-35/1000000`)).toBe(true);
    expect(numbers.looksValidReturn(`${env.RETURN_NUMBER_PREFIX}/2034-35/1000000`)).toBe(true);
  });
});
