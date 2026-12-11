import {
  CANCELLATION_WINDOW_SETTING,
  paymentSettingsService,
} from '../modules/payments/paymentSettings.service';

import { settingService, type PublicSettings } from './setting.service';

/**
 * `GET /settings/public` (R8, R9): every public setting as it is stored, and the ones a service
 * enforces as that service reads them (S9: what a client is shown is what the API acts on).
 *
 * BC-75 - `order.cancellation_window_hours`, the hours after placing in which a shopper may cancel
 * a confirmed order online, is the window the cancel holds them to (`paymentSettingsService`: the
 * admin's value, or its default while the row is missing or unreadable), never the raw row, so the
 * storefront words a closed window with the number the cancel used. Both reads are cached under
 * the settings namespace, which every settings write drops.
 */
export const publicSettingsService = {
  async read(group?: string): Promise<PublicSettings> {
    const settings = await settingService.getPublicSettings(group);
    if (group !== undefined && group !== CANCELLATION_WINDOW_SETTING.group) return settings;

    const { cancellationWindowHours } = await paymentSettingsService.read();
    // A copy: the stored map may be the cached object itself.
    return { ...settings, [CANCELLATION_WINDOW_SETTING.key]: cancellationWindowHours };
  },
};
