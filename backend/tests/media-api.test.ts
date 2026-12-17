import { createHash, randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import type { Prisma } from '@prisma/client';
import sharp from 'sharp';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { MediaRenditionBackfillResultDto } from '@shared/types/media';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { logger } from '../src/config/logger';
import { prisma } from '../src/config/prisma';
import { storage } from '../src/container';
import { StorageUnavailableError } from '../src/drivers/storage/storage.driver';
import { adminJobsJob } from '../src/jobs/definitions';
import { runJob } from '../src/jobs/jobRunner';
import { passwordService } from '../src/modules/auth/password.service';
import { adminJobKind } from '../src/modules/jobs/adminJobKinds';
import { imageProcessor } from '../src/modules/media/image.processor';

/**
 * Prompt 4 — the media HTTP surface: RBAC, the upload endpoint, dedup, usage-aware deletion,
 * gallery resolution and the audit trail.
 */

const app = createApp();
const TEST_PASSWORD = 'Rosewood-Teak-2026';

function cookiesFrom(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

async function admin(email: string, roleCode: string) {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.upsert({
    where: { email },
    update: { status: 'ACTIVE', failedLoginCount: 0, lockedUntil: null, deletedAt: null },
    create: {
      email,
      name: `Media ${roleCode}`,
      passwordHash: await passwordService.hash(TEST_PASSWORD),
      status: 'ACTIVE',
    },
  });

  await prisma.adminUserRole.upsert({
    where: { adminUserId_roleId: { adminUserId: user.id, roleId: role.id } },
    update: {},
    create: { adminUserId: user.id, roleId: role.id },
  });

  const login = await request(app)
    .post('/api/v1/admin/auth/login')
    .send({ email, password: TEST_PASSWORD });

  const cookies = cookiesFrom(login);
  const csrf =
    cookies
      .find((c) => c.startsWith('cw_adm_csrf='))
      ?.split(';')[0]
      ?.split('=')[1] ?? '';

  return { header: cookies.map((c) => c.split(';')[0]).join('; '), csrf, id: user.id };
}

async function png(width: number, height: number, hex: string): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: hex } })
    .png()
    .toBuffer();
}

/** A PNG signature the upload validator accepts, then a header no image decoder can read. */
function unreadablePng(): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(randomUUID()),
    Buffer.alloc(2_048, 0x5a),
  ]);
}

/** Audit writes are fire-and-forget, so assertions poll rather than read once. */
async function eventually(read: () => Promise<number>, expected: (value: number) => boolean) {
  const deadline = Date.now() + 4000;
  let value = await read();
  while (!expected(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    value = await read();
  }
  return value;
}

let catalogManager: Awaited<ReturnType<typeof admin>>;
let orderManager: Awaited<ReturnType<typeof admin>>;

beforeAll(async () => {
  catalogManager = await admin('media.catalog@clearwood.local', 'CATALOG_MANAGER');
  orderManager = await admin('media.orders@clearwood.local', 'ORDER_MANAGER');
});

describe('media RBAC (R10)', () => {
  it('rejects an anonymous request with 401', async () => {
    const response = await request(app).get('/api/v1/admin/media');
    expect(response.status).toBe(401);
  });

  it('rejects an admin without media permissions with 403', async () => {
    const response = await request(app)
      .get('/api/v1/admin/media')
      .set('Cookie', orderManager.header);

    expect(response.status).toBe(403);
  });

  it('lets a CATALOG_MANAGER list the library', async () => {
    const response = await request(app)
      .get('/api/v1/admin/media')
      .set('Cookie', catalogManager.header);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.meta).toMatchObject({ page: 1 });
  });
});

describe('the library list', () => {
  it('reads a date-only from and to as whole IST days, and stops before an instant to (A-082 class)', async () => {
    const tag = `istwindow${Date.now()}`;
    const upload = async (name: string, hex: string): Promise<string> => {
      const response = await request(app)
        .post('/api/v1/admin/media/upload')
        .set('Cookie', catalogManager.header)
        .set('X-CSRF-Token', catalogManager.csrf)
        .attach('files', await png(320, 320, hex), name);
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body.data.uploaded[0].media.id as string;
    };
    // 31 March 2027 14:00 IST, and 1 April 2027 00:30 IST (still 31 March in UTC).
    const april1Early = new Date('2027-03-31T19:00:00.000Z');
    const march = await upload(`${tag}-march.png`, '#5B3A29');
    const april = await upload(`${tag}-april.png`, '#29455B');
    await prisma.media.update({
      where: { id: march },
      data: { createdAt: new Date('2027-03-31T08:30:00.000Z') },
    });
    await prisma.media.update({ where: { id: april }, data: { createdAt: april1Early } });

    const listed = async (window: Record<string, string>) => {
      const response = await request(app)
        .get('/api/v1/admin/media')
        .query({ search: tag, ...window })
        .set('Cookie', catalogManager.header);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return (response.body.data as { id: string }[]).map((row) => row.id);
    };

    expect(await listed({ from: '2027-03-31', to: '2027-03-31' })).toEqual([march]);
    expect(await listed({ from: '2027-04-01', to: '2027-04-01' })).toEqual([april]);
    expect(await listed({ from: '2027-03-31', to: april1Early.toISOString() })).toEqual([march]);
  });
});

