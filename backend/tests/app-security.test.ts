import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { storage } from '../src/container';
import { signKey } from '../src/drivers/storage';

/**
 * The two guards `app.ts` applies itself: the CORS allowlist (R10) and the HMAC-verified
 * `/media-signed/*` route that stands in for an S3 presigned GET when STORAGE_DRIVER=local.
 */

const app = createApp();
const API = '/api/v1';

function setCookies(response: request.Response): string[] {
  return (response.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
}

function expectEnvelopeError(response: request.Response, status: number, code: string): void {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toContain('application/json');
  expect(response.body).toMatchObject({ success: false, error: { code } });
  expect(response.body.error.traceId).toBe(response.headers['x-request-id']);
}

/* --------------------------------------------------------------------- CORS */

describe('the CORS allowlist', () => {
  const allowed = env.CORS_ORIGINS[0]!;

  it('answers an allowlisted origin with credentialed CORS headers', async () => {
    const response = await request(app).get('/health').set('Origin', allowed);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.headers['access-control-allow-origin']).toBe(allowed);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers['access-control-expose-headers']).toContain('X-Request-Id');
  });

  it('lets an allowlisted page send the CSRF, Idempotency-Key and If-Match headers', async () => {
    const preflight = await request(app)
      .options(`${API}/me/addresses`)
      .set('Origin', allowed)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-csrf-token,idempotency-key,if-match');

    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(allowed);
    expect(preflight.headers['access-control-allow-credentials']).toBe('true');
    const headers = String(preflight.headers['access-control-allow-headers']).toLowerCase();
    for (const header of ['content-type', 'x-csrf-token', 'idempotency-key', 'if-match']) {
      expect(headers.split(',')).toContain(header);
    }
    expect(String(preflight.headers['access-control-allow-methods'])).toContain('PATCH');
  });

  it('refuses a foreign or opaque origin with 403 before any route runs', async () => {
    const email = `cors.${randomUUID()}@example.com`;
    const password = 'Teakwood-Joinery-2026';
    const registered = await request(app)
      .post(`${API}/auth/register`)
      .send({ name: 'Cors Shopper', email, password });
    expect(registered.status).toBe(201);

    for (const origin of ['https://intruder.example', 'null']) {
      const response = await request(app)
        .post(`${API}/auth/login`)
        .set('Origin', origin)
        .send({ identifier: email, password });

      expectEnvelopeError(response, 403, 'CORS_ORIGIN_NOT_ALLOWED');
      expect(response.body.error.message).toBe(`Origin ${origin} is not allowed`);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      // The right password never reached the sign-in route: no session was handed out.
      expect(setCookies(response).filter((cookie) => cookie.startsWith('cw_cus_'))).toEqual([]);
    }

    // The same credentials from no particular origin (curl, a server) do sign in.
    const direct = await request(app)
      .post(`${API}/auth/login`)
      .send({ identifier: email, password });
    expect(direct.status).toBe(200);
  });
});

/* ----------------------------------------------------------- signed media */

describe('signed media links (GET /media-signed/*)', () => {
  const folder = `app-security-${randomUUID()}`;
  const key = `${folder}/swatch.txt`;
  const contents = 'walnut swatch, batch 7';

  const pathOf = async (storageKey: string, ttlSeconds?: number): Promise<string> => {
    const url = new URL(await storage.signedUrl(storageKey, ttlSeconds));
    return `${url.pathname}${url.search}`;
  };

  beforeAll(async () => {
    await storage.put(key, contents, { contentType: 'text/plain' });
  });

  afterAll(async () => {
    await fs.rm(path.resolve(env.LOCAL_UPLOAD_DIR, folder), { recursive: true, force: true });
  });

  it('serves the stored file to a link signed for it', async () => {
    const signed = await pathOf(key);
    expect(signed.startsWith(`/media-signed/${key}?`)).toBe(true);

    const response = await request(app).get(signed);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.text).toBe(contents);
  });

  it('refuses an expired link with 403 SIGNED_URL_EXPIRED', async () => {
    const response = await request(app).get(await pathOf(key, -60));

    expectEnvelopeError(response, 403, 'SIGNED_URL_EXPIRED');
    expect(response.text).not.toContain(contents);
  });

  it('refuses a link whose signature was altered or was issued for another file', async () => {
    const signed = new URL(await storage.signedUrl(key), 'http://localhost');
    const signature = signed.searchParams.get('signature')!;
    const flipped = `${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`;
    const tampered = `${signed.pathname}?expires=${signed.searchParams.get('expires')}&signature=${flipped}`;

    const other = new URL(await storage.signedUrl(`${folder}/other.txt`), 'http://localhost');
    const borrowed = `/media-signed/${key}${other.search}`;

    for (const link of [tampered, borrowed]) {
      const response = await request(app).get(link);

      expectEnvelopeError(response, 403, 'SIGNED_URL_INVALID');
      expect(response.text).not.toContain(contents);
    }
  });

  it('answers 404 for a correctly signed link to a file that is not there', async () => {
    const missing = `${folder}/missing.txt`;

    const response = await request(app).get(await pathOf(missing));

    expectEnvelopeError(response, 404, 'NOT_FOUND');
    expect(response.body.error.details).toEqual({ key: missing });
  });

  it('refuses a correctly signed key that climbs out of the upload root', async () => {
    // The server never signs such a key; this checks the route's own second line of defence.
    const escaping = '../../package.json';
    const expires = Date.now() + 60_000;
    const signature = signKey(escaping, expires, env.MEDIA_SIGNING_SECRET);

    const response = await request(app).get(
      `/media-signed/${encodeURIComponent(escaping)}?expires=${expires}&signature=${signature}`,
    );

    expectEnvelopeError(response, 404, 'NOT_FOUND');
    expect(response.text).not.toContain('devDependencies');
  });
});
