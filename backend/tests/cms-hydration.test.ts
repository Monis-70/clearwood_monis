import type { Prisma } from '@prisma/client';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { catalogCacheService } from '../src/modules/catalog-admin/catalogCache.service';
import { catalogSettingsService } from '../src/modules/catalog-admin/catalogSettings.service';
import { siteSettingsService } from '../src/modules/cms/content.service';
import { pageRendererService } from '../src/modules/cms/pageRenderer.service';
import { popularityService } from '../src/modules/storefront/popularity.service';
import { browsableWhere } from '../src/repositories/storefront.repository';
import { mark } from '../src/utils/uniqueMark';

import { goLive } from './helpers/livePage';
import { countQueries } from './helpers/queryCounter';

/**
 * Prompt 10A slice 1 - page hydration and its query budget.
 *
 * The budget is the point of this file. A renderer that loops blocks and fetches per block passes
 * every functional assertion below and then costs one query per block on the single most requested
 * URL on the site. So the count is asserted as a NUMBER, and the ceiling is recorded in
 * PROJECT_CONTEXT section 26 alongside it.
 */

const app = createApp();
const API = '/api/v1';

/**
 * MEASURED cost of hydrating the seeded 13-block home page (28 distinct products), plus headroom.
 *
 * Prompt B1 batched the pricing context loader, which took this from 125 to 41. The pricing engine
 * now costs a flat ~17 regardless of how many products are on the page, instead of three queries
 * per product line; hydration's own overhead is the remaining ~24 and was always flat.
 *
 * The ceiling guards against a regression. `does not grow when blocks are added` below guards
 * against the thing a ceiling alone cannot catch. Recorded in PROJECT_CONTEXT section 26.
 */
const HOME_QUERY_CEILING = 50;

/** What the renderer itself costs once the pricing engine's lookups are excluded. */
const HYDRATION_OVERHEAD_CEILING = 30;

let homeBlockCount = 0;

beforeAll(async () => {
  const home = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });
  homeBlockCount = await prisma.pageBlock.count({ where: { pageId: home.id } });
});

