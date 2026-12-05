-- Guest contact indexes (docs/DB_MIGRATION_PLAN.md section 4g, AUDIT A-005).
--
-- Additive only: two secondary indexes, built online (InnoDB ALGORITHM=INPLACE, LOCK=NONE), no
-- column or data change. "First order" and "once per customer" recognise a guest by the contact
-- they gave at checkout, so a checkout and every coupon reservation look up earlier orders by
-- `guestEmail` or `guestPhone`; without these indexes each lookup scans the Order table.

-- CreateIndex
CREATE INDEX `Order_guestEmail_idx` ON `Order`(`guestEmail`);

-- CreateIndex
CREATE INDEX `Order_guestPhone_idx` ON `Order`(`guestPhone`);
