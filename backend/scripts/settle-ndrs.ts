// AUDIT A-088: since A-088 the move that ends a parcel (delivered, back with us, cancelled, lost)
// settles its delivery problems (NDRs) in the same transaction. NDRs left waiting by moves made
// before that stay OPEN, ACTION_REQUESTED or RTO for good. This settles them through the same
// service function the move uses (ndrSettlementService.settleIn): RESOLVED for a delivered parcel,
// CLOSED otherwise, each with an audit row.
//
//   npm run ndr:settle              -> dry run: lists what would be settled, changes nothing
//   npm run ndr:settle -- --apply   -> settles them, one parcel per transaction under its order lock
//
// Bounded (1000 NDRs a run; "more": true asks for another run) and safe to run again: a settled
// NDR is no longer found. Exits 1 when a parcel failed.
import { disconnectPrisma } from '../src/config/prisma';
import { closeDrivers } from '../src/container';
import { ndrSettlementService } from '../src/modules/fulfilment/ndrSettlement.service';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');

  const report = await ndrSettlementService.settleStale({ apply });

  console.log(JSON.stringify(report, null, 2));
  if (!apply && report.settled.length > 0) {
    console.log('[ndr] dry run - nothing changed; add `-- --apply` to settle them');
  }
  if (report.more) console.log('[ndr] more remain - run it again');

  if (report.failures.length > 0) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    console.error(`[ndr] settling failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDrivers();
    await disconnectPrisma();
  });
