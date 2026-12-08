import { isProduction } from '../../src/config/env';

import { log, prisma } from './context';

/**
 * Shipping providers and the warehouse we ship from.
 *
 * `MANUAL` is the default on purpose: it is the only fully verified path, and a furniture business
 * genuinely starts by putting a sofa on its own truck. `MOCK` exists so the demo fulfilment below
 * can exercise a courier API end to end without an account anywhere. It moves no parcel, so a
 * production install gets it switched off (A-089) - and the provider gateway refuses it there
 * whatever its row says.
 *
 * Shiprocket is seeded DISABLED with no credentials. Its client has never spoken to Shiprocket, so
 * a seeded-live provider would be an invitation to ship real orders through unverified code.
 */

const PROVIDERS = [
  {
    code: 'MANUAL',
    name: 'Own truck / local transporter',
    driver: 'manual',
    isActive: true,
    isDefault: true,
    notes: 'Admin-driven fulfilment. No courier API; AWBs are recorded by hand.',
  },
  {
    code: 'MOCK',
    name: 'Mock courier network (demo)',
    driver: 'mock',
    isActive: !isProduction,
    isDefault: false,
    notes: 'A complete offline courier simulator. Never contacts a network.',
  },
  {
    code: 'SHIPROCKET',
    name: 'Shiprocket (UNVERIFIED)',
    driver: 'shiprocket',
    isActive: false,
    isDefault: false,
    notes:
      'UNVERIFIED: endpoint paths have never been validated against a live account. See the ' +
      'Prompt 17 go-live checklist before enabling.',
  },
];

const PICKUP = {
  code: 'MAIN',
  name: 'ClearWood Works, Mumbai',
  contactName: 'Dispatch Desk',
  phone: '919810000010',
  email: 'dispatch@clearwood.local',
  line1: 'Plot 14, Kalamboli Furniture Estate',
  line2: 'Panvel',
  city: 'Navi Mumbai',
  state: 'Maharashtra',
  stateCode: 'MH',
  pincode: '410218',
  country: 'IN',
  isActive: true,
  isDefault: true,
};

export async function seedShippingProviders(): Promise<void> {
  // CREATE-ONLY (A-008): a provider's name, notes and switch, and the pickup address couriers are
  // sent to, belong to the admin once they exist.
  for (const provider of PROVIDERS) {
    await prisma.shippingProvider.upsert({
      where: { code: provider.code },
      create: provider,
      update: {},
    });
  }

  await prisma.pickupLocation.upsert({
    where: { code: PICKUP.code },
    create: PICKUP,
    update: {},
  });

  log('shipping-providers', `${PROVIDERS.length} providers, 1 pickup location`);
}
