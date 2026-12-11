// AUDIT A-079: an order has one tax invoice, a unique key (`OrderDocument.taxInvoiceOrderId`) that
// every invoice the A-079 release issues carries. Invoices issued before it - and by the previous
// release while this one was deploying - carry none. This keys the earliest tax invoice of each
// order that has none keyed, and moves a key that sits on a later invoice (two issues while a deploy
// reloaded) to the earliest, through invoiceService.backfillInvoiceKeys.
//
//   npm run documents:backfill-invoice-keys              -> dry run: lists what it would key or move
//   npm run documents:backfill-invoice-keys -- --apply   -> does it, each order fenced on its rows
//
// Bounded (10,000 orders a run; "more": true asks for another run) and safe to run again: a second
// run keys and moves nothing. Every order listed under "duplicates" had two tax invoices issued for
// one supply, the earliest listed first: the later one is cancelled with a credit note for its full
// value, prepared by hand (the credit-note route issues notes against refunds only); the key stays
// on the earliest. Exits 1 when an order failed.
import { disconnectPrisma } from '../src/config/prisma';
import { closeDrivers } from '../src/container';
import { invoiceService } from '../src/modules/documents/invoice.service';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');

  const report = await invoiceService.backfillInvoiceKeys({ apply });

  console.log(JSON.stringify(report, null, 2));
  if (!apply && report.keyed.length + report.moved.length > 0) {
    console.log('[documents] dry run - nothing changed; add `-- --apply` to key and move them');
  }
  if (report.duplicates.length > 0) {
    console.log(
      `[documents] ${report.duplicates.length} order(s) have two tax invoices: cancel the later ` +
        'one of each with a credit note for its full value, prepared by hand',
    );
  }
  if (report.more) console.log('[documents] more remain - run it again');

  if (report.failures.length > 0) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    console.error(
      `[documents] keying the tax invoices failed: ${error instanceof Error ? error.message : error}`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDrivers();
    await disconnectPrisma();
  });
