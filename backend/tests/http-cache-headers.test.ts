import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';

/**
 * BC-7 (AUDIT A-102) - a shared cache in front of the API must never store a personalised answer.
 *
 * Catalog and CMS reads are priced per customer group and CMS pages and banners are chosen by
 * device, so: a signed-in request is answered `Cache-Control: private` (same max-age, same ETag),
 * and an answer whose device was inferred from the User-Agent says `Vary: User-Agent`. Anonymous
 * answers, ETags and 304s are unchanged.
 */

const app = createApp();
const API = '/api/v1';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148';

let cookie: string;

beforeAll(async () => {
  const response = await request(app)
    .post(`${API}/auth/register`)
    .send({
      name: 'Cache Header',
      email: `cache.${randomUUID()}@example.com`,
      password: 'Walnut-Dovetail-2026',
    });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  cookie = ((response.headers['set-cookie'] as unknown as string[]) ?? [])
    .map((value) => value.split(';')[0])
    .join('; ');
});

const CACHEABLE = [
  '/catalog/products?limit=6',
  '/catalog/products/kabir-3-seater-fabric-sofa',
  '/catalog/categories/sofas/landing',
  '/catalog/filters?categorySlug=sofas',
  '/content/home',
  '/content/pages/about-us',
];

function vary(response: request.Response): string[] {
  return String(response.headers.vary ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

describe('who may cache an answer', () => {
  it.each(CACHEABLE)('%s is public for an anonymous shopper', async (path) => {
    const response = await request(app).get(`${API}${path}`);

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toMatch(/^public, max-age=\d+/);
    expect(response.headers.etag).toMatch(/^W\/"/);
  });

  it.each(CACHEABLE)(
    '%s is private, with the same max-age, for a signed-in customer',
    async (path) => {
      const anonymous = await request(app).get(`${API}${path}`);
      const signedIn = await request(app).get(`${API}${path}`).set('Cookie', cookie);

      expect(signedIn.status).toBe(200);
      expect(signedIn.headers['cache-control']).toMatch(/^private, max-age=\d+$/);
      expect(signedIn.headers['cache-control']).not.toContain('public');

      const maxAge = (value: string) => /max-age=(\d+)/.exec(value)?.[1];
      expect(maxAge(signedIn.headers['cache-control'])).toBe(
        maxAge(anonymous.headers['cache-control']),
      );
      expect(signedIn.headers.etag).toMatch(/^W\/"/);
    },
  );
});

describe('answers chosen by device', () => {
  it.each(['/content/home', '/content/pages/about-us', '/content/banners?placement=HOME_HERO'])(
    '%s varies on User-Agent when the device was inferred from it',
    async (path) => {
      const response = await request(app).get(`${API}${path}`).set('User-Agent', IPHONE);

      expect(response.status).toBe(200);
      expect(vary(response)).toContain('user-agent');
    },
  );

  it.each([
    '/content/home?device=MOBILE',
    '/content/pages/about-us?device=DESKTOP',
    '/content/banners?placement=HOME_HERO&device=MOBILE',
    '/content/home?device=ALL',
    '/content/pages/about-us?device=ALL',
    '/content/announcement?device=MOBILE',
  ])('%s does not vary on User-Agent when the device is explicit', async (path) => {
    const response = await request(app).get(`${API}${path}`).set('User-Agent', IPHONE);

    expect(response.status).toBe(200);
    expect(vary(response)).not.toContain('user-agent');
  });

  it('device=ALL is one answer for every device: the same ETag whatever the User-Agent (BC-8)', async () => {
    const phone = await request(app)
      .get(`${API}/content/home?device=ALL`)
      .set('User-Agent', IPHONE);
    const desk = await request(app)
      .get(`${API}/content/home?device=ALL`)
      .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');

    expect(phone.status).toBe(200);
    expect(phone.headers.etag).toBe(desk.headers.etag);
  });

  it('the announcement bar varies on User-Agent: it picks a bar per device', async () => {
    const response = await request(app)
      .get(`${API}/content/announcement`)
      .set('User-Agent', IPHONE);

    expect(response.status).toBe(200);
    expect(vary(response)).toContain('user-agent');
  });

  it('catalog answers do not vary on User-Agent: nothing in them depends on the device', async () => {
    const response = await request(app)
      .get(`${API}/catalog/products?limit=6`)
      .set('User-Agent', IPHONE);

    expect(vary(response)).not.toContain('user-agent');
  });
});

describe('ETag and 304 are unchanged', () => {
  it.each([
    ['anonymous', ''],
    ['signed in', 'cookie'],
  ])('a repeat with If-None-Match is 304 with the same headers (%s)', async (_label, who) => {
    const withAuth = (test: request.Test) => (who ? test.set('Cookie', cookie) : test);

    const first = await withAuth(request(app).get(`${API}/content/home`).set('User-Agent', IPHONE));
    const again = await withAuth(
      request(app)
        .get(`${API}/content/home`)
        .set('User-Agent', IPHONE)
        .set('If-None-Match', first.headers.etag as string),
    );

    expect(again.status).toBe(304);
    expect(again.headers.etag).toBe(first.headers.etag);
    expect(again.headers['cache-control']).toBe(first.headers['cache-control']);
    expect(vary(again)).toContain('user-agent');
  });
});
