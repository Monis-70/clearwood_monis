// D3 (A-052): gives every page the previous release published, scheduled or unpublished the
// revision pointers this release reads, from its current rows, all at once. Nothing requires it:
// until a page has its revision it is served from its rows, exactly as the previous release served
// it, and the worker's `cms-snapshot-live` job (the same snapshot, a batch an hour) or the page's
// first write settles it (docs/DB_MIGRATION_PLAN.md, the CMS publication section).
//
//   npm run cms:snapshot-live --workspace backend
//
// Idempotent: a page it settled is not touched again. Batched by page id; a page that cannot be
// settled is reported and stays served from its rows (exit code 1).
import { disconnectPrisma } from '../src/config/prisma';
import { closeDrivers } from '../src/container';
import { outbox } from '../src/events/outbox';
import { startOutboxDelivery } from '../src/events/outboxDelivery';
import { pagePublicationService } from '../src/modules/cms/pagePublication.service';

async function main(): Promise<void> {
  // A-129: what settling announces (a page the previous release published again) is delivered
  // here too, before the process exits.
  startOutboxDelivery();
  const outcome = await pagePublicationService.snapshotLegacyPages();
  await outbox.settled();
  console.log(
    `[cms] ${outcome.visited} pages visited: ${outcome.live} given their live revision, ` +
      `${outcome.scheduled} scheduled, ${outcome.cleared} cleared, ${outcome.failed} failed`,
  );
  if (outcome.failed > 0) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    console.error(`[cms] snapshot failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDrivers();
    await disconnectPrisma();
  });
