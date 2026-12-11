-- Phases 4-5 D6 (A-179, lead decision D8): a person leaves their enquiries and their search history
-- (docs/DB_MIGRATION_PLAN.md, the enquiry erasure section). Additive: one nullable column and three
-- indexes. `Enquiry.anonymisedAt` says when the person was removed from an enquiry (account closure,
-- the close of an enquiry of a closed account, or RETENTION_ENQUIRY_MONTHS after its last change
-- once closed); null for every existing row, which is true: nothing was anonymised before. The
-- previous release neither reads nor writes it. `Enquiry_customerId_idx` and
-- `SearchQueryLog_customerId_idx` let account closure reach a customer's rows without a scan (a scan
-- inside the closure's transaction would lock rows others need); `Enquiry_anonymisedAt_updatedAt_idx`
-- is how the retention purge finds the enquiries not yet anonymised by the age of their last change.
-- Online on MySQL 8: ADD COLUMN of a nullable column at the end is ALGORITHM=INSTANT; CREATE INDEX
-- is ALGORITHM=INPLACE, LOCK=NONE. Roll back by dropping the three indexes and the column; the
-- previous release reads none of them.

-- AlterTable
ALTER TABLE `Enquiry` ADD COLUMN `anonymisedAt` DATETIME(3) NULL;

-- CreateIndex
CREATE INDEX `Enquiry_customerId_idx` ON `Enquiry`(`customerId`);

-- CreateIndex
CREATE INDEX `Enquiry_anonymisedAt_updatedAt_idx` ON `Enquiry`(`anonymisedAt`, `updatedAt`);

-- CreateIndex
CREATE INDEX `SearchQueryLog_customerId_idx` ON `SearchQueryLog`(`customerId`);