describe('home page hydration', () => {
  it('has a seeded home page with a real block list', async () => {
    // G1: every assertion below is vacuous if the page has no blocks.
    expect(homeBlockCount).toBeGreaterThanOrEqual(13);
  });

  it('hydrates every block in one request', async () => {
    const page = await pageRendererService.renderHome({ device: 'DESKTOP' });

    expect(page.slug).toBe('home');
    expect(page.blocks.length).toBe(homeBlockCount);

    const types = page.blocks.map((block) => block.type);

    expect(types).toContain('HERO_SLIDER');
    expect(types).toContain('CATEGORY_CIRCLES');
    expect(types).toContain('PRODUCT_CAROUSEL');
    expect(types).toContain('FAQ_ACCORDION');
    expect(types).toContain('TESTIMONIALS');

    // Blocks are returned in the order an admin arranged them.
    const positions = page.blocks.map((block) => block.position);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  /** THE N+1 guard. Asserts a number, not a vibe. */
  it('stays inside its query budget', async () => {
    const { result, count, statements } = await countQueries(() =>
      pageRendererService.renderHome({ device: 'DESKTOP' }),
    );

    // G1: zero queries would pass any ceiling. Prove work actually happened.
    expect(count).toBeGreaterThan(5);
    expect(result.blocks.length).toBe(homeBlockCount);

    // The schema name is `main` on SQLite and the database name on MySQL, so it is not matched:
    // pinning it made every pricing query invisible and charged all 41 to hydration.
    const pricingQueries = statements.filter((sql) =>
      /FROM `[^`]+`\.`(Category|VariantAttributeValue|TaxClass|ShippingZone|Coupon|DiscountRule|TierPrice|PriceListItem|PriceAdjustment|CustomerGroup)`/.test(
        sql,
      ),
    ).length;

    const overhead = count - pricingQueries;

    expect(
      count,
      `Hydrating ${homeBlockCount} blocks cost ${count} queries (ceiling ${HOME_QUERY_CEILING}), ` +
        `of which ${pricingQueries} are the pricing engine and ${overhead} are hydration itself.`,
    ).toBeLessThanOrEqual(HOME_QUERY_CEILING);

    expect(
      overhead,
      `Hydration's own cost is ${overhead} queries (ceiling ${HYDRATION_OVERHEAD_CEILING}). ` +
        'If this grew, batch it - do not raise the ceiling.',
    ).toBeLessThanOrEqual(HYDRATION_OVERHEAD_CEILING);
  });

  /**
   * The assertion a ceiling alone cannot make: adding blocks must cost NOTHING extra when they
   * reference data the page already loads. This is what fails the moment somebody fetches per
   * block.
   */
  it('does not grow when blocks are added', async () => {
    const home = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });

    const before = await countQueries(() => pageRendererService.renderHome({ device: 'DESKTOP' }));

    const added = await prisma.$transaction(
      [910, 911, 912, 913, 914].map((position) =>
        prisma.pageBlock.create({
          data: {
            pageId: home.id,
            type: 'SPACER',
            position,
            isActive: true,
            configJson: JSON.stringify({ heightPx: 48, showDivider: false }),
          },
        }),
      ),
    );

    try {
      // D3: the home page renders its live revision, so the added rows are made live first.
      await goLive('home');
      const after = await countQueries(() => pageRendererService.renderHome({ device: 'DESKTOP' }));

      expect(after.result.blocks.length).toBe(before.result.blocks.length + 5);
      expect(before.count).toBeGreaterThan(5);

      expect(
        after.count,
        `Five extra blocks cost ${after.count - before.count} extra queries. ` +
          'Hydration must batch across blocks, not fetch per block.',
      ).toBe(before.count);
    } finally {
      await prisma.pageBlock.deleteMany({ where: { id: { in: added.map((row) => row.id) } } });
      await goLive('home');
    }
  });

  it('prices product blocks through the pricing facade and declares the basis', async () => {
    const page = await pageRendererService.renderHome({ device: 'DESKTOP' });

    expect(page.pricingBasis).toBe('DEFAULT_GROUP');

    const productBlock = page.blocks.find(
      (block) => block.type === 'PRODUCT_CAROUSEL' || block.type === 'PRODUCT_GRID',
    );

    expect(productBlock).toBeDefined();

    const products = (productBlock!.data.products ?? []) as { id: string; pricePaise: number }[];

    // G1: an empty product list would make the price assertions below prove nothing.
    expect(products.length).toBeGreaterThan(0);

    for (const product of products) {
      expect(product.pricePaise).toBeGreaterThan(0);
    }
  });

  it('resolves categories, testimonials and FAQs into render-ready data', async () => {
    const page = await pageRendererService.renderHome({ device: 'DESKTOP' });

    const circles = page.blocks.find((block) => block.type === 'CATEGORY_CIRCLES');
    const categories = (circles?.data.categories ?? []) as { slug: string; name: string }[];
    expect(categories.length).toBeGreaterThanOrEqual(10);
    expect(categories[0].slug).toBeTruthy();

    const testimonials = page.blocks.find((block) => block.type === 'TESTIMONIALS');
    const quotes = (testimonials?.data.testimonials ?? []) as { quote: string }[];
    expect(quotes.length).toBeGreaterThan(0);
    expect(quotes[0].quote.length).toBeGreaterThan(20);

    const faqBlock = page.blocks.find((block) => block.type === 'FAQ_ACCORDION');
    const faqs = (faqBlock?.data.faqs ?? []) as { question: string; answer: string }[];
    expect(faqs.length).toBeGreaterThan(0);
    expect(faqs[0].answer.length).toBeGreaterThan(20);
  });

  it('drops a block whose device does not match', async () => {
    const home = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });

    const block = await prisma.pageBlock.create({
      data: {
        pageId: home.id,
        type: 'SPACER',
        position: 900,
        isActive: true,
        deviceVisibility: 'MOBILE_ONLY',
        configJson: JSON.stringify({ heightPx: 48, showDivider: false }),
      },
    });

    try {
      await goLive('home');
      const desktop = await pageRendererService.renderHome({ device: 'DESKTOP' });
      const mobile = await pageRendererService.renderHome({ device: 'MOBILE' });

      expect(desktop.blocks.some((entry) => entry.id === block.id)).toBe(false);
      expect(mobile.blocks.some((entry) => entry.id === block.id)).toBe(true);
    } finally {
      await prisma.pageBlock.delete({ where: { id: block.id } });
      await goLive('home');
    }
  });

  it('drops a block outside its schedule window', async () => {
    const home = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });

    const expired = await prisma.pageBlock.create({
      data: {
        pageId: home.id,
        type: 'SPACER',
        position: 901,
        isActive: true,
        configJson: JSON.stringify({ heightPx: 48, showDivider: false }),
        startsAt: new Date(Date.now() - 4 * 86_400_000),
        endsAt: new Date(Date.now() - 86_400_000),
      },
    });

    const future = await prisma.pageBlock.create({
      data: {
        pageId: home.id,
        type: 'SPACER',
        position: 902,
        isActive: true,
        configJson: JSON.stringify({ heightPx: 48, showDivider: false }),
        startsAt: new Date(Date.now() + 86_400_000),
      },
    });

    try {
      // D3: block schedule windows still apply to the live revision, at render time.
      await goLive('home');
      const page = await pageRendererService.renderHome({ device: 'DESKTOP' });
      const ids = page.blocks.map((block) => block.id);

      expect(ids.length).toBeGreaterThan(0);
      expect(ids).not.toContain(expired.id);
      expect(ids).not.toContain(future.id);
    } finally {
      await prisma.pageBlock.deleteMany({ where: { id: { in: [expired.id, future.id] } } });
      await goLive('home');
    }
  });

  it('drops a countdown deal whose deadline has passed, as the storefront does (class 2, S9)', async () => {
    const home = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });
    const collection = await prisma.collection.findFirstOrThrow({
      where: { deletedAt: null, isActive: true },
    });
    const deal = (position: number, endsAt: Date) =>
      prisma.pageBlock.create({
        data: {
          pageId: home.id,
          type: 'COUNTDOWN_DEAL',
          position,
          isActive: true,
          configJson: JSON.stringify({
            collectionId: collection.id,
            headline: `Deal ${position}`,
            endsAt: endsAt.toISOString(),
            limit: 4,
          }),
        },
      });
    const over = await deal(903, new Date(Date.now() - 60_000));
    const running = await deal(904, new Date(Date.now() + 86_400_000));

    try {
      await goLive('home');
      const ids = (await pageRendererService.renderHome({ device: 'ALL' })).blocks.map(
        (block) => block.id,
      );

      expect(ids).toContain(running.id);
      expect(ids).not.toContain(over.id);
    } finally {
      await prisma.pageBlock.deleteMany({ where: { id: { in: [over.id, running.id] } } });
      await goLive('home');
    }
  });

  it('leaves a hidden brand out of a brand strip, as the brand list does (class 1)', async () => {
    const home = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });
    const [shown, hidden] = await Promise.all(
      [true, false].map((isActive) =>
        prisma.brand.create({
          data: {
            name: `Strip ${isActive ? 'shown' : 'hidden'}`,
            slug: `strip-${isActive ? 'shown' : 'hidden'}-${Date.now()}`,
            isActive,
          },
        }),
      ),
    );
    const strip = await prisma.pageBlock.create({
      data: {
        pageId: home.id,
        type: 'BRAND_STRIP',
        position: 905,
        isActive: true,
        configJson: JSON.stringify({ brandIds: [shown!.id, hidden!.id] }),
      },
    });

    try {
      await goLive('home');
      const block = (await pageRendererService.renderHome({ device: 'ALL' })).blocks.find(
        (entry) => entry.id === strip.id,
      );
      const brands = (block?.data.brands ?? []) as { id: string }[];

      expect(brands.map((brand) => brand.id)).toEqual([shown!.id]);
    } finally {
      await prisma.pageBlock.delete({ where: { id: strip.id } });
      await prisma.brand.deleteMany({ where: { id: { in: [shown!.id, hidden!.id] } } });
      await goLive('home');
    }
  });

  /** A page written by a newer deployment must not break the storefront after a rollback. */
  it('filters an unknown block type instead of throwing', async () => {
    const home = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });

    const alien = await prisma.pageBlock.create({
      data: {
        pageId: home.id,
        type: 'BLOCK_FROM_THE_FUTURE',
        position: 903,
        isActive: true,
        configJson: JSON.stringify({ anything: true }),
      },
    });

    try {
      await goLive('home');
      const page = await pageRendererService.renderHome({ device: 'DESKTOP' });

      expect(page.blocks.length).toBeGreaterThan(0);
      expect(page.blocks.some((block) => block.id === alien.id)).toBe(false);
    } finally {
      await prisma.pageBlock.delete({ where: { id: alien.id } });
      await goLive('home');
    }
  });
});

