-- Phases 4-5 B6 (A-152): pincode ranges can be listed, edited and deleted from the admin
-- (docs/DB_MIGRATION_PLAN.md, Phases 4-5). An edit is optimistic like the zones and rates beside
-- them: it names the version it was made from and a stale one is 409 STALE_RESOURCE.
--
-- Additive only: one column MySQL 8 adds in place (ALGORITHM=INSTANT), NOT NULL DEFAULT 0, so every
-- existing range starts at 0. Roll back with DROP COLUMN; the previous release never reads it.

-- AlterTable
ALTER TABLE `ShippingPincodeRange` ADD COLUMN `version` INTEGER NOT NULL DEFAULT 0;
