import type { ReconciliationReportDto } from '@shared/types/order';

import { reconciliationService } from '../modules/orders/reconciliation.service';

import { JOB_CODES } from './codes';
import type { JobDefinition } from './jobRunner';

/**
 * Unpaid orders past their hold, asked about at Razorpay first (A-015); transfers; ledger report.
 * The admin's click (`POST /admin/orders/reconcile`) and the job-form kind `orders.reconcile`
 * (A-191) run it under this same lease.
 *
 * A module of its own (re-exported by `definitions.ts`), so the job-form kinds can run it without
 * importing the job runner's schedule, which imports them.
 */
export const paymentReconciliationJob: JobDefinition<
  ReconciliationReportDto,
  { olderThanMinutes?: number }
> = {
  code: JOB_CODES.paymentReconciliation,
  description:
    'Asks Razorpay about unpaid orders past their hold and settles them; settles transfer legs and reversals; reports ledger anomalies.',
  intervalSeconds: 300,
  jitterSeconds: 30,
  leaseSeconds: 600,
  timeoutSeconds: 480,
  batchSize: 100,
  run: (context, input) =>
    reconciliationService.run({
      limit: context.batchSize,
      ...(input?.olderThanMinutes === undefined
        ? {}
        : { olderThanMinutes: input.olderThanMinutes }),
      keepAlive: context.keepAlive,
    }),
};
