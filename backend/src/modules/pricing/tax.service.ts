import type { PricingTaxClass } from '@shared/types/pricing';

import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { cache } from '../../container';
import { notDeleted } from '../../repositories/helpers';
import { PRICING_CACHE_PREFIXES } from '../catalog-admin/catalogCache.service';

/**
 * GST resolution.
 *
 * The maths itself is pure and lives in shared/money (`gstOnTaxable`, `gstFromInclusive`) so the
 * engine can use it without any I/O; this service is the database side - looking up tax classes.
 * The place of supply (seller state against the shipping state: CGST + SGST within a state, IGST
 * across states) is decided by the engine (`pricing.engine.ts`, `isIntraState`).
 */

export const taxService = {
  async findByCode(code: string): Promise<PricingTaxClass | null> {
    const row = await prisma.taxClass.findFirst({ where: { code, ...notDeleted } });
    return row ? toDto(row) : null;
  },

  /**
   * Products without a tax class fall back to the default one, then to a zero-rated stand-in.
   * Cached with the pricing settings: every tax-class write drops that prefix (invalidatePricing).
   */
  async defaultTaxClass(): Promise<PricingTaxClass> {
    return cache.wrap(
      `${PRICING_CACHE_PREFIXES.settings}tax-default`,
      env.PRICING_CACHE_TTL_SECONDS,
      async () => {
        const row =
          (await prisma.taxClass.findFirst({ where: { isDefault: true, ...notDeleted } })) ??
          (await prisma.taxClass.findFirst({ where: { isActive: true, ...notDeleted } }));

        return row ? toDto(row) : { id: 'none', code: 'GST_0', rateBp: 0, hsnCode: null };
      },
    );
  },
};

function toDto(row: {
  id: string;
  code: string;
  rateBp: number;
  hsnCode: string | null;
}): PricingTaxClass {
  return { id: row.id, code: row.code, rateBp: row.rateBp, hsnCode: row.hsnCode };
}
