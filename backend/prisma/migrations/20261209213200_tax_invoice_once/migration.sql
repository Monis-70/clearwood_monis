-- Phases 4-5 Part C, C4 (A-079): one tax invoice per order, its number allocated in the transaction
-- that inserts it, its PDF rendered after the commit (docs/DB_MIGRATION_PLAN.md).
--
--   `taxInvoiceOrderId` - the order's id on its TAX_INVOICE, NULL on every other document; unique,
--     so an order has one tax invoice however its issues race (MySQL has no partial unique index,
--     and NULLs never collide). The previous release does not write it: after deploying, run
--     `npm run documents:backfill-invoice-keys` (a dry run), then with `-- --apply`.
--   `dataJson` - what the PDF prints, frozen at the issue (`jsonColumn`); NULL on documents stored
--     before this release. MEDIUMTEXT: an order may carry up to CART_MAX_LINES (at most 500) lines.
--   `checksum` - NULL until the PDF is stored. Still `utf8mb4_bin` (src/db/caseSensitiveColumns.ts):
--     Prisma cannot express a collation, so it is restated here.
--
-- Online on MySQL 8: the ALTER is one in-place rebuild of OrderDocument (one row per invoice or
-- credit note) and the unique index is built in place, both without blocking writes
-- (ALGORITHM=INPLACE, LOCK=NONE). The previous release reads and writes the table as before; it
-- never reads the new columns. Roll back once every document is stored
-- (`SELECT COUNT(*) FROM OrderDocument WHERE checksum IS NULL` is 0): drop the index and the two
-- columns, and make `checksum` NOT NULL again (COLLATE utf8mb4_bin).

-- AlterTable
ALTER TABLE `OrderDocument` ADD COLUMN `dataJson` MEDIUMTEXT NULL,
    ADD COLUMN `taxInvoiceOrderId` VARCHAR(64) NULL,
    MODIFY `checksum` CHAR(64) COLLATE utf8mb4_bin NULL;

-- CreateIndex
CREATE UNIQUE INDEX `OrderDocument_taxInvoiceOrderId_key` ON `OrderDocument`(`taxInvoiceOrderId`);
