import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { prisma } from '../src/config/prisma';
import { CASE_SENSITIVE_COLLATION, CASE_SENSITIVE_COLUMNS } from '../src/db/caseSensitiveColumns';

/**
 * The preflight is what a deployer runs before starting the process, so it has to fail when it
 * should. A check that only ever passes is worse than no check: it certifies nothing.
 *
 * Run as a subprocess, the way `check-secrets` is tested, because the script's whole job is its
 * exit code and its output.
 */

const backendRoot = path.resolve(__dirname, '..');

function collationLine(output: string): string | undefined {
  return output.split(/\r?\n/).find((line) => line.includes('case-sensitive columns are collated'));
}

function runPreflight(env: NodeJS.ProcessEnv): { status: number; output: string } {
  try {
    const output = execFileSync('npx', ['tsx', 'scripts/preflight.ts'], {
      cwd: backendRoot,
      env: { ...process.env, ...env },
      encoding: 'utf8',
      shell: true,
    });

    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? 1,
      output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`,
    };
  }
}

describe('npm run preflight', () => {
  it('examines a non-zero number of keys and reports every check', () => {
    const { output } = runPreflight({});

    // G1: a preflight that examined nothing would print an empty list and could still "pass".
    const keyCount = /\.env\.example was readable\s+—\s+(\d+) keys/.exec(output);
    expect(keyCount, 'the preflight did not report how many keys it read').not.toBeNull();
    expect(Number(keyCount![1])).toBeGreaterThan(60);

    expect(output).toContain('node ');
    expect(output).toContain('selected drivers');
    expect(output).toMatch(/\d+ checks? (passed|FAILED)/);
  }, 120_000);

  it('fails, and says why, when the database is unreachable', () => {
    const { status, output } = runPreflight({
      DATABASE_URL: 'mysql://someuser:somepass@127.0.0.1:59999/clearwood_db',
    });

    expect(status).not.toBe(0);
    expect(output).toContain('FAIL');
    expect(output).toContain('127.0.0.1:59999');
  }, 120_000);

  it('never prints a value, only key names', () => {
    const { output } = runPreflight({
      DATABASE_URL: 'mysql://someuser:hunter2@127.0.0.1:59999/clearwood_db',
    });

    expect(output).not.toContain('hunter2');
    expect(output).not.toContain('someuser');
    expect(output).not.toContain('mysql://');
  }, 120_000);
});

/**
 * AUDIT A-057. The check compared a bare count with a hard-coded 45, so a correctly migrated
 * database (46 since ImportJob.fileChecksum) failed it, and a database that had lost one
 * registered column's collation passed it. It now compares the register's exact columns.
 */
describe('the preflight collation check', () => {
  it('passes a correctly migrated database with every registered column byte-compared', () => {
    const line = collationLine(runPreflight({}).output);

    expect(line, 'the preflight did not reach the collation check').toBeDefined();
    expect(line).toMatch(/^PASS/);
    expect(line).toContain(`${CASE_SENSITIVE_COLUMNS.length} columns`);
  }, 120_000);

  it('fails, naming the column, when a registered column is no longer byte-compared', async () => {
    const [column] = await prisma.$queryRaw<{ type: string; nullable: string }[]>`
      SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable
        FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'ImportJob' AND column_name = 'fileChecksum'`;

    expect(column, 'ImportJob.fileChecksum is no longer in the schema').toBeDefined();

    const retype = (collation: string): Promise<number> =>
      prisma.$executeRawUnsafe(
        `ALTER TABLE \`ImportJob\` MODIFY \`fileChecksum\` ${column!.type} COLLATE ${collation} ${
          column!.nullable === 'YES' ? 'NULL' : 'NOT NULL'
        }`,
      );

    // DDL on this file's own harness database (tests/setup.ts), never a shared one (D49). One
    // column fewer is 45 binary columns: exactly what the old count wanted to see.
    await retype('utf8mb4_unicode_ci');

    try {
      const line = collationLine(runPreflight({}).output);

      expect(line, 'the preflight did not reach the collation check').toBeDefined();
      expect(line).toMatch(/^FAIL/);
      expect(line).toContain('ImportJob.fileChecksum');
    } finally {
      await retype(CASE_SENSITIVE_COLLATION);
    }
  }, 120_000);
});
