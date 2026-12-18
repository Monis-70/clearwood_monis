import type { CatalogSettingsUpdateInput } from '@shared/schemas/catalogAdmin';
import type { AdminCatalogSettingsDto } from '@shared/types/catalogAdmin';

import { settingService } from '../../services/setting.service';
import { AppError } from '../../utils/AppError';
import { SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { settingsService } from '../storefront/storefrontSettings.service';

import { catalogCacheService } from './catalogCache.service';

/**
 * R8 - the catalog's storefront settings, edited by an admin instead of a developer: page sizes,
 * the out-of-stock policy, the new-arrival window and the words on each card badge. Stored as
 * AppSetting rows (group `catalog`) and read back through storefrontSettings.service, the one
 * reader the listing, cards and product page share.
 */

const KEYS = {
  defaultPageSize: { key: 'catalog.default_page_size', valueType: 'number', isPublic: true },
  maxPageSize: { key: 'catalog.max_page_size', valueType: 'number', isPublic: false },
  showOutOfStock: { key: 'catalog.show_out_of_stock', valueType: 'boolean', isPublic: true },
  newArrivalDays: { key: 'catalog.new_arrival_days', valueType: 'number', isPublic: true },
  badges: { key: 'catalog.badges', valueType: 'json', isPublic: false },
} as const;

/** A-128: the audit row names each setting as this screen does (`showOutOfStock` ...). */
const FIELDS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(KEYS).map(([field, { key }]) => [key, field]),
);

async function current(): Promise<AdminCatalogSettingsDto> {
  // Read past the cache: the admin must see what is stored, not what a worker still holds.
  const settings = await settingsService.load();
  return {
    defaultPageSize: settings.defaultPageSize,
    maxPageSize: settings.maxPageSize,
    showOutOfStock: settings.showOutOfStock,
    newArrivalDays: settings.newArrivalDays,
    badges: settings.badges,
  };
}

export const catalogSettingsService = {
  get: current,

  /** A-128: the change commits with its audit row (the stored values before and after). */
  async update(
    input: CatalogSettingsUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<AdminCatalogSettingsDto> {
    const before = await current();

    const next = {
      defaultPageSize: input.defaultPageSize ?? before.defaultPageSize,
      maxPageSize: input.maxPageSize ?? before.maxPageSize,
    };
    if (next.defaultPageSize > next.maxPageSize) {
      // The schema refuses both at once; here one of them meets the stored other.
      throw AppError.validation('defaultPageSize cannot exceed maxPageSize', {
        ...next,
        field: input.defaultPageSize === undefined ? 'maxPageSize' : 'defaultPageSize',
      });
    }

    const writes: [keyof typeof KEYS, string][] = [];
    if (input.defaultPageSize !== undefined) {
      writes.push(['defaultPageSize', String(input.defaultPageSize)]);
    }
    if (input.maxPageSize !== undefined) writes.push(['maxPageSize', String(input.maxPageSize)]);
    if (input.showOutOfStock !== undefined) {
      writes.push(['showOutOfStock', String(input.showOutOfStock)]);
    }
    if (input.newArrivalDays !== undefined) {
      writes.push(['newArrivalDays', String(input.newArrivalDays)]);
    }
    if (input.badges !== undefined) {
      // Merged per code: sending one badge does not switch the others off; null does.
      const merged: Record<string, { label: string; color: string | null }> = { ...before.badges };
      for (const [code, style] of Object.entries(input.badges)) {
        if (style === undefined) continue;
        if (style === null) delete merged[code];
        else merged[code] = style;
      }
      writes.push(['badges', JSON.stringify(merged)]);
    }

    // A-146: together, with the outbox row that drops the public settings and tells the storefront.
    // F5: a moved new-arrival window changes what "new" means for every product, so rule
    // categories' counts and automatic collections follow - committed here as outbox work and
    // done after the answer (the counts at once, the collections by the evaluate-all job).
    const arrivalsMoved =
      input.newArrivalDays !== undefined && input.newArrivalDays !== before.newArrivalDays;
    await settingService.write(
      'catalog',
      writes.map(([field, value]) => {
        const { key, valueType, isPublic } = KEYS[field];
        return { key, value, valueType, group: 'catalog', isPublic };
      }),
      [],
      arrivalsMoved
        ? [
            {
              topic: 'catalog.new-arrivals.changed',
              aggregateType: 'AppSetting',
              aggregateId: 'catalog',
              payload: { newArrivalDays: input.newArrivalDays! },
            },
          ]
        : [],
      {
        actor,
        entity: 'AppSetting',
        entityId: 'catalog',
        entityLabel: 'Catalog settings',
        fields: FIELDS,
      },
    );
    await catalogCacheService.invalidateStorefrontSettings();
    // Badges and the new-arrival window are judged on every card, CMS blocks included.
    await catalogCacheService.invalidateCategoryMerchandising();

    return current();
  },
};
