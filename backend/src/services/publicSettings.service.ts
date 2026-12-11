import type { JsonValue } from '@shared/types/api';

import {
  RETURN_WINDOW_ROW,
  shippingSettingsService,
} from '../modules/fulfilment/shippingSettings.service';
import {
  CANCELLATION_WINDOW_SETTING,
  paymentSettingsService,
} from '../modules/payments/paymentSettings.service';

import { settingService, type PublicSettings } from './setting.service';

/**
 * Public settings a service enforces with a default of its own while their row is missing or
 * cannot be read: served as that service reads them, never as the raw row (S9: what a client is
 * shown is what the API acts on). Each read is cached under the settings namespace, which every
 * settings write drops.
 */
const ENFORCED: readonly { key: string; group: string; read: () => Promise<JsonValue> }[] = [
  // BC-75 - the hours after placing in which a shopper may cancel a confirmed order online: the
  // window the cancel holds them to, so the storefront words a closed one with its number.
  {
    key: CANCELLATION_WINDOW_SETTING.key,
    group: CANCELLATION_WINDOW_SETTING.group,
    read: async () => (await paymentSettingsService.read()).cancellationWindowHours,
  },
  // BC-75 sibling (A-185) - the days after delivery a return may still be raised in.
  {
    key: RETURN_WINDOW_ROW.key,
    group: RETURN_WINDOW_ROW.group,
    read: () => shippingSettingsService.returnWindowDays(),
  },
];

/** `GET /settings/public` (R8, R9): every public setting as stored, the enforced ones as read. */
export const publicSettingsService = {
  async read(group?: string): Promise<PublicSettings> {
    const settings = await settingService.getPublicSettings(group);
    const due = ENFORCED.filter((entry) => group === undefined || group === entry.group);
    if (due.length === 0) return settings;

    const values = await Promise.all(due.map((entry) => entry.read()));
    // A copy: the stored map may be the cached object itself.
    return {
      ...settings,
      ...Object.fromEntries(due.map((entry, index) => [entry.key, values[index]!])),
    };
  },
};
