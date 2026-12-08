import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { storage } from '../src/container';
import { signKey } from '../src/drivers/storage';
import { passwordService } from '../src/modules/auth/password.service';

/**
 * The guards `app.ts` applies itself: the CORS allowlist (R10), the HMAC-verified `/media-signed/*`
 * route that stands in for an S3 presigned GET when STORAGE_DRIVER=local, and the body parsers
 * every request passes through before routing.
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
  // A storefront page: `/health` answers either realm, `/me/addresses` is the storefront's.
  const allowed = env.WEB_ORIGIN;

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

/* ------------------------------------------------------- realm isolation (A-021) */

describe('each realm answers its own origins only (A-021)', () => {
  const webOrigin = env.WEB_ORIGIN;
  const adminOrigin = env.ADMIN_ORIGIN;
  const email = `cors.admin.${randomUUID()}@clearwood.local`;
  let adminCookie = '';

  beforeAll(async () => {
    const password = 'Rosewood-Teak-2026';
    const role = await prisma.role.findUniqueOrThrow({ where: { code: 'CONTENT_MANAGER' } });
    await prisma.adminUser.create({
      data: {
        email,
        name: 'Cors Admin',
        passwordHash: await passwordService.hash(password),
        status: 'ACTIVE',
        roles: { create: { roleId: role.id } },
      },
    });

    const login = await request(app).post(`${API}/admin/auth/login`).send({ email, password });
    expect(login.status).toBe(200);
    adminCookie = setCookies(login)
      .map((cookie) => cookie.split(';')[0])
      .join('; ');
  });

  it('refuses GET /admin/auth/me from the storefront origin, valid admin cookie or not', async () => {
    // G1: the cookie is valid - with no Origin (a server, curl) and from the admin it answers.
    const direct = await request(app).get(`${API}/admin/auth/me`).set('Cookie', adminCookie);
    expect(direct.status).toBe(200);
    expect(direct.body.data.user.email).toBe(email);

    const fromAdmin = await request(app)
      .get(`${API}/admin/auth/me`)
      .set('Cookie', adminCookie)
      .set('Origin', adminOrigin);
    expect(fromAdmin.status).toBe(200);
    expect(fromAdmin.headers['access-control-allow-origin']).toBe(adminOrigin);
    expect(fromAdmin.headers['access-control-allow-credentials']).toBe('true');

    const fromStorefront = await request(app)
      .get(`${API}/admin/auth/me`)
      .set('Cookie', adminCookie)
      .set('Origin', webOrigin);
    expectEnvelopeError(fromStorefront, 403, 'CORS_ORIGIN_NOT_ALLOWED');
    expect(fromStorefront.headers['access-control-allow-origin']).toBeUndefined();
    expect(JSON.stringify(fromStorefront.body)).not.toContain(email);
  });

  it('refuses the preflight the same way', async () => {
    const preflight = await request(app)
      .options(`${API}/admin/auth/me`)
      .set('Origin', webOrigin)
      .set('Access-Control-Request-Method', 'GET');

    expectEnvelopeError(preflight, 403, 'CORS_ORIGIN_NOT_ALLOWED');
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('reads the route as Express routes it: in any case, with a trailing slash', async () => {
    for (const route of ['/API/V1/ADMIN/AUTH/ME', `${API}/Admin/auth/me/`]) {
      // G1: Express routes this spelling to the admin's /auth/me.
      const direct = await request(app).get(route).set('Cookie', adminCookie);
      expect(direct.status, route).toBe(200);
      expect(direct.body.data.user.email).toBe(email);

      const fromStorefront = await request(app)
        .get(route)
        .set('Cookie', adminCookie)
        .set('Origin', webOrigin);
      expectEnvelopeError(fromStorefront, 403, 'CORS_ORIGIN_NOT_ALLOWED');
      expect(fromStorefront.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it("refuses the admin's origin on a shopper's route, but answers the storefront reads the admin makes", async () => {
    const signIn = await request(app)
      .post(`${API}/auth/login`)
      .set('Origin', adminOrigin)
      .send({ identifier: 'nobody@example.com', password: 'Teakwood-Joinery-2026' });
    expectEnvelopeError(signIn, 403, 'CORS_ORIGIN_NOT_ALLOWED');
    expect(signIn.headers['access-control-allow-origin']).toBeUndefined();

    // System status shows the API's version; the admin reads it from its own origin.
    const version = await request(app).get(`${API}/version`).set('Origin', adminOrigin);
    expect(version.status).toBe(200);
    expect(version.headers['access-control-allow-origin']).toBe(adminOrigin);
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

/* -------------------------------------------------- compressed request bodies */

/**
 * A-024 — `express.json()` and `express.urlencoded()` inflate gzip and deflate bodies on every
 * route, before routing and without authentication. body-parser before 1.20.9 left the decoder
 * piped with no error listener once it had read one complete frame, so bytes arriving after that
 * frame threw an uncaught exception and took the worker down (GHSA-27r3-jxmh-p828).
 *
 * A real socket rather than supertest: the trailing bytes have to reach the server after the frame
 * has been decoded, and 256 KB arrives in several reads. One keep-alive socket, so a request sent
 * after the attack is only answered once the worker has read every byte of it.
 */
describe('compressed request bodies (A-024)', () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const uncaught: unknown[] = [];
  const recordUncaught = (error: unknown): void => {
    uncaught.push(error);
  };
  let server: http.Server;
  let port: number;

  interface Answer {
    status: number;
    body: { success?: boolean; error?: { code?: string } };
    ms: number;
  }

  function send(method: string, target: string, headers = {}, body?: Buffer): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const started = performance.now();
      let answered = false;
      const outgoing = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: target,
          agent,
          headers: body ? { ...headers, 'Content-Length': String(body.length) } : headers,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            answered = true;
            resolve({
              status: response.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Answer['body'],
              ms: performance.now() - started,
            });
          });
        },
      );
      outgoing.on('error', (error) => {
        if (!answered) reject(error);
      });
      outgoing.setTimeout(5_000, () => outgoing.destroy(new Error(`no answer to ${target}`)));
      outgoing.end(body);
    });
  }

  const GZIP_JSON = { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' };
  const frame = gzipSync(JSON.stringify({ quantity: 1 }));

  beforeAll(async () => {
    process.on('uncaughtException', recordUncaught);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    process.off('uncaughtException', recordUncaught);
    agent.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Nothing escaped as an uncaught exception, and the worker still answers on the same socket. */
  async function expectWorkerAlive(): Promise<void> {
    // A decoder error surfaces a tick or two after the bytes that cause it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(uncaught).toEqual([]);

    // Answered only once the worker has read every byte of the request before it on this socket.
    const health = await send('GET', '/health');
    expect(health.status).toBe(200);
  }

  it('survives bytes that arrive after a complete gzip frame (GHSA-27r3-jxmh-p828)', async () => {
    // A zero byte is padding to the decoder, so it stops there; the 256 KB behind it come later.
    const body = Buffer.concat([frame, Buffer.from([0x00]), Buffer.alloc(256 * 1024, 0x58)]);

    // Parsing runs before routing, so an unknown route reaches the parser like any other.
    const answer = await send('POST', `${API}/not-a-route`, GZIP_JSON, body);

    expect(answer.status).toBe(404);
    expect(answer.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    expect(answer.ms).toBeLessThan(1_000);
    await expectWorkerAlive();
  });

  it('answers garbage straight after a gzip frame with 400 MALFORMED_BODY, promptly', async () => {
    // No padding: the decoder reads the garbage as a second member and fails while parsing.
    const body = Buffer.concat([frame, Buffer.alloc(64 * 1024, 0x58)]);

    const answer = await send('POST', `${API}/not-a-route`, GZIP_JSON, body);

    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ success: false, error: { code: 'MALFORMED_BODY' } });
    expect(answer.ms).toBeLessThan(1_000);
    await expectWorkerAlive();
  });
});
