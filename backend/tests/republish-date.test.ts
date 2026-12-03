import { describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';
import { productAdminService } from '../src/modules/catalog-admin/product.admin.service';

/**
 * BC-23: republishing a product (after unpublish, or after trash and restore) must not move its
 * publication date to now, or it jumps to the top of "new arrivals".
 */

const DAY = 24 * 60 * 60 * 1000;

async function seedProductPublishedLongAgo(): Promise<{ id: string; publishedAt: Date }> {
  const product = await prisma.product.findFirstOrThrow({
    where: { status: 'ACTIVE', deletedAt: null, slug: 'kabir-3-seater-fabric-sofa' },
    select: { id: true },
  });
  const publishedAt = new Date(Date.now() - 400 * DAY);
  await prisma.product.update({ where: { id: product.id }, data: { publishedAt } });
  return { id: product.id, publishedAt };
}

describe('BC-23: a republished product keeps its publication date', () => {
  it('after unpublish then Publish now', async () => {
    const { id, publishedAt } = await seedProductPublishedLongAgo();

    await productAdminService.unpublish(id);
    const hidden = await prisma.product.findUniqueOrThrow({ where: { id } });
    expect(hidden.status).toBe('DRAFT');

    await productAdminService.publish(id);
    const back = await prisma.product.findUniqueOrThrow({ where: { id } });
    expect(back.status).toBe('ACTIVE');
    expect(back.publishedAt?.toISOString()).toBe(publishedAt.toISOString());
    expect(back.lastPublishedAt!.getTime()).toBeGreaterThan(publishedAt.getTime());
  });

  it('after trash, restore and Publish now', async () => {
    const { id, publishedAt } = await seedProductPublishedLongAgo();

    await productAdminService.softDelete(id);
    await productAdminService.restore(id);
    await productAdminService.publish(id);

    const back = await prisma.product.findUniqueOrThrow({ where: { id } });
    expect(back.status).toBe('ACTIVE');
    expect(back.publishedAt?.toISOString()).toBe(publishedAt.toISOString());
  });

  it('still schedules a future date, and unpublishing a scheduled product clears it', async () => {
    const { id } = await seedProductPublishedLongAgo();
    const later = new Date(Date.now() + 5 * DAY);

    await productAdminService.unpublish(id);
    await productAdminService.publish(id, { publishAt: later });
    expect((await prisma.product.findUniqueOrThrow({ where: { id } })).publishedAt?.getTime()).toBe(
      later.getTime(),
    );

    await productAdminService.unpublish(id);
    expect((await prisma.product.findUniqueOrThrow({ where: { id } })).publishedAt).toBeNull();

    await productAdminService.publish(id);
    const now = (await prisma.product.findUniqueOrThrow({ where: { id } })).publishedAt!;
    expect(Math.abs(now.getTime() - Date.now())).toBeLessThan(60_000);
  });
});