/* -------------------------------------------------------------- over HTTP */

describe('the public content routes', () => {
  it('serves the hydrated home page', async () => {
    const response = await request(app).get(`${API}/content/home`);

    expect(response.status, JSON.stringify(response.body).slice(0, 300)).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.blocks.length).toBe(homeBlockCount);
    expect(response.body.data.pricingBasis).toBe('DEFAULT_GROUP');
  });

  it('returns 304 when the ETag matches', async () => {
    const first = await request(app).get(`${API}/content/home`);
    const etag = first.headers.etag;

    expect(etag).toBeTruthy();

    const second = await request(app).get(`${API}/content/home`).set('If-None-Match', etag);

    expect(second.status).toBe(304);
  });

  it('serves a published policy page with its sanitised body', async () => {
    const response = await request(app).get(`${API}/content/pages/privacy-policy`);

    expect(response.status).toBe(200);
    expect(response.body.data.title).toBe('Privacy policy');

    const rich = response.body.data.blocks.find(
      (block: { type: string }) => block.type === 'RICH_TEXT',
    );

    expect(rich).toBeDefined();
    expect(String(rich.config.html).length).toBeGreaterThan(200);
    expect(String(rich.config.html)).not.toMatch(/<script/i);
  });

  it('404s an unknown slug', async () => {
    const response = await request(app).get(`${API}/content/pages/not-a-real-page`);
    expect(response.status).toBe(404);
  });

  it('serves live banners for a placement', async () => {
    const response = await request(app).get(`${API}/content/banners?placement=HOME_HERO`);

    expect(response.status).toBe(200);
    expect(response.body.data.length).toBeGreaterThan(0);

    for (const banner of response.body.data as { placement: string }[]) {
      expect(banner.placement).toBe('HOME_HERO');
    }
  });

  it('accepts an impression without making the caller wait on it', async () => {
    const banner = await prisma.banner.findFirstOrThrow({ where: { deletedAt: null } });

    const response = await request(app).post(`${API}/content/banners/${banner.id}/impression`);

    expect(response.status).toBe(202);
    expect(response.body.data.accepted).toBe(true);
  });

  it('serves the announcement bar', async () => {
    const response = await request(app).get(`${API}/content/announcement`);

    expect(response.status).toBe(200);
    expect(response.body.data).not.toBeNull();
    expect(String(response.body.data.message).length).toBeGreaterThan(10);
  });

  it('serves no bar while staff have switched announcements off (class 1, S9)', async () => {
    const bar = async () => (await request(app).get(`${API}/content/announcement`)).body.data;
    expect(await bar()).not.toBeNull();

    // The content screen's switch, which the storefront has had to apply by itself.
    await siteSettingsService.set({ 'site.announcement_enabled': false });
    try {
      expect(await bar()).toBeNull();
    } finally {
      await siteSettingsService.set({ 'site.announcement_enabled': true });
    }
    expect(await bar()).not.toBeNull();
  });
});

