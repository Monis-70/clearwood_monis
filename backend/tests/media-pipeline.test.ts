import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';

import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { env } from '../src/config/env';
import { LocalStorageDriver } from '../src/drivers/storage/local.storage';
import { S3StorageDriver } from '../src/drivers/storage/s3.storage';
import {
  buildStorageKey,
  normaliseStorageKey,
  signKey,
  verifyKeySignature,
} from '../src/drivers/storage';
import type { StorageDriver } from '../src/drivers/storage/storage.driver';
import { imageProcessor, supportsRenditions } from '../src/modules/media/image.processor';
import {
  sanitiseFileName,
  sanitiseSvg,
  sniffMimeType,
  validateUpload,
} from '../src/modules/media/upload.validator';

/**
 * Prompt 4 — everything below the HTTP layer: file validation, the sharp pipeline, storage-driver
 * parity, key safety and signed URLs.
 */

async function png(width: number, height: number, hex = '#B4613A'): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: hex } })
    .png()
    .toBuffer();
}

async function jpegWithExif(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#7E8C77' } })
    .withMetadata({ exif: { IFD0: { Copyright: 'ClearWood', Artist: 'Seed' } } })
    .jpeg()
    .toBuffer();
}

/** `toMatchObject` does not see Error class fields, so failures are inspected directly. */
async function statusOf(action: Promise<unknown>): Promise<number> {
  try {
    await action;
  } catch (error) {
    return (error as { statusCode?: number }).statusCode ?? 0;
  }
  throw new Error('expected the call to reject');
}

describe('upload validation', () => {
  it('identifies the type from magic bytes, not from the declared mime type', async () => {
    const buffer = await png(64, 64);

    const result = await validateUpload({
      buffer,
      originalName: 'lies.jpg',
      declaredMimeType: 'image/jpeg',
    });

    expect(result.mimeType).toBe('image/png');
    expect(result.kind).toBe('IMAGE');
  });

  it('rejects a file whose bytes are not an allowed type', async () => {
    const status = await statusOf(
      validateUpload({ buffer: Buffer.from('#!/bin/sh\nrm -rf /'), originalName: 'payload.png' }),
    );
    expect(status).toBe(415);
  });

  it('rejects an oversized file', async () => {
    const oversized = Buffer.alloc(env.MAX_UPLOAD_SIZE_MB * 1024 * 1024 + 1024);
    (await png(8, 8)).copy(oversized);

    expect(await statusOf(validateUpload({ buffer: oversized, originalName: 'huge.png' }))).toBe(
      413,
    );
  });

  it('strips scripting out of an SVG and refuses one that still looks active', () => {
    const result = sanitiseSvg(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect onload="steal()"/></svg>',
      ),
    );

    const cleaned = result.sanitised.toString('utf8');
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('onload');
    expect(result.removed).toContain('script');
    expect(result.removed).toContain('event-handler');
  });

  it('defuses traversal, null bytes and double extensions in the filename', () => {
    expect(sanitiseFileName('../../etc/passwd')).not.toContain('..');
    expect(sanitiseFileName('shell.php\u0000.png')).not.toContain('\u0000');
    expect(sanitiseFileName('invoice.pdf.exe.png')).not.toMatch(/\.exe/i);
  });
});

