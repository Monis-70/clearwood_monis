-- Checkout session order number (docs/DB_MIGRATION_PLAN.md section 4j, BC-30).
--
-- Additive: one nullable column, written together with `orderId` when a placement links its order,
-- so reading a session answers `orderNumber` without a second statement. MySQL 8 adds it in place
-- (ALGORITHM=INSTANT). The backfill copies the number of every order already linked; order numbers
-- never change, so the copy cannot go stale.

-- AlterTable
ALTER TABLE `CheckoutSession` ADD COLUMN `orderNumber` VARCHAR(191) NULL;

-- Backfill
UPDATE `CheckoutSession` cs
  INNER JOIN `Order` o ON o.`id` = cs.`orderId`
  SET cs.`orderNumber` = o.`orderNumber`
  WHERE cs.`orderId` IS NOT NULL AND cs.`orderNumber` IS NULL;
