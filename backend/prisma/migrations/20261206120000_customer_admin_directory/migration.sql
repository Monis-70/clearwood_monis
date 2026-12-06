-- Customer admin directory (docs/DB_MIGRATION_PLAN.md section 4k, AG-1).
--
-- Additive only. Three columns MySQL 8 adds in place (ALGORITHM=INSTANT): `version`, the optimistic
-- lock the admin's block and unblock check (NOT NULL DEFAULT 0, so every existing row starts at 0),
-- and the reason and time of the last status change. Two secondary indexes, built online
-- (ALGORITHM=INPLACE, LOCK=NONE), so the admin search by name and the newest-first list never scan
-- the Customer table; email and phone searches already use their unique indexes.

-- AlterTable
ALTER TABLE `Customer` ADD COLUMN `statusChangedAt` DATETIME(3) NULL,
    ADD COLUMN `statusReason` VARCHAR(500) NULL,
    ADD COLUMN `version` INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX `Customer_name_idx` ON `Customer`(`name`);

-- CreateIndex
CREATE INDEX `Customer_createdAt_idx` ON `Customer`(`createdAt`);
