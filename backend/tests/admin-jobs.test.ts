import { createHash, randomBytes } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { JOB_KINDS } from '@shared/enums';
import { jobStatusDtoSchema } from '@shared/schemas/jobs';

import { createApp } from '../src/app';
import { prisma } from '../src/config/prisma';
import { ADMIN_JOB_MAX_ATTEMPTS, adminJobRunner } from '../src/jobs/adminJobRunner';
import { JOB_CODES } from '../src/jobs/codes';
import { adminJobsJob, scheduledJobs } from '../src/jobs/definitions';
import { JobLeaseLostError, runJob } from '../src/jobs/jobRunner';
import { passwordService } from '../src/modules/auth/password.service';
import { adminJobService } from '../src/modules/jobs/adminJob.service';
import { adminJobKind } from '../src/modules/jobs/adminJobKinds';
import { collectionRulesService } from '../src/modules/storefront/collectionRules.service';
import { adminJobRepository } from '../src/repositories/adminJob.repository';
import { maintenanceTaskRepository } from '../src/repositories/maintenanceTask.repository';
import { AppError } from '../src/utils/AppError';

import { lockWaits } from './helpers/heldRace';

/**
 * A-132 (lead decision D12) - the job form. Long admin work is queued (`POST /admin/jobs`, 202 at
 * once) and run by the `admin-jobs` job in the worker - never inside the request - one job of a
 * kind at a time, on a lease of its own; the admin polls `GET /admin/jobs/{id}`. In these tests the
 * worker's tick is run explicitly (`runJob(adminJobsJob)`), as the clearwood-worker would.
 */

const app = createApp();
const API = '/api/v1';
const PASSWORD = 'Rosewood-Teak-2026';
const TAG = randomBytes(4).toString('hex');
const KIND = 'collections.evaluate-all';

interface Session {
  cookie: string;
  csrf: string;
  id: string;
}

