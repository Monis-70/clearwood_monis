import type { ShippingProviderDriver } from '@shared/enums';
import type { ShippingSettingsInput } from '@shared/schemas/fulfilment';
import type { ShippingSettingsDto } from '@shared/types/fulfilment';

import { env } from '../../config/env';
import { cache } from '../../container';
import { runInTransaction } from '../../events/outbox';
import { settingRepository } from '../../repositories/setting.repository';
import {
  pickupLocationRepository,
  shippingProviderRepository,
} from '../../repositories/shipment.repository';
import { shippingSettingsRepository } from '../../repositories/shippingSettings.repository';
import { settingService } from '../../services/setting.service';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { AppError } from '../../utils/AppError';
import { retryOnceOnWriteConflict } from '../../utils/prismaErrors';

import { providerRefusal } from './providerGateway.service';

/**
 * A-185 - the shipping settings, read where they act.
 *
 * - The default courier and the default pickup point are the rows a shipment that names neither
 *   uses (`providerGateway.resolve(null)`, `pickupLocationRepository.findDefault()`).
 * - `fulfilment.return_window_days` is the window a customer may return goods in: the storefront
 *   shows it and the returns service enforces it, so both read the one row. RETURN_WINDOW_DAYS only
 *   gives the seed its first value on a new install (and stands in while the row is missing).
 *
 * The courier automation the seed also stores (`fulfilment.courier_strategy`,
 * `fulfilment.auto_ndr_policy`, `fulfilment.tracking_poll_minutes`) is Phase 10's, with Shiprocket:
 * nothing reads it before then, so nothing here offers it (the register in
 * tests/settings-register.test.ts names the AUDIT item that will).
 *
 * The window is cached under the settings namespace, so any settings write
 * (`settingService.invalidate`) drops it at once; with the memory cache another process may serve
 * the old value for `TTL_SECONDS`.
 */

export const RETURN_WINDOW_SETTING = 'fulfilment.return_window_days';

/** Group, type and visibility match the seed (33-fulfilment-settings.ts), for a row a PUT creates. */
export const RETURN_WINDOW_ROW = {
  key: RETURN_WINDOW_SETTING,
  group: 'fulfilment',
  valueType: 'number',
  isPublic: true,
} as const;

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

/** The courier a default may name: one that exists and can carry a parcel on this server. */
async function usableProvider(code: string): Promise<string> {
  const row = await shippingProviderRepository.findByCode(code);
  if (!row) {
    throw new AppError(422, 'SHIPPING_PROVIDER_UNKNOWN', `There is no courier ${code}`, {
      field: 'defaultProviderCode',
      provider: code,
    });
  }

  const refusal = providerRefusal(row);
  if (refusal) {
    throw new AppError(refusal.statusCode, refusal.code, refusal.message, {
      ...(refusal.details as Record<string, unknown> | null),
      field: 'defaultProviderCode',
      provider: row.code,
    });
  }

  return row.id;
}

/** The pickup point a default may name: one that exists and is in use. */
async function activePickupLocation(code: string): Promise<string> {
  const row = await pickupLocationRepository.findByCode(code);
  if (!row) {
    throw new AppError(422, 'PICKUP_LOCATION_UNKNOWN', `There is no pickup point ${code}`, {
      field: 'defaultPickupLocationCode',
      pickupLocation: code,
    });
  }

  if (!row.isActive) {
    throw new AppError(
      422,
      'PICKUP_LOCATION_INACTIVE',
      `Pickup point ${row.code} is switched off: switch it on before making it the default`,
      { field: 'defaultPickupLocationCode', pickupLocation: row.code },
    );
  }

  return row.id;
}

export const shippingSettingsService = {
  /** How many days after delivery a customer may still raise a return. */
  async returnWindowDays(): Promise<number> {
    return (await cache.wrap(CACHE_KEY, TTL_SECONDS, load)).returnWindowDays;
  },

  async read(): Promise<ShippingSettingsDto> {
    const [providers, pickupLocations, returnWindowDays] = await Promise.all([
      shippingProviderRepository.list(),
      pickupLocationRepository.list(true),
      this.returnWindowDays(),
    ]);
    const usable = providers.filter((row) => providerRefusal(row) === null);

    return {
      // A default this server refuses is no default: a shipment naming none would be refused.
      defaultProviderCode: usable.find((row) => row.isDefault)?.code ?? null,
      defaultPickupLocationCode: pickupLocations.find((row) => row.isDefault)?.code ?? null,
      returnWindowDays,
      options: {
        providers: usable.map((row) => ({
          code: row.code,
          name: row.name,
          driver: row.driver as ShippingProviderDriver,
        })),
        pickupLocations: pickupLocations.map((row) => ({
          code: row.code,
          name: row.name,
          city: row.city,
        })),
      },
    };
  },

  /** Every field is checked before anything is written; then all of them are written together. */
  /**
   * A-128: the save commits with its audit row, its values before and after as this screen shows
   * them, read in the save's transaction (saves queue on the window's row: `lockValues`). A-338:
   * two first saves of the window when it has no row deadlock on its gap; the victim runs once
   * more.
   */
  async update(
    input: ShippingSettingsInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<ShippingSettingsDto> {
    const defaultProviderId =
      input.defaultProviderCode === undefined
        ? undefined
        : await usableProvider(input.defaultProviderCode);
    const defaultPickupLocationId =
      input.defaultPickupLocationCode === undefined
        ? undefined
        : await activePickupLocation(input.defaultPickupLocationCode);

    await retryOnceOnWriteConflict(() =>
      runInTransaction(async (tx) => {
        await settingRepository.lockValues([RETURN_WINDOW_SETTING], tx);
        const before = await shippingSettingsRepository.valuesIn(tx, RETURN_WINDOW_SETTING);
        await shippingSettingsRepository.saveDefaults(
          { defaultProviderId, defaultPickupLocationId },
          tx,
        );
        if (input.returnWindowDays !== undefined) {
          await settingService.writeIn(tx, 'shipping', [
            { ...RETURN_WINDOW_ROW, value: String(input.returnWindowDays) },
          ]);
        }
        const after = await shippingSettingsRepository.valuesIn(tx, RETURN_WINDOW_SETTING);
        await auditService.recordActionIn(tx, {
          action: 'SETTING_CHANGED',
          entity: 'ShippingSettings',
          entityId: 'shipping',
          entityLabel: 'Shipping settings',
          severity: 'NOTICE',
          actor,
          changes: auditService.diff({ ...before }, { ...after }),
        });
      }),
    );

    // The whole settings namespace: the window above and the public map the storefront reads.
    await settingService.invalidate();

    return this.read();
  },
};
