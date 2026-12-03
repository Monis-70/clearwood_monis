// Adds the category -> attribute links the seed tree declares and the database lacks (BC-22), so
// seed products seeded before those links existed pass the publish gate again.
//
//   npm run catalog:backfill-category-attributes            -> dry run: lists the missing links
//   npm run catalog:backfill-category-attributes -- --apply -> creates them
//
// Existing links are never changed or removed.
import { disconnectPrisma } from '../src/config/prisma';
import { closeDrivers } from '../src/container';
import { backfillCategoryAttributes } from '../prisma/seed/backfill-category-attributes';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const { missing, created } = await backfillCategoryAttributes(apply);

  for (const row of missing) console.log(`  ${row.categorySlug} -> ${row.attributeCode}`);
  console.log(
    apply
      ? `[catalog] ${created} category attribute links created`
      : `[catalog] ${missing.length} category attribute links missing (dry run; add --apply)`,
  );
}

main()
  .catch((error: unknown) => {
    console.error(`[catalog] backfill failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDrivers();
    await disconnectPrisma();
  });
