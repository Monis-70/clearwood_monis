import sharp from 'sharp';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { BLOCK_REGISTRY } from '@shared/cms/blockRegistry';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { catalogOutbox } from '../src/events/catalogOutbox';
import { passwordService } from '../src/modules/auth/password.service';
import { bannerService } from '../src/modules/cms/banner.service';
import { mediaService } from '../src/modules/media/media.service';
import { auditLogRepository } from '../src/repositories/auditLog.repository';
import { resetClock, setClock } from '../src/utils/clock';

/**
 * The admin's CMS and content screens end to end over HTTP: a page's whole life (blocks,
 * revisions, publishing, scheduling, preview, duplicate), banners with their beacons and stats,
 * announcements, testimonials, stores, the navigation editor, the sitemap rebuild and the SEO
 * preview of every entity type. Every record is created here and removed again.
 */

const app = createApp();
const API = '/api/v1';
const tag = Date.now().toString(36);
const PASSWORD = 'Walnut-Rosewood-2031';

let token = '';
const as = {
  get: (url: string) =>
    request(app).get(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`),
  post: (url: string, body: object = {}) =>
    request(app).post(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`).send(body),
  patch: (url: string, body: object) =>
    request(app).patch(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`).send(body),
  put: (url: string, body: object) =>
    request(app).put(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`).send(body),
  delete: (url: string) =>
    request(app).delete(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`),
};

const expectOk = (response: request.Response, status = 200) => {
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  return response.body.data;
};

beforeAll(async () => {
  const email = `cms.walk.${tag}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: 'CMS walk',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(PASSWORD),
      roles: { create: { roleId: role.id } },
    },
  });
  expect(user.id).toBeTruthy();

  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  token = expectOk(login).tokens.accessToken as string;
});

describe('the page builder', () => {
  const slug = `walk-page-${tag}`;
  const copySlug = `walk-copy-${tag}`;
  const pageIds: string[] = [];

  afterAll(async () => {
    await prisma.page.deleteMany({ where: { id: { in: pageIds } } });
  });

  it('takes a page from draft to published and back, keeping every revision', async () => {
    const created = expectOk(await as.post('/cms/pages', { slug, title: 'Walk page' }), 201);
    pageIds.push(created.id);
    expect(created).toMatchObject({ slug, status: 'DRAFT' });

    const listed = await as.get(`/cms/pages?q=${slug}&status=DRAFT`);
    expect(expectOk(listed).map((row: { id: string }) => row.id)).toContain(created.id);
    expect(listed.body.meta.total).toBeGreaterThanOrEqual(1);

    const updated = expectOk(
      await as.patch(`/cms/pages/${created.id}`, {
        title: 'Walk page, edited',
        seoTitle: 'Walk',
        version: created.version,
      }),
    );
    expect(updated.title).toBe('Walk page, edited');
    expect(
      (await as.patch(`/cms/pages/${created.id}`, { title: 'Stale', version: created.version }))
        .status,
    ).toBe(409);

    const text = expectOk(
      await as.post(`/cms/pages/${created.id}/blocks`, {
        type: 'RICH_TEXT',
        config: BLOCK_REGISTRY.RICH_TEXT.defaultConfig,
      }),
      201,
    );
    const spacer = expectOk(
      await as.post(`/cms/pages/${created.id}/blocks`, {
        type: 'SPACER',
        config: BLOCK_REGISTRY.SPACER.defaultConfig,
        deviceVisibility: 'DESKTOP_ONLY',
      }),
      201,
    );
    const textId = (text.blocks ?? [text]).find(
      (block: { type: string }) => block.type === 'RICH_TEXT',
    ).id;
    const spacerId = (spacer.blocks ?? [spacer]).find(
      (block: { type: string }) => block.type === 'SPACER',
    ).id;

    expectOk(await as.patch(`/cms/pages/${created.id}/blocks/${textId}`, { anchorId: 'intro' }));
    expectOk(
      await as.post(`/cms/pages/${created.id}/blocks/reorder`, {
        order: [
          { id: spacerId, position: 0 },
          { id: textId, position: 1 },
        ],
      }),
    );
    const read = expectOk(await as.get(`/cms/pages/${created.id}`));
    expect(read.blocks.map((block: { id: string }) => block.id)).toEqual([spacerId, textId]);

    expectOk(await as.delete(`/cms/pages/${created.id}/blocks/${spacerId}`));

    const published = expectOk(await as.post(`/cms/pages/${created.id}/publish`));
    expect(published.status).toBe('PUBLISHED');
    expect((await request(app).get(`${API}/content/pages/${slug}`)).status).toBe(200);

    const preview = expectOk(await as.post(`/cms/pages/${created.id}/preview`));
    expect(preview).toBeTruthy();

    expect(expectOk(await as.post(`/cms/pages/${created.id}/unpublish`)).status).toBe('DRAFT');
    expect((await request(app).get(`${API}/content/pages/${slug}`)).status).toBe(404);

    const later = new Date(Date.now() + 86_400_000).toISOString();
    expect(
      expectOk(await as.post(`/cms/pages/${created.id}/schedule`, { scheduledAt: later })).status,
    ).toBe('SCHEDULED');

    const revisions = expectOk(await as.get(`/cms/pages/${created.id}/revisions`));
    expect(revisions.length).toBeGreaterThan(0);
    const oldest = revisions[revisions.length - 1].version as number;
    expectOk(await as.post(`/cms/pages/${created.id}/revisions/${oldest}/restore`));

    const copy = expectOk(
      await as.post(`/cms/pages/${created.id}/duplicate`, { slug: copySlug, title: 'Walk copy' }),
      201,
    );
    pageIds.push(copy.id);
    expect(copy).toMatchObject({ slug: copySlug, status: 'DRAFT' });

    expectOk(await as.delete(`/cms/pages/${copy.id}`));
    expect((await as.get(`/cms/pages/${copy.id}`)).status).toBe(404);
  });
});