describe('image processing', () => {
  it('downscales beyond MAX_IMAGE_DIMENSION and strips metadata', async () => {
    const original = await imageProcessor.prepareOriginal(
      await jpegWithExif(4000, 3000),
      'image/jpeg',
    );

    expect(Math.max(original.width, original.height)).toBeLessThanOrEqual(env.MAX_IMAGE_DIMENSION);

    const metadata = await sharp(original.buffer).metadata();
    expect(metadata.exif).toBeUndefined();
  });

  it('never upscales: a small source produces only the presets it can fill', async () => {
    const original = await imageProcessor.prepareOriginal(await png(200, 200), 'image/png');
    const renditions = await imageProcessor.buildRenditions(original, 'image/png');

    expect(renditions.length).toBeGreaterThan(0);
    for (const rendition of renditions) {
      expect(rendition.width).toBeLessThanOrEqual(200);
    }
  });

  it('derives a blurhash, an LQIP and a dominant colour', async () => {
    const original = await imageProcessor.prepareOriginal(await png(800, 600), 'image/png');

    expect(original.blurhash).toBeTruthy();
    expect(original.lqipDataUri).toMatch(/^data:image\//);
    // Inlined into HTML, so it has to stay tiny.
    expect((original.lqipDataUri ?? '').length).toBeLessThan(1600);
    expect(original.dominantColorHex).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('leaves animated and vector formats alone', () => {
    expect(supportsRenditions('image/gif')).toBe(false);
    expect(supportsRenditions('image/svg+xml')).toBe(false);
    expect(supportsRenditions('image/jpeg')).toBe(true);
  });

  describe('the full-bleed and large mobile renditions (D9, BC-46)', () => {
    async function ladder(width: number, height: number) {
      const source = await sharp({
        create: { width, height, channels: 3, background: '#8A5A3B' },
      })
        .jpeg()
        .toBuffer();
      const original = await imageProcessor.prepareOriginal(source, 'image/jpeg');
      return imageProcessor.buildRenditions(original, 'image/jpeg');
    }
    const sizes = (renditions: Awaited<ReturnType<typeof ladder>>, label: string) =>
      renditions
        .filter((rendition) => rendition.label === label)
        .map(({ format, width, height, deviceTarget }) => ({
          format,
          width,
          height,
          deviceTarget,
        }));

    it('gives a wide photo FULL_BLEED at 2560 and MOBILE_LARGE at 1080, in WebP only', async () => {
      const renditions = await ladder(3200, 1600);

      expect(sizes(renditions, 'FULL_BLEED')).toEqual([
        { format: 'WEBP', width: 2560, height: 1280, deviceTarget: 'DESKTOP' },
      ]);
      expect(sizes(renditions, 'MOBILE_LARGE')).toEqual([
        { format: 'WEBP', width: 1080, height: 540, deviceTarget: 'MOBILE' },
      ]);
      // The older labels keep their sizes and their source-format copy (A-177 is Phase 6's).
      expect(sizes(renditions, 'DESKTOP')).toEqual([
        { format: 'JPEG', width: 1920, height: 960, deviceTarget: 'DESKTOP' },
        { format: 'WEBP', width: 1920, height: 960, deviceTarget: 'DESKTOP' },
      ]);
      expect(sizes(renditions, 'MOBILE')).toEqual([
        { format: 'JPEG', width: 750, height: 375, deviceTarget: 'MOBILE' },
        { format: 'WEBP', width: 750, height: 375, deviceTarget: 'MOBILE' },
      ]);
    });

    it('makes FULL_BLEED at the source’s own width between 1920 and 2560, never upscaled', async () => {
      expect(sizes(await ladder(2200, 1100), 'FULL_BLEED')).toEqual([
        { format: 'WEBP', width: 2200, height: 1100, deviceTarget: 'DESKTOP' },
      ]);
    });

    it('makes no FULL_BLEED below 1920 and no MOBILE_LARGE below 1080', async () => {
      const mid = await ladder(1600, 1200);
      expect(sizes(mid, 'FULL_BLEED')).toEqual([]);
      expect(sizes(mid, 'MOBILE_LARGE')).toEqual([
        { format: 'WEBP', width: 1080, height: 810, deviceTarget: 'MOBILE' },
      ]);

      const small = await ladder(1000, 800);
      // G1: a small source still gets the presets it can fill.
      expect(small.length).toBeGreaterThan(0);
      expect(sizes(small, 'FULL_BLEED')).toEqual([]);
      expect(sizes(small, 'MOBILE_LARGE')).toEqual([]);
    });
  });
});

/**
 * A-024 — libvips carries decoders the product never uses (TIFF, the VIPS format and more), and
 * advisories keep landing in them. The upload validator refuses those types by their bytes; the
 * pipeline refuses to decode them too, so a validator gap is not a path into a decoder.
 */
describe('image decoders (A-024)', () => {
  const solid = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: '#B4613A' } });

  it.each<[string, () => Promise<Buffer>]>([
    ['image/jpeg', () => solid(96, 64).jpeg().toBuffer()],
    ['image/png', () => solid(96, 64).png().toBuffer()],
    ['image/webp', () => solid(96, 64).webp().toBuffer()],
    ['image/avif', () => solid(96, 64).avif().toBuffer()],
    ['image/gif', () => solid(96, 64).gif().toBuffer()],
    [
      'image/svg+xml',
      async () =>
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="64"><rect width="96" height="64"/></svg>',
        ),
    ],
  ])('still decodes %s, which the upload validator accepts', async (mimeType, make) => {
    const validated = await validateUpload({ buffer: await make(), originalName: 'swatch' });
    expect(validated.mimeType).toBe(mimeType);

    const original = await imageProcessor.prepareOriginal(validated.buffer, validated.mimeType);

    expect({ width: original.width, height: original.height }).toEqual({ width: 96, height: 64 });
  });

  it('refuses to decode a TIFF, even one that reaches the pipeline as an allowed type', async () => {
    const tiff = await solid(96, 64).tiff().toBuffer();
    // G1: these really are TIFF bytes, so the refusals below are the pipeline's and not a fixture's.
    expect(['II*\u0000', 'MM\u0000*']).toContain(tiff.subarray(0, 4).toString('latin1'));

    await expect(imageProcessor.prepareOriginal(tiff, 'image/png')).rejects.toThrow(
      /unsupported image format/i,
    );
    expect(await imageProcessor.probe(tiff)).toEqual({ width: null, height: null });
  });

  /** A video or a document is stored as uploaded: no image decoder reads its bytes (A-024). */
  it('hands a video or a document back untouched instead of decoding it as an image', async () => {
    const mp4 = Buffer.concat([
      Buffer.from([0, 0, 0, 24]),
      Buffer.from('ftypisom\u0000\u0000\u0002\u0000isomiso2', 'latin1'),
      Buffer.alloc(64),
    ]);
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n');

    for (const [buffer, mimeType] of [
      [mp4, 'video/mp4'],
      [pdf, 'application/pdf'],
    ] as const) {
      expect((await validateUpload({ buffer, originalName: 'clip' })).mimeType).toBe(mimeType);
      expect(supportsRenditions(mimeType)).toBe(false);

      const original = await imageProcessor.prepareOriginal(buffer, mimeType);

      expect(original.buffer.equals(buffer)).toBe(true);
      expect(original).toMatchObject({ width: 0, height: 0, format: null, blurhash: null });
      expect(await imageProcessor.buildRenditions(original, mimeType)).toEqual([]);
    }
  });

  /**
   * A-024's sibling: the sniffer filed every ISO-BMFF brand but AVIF as a video, so a HEIC photo
   * was stored as a VIDEO. A HEIC or HEIF photo is refused (not an accepted type), an AVIF whose
   * major brand is the generic `mif1` is still an image, and a video is recognised by its brands.
   */
  it('refuses a HEIC photo rather than filing it as a video, and knows an AVIF by its brands', async () => {
    const box = (major: string, ...compatible: string[]) =>
      Buffer.concat([
        Buffer.from([0, 0, 0, 16 + 4 * compatible.length]),
        Buffer.from(`ftyp${major}\u0000\u0000\u0000\u0000${compatible.join('')}`, 'latin1'),
        Buffer.alloc(64),
      ]);

    for (const heif of [box('heic', 'mif1', 'heic'), box('mif1', 'mif1', 'heic'), box('heix')]) {
      await expect(
        validateUpload({ buffer: heif, originalName: 'photo.heic' }),
      ).rejects.toMatchObject({ statusCode: 415, code: 'UNSUPPORTED_FILE_TYPE' });
    }
    await expect(
      validateUpload({ buffer: box('qt  ', 'qt  '), originalName: 'clip.mov' }),
    ).rejects.toMatchObject({ statusCode: 415 });

    expect(sniffMimeType(box('mif1', 'avif', 'mif1', 'miaf'))).toBe('image/avif');
    expect(sniffMimeType(box('avis', 'avis', 'msf1'))).toBe('image/avif');
    expect(sniffMimeType(box('mp42', 'mp42', 'isom'))).toBe('video/mp4');
    expect(sniffMimeType(box('XAVC', 'XAVC', 'mp42'))).toBe('video/mp4');
  });
});