describe('one answer for every device (BC-8)', () => {
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148';
  const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
  const idsOf = (page: { blocks: { id: string }[] }) => page.blocks.map((block) => block.id).sort();

  it('device=ALL renders every block of either device, each with its deviceVisibility', async () => {
    const home = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });
    const only = await Promise.all(
      (['MOBILE_ONLY', 'DESKTOP_ONLY'] as const).map((deviceVisibility, index) =>
        prisma.pageBlock.create({
          data: {
            pageId: home.id,
            type: 'SPACER',
            position: 910 + index,
            isActive: true,
            deviceVisibility,
            configJson: JSON.stringify({ heightPx: 48, showDivider: false }),
          },
        }),
      ),
    );

    try {
      await goLive('home');
      const all = await pageRendererService.renderHome({ device: 'ALL' });
      const desktop = await pageRendererService.renderHome({ device: 'DESKTOP' });
      const mobile = await pageRendererService.renderHome({ device: 'MOBILE' });
      const visibilityOf = (page: typeof all, id: string) =>
        page.blocks.find((block) => block.id === id)?.deviceVisibility;

      expect(visibilityOf(all, only[0]!.id)).toBe('MOBILE_ONLY');
      expect(visibilityOf(all, only[1]!.id)).toBe('DESKTOP_ONLY');
      expect(idsOf(all)).toEqual([...new Set([...idsOf(desktop), ...idsOf(mobile)])].sort());

      // The single-device answers are unchanged: each still drops the other device's block.
      expect(visibilityOf(desktop, only[0]!.id)).toBeUndefined();
      expect(visibilityOf(mobile, only[1]!.id)).toBeUndefined();
      expect(visibilityOf(desktop, only[1]!.id)).toBe('DESKTOP_ONLY');
    } finally {
      await prisma.pageBlock.deleteMany({ where: { id: { in: only.map((block) => block.id) } } });
      await goLive('home');
    }
  });

  it('device=ALL gives the hero every live banner, each with its deviceVisibility', async () => {
    const served = await request(app).get(`${API}/content/banners?placement=HOME_HERO`);
    const bannerId = (served.body.data as { id: string }[])[0]!.id;
    const banner = await prisma.banner.findUniqueOrThrow({ where: { id: bannerId } });
    await prisma.banner.update({
      where: { id: bannerId },
      data: { deviceVisibility: 'MOBILE_ONLY' },
    });

    try {
      const heroBanners = (page: Awaited<ReturnType<typeof pageRendererService.renderHome>>) =>
        (page.blocks.find((block) => block.type === 'HERO_SLIDER')?.data.banners ?? []) as {
          id: string;
          deviceVisibility: string;
        }[];

      const all = heroBanners(await pageRendererService.renderHome({ device: 'ALL' }));
      const desktop = heroBanners(await pageRendererService.renderHome({ device: 'DESKTOP' }));

      expect(all.find((entry) => entry.id === bannerId)?.deviceVisibility).toBe('MOBILE_ONLY');
      expect(desktop.some((entry) => entry.id === bannerId)).toBe(false);
    } finally {
      await prisma.banner.update({
        where: { id: bannerId },
        data: { deviceVisibility: banner.deviceVisibility },
      });
    }
  });

  it('serves device=ALL over HTTP for the home page and a page, and refuses an unknown device', async () => {
    const home = await request(app).get(`${API}/content/home?device=ALL`).set('User-Agent', IPHONE);
    const about = await request(app).get(`${API}/content/pages/about-us?device=ALL`);
    const tablet = await request(app).get(`${API}/content/home?device=TABLET`);

    expect(home.status).toBe(200);
    expect(about.status).toBe(200);
    for (const block of [...home.body.data.blocks, ...about.body.data.blocks] as {
      deviceVisibility: string;
    }[]) {
      expect(['ALL', 'DESKTOP_ONLY', 'MOBILE_ONLY']).toContain(block.deviceVisibility);
    }
    expect(tablet.status).toBe(422);
  });

  it('GET /content/announcement?device= picks the bar for that device, whatever the User-Agent', async () => {
    const active = await prisma.announcementBar.findMany({
      where: { isActive: true, deletedAt: null },
      select: { id: true },
    });
    await prisma.announcementBar.updateMany({
      where: { id: { in: active.map((row) => row.id) } },
      data: { isActive: false },
    });
    const bars = await Promise.all(
      (['DESKTOP_ONLY', 'MOBILE_ONLY'] as const).map((deviceVisibility) =>
        prisma.announcementBar.create({
          data: { message: `BC-8 ${deviceVisibility} bar`, isActive: true, deviceVisibility },
        }),
      ),
    );
    const [desktopBar, mobileBar] = bars;
    await catalogCacheService.invalidateCmsBanners();

    try {
      const get = (query: string, agent: string) =>
        request(app).get(`${API}/content/announcement${query}`).set('User-Agent', agent);

      expect((await get('?device=MOBILE', DESKTOP)).body.data.id).toBe(mobileBar!.id);
      expect((await get('?device=DESKTOP', IPHONE)).body.data.id).toBe(desktopBar!.id);
      // Unchanged without it: the device is read from the User-Agent, and other keys are ignored.
      expect((await get('', IPHONE)).body.data.id).toBe(mobileBar!.id);
      expect((await get('?v=2', DESKTOP)).body.data.id).toBe(desktopBar!.id);
      expect((await get('?device=ALL', IPHONE)).status).toBe(422);
    } finally {
      await prisma.announcementBar.deleteMany({ where: { id: { in: bars.map((bar) => bar.id) } } });
      await prisma.announcementBar.updateMany({
        where: { id: { in: active.map((row) => row.id) } },
        data: { isActive: true },
      });
      await catalogCacheService.invalidateCmsBanners();
    }
  });
});

/* ------------------------------------------- each block reads its own selection (A-328) */

const RUN = Date.now().toString(36);
let pagesMade = 0;

interface Rendered {
  type: string;
  data: Record<string, unknown>;
}

/** A live page holding these blocks in this order (its rows made live, as `goLive` does). */
async function livePageWith(blocks: { type: string; config: Record<string, unknown> }[]) {
  pagesMade += 1;
  const page = await prisma.page.create({
    data: {
      slug: `a328-${RUN}-${pagesMade}`,
      title: `A-328 ${pagesMade}`,
      status: 'PUBLISHED',
      publishedAt: new Date(Date.now() - 60_000),
      blocks: {
        create: blocks.map((block, position) => ({
          type: block.type,
          position,
          isActive: true,
          configJson: JSON.stringify(block.config),
        })),
      },
    },
  });
  await goLive(page.slug);
  return page;
}

const renderBlocks = async (slug: string): Promise<Rendered[]> =>
  (await pageRendererService.renderPage(slug, { device: 'ALL' })).blocks as Rendered[];

const idsOf = (block: Rendered | undefined, key: string): string[] =>
  ((block?.data[key] ?? []) as { id: string }[]).map((row) => row.id);