describe('a schedule typed in India time (A-082 class)', () => {
  const slug = `walk-ist-${tag}`;
  const pageIds: string[] = [];

  afterAll(async () => {
    await prisma.page.deleteMany({ where: { id: { in: pageIds } } });
  });

  /** The IST wall clock of an instant, as a datetime-local field shows it: `2027-04-01T10:00`. */
  function istWallClock(instant: Date): string {
    const ist = new Date(instant.getTime() + 330 * 60_000).toISOString();
    return `${ist.slice(0, 10)}T${ist.slice(11, 16)}`;
  }

  it('puts a page live at the IST time it was scheduled for, on a UTC server', async () => {
    const created = expectOk(await as.post('/cms/pages', { slug, title: 'IST page' }), 201);
    pageIds.push(created.id);
    expectOk(
      await as.post(`/cms/pages/${created.id}/blocks`, {
        type: 'RICH_TEXT',
        config: BLOCK_REGISTRY.RICH_TEXT.defaultConfig,
      }),
      201,
    );

    // Two minutes ago in India, typed without a zone: due now, wherever the server runs.
    const due = new Date(Math.floor((Date.now() - 120_000) / 60_000) * 60_000);
    const before = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = 'UTC';
    let scheduled: { status: string; state: string; liveFrom: string | null; expiresAt: string };
    let live: request.Response;
    try {
      // G1: this process reads a zone-less time as UTC, as the VPS does.
      expect(new Date('2027-04-01T10:00').toISOString()).toBe('2027-04-01T10:00:00.000Z');
      scheduled = expectOk(
        await as.post(`/cms/pages/${created.id}/schedule`, {
          scheduledAt: istWallClock(due),
          expiresAt: '2099-04-30',
        }),
      );
      live = await request(app).get(`${API}/content/pages/${slug}`);
    } finally {
      process.env.TZ = before;
    }

    // D3: a time already passed goes live at once, from that time - read as India time.
    expect(scheduled).toMatchObject({
      status: 'PUBLISHED',
      state: 'LIVE',
      liveFrom: due.toISOString(),
      // A date-only expiry keeps that whole IST day: the page goes at 00:00 IST on 1 May.
      expiresAt: '2099-04-30T18:30:00.000Z',
    });
    expect(live.status, JSON.stringify(live.body)).toBe(200);
  });
});

