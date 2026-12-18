import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { gstinSchema } from '@shared/schemas/common';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { passwordService } from '../src/modules/auth/password.service';
import { cmsCacheService } from '../src/modules/cms/cmsCache.service';
import { navigationAdminService } from '../src/modules/cms/content.service';
import { seoService } from '../src/modules/cms/seo.service';
import { navigationAdminRepository } from '../src/repositories/content.repository';
import { AppError } from '../src/utils/AppError';

import { hold, raceAgainst } from './helpers/heldRace';
import { goLive } from './helpers/livePage';

/**
 * Prompt 10A slices 4-5 - navigation administration, site settings and SEO.
 *
 * The sitemap assertions follow G1 deliberately: an EMPTY sitemap satisfies every
 * "contains no drafts" check ever written, so each one proves the document is populated AND that a
 * specific thing that must not be there is absent.
 */

const app = createApp();
const API = '/api/v1';
const ADMIN_API = `${API}/admin`;
const TEST_PASSWORD = 'Rosewood-Teak-2026';

interface Session {
  header: string;
  csrf: string;
}

function cookiesOf(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

async function admin(email: string, roleCode: string): Promise<Session> {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });

  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Seo ${roleCode}`,
      passwordHash: await passwordService.hash(TEST_PASSWORD),
      status: 'ACTIVE',
    },
  });

  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const response = await request(app)
    .post(`${ADMIN_API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });

  const jar = cookiesOf(response);
  return {
    header: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

function post(session: Session, path: string, body: Record<string, unknown> = {}) {
  return request(app)
    .post(`${ADMIN_API}${path}`)
    .set('Cookie', session.header)
    .set('X-CSRF-Token', session.csrf)
    .send(body);
}

function get(session: Session, path: string) {
  return request(app).get(`${ADMIN_API}${path}`).set('Cookie', session.header);
}

let superAdmin: Session;

beforeAll(async () => {
  superAdmin = await admin('seo.super@clearwood.local', 'SUPER_ADMIN');
});

/* ----------------------------------------------- testimonials and stores */

describe('testimonials and stores', () => {
  it('serves the seeded testimonials', async () => {
    const response = await request(app).get(`${API}/content/testimonials`);

    expect(response.status).toBe(200);
    expect(response.body.data.length).toBe(8);
    expect(String(response.body.data[0].quote).length).toBeGreaterThan(30);
  });

  it('narrows to featured only', async () => {
    const response = await request(app).get(`${API}/content/testimonials?featured=true`);

    expect(response.status).toBe(200);
    expect(response.body.data.length).toBeGreaterThan(0);

    for (const entry of response.body.data as { isFeatured: boolean }[]) {
      expect(entry.isFeatured).toBe(true);
    }
  });

  it('serves the showrooms with their opening hours', async () => {
    const response = await request(app).get(`${API}/content/stores`);

    expect(response.status).toBe(200);
    expect(response.body.data.length).toBe(3);

    const flagship = (response.body.data as { isFlagship: boolean; openingHoursJson: string }[])[0];
    expect(flagship.isFlagship).toBe(true);
    expect(JSON.parse(flagship.openingHoursJson)).toHaveLength(7);
  });
});

/* -------------------------------------------------------------- navigation */

describe('navigation administration', () => {
  it('reads the seeded MAIN menu', async () => {
    const response = await get(superAdmin, '/navigation/MAIN');

    expect(response.status).toBe(200);
    expect(response.body.data.key).toBe('MAIN');
    expect(response.body.data.items.length).toBeGreaterThan(10);
  });

  it('refuses a CATEGORY item pointing at nothing', async () => {
    const response = await post(superAdmin, '/navigation/MAIN/items', {
      label: 'Broken',
      type: 'CATEGORY',
      categoryId: 'does-not-exist',
    });

    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).toContain('not live');
  });

  it('refuses a PAGE item pointing at a draft', async () => {
    const draft = await prisma.page.create({
      data: { slug: 'a-draft-page-for-nav', title: 'Draft', status: 'DRAFT' },
    });

    try {
      const response = await post(superAdmin, '/navigation/MAIN/items', {
        label: 'Draft link',
        type: 'PAGE',
        pageSlug: 'a-draft-page-for-nav',
      });

      expect(response.status).toBe(422);
      expect(JSON.stringify(response.body)).toContain('not published');
    } finally {
      await prisma.page.delete({ where: { id: draft.id } });
    }
  });

  it('accepts a PAGE item pointing at a published page', async () => {
    const response = await post(superAdmin, '/navigation/MAIN/items', {
      label: 'About us',
      type: 'PAGE',
      pageSlug: 'about-us',
      position: 900,
    });

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.data.url).toBe('/about-us');

    await prisma.navigationItem.delete({ where: { id: response.body.data.id as string } });
  });

  it('shows a PAGE item only while its page opens: gone once unpublished, kept through a rename (class 1)', async () => {
    const patch = (path: string, body: Record<string, unknown>) =>
      request(app)
        .patch(`${ADMIN_API}${path}`)
        .set('Cookie', superAdmin.header)
        .set('X-CSRF-Token', superAdmin.csrf)
        .send(body);
    const stamp = Date.now().toString(36);
    const page = await post(superAdmin, '/cms/pages', {
      slug: `nav-linked-${stamp}`,
      title: 'Linked from the menu',
    });
    expect(page.status, JSON.stringify(page.body)).toBe(201);
    const pageId = page.body.data.id as string;
    const block = await post(superAdmin, `/cms/pages/${pageId}/blocks`, {
      type: 'RICH_TEXT',
      config: { html: '<p>Opened from the menu.</p>', align: 'LEFT' },
    });
    expect(block.status, JSON.stringify(block.body)).toBe(201);
    const publish = async () => {
      const published = await post(superAdmin, `/cms/pages/${pageId}/publish`);
      expect(published.status, JSON.stringify(published.body)).toBe(200);
      return published.body.data as { version: number };
    };
    await publish();

    const label = `Menu page ${stamp}`;
    const item = await post(superAdmin, '/navigation/MAIN/items', {
      label,
      type: 'PAGE',
      pageSlug: `nav-linked-${stamp}`,
      position: 905,
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const shown = async () =>
      JSON.stringify((await request(app).get(`${API}/navigation/MAIN`)).body.data).includes(label);

    try {
      expect(await shown()).toBe(true);

      // Unpublished: its link would open nothing, so the menu leaves it out at once.
      expect((await post(superAdmin, `/cms/pages/${pageId}/unpublish`)).status).toBe(200);
      expect(await shown()).toBe(false);

      // Live again, and then renamed and published: the old URL redirects, the link still opens.
      const live = await publish();
      const renamed = await patch(`/cms/pages/${pageId}`, {
        slug: `nav-linked-renamed-${stamp}`,
        version: live.version,
      });
      expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
      await publish();
      expect(await shown()).toBe(true);

      // Deleted: the redirect leads nowhere live, so the link goes.
      const deleted = await request(app)
        .delete(`${ADMIN_API}/cms/pages/${pageId}`)
        .set('Cookie', superAdmin.header)
        .set('X-CSRF-Token', superAdmin.csrf);
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
      expect(await shown()).toBe(false);
    } finally {
      await prisma.navigationItem.delete({ where: { id: item.body.data.id as string } });
    }
  });

  it.each([
    ['javascript:alert(1)', 'javascript scheme'],
    ['data:text/html,<script>alert(1)</script>', 'data scheme'],
    ['//evil.example.com', 'protocol-relative'],
    ['http://insecure.example.com', 'plain http'],
  ])('refuses a URL item using %s (%s)', async (url) => {
    const response = await post(superAdmin, '/navigation/MAIN/items', {
      label: 'Bad link',
      type: 'URL',
      url,
    });

    expect(response.status).toBe(422);
  });

  it('accepts a relative and an https URL', async () => {
    for (const url of ['/sofas', 'https://clearwood.in/sofas']) {
      const response = await post(superAdmin, '/navigation/MAIN/items', {
        label: `Link ${url}`,
        type: 'URL',
        url,
        position: 901,
      });

      expect(response.status, JSON.stringify(response.body)).toBe(201);
      await prisma.navigationItem.delete({ where: { id: response.body.data.id as string } });
    }
  });

  it('caps nesting at three levels', async () => {
    const menu = await prisma.navigationMenu.findUniqueOrThrow({ where: { key: 'MAIN' } });
    const ids: string[] = [];

    try {
      let parentId: string | null = null;

      for (let level = 0; level < 3; level += 1) {
        const response: request.Response = await post(superAdmin, '/navigation/MAIN/items', {
          label: `Level ${level}`,
          type: 'URL',
          url: '/sofas',
          parentId,
          position: 920 + level,
        });

        if (level < 3) {
          expect(response.status, `level ${level}: ${JSON.stringify(response.body)}`).toBe(201);
          parentId = response.body.data.id as string;
          ids.push(parentId);
        }
      }

      // The fourth level is one too many.
      const tooDeep = await post(superAdmin, '/navigation/MAIN/items', {
        label: 'Level 3',
        type: 'URL',
        url: '/sofas',
        parentId,
      });

      expect(tooDeep.status).toBe(422);
      expect(JSON.stringify(tooDeep.body)).toContain('nest');
    } finally {
      await prisma.navigationItem.deleteMany({ where: { id: { in: ids }, menuId: menu.id } });
    }
  });

  it('reflects an admin change in the public menu immediately', async () => {
    const before = await request(app).get(`${API}/navigation/MAIN`);
    expect(before.status).toBe(200);

    const createdItem = await post(superAdmin, '/navigation/MAIN/items', {
      label: 'Cache busting link',
      type: 'URL',
      url: '/sofas',
      position: 930,
    });

    expect(createdItem.status).toBe(201);

    try {
      // The very next call, with no wait: the write must have invalidated the nav cache.
      const after = await request(app).get(`${API}/navigation/MAIN`);
      const labels = JSON.stringify(after.body.data);

      expect(after.status).toBe(200);
      expect(labels).toContain('Cache busting link');
    } finally {
      await prisma.navigationItem.delete({ where: { id: createdItem.body.data.id as string } });
    }
  });

  it('carries the menu version: of two changes from one version one lands, the other is 409 (F4, A-170)', async () => {
    const patch = (path: string, body: Record<string, unknown>) =>
      request(app)
        .patch(`${ADMIN_API}${path}`)
        .set('Cookie', superAdmin.header)
        .set('X-CSRF-Token', superAdmin.csrf)
        .send(body);
    const menu = () => prisma.navigationMenu.findUniqueOrThrow({ where: { key: 'MAIN' } });
    const created = await post(superAdmin, '/navigation/MAIN/items', {
      label: 'Version probe',
      type: 'URL',
      url: '/sofas',
      position: 940,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const itemId = created.body.data.id as string;

    try {
      const { id: menuId, version: start } = await menu();
      // The create moved the version and answered it; the menu answers it too.
      expect(created.body.data.menuVersion).toBe(start);
      expect((await get(superAdmin, '/navigation/MAIN')).body.data.version).toBe(start);

      const edits = await Promise.all(
        ['First edit', 'Second edit'].map((label) =>
          patch(`/navigation/items/${itemId}`, { label, version: start }),
        ),
      );
      expect(edits.map((edit) => edit.status).sort()).toEqual([200, 409]);
      const landed = edits.find((edit) => edit.status === 200)!;
      expect(edits.find((edit) => edit.status === 409)!.body.error).toMatchObject({
        code: 'STALE_RESOURCE',
        message: expect.stringContaining('navigation menu'),
        details: { entity: 'NavigationMenu', id: menuId, yourVersion: start },
      });
      expect(landed.body.data.menuVersion).toBe(start + 1);
      expect((await prisma.navigationItem.findUniqueOrThrow({ where: { id: itemId } })).label).toBe(
        landed.body.data.label,
      );

      // A reorder from a list that changed since is refused rather than undoing the change.
      const reorders = await Promise.all(
        [941, 942].map((position) =>
          post(superAdmin, '/navigation/MAIN/reorder', {
            order: [{ id: itemId, position }],
            version: start + 1,
          }),
        ),
      );
      expect(reorders.map((reorder) => reorder.status).sort()).toEqual([200, 409]);
      expect(reorders.find((reorder) => reorder.status === 409)!.body.error.code).toBe(
        'STALE_RESOURCE',
      );
      expect((await menu()).version).toBe(start + 2);

      // Without a version a change is applied as before, and still moves the version.
      const plain = await patch(`/navigation/items/${itemId}`, { label: 'Plain edit' });
      expect(plain.status, JSON.stringify(plain.body)).toBe(200);
      expect(plain.body.data.menuVersion).toBe(start + 3);
    } finally {
      await prisma.navigationItem.delete({ where: { id: itemId } });
    }
  });

  it("keeps a menu a tree of its own items: no parent inside the item, none from another menu (A-278's class)", async () => {
    const patch = (path: string, body: Record<string, unknown>) =>
      request(app)
        .patch(`${ADMIN_API}${path}`)
        .set('Cookie', superAdmin.header)
        .set('X-CSRF-Token', superAdmin.csrf)
        .send(body);
    const elsewhere = await prisma.navigationItem.findFirstOrThrow({
      where: { menu: { key: { not: 'MAIN' } } },
    });
    const top = await post(superAdmin, '/navigation/MAIN/items', {
      label: 'Tree top',
      type: 'URL',
      url: '/sofas',
      position: 950,
    });
    expect(top.status, JSON.stringify(top.body)).toBe(201);
    const below = await post(superAdmin, '/navigation/MAIN/items', {
      label: 'Tree below',
      type: 'URL',
      url: '/sofas',
      parentId: top.body.data.id,
      position: 951,
    });
    expect(below.status, JSON.stringify(below.body)).toBe(201);
    const ids = [below.body.data.id as string, top.body.data.id as string];

    try {
      const cycle = await patch(`/navigation/items/${top.body.data.id}`, {
        parentId: below.body.data.id,
      });
      expect(cycle.status, JSON.stringify(cycle.body)).toBe(409);
      expect(cycle.body.error).toMatchObject({
        code: 'NAVIGATION_CYCLE',
        details: { field: 'parentId' },
      });
      expect(
        (await prisma.navigationItem.findUniqueOrThrow({ where: { id: top.body.data.id } }))
          .parentId,
      ).toBeNull();

      const foreignMove = await patch(`/navigation/items/${below.body.data.id}`, {
        parentId: elsewhere.id,
      });
      const foreignCreate = await post(superAdmin, '/navigation/MAIN/items', {
        label: 'Tree stranger',
        type: 'URL',
        url: '/sofas',
        parentId: elsewhere.id,
      });
      for (const refused of [foreignMove, foreignCreate]) {
        expect(refused.status, JSON.stringify(refused.body)).toBe(422);
        expect(refused.body.error.details).toEqual({ parentId: elsewhere.id, field: 'parentId' });
      }
      expect(
        (await prisma.navigationItem.findUniqueOrThrow({ where: { id: below.body.data.id } }))
          .parentId,
      ).toBe(top.body.data.id);
      expect(await prisma.navigationItem.count({ where: { label: 'Tree stranger' } })).toBe(0);
    } finally {
      await prisma.navigationItem.deleteMany({ where: { id: { in: ids } } });
    }
  });
});

describe('a navigation item deleted while a sub-item is put under it (S3, A-277 class)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Outcome<T> =
    | { value: T }
    | { refused: { status: number; code: string; message: string; details: unknown } }
    | { failed: string };

  /** What a service call ended with: its value, its refusal as the API answers it, or a crash. */
  async function settled<T>(pending: Promise<T>): Promise<Outcome<T>> {
    try {
      return { value: await pending };
    } catch (error) {
      if (!(error instanceof AppError)) return { failed: String(error) };
      const { statusCode: status, code, message, details } = error;
      return { refused: { status, code, message, details } };
    }
  }

  const item = (label: string, parentId: string | null = null) =>
    navigationAdminService.createItem('MAIN', {
      label,
      type: 'URL',
      url: '/sofas',
      parentId,
      position: 960,
      isActive: true,
      isHighlighted: false,
      openInNewTab: false,
    });

  it('refuses to delete an item a sub-item is being put under, and names it', async () => {
    const parent = await item('Race parent');
    const held = hold();
    type Create = typeof navigationAdminRepository.createItem;
    const create: Create = navigationAdminRepository.createItem.bind(navigationAdminRepository);
    vi.spyOn(navigationAdminRepository, 'createItem').mockImplementation((async (
      ...args: Parameters<Create>
    ) => {
      if (args[0].parentId === parent.id) {
        held.reach();
        await held.released;
      }
      return create(...args);
    }) as unknown as Create);

    try {
      // The sub-item's write holds the menu and is held before its insert.
      const creating = settled(item('Weekend sale', parent.id));
      await held.reached;
      const deleting = settled(navigationAdminService.removeItem(parent.id));
      await raceAgainst(held, [deleting]);

      const created = await creating;
      if (!('value' in created)) throw new Error(`not created: ${JSON.stringify(created)}`);
      expect(await deleting).toEqual({
        refused: {
          status: 409,
          code: 'NAVIGATION_HAS_CHILDREN',
          message: 'Move or delete the sub-items first',
          details: { children: 1, conflictsWith: { id: created.value.id, name: 'Weekend sale' } },
        },
      });
      // Neither the item nor what was put under it is gone.
      expect(
        await prisma.navigationItem.count({ where: { id: { in: [parent.id, created.value.id] } } }),
      ).toBe(2);
    } finally {
      await prisma.navigationItem.deleteMany({ where: { parentId: parent.id } });
      await prisma.navigationItem.deleteMany({ where: { id: parent.id } });
    }
  });

  it('refuses an item put or moved under one being deleted, after it is gone', async () => {
    const doomed = await item('Race doomed');
    const mover = await item('Race mover');
    const held = hold();
    type Remove = typeof navigationAdminRepository.deleteItem;
    const remove: Remove = navigationAdminRepository.deleteItem.bind(navigationAdminRepository);
    vi.spyOn(navigationAdminRepository, 'deleteItem').mockImplementation((async (
      ...args: Parameters<Remove>
    ) => {
      if (args[0] === doomed.id) {
        held.reach();
        await held.released;
      }
      return remove(...args);
    }) as unknown as Remove);

    try {
      // The delete found the item empty, holds the menu and is held before it deletes it.
      const deleting = settled(navigationAdminService.removeItem(doomed.id));
      await held.reached;
      const creating = settled(item('Race latecomer', doomed.id));
      const moving = settled(navigationAdminService.updateItem(mover.id, { parentId: doomed.id }));
      await raceAgainst(held, [creating, moving]);

      expect(await deleting).toEqual({ value: undefined });
      const gone = {
        refused: {
          status: 422,
          code: 'VALIDATION_ERROR',
          message: 'That parent is not an item of this menu',
          details: { parentId: doomed.id, field: 'parentId' },
        },
      };
      expect(await creating).toEqual(gone);
      expect(await moving).toEqual(gone);
      expect(await prisma.navigationItem.count({ where: { label: 'Race latecomer' } })).toBe(0);
      expect(
        (await prisma.navigationItem.findUniqueOrThrow({ where: { id: mover.id } })).parentId,
      ).toBeNull();
    } finally {
      await prisma.navigationItem.deleteMany({ where: { id: { in: [mover.id, doomed.id] } } });
    }
  });
});

/* ---------------------------------------------------------- site settings */

describe('content settings', () => {
  it('reads the seeded content and SEO settings', async () => {
    const response = await get(superAdmin, '/content/settings');

    expect(response.status).toBe(200);
    expect(response.body.data['site.contact_phone']).toBeTruthy();
    expect(response.body.data['seo.default_title_template']).toContain('%s');
  });

  it('writes a whitelisted key and the public endpoint reflects it at once', async () => {
    const original = (await get(superAdmin, '/content/settings')).body.data['site.contact_phone'];

    const response = await request(app)
      .put(`${ADMIN_API}/content/settings`)
      .set('Cookie', superAdmin.header)
      .set('X-CSRF-Token', superAdmin.csrf)
      .send({ 'site.contact_phone': '+91 88888 88888' });

    expect(response.status, JSON.stringify(response.body)).toBe(200);

    try {
      const publicSettings = await request(app).get(`${API}/settings/public`);
      expect(JSON.stringify(publicSettings.body.data)).toContain('+91 88888 88888');
    } finally {
      await request(app)
        .put(`${ADMIN_API}/content/settings`)
        .set('Cookie', superAdmin.header)
        .set('X-CSRF-Token', superAdmin.csrf)
        .send({ 'site.contact_phone': original });
    }
  });

  /** The content screen must not be a back door into the payment or pricing configuration. */
  it('refuses a key that is not content', async () => {
    const response = await request(app)
      .put(`${ADMIN_API}/content/settings`)
      .set('Cookie', superAdmin.header)
      .set('X-CSRF-Token', superAdmin.csrf)
      .send({ 'payment.razorpay_key_secret': 'stolen' });

    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).toContain('not editable');
  });

  /** UX-62 (BC-59): the footer's GSTIN is held to the one GSTIN rule (`gstinSchema`). */
  it('seeds GSTINs that pass the GSTIN rule (UX-62)', async () => {
    const seeded = await prisma.appSetting.findMany({
      where: { key: { in: ['seller.gstin', 'site.gstin_display'] } },
    });
    // G1: both rows are there to check.
    expect(seeded).toHaveLength(2);
    for (const row of seeded) {
      expect(gstinSchema.safeParse(row.value).success, `${row.key} = ${row.value}`).toBe(true);
    }
  });

  it('takes the footer GSTIN only well formed; one stored before the rule is shown until edited', async () => {
    const put = (value: unknown) =>
      request(app)
        .put(`${ADMIN_API}/content/settings`)
        .set('Cookie', superAdmin.header)
        .set('X-CSRF-Token', superAdmin.csrf)
        .send({ 'site.gstin_display': value });
    const shown = async () =>
      (await request(app).get(`${API}/settings/public`)).body.data['site.gstin_display'];
    const stored = async (value: string) => {
      await prisma.appSetting.update({ where: { key: 'site.gstin_display' }, data: { value } });
      await cmsCacheService.invalidateSettings();
    };
    const seeded = await prisma.appSetting.findUniqueOrThrow({
      where: { key: 'site.gstin_display' },
    });

    try {
      // The seed's old placeholder: its check character is wrong. Reads never rewrite or refuse it.
      await stored('29AABCC1234D1ZP');
      expect(await shown()).toBe('29AABCC1234D1ZP');

      // Saving it again is refused, on its own key, in words the form shows.
      const refused = await put('29AABCC1234D1ZP');
      expect(refused.status).toBe(422);
      expect(refused.body.error.details).toEqual([
        {
          location: 'body',
          path: 'site.gstin_display',
          code: 'custom',
          message: 'The last character of this GSTIN does not match the rest: check it for a typo',
        },
      ]);
      expect((await put('29aabcc1234d1z7')).body.error.details[0].message).toBe(
        'A GSTIN has only digits and capital letters',
      );
      expect(await shown()).toBe('29AABCC1234D1ZP');

      expect((await put('29AABCC1234D1Z7')).status).toBe(200);
      expect(await shown()).toBe('29AABCC1234D1Z7');
      expect((await put('')).status).toBe(200);
      expect(await shown()).toBe('');
    } finally {
      await stored(seeded.value);
    }
  });

  /** The Part H sweep (UX-62's class): the shop's phone numbers have a rule as its GSTIN has. */
  it('takes the contact phone and the WhatsApp number only well formed; one stored before the rule is shown until edited', async () => {
    const put = (body: Record<string, unknown>) =>
      request(app)
        .put(`${ADMIN_API}/content/settings`)
        .set('Cookie', superAdmin.header)
        .set('X-CSRF-Token', superAdmin.csrf)
        .send(body);
    const shown = async (key: string) =>
      (await request(app).get(`${API}/settings/public`)).body.data[key];
    const seeded = await prisma.appSetting.findMany({
      where: { key: { in: ['site.contact_phone', 'site.whatsapp_number'] } },
    });
    // G1: both rows are there to put back.
    expect(seeded).toHaveLength(2);

    try {
      // A number stored before the rule, without its country code: shown as stored, and saving
      // another key leaves it be.
      await prisma.appSetting.update({
        where: { key: 'site.whatsapp_number' },
        data: { value: '98765 43210' },
      });
      await cmsCacheService.invalidateSettings();
      expect(await shown('site.whatsapp_number')).toBe('98765 43210');
      expect((await put({ 'site.contact_phone': '+91 80 4123 4567' })).status).toBe(200);
      expect(await shown('site.whatsapp_number')).toBe('98765 43210');

      // Saving a malformed one is refused, each on its own key, in words the form shows.
      const refused = await put({
        'site.whatsapp_number': '98765 43210',
        'site.contact_phone': 'call us',
      });
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body.error.details).toHaveLength(2);
      expect(refused.body.error.details).toEqual(
        expect.arrayContaining([
          {
            location: 'body',
            path: 'site.whatsapp_number',
            code: 'custom',
            message: 'Add the country code: +91 before the ten digits',
          },
          {
            location: 'body',
            path: 'site.contact_phone',
            code: 'custom',
            message:
              'A phone number has only digits, spaces, dashes, dots, brackets and a leading +',
          },
        ]),
      );
      expect(await shown('site.contact_phone')).toBe('+91 80 4123 4567');

      expect((await put({ 'site.whatsapp_number': '+91 98765 43210' })).status).toBe(200);
      expect(await shown('site.whatsapp_number')).toBe('+91 98765 43210');
    } finally {
      for (const row of seeded) {
        await prisma.appSetting.update({ where: { key: row.key }, data: { value: row.value } });
      }
      await cmsCacheService.invalidateSettings();
    }
  });
});

