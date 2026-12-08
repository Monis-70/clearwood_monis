import { prisma } from '../config/prisma';

/**
 * A-185 - the shipping settings live in three tables: the default courier and the default pickup
 * point are flags on their own rows (exactly one of each), the return window is an AppSetting. A
 * save writes them together or not at all.
 */

export interface ShippingSettingsChange {
  defaultProviderId?: string;
  defaultPickupLocationId?: string;
  /** Only `value` changes on a row that exists: its group, type and visibility are the seed's. */
  setting?: { key: string; value: string; group: string; valueType: string; isPublic: boolean };
}

export const shippingSettingsRepository = {
  async save(change: ShippingSettingsChange): Promise<void> {
    await prisma.$transaction(async (tx) => {
      if (change.defaultProviderId) {
        await tx.shippingProvider.updateMany({
          where: { isDefault: true, id: { not: change.defaultProviderId } },
          data: { isDefault: false, version: { increment: 1 } },
        });
        await tx.shippingProvider.update({
          where: { id: change.defaultProviderId },
          data: { isDefault: true, version: { increment: 1 } },
        });
      }

      if (change.defaultPickupLocationId) {
        await tx.pickupLocation.updateMany({
          where: { isDefault: true, id: { not: change.defaultPickupLocationId } },
          data: { isDefault: false, version: { increment: 1 } },
        });
        await tx.pickupLocation.update({
          where: { id: change.defaultPickupLocationId },
          data: { isDefault: true, version: { increment: 1 } },
        });
      }

      if (change.setting) {
        await tx.appSetting.upsert({
          where: { key: change.setting.key },
          update: { value: change.setting.value },
          create: change.setting,
        });
      }
    });
  },
};