describe('banners and the announcement bar', () => {
  const bannerIds: string[] = [];
  const announcementIds: string[] = [];

  afterAll(async () => {
    await prisma.banner.deleteMany({ where: { id: { in: bannerIds } } });
    await prisma.announcementBar.deleteMany({ where: { id: { in: announcementIds } } });
  });

  it('creates, targets, edits, reorders, counts and deletes a banner', async () => {
    const category = await prisma.category.findFirstOrThrow({
      where: { deletedAt: null, isActive: true },
    });
    const first = expectOk(
      await as.post('/cms/banners', {
        name: `Walk banner ${tag}`,
        placement: 'CATEGORY_TOP',
        headline: 'Made in our workshop',
        targetCategoryIds: [category.id],
      }),
      201,
    );
    const second = expectOk(
      await as.post('/cms/banners', { name: `Walk banner 2 ${tag}`, placement: 'CATEGORY_TOP' }),
      201,
    );
    bannerIds.push(first.id, second.id);

    const targeted = await request(app).get(
      `${API}/content/banners?placement=CATEGORY_TOP&device=DESKTOP&categoryId=${category.id}`,
    );
    expect(expectOk(targeted).map((row: { id: string }) => row.id)).toContain(first.id);

    const edited = expectOk(
      await as.patch(`/cms/banners/${first.id}`, { headline: 'Edited', version: first.version }),
    );
    expect(edited.headline).toBe('Edited');
    expect(
      (await as.patch(`/cms/banners/${first.id}`, { headline: 'Stale', version: first.version }))
        .status,
    ).toBe(409);

    expectOk(
      await as.post('/cms/banners/reorder', {
        order: [
          { id: second.id, position: 0 },
          { id: first.id, position: 1 },
        ],
      }),
    );
    const listed = expectOk(await as.get('/cms/banners?placement=CATEGORY_TOP&isActive=true'));
    expect(listed.map((row: { id: string }) => row.id)).toEqual(
      expect.arrayContaining([first.id, second.id]),
    );

    expect((await request(app).post(`${API}/content/banners/${first.id}/impression`)).status).toBe(
      202,
    );
    expect((await request(app).post(`${API}/content/banners/${first.id}/click`)).status).toBe(202);
    const stats = expectOk(await as.get(`/cms/banners/${first.id}/stats`));
    expect(stats).toBeTruthy();

    expectOk(await as.delete(`/cms/banners/${second.id}`));
    expect((await as.patch(`/cms/banners/${second.id}`, { version: 0 })).status).toBe(404);
  });

  it("counts a banner's views and clicks by IST day (A-035 class)", async () => {
    const banner = expectOk(
      await as.post('/cms/banners', { name: `Walk day ${tag}`, placement: 'CATEGORY_TOP' }),
      201,
    );
    bannerIds.push(banner.id);

    // 1 April 2027, 00:30 IST: still 31 March in UTC.
    setClock(new Date('2027-03-31T19:00:00.000Z'));
    try {
      await bannerService.recordImpression(banner.id);
      await bannerService.recordClick(banner.id);
    } finally {
      resetClock();
    }

    const stats = expectOk(await as.get(`/cms/banners/${banner.id}/stats`));
    const days = (stats.daily as { entityType: string; dayKey: string; viewCount: number }[])
      .map((row) => `${row.entityType} ${row.dayKey} ${row.viewCount}`)
      .sort();
    expect(days).toEqual(['BANNER_CLICK 2027-04-01 1', 'BANNER_IMPRESSION 2027-04-01 1']);
  });

  it('answers the latest 60 days of views and the latest 60 of clicks, each kind its own (A-332)', async () => {
    const banner = expectOk(
      await as.post('/cms/banners', { name: `Walk days ${tag}`, placement: 'CATEGORY_TOP' }),
      201,
    );
    bannerIds.push(banner.id);

    // 61 days with both kinds counted, one row per kind and IST day, as the counters write them.
    const day = (offset: number) =>
      new Date(Date.UTC(2027, 0, 1 + offset)).toISOString().slice(0, 10);
    await prisma.contentView.createMany({
      data: Array.from({ length: 61 }, (_, offset) => [
        { entityType: 'BANNER_IMPRESSION', entityId: banner.id, dayKey: day(offset), viewCount: 9 },
        { entityType: 'BANNER_CLICK', entityId: banner.id, dayKey: day(offset), viewCount: 1 },
      ]).flat(),
    });

    try {
      const daily = expectOk(await as.get(`/cms/banners/${banner.id}/stats`)).daily as {
        entityType: string;
        dayKey: string;
      }[];
      const daysOf = (kind: string) =>
        daily.filter((row) => row.entityType === kind).map((row) => row.dayKey);
      const latest = Array.from({ length: 60 }, (_, index) => day(60 - index));

      expect(daysOf('BANNER_IMPRESSION')).toEqual(latest);
      expect(daysOf('BANNER_CLICK')).toEqual(latest);
      // Newest first, across both kinds.
      expect(daily.map((row) => row.dayKey)).toEqual(
        [...daily.map((row) => row.dayKey)].sort().reverse(),
      );
    } finally {
      await prisma.contentView.deleteMany({ where: { entityId: banner.id } });
    }
  });

  it('creates, edits and deletes an announcement', async () => {
    const created = expectOk(
      await as.post('/cms/announcements', { message: `Walk announcement ${tag}` }),
      201,
    );
    announcementIds.push(created.id);
    expect(expectOk(await as.get('/cms/announcements')).length).toBeGreaterThan(0);

    const edited = expectOk(
      await as.patch(`/cms/announcements/${created.id}`, {
        message: 'Edited announcement',
        version: created.version,
      }),
    );
    expect(edited.message).toBe('Edited announcement');
    expectOk(await as.delete(`/cms/announcements/${created.id}`));
  });

  it('refuses a window that ends before it starts, or switching one on whose end has passed (A-101 class)', async () => {
    const HOUR = 3_600_000;
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    const kinds = [
      {
        path: '/cms/banners',
        body: { name: `Walk window ${tag}`, placement: 'CATEGORY_TOP' },
        word: 'banner',
        ids: bannerIds,
      },
      {
        path: '/cms/announcements',
        body: { message: `Walk window ${tag}` },
        word: 'announcement',
        ids: announcementIds,
      },
    ];

    for (const { path, body, word, ids } of kinds) {
      const backwards = await as.post(path, { ...body, startsAt: at(48 * HOUR), endsAt: at(HOUR) });
      expect(backwards.status, word).toBe(422);
      expect(backwards.body.error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { field: 'endsAt' },
      });

      // Switched on with an end already passed, it would show nothing.
      const ended = await as.post(path, { ...body, endsAt: at(-HOUR) });
      expect(ended.status, word).toBe(422);
      expect(ended.body.error).toMatchObject({
        code: 'PUBLISH_WINDOW_ENDED',
        message: expect.stringMatching(
          new RegExp(
            `^This ${word}'s end, .+ IST, has passed: clear the end or choose a later one$`,
          ),
        ),
        details: { field: 'endsAt' },
      });

      // Kept switched off it saves; switching it on is refused until its end moves.
      const kept = expectOk(
        await as.post(path, { ...body, endsAt: at(-HOUR), isActive: false }),
        201,
      );
      ids.push(kept.id);
      const on = await as.patch(`${path}/${kept.id}`, { isActive: true, version: kept.version });
      expect(on.status, word).toBe(422);
      expect(on.body.error.code).toBe('PUBLISH_WINDOW_ENDED');
      const live = expectOk(
        await as.patch(`${path}/${kept.id}`, {
          isActive: true,
          endsAt: at(24 * HOUR),
          version: kept.version,
        }),
      );
      expect(live.isActive).toBe(true);

      // Its start moved past its stored end: refused on endsAt.
      const late = await as.patch(`${path}/${kept.id}`, {
        startsAt: at(48 * HOUR),
        version: live.version,
      });
      expect(late.status, word).toBe(422);
      expect(late.body.error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { field: 'endsAt' },
      });

      // Once its window has ended by itself, an edit sending its switch and its end back as they
      // are (the admin's form sends every field) still saves.
      setClock(new Date(Date.now() + 48 * HOUR));
      try {
        const resent = await as.patch(`${path}/${kept.id}`, {
          ...body,
          isActive: true,
          endsAt: live.endsAt,
          version: live.version,
        });
        expect(resent.status, `${word}: ${JSON.stringify(resent.body)}`).toBe(200);
      } finally {
        resetClock();
      }
    }

    // Only the one kept switched off was stored, of each.
    expect(await prisma.banner.count({ where: { name: `Walk window ${tag}` } })).toBe(1);
    expect(await prisma.announcementBar.count({ where: { message: `Walk window ${tag}` } })).toBe(
      1,
    );
  });
});

