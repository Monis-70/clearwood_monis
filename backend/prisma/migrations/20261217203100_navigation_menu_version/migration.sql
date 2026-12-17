-- Phases 4-5 F4 (A-170): a navigation menu's optimistic lock. An item change or a menu reorder
-- carried no version, so two staff editing one menu overwrote each other unseen, and a reorder sent
-- from a stale list could undo an item another had just added or moved. `version` moves on every
-- write to the menu or one of its items; an item change or a reorder that sends it is refused with
-- 409 STALE_RESOURCE when it is no longer current.
-- Additive and online: one column with a default (MySQL 8 adds it in place); existing rows start at
-- 0. The previous release neither reads nor writes it, and no post-deploy step is needed. Roll back
-- with DROP COLUMN once no release reads or writes it.

-- AlterTable
ALTER TABLE `NavigationMenu` ADD COLUMN `version` INTEGER NOT NULL DEFAULT 0;