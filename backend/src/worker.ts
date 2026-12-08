import { logEnvironmentAtBoot } from './config/bootReport';
import { activeDrivers } from './config/env';
import { logger } from './config/logger';
import { disconnectPrisma } from './config/prisma';
import { closeDrivers } from './container';
import { outbox } from './events/outbox';
import { startOutboxDelivery } from './events/outboxDelivery';
import { scheduledJobs } from './jobs/definitions';
import { JobRunner } from './jobs/jobRunner';
import { listingReconciler } from './modules/storefront/listingReconciler.service';

/**
 * clearwood-worker (A-028, SYSTEM_DESIGN §1): the one process that runs scheduled work. PM2 runs
 * it as a single fork (infra/ecosystem.config.cjs) with the API's flags and a pool of 4; the API's
 * web workers run no timers. Every job is leased on its MaintenanceTask row, so a second worker
 * (or a development API hosting the runner) can never run one at the same time - it only wastes
 * an offer. It serves no HTTP. What its jobs' writes announce (A-129) it delivers itself, at once.
 */

startOutboxDelivery();
const jobs = scheduledJobs();
// Nothing else keeps this process alive, so its timers must.
const runner = new JobRunner(jobs, { unrefTimers: false });
runner.start();

logger.info(
  { owner: runner.owner, jobs: jobs.map((job) => job.code), drivers: activeDrivers },
  'clearwood-worker started',
);
logEnvironmentAtBoot('clearwood-worker');

let shuttingDown = false;

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info({ signal }, 'clearwood-worker shutting down');

  // A run cut short here is safe: every step is predicated, and its lease simply expires.
  const forceExit = setTimeout(() => {
    logger.error('clearwood-worker shutdown timed out — forcing exit');
    process.exit(1);
  }, 30_000);
  forceExit.unref();

  try {
    await runner.stop();
    // An outbox row a delivery is still holding is safe either way: its lease expires.
    await outbox.settled();
    await listingReconciler.idle();
    await closeDrivers();
    await disconnectPrisma();
    logger.info('clearwood-worker shutdown complete');
  } catch (error) {
    logger.error({ err: error }, 'error during clearwood-worker shutdown');
    exitCode = 1;
  }

  clearTimeout(forceExit);
  process.exit(exitCode);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection in clearwood-worker');
  void shutdown('unhandledRejection', 1);
});

process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'uncaught exception in clearwood-worker');
  void shutdown('uncaughtException', 1);
});
