import { randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { BLOCK_REGISTRY } from '@shared/cms/blockRegistry';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { logger } from '../src/config/logger';
import { prisma } from '../src/config/prisma';
import { outbox } from '../src/events/outbox';
import { passwordService } from '../src/modules/auth/password.service';
import { catalogCacheService } from '../src/modules/catalog-admin/catalogCache.service';
import { searchIndexerService } from '../src/modules/storefront/searchIndexer.service';
import { auditLogRepository } from '../src/repositories/auditLog.repository';
import { resetClock, setClock } from '../src/utils/clock';

/**
 * Lead decision D3 (A-052): a CMS page's own fields and blocks are its DRAFT, and everything
 * public - the render, the home page, the resolver, the sitemap, the search documents, the SEO
 * meta and a menu link - reads only the revision the page was last published or scheduled as.
 *
 * Every page here is created over HTTP in this file's own database and named with a run tag.
 */

const app = createApp();
const API = '/api/v1';
const TAG = randomBytes(4).toString('hex');
const PASSWORD = 'Walnut-Rosewood-2031';
const HOUR = 3_600_000;

let token = '';
let sequence = 0;

const as = {
  get: (url: string) =>
    request(app).get(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`),
  post: (url: string, body: object = {}) =>
    request(app).post(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`).send(body),
  patch: (url: string, body: object) =>
    request(app).patch(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`).send(body),
  delete: (url: string) =>
    request(app).delete(`${API}/admin${url}`).set('Authorization', `Bearer ${token}`),
};

function expectOk(response: request.Response, status = 200) {
  expect(response.status, JSON.stringify(response.body).slice(0, 600)).toBe(status);
  return response.body.data;
}

const text = (html: string) => ({
  ...(BLOCK_REGISTRY.RICH_TEXT.defaultConfig as Record<string, unknown>),
  html,
});

interface AdminPage {
  id: string;
  slug: string;
  title: string;
  status: string;
  version: number;
  blocks: { id: string; type: string; config: Record<string, unknown> }[];
}

/** A page with one paragraph, created and published over HTTP. */
async function publishedPage(words: string, type = 'STANDARD'): Promise<AdminPage> {
  sequence += 1;
  const slug = `d3-${TAG}-${sequence}`;
  const created = expectOk(
    await as.post('/cms/pages', { slug, title: `D3 page ${sequence} ${TAG}`, type }),
    201,
  ) as AdminPage;
  expectOk(
    await as.post(`/cms/pages/${created.id}/blocks`, {
      type: 'RICH_TEXT',
      config: text(`<p>${words}</p>`),
    }),
    201,
  );
  return expectOk(await as.post(`/cms/pages/${created.id}/publish`)) as AdminPage;
}

async function draft(id: string): Promise<AdminPage> {
  return expectOk(await as.get(`/cms/pages/${id}`)) as AdminPage;
}

const shown = (slug: string) => request(app).get(`${API}/content/pages/${slug}?device=ALL`);

const resolve = async (path: string) =>
  (await request(app).get(`${API}/catalog/resolve?path=${encodeURIComponent(path)}`)).body.data as {
    type: string;
    entity: { slug: string; name: string } | null;
  };

async function sitemapPaths(): Promise<Set<string>> {
  await catalogCacheService.invalidateCmsPages();
  const response = await request(app).get('/sitemap-pages.xml');
  expect(response.status).toBe(200);
  return new Set(
    [...response.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!).pathname),
  );
}

/** Delivers this page's due activations as the worker's drain would, at `now`. */
async function activate(pageId: string, now: Date): Promise<number> {
  const { deliver } = await import('../src/events/outboxDelivery');
  await outbox.settled();
  const due = await prisma.outboxEvent.findMany({
    where: { topic: 'page.schedule.due', aggregateId: pageId, status: 'PENDING' },
    select: { id: true },
  });
  setClock(now);
  const run = await deliver({
    owner: `d3-${TAG}`,
    includeWorkerOnly: true,
    ids: due.map((row) => row.id),
    now: () => now,
  });
  await outbox.settled();
  await catalogCacheService.invalidateCmsPages();
  return run.delivered;
}

/**
 * A page as the previous release left it (D3): its rows, published or scheduled by that release,
 * with no revision pointer - what every page is between the migration and its snapshot.
 */
async function legacyPage(
  status: string,
  words: string,
  publishedAt: Date | null,
  options: { type?: string; blocks?: { type: string; config: object }[] } = {},
) {
  sequence += 1;
  return prisma.page.create({
    data: {
      slug: `d3-legacy-${TAG}-${sequence}`,
      title: `Legacy ${sequence}`,
      type: options.type ?? 'STANDARD',
      status,
      publishedAt,
      blocks: {
        create: [
          { type: 'RICH_TEXT', position: 0, configJson: JSON.stringify(text(`<p>${words}</p>`)) },
          ...(options.blocks ?? []).map((block, index) => ({
            type: block.type,
            position: index + 1,
            configJson: JSON.stringify(block.config),
          })),
        ],
      },
    },
  });
}

/**
 * The previous release, still serving during the deploy, publishes a change of a page's rows: it
 * writes the rows and its own revision ('published', no content hash), a moment after now.
 */
async function republishAsPreviousRelease(pageId: string, words: string): Promise<void> {
  await prisma.pageBlock.updateMany({
    where: { pageId },
    data: { configJson: JSON.stringify(text(`<p>${words}</p>`)) },
  });
  const version =
    ((await prisma.pageRevision.aggregate({ where: { pageId }, _max: { version: true } }))._max
      .version ?? 0) + 1;
  await prisma.pageRevision.create({
    data: {
      pageId,
      version,
      snapshotJson: '{}',
      note: 'published',
      createdAt: new Date(Date.now() + 1_000),
    },
  });
}

beforeAll(async () => {
  const email = `d3.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  await prisma.adminUser.create({
    data: {
      email,
      name: 'D3 editor',
      status: 'ACTIVE',
      passwordHash: await passwordService.hash(PASSWORD),
      roles: { create: { roleId: role.id } },
    },
  });
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  token = expectOk(login).tokens.accessToken as string;
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetClock();
  await outbox.settled();
});

/* ----------------------------------------------------------- A-052: the gate */

describe('an edit to a published page is not public until it is published (A-052)', () => {
  it('keeps an empty hero slider, an edit and a removal off the storefront', async () => {
    const page = await publishedPage('Version one');
    expect(JSON.stringify((await shown(page.slug)).body.data.blocks)).toContain('Version one');

    // The section 26 example: a slider dragged onto a live page has no slides yet.
    expectOk(
      await as.post(`/cms/pages/${page.id}/blocks`, {
        type: 'HERO_SLIDER',
        config: BLOCK_REGISTRY.HERO_SLIDER.defaultConfig,
      }),
      201,
    );
    const paragraph = (await draft(page.id)).blocks.find((block) => block.type === 'RICH_TEXT')!;
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        config: text('<p>Version two</p>'),
      }),
    );

    const live = await shown(page.slug);
    expect(live.status).toBe(200);
    const types = (live.body.data.blocks as { type: string }[]).map((block) => block.type);
    expect(types).toEqual(['RICH_TEXT']);
    expect(JSON.stringify(live.body.data.blocks)).toContain('Version one');
    expect(JSON.stringify(live.body.data.blocks)).not.toContain('Version two');

    // Removing every block publishes nothing either.
    for (const block of (await draft(page.id)).blocks) {
      expectOk(await as.delete(`/cms/pages/${page.id}/blocks/${block.id}`));
    }
    expect(JSON.stringify((await shown(page.slug)).body.data.blocks)).toContain('Version one');
  });

  it('shows the edit once it is published, and refuses to publish an empty slider', async () => {
    const page = await publishedPage('Before the publish');
    expectOk(
      await as.post(`/cms/pages/${page.id}/blocks`, {
        type: 'HERO_SLIDER',
        config: BLOCK_REGISTRY.HERO_SLIDER.defaultConfig,
      }),
      201,
    );

    const refused = await as.post(`/cms/pages/${page.id}/publish`);
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('PAGE_NOT_PUBLISHABLE');

    const slider = (await draft(page.id)).blocks.find((block) => block.type === 'HERO_SLIDER')!;
    expectOk(await as.delete(`/cms/pages/${page.id}/blocks/${slider.id}`));
    const paragraph = (await draft(page.id)).blocks[0]!;
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        config: text('<p>After the publish</p>'),
      }),
    );
    expect(JSON.stringify((await shown(page.slug)).body.data.blocks)).toContain(
      'Before the publish',
    );

    expectOk(await as.post(`/cms/pages/${page.id}/publish`));
    expect(JSON.stringify((await shown(page.slug)).body.data.blocks)).toContain(
      'After the publish',
    );
  });

  it('keeps a block added to the home page draft off the home page', async () => {
    const before = await request(app).get(`${API}/content/home?device=ALL`);
    expect(before.status).toBe(200);
    const count = (before.body.data.blocks as unknown[]).length;
    // G1: a home page with no blocks would make the comparison below prove nothing.
    expect(count).toBeGreaterThan(5);

    const home = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });
    expectOk(
      await as.post(`/cms/pages/${home.id}/blocks`, {
        type: 'SPACER',
        config: BLOCK_REGISTRY.SPACER.defaultConfig,
      }),
      201,
    );

    const after = await request(app).get(`${API}/content/home?device=ALL`);
    expect((after.body.data.blocks as unknown[]).length).toBe(count);
  });
});

