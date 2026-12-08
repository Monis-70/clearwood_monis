-- Phases 4-5 B5 (A-185): the storefront's contact details are the CMS settings
-- `site.contact_phone`, `site.whatsapp_number` and `site.support_email`. The seed also wrote
-- `site.phone`, `site.whatsapp` and `site.email` from the env, and the storefront fell back to them,
-- so emptying a CMS value brought the env value back. The old keys are retired: new installs no
-- longer get them, and the API answers them as copies of the CMS keys until Phase 8 removes them
-- (docs/DB_MIGRATION_PLAN.md, Phases 4-5).
--
-- Data only, no schema change: where a CMS key is empty and its old twin has a value, the value is
-- copied over once, so what the storefront shows today does not change. At most three rows, by
-- their unique key; online. Idempotent: a CMS key that has a value is left alone. Roll back by
-- doing nothing: the previous release reads the CMS key first, which now holds what it showed.

UPDATE `AppSetting` AS cms
  INNER JOIN `AppSetting` AS old ON old.`key` = 'site.phone'
  SET cms.`value` = old.`value`, cms.`updatedAt` = CURRENT_TIMESTAMP(3)
  WHERE cms.`key` = 'site.contact_phone' AND TRIM(cms.`value`) = '' AND TRIM(old.`value`) <> '';

UPDATE `AppSetting` AS cms
  INNER JOIN `AppSetting` AS old ON old.`key` = 'site.whatsapp'
  SET cms.`value` = old.`value`, cms.`updatedAt` = CURRENT_TIMESTAMP(3)
  WHERE cms.`key` = 'site.whatsapp_number' AND TRIM(cms.`value`) = '' AND TRIM(old.`value`) <> '';

UPDATE `AppSetting` AS cms
  INNER JOIN `AppSetting` AS old ON old.`key` = 'site.email'
  SET cms.`value` = old.`value`, cms.`updatedAt` = CURRENT_TIMESTAMP(3)
  WHERE cms.`key` = 'site.support_email' AND TRIM(cms.`value`) = '' AND TRIM(old.`value`) <> '';
