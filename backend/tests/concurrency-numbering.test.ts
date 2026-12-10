import { describe, expect, it, vi } from 'vitest';

import { financialYearKey } from '@shared/time';

import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { payment as paymentDriver } from '../src/container';
import type { MockPaymentDriver } from '../src/drivers/payment';
import { outbox } from '../src/events/outbox';
import { invoiceService } from '../src/modules/documents/invoice.service';
import {
  documentRepository,
  documentSequenceRepository,
} from '../src/repositories/document.repository';
import { orderSequenceRepository } from '../src/repositories/order.repository';
import { AppError } from '../src/utils/AppError';
import { clock } from '../src/utils/clock';

import { expectNoInfrastructureFailures, runConcurrently } from './helpers/concurrency';
import { placeAndPayOrder } from './helpers/paidOrder';
import { setStockForProduct } from './helpers/stock';

/**
 * The guarantees that were green only because nothing ran them concurrently.
 *
 * SQLite took one writer at a time, so a sequential test and a concurrent one produced the same
 * answer and nobody noticed the difference. The register in PROJECT_CONTEXT §34 listed four
 * guarantees with no concurrent test at all; these are those tests.
 *
 * Numbering is the serious one. A GST invoice number that repeats or skips is a statutory defect,
 * not a bug report, and it is exactly the kind of thing that only breaks under load in production.
 */

const CONCURRENCY = 10;

function assertGapless(numbers: number[], label: string): void {
  // G1: one allocation, or ten identical ones, would satisfy "no gaps" trivially.
  expect(numbers.length, `${label}: nothing was allocated`).toBe(CONCURRENCY);
  expect(new Set(numbers).size, `${label}: allocated ${numbers.join(',')}`).toBe(CONCURRENCY);
  expect(Math.min(...numbers), `${label}: numbers must be positive`).toBeGreaterThan(0);

  const sorted = [...numbers].sort((a, b) => a - b);
  for (let index = 1; index < sorted.length; index += 1) {
    expect(
      sorted[index]! - sorted[index - 1]!,
      `${label}: a hole between ${sorted[index - 1]} and ${sorted[index]} — GST numbering may ` +
        'not skip',
    ).toBe(1);
  }
}