/* ------------------------------------------- D3: every public read is the live one */

describe('every public read is the live revision (D3)', () => {
  it('the resolver, sitemap, search, SEO meta and a menu link keep the live slug and title', async () => {
    const page = await publishedPage('Renamed later');
    const liveSlug = page.slug;
    const liveTitle = page.title;
    const draftSlug = `${page.slug}-renamed`;

    expectOk(
      await as.patch(`/cms/pages/${page.id}`, {
        slug: draftSlug,
        title: `Draft title ${TAG}`,
        version: page.version,
      }),
    );

    // The storefront still opens the live URL, and the draft's URL is not a page yet.
    expect((await shown(liveSlug)).status).toBe(200);
    expect((await shown(draftSlug)).status).toBe(404);

    const resolved = await resolve(`/${liveSlug}`);
    expect(resolved.type).toBe('PAGE');
    expect(resolved.entity!.name).toBe(liveTitle);
    expect((await resolve(`/${draftSlug}`)).type).toBe('NOT_FOUND');

    const sitemap = await sitemapPaths();
    expect(sitemap.has(`/${liveSlug}`)).toBe(true);
    expect(sitemap.has(`/${draftSlug}`)).toBe(false);

    await searchIndexerService.indexPages();
    const document = await prisma.searchDocument.findFirstOrThrow({
      where: { entityType: 'PAGE', entityId: page.id },
    });
    expect(document.title).toBe(liveTitle);
    expect(document.slug).toBe(liveSlug);

    const meta = expectOk(await as.get(`/seo/preview/PAGE/${page.id}`));
    expect(meta.title).toContain(liveTitle);
    expect(meta.canonical).toContain(`/${liveSlug}`);

    const refused = await as.post('/navigation/MAIN/items', {
      label: 'Draft link',
      type: 'PAGE',
      pageSlug: draftSlug,
    });
    expect(refused.status).toBe(422);
    const accepted = expectOk(
      await as.post('/navigation/MAIN/items', {
        label: 'Live link',
        type: 'PAGE',
        pageSlug: liveSlug,
        position: 990,
      }),
      201,
    );
    expect(accepted.url).toBe(`/${liveSlug}`);
    await prisma.navigationItem.delete({ where: { id: accepted.id as string } });
  });

  it('takes an unpublished page off every public read', async () => {
    const page = await publishedPage('Soon gone');
    expectOk(await as.post(`/cms/pages/${page.id}/unpublish`));

    expect((await shown(page.slug)).status).toBe(404);
    expect((await resolve(`/${page.slug}`)).type).toBe('NOT_FOUND');
    expect((await sitemapPaths()).has(`/${page.slug}`)).toBe(false);
    expect(await prisma.page.findUniqueOrThrow({ where: { id: page.id } })).toMatchObject({
      status: 'DRAFT',
      publishedRevisionId: null,
      liveSlug: null,
    });
  });
});

/* --------------------------------------------------- A-101: the window and the home page */

describe('the home page and the sitemap honour the live window (A-101)', () => {
  it('a home page whose window has not started or has ended does not replace the live one', async () => {
    const seeded = await prisma.page.findUniqueOrThrow({ where: { slug: 'home' } });
    const later = await publishedPage('A home page for later', 'HOME');
    const ended = await publishedPage('A home page that ended', 'HOME');
    await prisma.page.update({
      where: { id: later.id },
      data: { publishedAt: new Date(Date.now() + 7 * 24 * HOUR) },
    });
    await prisma.page.update({
      where: { id: ended.id },
      data: {
        publishedAt: new Date(Date.now() - 2 * HOUR),
        expiresAt: new Date(Date.now() - HOUR),
      },
    });

    const home = await request(app).get(`${API}/content/home?device=ALL`);
    expect(home.status).toBe(200);
    expect(home.body.data.id).toBe(seeded.id);
  });

  it('lists a live page whose changes are scheduled, at its live URL', async () => {
    const page = await publishedPage('Live while changes wait');
    const scheduled = expectOk(
      await as.post(`/cms/pages/${page.id}/schedule`, {
        scheduledAt: new Date(Date.now() + 2 * HOUR).toISOString(),
      }),
    );
    expect(scheduled.status).toBe('SCHEDULED');

    expect((await shown(page.slug)).status).toBe(200);
    expect((await sitemapPaths()).has(`/${page.slug}`)).toBe(true);
  });
});

/* ------------------------------------------------------------ D3: scheduling */

describe('a schedule freezes the draft and makes it live at its time (D3)', () => {
  it('keeps a live page live until its scheduled revision goes live', async () => {
    const page = await publishedPage('Showing now');
    const paragraph = (await draft(page.id)).blocks[0]!;
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        config: text('<p>Showing from tomorrow</p>'),
      }),
    );
    const at = new Date(Date.now() + 2 * HOUR);
    expectOk(await as.post(`/cms/pages/${page.id}/schedule`, { scheduledAt: at.toISOString() }));

    // Edited after scheduling: the frozen revision, not this, is what goes live.
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        config: text('<p>Never scheduled</p>'),
      }),
    );
    expect(JSON.stringify((await shown(page.slug)).body.data.blocks)).toContain('Showing now');

    expect(await activate(page.id, new Date(at.getTime() + 60_000))).toBe(1);

    const live = JSON.stringify((await shown(page.slug)).body.data.blocks);
    expect(live).toContain('Showing from tomorrow');
    expect(live).not.toContain('Never scheduled');
    expect(await prisma.page.findUniqueOrThrow({ where: { id: page.id } })).toMatchObject({
      status: 'PUBLISHED',
      scheduledRevisionId: null,
    });
  });

  it('shows a first-time scheduled page only from its time', async () => {
    sequence += 1;
    const slug = `d3-${TAG}-${sequence}`;
    const created = expectOk(await as.post('/cms/pages', { slug, title: 'Scheduled first' }), 201);
    expectOk(
      await as.post(`/cms/pages/${created.id}/blocks`, {
        type: 'RICH_TEXT',
        config: text('<p>Opening soon</p>'),
      }),
      201,
    );
    const at = new Date(Date.now() + HOUR);
    expectOk(await as.post(`/cms/pages/${created.id}/schedule`, { scheduledAt: at.toISOString() }));
    expect((await shown(slug)).status).toBe(404);

    expect(await activate(created.id, new Date(at.getTime() + 1_000))).toBe(1);

    expect((await shown(slug)).status).toBe(200);
  });
});

/* -------------------------------------------- S1: the status write and its audit row */

describe('a publication change commits with its audit row (S1)', () => {
  it('rolls the publish back when its audit row cannot be written', async () => {
    sequence += 1;
    const slug = `d3-${TAG}-${sequence}`;
    const created = expectOk(await as.post('/cms/pages', { slug, title: 'Audited' }), 201);
    expectOk(
      await as.post(`/cms/pages/${created.id}/blocks`, {
        type: 'RICH_TEXT',
        config: text('<p>Audited</p>'),
      }),
      201,
    );

    vi.spyOn(auditLogRepository, 'create').mockRejectedValue(new Error('audit table offline'));
    const response = await as.post(`/cms/pages/${created.id}/publish`);
    expect(response.status).toBeGreaterThanOrEqual(500);
    vi.restoreAllMocks();

    expect((await prisma.page.findUniqueOrThrow({ where: { id: created.id } })).status).toBe(
      'DRAFT',
    );
    expect((await shown(slug)).status).toBe(404);

    expectOk(await as.post(`/cms/pages/${created.id}/publish`));
    const rows = await prisma.auditLog.findMany({
      where: { entity: 'Page', entityId: created.id, severity: 'CRITICAL' },
    });
    expect(rows.map((row) => JSON.parse(row.meta ?? '{}').status)).toEqual(['PUBLISHED']);
  });
});

