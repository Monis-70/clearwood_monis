-- Public settings contract (docs/DB_MIGRATION_PLAN.md section 4i, AUDIT A-147).
--
-- Data only, no schema change. The seed never rewrites a setting that already exists (A-008), so
-- an install seeded before this fix is repaired here, once, and the statements are idempotent:
--  - the fulfilment settings were stored with type names the API does not decode ('INT',
--    'STRING'), so `fulfilment.return_window_days` reached the storefront as the string "7";
--  - `site.free_shipping_threshold` (999900 paise) was a public figure nothing reads, contradicting
--    the one the pricing engine applies (`pricing.free_shipping_threshold_paise`): it is retired.

UPDATE `AppSetting` SET `valueType` = 'number' WHERE `valueType` IN ('INT', 'INTEGER');
UPDATE `AppSetting` SET `valueType` = 'boolean' WHERE `valueType` IN ('BOOL', 'BOOLEAN');
UPDATE `AppSetting` SET `valueType` = 'string' WHERE `valueType` = 'STRING';
UPDATE `AppSetting` SET `valueType` = 'json' WHERE `valueType` = 'JSON';

DELETE FROM `AppSetting` WHERE `key` = 'site.free_shipping_threshold';