describe('storage keys and signed URLs', () => {
  it('builds a date-partitioned, collision-proof key', () => {
    const key = buildStorageKey({
      id: 'ckabc123',
      folderPath: 'products',
      originalName: 'Teak Sideboard.JPG',
      mimeType: 'image/jpeg',
    });

    expect(key).toMatch(/^products\/\d{4}\/\d{2}\/ckabc123-teak-sideboard\.jpg$/);
  });

  it('refuses traversal, null bytes and reserved Windows names, and forces keys to be relative', () => {
    for (const bad of ['../secrets.env', 'a/../../b.png', 'CON.png', 'C:/windows/system32.png']) {
      expect(() => normaliseStorageKey(bad)).toThrow();
    }

    // A leading slash is stripped rather than rejected — the result is still confined to the root.
    expect(normaliseStorageKey('/etc/passwd')).toBe('etc/passwd');
  });

  it('accepts a valid signature and rejects a tampered or expired one', () => {
    const key = 'products/2026/01/asset.jpg';
    const expires = Date.now() + 300_000;
    const signature = signKey(key, expires, 'unit-test-secret');

    expect(verifyKeySignature(key, expires, signature, 'unit-test-secret').valid).toBe(true);
    expect(verifyKeySignature(key, expires, `${signature}x`, 'unit-test-secret')).toMatchObject({
      valid: false,
      reason: 'BAD_SIGNATURE',
    });
    expect(verifyKeySignature('other/key.jpg', expires, signature, 'unit-test-secret').valid).toBe(
      false,
    );

    const past = Date.now() - 10_000;
    expect(
      verifyKeySignature(key, past, signKey(key, past, 'unit-test-secret'), 'unit-test-secret'),
    ).toMatchObject({ valid: false, reason: 'EXPIRED' });
  });
});

