// Runs ONE leased run of a scheduled job and exits (A-028): the cron alternative to the
// clearwood-worker, documented in infra/README.md.
//
//   npm run job -- payment-reconciliation          -> runs it if it is due, prints the outcome
//   npm run job -- payment-reconciliation --force  -> runs it now (never beside a live lease)
//
// It takes the job's MySQL lease like the worker does, so running it while the worker runs - or
// twice at once - does the work once.
import { disconnectPrisma } from '../src/config/prisma';
import { closeDrivers } from '../src/container';
import { outbox } from '../src/events/outbox';
import { startOutboxDelivery } from '../src/events/outboxDelivery';
import { scheduledJobs } from '../src/jobs/definitions';
import { runJob } from '../src/jobs/jobRunner';

async function main(): Promise<void> {
  const [code, ...flags] = process.argv.slice(2);
  const jobs = scheduledJobs();
  const job = jobs.find((entry) => entry.code === code);
  if (!job) {
    console.error(
      `[job] unknown job "${code ?? ''}"; one of: ${jobs.map((entry) => entry.code).join(', ')}`,
    );
    process.exitCode = 2;
    return;
  }

  // A-129: what the job's writes announce is delivered here too, before the process exits.
  startOutboxDelivery();
  const run = await runJob(job, { force: flags.includes('--force') });
  await outbox.settled();
  console.log(
    JSON.stringify({ job: job.code, ran: run.ran, durationMs: run.durationMs, result: run.result }),
  );
}

main()
  .catch((error: unknown) => {
    console.error(`[job] run failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDrivers();
    await disconnectPrisma();
  });