describe('testimonials, stores and the navigation editor', () => {
  const created = { testimonials: [] as string[], stores: [] as string[], items: [] as string[] };

  afterAll(async () => {
    await prisma.testimonial.deleteMany({ where: { id: { in: created.testimonials } } });
    await prisma.storeLocation.deleteMany({ where: { id: { in: created.stores } } });
    await prisma.navigationItem.deleteMany({ where: { id: { in: created.items } } });
  });

  it('manages testimonials', async () => {
    const a = expectOk(
      await as.post('/cms/testimonials', { authorName: 'Walk A', quote: `Lovely ${tag}` }),
      201,
    );
    const b = expectOk(
      await as.post('/cms/testimonials', { authorName: 'Walk B', quote: `Sturdy ${tag}` }),
      201,
    );
    created.testimonials.push(a.id, b.id);

    expect(
      expectOk(
        await as.patch(`/cms/testimonials/${a.id}`, { isFeatured: true, version: a.version }),
      ).isFeatured,
    ).toBe(true);
    expectOk(
      await as.post('/cms/testimonials/reorder', {
        order: [
          { id: b.id, position: 0 },
          { id: a.id, position: 1 },
        ],
      }),
    );
    expectOk(await as.delete(`/cms/testimonials/${b.id}`));
    const listed = expectOk(await as.get('/cms/testimonials'));
    expect(listed.map((row: { id: string }) => row.id)).not.toContain(b.id);
  });

  it('manages stores', async () => {
    const store = expectOk(
      await as.post('/cms/stores', {
        name: `Walk store ${tag}`,
        slug: `walk-store-${tag}`,
        addressLine1: '12 Workshop Lane',
        city: 'Jodhpur',
        state: 'Rajasthan',
        stateCode: 'RJ',
        pincode: '342001',
      }),
      201,
    );
    created.stores.push(store.id);

    expect(
      expectOk(
        await as.patch(`/cms/stores/${store.id}`, { city: 'Udaipur', version: store.version }),
      ).city,
    ).toBe('Udaipur');
    expectOk(await as.post('/cms/stores/reorder', { order: [{ id: store.id, position: 0 }] }));
    expectOk(await as.delete(`/cms/stores/${store.id}`));
    const listed = expectOk(await as.get('/cms/stores'));
    expect(listed.map((row: { id: string }) => row.id)).not.toContain(store.id);
  });

  it('edits, reorders and removes navigation items', async () => {
    const menus = expectOk(await as.get('/navigation'));
    const key = (menus[0]?.key ?? 'MAIN') as string;

    const first = expectOk(
      await as.post(`/navigation/${key}/items`, { label: `Walk ${tag}`, type: 'URL', url: '/faq' }),
      201,
    );
    const second = expectOk(
      await as.post(`/navigation/${key}/items`, {
        label: `Walk 2 ${tag}`,
        type: 'URL',
        url: '/contact',
      }),
      201,
    );
    const firstId = (
      first.items
        ? first.items.find((row: { label: string }) => row.label === `Walk ${tag}`)
        : first
    ).id as string;
    const secondId = (
      second.items
        ? second.items.find((row: { label: string }) => row.label === `Walk 2 ${tag}`)
        : second
    ).id as string;
    created.items.push(firstId, secondId);

    expectOk(await as.patch(`/navigation/items/${firstId}`, { label: `Walk edited ${tag}` }));
    expectOk(
      await as.post(`/navigation/${key}/reorder`, {
        order: [
          { id: secondId, position: 0 },
          { id: firstId, position: 1 },
        ],
      }),
    );
    expectOk(await as.delete(`/navigation/items/${secondId}`));

    const menu = expectOk(await as.get(`/navigation/${key}`));
    const labels = JSON.stringify(menu);
    expect(labels).toContain(`Walk edited ${tag}`);
    expect(labels).not.toContain(`Walk 2 ${tag}`);
  });
});

