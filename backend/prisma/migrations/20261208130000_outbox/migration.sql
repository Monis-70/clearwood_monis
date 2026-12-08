-- Phases 4-5 A6 (A-129, lead decision D4): the transactional outbox. The work that follows a
-- business write (search documents, cache drops, storefront revalidation, recounts, the ProductStat
-- counters) is one row written in that write's transaction and delivered after the commit under a
-- lease, with retries and a dead letter (docs/DB_MIGRATION_PLAN.md). Additive: one new, empty table
-- that nothing older reads or writes. Roll back with DROP TABLE once no release writes it (rows
-- still PENDING are then lost work the next related write or a reindex repairs). `dedupeKey` names a
-- source row or a generated key and compares bytes, utf8mb4_bin, like every opaque value
-- (src/db/caseSensitiveColumns.ts).

-- CreateTable
CREATE TABLE `OutboxEvent` (
    `id` VARCHAR(64) NOT NULL,
    `topic` VARCHAR(64) NOT NULL,
    `aggregateType` VARCHAR(40) NOT NULL,
    `aggregateId` VARCHAR(64) NOT NULL,
    `payloadJson` TEXT NOT NULL,
    `dedupeKey` VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
    `workerOnly` BOOLEAN NOT NULL DEFAULT false,
    `status` VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `nextAttemptAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `leaseOwner` VARCHAR(191) NULL,
    `leaseExpiresAt` DATETIME(3) NULL,
    `lastError` VARCHAR(1000) NULL,
    `deliveredAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `OutboxEvent_dedupeKey_key`(`dedupeKey`),
    INDEX `OutboxEvent_status_nextAttemptAt_idx`(`status`, `nextAttemptAt`),
    INDEX `OutboxEvent_aggregateType_aggregateId_idx`(`aggregateType`, `aggregateId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