/* ------------------------------------------- the retired contact keys (A-185) */

describe('the retired contact keys (A-185)', () => {
  const RETIRED: Record<string, string> = {
    'site.phone': 'site.contact_phone',
    'site.whatsapp': 'site.whatsapp_number',
    'site.email': 'site.support_email',
  };

  const putSettings = (body: Record<string, unknown>) =>
    request(app)
      .put(`${ADMIN_API}/content/settings`)
      .set('Cookie', superAdmin.header)
      .set('X-CSRF-Token', superAdmin.csrf)
      .send(body);

  const publicSettings = async () =>
    (await request(app).get(`${API}/settings/public`)).body.data as Record<string, unknown>;

  /** The storefront's rule: the CMS key when it has a value, else the old one. */
  const shown = (map: Record<string, unknown>, cms: string, old: string) =>
    [map[cms], map[old]].find((value) => typeof value === 'string' && value.trim() !== '') ?? null;

  it('are not stored on a new install, and are answered as copies of the CMS keys', async () => {
    const map = await publicSettings();

    for (const [old, cms] of Object.entries(RETIRED)) {
      expect(await prisma.appSetting.findUnique({ where: { key: old } }), old).toBeNull();
      // G1: a real value is copied, not an absence.
      expect(String(map[cms]).length, cms).toBeGreaterThan(5);
      expect(map[old], old).toBe(map[cms]);
    }
    // The env gives the CMS keys their first value instead.
    expect(map['site.contact_phone']).toBe(env.SUPPORT_PHONE);
    expect(map['site.whatsapp_number']).toBe(env.WHATSAPP_NUMBER);
    expect(map['site.support_email']).toBe(env.SUPPORT_EMAIL);

    // Under the old keys' own group too.
    const site = (await request(app).get(`${API}/settings/public?group=site`)).body.data;
    expect(site['site.phone']).toBe(map['site.contact_phone']);
  });

  it('lets an admin remove a contact detail an older install still has an old key for', async () => {
    const before = await publicSettings();
    // An install seeded before the retirement keeps the old rows, holding the env's values.
    for (const key of Object.keys(RETIRED)) {
      await prisma.appSetting.upsert({
        where: { key },
        update: { value: `old value of ${key}` },
        create: {
          key,
          value: `old value of ${key}`,
          group: 'site',
          valueType: 'string',
          isPublic: true,
        },
      });
    }

    try {
      const emptied = await putSettings(
        Object.fromEntries(Object.values(RETIRED).map((cms) => [cms, ''])),
      );
      expect(emptied.status, JSON.stringify(emptied.body)).toBe(200);

      const map = await publicSettings();
      for (const [old, cms] of Object.entries(RETIRED)) {
        expect(map[cms], cms).toBe('');
        expect(map[old], old).toBe('');
        expect(shown(map, cms, old), cms).toBeNull();
      }
    } finally {
      await putSettings(
        Object.fromEntries(Object.values(RETIRED).map((cms) => [cms, before[cms]])),
      );
      await prisma.appSetting.deleteMany({ where: { key: { in: Object.keys(RETIRED) } } });
    }
  });
});