async function signIn(roleCode: string): Promise<Session> {
  const email = `jobs.${roleCode.toLowerCase()}.${TAG}@clearwood.local`;
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } });
  const user = await prisma.adminUser.create({
    data: {
      email,
      name: `Jobs ${roleCode}`,
      passwordHash: await passwordService.hash(PASSWORD),
      status: 'ACTIVE',
      roles: { create: { roleId: role.id } },
    },
  });

  const login = await request(app)
    .post(`${API}/admin/auth/login`)
    .send({ email, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const raw = login.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return {
    id: user.id,
    cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    csrf:
      cookies
        .find((cookie) => cookie.startsWith('cw_adm_csrf='))
        ?.split(';')[0]
        ?.split('=')[1] ?? '',
  };
}

function as(session: Session) {
  return {
    post: (body: unknown, headers: Record<string, string> = {}) => {
      let req = request(app)
        .post(`${API}/admin/jobs`)
        .set('Cookie', session.cookie)
        .set('X-CSRF-Token', session.csrf);
      for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
      return req.send(body as object);
    },
    get: (path: string) => request(app).get(`${API}/admin${path}`).set('Cookie', session.cookie),
  };
}

/** The worker's tick, as the clearwood-worker runs it. */
function workerTick(owner: string) {
  return runJob(adminJobsJob, { owner });
}

/** Audit rows are written after the answer (fire-and-forget): wait for them, briefly. */
async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let attempt = 0; attempt < 40 && !done(value); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

/** Leaves no evaluate-all job queued or running, so the next test starts from nothing. */
async function drain(): Promise<void> {
  for (let tick = 0; tick < 5; tick += 1) {
    const active = await prisma.adminJob.count({
      where: { kind: KIND, status: { in: ['QUEUED', 'RUNNING'] } },
    });
    if (active === 0) return;
    await adminJobRunner.tick(`drain-${tick}`);
  }
}

let catalogManager: Session;
let contentManager: Session;
let holdsNoKind: Session;

beforeAll(async () => {
  catalogManager = await signIn('CATALOG_MANAGER');
  contentManager = await signIn('CONTENT_MANAGER');

  // Every seeded role now holds some kind (media staff run D9's rendition backfill, order staff
  // import stock): an admin who reads enquiries and nothing else holds none.
  const enquiries = await prisma.permission.findUniqueOrThrow({
    where: { code: 'lead.enquiry.read' },
  });
  const code = `NO_JOBS_${TAG.toUpperCase()}`;
  await prisma.role.create({
    data: {
      code,
      name: 'No job kinds',
      description: 'Reads enquiries only',
      position: 99,
      permissions: { create: { permissionId: enquiries.id } },
    },
  });
  holdsNoKind = await signIn(code);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await drain();
});

describe('the job form (A-132, D12)', () => {
  it('answers 202 before the work runs; the worker runs it and the poll shows progress, then the result', async () => {
    const realEvaluate = collectionRulesService.evaluate.bind(collectionRulesService);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(collectionRulesService, 'evaluate').mockImplementation(async (id, options) => {
      calls += 1;
      if (calls === 2) await gate;
      return realEvaluate(id, options);
    });

    const queued = await as(catalogManager).post({ kind: KIND });

    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(jobStatusDtoSchema.safeParse(queued.body.data).success).toBe(true);
    expect(queued.body.data).toMatchObject({
      kind: KIND,
      status: 'QUEUED',
      options: {},
      progress: null,
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
    });
    // Nothing ran inside the request.
    expect(calls).toBe(0);
    const id = queued.body.data.id as string;

    // The worker runs it; the admin polls every few milliseconds here (every 2 s in the admin).
    const tick = workerTick('worker-a');
    const seen: { status: string; processed: number | null }[] = [];
    let done: Record<string, unknown> | null = null;
    for (let poll = 0; poll < 400 && !done; poll += 1) {
      const answer = await as(catalogManager).get(`/jobs/${id}`);
      expect(answer.status).toBe(200);
      const job = answer.body.data as {
        status: string;
        progress: { processed: number; total: number } | null;
      };
      seen.push({ status: job.status, processed: job.progress?.processed ?? null });
      if (job.status === 'RUNNING' && job.progress?.processed === 1) release();
      if (job.status === 'SUCCEEDED' || job.status === 'FAILED') done = answer.body.data;
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
    release();
    const run = await tick;

    expect(seen).toContainEqual({ status: 'RUNNING', processed: 1 });
    expect(done).not.toBeNull();
    expect(jobStatusDtoSchema.safeParse(done).success).toBe(true);
    const finished = done as {
      status: string;
      progress: { processed: number; total: number };
      result: { evaluated: { collectionId: string }[]; failed: unknown[] };
      error: unknown;
      startedAt: string | null;
      finishedAt: string | null;
    };
    expect(finished.status).toBe('SUCCEEDED');
    // G1: there was more than one collection to evaluate, and every one was.
    expect(finished.progress.total).toBeGreaterThan(1);
    expect(finished.progress.processed).toBe(finished.progress.total);
    expect(finished.result.evaluated).toHaveLength(finished.progress.total);
    expect(finished.result.failed).toEqual([]);
    expect(finished.error).toBeNull();
    expect(finished.startedAt).not.toBeNull();
    expect(finished.finishedAt).not.toBeNull();
    expect(run.result?.ran).toEqual({ id, kind: KIND, outcome: 'SUCCEEDED' });

    // The runner's metric is on its MaintenanceTask row.
    const task = await prisma.maintenanceTask.findUniqueOrThrow({
      where: { name: JOB_CODES.adminJobs },
    });
    expect(task.runCount).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(task.lastResultJson!)).toMatchObject({ ran: { id, outcome: 'SUCCEEDED' } });
  });

  it("refuses an admin without the kind's permission (403), an unknown kind and a stray option (422)", async () => {
    const before = await prisma.adminJob.count();

    const refused = await as(contentManager).post({ kind: KIND });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({
      code: 'FORBIDDEN',
      details: { required: ['catalog.collection.update'] },
    });
    // A content manager runs the rendition backfill (media staff), so sees the list, not this kind.
    expect((await as(contentManager).get('/jobs')).status).toBe(200);
    expect((await as(contentManager).get(`/jobs?kind=${KIND}`)).status).toBe(403);
    expect((await as(holdsNoKind).get('/jobs')).status).toBe(403);
    expect(
      await eventually(
        () =>
          prisma.auditLog.count({
            where: {
              actorId: { in: [contentManager.id, holdsNoKind.id] },
              action: 'PERMISSION_DENIED',
            },
          }),
        (count) => count >= 3,
      ),
    ).toBeGreaterThanOrEqual(3);

    for (const body of [
      { kind: 'nothing.like.this' },
      { kind: KIND, options: { force: true } },
      { options: {} },
      { kind: KIND, extra: 1 },
    ]) {
      const invalid = await as(catalogManager).post(body);
      expect(invalid.status, JSON.stringify(body)).toBe(422);
      expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
    }

    expect((await as(catalogManager).get('/jobs/cnosuchjob0000000000000000')).status).toBe(404);
    expect((await as(catalogManager).get('/jobs?sort=kind')).status).toBe(422);
    expect(await prisma.adminJob.count()).toBe(before);
  });

  it('answers a second request for the same work with the job already queued, even two at once', async () => {
    const before = await prisma.adminJob.count();

    const [first, second] = await Promise.all([
      as(catalogManager).post({ kind: KIND }),
      as(catalogManager).post({ kind: KIND, options: {} }),
    ]);
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(second.body.data.id).toBe(first.body.data.id);
    expect(await prisma.adminJob.count()).toBe(before + 1);

    // Both requests are audited; one of them queued the job.
    const audited = await eventually(
      () =>
        prisma.auditLog.findMany({
          where: { entity: 'AdminJob', entityId: first.body.data.id, action: 'CREATE' },
        }),
      (rows) => rows.length >= 2,
    );
    expect(audited.map((row) => JSON.parse(row.meta!).queued).sort()).toEqual([false, true]);

    // A retried request with its Idempotency-Key replays the answer it got.
    const key = `jobs-${TAG}-replay`;
    const keyed = await as(catalogManager).post({ kind: KIND }, { 'Idempotency-Key': key });
    const replayed = await as(catalogManager).post({ kind: KIND }, { 'Idempotency-Key': key });
    expect(replayed.status).toBe(202);
    expect(replayed.headers['idempotent-replay']).toBe('true');
    expect(replayed.body.data.id).toBe(keyed.body.data.id);

    // Once the work has run, asking again queues it anew.
    expect((await workerTick('worker-b')).result?.ran?.outcome).toBe('SUCCEEDED');
    const again = await as(catalogManager).post({ kind: KIND });
    expect(again.status).toBe(202);
    expect(again.body.data.id).not.toBe(first.body.data.id);
    expect(again.body.data.status).toBe('QUEUED');
  });

  it('answers both of two identical requests that meet a queueing which rolls back, with one job (S3)', async () => {
    // The hash the service gives this work: queue it once, then let it run, as a finished job.
    const earlier = await adminJobService.enqueue({
      kind: KIND,
      options: {},
      requestedById: catalogManager.id,
    });
    await drain();
    const before = await prisma.adminJob.count();

    // Another request is queueing the same work and has not committed (then rolls back): both
    // requests wait on its unique key, and when it goes, each holds the shared lock the other's
    // insert needs - MySQL's duplicate-key deadlock. Nothing of the loser was written.
    class RolledBack extends Error {}
    let racing: Promise<request.Response>[] = [];
    await prisma
      .$transaction(
        async (tx) => {
          await tx.adminJob.create({
            data: {
              kind: KIND,
              optionsJson: earlier.job.optionsJson,
              dedupeHash: earlier.job.dedupeHash,
              status: 'QUEUED',
            },
          });
          racing = [
            as(catalogManager).post({ kind: KIND }),
            as(catalogManager).post({ kind: KIND, options: {} }),
          ].map((pending) => pending.then((answer) => answer));
          for (const stop = Date.now() + 10_000; (await lockWaits()) < racing.length;) {
            if (Date.now() > stop) throw new Error('the racing requests never waited');
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          throw new RolledBack();
        },
        { timeout: 20_000 },
      )
      .catch((error: unknown) => {
        if (!(error instanceof RolledBack)) throw error;
      });

    const [one, two] = await Promise.all(racing);
    expect([one.status, two.status], JSON.stringify([one.body, two.body])).toEqual([202, 202]);
    expect(two.body.data.id).toBe(one.body.data.id);
    expect(await prisma.adminJob.count()).toBe(before + 1);
  });

  it('runs one job of a kind at a time, however many runners race for it', async () => {
    // Two queued jobs of one kind (as two requests with different options would leave).
    const queue = (seed: string) =>
      adminJobRepository.queue({
        kind: KIND,
        optionsJson: '{}',
        dedupeHash: createHash('sha256').update(`${TAG}:${seed}`).digest('hex'),
        requestedById: null,
      });
    const one = await queue('race-one');
    const two = await queue('race-two');

    const realEvaluate = collectionRulesService.evaluate.bind(collectionRulesService);
    let inside!: () => void;
    const running = new Promise<void>((resolve) => (inside = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    vi.spyOn(collectionRulesService, 'evaluate').mockImplementation(async (id, options) => {
      calls += 1;
      if (calls === 1) {
        inside();
        await gate;
      }
      return realEvaluate(id, options);
    });

    const ticks = [adminJobRunner.tick('runner-a'), adminJobRunner.tick('runner-b')];
    await running;
    // The runner that did not get the kind has nothing to run; the other is mid-job.
    const loser = await Promise.race(ticks);
    expect(loser.ran).toBeNull();

    const rows = await prisma.adminJob.findMany({ where: { id: { in: [one.id, two.id] } } });
    expect(rows.map((row) => row.status).sort()).toEqual(['QUEUED', 'RUNNING']);
    expect(rows.find((row) => row.status === 'RUNNING')).toMatchObject({
      runningKind: KIND,
      attempts: 1,
    });

    release();
    const results = await Promise.all(ticks);
    expect(results.filter((tick) => tick.ran?.outcome === 'SUCCEEDED')).toHaveLength(1);

    // The other job runs on a later tick, never beside the first.
    const later = await adminJobRunner.tick('runner-b');
    expect(later.ran?.outcome).toBe('SUCCEEDED');
    expect(
      (await prisma.adminJob.findMany({ where: { id: { in: [one.id, two.id] } } })).map(
        (row) => row.status,
      ),
    ).toEqual(['SUCCEEDED', 'SUCCEEDED']);
  });

  it("queues a dead worker's job again, and gives it up once its workers died on every attempt", async () => {
    const { job } = await adminJobService.enqueue({ kind: KIND, options: {}, requestedById: null });
    // A worker took it and died: its lease ran out a second ago.
    expect(
      await adminJobRepository.claim(
        job.id,
        KIND,
        'worker-that-died',
        new Date(Date.now() - 61_000),
        new Date(Date.now() - 1_000),
      ),
    ).toBe(true);

    const tick = await adminJobRunner.tick('worker-alive');
    expect(tick.requeued).toBe(1);
    expect(tick.ran).toEqual({ id: job.id, kind: KIND, outcome: 'SUCCEEDED' });
    expect(await prisma.adminJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: 'SUCCEEDED',
      attempts: 2,
      leaseOwner: null,
      runningKind: null,
      dedupeHash: null,
    });

    const { job: doomed } = await adminJobService.enqueue({
      kind: KIND,
      options: {},
      requestedById: null,
    });
    expect(doomed.id).not.toBe(job.id);
    await adminJobRepository.claim(
      doomed.id,
      KIND,
      'worker-that-died',
      new Date(Date.now() - 61_000),
      new Date(Date.now() - 1_000),
    );
    await prisma.adminJob.update({
      where: { id: doomed.id },
      data: { attempts: ADMIN_JOB_MAX_ATTEMPTS },
    });

    const given = await adminJobRunner.tick('worker-alive');
    expect(given.givenUp).toBe(1);
    expect(given.ran).toBeNull();
    const failed = await as(catalogManager).get(`/jobs/${doomed.id}`);
    expect(failed.body.data).toMatchObject({
      status: 'FAILED',
      error: { code: 'JOB_WORKER_LOST' },
    });
    expect(await prisma.adminJob.findUniqueOrThrow({ where: { id: doomed.id } })).toMatchObject({
      runningKind: null,
      dedupeHash: null,
      leaseOwner: null,
    });
  });

  it("gives the attempt that runs a dead worker's job again the resume point its last attempt stored, and never answers it (A-054)", async () => {
    const definition = adminJobKind(KIND)!;
    const realRun = definition.run;
    const seen: unknown[] = [];
    definition.run = async (context) => {
      seen.push(context.resumeFrom);
      if (seen.length === 1) {
        await context.progress(1, 3, { afterId: 'the-first-collection' });
        // The worker dies here, its lease left to run out.
        throw new JobLeaseLostError(`${KIND} test`);
      }
      return { result: { carriedOnFrom: context.resumeFrom } };
    };

    let jobId: string | null = null;
    try {
      const { job } = await adminJobService.enqueue({
        kind: KIND,
        options: {},
        requestedById: null,
      });
      jobId = job.id;
      const first = await adminJobRunner.tick('worker-that-dies');
      expect(first.ran).toEqual({ id: job.id, kind: KIND, outcome: 'LEASE_LOST' });

      // Stored beside the progress; the job answers how far it got, and nothing else.
      const stored = await prisma.adminJob.findUniqueOrThrow({ where: { id: job.id } });
      expect(JSON.parse(stored.progressJson ?? 'null')).toEqual({
        processed: 1,
        total: 3,
        resume: { afterId: 'the-first-collection' },
      });
      const waiting = (await as(catalogManager).get(`/jobs/${job.id}`)).body.data;
      expect(waiting.progress).toEqual({ processed: 1, total: 3 });

      await prisma.adminJob.update({
        where: { id: job.id },
        data: { leaseExpiresAt: new Date(Date.now() - 1_000) },
      });
      const second = await adminJobRunner.tick('worker-alive');
      expect(second).toMatchObject({
        requeued: 1,
        ran: { id: job.id, kind: KIND, outcome: 'SUCCEEDED' },
      });
      expect(seen).toEqual([null, { afterId: 'the-first-collection' }]);

      // The run's end drops the resume point; its progress stays.
      const done = await prisma.adminJob.findUniqueOrThrow({ where: { id: job.id } });
      expect(JSON.parse(done.progressJson ?? 'null')).toEqual({ processed: 1, total: 3 });
      expect((await as(catalogManager).get(`/jobs/${job.id}`)).body.data).toMatchObject({
        status: 'SUCCEEDED',
        progress: { processed: 1, total: 3 },
        result: { carriedOnFrom: { afterId: 'the-first-collection' } },
      });
    } finally {
      definition.run = realRun;
      // Never leave the kind's one running slot taken for the tests after this one.
      if (jobId) {
        await prisma.adminJob.updateMany({
          where: { id: jobId, status: { in: ['QUEUED', 'RUNNING'] } },
          data: {
            status: 'FAILED',
            finishedAt: new Date(),
            runningKind: null,
            dedupeHash: null,
            leaseOwner: null,
            leaseExpiresAt: null,
          },
        });
      }
    }
  });

  it("finishes past one collection's failure, and fails the job with a stable code that names it", async () => {
    const realEvaluate = collectionRulesService.evaluate.bind(collectionRulesService);
    let failedId: string | null = null;
    vi.spyOn(collectionRulesService, 'evaluate').mockImplementation(async (id, options) => {
      if (!failedId) {
        failedId = id;
        throw new AppError(422, 'COLLECTION_RULES_INVALID', 'The stored rules are not valid');
      }
      return realEvaluate(id, options);
    });

    const queued = await as(catalogManager).post({ kind: KIND });
    await workerTick('worker-c');
    const job = (await as(catalogManager).get(`/jobs/${queued.body.data.id}`)).body.data;

    expect(job.status).toBe('FAILED');
    expect(job.error.code).toBe('COLLECTIONS_NOT_EVALUATED');
    expect(job.result.failed).toEqual([
      {
        collectionId: failedId,
        code: 'COLLECTION_RULES_INVALID',
        message: 'The stored rules are not valid',
      },
    ]);
    // G1: the others were evaluated, every one of them.
    expect(job.result.evaluated.length).toBeGreaterThan(0);
    expect(job.result.evaluated.length).toBe(job.progress.total - 1);
  });

  it('stops a run past its time at its next batch, as JOB_TIMED_OUT', async () => {
    const definition = adminJobKind(KIND)!;
    const timeoutSeconds = definition.timeoutSeconds;
    definition.timeoutSeconds = 0;
    try {
      const queued = await as(catalogManager).post({ kind: KIND });
      await workerTick('worker-d');

      const job = (await as(catalogManager).get(`/jobs/${queued.body.data.id}`)).body.data;
      expect(job.status).toBe('FAILED');
      expect(job.error.code).toBe('JOB_TIMED_OUT');
      // It stopped after the first collection, and says how far it got.
      expect(job.progress.processed).toBe(1);
      expect(job.progress.total).toBeGreaterThan(1);
    } finally {
      definition.timeoutSeconds = timeoutSeconds;
    }
  });

  it('lists the jobs of the kinds the caller holds, newest first and paged', async () => {
    for (let index = 0; index < 3; index += 1) {
      await as(catalogManager).post({ kind: KIND });
      await workerTick(`worker-list-${index}`);
    }

    const page = await as(catalogManager).get(`/jobs?kind=${KIND}&status=SUCCEEDED&limit=2`);
    expect(page.status).toBe(200);
    expect(page.body.data).toHaveLength(2);
    expect(page.body.meta).toMatchObject({ page: 1, limit: 2, hasNext: true });
    expect(page.body.meta.total).toBeGreaterThanOrEqual(3);
    const queuedAt = (page.body.data as { queuedAt: string }[]).map((job) => job.queuedAt);
    expect([...queuedAt].sort().reverse()).toEqual(queuedAt);
    for (const job of page.body.data) {
      expect(jobStatusDtoSchema.safeParse(job).success).toBe(true);
      expect(job).toMatchObject({ kind: KIND, status: 'SUCCEEDED' });
    }

    // Every kind is a kind the job runner offers to run.
    expect(scheduledJobs().map((job) => job.code)).toContain(JOB_CODES.adminJobs);
    expect(JOB_KINDS).toContain(KIND);
  });

  it('fails a job of a kind this release does not know, or with options it no longer takes', async () => {
    const queue = (kind: string, optionsJson: string, seed: string) =>
      adminJobRepository.queue({
        kind,
        optionsJson,
        dedupeHash: createHash('sha256').update(`${TAG}:${seed}`).digest('hex'),
        requestedById: null,
      });

    const retired = await queue('retired.kind', '{}', 'retired');
    expect((await adminJobRunner.tick('worker-e')).ran).toEqual({
      id: retired.id,
      kind: 'retired.kind',
      outcome: 'FAILED',
    });
    const stale = await queue(KIND, '{"force":true}', 'stale-options');
    expect((await adminJobRunner.tick('worker-e')).ran?.outcome).toBe('FAILED');

    const rows = await prisma.adminJob.findMany({ where: { id: { in: [retired.id, stale.id] } } });
    expect(
      rows.map((row) => [row.id, JSON.parse(row.errorJson!).code, row.runningKind]).sort(),
    ).toEqual(
      [
        [retired.id, 'JOB_KIND_UNKNOWN', null],
        [stale.id, 'JOB_OPTIONS_INVALID', null],
      ].sort(),
    );
  });

  it('stops a run whose job another runner took, and writes nothing over it', async () => {
    const { job } = await adminJobService.enqueue({ kind: KIND, options: {}, requestedById: null });
    const realEvaluate = collectionRulesService.evaluate.bind(collectionRulesService);
    let taken = false;
    vi.spyOn(collectionRulesService, 'evaluate').mockImplementation(async (id, options) => {
      if (!taken) {
        taken = true;
        // Its lease ran out while it was busy, and another runner took the job.
        await prisma.adminJob.update({
          where: { id: job.id },
          data: { leaseOwner: 'runner-that-took-it' },
        });
      }
      return realEvaluate(id, options);
    });

    const tick = await adminJobRunner.tick('runner-that-stalled');

    expect(tick.ran).toEqual({ id: job.id, kind: KIND, outcome: 'LEASE_LOST' });
    expect(await prisma.adminJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: 'RUNNING',
      leaseOwner: 'runner-that-took-it',
      progressJson: null,
      finishedAt: null,
    });

    // The runner that holds it now ends it.
    expect(
      await adminJobRepository.finish(job.id, 'runner-that-took-it', {
        status: 'SUCCEEDED',
        finishedAt: new Date(),
        resultJson: null,
        errorJson: null,
      }),
    ).toBe(true);
  });

  it('gives up a reindex on its own row too when its workers died on every attempt', async () => {
    const { job } = await adminJobService.enqueue({
      kind: 'search.reindex',
      options: { entityType: 'BRAND' },
      requestedById: null,
    });
    await adminJobRepository.claim(
      job.id,
      'search.reindex',
      'worker-that-died',
      new Date(Date.now() - 61_000),
      new Date(Date.now() - 1_000),
    );
    await prisma.adminJob.update({
      where: { id: job.id },
      data: { attempts: ADMIN_JOB_MAX_ATTEMPTS },
    });

    expect((await adminJobRunner.tick('worker-alive')).givenUp).toBe(1);

    expect(await prisma.searchIndexJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: 'FAILED',
      errorsJson: JSON.stringify(['The job was given up: its worker stopped on every attempt']),
    });
  });
});

describe('scheduled jobs through the job form (A-187)', () => {
  const POPULARITY = 'popularity.recompute';

  /** Polls the job until `done` holds; the admin polls every 2 s, this every 100 ms. */
  async function poll(session: Session, id: string, done: (job: { status: string }) => boolean) {
    let job = (await as(session).get(`/jobs/${id}`)).body.data as { status: string };
    for (let attempt = 0; attempt < 100 && !done(job); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      job = (await as(session).get(`/jobs/${id}`)).body.data as { status: string };
    }
    return job as Record<string, unknown> & { status: string };
  }

  it('recomputes popularity as a job, waiting while the worker holds its lease', async () => {
    // Nothing else queued: the tick below runs this job.
    for (let tick = 0; tick < 10 && (await adminJobRunner.tick(`pre-${tick}`)).ran; tick += 1);

    const queued = await as(catalogManager).post({ kind: POPULARITY });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body.data).toMatchObject({ kind: POPULARITY, status: 'QUEUED', options: {} });
    const id = queued.body.data.id as string;

    // The worker's daily run is under way.
    await maintenanceTaskRepository.ensure(JOB_CODES.popularityRecompute);
    const now = new Date();
    await prisma.maintenanceTask.update({
      where: { name: JOB_CODES.popularityRecompute },
      data: { leaseOwner: 'clearwood-worker', leaseExpiresAt: new Date(now.getTime() + 60_000) },
    });

    const tick = workerTick('worker-popularity');
    const waiting = await poll(catalogManager, id, (job) => job.status === 'RUNNING');
    expect(waiting.status).toBe('RUNNING');
    // It waits; it does not fail.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await as(catalogManager).get(`/jobs/${id}`)).body.data.status).toBe('RUNNING');

    await maintenanceTaskRepository.completeJob(JOB_CODES.popularityRecompute, 'clearwood-worker', {
      completedAt: new Date(),
      nextRunAt: new Date(Date.now() + 86_400_000),
      durationMs: 1,
      resultJson: '{}',
    });
    const run = await tick;

    expect(run.result?.ran).toEqual({ id, kind: POPULARITY, outcome: 'SUCCEEDED' });
    const finished = (await as(catalogManager).get(`/jobs/${id}`)).body.data;
    expect(jobStatusDtoSchema.safeParse(finished).success).toBe(true);
    expect(finished).toMatchObject({ status: 'SUCCEEDED', error: null });
    expect(finished.result).toEqual({ updated: expect.any(Number) });
    expect(finished.result.updated).toBeGreaterThan(0);
    // It ran under the job's own lease, as the click and the worker do.
    expect(
      await prisma.maintenanceTask.findUniqueOrThrow({
        where: { name: JOB_CODES.popularityRecompute },
      }),
    ).toMatchObject({ leaseOwner: null, lastResultJson: JSON.stringify(finished.result) });

    // The kind needs the route's permission.
    const refused = await as(contentManager).post({ kind: POPULARITY });
    expect(refused.status).toBe(403);
    expect(refused.body.error.details).toEqual({ required: ['catalog.product.update'] });
    expect(JOB_KINDS).toContain(POPULARITY);
  }, 60_000);

  it('reconciles payments as a job: it waits beside a live reconciliation, and its result is the report (A-191)', async () => {
    const RECONCILE = 'orders.reconcile';
    const orderManager = await signIn('ORDER_MANAGER');
    for (let tick = 0; tick < 10 && (await adminJobRunner.tick(`pre-r-${tick}`)).ran; tick += 1);

    // The worker's scheduled reconciliation is under way.
    await maintenanceTaskRepository.ensure(JOB_CODES.paymentReconciliation);
    await prisma.maintenanceTask.update({
      where: { name: JOB_CODES.paymentReconciliation },
      data: { leaseOwner: 'clearwood-worker', leaseExpiresAt: new Date(Date.now() + 60_000) },
    });

    const queued = await as(orderManager).post({
      kind: RECONCILE,
      options: { olderThanMinutes: 0 },
    });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    expect(queued.body.data).toMatchObject({
      kind: RECONCILE,
      status: 'QUEUED',
      options: { olderThanMinutes: 0 },
    });
    const id = queued.body.data.id as string;

    const tick = workerTick('worker-reconcile');
    expect((await poll(orderManager, id, (job) => job.status === 'RUNNING')).status).toBe(
      'RUNNING',
    );
    // The synchronous route still answers 409 beside the live lease (D12)...
    const busy = await request(app)
      .post(`${API}/admin/orders/reconcile`)
      .set('Cookie', orderManager.cookie)
      .set('X-CSRF-Token', orderManager.csrf)
      .send({});
    expect(busy.status, JSON.stringify(busy.body)).toBe(409);
    expect(busy.body.error.code).toBe('RECONCILIATION_RUNNING');
    // ...while the job waits; it does not fail.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await as(orderManager).get(`/jobs/${id}`)).body.data.status).toBe('RUNNING');

    await maintenanceTaskRepository.completeJob(
      JOB_CODES.paymentReconciliation,
      'clearwood-worker',
      {
        completedAt: new Date(),
        nextRunAt: new Date(Date.now() + 300_000),
        durationMs: 1,
        resultJson: '{}',
      },
    );
    const released = Date.now();
    const run = await tick;

    expect(run.result?.ran).toEqual({ id, kind: RECONCILE, outcome: 'SUCCEEDED' });
    const finished = (await as(orderManager).get(`/jobs/${id}`)).body.data;
    expect(jobStatusDtoSchema.safeParse(finished).success).toBe(true);
    expect(finished).toMatchObject({ status: 'SUCCEEDED', error: null });
    expect(finished.result).toMatchObject({
      scanned: expect.any(Number),
      waiting: expect.any(Number),
      unreachable: expect.any(Number),
    });
    // It ran under the reconciliation's own lease once the worker freed it.
    const task = await prisma.maintenanceTask.findUniqueOrThrow({
      where: { name: JOB_CODES.paymentReconciliation },
    });
    expect(task.leaseOwner).toBeNull();
    expect(task.lastCompletedAt!.getTime()).toBeGreaterThanOrEqual(released);

    const refused = await as(catalogManager).post({ kind: RECONCILE });
    expect(refused.status).toBe(403);
    expect(refused.body.error.details).toEqual({ required: ['order.order.update'] });
  }, 60_000);
});
