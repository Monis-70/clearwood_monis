import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as containerModule from '../src/container';
import { prisma } from '../src/config/prisma';
import { auditLogRepository } from '../src/repositories/auditLog.repository';

import { expectOk, superAdminClient } from './helpers/adminClient';

/**
 * A-128 (Appendix E): `POST /api/v1/admin/media/presign` hands out a credential to write to the
 * bucket, so it is handed out only once its audit row is written. Only the S3 driver presigns
 * (the local driver answers 501), so this file alone runs with an S3 driver: signing needs no
 * network, and nothing here uploads.
 */
vi.mock('../src/container', async (importOriginal) => {
  const { S3StorageDriver } = await import('../src/drivers/storage/s3.storage');
  return {
    ...(await importOriginal<typeof containerModule>()),
    storage: new S3StorageDriver({
      bucket: 'clearwood-test',
      region: 'ap-south-1',
      prefix: '',
      publicBaseUrl: 'https://cdn.example.test',
      acl: 'private',
      forcePathStyle: false,
      accessKeyId: 'local-fake-key',
      secretAccessKey: 'local-fake-secret',
      defaultSignedTtlSeconds: 300,
    }),
  };
});

const TAG = Date.now().toString(36);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a presigned upload URL is handed out with its audit row (A-128, Appendix E)', () => {
  it('hands out nothing while its row cannot be written, then the URL with its row', async () => {
    const as = await superAdminClient(`audit-presign.${TAG}@clearwood.local`);
    const body = { fileName: `audit-${TAG}.png`, contentType: 'image/png', sizeBytes: 2048 };

    const refusal = vi
      .spyOn(auditLogRepository, 'create')
      .mockRejectedValue(new Error('audit table offline'));
    const refused = await as.post('/media/presign', body);
    refusal.mockRestore();

    expect(refused.status, JSON.stringify(refused.body)).toBeGreaterThanOrEqual(500);
    expect(JSON.stringify(refused.body)).not.toContain('X-Amz-Signature');

    const answer = await as.post('/media/presign', body);
    const upload = expectOk(answer) as { url: string; key: string };
    expect(upload.url).toContain('X-Amz-Signature');

    const row = await prisma.auditLog.findFirst({
      where: { requestId: answer.headers['x-request-id'] as string },
    });
    expect(row).toMatchObject({
      action: 'CREATE',
      entity: 'MediaUploadUrl',
      entityId: null,
      entityLabel: body.fileName,
      actorType: 'ADMIN_USER',
      actorId: as.id,
      realm: 'ADMIN',
    });
    expect(JSON.parse(row!.meta!)).toMatchObject({ key: upload.key, contentType: 'image/png' });
  });
});
