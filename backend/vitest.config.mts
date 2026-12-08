import path from 'node:path';

import { coverageConfigDefaults, defineConfig } from 'vitest/config';

const backendDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@shared\/(.*)$/,
        replacement: `${path.resolve(backendDir, '..', 'shared', 'src')}/$1`,
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globalSetup: ['./tests/global-setup.ts'],
    setupFiles: ['./tests/setup.ts'],
    // DATABASE_URL is deliberately ABSENT: `tests/global-setup.ts` seeds a TEMPLATE once and
    // `tests/setup.ts` replays it into a database per test file, setting DATABASE_URL before
    // Prisma is imported. Pinning it here would override that and put every worker on one schema.
    env: {
      NODE_ENV: 'test',
      // A-022: the suite proves the OTP flows by reading the echoed code.
      OTP_DEV_CODE_ENABLED: 'true',
      DATABASE_PROVIDER: 'mysql',
      CACHE_DRIVER: 'memory',
      STORAGE_DRIVER: 'local',
      MAIL_DRIVER: 'log',
      PAYMENT_DRIVER: 'mock',
      SEED_DEMO: 'true',
      LOG_LEVEL: 'silent',
    },
    // Each test file has its OWN database, so there is no shared writer to serialise behind.
    fileParallelism: true,
    // Eight workers x 15 pooled connections is 120 against max_connections=200, leaving room for
    // the admin connection each file opens to create and load its database.
    minWorkers: 1,
    maxWorkers: 8,
    hookTimeout: 180_000,
    testTimeout: 30_000,
    // Off unless `--coverage` is passed (`npm run test:coverage`, `stack.ps1 backend-test --coverage`).
    // The quality gate reads coverage-summary.json: at least 85 % of lines in every touched module.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // The two process entry points listen, trap signals and exit, so they only run as processes
      // and in-process coverage cannot reach them: tests/process-entry.test.ts starts each for real.
      // What they wire (createApp, JobRunner, the jobs) is measured where it lives.
      exclude: [...coverageConfigDefaults.exclude, 'src/server.ts', 'src/worker.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
      reportsDirectory: './coverage',
    },
  },
});
