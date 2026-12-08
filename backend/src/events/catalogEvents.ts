import { outbox } from './outbox';

/**
 * What is left of the in-process catalog event bus (A-129).
 *
 * The bus ran its listeners after the commit, fire-and-forget: a crash, a deploy or one failing
 * listener lost the work for good. That work - search documents, cache drops, revalidation,
 * recounts, the ProductStat counters - is now an outbox row written in the business write's own
 * transaction (`outbox.ts`, `catalogOutbox.ts`) and delivered under a lease with retries
 * (`outboxDelivery.ts`); the topics and their handlers are `outboxTopics.ts`. In-process, only the
 * "deliver now" hint after a commit remains, and nothing depends on it: the worker's
 * `outbox-drain` job delivers whatever it misses.
 */
export const catalogEvents = {
  /**
   * Resolves once the outbox deliveries this process started have finished, those a request
   * hands over after its response included (read-your-writes for a test after a write). Never
   * await it inside a request: that request's own hand-off waits for its response.
   */
  settled(): Promise<void> {
    return outbox.settled();
  },
};