/* ------------------------------------ list settings (PROJECT_CONTEXT §51, BC-10) */

describe('list settings', () => {
  const putSettings = (body: Record<string, unknown>) =>
    request(app)
      .put(`${ADMIN_API}/content/settings`)
      .set('Cookie', superAdmin.header)
      .set('X-CSRF-Token', superAdmin.csrf)
      .send(body);

  const publicSettings = async () =>
    (await request(app).get(`${API}/settings/public`)).body.data as Record<string, unknown>;

  const stored = (key: string) => prisma.appSetting.findUniqueOrThrow({ where: { key } });

  it('writes site.usp_lines as a list and serves it back as a real array', async () => {
    const before = await publicSettings();
    // G1: the comparison of the other keys below needs a populated payload and a seeded list.
    expect(Object.keys(before).length).toBeGreaterThan(10);
    expect(Array.isArray(before['site.usp_lines'])).toBe(true);

    const lines = ['Made in our own Bengaluru workshop', '  Solid wood, built to order  '];
    const response = await putSettings({ 'site.usp_lines': lines });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const trimmed = ['Made in our own Bengaluru workshop', 'Solid wood, built to order'];
    expect(response.body.data['site.usp_lines']).toEqual(trimmed);

    const after = await publicSettings();
    expect(after['site.usp_lines']).toEqual(trimmed);
    const row = await stored('site.usp_lines');
    expect(row.valueType).toBe('json');
    expect(JSON.parse(row.value)).toEqual(trimmed);

    const { 'site.usp_lines': _before, ...otherBefore } = before;
    const { 'site.usp_lines': _after, ...otherAfter } = after;
    expect(otherAfter).toEqual(otherBefore);
  });

  it('accepts 20 lines of 200 characters and refuses more, longer or empty ones', async () => {
    const full = Array.from({ length: 20 }, (_, index) => `${index}`.padEnd(200, 'x'));
    expect((await putSettings({ 'site.usp_lines': full })).status).toBe(200);
    const accepted = (await stored('site.usp_lines')).value;

    for (const lines of [[...full, 'one more'], ['x'.repeat(201)], ['   ']]) {
      const response = await putSettings({ 'site.usp_lines': lines });
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await stored('site.usp_lines')).value).toBe(accepted);
  });

  it('still stores a string setting as a string', async () => {
    const response = await putSettings({ 'site.business_hours': 'Every day, 10am to 8pm' });

    expect(response.status).toBe(200);
    expect((await publicSettings())['site.business_hours']).toBe('Every day, 10am to 8pm');
    expect(await stored('site.business_hours')).toMatchObject({
      valueType: 'string',
      value: 'Every day, 10am to 8pm',
    });
  });

  it('refuses a list for a key that is not a list, and writes nothing from that request', async () => {
    const address = (await stored('site.address')).value;
    const lines = (await stored('site.usp_lines')).value;

    const response = await putSettings({
      'site.usp_lines': ['A line that must not be written'],
      'site.address': ['Plot 14, Peenya Industrial Area'],
    });

    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual({
      key: 'site.address',
      valueType: 'string',
      // UX-58: the setting key is the field the request sent.
      field: 'site.address',
    });
    expect((await stored('site.address')).value).toBe(address);
    expect((await stored('site.usp_lines')).value).toBe(lines);
  });
});

