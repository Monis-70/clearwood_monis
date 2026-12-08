// D3 (A-052): gives every page the previous release published, scheduled or unpublished the
// revision pointers this release reads, from its current rows, so nothing a customer sees changes
// on deploy (docs/DB_MIGRATION_PLAN.md, the CMS publication section). Run it once after the
// migration, before the new release serves, and once more after the reload: it also takes up a
// page the previous release published in between.
//
//   npm run cms:snapshot-live --workspace backend
//
// Idempotent: a page it settled is not touched again. Batched by page id.
import { disconnectPrisma } from '../src/config/prisma';
import { closeDrivers } from '../src/container';
import { cmsCacheService } from '../src/modules/cms/cmsCache.service';
import { pagePublicationService } from '../src/modules/cms/pagePublication.service';

async function main(): Promise<void> {
  const outcome = await pagePublicationService.snapshotLegacyPages();
  if (outcome.live + outcome.scheduled + outcome.cleared > 0) {
    await cmsCacheService.invalidatePages();
  }
  console.log(
    `[cms] ${outcome.visited} pages visited: ${outcome.live} given their live revision, ` +
      `${outcome.scheduled} scheduled, ${outcome.cleared} cleared`,
  );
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
