import type { SettingValueType } from '@shared/enums';

import { log, prisma } from './context';

/**
 * Fulfilment settings and the seller profile that documents will print from.
 *
 * Public settings are readable by the storefront (the returns window has to be, or the UI cannot
 * tell a customer the truth); everything about our own dispatch operation is private. The value
 * types are the ones `setting.service` decodes (A-147: these were 'INT' and 'STRING', so the
 * returns window reached the storefront as a string).
 */

interface Setting {
  key: string;
  value: string;
  valueType: SettingValueType;
  group: string;
  isPublic: boolean;
}

const SETTINGS: Setting[] = [
  {
    key: 'fulfilment.return_window_days',
    value: '7',
    valueType: 'number',
    group: 'fulfilment',
    isPublic: true,
  },
  {
    key: 'fulfilment.courier_strategy',
    value: 'LOWEST_COST',
    valueType: 'string',
    group: 'fulfilment',
    isPublic: false,
  },
  {
    key: 'fulfilment.auto_ndr_policy',
    value: 'REATTEMPT_TWICE',
    valueType: 'string',
    group: 'fulfilment',
    isPublic: false,
  },
  {
    key: 'fulfilment.tracking_poll_minutes',
    value: '60',
    valueType: 'number',
    group: 'fulfilment',
    isPublic: false,
  },
  {
    key: 'seller.legal_name',
    value: 'ClearWood Furnitures Private Limited',
    valueType: 'string',
    group: 'seller',
    isPublic: false,
  },
  {
    key: 'seller.gstin',
    // UX-62: a placeholder that passes the GSTIN rule (its check character included).
    value: '27AABCC1234D1ZB',
    valueType: 'string',
    group: 'seller',
    isPublic: false,
  },
  {
    key: 'seller.state_code',
    value: 'MH',
    valueType: 'string',
    group: 'seller',
    isPublic: false,
  },
  {
    key: 'seller.address',
    value: 'Plot 14, Kalamboli Furniture Estate, Panvel, Navi Mumbai 410218',
    valueType: 'string',
    group: 'seller',
    isPublic: false,
  },
];

export async function seedFulfilmentSettings(): Promise<void> {
  for (const setting of SETTINGS) {
    await prisma.appSetting.upsert({
      where: { key: setting.key },
      create: setting,
      // CREATE-ONLY (A-008): an existing setting is the admin's, value and metadata alike.
      update: {},
    });
  }

  log('fulfilment-settings', `${SETTINGS.length} settings`);
}
