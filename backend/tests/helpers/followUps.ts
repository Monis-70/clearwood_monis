import { orderFollowUpService } from '../../src/modules/orders/orderFollowUp.service';

/**
 * A-029 - what follows a confirmation (holds, Route transfers, the confirmation email) runs in the
 * clearwood-worker's `order-follow-up` job. This is that step, run now, for every order whose steps
 * are due; steps waiting for a retry are left as the worker would leave them.
 */
export async function processFollowUps(): Promise<void> {
  for (let round = 0; round < 10; round += 1) {
    const run = await orderFollowUpService.runDue({ limit: 100 });
    if (run.checked < 100) return;
  }
}