describe('SEO tools', () => {
  it('rebuilds the sitemap and previews the meta of every entity type', async () => {
    const rebuilt = expectOk(await as.post('/seo/sitemap/rebuild'));
    expect(rebuilt.sections).toBeTruthy();

    const [product, category, collection, page, article] = await Promise.all([
      prisma.product.findFirstOrThrow({ where: { deletedAt: null, status: 'ACTIVE' } }),
      prisma.category.findFirstOrThrow({ where: { deletedAt: null } }),
      prisma.collection.findFirstOrThrow({ where: { deletedAt: null } }),
      prisma.page.findFirstOrThrow({ where: { deletedAt: null } }),
      prisma.helpArticle.findFirstOrThrow({ where: { deletedAt: null } }),
    ]);

    for (const [type, id] of [
      ['PRODUCT', product.id],
      ['CATEGORY', category.id],
      ['COLLECTION', collection.id],
      ['PAGE', page.id],
      ['HELP_ARTICLE', article.id],
    ] as const) {
      const meta = expectOk(await as.get(`/seo/preview/${type.toLowerCase()}/${id}`));
      expect(meta.title, type).toBeTruthy();
    }

    expect((await as.get('/seo/preview/widget/x')).status).toBe(422);
    expect((await request(app).get('/robots.txt')).status).toBe(200);
  });
});

describe('a slug clash names its field, so the form can show it on the slug (UX-58)', () => {
  const pageIds: string[] = [];
  const storeIds: string[] = [];
  const articleSlugs: string[] = [];

  afterAll(async () => {
    await prisma.page.deleteMany({ where: { id: { in: pageIds } } });
    await prisma.storeLocation.deleteMany({ where: { id: { in: storeIds } } });
    await prisma.helpArticle.deleteMany({ where: { slug: { in: articleSlugs } } });
  });

  const expectSlugTaken = (response: request.Response) => {
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.error.code).toBe('SLUG_TAKEN');
    expect(response.body.error.details).toMatchObject({ field: 'slug' });
  };

  it('on a page, created or renamed onto a slug another page holds', async () => {
    const slug = `clash-page-${tag}`;
    const first = expectOk(await as.post('/cms/pages', { slug, title: 'First' }), 201);
    pageIds.push(first.id);
    const second = expectOk(
      await as.post('/cms/pages', { slug: `${slug}-b`, title: 'Second' }),
      201,
    );
    pageIds.push(second.id);

    expectSlugTaken(await as.post('/cms/pages', { slug, title: 'Third' }));
    expectSlugTaken(await as.patch(`/cms/pages/${second.id}`, { slug, version: second.version }));
  });

  it('on a store', async () => {
    const store = {
      name: `Clash store ${tag}`,
      slug: `clash-store-${tag}`,
      addressLine1: '12 Workshop Lane',
      city: 'Jodhpur',
      state: 'Rajasthan',
      stateCode: 'RJ',
      pincode: '342001',
    };
    storeIds.push(expectOk(await as.post('/cms/stores', store), 201).id);

    expectSlugTaken(await as.post('/cms/stores', { ...store, name: `${store.name} 2` }));
  });

  it('on a help article', async () => {
    const category = await prisma.helpCategory.findFirstOrThrow({ where: { deletedAt: null } });
    const article = {
      helpCategoryId: category.id,
      slug: `clash-article-${tag}`,
      title: 'Clash article',
      bodyMarkdown: 'Text.',
    };
    articleSlugs.push(article.slug);
    expectOk(await as.post('/cms/help/articles', article), 201);

    expectSlugTaken(await as.post('/cms/help/articles', { ...article, title: 'Again' }));
  });
});

describe('every other refusal about one CMS field names it (UX-58)', () => {
  const pageIds: string[] = [];
  const itemIds: string[] = [];

  afterAll(async () => {
    await prisma.page.deleteMany({ where: { id: { in: pageIds } } });
    await prisma.navigationItem.deleteMany({ where: { id: { in: itemIds } } });
  });

  const expectField = (response: request.Response, status: number, field: string) => {
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    expect(response.body.error.details).toMatchObject({ field });
  };

  it('on a navigation item, a block and a content setting', async () => {
    const menus = expectOk(await as.get('/navigation'));
    const key = (menus[0]?.key ?? 'MAIN') as string;
    const item = (body: object) => as.post(`/navigation/${key}/items`, body);

    expectField(await item({ label: `Field ${tag}`, type: 'CATEGORY' }), 422, 'categoryId');
    expectField(await item({ label: `Field ${tag}`, type: 'URL' }), 422, 'url');
    expectField(
      await item({ label: `Field ${tag}`, type: 'PAGE', pageSlug: `not-published-${tag}` }),
      422,
      'pageSlug',
    );

    const made = expectOk(await item({ label: `Field ${tag}`, type: 'URL', url: '/faq' }), 201);
    const id = (
      made.items ? made.items.find((row: { label: string }) => row.label === `Field ${tag}`) : made
    ).id as string;
    itemIds.push(id);
    expectField(await as.patch(`/navigation/items/${id}`, { parentId: id }), 409, 'parentId');

    const page = expectOk(await as.post('/cms/pages', { slug: `field-${tag}`, title: 'F' }), 201);
    pageIds.push(page.id);
    expectField(
      await as.post(`/cms/pages/${page.id}/blocks`, { type: 'SPACER', config: { heightPx: 999 } }),
      422,
      'config.heightPx',
    );

    expectField(
      await as.put('/content/settings', { 'payment.cod_enabled': true }),
      422,
      'payment.cod_enabled',
    );
  });
});

