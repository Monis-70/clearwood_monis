-- Phases 4-5 H1 (UX-76, BC-64, A-128): an audit row keeps the name of the record it is about. A row
-- said "Updated - Product" and its id; once the product was deleted nothing said which product it
-- was. `entityLabel` is the record's name (or human label: a product's name, an order's number, a
-- masked email) as it was when the row was written, so a later delete keeps the row readable.
-- Additive and online: one nullable column (MySQL 8 adds it in place, no table copy); rows written
-- before it stay null, and the previous release neither reads nor writes it, so no post-deploy step
-- is needed. Roll back with DROP COLUMN once no release reads or writes it.

-- AlterTable
ALTER TABLE `AuditLog` ADD COLUMN `entityLabel` VARCHAR(191) NULL;
