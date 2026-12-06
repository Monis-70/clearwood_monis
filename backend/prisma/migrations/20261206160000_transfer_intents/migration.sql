-- Phase 3 A7 (A-018, A-163): Route transfer intents and reversal read-backs
-- (docs/DB_MIGRATION_PLAN.md section 4n). Additive. MySQL 8 adds all three columns in place
-- (ALGORITHM=INSTANT). Roll back with DROP COLUMN; the previous release never reads them.

-- AlterTable
ALTER TABLE `PaymentTransfer` ADD COLUMN `attempt` INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN `sentAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `TransferReversal` ADD COLUMN `attemptedAt` DATETIME(3) NULL;

-- Every transfer recorded before this release was recorded after its request was sent, so none
-- of them is an unsent intent.
UPDATE `PaymentTransfer` SET `sentAt` = `createdAt` WHERE `sentAt` IS NULL;