describe('gapless numbering under concurrency', () => {
  it('allocates document numbers without a repeat or a hole', async () => {
    const key = `INV-TEST-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

    const result = await runConcurrently(CONCURRENCY, () =>
      documentSequenceRepository.next(key, 'CW/INV'),
    );

    expectNoInfrastructureFailures(result);
    console.log(`[concurrency] document numbering: ${JSON.stringify(result.outcomes)}`);

    expect(result.ok, `rejected: ${result.reasons.join('; ')}`).toBe(CONCURRENCY);
    assertGapless(result.values, 'document numbering');

    const sequence = await prisma.documentSequence.findUniqueOrThrow({ where: { key } });
    expect(sequence.lastNumber).toBe(Math.max(...result.values));
    expect(sequence.prefix, 'the format must not change').toBe('CW/INV');
  }, 120_000);

  it('allocates inside the callers’ transactions: they queue, and one that rolls back gives its number back (A-079)', async () => {
    const key = `INV-TX-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

    // A new series, so the operations first race to create it - outside their transactions, as
    // the issues do (`ensure`) - then allocate inside them. Every third transaction fails after
    // taking its number, as an issue whose insert failed.
    const result = await runConcurrently(CONCURRENCY, async (index) => {
      await documentSequenceRepository.ensure(key, 'CW/INV');
      return prisma.$transaction(async (tx) => {
        const number = await documentSequenceRepository.next(key, 'CW/INV', tx);
        if (index % 3 === 0) {
          throw new AppError(422, 'ISSUE_FAILED', `transaction ${index} rolled back`);
        }
        return number;
      });
    });

    expectNoInfrastructureFailures(result);
    console.log(`[concurrency] numbering in transactions: ${JSON.stringify(result.outcomes)}`);

    // G1: four rolled back and six committed, so the gap check below has something to judge.
    expect(result.refused).toBe(4);
    expect(result.ok).toBe(6);
    // The six that committed hold 1..6: a number rolled back went to the next transaction.
    expect([...result.values].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    const sequence = await prisma.documentSequence.findUniqueOrThrow({ where: { key } });
    expect(sequence.lastNumber).toBe(6);
    expect(sequence.prefix).toBe('CW/INV');
  }, 120_000);

  /** This database's transactions waiting for a row lock of `table`, as InnoDB reports them. */
  async function lockWaitsIn(table: string): Promise<number> {
    const [row] = await prisma.$queryRaw<{ waiting: bigint }[]>`
      SELECT COUNT(*) AS waiting
        FROM information_schema.INNODB_TRX AS trx
        JOIN information_schema.PROCESSLIST AS session ON session.ID = trx.trx_mysql_thread_id
       WHERE trx.trx_state = 'LOCK WAIT'
         AND session.DB = DATABASE()
         AND trx.trx_query LIKE ${`%${table}%`}`;
    return Number(row?.waiting ?? 0);
  }

  it('numbers the first tax invoices of a year when the issue holding its first number fails while two wait for it (A-079)', async () => {
    const slug = 'ashoka-nesting-table-set';
    (paymentDriver as MockPaymentDriver).setScenario('success');
    await setStockForProduct(slug, 50);
    const orders = [
      await placeAndPayOrder({ qty: 1, slug }),
      await placeAndPayOrder({ qty: 1, slug }),
      await placeAndPayOrder({ qty: 1, slug }),
    ];
    // What the placements set off is done: only the three issues below use the database.
    await outbox.settled();
    const fy = financialYearKey(clock.now());
    // G1: nothing has issued a tax invoice in this database, so this year's series is new.
    expect(
      await prisma.documentSequence.findUnique({ where: { key: `invoice:${fy}` } }),
    ).toBeNull();

    const create = documentRepository.create.bind(documentRepository);
    let failed = false;
    const spy = vi.spyOn(documentRepository, 'create').mockImplementation(((
      data: Parameters<typeof create>[0],
      tx: Parameters<typeof create>[1],
    ) => {
      if (failed) return create(data, tx);
      failed = true;
      // The issue that took the series' first number fails, once the other two wait for it
      // (well inside the 5 s its transaction may last).
      return (async () => {
        const giveUp = Date.now() + 3_500;
        while ((await lockWaitsIn('DocumentSequence')) < 2) {
          if (Date.now() > giveUp) {
            const seen = await prisma.$queryRaw<unknown[]>`
              SELECT trx.trx_state AS state, LEFT(trx.trx_query, 90) AS query,
                     session.STATE AS session
                FROM information_schema.INNODB_TRX AS trx
                JOIN information_schema.PROCESSLIST AS session
                  ON session.ID = trx.trx_mysql_thread_id
               WHERE session.DB = DATABASE()`;
            throw new Error(
              `the other issues never waited for the series: ${JSON.stringify(seen)}`,
            );
          }
          // InnoDB refreshes what INNODB_TRX shows only when it was last read over 100 ms ago.
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        throw new Error('the insert failed');
      })();
    }) as never);

    try {
      const settled = await Promise.allSettled(
        orders.map((order) => invoiceService.issueInvoice(order.orderNumber)),
      );

      // Without the series created ahead of the issues' transactions, one of the two waiting issues
      // died here with MySQL 1213 (a deadlock): the row they waited for vanished in the rollback.
      const refused = settled.flatMap((result) =>
        result.status === 'rejected' ? [String((result.reason as Error).message)] : [],
      );
      expect(refused).toEqual(['the insert failed']);
      // The failed issue's number went back with it: the two that waited hold 1 and 2.
      const issued = settled.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value.documentNumber] : [],
      );
      expect(issued.sort()).toEqual([
        `${env.INVOICE_NUMBER_PREFIX}/${fy}/000001`,
        `${env.INVOICE_NUMBER_PREFIX}/${fy}/000002`,
      ]);
    } finally {
      spy.mockRestore();
      await outbox.settled();
    }
  }, 120_000);

  it('allocates order numbers without a repeat or a hole', async () => {
    const key = `ORD-TEST-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

    const result = await runConcurrently(CONCURRENCY, () => orderSequenceRepository.next(key));

    expectNoInfrastructureFailures(result);
    console.log(`[concurrency] order numbering: ${JSON.stringify(result.outcomes)}`);

    expect(result.ok, `rejected: ${result.reasons.join('; ')}`).toBe(CONCURRENCY);
    assertGapless(result.values, 'order numbering');

    const sequence = await prisma.orderSequence.findUniqueOrThrow({ where: { key } });
    expect(sequence.lastNumber).toBe(Math.max(...result.values));
  }, 120_000);
});