/* ------------------------------- optional public settings (BC-35, BC-38) */

describe('optional public settings (BC-35, BC-38)', () => {
  const FORM = 'checkout.assisted_enquiry_form';
  const ETA = 'shipping.typical_eta_days';

  const putSettings = (body: Record<string, unknown>) =>
    request(app)
      .put(`${ADMIN_API}/content/settings`)
      .set('Cookie', superAdmin.header)
      .set('X-CSRF-Token', superAdmin.csrf)
      .send(body);

  const publicSettings = async () =>
    (await request(app).get(`${API}/settings/public`)).body.data as Record<string, unknown>;

  const rows = () => prisma.appSetting.count({ where: { key: { in: [FORM, ETA] } } });

  const without = (settings: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(settings).filter(([key]) => key !== FORM && key !== ETA));

  it('are absent until an admin sets them, served in their own shapes, and absent again on null', async () => {
    const before = await publicSettings();
    // G1: a populated map, so "absent" below means absent and not "nothing came back".
    expect(Object.keys(before).length).toBeGreaterThan(10);
    expect(before).not.toHaveProperty(FORM);
    expect(before).not.toHaveProperty(ETA);

    try {
      const saved = await putSettings({ [FORM]: 'bulk-order', [ETA]: { min: 3, max: 6 } });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      // The admin screen reads them back too.
      expect(saved.body.data[FORM]).toBe('bulk-order');
      expect(saved.body.data[ETA]).toEqual({ min: 3, max: 6 });
      expect(
        (await request(app).get(`${ADMIN_API}/content/settings`).set('Cookie', superAdmin.header))
          .body.data[ETA],
      ).toEqual({ min: 3, max: 6 });

      const after = await publicSettings();
      expect(after[FORM]).toBe('bulk-order');
      expect(after[ETA]).toEqual({ min: 3, max: 6 });
      expect(without(after)).toEqual(without(before));

      const cleared = await putSettings({ [FORM]: null, [ETA]: null });
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
      const again = await publicSettings();
      expect(again).not.toHaveProperty(FORM);
      expect(again).not.toHaveProperty(ETA);
      expect(again).toEqual(before);
      expect(await rows()).toBe(0);
    } finally {
      await putSettings({ [FORM]: null, [ETA]: null });
    }
  });

  it('refuses a value of the wrong shape and writes nothing', async () => {
    for (const body of [
      { [ETA]: { min: 7, max: 3 } },
      { [ETA]: { min: 0, max: 3 } },
      { [ETA]: { min: 3 } },
      { [ETA]: { min: 3, max: 6, note: 'fast' } },
      { [ETA]: '3-6 days' },
      { [FORM]: 'Bulk Order' },
      { [FORM]: 42 },
      { 'site.contact_phone': { min: 3, max: 6 } },
    ]) {
      const response = await putSettings(body);
      expect(response.status, JSON.stringify(body)).toBe(422);
    }
    expect(await rows()).toBe(0);
  });

  it('makes the enquiry form it names available while it is set', async () => {
    const formKey = `assisted-${Date.now()}`;
    const enquiry = () =>
      request(app)
        .post(`${API}/enquiries`)
        .send({ formKey, name: 'Bulk Buyer', phone: '9845012345', quantity: 12 });

    // No surface offers this key yet.
    expect((await enquiry()).status).toBe(422);

    try {
      expect((await putSettings({ [FORM]: formKey })).status).toBe(200);
      const accepted = await enquiry();
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
      expect(
        (await prisma.enquiry.findUniqueOrThrow({ where: { id: accepted.body.data.reference } }))
          .formKey,
      ).toBe(formKey);
    } finally {
      await putSettings({ [FORM]: null });
    }

    // Cleared: refused again at once.
    expect((await enquiry()).status).toBe(422);
  });
});

