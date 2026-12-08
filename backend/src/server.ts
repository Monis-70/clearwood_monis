import type { Server } from 'node:http';

import { createApp } from './app';
import { logEnvironmentAtBoot } from './config/bootReport';
import { activeDrivers, env, isProduction, jobsInProcess } from './config/env';
import { logger } from './config/logger';
import { disconnectPrisma } from './config/prisma';
import { closeDrivers } from './container';
import { outbox } from './events/outbox';
import { scheduledJobs } from './jobs/definitions';
import { JobRunner } from './jobs/jobRunner';
import { listingReconciler } from './modules/storefront/listingReconciler.service';

const app = createApp();

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const displayHost = env.HOST.includes(':') ? `[${env.HOST}]` : env.HOST;

// The host is passed explicitly: without it Node listens on every interface, whatever HOST says.
const server: Server = app.listen(env.API_PORT, env.HOST, () => {
  logger.info(
    {
      host: env.HOST,
      port: env.API_PORT,
      prefix: env.API_PREFIX,
      drivers: activeDrivers,
      docs: `http://${displayHost}:${env.API_PORT}/docs`,
    },
    `${env.APP_NAME} API listening on http://${displayHost}:${env.API_PORT}`,
  );
  logEnvironmentAtBoot('clearwood-api');

  if (isProduction && !LOOPBACK.has(env.HOST)) {
    logger.warn(
      { host: env.HOST },
      'the API is bound to a non-loopback address — make sure a TLS reverse proxy is the only thing that can reach it',
    );
  }
});

/*
 * A-028 - web workers run no timers: scheduled work (the listing reconciler included) runs in the
 * clearwood-worker (`npm run worker`), each job under its MySQL lease. Only in development may the
 * API host the job runner itself (JOBS_IN_PROCESS=true; production refuses it).
 */
const inProcessJobs = jobsInProcess ? new JobRunner(scheduledJobs()) : null;
inProcessJobs?.start();
if (inProcessJobs) {
  logger.info({ owner: inProcessJobs.owner }, 'job runner hosted in the API process (development)');
}

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    logger.fatal(
      { host: env.HOST, port: env.API_PORT },
      `Port ${env.API_PORT} is already in use — it is reserved for the ClearWood API.`,
    );
  } else {
    logger.fatal({ err: error }, 'server failed to start');
  }
  process.exit(1);
});

let shuttingDown = false;

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info({ signal }, 'shutting down');

  const forceExit = setTimeout(() => {
    logger.error('graceful shutdown timed out — forcing exit');
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  try {
    await inProcessJobs?.stop();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    // A-129: what the last requests wrote is handed over after their responses; a row a delivery
    // still holds when the deadline passes is safe (its lease expires and the worker drains it).
    await outbox.settled();
    await listingReconciler.idle();
    await closeDrivers();
    await disconnectPrisma();
    logger.info('shutdown complete');
  } catch (error) {
    logger.error({ err: error }, 'error during shutdown');
    exitCode = 1;
  }

  clearTimeout(forceExit);
  process.exit(exitCode);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection');
  void shutdown('unhandledRejection', 1);
});

process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'uncaught exception');
  void shutdown('uncaughtException', 1);
});

export { app, server };