/* ------------------------------------------------- S3: parallel writers on MySQL */

describe('parallel publishes and edits keep the live revision whole (S1, S3)', () => {
  it('freezes the draft either before or after a racing block add, never half of it', async () => {
    const page = await publishedPage('Raced');

    const writes = await Promise.allSettled([
      as.post(`/cms/pages/${page.id}/publish`),
      as.post(`/cms/pages/${page.id}/blocks`, {
        type: 'RICH_TEXT',
        config: text('<p>Racing block</p>'),
      }),
      as.post(`/cms/pages/${page.id}/publish`),
      as.post(`/cms/pages/${page.id}/blocks`, {
        type: 'SPACER',
        config: BLOCK_REGISTRY.SPACER.defaultConfig,
      }),
      as.post(`/cms/pages/${page.id}/publish`),
    ]);
    for (const write of writes) {
      expect(write.status).toBe('fulfilled');
      const response = (write as PromiseFulfilledResult<request.Response>).value;
      expect(response.status, JSON.stringify(response.body)).toBeLessThan(300);
    }

    const row = await prisma.page.findUniqueOrThrow({ where: { id: page.id } });
    const revision = await prisma.pageRevision.findUniqueOrThrow({
      where: { id: row.publishedRevisionId! },
    });
    const frozen = (JSON.parse(revision.snapshotJson) as { blocks: { type: string }[] }).blocks;
    const types = frozen.map((block) => block.type).sort();
    // The draft at some instant: the first paragraph, with each racing block wholly in or out.
    expect(types.filter((type) => type === 'RICH_TEXT').length).toBeGreaterThanOrEqual(1);
    expect(frozen.length).toBeGreaterThanOrEqual(1);
    expect(frozen.length).toBeLessThanOrEqual(3);
    expect(row.liveSlug).toBe(page.slug);
  });

  it('ends a publish racing an unpublish in one whole state', async () => {
    for (let round = 0; round < 4; round += 1) {
      const page = await publishedPage(`Round ${round}`);
      const [first, second] = await Promise.all([
        as.post(`/cms/pages/${page.id}/unpublish`),
        as.post(`/cms/pages/${page.id}/publish`),
      ]);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      expect(second.status, JSON.stringify(second.body)).toBe(200);

      const row = await prisma.page.findUniqueOrThrow({ where: { id: page.id } });
      if (row.status === 'DRAFT') {
        expect(row).toMatchObject({ publishedRevisionId: null, liveSlug: null });
        expect((await shown(page.slug)).status).toBe(404);
      } else {
        expect(row.status).toBe('PUBLISHED');
        expect(row.publishedRevisionId).not.toBeNull();
        expect(row.liveSlug).toBe(page.slug);
        expect((await shown(page.slug)).status).toBe(200);
      }
    }
  });

  it('gives the last place under the block cap to one of five adds sent at once (A-241)', async () => {
    sequence += 1;
    const page = expectOk(
      await as.post('/cms/pages', { slug: `d3-${TAG}-${sequence}`, title: `Capped ${TAG}` }),
      201,
    ) as AdminPage;
    const spacer = BLOCK_REGISTRY.SPACER.defaultConfig as Record<string, unknown>;
    // One place left: a SPACER has no per-type cap, so only the page's cap can refuse.
    await prisma.pageBlock.createMany({
      data: Array.from({ length: env.CMS_MAX_BLOCKS_PER_PAGE - 1 }, (_, position) => ({
        pageId: page.id,
        type: 'SPACER',
        position,
        configJson: JSON.stringify(spacer),
      })),
    });
    await outbox.settled();

    /**
     * Transactions waiting for a lock on a Page row in this file's database, read live
     * (PROJECT_CONTEXT §34). Counted once each: a queue of waiters reports a row per lock ahead.
     */
    const pageLockWaits = async (): Promise<number> => {
      const [row] = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(DISTINCT w.REQUESTING_ENGINE_TRANSACTION_ID) AS n
        FROM performance_schema.data_lock_waits w
        JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
        WHERE l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = 'Page'`;
      return Number(row?.n ?? 0);
    };

    // A transaction of the test's own holds the page row, so the five adds all reach the lock
    // every block write takes first (`pageService.writeBlocks`) and wait there together, none of
    // them having counted yet; it lets go once MySQL shows all five waiting. Each then counts
    // after the one before it has written - the cap is counted under that lock, or it is not.
    const RACERS = 5;
    let waiting = 0;
    let answers: Promise<request.Response[]> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM Page WHERE id = ${page.id} FOR UPDATE`;
        answers = Promise.all(
          Array.from({ length: RACERS }, () =>
            as
              .post(`/cms/pages/${page.id}/blocks`, { type: 'SPACER', config: spacer })
              .then((answer) => answer),
          ),
        );
        for (const stop = Date.now() + 10_000; waiting < RACERS && Date.now() < stop;) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          waiting = await pageLockWaits();
        }
      },
      { timeout: 20_000 },
    );
    const responses = await answers!;

    expect(waiting).toBe(RACERS);
    expect(
      responses.map((response) => response.status).sort(),
      JSON.stringify(responses.map((response) => response.body.error ?? null)),
    ).toEqual([201, 422, 422, 422, 422]);
    for (const refused of responses.filter((response) => response.status === 422)) {
      expect(refused.body.error).toMatchObject({
        code: 'VALIDATION_ERROR',
        message: `A page may hold at most ${env.CMS_MAX_BLOCKS_PER_PAGE} blocks`,
        details: { max: env.CMS_MAX_BLOCKS_PER_PAGE },
      });
    }
    expect(await prisma.pageBlock.count({ where: { pageId: page.id } })).toBe(
      env.CMS_MAX_BLOCKS_PER_PAGE,
    );
  });

  it('holds a block turned into another type to that type’s cap, as an add is (A-241 class)', async () => {
    const page = await publishedPage('One hero only');
    const hero = BLOCK_REGISTRY.HERO_SLIDER;
    expect(hero.maxPerPage).toBe(1);
    expectOk(
      await as.post(`/cms/pages/${page.id}/blocks`, {
        type: 'HERO_SLIDER',
        config: hero.defaultConfig,
      }),
      201,
    );
    const paragraph = (await draft(page.id)).blocks.find((block) => block.type === 'RICH_TEXT')!;

    const turned = await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
      type: 'HERO_SLIDER',
      config: hero.defaultConfig,
    });
    expect(turned.status, JSON.stringify(turned.body)).toBe(422);
    expect(turned.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'A page may have at most 1 HERO_SLIDER block(s)',
      details: { type: 'HERO_SLIDER', count: 2, max: 1, field: 'type' },
    });
    const after = await draft(page.id);
    expect(after.blocks.map((block) => block.type).sort()).toEqual(['HERO_SLIDER', 'RICH_TEXT']);

    // The hero itself may still be edited, and the paragraph turned into a type with room.
    const heroBlock = after.blocks.find((block) => block.type === 'HERO_SLIDER')!;
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${heroBlock.id}`, {
        type: 'HERO_SLIDER',
        config: hero.defaultConfig,
      }),
    );
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        type: 'SPACER',
        config: BLOCK_REGISTRY.SPACER.defaultConfig,
      }),
    );
    expect((await draft(page.id)).blocks.map((block) => block.type).sort()).toEqual([
      'HERO_SLIDER',
      'SPACER',
    ]);
  });
});

/* ----------------------------------------------------- the post-deploy snapshot */

describe('the deploy snapshot gives the previous release pages their live revision (D3)', () => {
  it('snapshots what the previous release showed, once, and takes up its later publish', async () => {
    const { pagePublicationService } = await import('../src/modules/cms/pagePublication.service');
    const published = await legacyPage('PUBLISHED', 'Live under the old release', new Date());
    const scheduled = await legacyPage(
      'SCHEDULED',
      'Scheduled under the old release',
      new Date(Date.now() + HOUR),
    );
    // The previous release unpublished a page the snapshot had already given a revision.
    const unpublished = await legacyPage('PUBLISHED', 'Unpublished by the old release', new Date());

    // Before its snapshot a page is shown from its rows, as the previous release showed it.
    expect(JSON.stringify((await shown(published.slug)).body.data.blocks)).toContain(
      'Live under the old release',
    );

    const first = await pagePublicationService.snapshotLegacyPages({ batchSize: 2 });
    expect(first.live).toBeGreaterThanOrEqual(2);
    expect(first.scheduled).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify((await shown(published.slug)).body.data.blocks)).toContain(
      'Live under the old release',
    );
    expect((await shown(scheduled.slug)).status).toBe(404);
    expect(
      (await prisma.page.findUniqueOrThrow({ where: { id: scheduled.id } })).scheduledRevisionId,
    ).not.toBeNull();

    const again = await pagePublicationService.snapshotLegacyPages();
    expect(again).toMatchObject({ live: 0, scheduled: 0, cleared: 0 });

    // During the deploy window the previous release published a change of its rows, writing its
    // own revision (no content hash), and unpublished another page.
    await republishAsPreviousRelease(published.id, 'Republished by the old release');
    await prisma.page.update({ where: { id: unpublished.id }, data: { status: 'DRAFT' } });

    const after = await pagePublicationService.snapshotLegacyPages();
    expect(after).toMatchObject({ live: 1, cleared: 1 });
    await catalogCacheService.invalidateCmsPages();
    expect(JSON.stringify((await shown(published.slug)).body.data.blocks)).toContain(
      'Republished by the old release',
    );
    expect(await prisma.page.findUniqueOrThrow({ where: { id: unpublished.id } })).toMatchObject({
      publishedRevisionId: null,
      liveSlug: null,
    });
    expect(await pagePublicationService.snapshotLegacyPages()).toMatchObject({
      live: 0,
      scheduled: 0,
      cleared: 0,
    });
  });
});

/* ---------------------------------- D3: no snapshot yet - the rows, as they were served */

describe('a page not yet given its revision is served from its rows (D3)', () => {
  const formKey = `d3-rows-form-${TAG}`;
  const submit = () =>
    request(app)
      .post(`${API}/enquiries`)
      .send({ formKey, name: 'Asha Rao', email: `asha.rows.${TAG}@example.com` });

  it('renders, resolves, is listed and found as before, and the same from its revision', async () => {
    const { pagePublicationService } = await import('../src/modules/cms/pagePublication.service');
    const words = `Served from its rows ${TAG}`;
    const page = await legacyPage('PUBLISHED', words, new Date(Date.now() - HOUR), {
      blocks: [
        {
          type: 'LEAD_FORM_CTA',
          config: {
            ...(BLOCK_REGISTRY.LEAD_FORM_CTA.defaultConfig as Record<string, unknown>),
            leadFormKey: formKey,
            headline: 'Talk to us',
            buttonLabel: 'Ask',
          },
        },
      ],
    });
    const home = await legacyPage('PUBLISHED', `A home page from its rows ${TAG}`, new Date(), {
      type: 'HOME',
    });
    const due = await legacyPage('SCHEDULED', 'Scheduled and due', new Date(Date.now() - 60_000));
    const waiting = await legacyPage('SCHEDULED', 'Not due yet', new Date(Date.now() + HOUR));
    const warn = vi.spyOn(logger, 'warn');

    /** Every public read of these pages, caches dropped first. */
    const read = async () => {
      await catalogCacheService.invalidateCmsPages();
      const rendered = await shown(page.slug);
      await searchIndexerService.indexPages();
      return {
        status: rendered.status,
        page: rendered.body.data as Record<string, unknown>,
        home: (await request(app).get(`${API}/content/home?device=ALL`)).body.data as {
          id: string;
        },
        resolved: await resolve(`/${page.slug}`),
        listed: (await sitemapPaths()).has(`/${page.slug}`),
        document: await prisma.searchDocument.findFirst({
          where: { entityType: 'PAGE', entityId: page.id },
          select: { title: true, slug: true, bodyText: true, checksum: true },
        }),
        meta: expectOk(await as.get(`/seo/preview/PAGE/${page.id}`)) as Record<string, unknown>,
        due: (await shown(due.slug)).status,
        waiting: (await shown(waiting.slug)).status,
      };
    };

    const fromRows = await read();
    expect(fromRows.status).toBe(200);
    expect(fromRows.page).toMatchObject({ id: page.id, slug: page.slug, title: page.title });
    expect(JSON.stringify(fromRows.page.blocks)).toContain(words);
    expect(fromRows.home.id).toBe(home.id);
    expect(fromRows.resolved).toMatchObject({
      type: 'PAGE',
      entity: { slug: page.slug, name: page.title },
    });
    expect(fromRows.listed).toBe(true);
    expect(fromRows.document).toMatchObject({ title: page.title, slug: page.slug });
    expect(fromRows.document!.bodyText).toContain(words);
    expect(fromRows.meta).toMatchObject({ noIndex: false });
    expect(String(fromRows.meta.canonical)).toContain(`/${page.slug}`);
    expect([fromRows.due, fromRows.waiting]).toEqual([200, 404]);
    // The form its rows show is a form customers are offered.
    expect((await submit()).status).toBe(201);
    // The admin says what customers see: live, and nothing waiting to be published.
    expect(expectOk(await as.get(`/cms/pages/${page.id}`))).toMatchObject({
      state: 'LIVE',
      hasUnpublishedChanges: false,
    });
    // Logged once at warn, however many reads served it.
    const warned = warn.mock.calls.filter(
      ([context]) => (context as { pageId?: string } | undefined)?.pageId === page.id,
    );
    expect(warned).toHaveLength(1);

    const settled = await pagePublicationService.snapshotLegacyPages();
    expect(settled.live).toBeGreaterThanOrEqual(3);
    expect(await prisma.page.findUniqueOrThrow({ where: { id: page.id } })).toMatchObject({
      publishedRevisionId: expect.any(String),
      liveSlug: page.slug,
    });

    // Served from its revision now, and nothing a customer sees has changed.
    expect(await read()).toEqual(fromRows);
    expect((await submit()).status).toBe(201);

    expectOk(await as.post(`/cms/pages/${home.id}/unpublish`));
  });

  it('keeps a staff edit to it off the storefront until it is published', async () => {
    const words = `Shown before the edit ${TAG}`;
    const page = await legacyPage('PUBLISHED', words, new Date(Date.now() - HOUR));
    const paragraph = (await draft(page.id)).blocks[0]!;

    // The write takes the rows customers see as the page's live revision first, then edits.
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        config: text('<p>Edited after the deploy</p>'),
      }),
    );
    const renamed = expectOk(
      await as.patch(`/cms/pages/${page.id}`, {
        title: `Retitled after the deploy ${TAG}`,
        version: (await draft(page.id)).version,
      }),
    );
    expect(renamed).toMatchObject({ hasUnpublishedChanges: true, state: 'LIVE' });

    await catalogCacheService.invalidateCmsPages();
    const live = (await shown(page.slug)).body.data as { title: string; blocks: unknown };
    expect(live.title).toBe(page.title);
    expect(JSON.stringify(live.blocks)).toContain(words);
    expect(JSON.stringify(live.blocks)).not.toContain('Edited after the deploy');

    expectOk(await as.post(`/cms/pages/${page.id}/publish`));
    const published = (await shown(page.slug)).body.data as { title: string; blocks: unknown };
    expect(published.title).toBe(`Retitled after the deploy ${TAG}`);
    expect(JSON.stringify(published.blocks)).toContain('Edited after the deploy');
  });

  it("takes up the previous release's publish during the deploy before a staff edit, never the edit", async () => {
    const { pagePublicationService } = await import('../src/modules/cms/pagePublication.service');
    const page = await legacyPage('PUBLISHED', 'First under the old release', new Date());
    await pagePublicationService.snapshotLegacyPages();
    await republishAsPreviousRelease(page.id, 'Republished during the deploy');

    const paragraph = (await draft(page.id)).blocks[0]!;
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        config: text('<p>A staff draft</p>'),
      }),
    );

    const shownNow = async () => {
      await catalogCacheService.invalidateCmsPages();
      return JSON.stringify((await shown(page.slug)).body.data.blocks);
    };
    expect(await shownNow()).toContain('Republished during the deploy');
    expect(await shownNow()).not.toContain('A staff draft');

    // A later snapshot finds nothing of the previous release's left, and never takes the draft.
    await pagePublicationService.snapshotLegacyPages();
    expect(await shownNow()).not.toContain('A staff draft');
  });
});

/* -------------------------------------- D3: the cms-snapshot-live job settles them */

describe('the cms-snapshot-live job gives such pages their revision without a person (D3)', () => {
  it('settles a page the previous release published, then finds nothing and logs that at debug', async () => {
    const { scheduledJobs } = await import('../src/jobs/definitions');
    const { runJob } = await import('../src/jobs/jobRunner');
    const job = scheduledJobs().find((entry) => entry.code === 'cms-snapshot-live');
    expect(job, 'cms-snapshot-live is not offered').toBeDefined();

    const words = `Settled by the job ${TAG}`;
    const page = await legacyPage('PUBLISHED', words, new Date(Date.now() - HOUR));
    const info = vi.spyOn(logger, 'info');
    const debug = vi.spyOn(logger, 'debug');
    const completed = (spy: typeof info) =>
      spy.mock.calls.filter(
        ([context, message]) =>
          message === 'job run completed' &&
          (context as { job?: string }).job === 'cms-snapshot-live',
      ).length;

    const first = await runJob(job!, { force: true });
    expect(first.ran).toBe(true);
    expect(first.result).toMatchObject({ failed: 0 });
    expect((first.result as { live: number }).live).toBeGreaterThanOrEqual(1);
    expect(await prisma.page.findUniqueOrThrow({ where: { id: page.id } })).toMatchObject({
      publishedRevisionId: expect.any(String),
      liveSlug: page.slug,
    });
    expect(completed(info)).toBe(1);
    await catalogCacheService.invalidateCmsPages();
    expect(JSON.stringify((await shown(page.slug)).body.data.blocks)).toContain(words);

    // Every page settled: the next run is one read that finds nothing, logged at debug.
    const idle = await runJob(job!, { force: true });
    expect(idle.result).toEqual({ visited: 0, live: 0, scheduled: 0, cleared: 0, failed: 0 });
    expect(completed(debug)).toBe(1);
    expect(completed(info)).toBe(1);
  });
});

/* ------------------------------------- D3: unpublished changes and Discard changes */

describe('a live page says it has unpublished changes, and they can be discarded (D3)', () => {
  it('reports hasUnpublishedChanges and the actions it allows, from draft to live and back', async () => {
    sequence += 1;
    const created = expectOk(
      await as.post('/cms/pages', { slug: `d3-${TAG}-${sequence}`, title: 'Changes' }),
      201,
    );
    expect(created).toMatchObject({
      hasUnpublishedChanges: false,
      allowedActions: ['PUBLISH', 'SCHEDULE'],
    });

    expectOk(
      await as.post(`/cms/pages/${created.id}/blocks`, {
        type: 'RICH_TEXT',
        config: text('<p>First words</p>'),
      }),
      201,
    );
    const published = expectOk(await as.post(`/cms/pages/${created.id}/publish`));
    expect(published).toMatchObject({
      hasUnpublishedChanges: false,
      allowedActions: ['PUBLISH', 'SCHEDULE', 'UNPUBLISH'],
    });

    const edited = expectOk(
      await as.post(`/cms/pages/${created.id}/blocks`, {
        type: 'SPACER',
        config: BLOCK_REGISTRY.SPACER.defaultConfig,
      }),
      201,
    );
    expect(edited).toMatchObject({
      hasUnpublishedChanges: true,
      allowedActions: ['PUBLISH', 'SCHEDULE', 'UNPUBLISH', 'DISCARD_CHANGES'],
    });
    const listed = expectOk(await as.get(`/cms/pages?q=d3-${TAG}-${sequence}`)) as {
      id: string;
      hasUnpublishedChanges: boolean;
    }[];
    expect(listed.find((row) => row.id === created.id)?.hasUnpublishedChanges).toBe(true);

    // Scheduled: the frozen revision is the one the draft is compared with.
    const scheduled = expectOk(
      await as.post(`/cms/pages/${created.id}/schedule`, {
        scheduledAt: new Date(Date.now() + HOUR).toISOString(),
      }),
    );
    expect(scheduled.hasUnpublishedChanges).toBe(false);
  });

  it('Discard changes puts the live revision back into the draft, and can itself be undone', async () => {
    const page = await publishedPage('The published words');
    const paragraph = (await draft(page.id)).blocks[0]!;
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        config: text('<p>Words nobody will publish</p>'),
      }),
    );
    expectOk(
      await as.post(`/cms/pages/${page.id}/blocks`, {
        type: 'SPACER',
        config: BLOCK_REGISTRY.SPACER.defaultConfig,
      }),
      201,
    );
    const renamed = expectOk(
      await as.patch(`/cms/pages/${page.id}`, {
        title: `Unpublished title ${TAG}`,
        version: (await draft(page.id)).version,
      }),
    );

    const discarded = expectOk(await as.post(`/cms/pages/${page.id}/discard`));
    expect(discarded).toMatchObject({ title: page.title, hasUnpublishedChanges: false });
    expect(discarded.blocks.map((block: { id: string }) => block.id)).toEqual([paragraph.id]);
    expect(JSON.stringify(discarded.blocks)).toContain('The published words');
    expect(JSON.stringify((await shown(page.slug)).body.data.blocks)).toContain(
      'The published words',
    );

    // An editor still holding the version from before the discard is told to reload.
    const stale = await as.patch(`/cms/pages/${page.id}`, {
      title: 'Stale',
      version: renamed.version,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_RESOURCE');

    // The discarded draft was kept as a revision, so restoring it undoes the discard.
    const revisions = expectOk(await as.get(`/cms/pages/${page.id}/revisions`)) as {
      version: number;
      note: string;
    }[];
    expect(revisions[0]!.note).toBe('draft before discarding changes');

    const rows = await prisma.auditLog.findMany({
      where: { entity: 'Page', entityId: page.id, action: 'UPDATE' },
    });
    expect(rows.some((row) => JSON.parse(row.meta ?? '{}').change === 'CHANGES_DISCARDED')).toBe(
      true,
    );

    // Nothing left to discard: the same answer again, not an error.
    expect(expectOk(await as.post(`/cms/pages/${page.id}/discard`)).version).toBe(
      discarded.version,
    );
  });

  it('refuses to discard a page that has never been published', async () => {
    sequence += 1;
    const created = expectOk(
      await as.post('/cms/pages', { slug: `d3-${TAG}-${sequence}`, title: 'Never live' }),
      201,
    );
    const refused = await as.post(`/cms/pages/${created.id}/discard`);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'NO_PUBLISHED_REVISION',
      details: { id: created.id },
    });
  });
});

/* ----------------------------------------------- D3: a slug change and its URL */

describe('a renamed page keeps its live URL until it is published, then redirects (D3)', () => {
  const redirectsFrom = (slug: string) =>
    prisma.slugRedirect.findMany({ where: { entityType: 'PAGE', fromSlug: slug } });

  it('writes the redirect when the new slug goes live, not when the draft is renamed', async () => {
    const page = await publishedPage('Moving house');
    const next = `${page.slug}-moved`;
    expectOk(await as.patch(`/cms/pages/${page.id}`, { slug: next, version: page.version }));

    expect(await redirectsFrom(page.slug)).toEqual([]);
    expect((await resolve(`/${page.slug}`)).type).toBe('PAGE');

    expectOk(await as.post(`/cms/pages/${page.id}/publish`));

    const redirects = await redirectsFrom(page.slug);
    expect(redirects).toMatchObject([{ toSlug: next, entityId: page.id }]);
    const old = await request(app).get(
      `${API}/catalog/resolve?path=${encodeURIComponent(`/${page.slug}`)}`,
    );
    expect(old.body.data).toMatchObject({ type: 'REDIRECT', redirectTo: `/${next}` });
    expect((await shown(next)).status).toBe(200);
  });

  it("reserves a live page's URL and a scheduled slug while its draft is renamed", async () => {
    const live = await publishedPage('Holding its address');
    expectOk(
      await as.patch(`/cms/pages/${live.id}`, { slug: `${live.slug}-new`, version: live.version }),
    );

    sequence += 1;
    const other = expectOk(
      await as.post('/cms/pages', { slug: `d3-${TAG}-${sequence}`, title: 'Another page' }),
      201,
    );
    const taken = await as.patch(`/cms/pages/${other.id}`, {
      slug: live.slug,
      version: other.version,
    });
    expect(taken.status).toBe(409);
    expect(taken.body.error).toMatchObject({
      code: 'SLUG_TAKEN',
      details: { field: 'slug', slug: live.slug, pageId: live.id, heldAs: 'LIVE' },
    });
    const created = await as.post('/cms/pages', { slug: live.slug, title: 'A third page' });
    expect(created.status).toBe(409);
    expect(created.body.error.code).toBe('SLUG_TAKEN');

    // Scheduled under a new slug, then renamed again: the scheduled slug stays held.
    const scheduledSlug = `${live.slug}-new`;
    expectOk(
      await as.post(`/cms/pages/${live.id}/schedule`, {
        scheduledAt: new Date(Date.now() + HOUR).toISOString(),
      }),
    );
    expectOk(
      await as.patch(`/cms/pages/${live.id}`, {
        slug: `${live.slug}-later`,
        version: (await draft(live.id)).version,
      }),
    );
    const held = await as.patch(`/cms/pages/${other.id}`, {
      slug: scheduledSlug,
      version: other.version,
    });
    expect(held.status).toBe(409);
    expect(held.body.error.details).toMatchObject({ field: 'slug', heldAs: 'SCHEDULED' });
  });

  it('a scheduled rename goes live at its time and redirects then', async () => {
    const page = await publishedPage('Renamed on a schedule');
    const next = `${page.slug}-scheduled`;
    expectOk(await as.patch(`/cms/pages/${page.id}`, { slug: next, version: page.version }));
    const at = new Date(Date.now() + HOUR);
    expectOk(await as.post(`/cms/pages/${page.id}/schedule`, { scheduledAt: at.toISOString() }));
    expect(await redirectsFrom(page.slug)).toEqual([]);

    expect(await activate(page.id, new Date(at.getTime() + 1_000))).toBe(1);

    expect((await shown(next)).status).toBe(200);
    expect(await redirectsFrom(page.slug)).toMatchObject([{ toSlug: next, entityId: page.id }]);
  });
});

/* ----------------------------------------- A-074: restore, the sanitiser and versions */

describe('restoring a revision fills the draft through today\u2019s rules (A-074)', () => {
  const HOST = `maps-${TAG}.example.test`;
  const setIframeHosts = async (hosts: string) =>
    expectOk(
      await request(app)
        .put(`${API}/admin/content/settings`)
        .set('Authorization', `Bearer ${token}`)
        .send({ 'cms.whitelisted_iframe_hosts': hosts }),
    );

  it('strips an iframe whose host was removed from the allowlist since', async () => {
    await setIframeHosts(`www.youtube.com,${HOST}`);
    try {
      sequence += 1;
      const created = expectOk(
        await as.post('/cms/pages', { slug: `d3-${TAG}-${sequence}`, title: 'Embedded map' }),
        201,
      );
      const withMap = expectOk(
        await as.post(`/cms/pages/${created.id}/blocks`, {
          type: 'CUSTOM_HTML',
          config: { html: `<p>Find us</p><iframe src="https://${HOST}/embed"></iframe>` },
        }),
        201,
      );
      // G1: the iframe was allowed when it was saved, or stripping it later proves nothing.
      expect(JSON.stringify(withMap.blocks[0].config)).toContain(HOST);
      const published = expectOk(await as.post(`/cms/pages/${created.id}/publish`));
      const revisions = expectOk(await as.get(`/cms/pages/${published.id}/revisions`)) as {
        version: number;
      }[];

      await setIframeHosts('www.youtube.com');
      const restored = expectOk(
        await as.post(`/cms/pages/${created.id}/revisions/${revisions[0]!.version}/restore`),
      );

      const block = restored.blocks[0] as { config: { html: string }; rawConfig: { html: string } };
      expect(block.config.html).toContain('Find us');
      expect(block.config.html).not.toContain(HOST);
      // What the editor wrote is kept, so they can see what was removed.
      expect(block.rawConfig.html).toContain(HOST);
    } finally {
      await setIframeHosts('www.youtube.com,www.youtube-nocookie.com,player.vimeo.com');
    }
  });

  it('restores into the draft only: no redirect and no change to the live page until a publish', async () => {
    const page = await publishedPage('Restored later');
    const versions = (
      expectOk(await as.get(`/cms/pages/${page.id}/revisions`)) as { version: number }[]
    ).map((revision) => revision.version);
    const renamed = `${page.slug}-second`;
    expectOk(await as.patch(`/cms/pages/${page.id}`, { slug: renamed, version: page.version }));
    const paragraph = (await draft(page.id)).blocks[0]!;
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        config: text('<p>The second version</p>'),
      }),
    );
    expectOk(await as.post(`/cms/pages/${page.id}/publish`));
    const redirectsBefore = await prisma.slugRedirect.count({ where: { entityId: page.id } });

    const restored = expectOk(
      await as.post(`/cms/pages/${page.id}/revisions/${versions[0]}/restore`),
    );
    expect(restored).toMatchObject({ slug: page.slug, hasUnpublishedChanges: true });
    expect(JSON.stringify(restored.blocks)).toContain('Restored later');

    // The live page is untouched, and no redirect was written for a slug that is not live.
    expect(JSON.stringify((await shown(renamed)).body.data.blocks)).toContain('The second version');
    expect(await prisma.slugRedirect.count({ where: { entityId: page.id } })).toBe(redirectsBefore);
    expect(
      await prisma.slugRedirect.count({ where: { entityType: 'PAGE', fromSlug: renamed } }),
    ).toBe(0);

    expectOk(await as.post(`/cms/pages/${page.id}/publish`));
    expect(JSON.stringify((await shown(page.slug)).body.data.blocks)).toContain('Restored later');
    expect(
      await prisma.slugRedirect.findFirst({ where: { entityType: 'PAGE', fromSlug: renamed } }),
    ).toMatchObject({ toSlug: page.slug });
  });

  it('refuses a revision whose blocks today\u2019s rules no longer accept', async () => {
    const page = await publishedPage('Holding a strange block');
    const latest = await prisma.pageRevision.findFirstOrThrow({
      where: { pageId: page.id },
      orderBy: { version: 'desc' },
    });
    const snapshot = JSON.parse(latest.snapshotJson) as { blocks: Record<string, unknown>[] };
    snapshot.blocks.push({ ...snapshot.blocks[0], id: undefined, type: 'BLOCK_FROM_THE_FUTURE' });
    await prisma.pageRevision.create({
      data: {
        pageId: page.id,
        version: latest.version + 1,
        snapshotJson: JSON.stringify(snapshot),
        note: 'from a newer release',
      },
    });

    const refused = await as.post(`/cms/pages/${page.id}/revisions/${latest.version + 1}/restore`);
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'REVISION_NOT_RESTORABLE',
      details: { version: latest.version + 1 },
    });
    expect(JSON.stringify(refused.body.error.details.blocks)).toContain('BLOCK_FROM_THE_FUTURE');
  });

  it('versions a block, so a second edit from the same version is refused', async () => {
    const page = await publishedPage('Versioned block');
    const block = (await draft(page.id)).blocks[0] as AdminPage['blocks'][number] & {
      version: number;
    };
    expect(block.version).toBe(0);

    const first = expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${block.id}`, {
        config: text('<p>First editor</p>'),
        version: block.version,
      }),
    );
    expect(first.blocks[0].version).toBe(1);

    const second = await as.patch(`/cms/pages/${page.id}/blocks/${block.id}`, {
      config: text('<p>Second editor</p>'),
      version: block.version,
    });
    expect(second.status).toBe(409);
    expect(second.body.error).toMatchObject({
      code: 'STALE_RESOURCE',
      details: { entity: 'PageBlock', id: block.id, currentVersion: 1 },
    });
    expect(JSON.stringify((await draft(page.id)).blocks)).toContain('First editor');
  });
});

