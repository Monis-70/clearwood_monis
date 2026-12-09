-- Phases 4-5 C1 (D2, A-047): staff record who collects a return (a courier's name, or "our van")
-- and when, as they arranged it outside the system. Additive: MySQL 8 adds both nullable columns
-- in place (ALGORITHM=INSTANT); existing returns read NULL (no pickup recorded). The previous
-- release never reads them. Roll back with DROP COLUMN.

-- AlterTable
ALTER TABLE `ReturnRequest` ADD COLUMN `pickupBy` VARCHAR(120) NULL,
    ADD COLUMN `pickupAt` DATETIME(3) NULL;
