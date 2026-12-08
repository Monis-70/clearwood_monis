import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';

import { goLive } from './helpers/livePage';

/**
 * BC-19: the resolver knows CMS pages, so a renamed page's old URL 301s to the new one.
 * BC-20: TESTIMONIALS and STORE_LOCATOR blocks show what the admin selected, not everything.
 */

const app = createApp();
const API = '/api/v1';
const tag = Date.now().toString(36);
const liveSlug = `resolve-page-${tag}`;
const draftSlug = `resolve-draft-${tag}`;
const oldSlug = `resolve-old-${tag}`;
const selectionSlug = `selection-page-${tag}`;

const created = { pages: [] as string[], redirects: [] as string[], testimonials: [] as string[] };

const resolve = async (path: string) =>
  (await request(app).get(`${API}/catalog/resolve?path=${encodeURIComponent(path)}`)).body.data;

beforeAll(async () => {
  const live = await prisma.page.create({
    data: { slug: liveSlug, title: 'Resolver page', status: 'PUBLISHED', publishedAt: new Date() },
  });
  const draft = await prisma.page.create({
    data: { slug: draftSlug, title: 'Resolver draft', status: 'DRAFT' },
  });
  created.pages.push(live.id, draft.id);
  // D3: a page is live through its live revision, which its rows become here.
  await goLive(liveSlug);
  const redirect = await prisma.slugRedirect.create({
    data: { entityType: 'PAGE', fromSlug: oldSlug, toSlug: liveSlug, entityId: live.id },
  });
  created.redirects.push(redirect.id);
});

afterAll(async () => {
  await prisma.slugRedirect.deleteMany({ where: { id: { in: created.redirects } } });
  await prisma.page.deleteMany({ where: { id: { in: created.pages } } });
  await prisma.testimonial.deleteMany({ where: { id: { in: created.testimonials } } });
});

describe('BC-19: the resolver and CMS pages', () => {
  it('answers PAGE for a live page', async () => {
    const data = await resolve(`/${liveSlug}`);
    expect(data.type).toBe('PAGE');
    expect(data.entity.slug).toBe(liveSlug);
  });

  it('301s a renamed page to its current slug', async () => {
    const data = await resolve(`/${oldSlug}`);
    expect(data.type).toBe('REDIRECT');
    expect(data.statusCode).toBe(301);
    expect(data.redirectTo).toBe(`/${liveSlug}`);
  });

  it('does not reveal a draft page', async () => {
    expect((await resolve(`/${draftSlug}`)).type).toBe('NOT_FOUND');
  });
});

describe('BC-20: testimonial and store selection', () => {
  let chosenStoreId = '';
  let quietQuote = '';

  beforeAll(async () => {
    const stores = await prisma.storeLocation.findMany({
      where: { deletedAt: null, isActive: true },
      orderBy: { position: 'asc' },
    });
    expect(stores.length).toBeGreaterThan(0);
    chosenStoreId = stores[stores.length - 1]!.id;

    quietQuote = `Not featured, chosen by id ${tag}`;
    const quiet = await prisma.testimonial.create({
      data: { authorName: 'Selection test', quote: quietQuote, isFeatured: false },
    });
    created.testimonials.push(quiet.id);

    const page = await prisma.page.create({
      data: {
        slug: selectionSlug,
        title: 'Selection page',
        status: 'PUBLISHED',
        publishedAt: new Date(),
        blocks: {
          create: [
            {
              type: 'TESTIMONIALS',
              position: 0,
              configJson: JSON.stringify({
                testimonialIds: [quiet.id],
                featuredOnly: true,
                limit: 6,
              }),
            },
            {
              type: 'TESTIMONIALS',
              position: 1,
              configJson: JSON.stringify({ testimonialIds: [], featuredOnly: true, limit: 6 }),
            },
            {
              type: 'STORE_LOCATOR',
              position: 2,
              configJson: JSON.stringify({ storeIds: [chosenStoreId], showMap: true }),
            },
          ],
        },
      },
    });
    created.pages.push(page.id);
    await goLive(selectionSlug);
  });

  // Phase 2 added device=ALL (BC-8): every answer the storefront can ask for honours the selection.
  it.each(['', '?device=MOBILE', '?device=ALL'])(
    'shows exactly the chosen testimonials and stores%s',
    async (query) => {
      const response = await request(app).get(`${API}/content/pages/${selectionSlug}${query}`);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const [explicit, featured, locator] = response.body.data.blocks as {
        data: Record<string, { quote?: string; isFeatured?: boolean; id?: string }[]>;
      }[];

      expect(explicit!.data.testimonials!.map((row) => row.quote)).toEqual([quietQuote]);
      expect(featured!.data.testimonials!.length).toBeGreaterThan(0);
      expect(featured!.data.testimonials!.every((row) => row.isFeatured)).toBe(true);
      expect(locator!.data.stores!.map((row) => row.id)).toEqual([chosenStoreId]);
    },
  );
});
