-- Phases 4-5 D1 (A-020, S3): the budgets of one-time codes are claimed, not counted
-- (docs/DB_MIGRATION_PLAN.md, the one-time code guard section). Additive: one new, empty table
-- that nothing before this release reads. Roll back with DROP TABLE. Sending a code locks the
-- rows of its destination and its client (a SHA-256 of each, never the number or address) in key
-- order before it counts the codes of the last hour, so codes asked for at once are counted one
-- after another. `keyHash` (a digest) compares bytes, utf8mb4_bin, like every opaque value
-- (src/db/caseSensitiveColumns.ts); `updatedAt` is what the retention purge reads.

-- CreateTable
CREATE TABLE `OtpSendGuard` (
    `id` VARCHAR(64) NOT NULL,
    `keyHash` CHAR(64) COLLATE utf8mb4_bin NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `OtpSendGuard_keyHash_key`(`keyHash`),
    INDEX `OtpSendGuard_updatedAt_idx`(`updatedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