/** Every product a shopper may browse, in id order. */
const browsableIds = async (): Promise<string[]> =>
  (
    await prisma.product.findMany({
      where: browsableWhere(),
      select: { id: true },
      orderBy: { id: 'asc' },
    })
  ).map((row) => row.id);

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** How many statements of one render read this table (the pricing engine's included). */
async function readsOf(slug: string, table: string): Promise<number> {
  const { statements } = await countQueries(() => renderBlocks(slug));
  return statements.filter((sql) => sql.includes(table)).length;
}

/** The ids `GET /catalog/products?…` lists, read past the listing cache. */
async function listedIds(query: string): Promise<string[]> {
  await catalogCacheService.invalidateStorefront();
  const response = await request(app).get(`${API}/catalog/products?${query}`);
  expect(response.status, response.text.slice(0, 300)).toBe(200);
  return (response.body.data.items as { id: string }[]).map((item) => item.id);
}

describe('each block reads its own selection, whatever another block holds (A-328)', () => {
  it('renders a second collection block whole however many products the first collection holds, in one read', async () => {
    const products = await browsableIds();
    // G1: more products than the 64 rows (2 blocks x 8 x 4) two collection blocks used to share.
    expect(products.length).toBeGreaterThanOrEqual(70);

    // The large collection is the one whose id sorts first: the shared read was ordered by it.
    const [large, small] = (
      await Promise.all(
        ['large', 'small'].map((name) =>
          prisma.collection.create({
            data: { slug: `a328-${name}-${RUN}`, name: `A-328 ${name}` },
          }),
        ),
      )
    ).sort(byId);
    const many = products.slice(0, 70);
    const few = products.slice(-3);
    await prisma.collectionProduct.createMany({
      data: [
        ...many.map((productId, position) => ({ collectionId: large!.id, productId, position })),
        ...few.map((productId, position) => ({ collectionId: small!.id, productId, position })),
      ],
    });
    const block = (collectionId: string) => ({
      type: 'FEATURED_COLLECTION',
      config: { collectionId, limit: 8, showViewAll: true },
    });
    const both = await livePageWith([block(large!.id), block(small!.id)]);
    const one = await livePageWith([block(large!.id)]);

    try {
      const [first, second] = await renderBlocks(both.slug);
      expect(idsOf(first, 'products')).toEqual(many.slice(0, 8));
      expect(idsOf(second, 'products')).toEqual(few);

      // One read for the members of every collection on the page, however many blocks name one.
      const single = await readsOf(one.slug, 'CollectionProduct');
      expect(single).toBeGreaterThan(0);
      expect(await readsOf(both.slug, 'CollectionProduct')).toBe(single);
    } finally {
      await prisma.page.deleteMany({ where: { id: { in: [both.id, one.id] } } });
      await prisma.collectionProduct.deleteMany({
        where: { collectionId: { in: [large!.id, small!.id] } },
      });
      await prisma.collection.deleteMany({ where: { id: { in: [large!.id, small!.id] } } });
    }
  });

  it('renders a second category grid whole however many products the first category holds, in one read', async () => {
    const products = await browsableIds();
    expect(products.length).toBeGreaterThanOrEqual(70);

    const [large, small] = (
      await Promise.all(
        ['large', 'small'].map((name) =>
          prisma.category.create({
            data: {
              name: `A-328 ${name}`,
              slug: `a328-${name}-${RUN}`,
              path: `a328-${name}-${RUN}`,
              depth: 0,
              position: 990,
            },
          }),
        ),
      )
    ).sort(byId);
    const many = products.slice(0, 70);
    const few = products.slice(-3);
    await prisma.productCategory.createMany({
      data: [
        ...many.map((productId, position) => ({ categoryId: large!.id, productId, position })),
        ...few.map((productId, position) => ({ categoryId: small!.id, productId, position })),
      ],
    });
    const grid = (categoryId: string) => ({
      type: 'PRODUCT_GRID',
      config: { productIds: [], categoryId, limit: 8, columns: 4 },
    });
    const both = await livePageWith([grid(large!.id), grid(small!.id)]);
    const one = await livePageWith([grid(large!.id)]);

    try {
      const [first, second] = await renderBlocks(both.slug);
      // A-349: each block shows its category page's first products, in that page's order.
      expect(idsOf(first, 'products')).toHaveLength(8);
      expect(idsOf(first, 'products')).toEqual(
        await listedIds(`categorySlug=${large!.slug}&limit=8`),
      );
      expect([...idsOf(second, 'products')].sort()).toEqual([...few].sort());
      expect(idsOf(second, 'products')).toEqual(
        await listedIds(`categorySlug=${small!.slug}&limit=8`),
      );

      const single = await readsOf(one.slug, 'ProductCategory');
      expect(single).toBeGreaterThan(0);
      expect(await readsOf(both.slug, 'ProductCategory')).toBe(single);
    } finally {
      await prisma.page.deleteMany({ where: { id: { in: [both.id, one.id] } } });
      await prisma.productCategory.deleteMany({
        where: { categoryId: { in: [large!.id, small!.id] } },
      });
      await prisma.category.deleteMany({ where: { id: { in: [large!.id, small!.id] } } });
    }
  });

  it('keeps the rule a collection block shows products by: live, not deleted, ACTIVE, in listings', async () => {
    const picked = (await browsableIds()).slice(0, 15);
    expect(picked).toHaveLength(15);
    const originals = await prisma.product.findMany({
      where: { id: { in: picked } },
      select: { id: true, status: true, visibility: true, deletedAt: true, publishedAt: true },
    });
    // The first five, first by position, each break one condition; the sixth is in listings only.
    // A product the rule let through would take a place in the block's read and leave it short.
    const changes: Prisma.ProductUpdateInput[] = [
      { visibility: 'SEARCH_ONLY' },
      { visibility: 'HIDDEN' },
      { status: 'DRAFT' },
      { deletedAt: new Date() },
      { publishedAt: new Date(Date.now() + 86_400_000) },
      { visibility: 'CATALOG_ONLY' },
    ];
    const collection = await prisma.collection.create({
      data: { slug: `a328-rule-${RUN}`, name: 'A-328 rule' },
    });
    await prisma.collectionProduct.createMany({
      data: picked.map((productId, position) => ({
        collectionId: collection.id,
        productId,
        position,
      })),
    });
    const page = await livePageWith([
      { type: 'FEATURED_COLLECTION', config: { collectionId: collection.id, limit: 8 } },
    ]);

    try {
      for (const [index, data] of changes.entries()) {
        await prisma.product.update({ where: { id: picked[index]! }, data });
      }
      const admitted = await prisma.product.findMany({
        where: { id: { in: picked }, ...browsableWhere() },
        select: { id: true },
      });

      expect(admitted.map((row) => row.id).sort()).toEqual(picked.slice(5).sort());
      expect(idsOf((await renderBlocks(page.slug))[0], 'products')).toEqual(picked.slice(5, 13));
    } finally {
      for (const row of originals) {
        const { id, ...data } = row;
        await prisma.product.update({ where: { id }, data });
      }
      await prisma.page.delete({ where: { id: page.id } });
      await prisma.collectionProduct.deleteMany({ where: { collectionId: collection.id } });
      await prisma.collection.delete({ where: { id: collection.id } });
    }
  });

  it('renders a second FAQ accordion whole however many FAQs of another visibility come first', async () => {
    // Twelve FAQs ahead of three of another visibility: the 2 x 6 rows the two blocks shared.
    const crowd = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        prisma.faq.create({
          data: { question: `A-328 crowd ${index}?`, answer: 'Yes.', visibility: 'GLOBAL' },
        }),
      ),
    );
    const own: { id: string }[] = [];
    for (const position of [10, 11, 12]) {
      own.push(
        await prisma.faq.create({
          data: {
            question: `A-328 own ${position}?`,
            answer: 'Yes.',
            visibility: 'CATEGORY',
            position,
          },
        }),
      );
    }
    const accordion = (visibility: string) => ({
      type: 'FAQ_ACCORDION',
      config: { faqIds: [], visibility, limit: 6 },
    });
    const page = await livePageWith([accordion('GLOBAL'), accordion('CATEGORY')]);

    try {
      const [global, category] = await renderBlocks(page.slug);
      expect(idsOf(global, 'faqs')).toHaveLength(6);
      expect(idsOf(category, 'faqs')).toEqual(own.map((row) => row.id));
    } finally {
      await prisma.page.delete({ where: { id: page.id } });
      await prisma.faq.deleteMany({
        where: { id: { in: [...crowd, ...own].map((row) => row.id) } },
      });
    }
  });

  it('renders the testimonials a block names however many others sort before them', async () => {
    await prisma.testimonial.createMany({
      data: Array.from({ length: 200 }, (_, index) => ({
        authorName: `A-328 crowd ${index}`,
        quote: 'One of many.',
        isFeatured: true,
      })),
    });
    const named = await prisma.testimonial.create({
      data: { authorName: 'A-328 named', quote: 'Chosen by name.', position: 999 },
    });
    const page = await livePageWith([
      {
        type: 'TESTIMONIALS',
        config: { testimonialIds: [named.id], featuredOnly: true, limit: 6 },
      },
      { type: 'TESTIMONIALS', config: { testimonialIds: [], featuredOnly: true, limit: 6 } },
    ]);

    try {
      const [chosen, featured] = await renderBlocks(page.slug);
      expect(idsOf(chosen, 'testimonials')).toEqual([named.id]);
      // The featured block is unchanged: six of the featured ones, the first by position.
      expect(idsOf(featured, 'testimonials')).toHaveLength(6);
    } finally {
      await prisma.page.delete({ where: { id: page.id } });
      await prisma.testimonial.deleteMany({ where: { authorName: { startsWith: 'A-328 ' } } });
    }
  });
});