/* ------------------------------------------------- D3: pruning keeps what is pointed at */

describe('revision pruning never deletes the live or the scheduled revision (D3)', () => {
  it('keeps both however many newer revisions push them out of the newest window', async () => {
    const page = await publishedPage('Pinned live words');
    const paragraph = (await draft(page.id)).blocks[0]!;
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        config: text('<p>Pinned scheduled words</p>'),
      }),
    );
    const at = new Date(Date.now() + HOUR);
    expectOk(await as.post(`/cms/pages/${page.id}/schedule`, { scheduledAt: at.toISOString() }));
    const pinned = await prisma.page.findUniqueOrThrow({ where: { id: page.id } });
    const liveVersion = (
      await prisma.pageRevision.findUniqueOrThrow({ where: { id: pinned.publishedRevisionId! } })
    ).version;

    // Each restore keeps the draft it replaces as a newer revision.
    for (let round = 0; round < env.CMS_MAX_REVISIONS; round += 1) {
      expectOk(await as.post(`/cms/pages/${page.id}/revisions/${liveVersion}/restore`));
    }

    const kept = await prisma.pageRevision.findMany({
      where: { pageId: page.id },
      select: { id: true },
    });
    const keptIds = kept.map((row) => row.id);
    // G1: the window really was overrun, or keeping the two proves nothing.
    expect(kept.length).toBe(env.CMS_MAX_REVISIONS + 2);
    expect(keptIds).toContain(pinned.publishedRevisionId);
    expect(keptIds).toContain(pinned.scheduledRevisionId);
    expect(JSON.stringify((await shown(page.slug)).body.data.blocks)).toContain(
      'Pinned live words',
    );

    expect(await activate(page.id, new Date(at.getTime() + 1_000))).toBe(1);
    expect(JSON.stringify((await shown(page.slug)).body.data.blocks)).toContain(
      'Pinned scheduled words',
    );
  });
});

