// Runs ONE listing-index reconcile pass and exits: price windows that opened or closed since the
// last pass, requested rebuilds, and rows MySQL says are stale (listingReconciler.service).
//
//   npm run listing:reconcile            -> prints the outcome as JSON
//
// For deployments that run no clearwood-worker and schedule this from cron instead (A-028;
// infra/README.md). It takes the same MySQL lease as the worker's job, so running it while the
// worker runs - or twice at once - does the work once.
import { disconnectPrisma } from '../src/config/prisma';
import { closeDrivers } from '../src/container';
import { listingReconciler } from '../src/modules/storefront/listingReconciler.service';

async function main(): Promise<void> {
  const outcome = await listingReconciler.run();
  console.log(JSON.stringify(outcome));
}

main()
  .catch((error: unknown) => {
    console.error(`[listing] reconcile failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDrivers();
    await disconnectPrisma();
  });
