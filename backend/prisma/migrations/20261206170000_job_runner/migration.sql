-- Phase 3 B6 (A-028): the job runner's schedule and per-run metric on MaintenanceTask
-- (docs/DB_MIGRATION_PLAN.md section 4o). Additive: MySQL 8 adds the four columns in place
-- (ALGORITHM=INSTANT); existing rows read NULL and 0. Roll back with DROP COLUMN.

-- AlterTable
ALTER TABLE `MaintenanceTask` ADD COLUMN `nextRunAt` DATETIME(3) NULL,
    ADD COLUMN `lastDurationMs` INTEGER NULL,
    ADD COLUMN `lastResultJson` TEXT NULL,
    ADD COLUMN `failCount` INTEGER NOT NULL DEFAULT 0;