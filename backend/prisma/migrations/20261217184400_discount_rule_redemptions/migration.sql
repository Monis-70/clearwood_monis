-- Phases 4-5 F2: a discount rule's uses, A-005's pattern. `DiscountRule.usageLimit` was never
-- reached because nothing counted a rule's use. A placement now claims each rule its price used
-- with a predicated increment of `usedCount` (below `usageLimit`), in the placement's own
-- transaction, and records the use here (RESERVED); the order's confirmation keeps it (CONFIRMED)
-- and the paths that release a coupon hand it back exactly once (RELEASED). Additive and online:
-- one new, empty table with a foreign key to DiscountRule, which nothing older reads or writes.
-- Roll back with DROP TABLE once no release writes it (`usedCount` then stops moving, as before).

-- CreateTable
CREATE TABLE `DiscountRuleRedemption` (
    `id` VARCHAR(64) NOT NULL,
    `ruleId` VARCHAR(64) NOT NULL,
    `orderId` VARCHAR(64) NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'RESERVED',
    `confirmedAt` DATETIME(3) NULL,
    `releasedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `DiscountRuleRedemption_orderId_status_idx`(`orderId`, `status`),
    UNIQUE INDEX `DiscountRuleRedemption_ruleId_orderId_key`(`ruleId`, `orderId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `DiscountRuleRedemption` ADD CONSTRAINT `DiscountRuleRedemption_ruleId_fkey` FOREIGN KEY (`ruleId`) REFERENCES `DiscountRule`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
