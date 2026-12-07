-- Phase 3 C1 (A-037): a setting lives in one place. `order.number_prefix` is env-only
-- (ORDER_NUMBER_PREFIX: order numbers are validated against it, so it cannot change at runtime);
-- the seed copied it into a row nothing read (docs/DB_MIGRATION_PLAN.md section 4r). Data only, no
-- schema change: one row by its unique key, online. Roll back by doing nothing - nothing reads it
-- (re-inserting it would only bring the misleading copy back).

DELETE FROM `AppSetting` WHERE `key` = 'order.number_prefix';