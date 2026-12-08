import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  PURGE_JOB,
  RETENTION_CLASSES,
  RETENTION_REGISTER,
  STORED_FILE_REGISTER,
} from '../src/db/retentionRegister';
import { JOB_CODES } from '../src/jobs/codes';
import { scheduledJobs } from '../src/jobs/definitions';
import { PURGE_TARGETS } from '../src/modules/lifecycle/retention.service';

/**
 * S8 - every table has a retention, and every operational table a scheduled job that enforces it
 * (A-114, SYSTEM_DESIGN §9). The register (`src/db/retentionRegister.ts`) cannot notice a new
 * table on its own: this reads `schema.prisma`, so a model nobody classified fails here.
 */

function schemaModels(): string[] {
  const schema = readFileSync(path.resolve(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
  return [...schema.matchAll(/^model\s+(\w+)\s*\{/gm)].map((match) => match[1]!);
}

describe('the retention register (S8, A-114)', () => {
  it('decides every table: one entry per model, and none for a model that is gone', () => {
    const models = schemaModels();
    const registered = RETENTION_REGISTER.map((entry) => entry.model);

    // G1: the schema was read, and the register is the real one.
    expect(models.length).toBeGreaterThan(100);
    expect(registered.length).toBeGreaterThan(100);

    expect(
      models.filter((model) => !registered.includes(model)),
      'Tables with no retention: add each to src/db/retentionRegister.ts with its class.',
    ).toEqual([]);
    expect(
      registered.filter((model) => !models.includes(model)),
      'Register entries for tables that no longer exist.',
    ).toEqual([]);
    expect(new Set(registered).size, 'a table registered twice').toBe(registered.length);
    expect(RETENTION_REGISTER.filter((entry) => !RETENTION_CLASSES.includes(entry.class))).toEqual(
      [],
    );
  });

  it('has a scheduled job behind every operational table, and names only scheduled jobs', () => {
    const scheduled = new Set(scheduledJobs().map((job) => job.code));
    const operational = RETENTION_REGISTER.filter((entry) => entry.class === 'OPERATIONAL');

    // G1: a register with no operational table would make this vacuous.
    expect(operational.length).toBeGreaterThan(10);
    expect(
      operational.filter((entry) => entry.jobs.length === 0).map((entry) => entry.model),
      'An operational table nothing purges grows forever.',
    ).toEqual([]);
    expect(
      RETENTION_REGISTER.flatMap((entry) =>
        entry.jobs.filter((job) => !scheduled.has(job)).map((job) => `${entry.model}: ${job}`),
      ),
      'The register promises a job the worker never runs.',
    ).toEqual([]);
    expect(
      STORED_FILE_REGISTER.filter(
        (entry) => entry.jobs.length === 0 || entry.jobs.some((job) => !scheduled.has(job)),
      ).map((entry) => entry.name),
      'Files kept outside the database need a scheduled job too.',
    ).toEqual([]);
  });

  it('never lets a job delete a statutory record', () => {
    const statutory = RETENTION_REGISTER.filter((entry) => entry.class === 'STATUTORY');

    expect(statutory.map((entry) => entry.model)).toEqual(
      expect.arrayContaining(['Order', 'Payment', 'Refund', 'OrderDocument', 'AuditLog']),
    );
    expect(statutory.filter((entry) => entry.jobs.length > 0).map((entry) => entry.model)).toEqual(
      [],
    );
  });

  it('purges exactly the tables and kept files the register says it purges', () => {
    const promised = [
      ...RETENTION_REGISTER.filter((entry) => entry.jobs.includes(PURGE_JOB)).map(
        (entry) => entry.model,
      ),
      ...STORED_FILE_REGISTER.filter((entry) => entry.jobs.includes(PURGE_JOB)).map(
        (entry) => entry.name,
      ),
    ].sort();

    expect(PURGE_JOB).toBe(JOB_CODES.retentionPurge);
    // G1: the purge has real work to do, in the database and in storage.
    expect(promised.length).toBeGreaterThan(10);
    expect(STORED_FILE_REGISTER.length).toBeGreaterThan(0);
    expect(PURGE_TARGETS.map((target) => target.name).sort()).toEqual(promised);
  });
});
