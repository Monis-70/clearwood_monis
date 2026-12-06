-- Phase 3 B4 (A-033): Razorpay events are stored and answered at once, then processed by the
-- clearwood-worker; a FAILED event waits for its next attempt, and a delivery accepted after the
-- replay window is processed from Razorpay's current state (docs/DB_MIGRATION_PLAN.md section 4p).
-- Additive: MySQL 8 adds the three columns in place (ALGORITHM=INSTANT); existing rows read NULL,
-- NULL and false, which is what an event accepted before this release means. Roll back with
-- DROP COLUMN.

-- AlterTable
ALTER TABLE `WebhookEvent` ADD COLUMN `nextAttemptAt` DATETIME(3) NULL,
    ADD COLUMN `providerCreatedAt` DATETIME(3) NULL,
    ADD COLUMN `readBackFirst` BOOLEAN NOT NULL DEFAULT false;