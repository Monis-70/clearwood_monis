import type { AppSetting, Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';

/** One AppSetting row as a write gives it: a row that exists keeps its group, type and visibility. */
export interface SettingRow {
  key: string;
  value: string;
  group: string;
  valueType: string;
  isPublic: boolean;
}

/** R1 — the only layer allowed to talk to Prisma. */
export const settingRepository = {
  findPublic(group?: string): Promise<AppSetting[]> {
    return prisma.appSetting.findMany({
      where: { isPublic: true, ...(group ? { group } : {}) },
      orderBy: { key: 'asc' },
    });
  },

  findByKey(key: string): Promise<AppSetting | null> {
    return prisma.appSetting.findUnique({ where: { key } });
  },

  findByGroup(group: string): Promise<AppSetting[]> {
    return prisma.appSetting.findMany({ where: { group }, orderBy: { key: 'asc' } });
  },

  findByKeys(keys: readonly string[]): Promise<AppSetting[]> {
    return prisma.appSetting.findMany({
      where: { key: { in: [...keys] } },
      orderBy: { key: 'asc' },
    });
  },

  /**
   * Writes several settings in the caller's transaction (`settingService.write`, A-146). Only
   * `value` changes on a row that exists: its group, type and visibility are the seed's (A-008).
   */
  async upsertMany(rows: readonly SettingRow[], tx: Prisma.TransactionClient): Promise<void> {
    for (const row of rows) {
      await tx.appSetting.upsert({
        where: { key: row.key },
        update: { value: row.value },
        create: row,
      });
    }
  },

  /** An optional setting (BC-35, BC-38) is absent while unset, so clearing it removes the row. */
  async removeMany(keys: readonly string[], tx: Prisma.TransactionClient): Promise<void> {
    if (keys.length === 0) return;
    await tx.appSetting.deleteMany({ where: { key: { in: [...keys] } } });
  },

  count(): Promise<number> {
    return prisma.appSetting.count();
  },
};
