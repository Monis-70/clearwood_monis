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
  {
    key: 'site.phone',
    value: env.SUPPORT_PHONE,
    group: 'site',
    valueType: 'string',
    isPublic: true,
  },
  {
    key: 'site.whatsapp',
    value: env.WHATSAPP_NUMBER,
    group: 'site',
    valueType: 'string',
    isPublic: true,
  },
  {
    key: 'site.email',
    value: env.SUPPORT_EMAIL,
    group: 'site',
    valueType: 'string',
    isPublic: true,
  },
  {
    key: 'site.currency',
    value: 'INR',
    group: 'site',
    valueType: 'string',
    isPublic: true,
  },
  {
    key: 'site.gst_percent',
    value: '18',
    group: 'site',
    valueType: 'number',
    isPublic: true,
  },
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
