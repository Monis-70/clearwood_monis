// AUDIT A-078: refunds no longer move an order's status - the refund state lives in
// `paymentStatus`. Before that, a refund wrote the payment's state only when it could also move the
// status, so some refunded orders still read CAPTURED. This corrects their `paymentStatus` from
// their booked refunds, through refundService.syncPaymentStatus. It never changes an order's
// status.
//
//   npm run orders:refund-status              -> dry run: lists what would change, changes nothing
//   npm run orders:refund-status -- --apply   -> corrects each order under its row lock
//
// Safe to run again: an order that already agrees is left alone. Exits 1 when an order failed.
import { disconnectPrisma } from '../src/config/prisma';
import { closeDrivers } from '../src/container';
import { refundService } from '../src/modules/payments/refund/refund.service';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');

  const report = await refundService.correctPaymentStatuses({ apply });

  console.log(JSON.stringify(report, null, 2));
  if (!apply && report.corrections.length > 0) {
    console.log('[orders] dry run - nothing changed; add `-- --apply` to correct them');
  }

  if (report.failures.length > 0) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    console.error(
      `[orders] refund status correction failed: ${error instanceof Error ? error.message : error}`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDrivers();
    await disconnectPrisma();
  });
