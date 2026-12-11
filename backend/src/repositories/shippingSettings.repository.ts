import type { Prisma } from '@prisma/client';

/**
 * A-185 - the shipping settings live in three tables: the default courier and the default pickup
 * point are flags on their own rows (exactly one of each), the return window is an AppSetting. A
 * save writes them together or not at all: this writes the two flags in the caller's transaction,
 * and the window goes through `settingService.writeIn` in the same one (A-146: every AppSetting
 * write tells the storefront).
 */

export interface ShippingDefaultsChange {
  defaultProviderId?: string;
  defaultPickupLocationId?: string;
}

export const shippingSettingsRepository = {
  async saveDefaults(change: ShippingDefaultsChange, tx: Prisma.TransactionClient): Promise<void> {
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
  },
};
