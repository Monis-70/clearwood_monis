import type { SeoMetaDto } from '@shared/types/cms';

import { env } from '../../config/env';
import { helpRepository } from '../../repositories/faq.repository';
import { pageRepository } from '../../repositories/page.repository';
import { prisma } from '../../config/prisma';
import { categoryRepository } from '../../repositories/category.repository';
import {
  isCollectionLive,
  isReachable,
  storefrontRepository,
} from '../../repositories/storefront.repository';
import { categoryService } from '../../services/category.service';
import { settingService } from '../../services/setting.service';

import { cmsCacheService } from './cmsCache.service';
import { pageLive } from './pageLive';

/**
 * sitemap.xml, robots.txt and the meta defaults Prompts 13 and 16 will consume.
 *
 * The rule the whole file turns on: **only what a search engine should actually index**. A sitemap
 * that lists drafts, `noIndex` pages or soft-deleted rows is worse than no sitemap — it teaches
 * the crawler that our URLs 404, and that reputation is slow to repair. BC-6: a URL is listed
 * exactly when the storefront would open it - reachable products (§45), effectively live
 * categories (§47) and collections inside their window - by the storefront's own predicates.
 */

export const SITEMAP_SECTIONS = ['products', 'categories', 'collections', 'pages', 'help'] as const;
export type SitemapSection = (typeof SITEMAP_SECTIONS)[number];

