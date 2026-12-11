import { randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { prisma } from '../src/config/prisma';
import { adminJobRunner } from '../src/jobs/adminJobRunner';
import { JOB_CODES } from '../src/jobs/codes';
import { retentionPurgeJob } from '../src/jobs/definitions';
import { runJob } from '../src/jobs/jobRunner';
import { passwordService } from '../src/modules/auth/password.service';
import { collectionRulesService } from '../src/modules/storefront/collectionRules.service';
import { retentionRepository } from '../src/repositories/lifecycle.repository';
import { maintenanceTaskRepository } from '../src/repositories/maintenanceTask.repository';

/**
 * A-132 (D12) - how each admin job kind ends when its work did not all succeed: queued through
 * `POST /api/v1/admin/jobs`, run by the worker's tick, read back through `GET /admin/jobs/{id}`.
 * A run that reached its end with items refused is FAILED with a stable code and its result; an
 * item's unexpected error is reported in words for staff, never in its own.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const TAG = randomBytes(4).toString('hex');
const DAY = 86_400_000;

interface JobBody {
  id: string;
  kind: string;
  status: string;
  result: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
}

let token = '';

const admin = {
  get: (path: string) =>
    request(app).get(`${API}/admin${path}`).set('Authorization', `Bearer ${token}`),
  post: (path: string, body: object) =>
    request(app).post(`${API}/admin${path}`).set('Authorization', `Bearer ${token}`).send(body),
  delete: (path: string) =>
    request(app).delete(`${API}/admin${path}`).set('Authorization', `Bearer ${token}`),
};

async function queue(body: object): Promise<string> {
  const queued = await admin.post('/jobs', body);
  expect(queued.status, JSON.stringify(queued.body)).toBe(202);
  expect(queued.body.data.status).toBe('QUEUED');
  return queued.body.data.id as string;
}

/** The worker's ticks, as the clearwood-worker runs them, until the job has ended; then the poll. */
async function runToEnd(id: string): Promise<JobBody> {
  for (let tick = 0; tick < 5; tick += 1) {
    const job = await prisma.adminJob.findUniqueOrThrow({ where: { id } });
    if (job.status !== 'QUEUED' && job.status !== 'RUNNING') break;
    await adminJobRunner.tick(`kinds-worker-${tick}`);
  }
  const polled = await admin.get(`/jobs/${id}`);
  expect(polled.status, JSON.stringify(polled.body)).toBe(200);
  return polled.body.data as JobBody;
}

beforeAll(async () => {
  const email = `kinds.super.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
  await prisma.adminUser.create({
    data: {
      email,
      name: 'Job kinds',
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
      roles: { create: { roleId: role.id } },
    },
  });
  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  token = login.body.data.tokens.accessToken as string;
  expect(token.length).toBeGreaterThan(20);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('collections.evaluate-all', () => {
  it("reports one collection's unexpected error as INTERNAL_SERVER_ERROR, never in its own words", async () => {
    const realEvaluate = collectionRulesService.evaluate.bind(collectionRulesService);
    let failedId: string | null = null;
    vi.spyOn(collectionRulesService, 'evaluate').mockImplementation(async (id, options) => {
      if (!failedId) {
        failedId = id;
        throw new Error('connect ECONNRESET 10.0.0.7:3306');
      }
      return realEvaluate(id, options);
    });

    const job = await runToEnd(await queue({ kind: 'collections.evaluate-all' }));

    expect(job.status).toBe('FAILED');
    const result = job.result as { evaluated: unknown[]; failed: unknown[] };
    expect(failedId).not.toBeNull();
    expect(result.failed).toEqual([
      { collectionId: failedId, code: 'INTERNAL_SERVER_ERROR', message: 'Something went wrong' },
    ]);
    expect(JSON.stringify(job)).not.toContain('ECONNRESET');
    // G1: the others were evaluated, and the message counts them all.
    expect(result.evaluated.length).toBeGreaterThan(0);
    expect(job.error).toEqual({
      code: 'COLLECTIONS_NOT_EVALUATED',
      message: `1 of ${result.evaluated.length + 1} automatic collections could not be evaluated; the result names them.`,
    });
  });
});

describe('catalog.import.commit', () => {
  it('ends FAILED with IMPORT_ROWS_FAILED, the import as its result, when rows that passed validation are refused at commit', async () => {
    const parentSlug = `kinds-parent-${TAG}`;
    const childSlug = `kinds-child-${TAG}`;
    const parent = await admin.post('/catalog/categories', {
      name: 'Kinds Parent',
      slug: parentSlug,
    });
    expect(parent.status, JSON.stringify(parent.body)).toBe(201);

    const csv = [
      'slug,name,parentSlug,kind,position,isActive,showInMenu,shortDescription,seoTitle,seoDescription',
      `${childSlug},Kinds Child,${parentSlug},STANDARD,0,true,true,,,`,
    ].join('\n');
    const dryRun = await request(app)
      .post(`${API}/admin/catalog/import/CATEGORY`)
      .set('Authorization', `Bearer ${token}`)
      .field('dryRun', 'true')
      .attach('files', Buffer.from(csv), 'categories.csv');
    expect(dryRun.status, JSON.stringify(dryRun.body)).toBe(201);
    expect(dryRun.body.data.status).toBe('VALIDATED');
    const importJobId = dryRun.body.data.id as string;

    // The parent the row was validated against is deleted before the commit runs.
    const removed = await admin.delete(`/catalog/categories/${parent.body.data.id as string}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);

    const job = await runToEnd(
      await queue({ kind: 'catalog.import.commit', options: { importJobId } }),
    );

    expect(job.status).toBe('FAILED');
    expect(job.error).toEqual({
      code: 'IMPORT_ROWS_FAILED',
      message: '1 of 1 rows were not imported; the result lists each with its reason.',
    });
    expect(job.result).toMatchObject({
      id: importJobId,
      status: 'FAILED',
      totalRows: 1,
      successRows: 0,
      errorRows: 1,
      errors: [
        expect.objectContaining({
          column: 'parentSlug',
          message: `unknown parent "${parentSlug}"`,
        }),
      ],
    });
    expect(await prisma.category.count({ where: { slug: childSlug } })).toBe(0);
  });
});

