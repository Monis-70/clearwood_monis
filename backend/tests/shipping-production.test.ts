import { afterAll, describe, expect, it, vi } from 'vitest';

import { prisma } from '../src/config/prisma';
import type * as envModule from '../src/config/env';
import { providerGateway } from '../src/modules/fulfilment/providerGateway.service';

import { prisma as seedPrisma } from '../prisma/seed/context';
import { seedShippingProviders } from '../prisma/seed/32-shipping-providers';

/**
 * A-089 (the LIVE part): the MOCK courier is never seeded active, and never usable, in production.
 *
 * `isProduction` is forced on for this file alone (`vi.mock` is hoisted above the imports), as in
 * auth-account-production.test.ts; everything else is the test environment, so no production
 * secret is needed and nothing outside this file is affected.
 */
vi.mock('../src/config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof envModule>()),
  isProduction: true,
}));

afterAll(async () => {
  await seedPrisma.$disconnect();
});

describe('the mock courier in production (A-089)', () => {
  it('is seeded inactive on a production install', async () => {
    // The template seeded MOCK outside production; set that row aside so the seed creates it anew.
    await prisma.shippingProvider.update({ where: { code: 'MOCK' }, data: { code: 'MOCK_DEV' } });

    try {
      await seedShippingProviders();

      const seeded = await prisma.shippingProvider.findUniqueOrThrow({ where: { code: 'MOCK' } });
      expect(seeded).toMatchObject({ driver: 'mock', isActive: false, isDefault: false });
      // G1: the seed ran in this environment and kept its verified default switched on.
      expect(
        await prisma.shippingProvider.findUniqueOrThrow({ where: { code: 'MANUAL' } }),
      ).toMatchObject({ driver: 'manual', isActive: true, isDefault: true });
    } finally {
      await prisma.shippingProvider.deleteMany({ where: { code: 'MOCK' } });
      await prisma.shippingProvider.update({ where: { code: 'MOCK_DEV' }, data: { code: 'MOCK' } });
    }
  });

  it('is refused at the provider gateway even when its row is active, or the default', async () => {
    const mock = await prisma.shippingProvider.findUniqueOrThrow({ where: { code: 'MOCK' } });
    expect(mock).toMatchObject({ driver: 'mock', isActive: true });
    providerGateway.invalidate();

    await expect(providerGateway.resolve('MOCK')).rejects.toMatchObject({
      statusCode: 422,
      code: 'SHIPPING_PROVIDER_DISABLED',
      details: { provider: 'MOCK' },
    });

    // As the default a shipment falls back to, it is refused the same way.
    await prisma.$transaction([
      prisma.shippingProvider.updateMany({ data: { isDefault: false } }),
      prisma.shippingProvider.update({ where: { code: 'MOCK' }, data: { isDefault: true } }),
    ]);
    try {
      await expect(providerGateway.resolve(null)).rejects.toMatchObject({
        statusCode: 422,
        code: 'SHIPPING_PROVIDER_DISABLED',
      });
    } finally {
      await prisma.$transaction([
        prisma.shippingProvider.updateMany({ data: { isDefault: false } }),
        prisma.shippingProvider.update({ where: { code: 'MANUAL' }, data: { isDefault: true } }),
      ]);
    }

    // G1: production still ships by hand.
    await expect(providerGateway.resolve('MANUAL')).resolves.toMatchObject({
      row: { code: 'MANUAL' },
    });
  });
});