describe('POST /api/v1/admin/media/upload', () => {
  it('stores the original, generates renditions and audits exactly one row', async () => {
    const before = await prisma.auditLog.count({ where: { entity: 'Media', action: 'CREATE' } });

    const response = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', await png(1400, 1000, '#8A5A3B'), 'walnut-console.png');

    expect(response.status).toBe(201);

    const uploaded = response.body.data.uploaded[0];
    expect(uploaded.deduplicated).toBe(false);
    expect(uploaded.media.status).toBe('READY');
    expect(uploaded.media.variants.length).toBeGreaterThan(0);
    expect(uploaded.media.blurhash).toBeTruthy();
    expect(uploaded.media.lqipDataUri).toMatch(/^data:image\//);
    expect(uploaded.media.checksumSha256).toHaveLength(64);
    // The key is derived, never taken from the uploaded name.
    expect(uploaded.media.path).toMatch(/^[a-z-]+\/\d{4}\/\d{2}\//);

    const after = await eventually(
      () => prisma.auditLog.count({ where: { entity: 'Media', action: 'CREATE' } }),
      (value) => value > before,
    );
    expect(after).toBe(before + 1);
  });

  it('deduplicates identical bytes instead of storing them twice', async () => {
    const bytes = await png(600, 600, '#2E7D5B');

    const first = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', bytes, 'dup-a.png');

    const second = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', bytes, 'dup-b.png');

    expect(second.body.data.uploaded[0].deduplicated).toBe(true);
    expect(second.body.data.uploaded[0].media.id).toBe(first.body.data.uploaded[0].media.id);

    const checksum = first.body.data.uploaded[0].media.checksumSha256;
    expect(await prisma.media.count({ where: { checksumSha256: checksum } })).toBe(1);
  });

  it('refuses a file whose bytes are not a real image', async () => {
    const response = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', Buffer.from('<?php system($_GET[0]); ?>'), 'evil.png');

    expect(response.status).toBe(415);
    expect(response.body.error.code).toBeTruthy();
  });

  it('refuses a TIFF even when it arrives named and typed as a PNG (A-024)', async () => {
    const tiff = await sharp({
      create: { width: 1200, height: 900, channels: 3, background: '#5B4636' },
    })
      .tiff()
      .toBuffer();
    const before = await prisma.media.count();

    const response = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', tiff, { filename: 'scanned-swatch.png', contentType: 'image/png' });

    expect(response.status).toBe(415);
    expect(response.body.error).toMatchObject({
      code: 'UNSUPPORTED_FILE_TYPE',
      // UX-58: the multipart part the file came in.
      details: { fileName: 'scanned-swatch.png', declared: 'image/png', field: 'files' },
    });
    expect(await prisma.media.count()).toBe(before);
  });

  it('refuses an image no decoder can read with 422 MEDIA_UNPROCESSABLE naming it, and stores nothing (S5)', async () => {
    const bytes = unreadablePng();
    const stem = `warped-veneer-${randomUUID().slice(0, 8)}`;

    const response = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', bytes, `${stem}.png`);

    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.error).toMatchObject({
      code: 'MEDIA_UNPROCESSABLE',
      details: { field: 'files', fileName: `${stem}.png` },
    });
    expect(response.body.error.message).toContain(`"${stem}.png" could not be read as an image`);
    // No asset (not even a FAILED one) and no file.
    const checksum = createHash('sha256').update(bytes).digest('hex');
    expect(await prisma.media.count({ where: { checksumSha256: checksum } })).toBe(0);
    const now = new Date();
    const month = `uploads/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/`;
    expect((await storage.list(month)).keys.filter((key) => key.includes(stem))).toEqual([]);
  });

  /** Both types are on the default allowlists; the image pipeline threw on them and answered 500. */
  it.each([
    ['a PDF', 'care-guide.pdf', 'DOCUMENT', 'application/pdf', '%PDF-1.4\n%%EOF\n'],
    ['a video', 'assembly.mp4', 'VIDEO', 'video/mp4', '\u0000\u0000\u0000\u0018ftypisom'],
  ])(
    'stores %s as uploaded, with no image processing (A-024)',
    async (_name, fileName, kind, mimeType, head) => {
      const bytes = Buffer.concat([Buffer.from(head, 'latin1'), Buffer.from(randomUUID())]);

      const response = await request(app)
        .post('/api/v1/admin/media/upload')
        .set('Cookie', catalogManager.header)
        .set('X-CSRF-Token', catalogManager.csrf)
        .attach('files', bytes, fileName);

      expect(response.status).toBe(201);
      const media = response.body.data.uploaded[0].media;
      expect(media).toMatchObject({ kind, mimeType, status: 'READY', width: null, height: null });
      expect(media.variants).toEqual([]);
      expect((await storage.get(media.path)).equals(bytes)).toBe(true);
    },
  );

  it('requires the CSRF header', async () => {
    const response = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .attach('files', await png(40, 40, '#B23B3B'), 'nocsrf.png');

    expect(response.status).toBe(403);
  });

  it('answers a file above MAX_UPLOAD_SIZE_MB with 413 FILE_TOO_LARGE, not a 500', async () => {
    const oversized = Buffer.alloc(env.MAX_UPLOAD_SIZE_MB * 1024 * 1024 + 1024);
    (await png(8, 8, '#B4613A')).copy(oversized);

    const response = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', oversized, 'huge.png');

    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe('FILE_TOO_LARGE');
    expect(response.body.error.details).toMatchObject({ field: 'files' });
  });
});

describe('a failed upload never poisons de-duplication (A-055)', () => {
  const uploadBytes = (bytes: Buffer, name: string) =>
    request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', bytes, name);
  const checksumOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const rowsOf = (bytes: Buffer) =>
    prisma.media.findMany({ where: { checksumSha256: checksumOf(bytes) } });

  /** The disk under the upload root refuses its next write with ENOSPC, as a full disk does. */
  function diskFullOnce(): void {
    const root = path.resolve(env.LOCAL_UPLOAD_DIR) + path.sep;
    const realWriteFile = fsPromises.writeFile.bind(fsPromises);
    let full = true;
    vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (file, data, options) => {
      if (full && typeof file === 'string' && file.startsWith(root)) {
        full = false;
        throw Object.assign(new Error(`ENOSPC: no space left on device, open '${file}'`), {
          code: 'ENOSPC',
          errno: -28,
          syscall: 'open',
          path: file,
        });
      }
      return realWriteFile(file, data, options);
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it('answers 503 STORAGE_UNAVAILABLE with Retry-After when the disk is full, logs why at error, and the next try takes the asset over (S5)', async () => {
    const bytes = await png(1150, 950, '#2E6B4F');
    const logged = vi.spyOn(logger, 'error');
    diskFullOnce();

    const failed = await uploadBytes(bytes, 'sheesham-console.png');

    expect(failed.status, JSON.stringify(failed.body)).toBe(503);
    expect(failed.headers['retry-after']).toBe('60');
    expect(failed.body.error.code).toBe('STORAGE_UNAVAILABLE');
    // The disk's own words, which name a server path, go to the log at error, never to the client.
    expect(JSON.stringify(failed.body)).not.toMatch(/ENOSPC|no space/);
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ code: 'ENOSPC' }) }),
      expect.any(String),
    );
    const [row] = await rowsOf(bytes);
    expect(row).toMatchObject({
      status: 'FAILED',
      processingError: 'Storing this file failed. Upload the file again.',
    });

    const retried = await uploadBytes(bytes, 'sheesham-console.png');
    expect(retried.status, JSON.stringify(retried.body)).toBe(201);
    expect(retried.body.data.uploaded[0].media).toMatchObject({ id: row!.id, status: 'READY' });
  });

  it('answers the same bytes uploaded after a storage failure with a fresh, READY upload of the same asset', async () => {
    const bytes = await png(1300, 900, '#7A3B2E');
    vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));

    const failed = await uploadBytes(bytes, 'kiln-dried-teak.png');
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const [ghost] = await rowsOf(bytes);
    expect(ghost).toBeDefined();

    const retried = await uploadBytes(bytes, 'kiln-dried-teak.png');
    expect(retried.status, JSON.stringify(retried.body)).toBe(201);
    const uploaded = retried.body.data.uploaded[0];
    expect(uploaded.deduplicated).toBe(false);
    // The same asset, so anything that already points at it is mended too.
    expect(uploaded.media).toMatchObject({ id: ghost!.id, status: 'READY', processingError: null });
    expect(uploaded.media.path).not.toMatch(/^pending\//);
    expect(uploaded.media.variants.length).toBeGreaterThan(0);
    for (const url of [
      uploaded.media.url,
      ...uploaded.media.variants.map((v: { url: string }) => v.url),
    ]) {
      expect((await request(app).get(new URL(url).pathname)).status, url).toBe(200);
    }
    expect(await rowsOf(bytes)).toHaveLength(1);
  });

  it('marks the row FAILED, with the next step, when the upload fails before its file is stored', async () => {
    const bytes = await png(1200, 800, '#2E5A7A');
    const serverPath = 'C:\\srv\\clearwood\\storage\\uploads\\uploads\\2026\\12\\oak-panel.png';
    vi.spyOn(storage, 'put').mockRejectedValueOnce(
      new Error(`ENOSPC: no space left on device, open '${serverPath}'`),
    );

    expect((await uploadBytes(bytes, 'oak-panel.png')).status).toBeGreaterThanOrEqual(500);

    const rows = await rowsOf(bytes);
    expect(rows).toHaveLength(1);
    // What staff read: what to do. The server's own error text (a path here) stays in the log.
    expect(rows[0]).toMatchObject({
      status: 'FAILED',
      processingError: 'Storing this file failed. Upload the file again.',
    });
  });

  it('never answers a row whose renditions failed as an upload, and builds it again from the same bytes', async () => {
    const bytes = await png(1400, 1000, '#5E7A2E');
    const realPut = storage.put.bind(storage);
    let puts = 0;
    vi.spyOn(storage, 'put').mockImplementation(async (key, body, options) => {
      puts += 1;
      // The original is stored; the first rendition is not.
      if (puts === 2) throw new Error('S3: SlowDown');
      return realPut(key, body, options);
    });

    const first = await uploadBytes(bytes, 'jaali-screen.png');
    const [row] = await rowsOf(bytes);
    expect(row?.status).toBe('FAILED');
    expect(row?.processingError).toBe(
      "Building this file's sizes failed. Upload the file again, or reprocess it.",
    );
    expect(first.status === 201 ? first.body.data.uploaded[0].media.status : 'FAILED').toBe(
      'FAILED',
    );
    vi.restoreAllMocks();

    const second = await uploadBytes(bytes, 'jaali-screen.png');
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.data.uploaded[0]).toMatchObject({
      deduplicated: false,
      media: { id: row!.id, status: 'READY' },
    });
    expect(second.body.data.uploaded[0].media.variants.length).toBeGreaterThan(0);
  });

  it('takes over an upload a crash left PROCESSING once it has been silent past MEDIA_UPLOAD_STALE_SECONDS', async () => {
    const bytes = await png(1100, 1100, '#7A2E6B');
    const checksum = checksumOf(bytes);
    // Two hours: past any window the setting allows (at most one hour).
    const silentSince = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const stuck = await prisma.media.create({
      data: {
        disk: storage.name,
        path: `pending/${checksum}`,
        kind: 'IMAGE',
        status: 'PROCESSING',
        mimeType: 'image/png',
        originalName: 'stuck.png',
        sizeBytes: bytes.length,
        checksum,
        checksumSha256: checksum,
        updatedAt: silentSince,
      },
    });

    const response = await uploadBytes(bytes, 'stuck.png');

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.data.uploaded[0]).toMatchObject({
      deduplicated: false,
      media: { id: stuck.id, status: 'READY' },
    });
  });

  it('refuses the same bytes with 409 while another upload of them is still being processed', async () => {
    const bytes = await png(1000, 700, '#2E7A6F');
    const checksum = checksumOf(bytes);
    const live = await prisma.media.create({
      data: {
        disk: storage.name,
        path: `pending/${checksum}`,
        kind: 'IMAGE',
        status: 'PROCESSING',
        mimeType: 'image/png',
        originalName: 'still-going.png',
        sizeBytes: bytes.length,
        checksum,
        checksumSha256: checksum,
      },
    });

    const response = await uploadBytes(bytes, 'again.png');

    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.error).toMatchObject({
      code: 'MEDIA_UPLOAD_IN_PROGRESS',
      details: { id: live.id, name: 'still-going.png' },
    });
    expect((await prisma.media.findUniqueOrThrow({ where: { id: live.id } })).status).toBe(
      'PROCESSING',
    );
  });

  it('lets one of two uploads at once take over a failed row, and refuses the other (real MySQL)', async () => {
    const bytes = await png(1250, 850, '#6F2E7A');
    vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
    await uploadBytes(bytes, 'twin.png');
    vi.restoreAllMocks();
    const [failed] = await rowsOf(bytes);
    expect(failed?.status).toBe('FAILED');

    // Each attempt pauses while it decodes, before it claims the row, so both claim it at once.
    const realPrepare = imageProcessor.prepareOriginal.bind(imageProcessor);
    vi.spyOn(imageProcessor, 'prepareOriginal').mockImplementation(async (buffer, mime) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return realPrepare(buffer, mime);
    });

    const answers = await Promise.all([
      uploadBytes(bytes, 'twin-a.png'),
      uploadBytes(bytes, 'twin-b.png'),
    ]);

    const statuses = answers.map((answer) => answer.status).sort();
    expect(statuses, JSON.stringify(answers.map((answer) => answer.body))).toEqual([201, 409]);
    const won = answers.find((answer) => answer.status === 201)!;
    expect(won.body.data.uploaded[0]).toMatchObject({
      deduplicated: false,
      media: { id: failed!.id, status: 'READY' },
    });
    expect(answers.find((answer) => answer.status === 409)!.body.error.code).toBe(
      'MEDIA_UPLOAD_IN_PROGRESS',
    );
    const rows = await rowsOf(bytes);
    expect(rows.map((row) => row.status)).toEqual(['READY']);
  });

  it('lands two different images uploaded at the same moment, each with its renditions (S3, A-055 class)', async () => {
    // A transaction of the test's own holds the gap new renditions are written into, so the
    // uploads reach their last write and wait there; it lets go once both wait, or 3 s after the
    // first does (read from performance_schema, which is live), and the two writes meet - the
    // admin's two files in one drop, at the worst moment.
    let seen = 0;
    let both: Promise<request.Response[]> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM MediaVariant WHERE mediaId = 'zzzzzzzzzzzzzzzzzzzzzzzz' FOR UPDATE`;
        both = Promise.all([
          uploadBytes(await png(640, 480, '#1F4E5F'), 'pair-teal.png'),
          uploadBytes(await png(640, 480, '#8A5A44'), 'pair-walnut.png'),
        ]);
        let firstAt = -1;
        for (let poll = 0; poll < 150 && seen < 2; poll += 1) {
          if (firstAt >= 0 && poll - firstAt >= 30) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
          const [row] = await tx.$queryRaw<{ n: bigint }[]>`
            SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w
            JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
            WHERE l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = 'MediaVariant'`;
          const waiting = Number(row?.n ?? 0);
          if (waiting > 0 && firstAt < 0) firstAt = poll;
          seen = Math.max(seen, waiting);
        }
      },
      { timeout: 30_000 },
    );
    const answers = await both!;

    expect(seen).toBeGreaterThanOrEqual(1);
    expect(
      answers.map((answer) => answer.status),
      JSON.stringify(answers.map((answer) => answer.body)),
    ).toEqual([201, 201]);
    for (const answer of answers) {
      const media = answer.body.data.uploaded[0].media as { id: string; status: string };
      expect(media.status).toBe('READY');
      expect(await prisma.mediaVariant.count({ where: { mediaId: media.id } })).toBeGreaterThan(0);
    }
  });
});

describe('metadata, usage and deletion', () => {
  it('updates alt text and the focal point', async () => {
    const upload = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', await png(900, 700, '#7E8C77'), 'sage-chair.png');

    const id = upload.body.data.uploaded[0].media.id;

    const response = await request(app)
      .patch(`/api/v1/admin/media/${id}`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .send({ altText: 'Sage green accent chair', focalPoint: { x: 40, y: 30 }, tags: ['chair'] });

    expect(response.status).toBe(200);
    expect(response.body.data.altText).toBe('Sage green accent chair');
    expect(response.body.data.focalPoint).toEqual({ x: 40, y: 30 });
    expect(response.body.data.tags).toContain('chair');
  });

  it('rejects an invalid focal point with 422 (R2)', async () => {
    const media = await prisma.media.findFirstOrThrow({ where: { deletedAt: null } });

    const response = await request(app)
      .patch(`/api/v1/admin/media/${media.id}`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .send({ focalPoint: { x: 400, y: -2 } });

    expect(response.status).toBe(422);
  });

  it('blocks a hard delete while the asset is in use, and allows a forced one', async () => {
    // A throwaway asset, attached through the real endpoint, so the seeded demo data is untouched.
    const upload = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', await png(1280, 1024, '#1E1A16'), 'disposable.png');

    const mediaId = upload.body.data.uploaded[0].media.id;
    const product = await prisma.product.findFirstOrThrow({ where: { deletedAt: null } });

    const attached = await request(app)
      .post(`/api/v1/admin/products/${product.id}/media`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .send({ items: [{ mediaId, role: 'GALLERY' }] });

    expect(attached.status).toBe(201);
    expect(await prisma.mediaUsage.count({ where: { mediaId } })).toBe(1);

    const blocked = await request(app)
      .delete(`/api/v1/admin/media/${mediaId}/permanent`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf);

    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('MEDIA_IN_USE');
    expect(await prisma.media.count({ where: { id: mediaId } })).toBe(1);

    const forced = await request(app)
      .delete(`/api/v1/admin/media/${mediaId}/permanent`)
      .query({ force: true })
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf);

    expect(forced.status).toBe(200);
    expect(await prisma.media.count({ where: { id: mediaId } })).toBe(0);
    expect(await prisma.mediaUsage.count({ where: { mediaId } })).toBe(0);
    expect(await prisma.mediaVariant.count({ where: { mediaId } })).toBe(0);

    const audited = await eventually(
      () =>
        prisma.auditLog.count({
          where: { entity: 'Media', entityId: mediaId, action: 'DELETE' },
        }),
      (value) => value > 0,
    );
    expect(audited).toBeGreaterThan(0);
  });

  it('refuses a product image below MIN_PRODUCT_IMAGE_DIMENSION before writing anything', async () => {
    const upload = async (width: number, height: number, hex: string, name: string) => {
      const response = await request(app)
        .post('/api/v1/admin/media/upload')
        .set('Cookie', catalogManager.header)
        .set('X-CSRF-Token', catalogManager.csrf)
        .attach('files', await png(width, height, hex), name);
      // The library itself takes small images: icons, swatches and logos are small.
      expect(response.status).toBe(201);
      return response.body.data.uploaded[0].media.id as string;
    };
    const exact = await upload(1024, 1024, '#6B5646', 'exact-minimum.png');
    const short = await upload(1400, 900, '#5B4636', 'too-short.png');
    const product = await prisma.product.findFirstOrThrow({ where: { deletedAt: null } });
    const before = await prisma.productMedia.count({ where: { productId: product.id } });

    const refused = await request(app)
      .post(`/api/v1/admin/products/${product.id}/media`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .send({
        items: [
          { mediaId: exact, role: 'GALLERY' },
          { mediaId: short, role: 'GALLERY' },
        ],
      });

    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('IMAGE_TOO_SMALL');
    expect(refused.body.error.details).toEqual({
      mediaId: short,
      width: 1400,
      height: 900,
      minDimension: env.MIN_PRODUCT_IMAGE_DIMENSION,
      // UX-58: the second item's image is the one too small.
      field: 'items.1.mediaId',
    });
    // Not even the valid first item was written.
    expect(await prisma.productMedia.count({ where: { productId: product.id } })).toBe(before);

    const accepted = await request(app)
      .post(`/api/v1/admin/products/${product.id}/media`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .send({ items: [{ mediaId: exact, role: 'GALLERY' }] });
    expect(accepted.status).toBe(201);

    await request(app)
      .delete(`/api/v1/admin/products/${product.id}/media/${accepted.body.data[0].id}`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .expect(200);
  });

  /**
   * A-024's sibling: once PDFs and videos upload, each may fill only the slots its kind can - a PDF
   * shown as the product's primary image is a broken image on every card.
   */
  it('attaches a document or a video only to a role its kind can fill', async () => {
    const upload = async (head: string, name: string) => {
      const response = await request(app)
        .post('/api/v1/admin/media/upload')
        .set('Cookie', catalogManager.header)
        .set('X-CSRF-Token', catalogManager.csrf)
        .attach(
          'files',
          Buffer.concat([Buffer.from(head, 'latin1'), Buffer.from(randomUUID())]),
          name,
        );
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body.data.uploaded[0].media.id as string;
    };
    const pdf = await upload('%PDF-1.4\n%%EOF\n', 'dimension-sheet.pdf');
    const video = await upload('\u0000\u0000\u0000\u0018ftypisom', 'assembly.mp4');
    const product = await prisma.product.findFirstOrThrow({ where: { deletedAt: null } });
    const before = await prisma.productMedia.count({ where: { productId: product.id } });

    const attach = (mediaId: string, role: string) =>
      request(app)
        .post(`/api/v1/admin/products/${product.id}/media`)
        .set('Cookie', catalogManager.header)
        .set('X-CSRF-Token', catalogManager.csrf)
        .send({ items: [{ mediaId, role }] });

    for (const [mediaId, kind, role] of [
      [pdf, 'DOCUMENT', 'PRIMARY'],
      [pdf, 'DOCUMENT', 'GALLERY'],
      [video, 'VIDEO', 'PRIMARY'],
      [video, 'VIDEO', 'DIMENSION_SHEET'],
    ] as const) {
      const refused = await attach(mediaId, role);
      expect(refused.status, `${kind} as ${role}`).toBe(422);
      expect(refused.body.error).toMatchObject({
        code: 'MEDIA_KIND_NOT_ALLOWED',
        // The role of the first (only) item: a nested field is named by its path (UX-58).
        details: { mediaId, kind, role, field: 'items.0.role' },
      });
    }
    expect(await prisma.productMedia.count({ where: { productId: product.id } })).toBe(before);

    const sheet = await attach(pdf, 'DIMENSION_SHEET');
    expect(sheet.status, JSON.stringify(sheet.body)).toBe(201);
    const clip = await attach(video, 'VIDEO');
    expect(clip.status, JSON.stringify(clip.body)).toBe(201);

    for (const row of [...sheet.body.data, ...clip.body.data] as { id: string }[]) {
      await request(app)
        .delete(`/api/v1/admin/products/${product.id}/media/${row.id}`)
        .set('Cookie', catalogManager.header)
        .set('X-CSRF-Token', catalogManager.csrf)
        .expect(200);
    }
  });

  it('never resolves a document or a video into an image slot', async () => {
    const response = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach(
        'files',
        Buffer.concat([Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1'), Buffer.from(randomUUID())]),
        'not-a-banner.pdf',
      );
    expect(response.status).toBe(201);
    const pdf = response.body.data.uploaded[0].media.id as string;
    const photo = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', await png(64, 64, '#3B6B5A'), 'a-real-image.png');
    const image = photo.body.data.uploaded[0].media.id as string;

    const { publicImageService } = await import('../src/modules/media/publicImage.service');
    const resolved = await publicImageService.load([{ ids: [pdf, image], labels: ['THUMB'] }]);

    // G1: the photo resolves, so an empty answer for the PDF is the kind check, not a dead query.
    expect(resolved.get(image, ['THUMB'])?.mediaId).toBe(image);
    expect(resolved.get(pdf, ['THUMB'])).toBeNull();
  });

  it('publishes the product-image minimum in the upload config (default 1024 px)', async () => {
    const response = await request(app)
      .get('/api/v1/admin/media/config')
      .set('Cookie', catalogManager.header);

    expect(response.status).toBe(200);
    expect(env.MIN_PRODUCT_IMAGE_DIMENSION).toBe(1024);
    expect(response.body.data.minProductImageDimension).toBe(1024);
  });

  it('soft delete hides the asset but keeps the row, and restore brings it back', async () => {
    const upload = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', await png(300, 300, '#E3DACE'), 'temporary.png');

    const id = upload.body.data.uploaded[0].media.id;

    await request(app)
      .delete(`/api/v1/admin/media/${id}`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .expect(200);

    // D6 — the row survives, it is just filtered out of the default listing.
    const row = await prisma.media.findUniqueOrThrow({ where: { id } });
    expect(row.deletedAt).not.toBeNull();

    const list = await request(app)
      .get('/api/v1/admin/media')
      .query({ limit: 100 })
      .set('Cookie', catalogManager.header);

    expect(list.body.data.some((item: { id: string }) => item.id === id)).toBe(false);

    const restored = await request(app)
      .post(`/api/v1/admin/media/${id}/restore`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf);

    expect(restored.status).toBe(200);
    expect((await prisma.media.findUniqueOrThrow({ where: { id } })).deletedAt).toBeNull();
  });

  it('reports orphaned files without deleting anything (gc dry run)', async () => {
    const response = await request(app)
      .get('/api/v1/admin/media/gc')
      .set('Cookie', catalogManager.header);

    expect(response.status).toBe(200);
    expect(response.body.data.dryRun).toBe(true);
    expect(Array.isArray(response.body.data.orphanedFiles)).toBe(true);
  });

  it('names parentId when a folder would sit inside itself (UX-58)', async () => {
    const write = (method: 'post' | 'patch', path: string, body: object) =>
      request(app)
        [method](`/api/v1/admin${path}`)
        .set('Cookie', catalogManager.header)
        .set('X-CSRF-Token', catalogManager.csrf)
        .send(body);
    const outer = await write('post', '/media-folders', { name: `Outer ${randomUUID()}` });
    expect(outer.status, JSON.stringify(outer.body)).toBe(201);
    const inner = await write('post', '/media-folders', {
      name: `Inner ${randomUUID()}`,
      parentId: outer.body.data.id,
    });
    expect(inner.status, JSON.stringify(inner.body)).toBe(201);

    const cycle = await write('patch', `/media-folders/${outer.body.data.id}`, {
      parentId: inner.body.data.id,
    });
    expect(cycle.status).toBe(409);
    expect(cycle.body.error).toMatchObject({
      code: 'MEDIA_FOLDER_CYCLE',
      details: { field: 'parentId' },
    });
  });
});

describe('replacing and reprocessing the file of an asset', () => {
  type Stored = { id: string; url: string; variants: { url: string }[] };
  const urlsOf = (media: Stored) => [media.url, ...media.variants.map((variant) => variant.url)];
  const served = async (url: string) => (await request(app).get(new URL(url).pathname)).status;

  async function uploadAs(name: string, hex: string): Promise<Stored> {
    const response = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', await png(900, 900, hex), name);
    return response.body.data.uploaded[0].media;
  }

  it('keeps every file when the new file has the same name, under new URLs', async () => {
    const before = await uploadAs('same-name.png', '#6B2F2F');

    const response = await request(app)
      .post(`/api/v1/admin/media/${before.id}/replace`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', await png(900, 900, '#2F6B3A'), 'same-name.png');

    expect(response.status).toBe(200);
    const after: Stored & { status: string } = response.body.data;
    expect(after.status).toBe('READY');
    expect(after.variants.length).toBeGreaterThan(0);
    for (const url of urlsOf(after)) expect(await served(url), url).toBe(200);
    // Browsers and nginx keep media URLs as immutable, so new bytes need new URLs.
    for (const url of urlsOf(before)) expect(urlsOf(after)).not.toContain(url);
    for (const url of urlsOf(before)) expect(await served(url), url).toBe(404);
  });

  it('keeps every file after a reprocess', async () => {
    const before = await uploadAs('reprocess-me.png', '#3A2F6B');

    const response = await request(app)
      .post(`/api/v1/admin/media/${before.id}/reprocess`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf);

    expect(response.status).toBe(200);
    for (const url of urlsOf(response.body.data)) expect(await served(url), url).toBe(200);
  });

  /** The asset's row as it stands, and every stored file that carries its id. */
  async function stateOf(id: string) {
    const row = await prisma.media.findUniqueOrThrow({
      where: { id },
      include: { variants: true },
    });
    const keys = [row.path, ...row.variants.map((variant) => variant.path)].sort();
    const month = row.path.split('/').slice(0, 3).join('/');
    const files = (await storage.list(`${month}/${id}-`)).keys.sort();
    return { row, keys, files };
  }

  const replaceWith = (id: string, bytes: Buffer, name: string) =>
    request(app)
      .post(`/api/v1/admin/media/${id}/replace`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', bytes, name);
  const reprocess = (id: string) =>
    request(app)
      .post(`/api/v1/admin/media/${id}/reprocess`)
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf);

  /** storage.put that stores the first file of a run (its original) and fails the second. */
  function failSecondPut(): void {
    const realPut = storage.put.bind(storage);
    let puts = 0;
    vi.spyOn(storage, 'put').mockImplementation(async (key, body, options) => {
      puts += 1;
      if (puts === 2) throw new Error('ENOSPC: no space left on device');
      return realPut(key, body, options);
    });
  }

  it('leaves the asset exactly as it was when a replace fails, and keeps none of its new files (A-055 class)', async () => {
    const asset = await uploadAs('steady-replace.png', '#4F6B2F');
    const before = await stateOf(asset.id);
    expect(before.row.status).toBe('READY');
    expect(before.files).toEqual(before.keys);

    failSecondPut();
    const response = await replaceWith(asset.id, await png(900, 900, '#6B4F2F'), 'new.png');
    vi.restoreAllMocks();

    expect(response.status).toBeGreaterThanOrEqual(500);
    const after = await stateOf(asset.id);
    expect(after.row).toMatchObject({
      status: 'READY',
      path: before.row.path,
      checksumSha256: before.row.checksumSha256,
      processingError: null,
    });
    expect(after.keys).toEqual(before.keys);
    expect(after.files).toEqual(before.keys);
    for (const url of urlsOf(asset)) expect(await served(url), url).toBe(200);
  });

  it('leaves the asset exactly as it was when a reprocess fails (A-055 class)', async () => {
    const asset = await uploadAs('steady-reprocess.png', '#2F4F6B');
    const before = await stateOf(asset.id);

    failSecondPut();
    const response = await reprocess(asset.id);
    vi.restoreAllMocks();

    expect(response.status).toBeGreaterThanOrEqual(500);
    const after = await stateOf(asset.id);
    expect(after.row).toMatchObject({ status: 'READY', path: before.row.path });
    expect(after.keys).toEqual(before.keys);
    expect(after.files).toEqual(before.keys);
    for (const url of urlsOf(asset)) expect(await served(url), url).toBe(200);
  });

  it('lets one of two reprocesses at once switch the asset, and refuses the other (real MySQL)', async () => {
    const asset = await uploadAs('twice-reprocessed.png', '#6B2F5A');
    const realPrepare = imageProcessor.prepareOriginal.bind(imageProcessor);
    vi.spyOn(imageProcessor, 'prepareOriginal').mockImplementation(async (buffer, mime) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return realPrepare(buffer, mime);
    });

    const answers = await Promise.all([reprocess(asset.id), reprocess(asset.id)]);
    vi.restoreAllMocks();

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(answers.find((answer) => answer.status === 409)!.body.error).toMatchObject({
      code: 'MEDIA_CHANGED',
      details: { id: asset.id, name: 'twice-reprocessed.png' },
    });
    const after = await stateOf(asset.id);
    expect(after.row.status).toBe('READY');
    expect(after.keys.length).toBeGreaterThan(1);
    // The loser's files went with it; the winner's replaced the first upload's.
    expect(after.files).toEqual(after.keys);
    for (const url of urlsOf(asset)) expect(await served(url), url).toBe(404);
  });

  it('refuses to reprocess an upload whose file was never stored, saying to upload it again', async () => {
    const checksum = createHash('sha256').update(randomUUID()).digest('hex');
    const never = await prisma.media.create({
      data: {
        disk: storage.name,
        path: `pending/${checksum}`,
        kind: 'IMAGE',
        status: 'FAILED',
        mimeType: 'image/png',
        originalName: 'never-stored.png',
        sizeBytes: 1024,
        checksum,
        checksumSha256: checksum,
        processingError: 'Storing this file failed (ENOSPC). Upload the file again.',
      },
    });

    const response = await reprocess(never.id);

    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.error).toMatchObject({
      code: 'MEDIA_NOT_STORED',
      details: { id: never.id, name: 'never-stored.png' },
    });
  });

  it('refuses a new file no decoder can read with 422 MEDIA_UNPROCESSABLE, and leaves the asset as it was (S5)', async () => {
    const asset = await uploadAs('steady-unreadable.png', '#2F6B5A');
    const before = await stateOf(asset.id);
    expect(before.row.status).toBe('READY');

    const response = await replaceWith(asset.id, unreadablePng(), 'scanned-badly.png');

    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.error).toMatchObject({
      code: 'MEDIA_UNPROCESSABLE',
      details: { field: 'files', fileName: 'scanned-badly.png' },
    });
    const after = await stateOf(asset.id);
    expect(after.row).toMatchObject({
      status: 'READY',
      path: before.row.path,
      checksumSha256: before.row.checksumSha256,
    });
    expect(after.keys).toEqual(before.keys);
    expect(after.files).toEqual(before.keys);
  });

  it('refuses to reprocess a stored file no decoder can read with 422 MEDIA_UNPROCESSABLE, changing nothing (S5)', async () => {
    const asset = await uploadAs('stored-unreadable.png', '#6B5A2F');
    const before = await stateOf(asset.id);
    expect(before.keys.length).toBeGreaterThan(1);
    // The stored original went bad on the disk.
    await storage.put(before.row.path, unreadablePng());

    const response = await reprocess(asset.id);

    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.error).toMatchObject({
      code: 'MEDIA_UNPROCESSABLE',
      details: { id: asset.id, fileName: 'stored-unreadable.png' },
    });
    const after = await stateOf(asset.id);
    expect(after.row).toMatchObject({ status: 'READY', path: before.row.path });
    expect(after.keys).toEqual(before.keys);
    expect(after.files).toEqual(before.keys);
  });

  it('answers a replace that landed as done when its old files cannot be removed, leaving them to the garbage report (S5)', async () => {
    const asset = await uploadAs('old-files-linger.png', '#5A2F6B');
    const before = await stateOf(asset.id);
    vi.spyOn(storage, 'deleteMany').mockRejectedValueOnce(
      new StorageUnavailableError('deleteMany', new Error('EBUSY: resource busy or locked')),
    );

    const response = await replaceWith(asset.id, await png(900, 900, '#2F5A6B'), 'new-grain.png');
    vi.restoreAllMocks();

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const after = await stateOf(asset.id);
    expect(after.row).toMatchObject({ status: 'READY', originalName: 'new-grain.png' });
    expect(after.row.path).not.toBe(before.row.path);
    for (const url of urlsOf(response.body.data)) expect(await served(url), url).toBe(200);
    // The old files stay behind as orphans (no row names them), which the garbage report lists.
    expect(after.files).toEqual([...before.keys, ...after.keys].sort());
    for (const key of before.keys) expect(after.keys).not.toContain(key);
  });

  it("lands a replace that adds renditions beside a reprocess of the asset next to it (S3, F14-10, b732497's class)", async () => {
    // Two neighbours in MediaVariant's (mediaId, label, format) index, nothing between them.
    const left = await uploadAs('neighbour-left.png', '#3B5A2F');
    const right = await uploadAs('neighbour-right.png', '#5A2F3B');
    expect(
      await prisma.mediaVariant.count({ where: { mediaId: { gt: left.id, lt: right.id } } }),
    ).toBe(0);
    const lockWaits = async (tx: Prisma.TransactionClient) => {
      const [row] = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w
        JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
        WHERE l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = 'MediaVariant'`;
      return Number(row?.n ?? 0);
    };
    const settles = (pending: request.Test) => {
      const run = {
        done: false,
        answer: Promise.resolve(undefined as unknown as request.Response),
      };
      run.answer = pending.then((answer) => {
        run.done = true;
        return answer;
      });
      return run;
    };
    /** Polls until `ready` holds or `limitMs` passes. */
    const until = async (ready: () => Promise<boolean>, limitMs: number) => {
      for (const start = Date.now(); Date.now() - start < limitMs;) {
        if (await ready()) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };

    // A transaction of the test's own holds the gap in front of the right asset's first
    // rendition, where the larger file's new LARGE rendition goes, so the replace stops at that
    // write with everything before it done; the reprocess of the left asset runs meanwhile; then
    // the gap is let go and the two meet.
    let replaced!: ReturnType<typeof settles>;
    let reprocessed!: ReturnType<typeof settles>;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM MediaVariant
          WHERE mediaId = ${right.id} AND label = 'LARGE' AND format = 'PNG' FOR UPDATE`;
        replaced = settles(replaceWith(right.id, await png(1100, 1100, '#2F3B5A'), 'larger.png'));
        await until(async () => replaced.done || (await lockWaits(tx)) >= 1, 15_000);
        reprocessed = settles(reprocess(left.id));
        await until(async () => reprocessed.done || (await lockWaits(tx)) >= 2, 15_000);
      },
      { timeout: 60_000 },
    );
    const answers = [await replaced.answer, await reprocessed.answer];

    expect(
      answers.map((answer) => answer.status),
      JSON.stringify(answers.map((answer) => answer.body)),
    ).toEqual([200, 200]);
    const larger = await prisma.mediaVariant.findMany({ where: { mediaId: right.id } });
    expect(larger.map((variant) => variant.label)).toContain('LARGE');
    expect((await stateOf(right.id)).files).toEqual((await stateOf(right.id)).keys);
    expect((await stateOf(left.id)).files).toEqual((await stateOf(left.id)).keys);
  });
});

describe('GET /api/v1/catalog/products/:slug/gallery', () => {
  it('is public and orders PRIMARY first, then by role and position', async () => {
    const primary = await prisma.productMedia.findFirstOrThrow({
      where: { role: 'PRIMARY', product: { deletedAt: null } },
      include: { product: { select: { slug: true } } },
    });

    const response = await request(app).get(
      `/api/v1/catalog/products/${primary.product.slug}/gallery`,
    );

    expect(response.status).toBe(200);
    const items = response.body.data.items as { role: string; position: number }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].role).toBe('PRIMARY');
    expect(items.filter((item) => item.role === 'PRIMARY')).toHaveLength(1);
  });

  it('narrows the gallery to a variant when one is requested', async () => {
    const link = await prisma.productMedia.findFirst({
      where: { variantId: { not: null } },
      include: { product: { select: { slug: true } } },
    });

    if (!link) return; // the demo catalog always seeds one, but never fail on data shape

    const response = await request(app)
      .get(`/api/v1/catalog/products/${link.product.slug}/gallery`)
      .query({ variantId: link.variantId });

    expect(response.status).toBe(200);
    const items = response.body.data.items as { variantId: string | null }[];
    // Imagery belonging to a *different* variant must not leak into the result.
    expect(
      items.every((item) => item.variantId === null || item.variantId === link.variantId),
    ).toBe(true);
  });

  it('404s for an unknown slug', async () => {
    const response = await request(app).get('/api/v1/catalog/products/not-a-real-product/gallery');
    expect(response.status).toBe(404);
  });

  it('never shows an asset that is not READY (A-055 class)', async () => {
    const link = await prisma.productMedia.findFirstOrThrow({
      where: {
        role: 'GALLERY',
        variantId: null,
        attributeValueId: null,
        product: { deletedAt: null, status: 'ACTIVE' },
      },
      include: { product: { select: { slug: true } } },
      orderBy: { id: 'asc' },
    });
    const gallery = async () => {
      const response = await request(app).get(
        `/api/v1/catalog/products/${link.product.slug}/gallery`,
      );
      expect(response.status).toBe(200);
      return (response.body.data.items as { mediaId: string }[]).map((item) => item.mediaId);
    };

    // G1: the same asset is in the gallery while it is READY.
    expect(await gallery()).toContain(link.mediaId);

    for (const status of ['FAILED', 'PROCESSING']) {
      await prisma.media.update({ where: { id: link.mediaId }, data: { status } });
      try {
        const items = await gallery();
        expect(items.length, status).toBeGreaterThan(0);
        expect(items, status).not.toContain(link.mediaId);
      } finally {
        await prisma.media.update({ where: { id: link.mediaId }, data: { status: 'READY' } });
      }
    }
  });
});

describe('the rendition backfill job (D9, BC-46)', () => {
  const D9_LABELS = ['FULL_BLEED', 'MOBILE_LARGE'];

  afterEach(() => vi.restoreAllMocks());

  /** An image as it stood before D9: no FULL_BLEED or MOBILE_LARGE, rows and files alike. */
  async function uploadedBeforeD9(name: string, width: number, height: number, hex: string) {
    const response = await request(app)
      .post('/api/v1/admin/media/upload')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .attach('files', await png(width, height, hex), name);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const id = response.body.data.uploaded[0].media.id as string;

    const added = await prisma.mediaVariant.findMany({
      where: { mediaId: id, label: { in: D9_LABELS } },
    });
    await storage.deleteMany(added.map((variant) => variant.path));
    await prisma.mediaVariant.deleteMany({
      where: { id: { in: added.map((variant) => variant.id) } },
    });
    return id;
  }

  const d9Of = async (mediaId: string) =>
    (
      await prisma.mediaVariant.findMany({
        where: { mediaId, label: { in: D9_LABELS } },
        orderBy: { label: 'asc' },
      })
    ).map((variant) => ({
      key: `${variant.label}:${variant.format}:${variant.width}x${variant.height}`,
      path: variant.path,
    }));

  /** Queues the job as media staff and runs the worker's tick, as the clearwood-worker would. */
  async function backfill(dryRun: boolean) {
    const queued = await request(app)
      .post('/api/v1/admin/jobs')
      .set('Cookie', catalogManager.header)
      .set('X-CSRF-Token', catalogManager.csrf)
      .send({ kind: 'media.renditions.backfill', options: { dryRun } });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);

    await runJob(adminJobsJob, { owner: `backfill-${randomUUID()}` });
    const job = await request(app)
      .get(`/api/v1/admin/jobs/${queued.body.data.id}`)
      .set('Cookie', catalogManager.header);
    expect(job.status).toBe(200);
    return job.body.data as {
      status: string;
      result: MediaRenditionBackfillResultDto;
      error: { code: string; message: string } | null;
    };
  }

  it('is media staff work: refused to someone who cannot edit media', async () => {
    const refused = await request(app)
      .post('/api/v1/admin/jobs')
      .set('Cookie', orderManager.header)
      .set('X-CSRF-Token', orderManager.csrf)
      .send({ kind: 'media.renditions.backfill', options: {} });

    expect(refused.status).toBe(403);
    expect(refused.body.error.details.required).toEqual(['media.asset.update']);
  });

  it('reports in a dry run - the default - what a real run would write, and writes nothing', async () => {
    const wide = await uploadedBeforeD9('d9-dry-wide.png', 2600, 1300, '#3B5E8A');
    const variants = await prisma.mediaVariant.count();

    const job = await backfill(true);

    expect(job.status, JSON.stringify(job.error)).toBe('SUCCEEDED');
    expect(job.result).toMatchObject({ dryRun: true, complete: true, failedCount: 0 });
    // G1: it found this image's two missing renditions at least, and put a size on them.
    expect(job.result.byLabel.FULL_BLEED!.renditions).toBeGreaterThanOrEqual(1);
    expect(job.result.byLabel.MOBILE_LARGE!.renditions).toBeGreaterThanOrEqual(1);
    expect(job.result.bytes).toBeGreaterThan(0);
    expect(await prisma.mediaVariant.count()).toBe(variants);
    expect(await d9Of(wide)).toEqual([]);
  });

  it('gives each image the renditions it lacks, never upscaled; a second run writes nothing', async () => {
    const wide = await uploadedBeforeD9('d9-real-wide.png', 2600, 1300, '#8A3B5E');
    const mid = await uploadedBeforeD9('d9-real-mid.png', 1500, 1000, '#5E8A3B');
    const small = await uploadedBeforeD9('d9-real-small.png', 900, 600, '#3B8A5E');

    const first = await backfill(false);

    expect(first.status, JSON.stringify(first.error)).toBe('SUCCEEDED');
    expect(first.result.dryRun).toBe(false);
    expect(first.result.renditions).toBeGreaterThanOrEqual(3);
    expect((await d9Of(wide)).map((variant) => variant.key)).toEqual([
      'FULL_BLEED:WEBP:2560x1280',
      'MOBILE_LARGE:WEBP:1080x540',
    ]);
    expect((await d9Of(mid)).map((variant) => variant.key)).toEqual(['MOBILE_LARGE:WEBP:1080x720']);
    expect(await d9Of(small)).toEqual([]);
    for (const variant of await d9Of(wide)) {
      const served = await request(app).get(new URL(storage.url(variant.path)).pathname);
      expect(served.status, variant.path).toBe(200);
    }

    const variants = await prisma.mediaVariant.count();
    const second = await backfill(false);

    expect(second.status, JSON.stringify(second.error)).toBe('SUCCEEDED');
    expect(second.result.scanned).toBeGreaterThan(0);
    expect(second.result).toMatchObject({ images: 0, renditions: 0, bytes: 0 });
    expect(await prisma.mediaVariant.count()).toBe(variants);
  }, 120_000);

  it('reports an image it cannot do, by name, and carries on with the others', async () => {
    const broken = await uploadedBeforeD9('d9-broken.png', 2400, 1200, '#8A8A3B');
    const fine = await uploadedBeforeD9('d9-fine.png', 2400, 1200, '#3B8A8A');
    const brokenPath = (await prisma.media.findUniqueOrThrow({ where: { id: broken } })).path;
    const realGet = storage.get.bind(storage);
    vi.spyOn(storage, 'get').mockImplementation(async (key) => {
      if (key === brokenPath) throw new Error('ENOENT: no such file or directory');
      return realGet(key);
    });

    const job = await backfill(false);

    expect(job.status).toBe('FAILED');
    expect(job.error?.code).toBe('MEDIA_RENDITIONS_FAILED');
    expect(job.result.failedCount).toBe(1);
    expect(job.result.failed).toEqual([
      {
        mediaId: broken,
        name: 'd9-broken.png',
        code: 'MEDIA_RENDITION_FAILED',
        message: expect.stringContaining('Reprocess the image'),
      },
    ]);
    expect(await d9Of(broken)).toEqual([]);
    expect((await d9Of(fine)).map((variant) => variant.key.split(':')[0])).toEqual(D9_LABELS);
  }, 120_000);

  it('stops itself before its time, says how far it got, and the next run carries on', async () => {
    await uploadedBeforeD9('d9-later.png', 2400, 1200, '#8A5E3B');
    const definition = adminJobKind('media.renditions.backfill')!;
    const timeoutSeconds = definition.timeoutSeconds;
    // No time to spare after its first image.
    definition.timeoutSeconds = 150;
    try {
      const stopped = await backfill(true);
      expect(stopped.status).toBe('FAILED');
      expect(stopped.error?.code).toBe('MEDIA_RENDITIONS_INCOMPLETE');
      expect(stopped.result).toMatchObject({ complete: false, scanned: 1 });
    } finally {
      definition.timeoutSeconds = timeoutSeconds;
    }

    const finished = await backfill(true);
    expect(finished.result.complete).toBe(true);
    expect(finished.result.scanned).toBeGreaterThan(1);
  });

  it('leaves an image that was switched to a new file meanwhile as the switch left it (S3)', async () => {
    const id = await uploadedBeforeD9('d9-switched.png', 2400, 1200, '#5E3B8A');
    const row = await prisma.media.findUniqueOrThrow({ where: { id } });
    const month = row.path.split('/').slice(0, 3).join('/');
    const filesBefore = (await storage.list(`${month}/${id}-`)).keys.sort();

    const realPut = storage.put.bind(storage);
    let switched = false;
    vi.spyOn(storage, 'put').mockImplementation(async (key, body, options) => {
      if (!switched && key.includes(`/${id}-`)) {
        switched = true;
        // A reprocess switched the image to another original while the backfill built.
        await prisma.media.update({ where: { id }, data: { path: `${month}/${id}-other.png` } });
      }
      return realPut(key, body, options);
    });

    try {
      const job = await backfill(false);
      expect(switched).toBe(true);
      expect(job.result.skipped).toBeGreaterThanOrEqual(1);
      expect(await d9Of(id)).toEqual([]);
      // Nothing it built for that image was left behind.
      expect((await storage.list(`${month}/${id}-`)).keys.sort()).toEqual(filesBefore);
    } finally {
      await prisma.media.update({ where: { id }, data: { path: row.path } });
    }
  }, 120_000);
});
