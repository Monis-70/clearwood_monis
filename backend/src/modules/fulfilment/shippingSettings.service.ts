import { env } from '../../config/env';
import { cache } from '../../container';
import { settingRepository } from '../../repositories/setting.repository';

/**
 * A-185 - the shipping settings, read where they act.
 *
 * `fulfilment.return_window_days` is the window a customer may return goods in: the storefront
 * shows it and the returns service enforces it, so both read the one row. RETURN_WINDOW_DAYS only
 * gives the seed its first value on a new install (and stands in while the row is missing).
 *
 * Cached under the settings namespace, so any settings write (`settingService.invalidate`) drops it
 * at once; with the memory cache another process may serve the old value for `TTL_SECONDS`.
 */

export const RETURN_WINDOW_SETTING = 'fulfilment.return_window_days';

const CACHE_KEY = 'settings:shipping:v1';
const TTL_SECONDS = 30;

/** The schema's own bound (`shippingSettingsSchema.returnWindowDays`). */
const MAX_RETURN_WINDOW_DAYS = 365;

interface ShippingSettingValues {
  returnWindowDays: number;
}

async function load(): Promise<ShippingSettingValues> {
  const row = await settingRepository.findByKey(RETURN_WINDOW_SETTING);
  const days = Number(row?.value);

  return {
    // A corrupt row must not open or shut every return: it reads as the install default.
    returnWindowDays:
      row && Number.isInteger(days) && days >= 0 && days <= MAX_RETURN_WINDOW_DAYS
        ? days
        : env.RETURN_WINDOW_DAYS,
  };
}

export const shippingSettingsService = {
  /** How many days after delivery a customer may still raise a return. */
  async returnWindowDays(): Promise<number> {
    return (await cache.wrap(CACHE_KEY, TTL_SECONDS, load)).returnWindowDays;
  },
};
