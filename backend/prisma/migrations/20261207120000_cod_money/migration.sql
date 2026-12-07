-- Phase 3 C3 (A-038, lead decision D3): cash on delivery money is recorded
-- (docs/DB_MIGRATION_PLAN.md section 4t). Additive: MySQL 8 adds the four nullable columns in place
-- (ALGORITHM=INSTANT); existing payments and refunds read NULL (not collected by a person, not
-- paid out offline). Roll back with DROP COLUMN.

-- AlterTable
ALTER TABLE `Payment` ADD COLUMN `collectedById` VARCHAR(64) NULL,
    ADD COLUMN `collectionReference` VARCHAR(64) NULL;

-- AlterTable
ALTER TABLE `Refund` ADD COLUMN `payoutMethod` VARCHAR(32) NULL,
    ADD COLUMN `payoutReference` VARCHAR(64) NULL;