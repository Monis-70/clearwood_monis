-- Phases 4-5 D1 (A-020, lead decision D5): sign-in throttling per account and client replaces the
-- account-wide lock, and one-time codes are budgeted per requester (docs/DB_MIGRATION_PLAN.md,
-- the sign-in throttle section). Additive: one new, empty table that nothing before this release
-- reads, and one nullable column with its index on OtpChallenge (MySQL 8 adds the column in
-- place, ALGORITHM=INSTANT, and builds the index online, LOCK=NONE; existing codes read NULL and
-- count only toward the destination's budgets). Roll back with DROP TABLE, DROP INDEX and DROP
-- COLUMN. `SignInThrottle.clientHash` and `OtpChallenge.clientHash` (digests of the client's
-- limiter key) compare bytes, utf8mb4_bin, like every opaque value
-- (src/db/caseSensitiveColumns.ts). The unique (realm, accountKey, clientHash) is the row the
-- one-statement claim updates; `updatedAt` is what the retention purge reads.

-- CreateTable
CREATE TABLE `SignInThrottle` (
    `id` VARCHAR(64) NOT NULL,
    `realm` VARCHAR(16) NOT NULL,
    `accountKey` VARCHAR(64) NOT NULL,
    `clientHash` CHAR(64) COLLATE utf8mb4_bin NOT NULL,
    `clientLabel` VARCHAR(64) NOT NULL,
    `failures` INTEGER NOT NULL DEFAULT 0,
    `level` INTEGER NOT NULL DEFAULT 0,
    `cooldownUntil` DATETIME(3) NULL,
    `lastFailureAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `SignInThrottle_updatedAt_idx`(`updatedAt`),
    UNIQUE INDEX `SignInThrottle_realm_accountKey_clientHash_key`(`realm`, `accountKey`, `clientHash`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AlterTable
ALTER TABLE `OtpChallenge` ADD COLUMN `clientHash` CHAR(64) COLLATE utf8mb4_bin NULL;

-- CreateIndex
CREATE INDEX `OtpChallenge_clientHash_createdAt_idx` ON `OtpChallenge`(`clientHash`, `createdAt`);