interface SitemapEntry {
  loc: string;
  lastmod: string;
  changefreq?: string;
  priority?: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function urlset(entries: SitemapEntry[]): string {
  const body = entries
    .map(
      (entry) =>
        `  <url>\n` +
        `    <loc>${escapeXml(entry.loc)}</loc>\n` +
        `    <lastmod>${entry.lastmod}</lastmod>\n` +
        (entry.changefreq ? `    <changefreq>${entry.changefreq}</changefreq>\n` : '') +
        (entry.priority ? `    <priority>${entry.priority}</priority>\n` : '') +
        `  </url>`,
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

function iso(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export const seoService = {
  baseUrl(): string {
    return env.SITEMAP_BASE_URL.replace(/\/+$/, '');
  },

  /** How many entries each section has, by the same predicates the sections list. */
  async sectionCounts(): Promise<Record<SitemapSection, number>> {
    const counts = await Promise.all(
      SITEMAP_SECTIONS.map(async (section) => [section, await this.entryCount(section)] as const),
    );
    return Object.fromEntries(counts) as Record<SitemapSection, number>;
  },

  /** Cached per section (five keys at most), and dropped with the sections themselves. */
  async entryCount(section: SitemapSection): Promise<number> {
    return cmsCacheService.wrap(cmsCacheService.sitemapCountKey(section), () =>
      this.countEntries(section, new Date()),
    );
  },

  async countEntries(section: SitemapSection, now: Date): Promise<number> {
    switch (section) {
      case 'products':
        return storefrontRepository.countReachable(now);
      case 'categories':
        return (await categoryService.liveIds()).size;
      case 'collections':
        return storefrontRepository.countLiveCollections(now);
      case 'pages':
        return pageRepository.countPublished(now);
      case 'help':
        return helpRepository.countPublished();
    }
  },

  /** A section always has page 1, even when it is empty, so the index never links a 404. */
  async lastPage(section: SitemapSection): Promise<number> {
    return Math.max(1, Math.ceil((await this.entryCount(section)) / env.SITEMAP_PAGE_SIZE));
  },

  /** The index, listing one child sitemap per section per page. */
  async index(): Promise<string> {
    const counts = await this.sectionCounts();
    const base = this.baseUrl();
    const now = iso(new Date());

    const children: string[] = [];

    for (const section of SITEMAP_SECTIONS) {
      const pages = Math.max(1, Math.ceil(counts[section] / env.SITEMAP_PAGE_SIZE));

      for (let page = 1; page <= pages; page += 1) {
        const suffix = page === 1 ? section : `${section}-${page}`;
        children.push(
          `  <sitemap>\n    <loc>${base}/sitemap-${suffix}.xml</loc>\n    <lastmod>${now}</lastmod>\n  </sitemap>`,
        );
      }
    }

    return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${children.join('\n')}\n</sitemapindex>\n`;
  },

  /**
   * What `/sitemap-{section}-{page}.xml` serves: `null` (a 404) for a page that does not exist.
   * Decided BEFORE anything is cached, so made-up page numbers cannot fill the cache (BC-6).
   */
  async servePage(section: SitemapSection, page: number): Promise<string | null> {
    if (!Number.isSafeInteger(page) || page < 1) return null;
    if (page > (await this.lastPage(section))) return null;
    return this.section(section, page);
  },

  async section(section: SitemapSection, page = 1): Promise<string> {
    return cmsCacheService.wrap(cmsCacheService.sitemapKey(section, page), () =>
      this.buildSection(section, page),
    );
  },

  async buildSection(section: SitemapSection, page: number): Promise<string> {
    const skip = (Math.max(1, page) - 1) * env.SITEMAP_PAGE_SIZE;
    const take = env.SITEMAP_PAGE_SIZE;
    const base = this.baseUrl();
    const now = new Date();

    let entries: SitemapEntry[] = [];

    switch (section) {
      case 'products': {
        const rows = await storefrontRepository.findReachableForSitemap(now, skip, take);

        entries = rows.map((row) => ({
          loc: `${base}/products/${row.slug}`,
          lastmod: iso(row.updatedAt),
          changefreq: 'weekly',
          priority: '0.8',
        }));
        break;
      }

      case 'categories': {
        const live = await categoryService.liveIds();
        const rows = await categoryRepository.findForSitemap([...live], skip, take);

        entries = rows.map((row) => ({
          loc: `${base}/${row.slug}`,
          lastmod: iso(row.updatedAt),
          changefreq: 'weekly',
          priority: '0.7',
        }));
        break;
      }

      case 'collections': {
        const rows = await storefrontRepository.findLiveCollectionsForSitemap(now, skip, take);

        entries = rows.map((row) => ({
          loc: `${base}/collections/${row.slug}`,
          lastmod: iso(row.updatedAt),
          changefreq: 'weekly',
          priority: '0.6',
        }));
        break;
      }

      case 'pages': {
        // The URL customers use (D3: the live revision's, or the rows' before the page's
        // snapshot), and noIndex in the query itself, so the count and the listing agree and no
        // page of the section comes up short.
        const rows = await pageRepository.listPublished(now, skip, take);

        entries = rows.map((row) => ({
          loc: row.type === 'HOME' ? `${base}/` : `${base}/${row.slug}`,
          lastmod: iso(row.liveAt),
          changefreq: 'monthly',
          priority: row.type === 'HOME' ? '1.0' : '0.5',
        }));
        break;
      }

      case 'help': {
        const rows = await helpRepository.listPublished(skip, take);

        entries = rows.map((row) => ({
          loc: `${base}/help/articles/${row.slug}`,
          lastmod: iso(row.updatedAt),
          changefreq: 'monthly',
          priority: '0.4',
        }));
        break;
      }
    }

    return urlset(entries);
  },

  /** Entry counts per section, for the delivery report and for a test to assert against. */
  async entryCounts(): Promise<Record<SitemapSection, number>> {
    const counts: Record<string, number> = {};

    for (const section of SITEMAP_SECTIONS) {
      const xml = await this.section(section, 1);
      counts[section] = (xml.match(/<loc>/g) ?? []).length;
    }

    return counts as Record<SitemapSection, number>;
  },

  async robots(): Promise<string> {
    const [extra, verification] = await Promise.all([
      settingService.getValue('seo.robots_extra'),
      settingService.getValue('seo.google_site_verification'),
    ]);

    const lines = [
      'User-agent: *',
      'Allow: /',
      // Never index anything behind a session or that produces near-duplicate pages.
      'Disallow: /cart',
      'Disallow: /checkout',
      'Disallow: /account',
      'Disallow: /api/',
      'Disallow: /admin',
      'Disallow: /*?sort=',
      'Disallow: /*?page=',
      '',
      `Sitemap: ${this.baseUrl()}/sitemap.xml`,
    ];

    if (typeof verification === 'string' && verification.trim()) {
      lines.push('', `# google-site-verification: ${verification.trim()}`);
    }

    if (typeof extra === 'string' && extra.trim()) lines.push('', extra.trim());

    return `${lines.join('\n')}\n`;
  },

  /**
   * Title/description/canonical/OG defaults. Prompts 13 and 16 consume this so the storefront and
   * the SSR layer cannot disagree about what a page claims to be.
   */
  async metaFor(
    entityType: 'PAGE' | 'PRODUCT' | 'CATEGORY' | 'COLLECTION' | 'HELP_ARTICLE',
    id: string,
  ): Promise<SeoMetaDto> {
    const [template, fallbackDescription, ogMediaId] = await Promise.all([
      settingService.getValue('seo.default_title_template'),
      settingService.getValue('seo.default_description'),
      settingService.getValue('seo.og_default_media_id'),
    ]);

    const applyTemplate = (title: string): string =>
      typeof template === 'string' && template.includes('%s')
        ? template.replace('%s', title)
        : title;

    const base = this.baseUrl();
    // A-315 class: what the storefront does not open is never indexed, by the predicates its
    // sitemap lists URLs by (BC-6) - whatever a row's own switch says.
    const now = new Date();

    const resolved = await (async () => {
      switch (entityType) {
        case 'PAGE': {
          const page = await pageRepository.findById(id);
          if (!page) return null;

          // D3: what customers are shown is the live revision; a page nobody can open is not
          // indexed, whatever its draft says.
          const row = await pageRepository.findLiveById(id, now);
          const live = row ? await pageLive.pageOf(row) : null;
          const shown = live ?? page;

          return {
            title: shown.seoTitle ?? shown.title,
            description: shown.seoDescription,
            canonical: shown.canonicalUrl ?? `${base}/${shown.slug}`,
            noIndex: live ? live.noIndex : true,
            ogMediaId: shown.ogMediaId,
            updatedAt: shown.updatedAt,
          };
        }

        case 'HELP_ARTICLE': {
          const article = await helpRepository.findArticle(id);
          if (!article) return null;

          // Published, and in a category shoppers can open (a hidden branch hides it).
          const shown = (await helpRepository.articlesByIds([article.id])).length > 0;

          return {
            title: article.seoTitle ?? article.title,
            description: article.seoDescription ?? article.excerpt,
            canonical: `${base}/help/articles/${article.slug}`,
            noIndex: !shown,
            ogMediaId: null,
            updatedAt: article.updatedAt,
          };
        }

        case 'PRODUCT': {
          const product = await prisma.product.findFirst({
            where: { id, deletedAt: null },
            select: {
              slug: true,
              name: true,
              seoTitle: true,
              seoDescription: true,
              shortDescription: true,
              status: true,
              visibility: true,
              publishedAt: true,
              deletedAt: true,
              updatedAt: true,
            },
          });
          if (!product) return null;

          return {
            title: product.seoTitle ?? product.name,
            description: product.seoDescription ?? product.shortDescription,
            canonical: `${base}/products/${product.slug}`,
            // Opened by its slug: live, not HIDDEN, published by now.
            noIndex: !isReachable(product, now),
            ogMediaId: null,
            updatedAt: product.updatedAt,
          };
        }

        case 'CATEGORY': {
          const category = await prisma.category.findFirst({
            where: { id, deletedAt: null },
            select: {
              slug: true,
              name: true,
              seoTitle: true,
              seoDescription: true,
              updatedAt: true,
            },
          });
          if (!category) return null;

          return {
            title: category.seoTitle ?? category.name,
            description: category.seoDescription,
            canonical: `${base}/${category.slug}`,
            // Active, and so is every parent above it.
            noIndex: !(await categoryService.liveIds()).has(id),
            ogMediaId: null,
            updatedAt: category.updatedAt,
          };
        }

        case 'COLLECTION': {
          const collection = await prisma.collection.findFirst({
            where: { id, deletedAt: null },
            select: {
              slug: true,
              name: true,
              description: true,
              isActive: true,
              deletedAt: true,
              startsAt: true,
              endsAt: true,
              updatedAt: true,
            },
          });
          if (!collection) return null;

          return {
            title: collection.name,
            description: collection.description,
            canonical: `${base}/collections/${collection.slug}`,
            // Active and inside its window.
            noIndex: !isCollectionLive(collection, now),
            ogMediaId: null,
            updatedAt: collection.updatedAt,
          };
        }
      }
    })();

    if (!resolved) return { found: false };

    const description =
      resolved.description ??
      (typeof fallbackDescription === 'string' ? fallbackDescription : null);

    return {
      found: true,
      entityType,
      title: applyTemplate(resolved.title),
      description,
      canonical: resolved.canonical,
      noIndex: resolved.noIndex,
      robots: resolved.noIndex ? 'noindex, nofollow' : 'index, follow',
      openGraph: {
        title: applyTemplate(resolved.title),
        description,
        url: resolved.canonical,
        type: entityType === 'PRODUCT' ? 'product' : 'website',
        mediaId:
          resolved.ogMediaId ?? (typeof ogMediaId === 'string' && ogMediaId ? ogMediaId : null),
      },
      twitter: { card: 'summary_large_image', title: applyTemplate(resolved.title), description },
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': entityType === 'PRODUCT' ? 'Product' : 'WebPage',
        name: resolved.title,
        description,
        url: resolved.canonical,
        dateModified: resolved.updatedAt.toISOString(),
      },
    };
  },

  async rebuild(): Promise<{ sections: Record<SitemapSection, number> }> {
    await cmsCacheService.invalidateSettings();
    return { sections: await this.entryCounts() };
  },
};