describe('a hero slide’s portrait image for phones (D76, BC-46)', () => {
  const slug = `hero-portrait-${tag}`;
  const pageIds: string[] = [];

  afterAll(async () => {
    await prisma.page.deleteMany({ where: { id: { in: pageIds } } });
  });

  async function upload(name: string, width: number, height: number, red: number) {
    const buffer = await sharp({
      create: { width, height, channels: 3, background: { r: red, g: 96, b: 64 } },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    const { media } = await mediaService.upload({
      buffer,
      originalName: `${name}.jpg`,
      declaredMimeType: 'image/jpeg',
    });
    return media.id;
  }

  /** `label:format` -> `widthxheight` for one resolved image. */
  const sourcesOf = (image: {
    sources: { label: string; format: string; width: number; height: number }[];
  }) =>
    Object.fromEntries(
      image.sources.map((source) => [
        `${source.label}:${source.format}`,
        `${source.width}x${source.height}`,
      ]),
    );

  it('is saved and published with the slide, and rendered with its own renditions until it is gone', async () => {
    const wide = await upload(`hero-wide-${tag}`, 2600, 1300, 140);
    const portrait = await upload(`hero-portrait-${tag}`, 1080, 1350, 90);

    const page = expectOk(await as.post('/cms/pages', { slug, title: 'Hero portrait' }), 201);
    pageIds.push(page.id);
    const slide = { mediaId: wide, mobileMediaId: portrait, headline: 'Made in our own workshop' };
    const hero = { slides: [slide], autoplayMs: 6_000, showDots: true };

    const refused = await as.post(`/cms/pages/${page.id}/blocks`, {
      type: 'HERO_SLIDER',
      config: { ...hero, slides: [{ ...slide, mobileMediaId: 'm'.repeat(41) }] },
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error.details).toMatchObject({ field: 'config.slides.0.mobileMediaId' });

    expectOk(
      await as.post(`/cms/pages/${page.id}/blocks`, { type: 'HERO_SLIDER', config: hero }),
      201,
    );
    expectOk(await as.post(`/cms/pages/${page.id}/publish`));

    const rendered = async () => {
      const response = await request(app).get(`${API}/content/pages/${slug}`);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const block = (
        response.body.data.blocks as { type: string; data: { slides: unknown[] } }[]
      ).find((entry) => entry.type === 'HERO_SLIDER')!;
      return block.data.slides[0] as {
        mobileMediaId: string;
        media: Parameters<typeof sourcesOf>[0] & { id: string };
        mobileMedia: (Parameters<typeof sourcesOf>[0] & { id: string }) | null;
      };
    };

    const shown = await rendered();
    expect(shown.media.id).toBe(wide);
    expect(sourcesOf(shown.media)).toMatchObject({ 'FULL_BLEED:WEBP': '2560x1280' });
    expect(shown.mobileMedia?.id).toBe(portrait);
    expect(sourcesOf(shown.mobileMedia!)).toMatchObject({ 'MOBILE_LARGE:WEBP': '1080x1350' });

    // Gone from the library: the slide falls back to its own image, as for a gone image.
    expectOk(await as.delete(`/media/${portrait}`));
    const after = await rendered();
    expect(after.mobileMedia).toBeNull();
    expect(after.media.id).toBe(wide);
  });

  it('is checked again by the publish gate, like the slide’s image (and a full-width banner’s)', async () => {
    const page = expectOk(
      await as.post('/cms/pages', { slug: `${slug}-gate`, title: 'Hero gate' }),
      201,
    );
    pageIds.push(page.id);
    // Stored before the rule, or by hand: an empty portrait id on each.
    const hero = await prisma.pageBlock.create({
      data: {
        pageId: page.id,
        type: 'HERO_SLIDER',
        position: 0,
        isActive: true,
        configJson: JSON.stringify({
          slides: [{ mediaId: 'media-gate', mobileMediaId: '', headline: 'Gate' }],
          autoplayMs: 6_000,
          showDots: true,
        }),
      },
    });
    const banner = await prisma.pageBlock.create({
      data: {
        pageId: page.id,
        type: 'BANNER_FULL',
        position: 1,
        isActive: true,
        configJson: JSON.stringify({ mediaId: 'media-gate', mobileMediaId: '' }),
      },
    });

    const refused = await as.post(`/cms/pages/${page.id}/publish`);

    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body.error.code).toBe('PAGE_NOT_PUBLISHABLE');
    const blockers = refused.body.error.details.blockers as {
      code: string;
      blockId: string;
      detail: { issues: { path: string }[] };
    }[];
    expect(
      blockers.map((blocker) => [blocker.code, blocker.blockId, blocker.detail.issues[0]?.path]),
    ).toEqual([
      ['BLOCK_INCOMPLETE', hero.id, 'slides.0.mobileMediaId'],
      ['BLOCK_INCOMPLETE', banner.id, 'mobileMediaId'],
    ]);
  });
});

describe('a CMS status change commits with its audit row and its announcement (S1, class 3)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  interface StatusCase {
    entity: string;
    /** Creates a record that is shown, over HTTP; answers its update URL and its version. */
    make(): Promise<{ id: string; url: string; version?: number }>;
    /** The change that takes it off the storefront. */
    off: Record<string, unknown>;
    /** Its status as stored. */
    status(id: string): Promise<unknown>;
    shown: unknown;
    /** The page caches and the storefront follow it through the outbox (`content.changed`). */
    announced: boolean;
  }

  const cases: StatusCase[] = [
    {
      entity: 'Banner',
      async make() {
        const row = expectOk(
          await as.post('/cms/banners', { name: `Status ${tag}`, placement: 'CATEGORY_TOP' }),
          201,
        );
        return { id: row.id, url: `/cms/banners/${row.id}`, version: row.version };
      },
      off: { isActive: false },
      status: async (id) => (await prisma.banner.findUniqueOrThrow({ where: { id } })).isActive,
      shown: true,
      announced: true,
    },
    {
      entity: 'AnnouncementBar',
      async make() {
        const row = expectOk(
          await as.post('/cms/announcements', { message: `Status ${tag}` }),
          201,
        );
        return { id: row.id, url: `/cms/announcements/${row.id}`, version: row.version };
      },
      off: { isActive: false },
      status: async (id) =>
        (await prisma.announcementBar.findUniqueOrThrow({ where: { id } })).isActive,
      shown: true,
      announced: true,
    },
    {
      entity: 'Faq',
      async make() {
        const row = expectOk(
          await as.post('/cms/faqs', { question: `Status ${tag}?`, answer: 'Yes.' }),
          201,
        );
        return { id: row.id, url: `/cms/faqs/${row.id}`, version: row.version };
      },
      off: { isActive: false },
      status: async (id) => (await prisma.faq.findUniqueOrThrow({ where: { id } })).isActive,
      shown: true,
      announced: true,
    },
    {
      entity: 'HelpArticle',
      async make() {
        const shelf = expectOk(
          await as.post('/cms/help/categories', { name: 'Status', slug: `status-${tag}` }),
          201,
        );
        const row = expectOk(
          await as.post('/cms/help/articles', {
            helpCategoryId: shelf.id,
            slug: `status-article-${tag}`,
            title: 'Status',
            bodyMarkdown: 'Shown.',
            status: 'PUBLISHED',
          }),
          201,
        );
        return { id: row.id, url: `/cms/help/articles/${row.id}`, version: row.version };
      },
      off: { status: 'DRAFT' },
      status: async (id) => (await prisma.helpArticle.findUniqueOrThrow({ where: { id } })).status,
      shown: 'PUBLISHED',
      announced: true,
    },
    {
      entity: 'NavigationItem',
      async make() {
        const row = expectOk(
          await as.post('/navigation/MAIN/items', {
            label: `Status ${tag}`,
            type: 'URL',
            url: '/sofas',
            position: 970,
          }),
          201,
        );
        return { id: row.id, url: `/navigation/items/${row.id}` };
      },
      off: { isActive: false },
      status: async (id) =>
        (await prisma.navigationItem.findUniqueOrThrow({ where: { id } })).isActive,
      shown: true,
      // No outbox topic drops the menus yet: their cache drop follows the commit (recorded).
      announced: false,
    },
  ];

  it.each(cases.map((entry) => [entry.entity, entry] as const))(
    'takes a %s off the storefront together with its audit row, or not at all',
    async (_entity, entry) => {
      const { id, url, version } = await entry.make();
      const body = { ...entry.off, ...(version === undefined ? {} : { version }) };
      const announcements = () =>
        prisma.outboxEvent.count({
          where: { topic: 'content.changed', aggregateType: entry.entity, aggregateId: id },
        });
      const auditRows = () =>
        prisma.auditLog.findMany({
          where: { entity: entry.entity, entityId: id, action: 'UPDATE' },
        });
      const before = await announcements();

      // No audit row, no change: the write is refused whole.
      vi.spyOn(auditLogRepository, 'create').mockRejectedValue(new Error('audit table offline'));
      const refused = await as.patch(url, body);
      vi.restoreAllMocks();
      expect(refused.status, JSON.stringify(refused.body)).toBeGreaterThanOrEqual(500);
      expect(await entry.status(id)).toEqual(entry.shown);
      expect(await announcements()).toBe(before);

      // Written, it commits with its row, which says what the status moved from and to.
      expectOk(await as.patch(url, body));
      const [key, value] = Object.entries(entry.off)[0]!;
      expect(await entry.status(id)).toEqual(value);
      const rows = await auditRows();
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]!.changesJson ?? 'null')).toMatchObject({
        before: { [key]: entry.shown },
        after: { [key]: value },
      });
      expect(await announcements()).toBe(entry.announced ? before + 1 : before);
    },
  );
});