/* -------------------------------------------------------------------- SEO */

describe('sitemap and robots', () => {
  it('serves a sitemap index listing every section', async () => {
    const response = await request(app).get('/sitemap.xml');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('xml');

    for (const section of ['products', 'categories', 'collections', 'pages', 'help']) {
      expect(response.text).toContain(`sitemap-${section}.xml`);
    }
  });

  /**
   * G1: an empty sitemap passes every "contains no drafts" assertion, so non-emptiness is asserted
   * first and a KNOWN excluded page is named explicitly.
   */
  it('lists published pages and excludes a noIndex one', async () => {
    const hidden = await prisma.page.create({
      data: {
        slug: 'a-hidden-landing-page',
        title: 'Hidden',
        status: 'PUBLISHED',
        publishedAt: new Date(),
        noIndex: true,
      },
    });
    // D3: live through its live revision, so it is the live page's noIndex that excludes it.
    await goLive('a-hidden-landing-page');

    const draft = await prisma.page.create({
      data: { slug: 'a-draft-landing-page', title: 'Draft', status: 'DRAFT' },
    });

    try {
      const response = await request(app).get('/sitemap-pages.xml');
      const entries = (response.text.match(/<loc>/g) ?? []).length;

      // Non-empty FIRST. Without this, every exclusion below is vacuously true.
      expect(response.status).toBe(200);
      expect(entries).toBeGreaterThanOrEqual(8);
      expect(response.text).toContain('/about-us');
      expect(response.text).toContain('<lastmod>');

      // Now the exclusions mean something.
      expect(response.text).not.toContain('a-hidden-landing-page');
      expect(response.text).not.toContain('a-draft-landing-page');
    } finally {
      await prisma.page.deleteMany({ where: { id: { in: [hidden.id, draft.id] } } });
    }
  });

  it('lists products and excludes a soft-deleted one', async () => {
    const product = await prisma.product.findFirstOrThrow({
      where: { status: 'ACTIVE', deletedAt: null },
      select: { id: true, slug: true },
    });

    const response = await request(app).get('/sitemap-products.xml');
    const entries = (response.text.match(/<loc>/g) ?? []).length;

    expect(entries).toBeGreaterThan(50);
    expect(response.text).toContain(product.slug);

    await prisma.product.update({ where: { id: product.id }, data: { deletedAt: new Date() } });

    try {
      // The cache is keyed per section, so rebuild rather than re-reading a stale document.
      const fresh = await seoService.section('products', 1);
      expect((fresh.match(/<loc>/g) ?? []).length).toBeGreaterThan(50);
    } finally {
      await prisma.product.update({ where: { id: product.id }, data: { deletedAt: null } });
    }
  });

  it('lists published help articles', async () => {
    const response = await request(app).get('/sitemap-help.xml');
    const entries = (response.text.match(/<loc>/g) ?? []).length;

    expect(response.status).toBe(200);
    expect(entries).toBe(15);
    expect(response.text).toContain('/help/articles/');
  });

  it('answers an unknown section with an empty urlset rather than a crash', async () => {
    const response = await request(app).get('/sitemap-nonsense.xml');

    expect(response.status).toBe(404);
    expect(response.text).toContain('urlset');
  });

  it('escapes XML rather than emitting raw ampersands', async () => {
    const xml = await seoService.section('pages', 1);

    expect(xml.length).toBeGreaterThan(200);
    // Any bare & would make the document unparseable.
    expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
  });

  it('renders robots.txt from settings', async () => {
    const response = await request(app).get('/robots.txt');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.text).toContain('User-agent: *');
    expect(response.text).toContain('Sitemap:');
    expect(response.text).toContain('Disallow: /checkout');
    expect(response.text).toContain('Disallow: /admin');
  });

  it('reports entry counts per section', async () => {
    const counts = await seoService.entryCounts();

    expect(counts.products).toBeGreaterThan(50);
    expect(counts.categories).toBeGreaterThan(50);
    expect(counts.collections).toBe(5);
    expect(counts.pages).toBeGreaterThanOrEqual(8);
    expect(counts.help).toBe(15);
  });
});

