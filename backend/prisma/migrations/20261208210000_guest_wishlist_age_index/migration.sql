-- Phases 4-5 A8 (A-114): the retention purge finds a guest's idle wishlists (customerId IS NULL)
-- by age. Any first visit to the wishlists stores a guest list, so the table grows with traffic.
-- The composite index replaces `Wishlist_customerId_idx`: its leading column serves every lookup
-- by customer the old one did. Online on MySQL 8 (CREATE INDEX: ALGORITHM=INPLACE, LOCK=NONE;
-- DROP INDEX: metadata only); the new index is built before the old one goes, so a customer's
-- lookup always has one. Roll back by creating `Wishlist_customerId_idx` again and dropping the new
-- one; the previous release reads only the leading column.

-- CreateIndex
CREATE INDEX `Wishlist_customerId_updatedAt_idx` ON `Wishlist`(`customerId`, `updatedAt`);

-- DropIndex
DROP INDEX `Wishlist_customerId_idx` ON `Wishlist`;