describe('retention.purge', () => {
  it('ends RETENTION_PURGE_RUNNING, starting nothing, while the hourly purge is running', async () => {
    const realOtpChallenges = retentionRepository.otpChallenges.bind(retentionRepository);
    let inside!: () => void;
    const running = new Promise<void>((resolve) => (inside = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    vi.spyOn(retentionRepository, 'otpChallenges').mockImplementation(async (before, limit) => {
      calls += 1;
      inside();
      await gate;
      return realOtpChallenges(before, limit);
    });

    const hourly = runJob(retentionPurgeJob, { owner: 'hourly-retention-run', force: true });
    await running;
    try {
      const job = await runToEnd(await queue({ kind: 'retention.purge' }));

      expect(job).toMatchObject({
        status: 'FAILED',
        result: null,
        error: {
          code: 'RETENTION_PURGE_RUNNING',
          message:
            'The hourly retention purge is running right now and doing this work. There is nothing more to start.',
        },
      });
      // The run it found is the one still holding the purge, and only that run reached the tables.
      const task = await maintenanceTaskRepository.read(JOB_CODES.retentionPurge);
      expect(task?.leaseOwner).toBe('hourly-retention-run');
      expect(calls).toBe(1);
    } finally {
      release();
    }

    const run = await hourly;
    expect(run.ran).toBe(true);
    expect(run.result?.failed).toEqual({});
  });

  it('ends RETENTION_PURGE_INCOMPLETE naming the table it could not purge, having purged the others', async () => {
    const expired = await prisma.loginAttempt.create({
      data: {
        realm: 'CUSTOMER',
        identifier: `kinds-${TAG}`,
        success: false,
        createdAt: new Date(Date.now() - (env.RETENTION_LOGIN_ATTEMPT_DAYS + 1) * DAY),
      },
    });
    vi.spyOn(retentionRepository, 'otpChallenges').mockRejectedValue(
      new Error('Lock wait timeout exceeded; try restarting transaction'),
    );

    const job = await runToEnd(await queue({ kind: 'retention.purge' }));

    expect(job.status).toBe('FAILED');
    const result = job.result as {
      tables: Record<string, number>;
      anonymised: Record<string, number>;
      failed: Record<string, string>;
    };
    expect(result.failed).toEqual({
      OtpChallenge: 'Lock wait timeout exceeded; try restarting transaction',
    });
    const tables = [...Object.keys(result.tables), ...Object.keys(result.anonymised)];
    expect(tables.length).toBeGreaterThan(1);
    expect(job.error).toEqual({
      code: 'RETENTION_PURGE_INCOMPLETE',
      message: `1 of ${tables.length} tables could not be purged; the result names them. The hourly purge tries them again.`,
    });
    // One table's failure stopped none of the others.
    expect(result.tables.LoginAttempt).toBeGreaterThanOrEqual(1);
    expect(await prisma.loginAttempt.findUnique({ where: { id: expired.id } })).toBeNull();
  });
});
