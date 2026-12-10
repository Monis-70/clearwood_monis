import type { ShippingMethod } from '@shared/enums';
import type { PricingShippingRate, ServiceabilityResult } from '@shared/types/pricing';

import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { cache } from '../../container';
import { notDeleted } from '../../repositories/helpers';
import { shippingPincodeRangeRepository } from '../../repositories/shippingPincodeRange.repository';
import { PRICING_CACHE_PREFIXES } from '../catalog-admin/catalogCache.service';

/**
 * Shipping zones, serviceability and rate selection.
 *
 * Zone resolution precedence is fixed: an exact pincode row beats a range, a range beats the
 * default zone. The default zone is the active zone with the HIGHEST `priority` number (the seeded
 * REST_OF_INDIA, 100, above METRO's 10), the oldest of equal ones: a zone added later with the same
 * number (100 is also a new zone's default) never takes over the pincodes nobody else covers.
 * Nothing else resolves a zone. Of overlapping ranges the narrowest wins, then the newest (A-152).
 *
 * Zones and rates are cached under `price:ship:`, which every zone, rate and pincode write drops
 * (pricingAdmin.service -> invalidatePricing). They carry no time window, so nothing else can
 * make a cached answer wrong.
 *
 * Address book and cart integration belong to Prompt 8 — this service only exposes the methods.
 */

export interface ZoneMatch {
  zoneId: string;
  zoneCode: string;
  zoneName: string;
  matchedBy: 'PINCODE' | 'RANGE' | 'DEFAULT';
  stateCode: string | null;
  state: string | null;
  city: string | null;
  isServiceable: boolean;
  codAvailable: boolean;
  etaMinDays: number | null;
  etaMaxDays: number | null;
}

async function loadZone(pincode: string | null): Promise<ZoneMatch | null> {
  if (pincode) {
    const exact = await prisma.shippingPincode.findUnique({
      where: { pincode },
      include: { zone: true },
    });

    if (exact && !exact.zone.deletedAt && exact.zone.isActive) {
      return {
        zoneId: exact.zoneId,
        zoneCode: exact.zone.code,
        zoneName: exact.zone.name,
        matchedBy: 'PINCODE',
        stateCode: exact.stateCode,
        state: exact.state,
        city: exact.city,
        isServiceable: exact.isServiceable,
        codAvailable: exact.codAvailable,
        etaMinDays: exact.etaMinDays,
        etaMaxDays: exact.etaMaxDays,
      };
    }

    // A-152: overlapping ranges resolve the same way every time - the narrowest, then the newest.
    const [range] = await shippingPincodeRangeRepository.covering(pincode);
    if (range) {
      return {
        zoneId: range.zoneId,
        zoneCode: range.zone.code,
        zoneName: range.zone.name,
        matchedBy: 'RANGE',
        stateCode: range.stateCode,
        state: null,
        city: null,
        isServiceable: true,
        codAvailable: false,
        etaMinDays: null,
        etaMaxDays: null,
      };
    }
  }

  // The default zone: the active one with the highest `priority` number, the oldest of equal ones.
  const fallback = await prisma.shippingZone.findFirst({
    where: { isActive: true, ...notDeleted },
    orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
  });
  if (!fallback) return null;

  return {
    zoneId: fallback.id,
    zoneCode: fallback.code,
    zoneName: fallback.name,
    matchedBy: 'DEFAULT',
    stateCode: null,
    state: null,
    city: null,
    isServiceable: true,
    codAvailable: false,
    etaMinDays: null,
    etaMaxDays: null,
  };
}

async function loadRates(zoneId: string): Promise<PricingShippingRate[]> {
  const rows = await prisma.shippingRate.findMany({
    where: { zoneId, isActive: true, ...notDeleted },
    include: { zone: { select: { code: true } } },
    orderBy: [{ priority: 'asc' }, { basePaise: 'asc' }],
  });

  return rows.map((row) => ({
    id: row.id,
    zoneId: row.zoneId,
    zoneCode: row.zone.code,
    method: row.method as ShippingMethod,
    name: row.name,
    conditionType: row.conditionType,
    minValue: row.minValue,
    maxValue: row.maxValue,
    basePaise: row.basePaise,
    perUnitPaise: row.perUnitPaise,
    freeAbovePaise: row.freeAbovePaise,
    etaMinDays: row.etaMinDays,
    etaMaxDays: row.etaMaxDays,
    priority: row.priority,
  }));
}

export const shippingService = {
  async resolveZone(pincode: string | null): Promise<ZoneMatch | null> {
    return cache.wrap(
      `${PRICING_CACHE_PREFIXES.shipping}zone:${pincode ?? ''}`,
      env.PRICING_CACHE_TTL_SECONDS,
      () => loadZone(pincode),
    );
  },

  async serviceability(pincode: string): Promise<ServiceabilityResult> {
    const zone = await this.resolveZone(pincode);

    if (!zone) {
      return {
        pincode,
        isServiceable: false,
        codAvailable: false,
        zoneCode: null,
        zoneName: null,
        city: null,
        state: null,
        stateCode: null,
        etaMinDays: null,
        etaMaxDays: null,
        matchedBy: 'NONE',
      };
    }

    // A zone with no rates cannot actually ship anything.
    const rates = await this.ratesForZone(zone.zoneId);
    const fastest = rates
      .filter((rate) => rate.etaMinDays !== null)
      .sort((a, b) => (a.etaMinDays ?? 99) - (b.etaMinDays ?? 99))[0];

    return {
      pincode,
      isServiceable: zone.isServiceable && rates.length > 0,
      codAvailable: zone.codAvailable,
      zoneCode: zone.zoneCode,
      zoneName: zone.zoneName,
      city: zone.city,
      state: zone.state,
      stateCode: zone.stateCode,
      etaMinDays: zone.etaMinDays ?? fastest?.etaMinDays ?? null,
      etaMaxDays: zone.etaMaxDays ?? fastest?.etaMaxDays ?? null,
      matchedBy: zone.matchedBy,
    };
  },

  async ratesForZone(zoneId: string): Promise<PricingShippingRate[]> {
    return cache.wrap(
      `${PRICING_CACHE_PREFIXES.shipping}rates:${zoneId}`,
      env.PRICING_CACHE_TTL_SECONDS,
      () => loadRates(zoneId),
    );
  },
};