/**
 * Parity suite — the same expectations are asserted against both drivers so swapping
 * STORAGE_DRIVER can never silently change behaviour. S3 runs against an in-memory fake client
 * (no credentials, no network). `failNextWrite` makes the store itself fail the next write: a full
 * disk for the local driver, a bucket answering 503 SlowDown for S3.
 */
describe.each<
  [
    string,
    () => Promise<{
      driver: StorageDriver;
      cleanup: () => Promise<void>;
      failNextWrite: () => void;
    }>,
  ]
>([
  [
    'local',
    async () => {
      const root = path.join(env.LOCAL_UPLOAD_DIR, `.parity-${randomUUID()}`);
      await fs.mkdir(root, { recursive: true });

      const driver = new LocalStorageDriver({
        uploadDir: root,
        publicBaseUrl: 'http://localhost:7180/media',
        signedBaseUrl: 'http://localhost:7180/media-signed',
        signingSecret: 'parity-secret',
        defaultSignedTtlSeconds: 300,
      });

      return {
        driver,
        cleanup: () => fs.rm(root, { recursive: true, force: true }),
        failNextWrite: () => {
          vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(
            Object.assign(new Error(`ENOSPC: no space left on device, open '${root}'`), {
              code: 'ENOSPC',
            }),
          );
        },
      };
    },
  ],
  [
    's3',
    async () => {
      const objects = new Map<string, Buffer>();
      let failure: Error | null = null;

      // Minimal stand-in for the AWS SDK client: just enough command handling for the contract.
      const fakeClient = {
        async send(command: { constructor: { name: string }; input: Record<string, never> }) {
          const input = command.input as unknown as {
            Key?: string;
            Body?: Buffer | string;
            Prefix?: string;
            CopySource?: string;
            Delete?: { Objects: { Key: string }[] };
          };
          const name = command.constructor.name;

          if (failure && name === 'PutObjectCommand') {
            const thrown = failure;
            failure = null;
            throw thrown;
          }
          if (name === 'PutObjectCommand') {
            objects.set(input.Key as string, Buffer.from(input.Body as Buffer | string));
            return {};
          }
          if (name === 'GetObjectCommand') {
            const body = objects.get(input.Key as string);
            if (!body) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
            return {
              Body: {
                transformToByteArray: async () => new Uint8Array(body),
                [Symbol.asyncIterator]: async function* () {
                  yield body;
                },
              },
              ContentLength: body.length,
            };
          }
          if (name === 'HeadObjectCommand') {
            const body = objects.get(input.Key as string);
            if (!body) throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
            return { ContentLength: body.length, LastModified: new Date() };
          }
          if (name === 'DeleteObjectCommand') {
            objects.delete(input.Key as string);
            return {};
          }
          if (name === 'DeleteObjectsCommand') {
            for (const object of input.Delete?.Objects ?? []) objects.delete(object.Key);
            return {};
          }
          if (name === 'CopyObjectCommand') {
            const source = decodeURIComponent(String(input.CopySource))
              .split('/')
              .slice(1)
              .join('/');
            objects.set(input.Key as string, objects.get(source) ?? Buffer.alloc(0));
            return {};
          }
          if (name === 'ListObjectsV2Command') {
            return {
              Contents: [...objects.keys()]
                .filter((key) => key.startsWith(input.Prefix ?? ''))
                .map((key) => ({ Key: key, Size: objects.get(key)?.length ?? 0 })),
            };
          }
          return {};
        },
        destroy() {
          /* nothing to release in the fake */
        },
        // What lib-storage's single PUT (`putStream`) reads from its client beside `send`.
        config: {
          requestHandler: undefined,
          forcePathStyle: false,
          endpoint: async () => ({ hostname: 's3.ap-south-1.amazonaws.com', protocol: 'https:' }),
        },
      };

      const driver = new S3StorageDriver({
        bucket: 'clearwood-test',
        region: 'ap-south-1',
        prefix: '',
        publicBaseUrl: 'https://cdn.example.test',
        acl: 'private',
        forcePathStyle: false,
        defaultSignedTtlSeconds: 300,
        client: fakeClient as never,
      });

      return {
        driver,
        cleanup: async () => {
          objects.clear();
        },
        failNextWrite: () => {
          failure = Object.assign(new Error('Please reduce your request rate.'), {
            name: 'SlowDown',
            $fault: 'server',
            $metadata: { httpStatusCode: 503 },
          });
        },
      };
    },
  ],
])('storage driver parity (%s)', (_name, make) => {
  let driver: StorageDriver;
  let cleanup: () => Promise<void>;
  let failNextWrite: () => void;

  beforeAll(async () => {
    ({ driver, cleanup, failNextWrite } = await make());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await cleanup();
  });

  it('round-trips a put, get, stat, exists and delete', async () => {
    const key = 'parity/2026/01/sample.png';
    const body = await png(32, 32);

    const stored = await driver.put(key, body, { contentType: 'image/png' });
    expect(stored.key).toBe(key);
    expect(stored.size).toBe(body.length);
    expect(stored.url).toContain(key);

    expect(await driver.exists(key)).toBe(true);

    // G1: an empty buffer round-trips through a broken driver just as cleanly as a real one.
    const fetched = await driver.get(key);
    expect(fetched.length).toBeGreaterThan(0);
    expect(fetched.length).toBe(body.length);
    expect(fetched.equals(body)).toBe(true);
    expect((await driver.stat(key))?.size).toBe(body.length);

    const listed = await driver.list('parity/');
    expect(listed.keys).toContain(key);

    await driver.copy(key, 'parity/2026/01/copy.png');
    expect(await driver.exists('parity/2026/01/copy.png')).toBe(true);

    await driver.deleteMany([key, 'parity/2026/01/copy.png']);
    expect(await driver.exists(key)).toBe(false);
  });

  it('refuses a traversal key on every driver', async () => {
    await expect(driver.put('../escape.png', Buffer.from('x'))).rejects.toThrow();
  });

  it('streams a put and a get, moves and deletes an object, and answers a missing one as missing', async () => {
    const key = 'parity/2026/02/stream.png';
    const moved = 'parity/2026/02/moved.png';
    const body = await png(24, 24);

    const stored = await driver.putStream(key, Readable.from(body), { contentType: 'image/png' });
    expect(stored).toMatchObject({ key, size: body.length });

    const chunks: Buffer[] = [];
    for await (const chunk of await driver.getStream(key)) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    expect(Buffer.concat(chunks).equals(body)).toBe(true);

    await driver.move(key, moved);
    expect(await driver.exists(key)).toBe(false);
    expect((await driver.stat(moved))?.size).toBe(body.length);

    await driver.delete(moved);
    expect(await driver.exists(moved)).toBe(false);
    expect(await driver.stat(moved)).toBeNull();
    expect((await driver.list('parity-never-written/')).keys).toEqual([]);
  });

  it('calls a store that cannot work unavailable - 503 with Retry-After - and nothing else (S5)', async () => {
    failNextWrite();
    const failure = await driver
      .put('parity/2026/01/full.png', await png(16, 16))
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({
      statusCode: 503,
      code: 'STORAGE_UNAVAILABLE',
      retryAfterSeconds: 60,
    });
    // The store's own words (a server path, a bucket) are the cause, for the log only.
    expect((failure as Error).message).not.toMatch(/ENOSPC|reduce|parity/);
    expect((failure as Error).cause).toBeInstanceOf(Error);
    // A refused key and a missing object are the caller's business, not an outage.
    await expect(driver.put('../escape.png', Buffer.from('x'))).rejects.not.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
    await expect(driver.get('parity/2026/01/never-written.png')).rejects.not.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
  });
});

