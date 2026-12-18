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

/** A-128 - what the shipping settings screen holds, as its audit row compares it. */
export interface ShippingSettingsSnapshot {
  defaultProviderCode: string | null;
  defaultPickupLocationCode: string | null;
  returnWindowDays: number | null;
}

export const shippingSettingsRepository = {
  /** A-128 - the saved defaults and return window, as the caller's transaction sees them. */
  async valuesIn(
    tx: Prisma.TransactionClient,
    windowKey: string,
  ): Promise<ShippingSettingsSnapshot> {
    const [provider, pickup, window] = await Promise.all([
      tx.shippingProvider.findFirst({ where: { isDefault: true }, select: { code: true } }),
      tx.pickupLocation.findFirst({ where: { isDefault: true }, select: { code: true } }),
      tx.appSetting.findUnique({ where: { key: windowKey }, select: { value: true } }),
    ]);
    const days = window ? Number(window.value) : Number.NaN;
    return {
      defaultProviderCode: provider?.code ?? null,
      defaultPickupLocationCode: pickup?.code ?? null,
      returnWindowDays: Number.isFinite(days) ? days : null,
    };
  },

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