/* ------------------------------------------ a block shows what shoppers can open (A-315 class) */

describe('a block shows only what shoppers can open (A-315 class)', () => {
  it('shows no products of a collection or category whose own page does not open', async () => {
    const products = (await browsableIds()).slice(0, 3);
    const collection = await prisma.collection.create({
      data: { slug: `a315-collection-${RUN}`, name: 'A-315 collection' },
    });
    const parent = await prisma.category.create({
      data: { name: 'A-315 parent', slug: `a315-parent-${RUN}`, path: `a315-parent-${RUN}` },
    });
    const category = await prisma.category.create({
      data: {
        name: 'A-315 child',
        slug: `a315-child-${RUN}`,
        path: `a315-parent-${RUN}/a315-child-${RUN}`,
        depth: 1,
        parentId: parent.id,
      },
    });
    await prisma.collectionProduct.createMany({
      data: products.map((productId, position) => ({
        collectionId: collection.id,
        productId,
        position,
      })),
    });
    await prisma.productCategory.createMany({
      data: products.map((productId, position) => ({
        categoryId: category.id,
        productId,
        position,
      })),
    });
    const page = await livePageWith([
      { type: 'FEATURED_COLLECTION', config: { collectionId: collection.id, limit: 8 } },
      { type: 'PRODUCT_GRID', config: { productIds: [], collectionId: collection.id, limit: 8 } },
      { type: 'PRODUCT_GRID', config: { productIds: [], categoryId: category.id, limit: 8 } },
    ]);
    const shown = async () =>
      (await renderBlocks(page.slug)).map((block) => idsOf(block, 'products'));

    try {
      // G1: while both are open, each block shows the three.
      expect(await shown()).toEqual([products, products, products]);

      // A collection past its window, switched off, or deleted (as its delete leaves it).
      for (const closed of [
        { endsAt: new Date(Date.now() - 60_000) },
        { isActive: false },
        { isActive: false, deletedAt: new Date() },
      ]) {
        await prisma.collection.update({ where: { id: collection.id }, data: closed });
        expect(await shown(), JSON.stringify(closed)).toEqual([[], [], products]);
        await prisma.collection.update({
          where: { id: collection.id },
          data: { endsAt: null, isActive: true, deletedAt: null },
        });
      }

      // A category switched off, or under a parent switched off.
      for (const hidden of [category.id, parent.id]) {
        await prisma.category.update({ where: { id: hidden }, data: { isActive: false } });
        expect(await shown(), hidden).toEqual([products, products, []]);
        await prisma.category.update({ where: { id: hidden }, data: { isActive: true } });
      }
    } finally {
      await prisma.page.delete({ where: { id: page.id } });
      await prisma.collectionProduct.deleteMany({ where: { collectionId: collection.id } });
      await prisma.collection.delete({ where: { id: collection.id } });
      await prisma.productCategory.deleteMany({ where: { categoryId: category.id } });
      await prisma.category.delete({ where: { id: category.id } });
      await prisma.category.delete({ where: { id: parent.id } });
    }
  });

  it('leaves a banner targeted elsewhere out of the hero slider, as the placement list does', async () => {
    const category = await prisma.category.findFirstOrThrow({
      where: { deletedAt: null, isActive: true },
    });
    const targeted = await prisma.banner.create({
      data: {
        name: `A-315 targeted ${RUN}`,
        placement: 'HOME_HERO',
        isActive: true,
        targetCategoryIdsJson: JSON.stringify([category.id]),
      },
    });
    await catalogCacheService.invalidateCmsBanners();
    const listed = async (query = '') =>
      (
        (
          await request(app).get(
            `${API}/content/banners?placement=HOME_HERO&device=DESKTOP${query}`,
          )
        ).body.data as { id: string }[]
      ).map((banner) => banner.id);

    try {
      // The placement's list shows it on its category only.
      expect(await listed(`&categoryId=${category.id}`)).toContain(targeted.id);
      const everywhere = await listed();
      expect(everywhere.length).toBeGreaterThan(0);
      expect(everywhere).not.toContain(targeted.id);

      const hero = (await pageRendererService.renderHome({ device: 'DESKTOP' })).blocks.find(
        (block) => block.type === 'HERO_SLIDER',
      );
      const shown = idsOf(hero as Rendered | undefined, 'banners');
      expect(shown.length).toBeGreaterThan(0);
      expect(shown).not.toContain(targeted.id);
      expect([...shown].sort()).toEqual([...everywhere].sort());
    } finally {
      await prisma.banner.delete({ where: { id: targeted.id } });
      await catalogCacheService.invalidateCmsBanners();
    }
  });
});

