-- Phase 3 C5 (A-078): a refund of units that were never put in a parcel takes them off the
-- line's shipping, so refunds no longer need to move the order's status to stop them shipping
-- (docs/DB_MIGRATION_PLAN.md section 4v). Additive: MySQL 8 adds the column in place
-- (ALGORITHM=INSTANT). Roll back with DROP COLUMN; the previous release never reads it.
--
-- Backfill: a refund still claiming or already booked (REQUESTED through PROCESSED) that is not a
-- return's withdraws every unit of each line no live forward parcel carries. Before this release
-- such a refund moved its order to PARTIALLY_REFUNDED or REFUNDED, which no parcel could leave, so
-- those units never shipped; from this release the order can ship again, and these units must not.
-- Lines a parcel carries keep 0 (their refunds were of shipped goods, or the parcel is the one
-- that settles them).

-- AlterTable
ALTER TABLE `RefundItem` ADD COLUMN `withdrawnQty` INTEGER NOT NULL DEFAULT 0;

-- Backfill
UPDATE `RefundItem` ri
  INNER JOIN `Refund` r ON r.`id` = ri.`refundId`
  SET ri.`withdrawnQty` = ri.`qty`
  WHERE r.`status` IN ('REQUESTED', 'APPROVED', 'PROCESSING', 'PENDING_VERIFICATION', 'PROCESSED')
    AND NOT EXISTS (SELECT 1 FROM `ReturnRequest` rr WHERE rr.`refundId` = r.`id`)
    AND NOT EXISTS (
      SELECT 1
      FROM `ShipmentItem` si
        INNER JOIN `Shipment` s ON s.`id` = si.`shipmentId`
      WHERE si.`orderItemId` = ri.`orderItemId`
        AND s.`direction` = 'FORWARD'
        AND s.`status` <> 'CANCELLED'
    );