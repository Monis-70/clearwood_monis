-- Phase 3 B1 (A-029): a confirmation is one transaction, and what follows it (holds, Route
-- transfers, the confirmation email) is a set of re-runnable steps the clearwood-worker runs
-- while `followUpAt` says they are due (docs/DB_MIGRATION_PLAN.md section 4q). Additive: MySQL 8
-- adds the four columns in place (ALGORITHM=INSTANT) and builds the index online (LOCK=NONE);
-- existing orders read NULL, NULL, 0 and NULL: nothing due. Roll back with DROP INDEX and DROP
-- COLUMN.

-- AlterTable
ALTER TABLE `Order` ADD COLUMN `confirmedPaymentId` VARCHAR(64) NULL,
    ADD COLUMN `followUpAt` DATETIME(3) NULL,
    ADD COLUMN `followUpAttempts` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `followUpError` VARCHAR(1000) NULL;

-- CreateIndex
CREATE INDEX `Order_followUpAt_idx` ON `Order`(`followUpAt`);