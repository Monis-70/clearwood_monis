import type { SettingValueType } from '@shared/enums';

import { env } from '../../src/config/env';

import { log, prisma } from './context';

/**
 * Moved unchanged from Prompt 1's seed.ts.
 *
 * CREATE-ONLY (A-008): a missing key is created with its default; an existing row is the admin's,
 * value and metadata alike, and is never written. Changing an existing install's setting is a
 * migration's job, not the seed's.
 */

interface SeedSetting {
  key: string;
  value: string;
  group: string;
  valueType: SettingValueType;
  isPublic: boolean;
}

const settings: SeedSetting[] = [
  {
    key: 'site.name',
    value: env.APP_NAME,
    group: 'site',
    valueType: 'string',
    isPublic: true,
  },
  // `site.phone`, `site.whatsapp` and `site.email` were retired (A-185): the contact details are
  // the CMS keys (37-cms-settings, which takes their first values from this env), and the API
  // answers the old names as deprecated copies of them until Phase 8 removes them. Migration
  // 20261209151200 copied an old value into a CMS key that was empty.
  //
  // `site.currency` and `site.gst_percent` were retired too (A-185): nothing read them. Money is
  // INR paise everywhere (a breakdown says `currency: 'INR'`), and GST comes per tax class in every
  // breakdown, so a single public percentage could only contradict it. Older installs keep
  // answering their rows until Phase 8.
  //
  // `site.free_shipping_threshold` was retired (A-147): the engine reads
  // `pricing.free_shipping_threshold_paise` (15-pricing-settings), and a second public figure
  // contradicted it. Migration 20261206100000 removes it from existing installs.
  {
    key: 'site.usp_line',
    value: '100% in-house manufacturing. Zero outsourcing.',
    group: 'site',
    valueType: 'string',
    isPublic: true,
  },
  // `payment.split.enabled` is created by 30-payment-settings, from SPLIT_ENABLED.
];

export async function seedSettings(): Promise<void> {
  for (const setting of settings) {
    await prisma.appSetting.upsert({
      where: { key: setting.key },
      update: {},
      create: setting,
    });
  }

  log('settings', `${settings.length} settings ensured`);
}
