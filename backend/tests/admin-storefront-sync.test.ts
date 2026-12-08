import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { passwordService } from '../src/modules/auth/password.service';
import {
  catalogCacheService,
  storefrontTagsFor,
} from '../src/modules/catalog-admin/catalogCache.service';
import {
  createStorefrontRevalidator,
  SECRET_HEADER,
  storefrontRevalidator,
} from '../src/services/storefrontRevalidation.service';
import { mark } from '../src/utils/uniqueMark';

/**
 * What an admin saves must reach the storefront correctly: the storefront is told which cached
 * reads went stale, equal-order banners resolve predictably, clickable links may call or email,
 * and a product cannot be given specifications its category will refuse at publish time.
 */

const app = createApp();
const ADMIN_API = '/api/v1/admin';
const API = '/api/v1';
const TEST_PASSWORD = 'Rosewood-Teak-2026';
const tag = Date.now().toString(36);
const SECRET = 'x'.repeat(40);

interface Session {
  header: string;
  csrf: string;
}

async function admin(roleCode: string): Promise<Session> {
  const email = `sync.${roleCode.toLowerCase()}.${tag}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  await prisma.adminUser.create({
    data: {
      email,
      name: `Sync ${roleCode}`,
      passwordHash: await passwordService.hash(TEST_PASSWORD),
      status: 'ACTIVE',
      roles: { create: { roleId: role.id } },
    },
  });
  const response = await request(app)
    .post(`${ADMIN_API}/auth/login`)
    .send({ email, password: TEST_PASSWORD });
  const raw = response.headers['set-cookie'];
  const jar: string[] = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return {
    header: jar.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      jar
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

const send = (
  session: Session,
  method: 'post' | 'put' | 'patch',
  path: string,
  body: Record<string, unknown>,
) =>
  request(app)
    [method](`${ADMIN_API}${path}`)
    .set('Cookie', session.header)
    .set('X-CSRF-Token', session.csrf)
    .send(body);

let superAdmin: Session;

beforeAll(async () => {
  superAdmin = await admin('SUPER_ADMIN');
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
});

/* ----------------------------------------------------- storefront revalidation */

describe('the storefront revalidator', () => {
  let server: Server;
  let url: string;
  const received: { secret: string | undefined; body: { tags: string[] } }[] = [];
  let status = 200;

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        received.push({
          secret: req.headers[SECRET_HEADER] as string | undefined,
          body: JSON.parse(raw) as { tags: string[] },
        });
        res.statusCode = status;
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/_cw/revalidate`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('coalesces tags requested together into one authenticated request', async () => {
    received.length = 0;
    const revalidator = createStorefrontRevalidator({ url, secret: SECRET, delayMs: 20 });

    revalidator.request(['nav']);
    revalidator.request(['catalog', 'nav']);
    revalidator.request(['cms']);
    await revalidator.flush();

    expect(received).toEqual([{ secret: SECRET, body: { tags: ['catalog', 'cms', 'nav'] } }]);
  });

  it('sends nothing while it is not configured', async () => {
    received.length = 0;
    const revalidator = createStorefrontRevalidator({ url, secret: undefined });

    expect(revalidator.enabled).toBe(false);
    revalidator.request(['catalog']);
    await revalidator.flush();

    expect(received).toEqual([]);
  });

  it('never throws when the storefront refuses or is down', async () => {
    status = 500;
    const refused = createStorefrontRevalidator({ url, secret: SECRET, delayMs: 1 });
    refused.request(['settings']);
    await expect(refused.flush()).resolves.toBeUndefined();
    status = 200;

    const down = createStorefrontRevalidator({
      url: 'http://127.0.0.1:9/_cw/revalidate',
      secret: SECRET,
      delayMs: 1,
      timeoutMs: 500,
    });
    down.request(['settings']);
    await expect(down.flush()).resolves.toBeUndefined();
  });

  it('maps every backend cache family to the storefront tags that read it', () => {
    const prefixes = catalogCacheService.prefixes;
    expect(storefrontTagsFor([prefixes.navigation])).toEqual(['nav']);
    expect(storefrontTagsFor([prefixes.cmsSettings]).sort()).toEqual(['cms', 'settings']);
    expect(storefrontTagsFor([`${prefixes.storefrontPdp}some-slug:`])).toEqual(['catalog']);
    expect(storefrontTagsFor([prefixes.cmsBanner, prefixes.cmsPage])).toEqual(['cms']);
    // Checkout-only data is never cached by the storefront.
    expect(storefrontTagsFor([prefixes.pricingQuote, prefixes.addressPincode])).toEqual([]);
  });
});

