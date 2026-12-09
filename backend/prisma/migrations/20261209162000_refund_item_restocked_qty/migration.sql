-- Phases 4-5 C2 (A-165): a refund records how many units of each line went back on sale, and its
-- restockedAt is set only once every one has. Additive: MySQL 8 adds the column in place
-- (ALGORITHM=INSTANT). The previous release never reads it. Roll back with DROP COLUMN.
--
-- Backfill: a refund the previous release marked restocked (restockRequested with restockedAt
-- set: it claimed the restock before moving any stock, or a cancel put its units back) is recorded
-- as having put back every unit of its lines with stock, which is what that release took it to
-- mean. A made-to-order line (no variant) has nothing to put back and keeps 0. Idempotent.

-- AlterTable
ALTER TABLE `RefundItem` ADD COLUMN `restockedQty` INTEGER NOT NULL DEFAULT 0;

-- Backfill
UPDATE `RefundItem` ri
  INNER JOIN `Refund` r ON r.`id` = ri.`refundId`
  INNER JOIN `OrderItem` oi ON oi.`id` = ri.`orderItemId`
  SET ri.`restockedQty` = ri.`qty`
  WHERE r.`restockRequested` = 1
    AND r.`restockedAt` IS NOT NULL
    AND oi.`variantId` IS NOT NULL;
