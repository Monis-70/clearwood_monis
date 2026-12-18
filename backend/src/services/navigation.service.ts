import { PUBLIC_IMAGE_RENDITIONS } from '@shared/constants';
import type { NavigationItemType, NavigationMenuKey } from '@shared/enums';
import type { NavigationMenuDto, NavigationNode } from '@shared/types/catalog';

import { cache } from '../container';
import { publicImageService, type PublicImages } from '../modules/media/publicImage.service';
import {
  navigationRepository,
  type NavigationItemRow,
} from '../repositories/navigation.repository';
import { pageRepository } from '../repositories/page.repository';
import { isCollectionLive } from '../repositories/storefront.repository';
import { AppError } from '../utils/AppError';

import { categoryService } from './category.service';

const NAV_CACHE_PREFIX = 'nav:';
const TTL_SECONDS = 300;

/**
 * Destinations are derived, never stored twice — a renamed category slug cannot desync the menu.
 * A category lives at the root (`/{slug}`), the same address as its sitemap entry, its canonical
 * and the resolver (BC-4); `/c/{slug}` cost every menu click a redirect.
 */
function resolveUrl(row: NavigationItemRow): string | null {
  switch (row.type as NavigationItemType) {
    case 'CATEGORY':
      return row.category ? `/${row.category.slug}` : null;
    case 'COLLECTION':
      return row.collection ? `/collections/${row.collection.slug}` : null;
    case 'LEAD_FORM':
      return null;
    case 'URL':
    case 'PAGE':
    default:
      return row.url;
  }
}

function toNode(row: NavigationItemRow, images: PublicImages): NavigationNode {
  return {
    id: row.id,
    label: row.label,
    type: row.type as NavigationItemType,
    position: row.position,
    isHighlighted: row.isHighlighted,
    badgeText: row.badgeText,
    badgeColor: row.badgeColor,
    url: resolveUrl(row),
    categorySlug: row.category?.slug ?? null,
    collectionSlug: row.collection?.slug ?? null,
    leadFormKey: row.leadFormKey,
    iconMediaId: row.iconMediaId,
    icon: images.get(row.iconMediaId, PUBLIC_IMAGE_RENDITIONS.icon),
    menuColumn: row.menuColumn,
    openInNewTab: row.openInNewTab,
    children: [],
  };
}

function nest(rows: NavigationItemRow[], images: PublicImages): NavigationNode[] {
  const nodes = new Map<string, NavigationNode>();
  for (const row of rows) nodes.set(row.id, toNode(row, images));

  const roots: NavigationNode[] = [];
  for (const row of rows) {
    const node = nodes.get(row.id)!;
    const parent = row.parentId ? nodes.get(row.parentId) : undefined;
    if (parent) parent.children.push(node);
    // The parent was hidden: its children go with it rather than surfacing at the top level.
    else if (row.parentId === null) roots.push(node);
  }

  const sort = (list: NavigationNode[]): NavigationNode[] => {
    list.sort((a, b) => a.position - b.position || a.label.localeCompare(b.label));
    for (const node of list) sort(node.children);
    return list;
  };

  return sort(roots);
}

export const navigationService = {
  /** R9 — the mega-menu, footer and top bar are data. Nothing in React may hardcode an entry. */
  async getMenu(key: NavigationMenuKey): Promise<NavigationMenuDto> {
    return cache.wrap(`${NAV_CACHE_PREFIX}${key}`, TTL_SECONDS, async () => {
      const menu = await navigationRepository.findMenu(key);
      if (!menu) throw AppError.notFound(`Navigation menu "${key}" not found`, { key });

      const rows = await navigationRepository.findItems(menu.id);
      const liveCategories = await categoryService.liveIds();
      const now = new Date();
      // Class 1 (the Part G sweep): a PAGE link is stored as the URL its page was live at.
      const pageSlugOf = (row: NavigationItemRow) =>
        row.url?.startsWith('/') ? row.url.slice(1) : null;
      const closedPages = await pageRepository.closedSlugs(
        rows
          .filter((row) => row.type === 'PAGE')
          .map(pageSlugOf)
          .filter((slug): slug is string => slug !== null),
        now,
      );

      // A link to a category, collection or page the shopper cannot open is not shown at all.
      const visible = rows.filter((row) => {
        if (row.type === 'CATEGORY') {
          return row.categoryId !== null && liveCategories.has(row.categoryId);
        }
        if (row.type === 'COLLECTION') {
          return row.collection !== null && isCollectionLive(row.collection, now);
        }
        if (row.type === 'PAGE') {
          const slug = pageSlugOf(row);
          return slug === null || !closedPages.has(slug);
        }
        return true;
      });

      const images = await publicImageService.load([
        { ids: visible.map((row) => row.iconMediaId), labels: PUBLIC_IMAGE_RENDITIONS.icon },
      ]);

      return { key: menu.key as NavigationMenuKey, name: menu.name, items: nest(visible, images) };
    });
  },
};
