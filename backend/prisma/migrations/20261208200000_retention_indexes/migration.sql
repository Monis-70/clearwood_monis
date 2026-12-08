-- Phases 4-5 A8 (A-114): the retention purge finds cart events and sign-in attempts past their
-- retention through an index on their age (docs/DB_MIGRATION_PLAN.md section 4w). Additive: MySQL 8
-- builds both indexes online (ALGORITHM=INPLACE, LOCK=NONE); only the hourly purge reads them.
-- Roll back with DROP INDEX; the previous release never uses them.

-- CreateIndex
CREATE INDEX `CartEvent_createdAt_idx` ON `CartEvent`(`createdAt`);

-- CreateIndex
CREATE INDEX `LoginAttempt_createdAt_idx` ON `LoginAttempt`(`createdAt`);
