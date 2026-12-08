import { prisma } from '../../src/config/prisma';
import { catalogCacheService } from '../../src/modules/catalog-admin/catalogCache.service';
import { pagePublicationService } from '../../src/modules/cms/pagePublication.service';

/**
 * D3 (A-052): the storefront renders a page's LIVE revision, never its rows. A test that changes
 * a page's rows directly (a block it adds, a field it sets) makes them live here, the way the
 * post-deploy snapshot takes a page's rows: no publish gate, so a test may still put an
 * unreachable product or an empty block in front of the renderer on purpose.
 */
export async function goLive(slug: string): Promise<void> {
  const page = await prisma.page.findFirstOrThrow({ where: { slug, deletedAt: null } });
  await prisma.page.update({
    where: { id: page.id },
    data: { status: 'PUBLISHED', publishedRevisionId: null },
  });
  await pagePublicationService.settleLegacyPage(page.id);
  await catalogCacheService.invalidateCmsPages();
}
