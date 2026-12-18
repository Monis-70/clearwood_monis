import type { AuditAction, AuditSeverity } from '@shared/enums';
import type { JsonValue } from '@shared/types/api';

import { cache } from '../container';
import { outbox, runInTransaction, type OutboxEventInput, type OutboxTx } from '../events/outbox';
import { auditService, type StatusActor } from '../modules/auth/audit.service';
import {
  settingRepository,
  type SettingRow,
  type StoredSetting,
} from '../repositories/setting.repository';
import { jsonColumn } from '../utils/jsonColumn';
import { retryOnceOnWriteConflict } from '../utils/prismaErrors';

export type PublicSettings = Record<string, JsonValue>;
export type { SettingRow };

/**
 * A-128 - the audit row a staff settings save commits with: who, which settings screen (as the
 * row's entity and id, and its name), and the values before and after, read as the screen shows
 * them: typed (a number, a flag, a list) and under the screen's own field names (`fields`, from
 * the stored key; a key not in it keeps its own name).
 */
export interface SettingsAudit {
  actor: StatusActor;
  entity: string;
  entityId: string;
  entityLabel: string;
  /** The stored key -> the field the settings screen calls it (`catalog.show_out_of_stock` ...). */
  fields?: Readonly<Record<string, string>>;
  /** SETTING_CHANGED unless said. */
  action?: AuditAction;
  /** NOTICE unless said. */
  severity?: AuditSeverity;
  meta?: Record<string, unknown>;
}

const CACHE_PREFIX = 'settings:';
const TTL_SECONDS = 60;

/**
 * A-185 - retired public keys, answered as copies of the CMS contact keys until Phase 8 removes
 * them. The storefront read them as a fallback, so an emptied CMS key brought the env's value
 * back; as copies they say exactly what the CMS key says, empty included. New installs never store
 * them, and the rows older installs keep are no longer read.
 */
export const DEPRECATED_SETTING_ALIASES: Readonly<Record<string, string>> = {
  'site.phone': 'site.contact_phone',
  'site.whatsapp': 'site.whatsapp_number',
  'site.email': 'site.support_email',
};

/** The group the retired keys were stored in, for `GET /settings/public?group=site`. */
const DEPRECATED_ALIAS_GROUP = 'site';

const jsonSetting = jsonColumn<JsonValue>(undefined, 'AppSetting.value');

