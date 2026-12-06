-- Phase 3 A6 (A-015): when reconciliation next asks Razorpay about an unpaid order that is still
-- waiting for a payment (docs/DB_MIGRATION_PLAN.md section 4m). A waiting order is asked about
-- again later instead of heading every run's batch. Additive, nullable, no default: MySQL 8 adds
-- it in place (ALGORITHM=INSTANT) and existing rows read NULL ("at expiresAt"), which is what they
-- mean today. Roll back with DROP COLUMN.

-- AlterTable
ALTER TABLE `Order` ADD COLUMN `paymentCheckAt` DATETIME(3) NULL;
