import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { catalogCacheService } from '../src/modules/catalog-admin/catalogCache.service';
import { siteSettingsService } from '../src/modules/cms/content.service';
import { pageRendererService } from '../src/modules/cms/pageRenderer.service';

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