/** D3 — `value` is a String column; `valueType` tells us how to hand it to the client. */
function decode(setting: StoredSetting): JsonValue {
  switch (setting.valueType) {
    case 'number': {
      const parsed = Number(setting.value);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    case 'boolean':
      return setting.value === 'true' || setting.value === '1';
    case 'json':
      return jsonSetting.parse(setting.value, null);
    case 'string':
    default:
      return setting.value;
  }
}

export const settingService = {
  /** Flat `{ "site.name": "ClearWood Furnitures", ... }` map of every public setting. */
  async getPublicSettings(group?: string): Promise<PublicSettings> {
    const key = `${CACHE_PREFIX}public:${group ?? 'all'}`;

    return cache.wrap(key, TTL_SECONDS, async () => {
      const rows = await settingRepository.findPublic(group);
      const settings = rows.reduce<PublicSettings>((accumulator, row) => {
        accumulator[row.key] = decode(row);
        return accumulator;
      }, {});

      if (group === undefined || group === DEPRECATED_ALIAS_GROUP) {
        const sources = group
          ? await settingRepository.findByKeys(Object.values(DEPRECATED_SETTING_ALIASES))
          : rows;
        const byKey = new Map(sources.filter((row) => row.isPublic).map((row) => [row.key, row]));

        for (const [alias, source] of Object.entries(DEPRECATED_SETTING_ALIASES)) {
          const row = byKey.get(source);
          if (row) settings[alias] = decode(row);
        }
      }

      return settings;
    });
  },

  /** One setting, decoded. Returns null when the key has never been seeded or set. */
  async getValue(key: string): Promise<JsonValue | null> {
    const cacheKey = `${CACHE_PREFIX}one:${key}`;

    return cache.wrap(cacheKey, TTL_SECONDS, async () => {
      const row = await settingRepository.findByKey(key);
      return row ? decode(row) : null;
    });
  },

  /** Every setting in a group, decoded. Used by the CMS content-settings screen. */
  async getGroup(group: string): Promise<PublicSettings> {
    const rows = await settingRepository.findByGroup(group);

    return rows.reduce<PublicSettings>((accumulator, row) => {
      accumulator[row.key] = decode(row);
      return accumulator;
    }, {});
  },

  /** These settings, decoded; a key that is not set is absent. */
  async getKeys(keys: readonly string[]): Promise<PublicSettings> {
    const rows = await settingRepository.findByKeys(keys);

    return rows.reduce<PublicSettings>((accumulator, row) => {
      accumulator[row.key] = decode(row);
      return accumulator;
    }, {});
  },

  /** Called by admin writes from Prompt 5 so the storefront picks changes up immediately (R9). */
  async invalidate(): Promise<void> {
    await cache.delByPrefix(CACHE_PREFIX);
  },

  /**
   * A-146 - every AppSetting write goes through here. The rows and the outbox row that drops the
   * settings caches and tells the storefront (`settings.changed`) commit together, so no process
   * can keep serving, nor the storefront keep showing, a value the write replaced: a crash right
   * after the commit leaves the row to the worker's drain. This process also drops its own cache
   * at once, so the next read here already sees the write.
   *
   * `aggregate` names the settings screen that wrote them ('pricing', 'payment', ...), as staff
   * are shown it if the delivery dies. `remove`: optional settings cleared (their rows deleted).
   * `follow`: further work the change calls for (F5), committed with it as outbox rows too.
   *
   * A-338 - two first saves of a key with no row each lock its gap (`lockValues`), then both
   * insert into it: MySQL's deadlock. Its victim was rolled back whole, so it runs once more
   * (`retryOnceOnWriteConflict`, as the job form since A-294) and updates the row the other wrote.
   */
  async write(
    aggregate: string,
    rows: readonly SettingRow[],
    remove: readonly string[] = [],
    follow: readonly OutboxEventInput[] = [],
    audit?: SettingsAudit,
  ): Promise<void> {
    if (rows.length === 0 && remove.length === 0) return;
    await retryOnceOnWriteConflict(() =>
      runInTransaction((tx) => this.writeIn(tx, aggregate, rows, remove, follow, audit)),
    );
    await this.invalidate();
  },

  /**
   * The same write inside the caller's transaction, for a save that writes other rows with its
   * settings (A-185: the shipping settings' default courier and pickup point). The caller drops
   * this process's cache once it has committed (`invalidate`), and runs its transaction once more
   * when it is a deadlock's victim (A-338, `retryOnceOnWriteConflict`). `audit` (A-128): the staff
   * change's audit row, written here with the stored values before and after, read under the
   * rows' locks.
   */
  async writeIn(
    tx: OutboxTx,
    aggregate: string,
    rows: readonly SettingRow[],
    remove: readonly string[] = [],
    follow: readonly OutboxEventInput[] = [],
    audit?: SettingsAudit,
  ): Promise<void> {
    if (rows.length === 0 && remove.length === 0) return;
    const keys = [...new Set([...rows.map((row) => row.key), ...remove])];

    const before = audit ? await settingRepository.lockValues(keys, tx) : null;
    await settingRepository.upsertMany(rows, tx);
    await settingRepository.removeMany(remove, tx);
    if (audit && before) {
      // A row that exists keeps its type (upsertMany writes only its value).
      const written = new Map(
        rows.map((row) => [
          row.key,
          { value: row.value, valueType: before.get(row.key)?.valueType ?? row.valueType },
        ]),
      );
      const shown = (values: ReadonlyMap<string, StoredSetting>) =>
        Object.fromEntries(
          keys.map((key) => {
            const stored = values.get(key);
            return [audit.fields?.[key] ?? key, stored ? decode(stored) : null];
          }),
        );
      await auditService.recordActionIn(tx, {
        action: audit.action ?? 'SETTING_CHANGED',
        entity: audit.entity,
        entityId: audit.entityId,
        entityLabel: audit.entityLabel,
        severity: audit.severity ?? 'NOTICE',
        actor: audit.actor,
        changes: auditService.diff(shown(before), shown(written)),
        meta: { keys, ...audit.meta },
      });
    }
    await outbox.enqueue(
      tx,
      {
        topic: 'settings.changed',
        aggregateType: 'AppSetting',
        aggregateId: aggregate,
        payload: { keys },
      },
      ...follow,
    );
  },
};
