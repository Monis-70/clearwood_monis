-- Phases 4-5 A7 (A-132, lead decision D12): long admin work - the full search reindex, an
-- import's commit, evaluating every automatic collection - runs in the job runner instead of the
-- request that asked for it (docs/DB_MIGRATION_PLAN.md, the admin jobs section). Additive: one
-- new, empty table that nothing before this release reads. Roll back with DROP TABLE.
-- `dedupeHash` (a digest) compares bytes, utf8mb4_bin, like every opaque value
-- (src/db/caseSensitiveColumns.ts). Its unique index lets one request for the same work queue it
-- once; the unique `runningKind` lets one job of a kind run at a time.

-- CreateTable
CREATE TABLE `AdminJob` (
    `id` VARCHAR(64) NOT NULL,
    `kind` VARCHAR(64) NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'QUEUED',
    `optionsJson` TEXT NOT NULL,
    `progressJson` TEXT NULL,
    `resultJson` LONGTEXT NULL,
    `errorJson` TEXT NULL,
    `requestedById` VARCHAR(64) NULL,
    `queuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `startedAt` DATETIME(3) NULL,
    `finishedAt` DATETIME(3) NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `leaseOwner` VARCHAR(191) NULL,
    `leaseExpiresAt` DATETIME(3) NULL,
    `dedupeHash` CHAR(64) COLLATE utf8mb4_bin NULL,
    `runningKind` VARCHAR(64) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `AdminJob_dedupeHash_key`(`dedupeHash`),
    UNIQUE INDEX `AdminJob_runningKind_key`(`runningKind`),
    INDEX `AdminJob_status_queuedAt_idx`(`status`, `queuedAt`),
    INDEX `AdminJob_kind_status_queuedAt_idx`(`kind`, `status`, `queuedAt`),
    INDEX `AdminJob_queuedAt_idx`(`queuedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