/* ------------------------------- a product block by category lists what its page lists (A-349) */

const DAY = 86_400_000;
let productsMade = 0;

/** A browsable product with one variant, linked to these categories (the first is primary). */
async function freshProduct(
  categoryIds: string[],
  facts: Partial<Prisma.ProductCreateInput> = {},
): Promise<string> {
  productsMade += 1;
  const key = `block-${RUN}-${productsMade}`;
  const created = await prisma.product.create({
    data: {
      sku: key.toUpperCase(),
      slug: key,
      name: `Block product ${productsMade}`,
      status: 'ACTIVE',
      visibility: 'PUBLIC',
      basePricePaise: 25_000_00,
      publishedAt: new Date(Date.now() - DAY),
      // Made to order is in stock whatever its variant holds (A-350 makes one that is not).
      isMadeToOrder: true,
      ...facts,
      categories: {
        create: categoryIds.map((categoryId, index) => ({
          categoryId,
          isPrimary: index === 0,
          primaryMark: mark(index === 0),
        })),
      },
      variants: {
        create: { sku: `${key.toUpperCase()}-0`, isDefault: true, defaultMark: mark(true) },
      },
    },
    select: { id: true },
  });
  return created.id;
}

describe('a product block by category shows what the category page lists (A-349)', () => {
  it("shows the first products of the category's page: its live sub-categories' too, each once", async () => {
    const [sofas, allSofas] = await Promise.all(
      ['sofas', 'all-sofas'].map((slug) => prisma.category.findUniqueOrThrow({ where: { slug } })),
    );
    const sub = (name: string, isActive: boolean) =>
      prisma.category.create({
        data: {
          name: `A-349 ${name}`,
          slug: `a349-${name}-${RUN}`,
          path: `${sofas!.path}/a349-${name}-${RUN}`,
          depth: sofas!.depth + 1,
          parentId: sofas!.id,
          position: 990,
          isActive,
        },
      });
    const shownSub = await sub('shown', true);
    const hiddenSub = await sub('hidden', false);
    // The most popular sofas: one in a live sub-category and in All Sofas (twice in the subtree),
    // and one only in a hidden sub-category, which the page does not list.
    const first = await freshProduct([shownSub.id, allSofas!.id], { soldCount: 9_000_000 });
    const unlisted = await freshProduct([hiddenSub.id], { soldCount: 9_900_000 });
    const page = await livePageWith([
      { type: 'PRODUCT_GRID', config: { productIds: [], categoryId: sofas!.id, limit: 8 } },
    ]);

    try {
      const listed = await listedIds('categorySlug=sofas&limit=8');
      // G1: Sofas links no product itself; its page lists eight of its sub-categories', ours first.
      expect(await prisma.productCategory.count({ where: { categoryId: sofas!.id } })).toBe(0);
      expect(listed).toHaveLength(8);
      expect(listed[0]).toBe(first);
      expect(listed).not.toContain(unlisted);

      expect(idsOf((await renderBlocks(page.slug))[0], 'products')).toEqual(listed);
    } finally {
      await prisma.page.delete({ where: { id: page.id } });
      await prisma.product.deleteMany({ where: { id: { in: [first, unlisted] } } });
      await prisma.category.deleteMany({ where: { id: { in: [shownSub.id, hiddenSub.id] } } });
    }
  });

  it("shows a rule category's products by its fact, in its page's order (New Arrivals newest first)", async () => {
    const [fabric, arrivals, special] = await Promise.all(
      ['fabric-sofas', 'new-arrivals', 'special-collection-sofas'].map((slug) =>
        prisma.category.findUniqueOrThrow({ where: { slug } }),
      ),
    );
    // G1: the two kinds whose page admits products by a fact as well as by a link.
    expect([arrivals!.kind, special!.kind]).toEqual(['NEW_ARRIVALS', 'SPECIAL_COLLECTION']);
    // Neither is linked to the rule category that lists it: the newest product of the catalog, and
    // the most popular special-collection product under Sofas, Special Collection's parent.
    const newest = await freshProduct([fabric!.id], { publishedAt: new Date(Date.now() - 60_000) });
    const specialOne = await freshProduct([fabric!.id], {
      isSpecialCollection: true,
      soldCount: 9_000_000,
      publishedAt: new Date(Date.UTC(2026, 0, 1)),
    });
    const page = await livePageWith([
      { type: 'PRODUCT_CAROUSEL', config: { productIds: [], categoryId: arrivals!.id, limit: 8 } },
      { type: 'PRODUCT_GRID', config: { productIds: [], categoryId: special!.id, limit: 8 } },
    ]);

    try {
      const arrivalsListed = await listedIds('categorySlug=new-arrivals&limit=8');
      const specialListed = await listedIds('categorySlug=special-collection-sofas&limit=8');
      expect(arrivalsListed[0]).toBe(newest);
      expect(specialListed[0]).toBe(specialOne);

      const [byArrivals, bySpecial] = await renderBlocks(page.slug);
      expect(idsOf(byArrivals, 'products')).toEqual(arrivalsListed);
      expect(idsOf(bySpecial, 'products')).toEqual(specialListed);
    } finally {
      await prisma.page.delete({ where: { id: page.id } });
      await prisma.product.deleteMany({ where: { id: { in: [newest, specialOne] } } });
    }
  });
});

/* --------------------------------- product blocks follow the out-of-stock setting (A-350) */

