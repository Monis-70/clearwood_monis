-- Phases 4-5 G1 (A-052, A-074, lead decision D3): a CMS page's own fields and blocks become its
-- DRAFT, and customers see only the revision the page points at (docs/DB_MIGRATION_PLAN.md, the
-- CMS publication section). Additive: MySQL 8 adds the ten nullable or defaulted columns in place
-- (ALGORITHM=INSTANT) and builds the three indexes online (LOCK=NONE); nothing older reads them.
--
--   Page.publishedRevisionId / scheduledRevisionId  the live and the scheduled revision
--   Page.live{Slug,Title,Type,NoIndex,At}           the live revision's routing facts, written with
--                                                   the pointer (liveSlug unique: one live page per
--                                                   URL); scheduledSlug keeps a scheduled slug held
--   PageRevision.contentHash                        sha256 of what a revision shows customers
--   PageBlock.version                               optimistic locking for one block's edits
--
-- No data step here: a page with no revision pointer yet is served from its rows, exactly as the
-- previous release served it, until it is given its live revision: by the worker's
-- `cms-snapshot-live` job, by its first write, or for every page at once by
-- `npm run cms:snapshot-live --workspace backend` (idempotent, batched; each also takes up anything
-- the previous release published meanwhile). Roll back with DROP INDEX and
-- DROP COLUMN, after publishing or discarding unpublished changes: the previous release reads the
-- rows as the live page. `contentHash` (a digest) compares bytes, utf8mb4_bin, like every opaque
-- value (src/db/caseSensitiveColumns.ts).

-- AlterTable
ALTER TABLE `Page` ADD COLUMN `liveAt` DATETIME(3) NULL,
    ADD COLUMN `liveNoIndex` BOOLEAN NULL,
    ADD COLUMN `liveSlug` VARCHAR(191) NULL,
    ADD COLUMN `liveTitle` VARCHAR(255) NULL,
    ADD COLUMN `liveType` VARCHAR(64) NULL,
    ADD COLUMN `publishedRevisionId` VARCHAR(64) NULL,
    ADD COLUMN `scheduledRevisionId` VARCHAR(64) NULL,
    ADD COLUMN `scheduledSlug` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `PageBlock` ADD COLUMN `version` INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `PageRevision` ADD COLUMN `contentHash` CHAR(64) COLLATE utf8mb4_bin NULL;

-- CreateIndex
CREATE UNIQUE INDEX `Page_liveSlug_key` ON `Page`(`liveSlug`);

-- CreateIndex
CREATE INDEX `Page_liveType_idx` ON `Page`(`liveType`);

-- CreateIndex
CREATE INDEX `Page_scheduledSlug_idx` ON `Page`(`scheduledSlug`);
