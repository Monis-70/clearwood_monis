import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { JOB_CODES } from '../src/jobs/codes';

/**
 * The two process entry points - `src/server.ts` (the API) and `src/worker.ts` (clearwood-worker,
 * A-028) - listen, trap signals and exit, so they only ever run as processes and in-process
 * coverage cannot reach them (vitest.config.mts leaves them out of the gate). These start each one
 * for real, on this file's own database, and read what it says.
 */

const backendRoot = path.resolve(__dirname, '..');
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

const running: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of running.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === 'object' && address
          ? resolve(address.port)
          : reject(new Error('no free port')),
      );
    });
  });
}

/**
 * Starts an entry point in one Node process (so stopping it leaves nothing behind) with the
 * development logger, and resolves once its output matches every `ready` pattern.
 */
async function start(
  entry: string,
  overrides: Record<string, string>,
  ready: RegExp[],
): Promise<{ output: () => string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: backendRoot,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      CACHE_DRIVER: 'memory',
      STOREFRONT_REVALIDATE_URL: '',
      ...overrides,
    },
    stdio: 'pipe',
  });
  running.push(child);

  let text = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${entry} did not start in time:\n${text}`)),
      90_000,
    );
    const read = (chunk: Buffer) => {
      text += chunk.toString('utf8').replace(ANSI, '');
      if (ready.every((pattern) => pattern.test(text))) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${entry} exited (${code}) before it was ready:\n${text}`));
    });
  });

  return { output: () => text };
}

/** The pretty record a message starts, up to the next record. */
function record(output: string, message: string): string {
  const from = output.indexOf(message);
  const next = output.indexOf('\n[', from);
  return output.slice(from, next === -1 ? undefined : next);
}

describe('the process entry points (A-028)', () => {
  it('starts clearwood-worker offering every scheduled job', async () => {
    const { output } = await start('src/worker.ts', {}, [/clearwood-worker started/]);

    const started = record(output(), 'clearwood-worker started');
    for (const code of Object.values(JOB_CODES)) expect(started).toContain(`"${code}"`);
  }, 120_000);

  it('starts the API with no job runner of its own: scheduled work is the worker’s', async () => {
    const port = await freePort();
    const { output } = await start('src/server.ts', { API_PORT: String(port) }, [
      new RegExp(`API listening on http://127\\.0\\.0\\.1:${port}`),
    ]);

    // The runner would have said so before the API listened (it is set up as server.ts loads).
    expect(output()).not.toContain('job runner hosted in the API process');

    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ success: true });
  }, 120_000);

  it('lets a development API host the job runner when JOBS_IN_PROCESS=true', async () => {
    const port = await freePort();
    const { output } = await start(
      'src/server.ts',
      { API_PORT: String(port), JOBS_IN_PROCESS: 'true' },
      [new RegExp(`API listening on http://127\\.0\\.0\\.1:${port}`)],
    );

    expect(output()).toContain('job runner hosted in the API process');
  }, 120_000);
});
