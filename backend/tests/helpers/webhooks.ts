import { webhookService, type WebhookResult } from '../../src/modules/orders/webhook.service';

/**
 * A-033 - the webhook route only stores an event; the clearwood-worker's `webhook-processing` job
 * processes it. This is that step, run now: every stored Razorpay event that is due is processed,
 * and each one's outcome is returned by its row id. Events not due (a FAILED one waiting for its
 * next attempt, one another processor holds) are left as the worker would leave them.
 */
export async function processWebhooks(): Promise<Map<string, WebhookResult>> {
  const outcomes = new Map<string, WebhookResult>();
  for (let round = 0; round < 10; round += 1) {
    const run = await webhookService.processDue({ limit: 100 });
    for (const result of run.results) if (result.eventId) outcomes.set(result.eventId, result);
    if (run.checked < 100) break;
  }
  return outcomes;
}