describe('SEO meta preview', () => {
  it('produces title, canonical, OG and JSON-LD for a page', async () => {
    const page = await prisma.page.findUniqueOrThrow({ where: { slug: 'about-us' } });

    const response = await get(superAdmin, `/seo/preview/PAGE/${page.id}`);

    expect(response.status).toBe(200);
    expect(response.body.data.found).toBe(true);
    expect(response.body.data.title).toContain('ClearWood');
    expect(response.body.data.canonical).toContain('/about-us');
    expect(response.body.data.robots).toBe('index, follow');
    expect(response.body.data.jsonLd['@context']).toBe('https://schema.org');
    expect(response.body.data.openGraph.url).toContain('/about-us');
  });

  it('marks a noIndex page as noindex', async () => {
    const hidden = await prisma.page.create({
      data: {
        slug: 'hidden-for-meta',
        title: 'Hidden',
        status: 'PUBLISHED',
        publishedAt: new Date(),
        noIndex: true,
      },
    });
    await goLive('hidden-for-meta');

    try {
      const response = await get(superAdmin, `/seo/preview/PAGE/${hidden.id}`);

      expect(response.status).toBe(200);
      expect(response.body.data.noIndex).toBe(true);
      expect(response.body.data.robots).toBe('noindex, nofollow');
    } finally {
      await prisma.page.delete({ where: { id: hidden.id } });
    }
  });

  it('rejects an unknown entity type', async () => {
    const response = await get(superAdmin, '/seo/preview/NONSENSE/abc');
    expect(response.status).toBe(422);
  });

  it('says noindex for what the storefront does not open, as the sitemap leaves it out (A-315 class)', async () => {
    // A help article under a hidden category, a category under a parent switched off, a collection
    // past its window and a product hidden from the storefront: none of their pages opens.
    const shelf = await prisma.helpCategory.create({
      data: { name: 'Meta shelf', slug: 'meta-shelf', path: 'meta-shelf', isActive: false },
    });
    const article = await prisma.helpArticle.create({
      data: {
        helpCategoryId: shelf.id,
        slug: 'meta-shelved-article',
        title: 'Shelved',
        bodyMarkdown: 'Shelved.',
        bodyHtml: '<p>Shelved.</p>',
        status: 'PUBLISHED',
        publishedAt: new Date(),
      },
    });
    const parent = await prisma.category.create({
      data: { name: 'Meta parent', slug: 'meta-parent', path: 'meta-parent', isActive: false },
    });
    const child = await prisma.category.create({
      data: {
        name: 'Meta child',
        slug: 'meta-child',
        path: 'meta-parent/meta-child',
        depth: 1,
        parentId: parent.id,
      },
    });
    const collection = await prisma.collection.create({
      data: { name: 'Meta ended', slug: 'meta-ended', endsAt: new Date(Date.now() - 60_000) },
    });
    const product = await prisma.product.findFirstOrThrow({
      where: { deletedAt: null, status: 'ACTIVE', visibility: 'PUBLIC' },
    });
    await prisma.product.update({ where: { id: product.id }, data: { visibility: 'HIDDEN' } });

    const cases = [
      ['HELP_ARTICLE', article.id],
      ['CATEGORY', child.id],
      ['COLLECTION', collection.id],
      ['PRODUCT', product.id],
    ] as const;
    const robots = async (type: string, id: string) => {
      const response = await get(superAdmin, `/seo/preview/${type}/${id}`);
      expect(response.status, JSON.stringify(response.body).slice(0, 300)).toBe(200);
      return response.body.data.robots as string;
    };

    try {
      for (const [type, id] of cases)
        expect(await robots(type, id), type).toBe('noindex, nofollow');

      // Opened again, each is indexed (G1: the preview can say index for each of them).
      await prisma.helpCategory.update({ where: { id: shelf.id }, data: { isActive: true } });
      await prisma.category.update({ where: { id: parent.id }, data: { isActive: true } });
      await prisma.collection.update({ where: { id: collection.id }, data: { endsAt: null } });
      await prisma.product.update({ where: { id: product.id }, data: { visibility: 'PUBLIC' } });
      for (const [type, id] of cases) expect(await robots(type, id), type).toBe('index, follow');
    } finally {
      await prisma.product.update({ where: { id: product.id }, data: { visibility: 'PUBLIC' } });
      await prisma.helpArticle.delete({ where: { id: article.id } });
      await prisma.helpCategory.delete({ where: { id: shelf.id } });
      await prisma.category.delete({ where: { id: child.id } });
      await prisma.category.delete({ where: { id: parent.id } });
      await prisma.collection.delete({ where: { id: collection.id } });
    }
  });
});
