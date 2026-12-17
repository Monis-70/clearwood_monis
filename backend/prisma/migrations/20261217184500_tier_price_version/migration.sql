-- Phases 4-5 F6: a tier price's optimistic lock. A tier price change carried no version, so two
-- staff editing one tier at once silently overwrote each other. `version` moves on every change;
-- a change that sends it is refused with 409 STALE_RESOURCE when it is no longer current.
-- Additive and online: one column with a default (MySQL 8 adds it in place); existing rows start
-- at 0. Roll back with DROP COLUMN once no release reads or writes it.

-- AlterTable
ALTER TABLE `TierPrice` ADD COLUMN `version` INTEGER NOT NULL DEFAULT 0;