/* -------------------------------------------- D3: media usage counts frozen revisions */

describe('media usage counts the live and the scheduled revision, not only the draft (D3)', () => {
  it('keeps an image removed from the draft in use while a frozen revision shows it', async () => {
    const [liveImage, scheduledImage] = await prisma.media.findMany({
      where: { kind: 'IMAGE', status: 'READY', deletedAt: null },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
    // G1: two real images, or the usage rows below prove nothing.
    expect(scheduledImage).toBeDefined();
    const usedBy = async (pageId: string) =>
      (
        await prisma.mediaUsage.findMany({
          where: { usageType: 'CMS_PAGE', entityId: pageId },
          select: { mediaId: true },
        })
      )
        .map((row) => row.mediaId)
        .sort();
    const picture = (mediaId: string) => ({
      type: 'IMAGE_WITH_TEXT',
      config: { mediaId, imagePosition: 'LEFT', headline: 'A picture', body: 'Of the workshop.' },
    });

    const page = await publishedPage('Pictured');
    const shownPicture = expectOk(
      await as.post(`/cms/pages/${page.id}/blocks`, picture(liveImage!.id)),
      201,
    );
    expectOk(await as.post(`/cms/pages/${page.id}/publish`));
    const liveBlock = shownPicture.blocks.find(
      (block: { type: string }) => block.type === 'IMAGE_WITH_TEXT',
    );

    // Removed from the draft only: customers still see it, so it is still in use.
    expectOk(await as.delete(`/cms/pages/${page.id}/blocks/${liveBlock.id}`));
    expect(await usedBy(page.id)).toEqual([liveImage!.id]);

    // A scheduled revision's image counts too, while the draft no longer has it.
    const scheduledPicture = expectOk(
      await as.post(`/cms/pages/${page.id}/blocks`, picture(scheduledImage!.id)),
      201,
    );
    expectOk(
      await as.post(`/cms/pages/${page.id}/schedule`, {
        scheduledAt: new Date(Date.now() + HOUR).toISOString(),
      }),
    );
    const waiting = scheduledPicture.blocks.find(
      (block: { type: string; config: { mediaId?: string } }) =>
        block.config.mediaId === scheduledImage!.id,
    );
    expectOk(await as.delete(`/cms/pages/${page.id}/blocks/${waiting.id}`));
    expect(await usedBy(page.id)).toEqual([liveImage!.id, scheduledImage!.id].sort());

    // Published without either: neither is this page's any more.
    expectOk(await as.post(`/cms/pages/${page.id}/publish`));
    expect(await usedBy(page.id)).toEqual([]);
  });
});

/* --------------------------------- A-101, BC-53 (UX-34): publish means live now */

describe('publish means live now, an ended window is refused, the answer says the state (A-101, BC-53)', () => {
  const DAY = 24 * HOUR;
  const near = (iso: string | null, instant: Date) =>
    iso !== null && Math.abs(Date.parse(iso) - instant.getTime()) < 60_000;

  it('replaces a stored future start with now (schedule, unpublish, publish: it renders)', async () => {
    sequence += 1;
    const created = expectOk(
      await as.post('/cms/pages', { slug: `d3-${TAG}-${sequence}`, title: 'Published early' }),
      201,
    );
    expectOk(
      await as.post(`/cms/pages/${created.id}/blocks`, {
        type: 'RICH_TEXT',
        config: text('<p>Early</p>'),
      }),
      201,
    );
    expectOk(
      await as.post(`/cms/pages/${created.id}/schedule`, {
        scheduledAt: new Date(Date.now() + 7 * DAY).toISOString(),
      }),
    );
    expectOk(await as.post(`/cms/pages/${created.id}/unpublish`));

    const published = expectOk(await as.post(`/cms/pages/${created.id}/publish`));
    // A-101: the page renders at once (it used to wait for the old date).
    expect((await shown(created.slug)).status).toBe(200);
    expect(near(published.publishedAt, new Date())).toBe(true);
    expect(published).toMatchObject({ status: 'PUBLISHED', state: 'LIVE', liveUntil: null });
    expect(near(published.liveFrom, new Date())).toBe(true);
  });

  it('refuses a window that has already ended, unless the request clears or moves its end', async () => {
    const page = await publishedPage('An ended offer');
    const endedAt = new Date(Date.now() - DAY);
    await prisma.page.update({
      where: { id: page.id },
      data: { publishedAt: new Date(Date.now() - 3 * DAY), expiresAt: endedAt },
    });

    const refused = await as.post(`/cms/pages/${page.id}/publish`);
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({
      code: 'PUBLISH_WINDOW_ENDED',
      details: { field: 'expiresAt', endedAt: endedAt.toISOString() },
    });
    // The words a person reads carry the end in India's time.
    expect(refused.body.error.message).toContain('IST');
    expect(expectOk(await as.get(`/cms/pages/${page.id}`)).state).toBe('ENDED');

    const until = new Date(Date.now() + 2 * DAY);
    const moved = expectOk(
      await as.post(`/cms/pages/${page.id}/publish`, { expiresAt: until.toISOString() }),
    );
    expect(moved).toMatchObject({ state: 'LIVE', liveUntil: until.toISOString() });
    expect((await shown(page.slug)).status).toBe(200);

    const cleared = expectOk(await as.post(`/cms/pages/${page.id}/publish`, { expiresAt: null }));
    expect(cleared).toMatchObject({ state: 'LIVE', liveUntil: null, expiresAt: null });
  });

  it('says what each answer leaves the page as: scheduled, live, not live', async () => {
    sequence += 1;
    const created = expectOk(
      await as.post('/cms/pages', { slug: `d3-${TAG}-${sequence}`, title: 'Stated' }),
      201,
    );
    expect(created).toMatchObject({ state: 'NOT_LIVE', liveFrom: null, liveUntil: null });
    expectOk(
      await as.post(`/cms/pages/${created.id}/blocks`, {
        type: 'RICH_TEXT',
        config: text('<p>Stated</p>'),
      }),
      201,
    );

    const from = new Date(Date.now() + DAY);
    const until = new Date(Date.now() + 3 * DAY);
    const scheduled = expectOk(
      await as.post(`/cms/pages/${created.id}/schedule`, {
        scheduledAt: from.toISOString(),
        expiresAt: until.toISOString(),
      }),
    );
    expect(scheduled).toMatchObject({
      state: 'SCHEDULED',
      liveFrom: from.toISOString(),
      liveUntil: until.toISOString(),
    });

    const unpublished = expectOk(await as.post(`/cms/pages/${created.id}/unpublish`));
    expect(unpublished.state).toBe('NOT_LIVE');

    // A schedule whose end has already passed is refused too.
    const ended = await as.post(`/cms/pages/${created.id}/schedule`, {
      scheduledAt: new Date(Date.now() - 3 * DAY).toISOString(),
      expiresAt: new Date(Date.now() - DAY).toISOString(),
    });
    expect(ended.status).toBe(422);
    expect(ended.body.error.code).toBe('PUBLISH_WINDOW_ENDED');
  });

  it('reads a date or a time without a zone as India time (S4)', async () => {
    const page = await publishedPage('Scheduled by date');
    const zone = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      const byDate = expectOk(
        await as.post(`/cms/pages/${page.id}/schedule`, {
          scheduledAt: '2030-01-01',
          expiresAt: '2030-01-31',
        }),
      );
      // 00:00 IST on 1 January, and the whole IST day of 31 January kept.
      expect(byDate.scheduledAt).toBe('2029-12-31T18:30:00.000Z');
      expect(byDate.expiresAt).toBe('2030-01-31T18:30:00.000Z');

      const byTime = expectOk(
        await as.post(`/cms/pages/${page.id}/schedule`, { scheduledAt: '2030-01-01T10:00' }),
      );
      expect(byTime.scheduledAt).toBe('2030-01-01T04:30:00.000Z');
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

/* ------------------------------ BC-60 (UX-63), BC-57 (UX-56): block edits and the page */

describe('a block edit moves the page and leaves its audit row, in one transaction (BC-60, BC-57)', () => {
  const rowsFor = async (pageId: string) =>
    (
      await prisma.auditLog.findMany({
        where: { entity: 'Page', entityId: pageId },
        orderBy: { createdAt: 'asc' },
      })
    )
      .map((row) => JSON.parse(row.meta ?? '{}') as Record<string, unknown>)
      .filter((meta) => typeof meta.blockId === 'string');
  const updatedAt = async (id: string) =>
    (await prisma.page.findUniqueOrThrow({ where: { id } })).updatedAt.getTime();
  const pause = () => new Promise((resolve) => setTimeout(resolve, 15));

  it('adding, editing, moving and removing a block each name the page and the block', async () => {
    const page = await publishedPage('Audited blocks');
    const paragraph = (await draft(page.id)).blocks[0]!;

    let before = await updatedAt(page.id);
    await pause();
    const added = expectOk(
      await as.post(`/cms/pages/${page.id}/blocks`, {
        type: 'SPACER',
        config: BLOCK_REGISTRY.SPACER.defaultConfig,
      }),
      201,
    );
    expect(added.hasUnpublishedChanges).toBe(true);
    expect(await updatedAt(page.id)).toBeGreaterThan(before);
    const spacer = (added.blocks as { id: string; type: string }[]).find(
      (block) => block.type === 'SPACER',
    )!;

    before = await updatedAt(page.id);
    await pause();
    expectOk(
      await as.patch(`/cms/pages/${page.id}/blocks/${paragraph.id}`, {
        config: text('<p>Edited words</p>'),
      }),
    );
    expect(await updatedAt(page.id)).toBeGreaterThan(before);

    before = await updatedAt(page.id);
    await pause();
    expectOk(
      await as.post(`/cms/pages/${page.id}/blocks/reorder`, {
        order: [
          { id: spacer.id, position: 0 },
          { id: paragraph.id, position: 1 },
        ],
      }),
    );
    expect(await updatedAt(page.id)).toBeGreaterThan(before);

    before = await updatedAt(page.id);
    await pause();
    expectOk(await as.delete(`/cms/pages/${page.id}/blocks/${spacer.id}`));
    expect(await updatedAt(page.id)).toBeGreaterThan(before);

    const rows = await rowsFor(page.id);
    expect(rows.map((meta) => [meta.change, meta.blockId, meta.blockType])).toEqual([
      ['BLOCK_ADDED', paragraph.id, 'RICH_TEXT'],
      ['BLOCK_ADDED', spacer.id, 'SPACER'],
      ['BLOCK_EDITED', paragraph.id, 'RICH_TEXT'],
      ['BLOCK_MOVED', spacer.id, 'SPACER'],
      ['BLOCK_MOVED', paragraph.id, 'RICH_TEXT'],
      ['BLOCK_REMOVED', spacer.id, 'SPACER'],
    ]);
    for (const meta of rows) expect(meta).toMatchObject({ slug: page.slug, title: page.title });
  });

  it('writes nothing when its audit row cannot be written', async () => {
    const page = await publishedPage('Audit or nothing');
    const blocks = (await draft(page.id)).blocks.length;

    vi.spyOn(auditLogRepository, 'create').mockRejectedValue(new Error('audit table offline'));
    const response = await as.post(`/cms/pages/${page.id}/blocks`, {
      type: 'SPACER',
      config: BLOCK_REGISTRY.SPACER.defaultConfig,
    });
    vi.restoreAllMocks();

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect((await draft(page.id)).blocks.length).toBe(blocks);
  });
});

/* --------------------- S1 sibling: a page's own writes commit with their audit row too */

describe("a page's create, edit, duplicate and delete commit with their audit row (S1)", () => {
  interface PageWrite {
    action: 'CREATE' | 'UPDATE' | 'DELETE';
    /** Sends the write against a fresh page, with a slug no page holds. */
    send: (page: AdminPage, slug: string) => Promise<request.Response>;
    /** The page row the write would leave, read straight from the database. */
    effect: (page: AdminPage, slug: string) => Promise<unknown>;
    auditedId: (page: AdminPage, answer: request.Response) => string;
    meta: (page: AdminPage, slug: string) => Record<string, unknown>;
  }

  const writes: [string, PageWrite][] = [
    [
      'creating a page',
      {
        action: 'CREATE',
        send: (_page, slug) => as.post('/cms/pages', { slug, title: 'Audited create' }),
        effect: (_page, slug) => prisma.page.findFirst({ where: { slug }, select: { id: true } }),
        auditedId: (_page, answer) => answer.body.data.id as string,
        meta: (_page, slug) => ({ slug }),
      },
    ],
    [
      'editing a page',
      {
        action: 'UPDATE',
        send: (page) =>
          as.patch(`/cms/pages/${page.id}`, { title: `Edited ${TAG}`, version: page.version }),
        effect: async (page) =>
          (await prisma.page.findUniqueOrThrow({ where: { id: page.id } })).title ===
          `Edited ${TAG}`
            ? 'edited'
            : null,
        auditedId: (page) => page.id,
        meta: (page) => ({ slug: page.slug }),
      },
    ],
    [
      'duplicating a page',
      {
        action: 'CREATE',
        send: (page, slug) =>
          as.post(`/cms/pages/${page.id}/duplicate`, { slug, title: 'Audited copy' }),
        effect: (_page, slug) => prisma.page.findFirst({ where: { slug }, select: { id: true } }),
        auditedId: (_page, answer) => answer.body.data.id as string,
        meta: (page) => ({ duplicatedFrom: page.id }),
      },
    ],
    [
      'deleting a page',
      {
        action: 'DELETE',
        send: (page) => as.delete(`/cms/pages/${page.id}`),
        effect: async (page) =>
          (await prisma.page.findUniqueOrThrow({ where: { id: page.id } })).deletedAt,
        auditedId: (page) => page.id,
        meta: (page) => ({ slug: page.slug }),
      },
    ],
  ];

  it.each(writes)(
    '%s writes nothing when its audit row cannot be written',
    async (_name, write) => {
      sequence += 1;
      const page = expectOk(
        await as.post('/cms/pages', { slug: `d3-${TAG}-${sequence}`, title: 'Audit or nothing' }),
        201,
      ) as AdminPage;
      sequence += 1;
      const slug = `d3-${TAG}-${sequence}`;

      vi.spyOn(auditLogRepository, 'create').mockRejectedValue(new Error('audit table offline'));
      const refused = await write.send(page, slug);
      vi.restoreAllMocks();

      expect(refused.status).toBeGreaterThanOrEqual(500);
      expect(await write.effect(page, slug)).toBeNull();

      // Once the audit table is back, the same write lands with exactly one row naming the page.
      const answer = await write.send(page, slug);
      expect(answer.status, JSON.stringify(answer.body).slice(0, 400)).toBeLessThan(300);
      expect(await write.effect(page, slug)).not.toBeNull();
      const id = write.auditedId(page, answer);
      const rows = await prisma.auditLog.findMany({
        where: { entity: 'Page', entityId: id, action: write.action },
      });
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]!.meta ?? '{}')).toMatchObject(write.meta(page, slug));
    },
  );
});

/* -------------------------- D3 sibling: a lead form a page offers is the live page's */

describe('an enquiry form offered by a page block is offered by the live page (D3)', () => {
  const submit = (formKey: string) =>
    request(app)
      .post(`${API}/enquiries`)
      .send({ formKey, name: 'Asha Rao', email: `asha.${TAG}.${formKey}@example.com` });
  const cta = (leadFormKey: string) => ({
    type: 'LEAD_FORM_CTA',
    config: {
      ...(BLOCK_REGISTRY.LEAD_FORM_CTA.defaultConfig as Record<string, unknown>),
      leadFormKey,
      headline: 'Talk to us',
      buttonLabel: 'Ask',
    },
  });

  it('refuses a form only a draft offers, and keeps one a live page still shows', async () => {
    const draftOnly = `d3-draft-form-${TAG}`;
    sequence += 1;
    const unpublished = expectOk(
      await as.post('/cms/pages', { slug: `d3-${TAG}-${sequence}`, title: 'Unpublished form' }),
      201,
    );
    expectOk(await as.post(`/cms/pages/${unpublished.id}/blocks`, cta(draftOnly)), 201);
    expect((await submit(draftOnly)).status).toBe(422);

    const liveForm = `d3-live-form-${TAG}`;
    const page = await publishedPage('A page with a form');
    const added = expectOk(await as.post(`/cms/pages/${page.id}/blocks`, cta(liveForm)), 201);
    // Not offered until the page that shows it is published.
    expect((await submit(liveForm)).status).toBe(422);
    expectOk(await as.post(`/cms/pages/${page.id}/publish`));
    expect((await submit(liveForm)).status).toBe(201);

    // Removed from the draft only: customers still see the form, so it is still accepted.
    const block = (added.blocks as { id: string; type: string }[]).find(
      (entry) => entry.type === 'LEAD_FORM_CTA',
    )!;
    expectOk(await as.delete(`/cms/pages/${page.id}/blocks/${block.id}`));
    expect((await submit(liveForm)).status).toBe(201);
  });
});
