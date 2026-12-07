-- Phase 3 C2 (A-026, lead decision D2): guest cash on delivery is capped and can require a
-- confirmed mobile number (docs/DB_MIGRATION_PLAN.md section 4s). Additive: MySQL 8 adds the
-- three columns in place (ALGORITHM=INSTANT), builds the two indexes online (LOCK=NONE) and creates
-- an empty table; existing rows read NULL (no device, no verified number). Roll back with DROP
-- INDEX, DROP COLUMN and DROP TABLE. `deviceId` (a guest session id) and `keyHash` (a digest)
-- compare bytes, utf8mb4_bin, like every opaque value (src/db/caseSensitiveColumns.ts).

-- AlterTable
ALTER TABLE `Order` ADD COLUMN `deviceId` VARCHAR(64) COLLATE utf8mb4_bin NULL;

-- AlterTable
ALTER TABLE `CheckoutSession` ADD COLUMN `contactVerifiedAt` DATETIME(3) NULL,
    ADD COLUMN `contactVerifiedPhone` VARCHAR(32) NULL;

-- CreateTable
CREATE TABLE `CodGuard` (
    `id` VARCHAR(64) NOT NULL,
    `keyHash` CHAR(64) COLLATE utf8mb4_bin NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `CodGuard_keyHash_key`(`keyHash`),
    INDEX `CodGuard_updatedAt_idx`(`updatedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `Order_deviceId_idx` ON `Order`(`deviceId`);

-- CreateIndex
CREATE INDEX `Order_ipAddress_placedAt_idx` ON `Order`(`ipAddress`, `placedAt`);