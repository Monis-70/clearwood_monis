-- Category listing count (docs/DB_MIGRATION_PLAN.md section 4h, AUDIT A-104, BC-12).
--
-- Additive only: one nullable column, no backfill. MySQL 8 adds it in place (ALGORITHM=INSTANT),
-- so Category stays readable and writable throughout. NULL means "not counted yet": the next
-- listing reconcile pass (within LISTING_RECONCILE_INTERVAL_SECONDS) counts every category, and
-- until then the API answers `listingCount` with the category's productCountCache.

-- AlterTable
ALTER TABLE `Category` ADD COLUMN `listingCountCache` INTEGER NULL;
