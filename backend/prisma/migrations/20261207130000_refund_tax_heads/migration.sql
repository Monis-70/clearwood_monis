-- Phase 3 C4 (A-036, A-075): refunds carry their tax per head, their shipping and their rounding
-- (docs/DB_MIGRATION_PLAN.md section 4u). Additive: MySQL 8 adds every column in place
-- (ALGORITHM=INSTANT) with a default of 0. Roll back with DROP COLUMN; the previous release never
-- reads them.
--
-- The backfill is best effort and only matters to refunds recorded before this release:
--  * an item's tax is split by the order's treatment: IGST when the order charged IGST, otherwise
--    CGST = half rounded down and SGST = the rest (the split those orders were priced with);
--  * a refund with items gets back the shipping and the rounding its amount carries beyond its
--    items, when that remainder is exactly the order's shipping, its rounding, or both (anything
--    else stays 0, and the ledger check `refund_parts_sum_to_amount_*` shows it);
--  * the per-head, shipping and rounding counters are rebuilt from the refunds already booked.
-- A refund of money the order did not take (no items) keeps no parts, as before.

-- AlterTable
ALTER TABLE `Order` ADD COLUMN `refundedRoundingPaise` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `refundedShippingPaise` INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `OrderItem` ADD COLUMN `refundedCgstPaise` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `refundedIgstPaise` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `refundedSgstPaise` INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `Refund` ADD COLUMN `roundingPaise` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `shippingCgstPaise` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `shippingIgstPaise` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `shippingPaise` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `shippingSgstPaise` INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `RefundItem` ADD COLUMN `cgstPaise` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `igstPaise` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `sgstPaise` INTEGER NOT NULL DEFAULT 0;

-- Backfill: each refunded item's tax per head.
UPDATE `RefundItem` ri
  INNER JOIN `Refund` r ON r.`id` = ri.`refundId`
  INNER JOIN `Order` o ON o.`id` = r.`orderId`
  SET ri.`igstPaise` = IF(o.`igstPaise` > 0, ri.`taxPaise`, 0),
      ri.`cgstPaise` = IF(o.`igstPaise` > 0, 0, ri.`taxPaise` DIV 2),
      ri.`sgstPaise` = IF(o.`igstPaise` > 0, 0, ri.`taxPaise` - ri.`taxPaise` DIV 2);

-- Backfill: the shipping and rounding a refund with items returned beyond them.
UPDATE `Refund` r
  INNER JOIN `Order` o ON o.`id` = r.`orderId`
  INNER JOIN (
    SELECT `refundId`, SUM(`amountPaise`) AS `itemsPaise` FROM `RefundItem` GROUP BY `refundId`
  ) i ON i.`refundId` = r.`id`
  SET r.`shippingPaise` = CASE
        WHEN r.`amountPaise` - i.`itemsPaise` = o.`shippingPaise` + o.`roundingPaise` THEN o.`shippingPaise`
        WHEN r.`amountPaise` - i.`itemsPaise` = o.`shippingPaise` THEN o.`shippingPaise`
        ELSE 0
      END,
      r.`roundingPaise` = CASE
        WHEN r.`amountPaise` - i.`itemsPaise` = o.`shippingPaise` + o.`roundingPaise` THEN o.`roundingPaise`
        WHEN r.`amountPaise` - i.`itemsPaise` = o.`roundingPaise` THEN o.`roundingPaise`
        ELSE 0
      END;

-- Backfill: the per-head counters of each line, from its booked refunds.
UPDATE `OrderItem` oi
  INNER JOIN (
    SELECT ri.`orderItemId`,
           SUM(ri.`cgstPaise`) AS `cgst`,
           SUM(ri.`sgstPaise`) AS `sgst`,
           SUM(ri.`igstPaise`) AS `igst`
    FROM `RefundItem` ri
      INNER JOIN `Refund` r ON r.`id` = ri.`refundId`
    WHERE r.`status` = 'PROCESSED' AND r.`capacityConfirmed` = TRUE
    GROUP BY ri.`orderItemId`
  ) b ON b.`orderItemId` = oi.`id`
  SET oi.`refundedCgstPaise` = b.`cgst`,
      oi.`refundedSgstPaise` = b.`sgst`,
      oi.`refundedIgstPaise` = b.`igst`;

-- Backfill: the shipping and rounding each order's booked refunds gave back.
UPDATE `Order` o
  INNER JOIN (
    SELECT `orderId`, SUM(`shippingPaise`) AS `shipping`, SUM(`roundingPaise`) AS `rounding`
    FROM `Refund`
    WHERE `status` = 'PROCESSED' AND `capacityConfirmed` = TRUE
    GROUP BY `orderId`
  ) b ON b.`orderId` = o.`id`
  SET o.`refundedShippingPaise` = b.`shipping`,
      o.`refundedRoundingPaise` = b.`rounding`;