describe("product blocks follow 'Show out-of-stock products', as the listings do (A-350)", () => {
  it('leaves an out-of-stock product out of every product block while the setting is off', async () => {
    // Most popular and first in the collection; neither made to order nor backorderable, no stock.
    const outOfStock = await freshProduct([], { isMadeToOrder: false, soldCount: 3 });
    const inStockA = await freshProduct([], { soldCount: 2 });
    const inStockB = await freshProduct([], { soldCount: 1 });
    const all = [outOfStock, inStockA, inStockB];
    const collection = await prisma.collection.create({
      data: { slug: `a350-${RUN}`, name: 'A-350 collection' },
    });
    const category = await prisma.category.create({
      data: { name: 'A-350 category', slug: `a350-${RUN}`, path: `a350-${RUN}`, position: 991 },
    });
    await prisma.collectionProduct.createMany({
      data: all.map((productId, position) => ({
        collectionId: collection.id,
        productId,
        position,
      })),
    });
    await prisma.productCategory.createMany({
      data: all.map((productId, position) => ({ categoryId: category.id, productId, position })),
    });
    const page = await livePageWith([
      { type: 'FEATURED_COLLECTION', config: { collectionId: collection.id, limit: 8 } },
      { type: 'PRODUCT_GRID', config: { productIds: [outOfStock, inStockA], limit: 8 } },
      { type: 'PRODUCT_GRID', config: { productIds: [], categoryId: category.id, limit: 8 } },
    ]);
    const shown = async () =>
      (await renderBlocks(page.slug)).map((block) => idsOf(block, 'products'));
    const collectionListed = () => listedIds(`collectionSlug=${collection.slug}&limit=8`);

    try {
      // G1: with the setting on (the seeded default) every block shows it, as the listing does.
      expect(await collectionListed()).toEqual(all);
      expect(await shown()).toEqual([all, [outOfStock, inStockA], all]);
      const on = (await countQueries(() => renderBlocks(page.slug))).count;

      await catalogSettingsService.update({ showOutOfStock: false });
      // The collection's page starts at the second product; so does its block, and so do the
      // hand-picked and the category's.
      const listed = await collectionListed();
      expect(listed).toEqual([inStockA, inStockB]);
      expect(await shown()).toEqual([listed, [inStockA], [inStockA, inStockB]]);
      // Read through the cached settings: the policy costs a render no statement.
      expect((await countQueries(() => renderBlocks(page.slug))).count).toBe(on);
    } finally {
      await catalogSettingsService.update({ showOutOfStock: true });
      await prisma.page.delete({ where: { id: page.id } });
      await prisma.product.deleteMany({ where: { id: { in: all } } });
      await prisma.collection.delete({ where: { id: collection.id } });
      await prisma.category.delete({ where: { id: category.id } });
    }
  });
});

/* ------------------------------- a category circle counts what its page lists (A-349 class) */

describe("a category circle counts what the category's page lists (A-349 class)", () => {
  it('carries the listing count beside the direct count, as the category tree does', async () => {
    const circles = (await pageRendererService.renderHome({ device: 'ALL' })).blocks.find(
      (block) => block.type === 'CATEGORY_CIRCLES',
    )?.data.categories as { slug: string; productCount: number; listingCount?: number }[];
    const tree = (await request(app).get(`${API}/catalog/categories/tree`)).body.data as {
      slug: string;
      listingCount: number;
    }[];
    const circle = circles.find((entry) => entry.slug === 'sofas');
    const node = tree.find((entry) => entry.slug === 'sofas');

    // G1: Sofas' page lists its sub-categories' products; it links none itself.
    expect(node!.listingCount).toBeGreaterThan(circle!.productCount);
    expect(circle!.listingCount).toBe(node!.listingCount);
  });
});

/* ------------------------- a block by category re-sorts when its page does (A-349, coupled) */

describe('a product block by category re-sorts when popularity does, as its page does (A-349)', () => {
  it('drops the cached render the daily popularity recompute reorders', async () => {
    const category = await prisma.category.create({
      data: {
        name: 'A-349 popular',
        slug: `a349-popular-${RUN}`,
        path: `a349-popular-${RUN}`,
        position: 992,
      },
    });
    const falling = await freshProduct([category.id]);
    const rising = await freshProduct([category.id]);
    // Scored as `falling` first; the week's purchases put `rising` first once recomputed.
    await prisma.productStat.createMany({
      data: [
        { productId: falling, popularityScore: 10 },
        { productId: rising, popularityScore: 5, purchaseCount: 100 },
      ],
    });
    const page = await livePageWith([
      { type: 'PRODUCT_GRID', config: { productIds: [], categoryId: category.id, limit: 8 } },
    ]);
    // The cached render a shopper is served (per slug, audience and device).
    const served = async () =>
      idsOf(
        (await pageRendererService.renderBySlug(page.slug, { device: 'ALL' }))
          .blocks[0] as Rendered,
        'products',
      );

    try {
      expect(await served()).toEqual([falling, rising]);

      await popularityService.recomputeScores();
      const after = await served();
      const listed = await listedIds(`categorySlug=${category.slug}&limit=8`);
      expect(listed).toEqual([rising, falling]);
      expect(after).toEqual(listed);
    } finally {
      await prisma.page.delete({ where: { id: page.id } });
      await prisma.product.deleteMany({ where: { id: { in: [falling, rising] } } });
      await prisma.category.delete({ where: { id: category.id } });
    }
  });
});

/* ------------------------------- a block by collection lists in its page's order (A-349 class) */

describe("a product block by collection lists in the collection page's order (A-349 class)", () => {
  it('breaks a tie between equal positions as the page does', async () => {
    // Created in this order, so `second` has the larger id; linked the other way round, so its
    // link has the smaller one. A reorder may leave two members at one position.
    const first = await freshProduct([]);
    const second = await freshProduct([]);
    const third = await freshProduct([]);
    const collection = await prisma.collection.create({
      data: { slug: `a349-ties-${RUN}`, name: 'A-349 ties' },
    });
    for (const [productId, position] of [
      [second, 0],
      [first, 0],
      [third, 1],
    ] as const) {
      await prisma.collectionProduct.create({
        data: { collectionId: collection.id, productId, position },
      });
    }
    const page = await livePageWith([
      { type: 'FEATURED_COLLECTION', config: { collectionId: collection.id, limit: 8 } },
    ]);

    try {
      const listed = await listedIds(`collectionSlug=${collection.slug}&limit=8`);
      // G1: the page breaks the tie on the product, so `first` comes before `second`.
      expect(listed).toEqual([first, second, third]);
      expect(idsOf((await renderBlocks(page.slug))[0], 'products')).toEqual(listed);
    } finally {
      await prisma.page.delete({ where: { id: page.id } });
      await prisma.product.deleteMany({ where: { id: { in: [first, second, third] } } });
      await prisma.collection.delete({ where: { id: collection.id } });
    }
  });
});