describe('a banner, bar or FAQ write announces the pages it changes in its own transaction (A-355, S2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Created = { id: string; version: number };
  let n = 0;
  const unique = (word: string) => `${word} ${tag} ${(n += 1)}`;

  const banner = async (): Promise<Created> =>
    expectOk(
      await as.post('/cms/banners', { name: unique('Announced'), placement: 'CATEGORY_TOP' }),
      201,
    );
  const bar = async (): Promise<Created> =>
    expectOk(await as.post('/cms/announcements', { message: unique('Announced') }), 201);
  const faq = async (): Promise<Created> =>
    expectOk(await as.post('/cms/faqs', { question: unique('Announced?'), answer: 'Yes.' }), 201);
  const faqCategory = async (): Promise<Created> =>
    expectOk(
      await as.post('/cms/faq-categories', {
        name: unique('Announced'),
        slug: unique('announced').replace(/ /g, '-'),
      }),
      201,
    );
  const nothing = async (): Promise<Created> => ({ id: '', version: 0 });

  const cases: {
    write: string;
    entity: string;
    make: () => Promise<Created>;
    send: (row: Created) => request.Test;
    /** What the write changes, as stored. */
    probe: (row: Created) => Promise<unknown>;
    aggregateId?: string;
  }[] = [
    {
      write: 'banner create',
      entity: 'Banner',
      make: nothing,
      send: () => as.post('/cms/banners', { name: unique('New'), placement: 'CATEGORY_TOP' }),
      probe: () => prisma.banner.count(),
    },
    {
      write: 'banner delete',
      entity: 'Banner',
      make: banner,
      send: ({ id }) => as.delete(`/cms/banners/${id}`),
      probe: ({ id }) => prisma.banner.findUnique({ where: { id }, select: { deletedAt: true } }),
    },
    {
      write: 'banner reorder',
      entity: 'Banner',
      make: banner,
      send: ({ id }) => as.post('/cms/banners/reorder', { order: [{ id, position: 77 }] }),
      probe: ({ id }) => prisma.banner.findUnique({ where: { id }, select: { position: true } }),
      aggregateId: 'reorder',
    },
    {
      write: 'bar create',
      entity: 'AnnouncementBar',
      make: nothing,
      send: () => as.post('/cms/announcements', { message: unique('New') }),
      probe: () => prisma.announcementBar.count(),
    },
    {
      write: 'bar delete',
      entity: 'AnnouncementBar',
      make: bar,
      send: ({ id }) => as.delete(`/cms/announcements/${id}`),
      probe: ({ id }) =>
        prisma.announcementBar.findUnique({ where: { id }, select: { deletedAt: true } }),
    },
    {
      write: 'FAQ category create',
      entity: 'FaqCategory',
      make: nothing,
      send: () =>
        as.post('/cms/faq-categories', {
          name: unique('New'),
          slug: unique('new').replace(/ /g, '-'),
        }),
      probe: () => prisma.faqCategory.count(),
    },
    {
      write: 'FAQ category edit',
      entity: 'FaqCategory',
      make: faqCategory,
      send: ({ id, version }) =>
        as.patch(`/cms/faq-categories/${id}`, { isActive: false, version }),
      probe: ({ id }) =>
        prisma.faqCategory.findUnique({ where: { id }, select: { isActive: true } }),
    },
    {
      write: 'FAQ category delete',
      entity: 'FaqCategory',
      make: faqCategory,
      send: ({ id }) => as.delete(`/cms/faq-categories/${id}`),
      probe: ({ id }) =>
        prisma.faqCategory.findUnique({ where: { id }, select: { deletedAt: true } }),
    },
    {
      write: 'FAQ create',
      entity: 'Faq',
      make: nothing,
      send: () => as.post('/cms/faqs', { question: unique('New?'), answer: 'Yes.' }),
      probe: () => prisma.faq.count(),
    },
    {
      write: 'FAQ delete',
      entity: 'Faq',
      make: faq,
      send: ({ id }) => as.delete(`/cms/faqs/${id}`),
      probe: ({ id }) => prisma.faq.findUnique({ where: { id }, select: { deletedAt: true } }),
    },
    {
      write: 'FAQ reorder',
      entity: 'Faq',
      make: faq,
      send: ({ id }) => as.post('/cms/faqs/reorder', { order: [{ id, position: 77 }] }),
      probe: ({ id }) => prisma.faq.findUnique({ where: { id }, select: { position: true } }),
      aggregateId: 'reorder',
    },
  ];

  it.each(cases)('$write', async ({ entity, make, send, probe, aggregateId }) => {
    const row = await make();
    const before = await probe(row);
    const announced = (id: string) =>
      prisma.outboxEvent.count({
        where: { topic: 'content.changed', aggregateType: entity, aggregateId: id },
      });

    // Not announced, not written.
    const refusal = vi
      .spyOn(catalogOutbox, 'content')
      .mockRejectedValue(new Error('outbox table offline'));
    const refused = await send(row);
    refusal.mockRestore();
    expect(refused.status, JSON.stringify(refused.body)).toBeGreaterThanOrEqual(500);
    expect(await probe(row)).toEqual(before);

    const known = aggregateId ?? row.id;
    const earlier = known ? await announced(known) : 0;
    const done = await send(row);
    expect(done.status, JSON.stringify(done.body)).toBeLessThan(300);
    expect(await probe(row)).not.toEqual(before);
    expect(await announced(known || (done.body.data.id as string))).toBe(earlier + 1);
  });
});
