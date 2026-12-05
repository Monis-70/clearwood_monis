// Moves invoices and credit notes issued before AUDIT A-009 out of the public media store and into
// private storage, so no copy stays reachable through /media, /media-signed or a CDN.
//
//   npm run documents:privatise              -> dry run: reports what would move, changes nothing
//   npm run documents:privatise -- --apply   -> copy, verify the SHA-256, then delete the public copy
//
// Safe to run again: an already private document is skipped, an identical public twin is deleted,
// and a public copy that differs from the private one is reported and left for a person to judge.
// Exits 1 when anything needs attention (a conflict, a missing document, a truncated listing).
import { disconnectPrisma } from '../src/config/prisma';
import { closeDrivers, privateStorage, storage } from '../src/container';
import { privatiseDocuments } from '../src/modules/documents/documentStorage';
import { documentRepository } from '../src/repositories/document.repository';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');

  const report = await privatiseDocuments({
    publicStore: storage,
    privateStore: privateStorage,
    recordedKeys: await documentRepository.listStorageKeys(),
    apply,
  });

  console.log(JSON.stringify(report, null, 2));
  if (!apply && report.moved.length + report.duplicates.length > 0) {
    console.log('[documents] dry run - nothing changed; add `-- --apply` to move them');
  }

  if (report.conflicts.length > 0 || report.missing.length > 0 || report.truncated) {
    process.exitCode = 1;
  }
}

main()
  .catch((error: unknown) => {
    console.error(
      `[documents] privatise failed: ${error instanceof Error ? error.message : error}`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDrivers();
    await disconnectPrisma();
  });