describe('admin writes expire the storefront tags they affect', () => {
  const requested = () => {
    const spy = vi.spyOn(storefrontRevalidator, 'request');
    return () => new Set(spy.mock.calls.flatMap(([tags]) => [...tags]));
  };

  it('site settings -> settings', async () => {
    const tags = requested();
    const before = (
      await request(app).get(`${ADMIN_API}/content/settings`).set('Cookie', superAdmin.header)
    ).body.data['site.business_hours'] as string;

    const saved = await send(superAdmin, 'put', '/content/settings', {
      'site.business_hours': `Sync ${tag}`,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(tags().has('settings')).toBe(true);

    await send(superAdmin, 'put', '/content/settings', { 'site.business_hours': before });
  });

  it('a menu item -> nav', async () => {
    const tags = requested();
    const created = await send(superAdmin, 'post', '/navigation/FOOTER_PRIMARY/items', {
      label: `Sync ${tag}`,
      type: 'URL',
      url: '/sync',
      position: 990,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(tags().has('nav')).toBe(true);

    await prisma.navigationItem.delete({ where: { id: created.body.data.id as string } });
  });

  it('an announcement -> cms', async () => {
    const tags = requested();
    const created = await send(superAdmin, 'post', '/cms/announcements', {
      message: `Sync announcement ${tag}`,
      isActive: false,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(tags().has('cms')).toBe(true);

    await prisma.announcementBar.delete({ where: { id: created.body.data.id as string } });
  });

  it('a product -> catalog', async () => {
    const product = await prisma.product.findFirstOrThrow({
      where: { deletedAt: null },
      select: { id: true, name: true, version: true },
    });
    const tags = requested();
    const saved = await send(superAdmin, 'patch', `/catalog/products/${product.id}`, {
      name: product.name,
      version: product.version,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(tags().has('catalog')).toBe(true);
  });
});

/* ------------------------------------------------- equal Order: newest wins */

describe('announcements and banners sharing an Order', () => {
  it('show the newest one, consistently', async () => {
    const active = await prisma.announcementBar.findMany({
      where: { isActive: true, deletedAt: null },
      select: { id: true },
    });
    const older = await prisma.announcementBar.create({
      data: {
        message: `Older ${tag}`,
        position: 0,
        isActive: true,
        createdAt: new Date(Date.now() - 60_000),
      },
    });
    const newer = await prisma.announcementBar.create({
      data: { message: `Newer ${tag}`, position: 0, isActive: true },
    });
    await prisma.announcementBar.updateMany({
      where: { id: { in: active.map((row) => row.id) } },
      data: { isActive: false },
    });
    await catalogCacheService.invalidateCmsBanners();

    try {
      const live = await request(app).get(`${API}/content/announcement`);
      expect(live.status).toBe(200);
      expect(live.body.data.id).toBe(newer.id);

      const listed = await request(app)
        .get(`${ADMIN_API}/cms/announcements`)
        .set('Cookie', superAdmin.header);
      const ids = (listed.body.data as { id: string }[]).map((row) => row.id);
      expect(ids.indexOf(newer.id)).toBeLessThan(ids.indexOf(older.id));
    } finally {
      await prisma.announcementBar.deleteMany({ where: { id: { in: [older.id, newer.id] } } });
      await prisma.announcementBar.updateMany({
        where: { id: { in: active.map((row) => row.id) } },
        data: { isActive: true },
      });
      await catalogCacheService.invalidateCmsBanners();
    }
  });
});

/* ------------------------------------------------------ tel: and mailto: links */

describe('clickable links', () => {
  it.each([['tel:+919845011223'], ['tel:080-4123-4567'], ['mailto:care@clearwood.in']])(
    'accepts %s for a menu item, a banner button and an announcement',
    async (url) => {
      const item = await send(superAdmin, 'post', '/navigation/TOP_BAR/items', {
        label: `Link ${tag}`,
        type: 'URL',
        url,
        position: 991,
      });
      expect(item.status, JSON.stringify(item.body)).toBe(201);
      await prisma.navigationItem.delete({ where: { id: item.body.data.id as string } });

      const banner = await send(superAdmin, 'post', '/cms/banners', {
        name: `Link banner ${tag}`,
        placement: 'CART_PROMO',
        ctaLabel: 'Call us',
        ctaUrl: url,
        isActive: false,
      });
      expect(banner.status, JSON.stringify(banner.body)).toBe(201);
      await prisma.banner.delete({ where: { id: banner.body.data.id as string } });

      const announcement = await send(superAdmin, 'post', '/cms/announcements', {
        message: `Link announcement ${tag}`,
        linkUrl: url,
        linkLabel: 'Call us',
        isActive: false,
      });
      expect(announcement.status, JSON.stringify(announcement.body)).toBe(201);
      await prisma.announcementBar.delete({ where: { id: announcement.body.data.id as string } });
    },
  );

  it.each([
    ['tel:javascript:alert(1)'],
    ['tel:12'],
    ['mailto:care@clearwood.in?bcc=everyone@example.com'],
    ['mailto:not-an-address'],
    ['sms:+919845011223'],
  ])('refuses %s', async (url) => {
    const item = await send(superAdmin, 'post', '/navigation/TOP_BAR/items', {
      label: `Bad link ${tag}`,
      type: 'URL',
      url,
    });
    expect(item.status).toBe(422);
  });

  it('keeps tel: out of a canonical URL', async () => {
    const page = await send(superAdmin, 'post', '/cms/pages', {
      slug: `sync-canonical-${tag}`,
      title: 'Canonical',
      canonicalUrl: 'tel:+919845011223',
    });
    expect(page.status).toBe(422);
  });
});

/* --------------------------------------------- specifications vs category */

describe('product specifications follow the primary category', () => {
  let parentId: string;
  let childId: string;
  let productId: string;
  let attribute: { id: string; values: { id: string }[] };

  beforeAll(async () => {
    const parent = await prisma.category.create({
      data: { name: `Sync parent ${tag}`, slug: `sync-parent-${tag}`, path: `sync-parent-${tag}` },
    });
    const child = await prisma.category.create({
      data: {
        name: `Sync child ${tag}`,
        slug: `sync-child-${tag}`,
        parentId: parent.id,
        path: `sync-parent-${tag}/sync-child-${tag}`,
        depth: 1,
      },
    });
    parentId = parent.id;
    childId = child.id;

    attribute = await prisma.attribute.create({
      data: {
        code: `SYNC_GRAIN_${tag}`.toUpperCase(),
        name: `Grain ${tag}`,
        inputType: 'SELECT',
        values: { create: { code: 'STRAIGHT', label: 'Straight', position: 0 } },
      },
      include: { values: true },
    });

    const product = await prisma.product.create({
      data: {
        sku: `SYNC-${tag}`,
        slug: `sync-${tag}`,
        name: `Sync product ${tag}`,
        basePricePaise: 10_000_00,
        categories: { create: { categoryId: childId, isPrimary: true, primaryMark: mark(true) } },
      },
    });
    productId = product.id;
  });

  const save = () =>
    send(superAdmin, 'put', `/catalog/products/${productId}/attribute-values`, {
      values: [{ attributeId: attribute.id, attributeValueId: attribute.values[0]!.id }],
    });

  const resolved = async (categoryId: string) => {
    const response = await request(app)
      .get(`${ADMIN_API}/catalog/categories/${categoryId}/attributes/resolved`)
      .set('Cookie', superAdmin.header);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.data as { id: string; inheritedFrom: string }[];
  };

  it('refuses a spec the category does not resolve, naming what to link', async () => {
    expect(await resolved(childId)).toEqual([]);

    const refused = await save();
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('INVALID_CATEGORY_ATTRIBUTES');
    expect(refused.body.error.message).toContain(`Grain ${tag}`);
    expect(refused.body.error.details.attributeIds).toEqual([attribute.id]);
    expect(refused.body.error.details.field).toBe('values.0.attributeId');
    expect(await prisma.productAttributeValue.count({ where: { productId } })).toBe(0);
  });

  it('accepts it once a parent category links the attribute, as publishing does', async () => {
    const linked = await send(superAdmin, 'post', `/catalog/categories/${parentId}/attributes`, {
      attributeId: attribute.id,
    });
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);

    const inherited = await resolved(childId);
    expect(inherited.map((row) => row.id)).toEqual([attribute.id]);
    expect(inherited[0]!.inheritedFrom).toBe(`sync-parent-${tag}`);

    const saved = await save();
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(await prisma.productAttributeValue.count({ where: { productId } })).toBe(1);
  });

  it('answers 404 for a category that does not exist', async () => {
    const response = await request(app)
      .get(`${ADMIN_API}/catalog/categories/cl0000000000000000000000/attributes/resolved`)
      .set('Cookie', superAdmin.header);
    expect(response.status).toBe(404);
  });

  it('keeps a spec the product already has editable, but refuses a new foreign one', async () => {
    const legacy = await prisma.attribute.create({
      data: {
        code: `SYNC_LEGACY_${tag}`.toUpperCase(),
        name: `Legacy ${tag}`,
        inputType: 'SELECT',
        values: { create: { code: 'OLD', label: 'Old', position: 0 } },
      },
      include: { values: true },
    });
    const stranger = await prisma.attribute.create({
      data: {
        code: `SYNC_STRANGER_${tag}`.toUpperCase(),
        name: `Stranger ${tag}`,
        inputType: 'SELECT',
        values: { create: { code: 'NEW', label: 'New', position: 0 } },
      },
      include: { values: true },
    });
    // Stored before its category stopped resolving it (e.g. data seeded under older links).
    await prisma.productAttributeValue.create({
      data: {
        productId,
        attributeId: legacy.id,
        attributeValueId: legacy.values[0]!.id,
        position: 2,
      },
    });
    const kept = [
      { attributeId: attribute.id, attributeValueId: attribute.values[0]!.id },
      { attributeId: legacy.id, attributeValueId: legacy.values[0]!.id },
    ];

    const saved = await send(superAdmin, 'put', `/catalog/products/${productId}/attribute-values`, {
      values: kept,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);

    const refused = await send(
      superAdmin,
      'put',
      `/catalog/products/${productId}/attribute-values`,
      { values: [...kept, { attributeId: stranger.id, attributeValueId: stranger.values[0]!.id }] },
    );
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.attributeIds).toEqual([stranger.id]);
    expect(await prisma.productAttributeValue.count({ where: { productId } })).toBe(2);
  });
});