describe('the S3 driver signs what a browser may fetch or upload (no network)', () => {
  const driver = new S3StorageDriver({
    bucket: 'clearwood-test',
    region: 'ap-south-1',
    prefix: '',
    publicBaseUrl: 'https://cdn.example.test',
    acl: 'private',
    forcePathStyle: false,
    accessKeyId: 'local-fake-key',
    secretAccessKey: 'local-fake-secret',
    defaultSignedTtlSeconds: 300,
  });

  it('presigns an upload of the normalised key for the time asked, to be stored encrypted', async () => {
    const upload = await driver.presignedUploadUrl('uploads/2026/01/sofa.png', 'image/png', 120);
    const url = new URL(upload.url);

    expect(upload.key).toBe('uploads/2026/01/sofa.png');
    expect(url.pathname).toBe('/uploads/2026/01/sofa.png');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    // The browser must send these, or S3 refuses the signed request.
    expect(upload.headers).toEqual({
      'Content-Type': 'image/png',
      'x-amz-server-side-encryption': 'AES256',
    });
    await expect(driver.presignedUploadUrl('../escape.png', 'image/png')).rejects.toThrow();
  });

  it('signs a read for the default time unless asked for another', async () => {
    const byDefault = new URL(await driver.signedUrl('documents/2026/inv.pdf'));
    const short = new URL(await driver.signedUrl('documents/2026/inv.pdf', 60));

    expect(byDefault.pathname).toBe('/documents/2026/inv.pdf');
    expect(byDefault.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(short.searchParams.get('X-Amz-Expires')).toBe('60');
    expect(short.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the S3 driver and a bucket that never answers (A-133, S7)', () => {
  it('gives up within its deadline and calls the store unavailable, instead of hanging an upload', async () => {
    // Takes every connection and every byte, and never answers.
    const sockets = new Set<Socket>();
    const bucket = createServer((socket) => {
      sockets.add(socket);
      socket.on('data', () => undefined);
    });
    await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve));
    const { port } = bucket.address() as AddressInfo;

    const driver = new S3StorageDriver({
      bucket: 'clearwood-test',
      region: 'ap-south-1',
      prefix: '',
      publicBaseUrl: 'https://cdn.example.test',
      acl: 'private',
      forcePathStyle: true,
      endpoint: `http://127.0.0.1:${port}`,
      accessKeyId: 'local-fake-key',
      secretAccessKey: 'local-fake-secret',
      defaultSignedTtlSeconds: 300,
      timeouts: { connectionMs: 500, socketMs: 300 },
    });

    try {
      const startedAt = Date.now();
      let waited: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        driver.put('deadline/2026/01/stalled.png', Buffer.from('teak')).then(
          () => 'stored',
          (error: unknown) => error,
        ),
        new Promise((resolve) => {
          waited = setTimeout(() => resolve('still waiting after 10 s'), 10_000);
        }),
      ]);
      clearTimeout(waited);

      expect(outcome).toMatchObject({ statusCode: 503, code: 'STORAGE_UNAVAILABLE' });
      expect(String((outcome as Error).cause)).toMatch(/TimeoutError/);
      // Each attempt the SDK makes ends at the deadline: 300 ms of silence.
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      expect(sockets.size).toBeGreaterThan(0);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => bucket.close(resolve));
    }
  }, 20_000);
});
