import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

import type { Prisma } from '@prisma/client';

import { logger } from '../config/logger';
import { prisma } from '../config/prisma';
import { outboxRepository, type OutboxInsert } from '../repositories/outbox.repository';

import type { OutboxPayloads, OutboxTopic } from './outboxTopics';

/**
 * A-129 - the transactional outbox (SYSTEM_DESIGN §3, lead decision D4).
 *
 * The work that follows a business write - search documents, cache drops, storefront
 * revalidation, category recounts, the ProductStat counters - is an `OutboxEvent` row written in
 * the SAME transaction as the write (`enqueue`), so it commits if and only if the write does. A
 * crash, a deploy or a failing handler can delay it, never lose it: after the commit the rows are
 * handed to the delivery (`outboxDelivery.deliver`), the one path the API and the worker share.
 *
 *   - In a request, the API delivers what that request wrote once the response is sent (the fast
 *     path, `requestScope`), within OUTBOX_FAST_PATH_BUDGET_MS and leaving worker-only topics.
 *   - Outside a request (a job, a script, a test calling a service) it is delivered right after the
 *     commit, unawaited but tracked (`settled`).
 *   - Whatever neither delivers - a crash in between, a failure waiting for its retry, a
 *     worker-only topic, a process that delivers nothing (the seed) - the worker's `outbox-drain`
 *     job delivers.
 *
 * The hand-off after the commit is only a "drain now" hint: nothing depends on it.
 */

declare const OUTBOX_TX: unique symbol;

/** A transaction opened by `runInTransaction`: the only kind `outbox.enqueue` writes to. */
export type OutboxTx = Prisma.TransactionClient & { readonly [OUTBOX_TX]: true };

export interface OutboxEventInput<K extends OutboxTopic = OutboxTopic> {
  topic: K;
  /** The record the write was about ('Product', 'Order' ...) and its id. */
  aggregateType: string;
  aggregateId: string;
  payload: OutboxPayloads[K];
  /**
   * Unique: a second enqueue with the same key is skipped, never an error. Counters name their
   * source row; omitted, the key is unique to this call.
   */
  dedupeKey?: string;
  /**
   * Only the worker delivers this row, never the API's fast path (S7): the write decided its work
   * may run long (a category move, a large subtree). A worker-only topic is the worker's anyway.
   */
  workerOnly?: boolean;
  /**
   * Not delivered before this instant (D3: a scheduled page goes live at its time). The row waits
   * PENDING until then; the worker's drain delivers it once it is due.
   */
  notBefore?: Date;
}

export interface RunInTransactionOptions {
  isolationLevel?: Prisma.TransactionIsolationLevel;
  maxWait?: number;
  timeout?: number;
  /**
   * False leaves the rows to the worker's drain, as a crash right after the commit would. For
   * callers that want no delivery in this process.
   */
  deliverAfterCommit?: boolean;
}

/** How the rows a commit wrote are delivered in this process. */
export interface DispatchOptions {
  ids: string[];
  /** The API's fast path leaves worker-only topics to the worker. */
  includeWorkerOnly: boolean;
  timeBudgetMs?: number;
}

type Deliverer = (options: DispatchOptions) => Promise<unknown>;

/** The column limits `enqueue` enforces before INSERT IGNORE could truncate anything. */
const LIMITS = { aggregateType: 40, aggregateId: 64, dedupeKey: 191, payloadBytes: 65_535 };

const scopes = new WeakMap<object, { ids: string[] }>();

interface RequestOutbox {
  ids: string[];
  finished: boolean;
  /** Resolves `settled()` once the request's rows were handed to the delivery. */
  release: (() => void) | null;
}

const requests = new AsyncLocalStorage<RequestOutbox>();

/**
 * Deliveries run here, in the context this module was loaded in: never inside the request that
 * wrote the rows, whose per-request memo (`requestScope`) could hold what the write replaced.
 */
const root = new AsyncResource('clearwood.outbox');

const inFlight = new Set<Promise<unknown>>();
let deliverer: Deliverer | null = null;
/**
 * Deliveries handed over outside a request run one after another, in commit order, so of two
 * writes to one product the later one's document is always built last (a request's own rows are
 * delivered in order by one delivery).
 */
let inOrder: Promise<unknown> = Promise.resolve();

let sequence = 0;

/**
 * A cuid-shaped id made here rather than by Prisma, so the rows an INSERT IGNORE skipped are known
 * without reading them back; time-ordered, because InnoDB clusters the table by its primary key.
 */
export function outboxId(): string {
  sequence = (sequence + 1) % 1_679_616;
  return `c${Date.now().toString(36).padStart(8, '0')}${sequence.toString(36).padStart(4, '0')}${randomBytes(6).toString('hex')}`;
}

function track(task: Promise<unknown>): void {
  const tracked = task
    .catch((error: unknown) => logger.warn({ err: error }, 'outbox delivery failed'))
    .finally(() => inFlight.delete(tracked));
  inFlight.add(tracked);
}

function dispatch(options: DispatchOptions, queued: boolean): void {
  const deliver = deliverer;
  if (!deliver || options.ids.length === 0) return;
  const run = () => root.runInAsyncScope(() => deliver(options));
  const task = queued ? inOrder.then(run) : run();
  if (queued) inOrder = task.catch(() => undefined);
  track(task);
}

function afterCommit(ids: string[]): void {
  const request = requests.getStore();
  if (request && !request.finished) {
    request.ids.push(...ids);
    if (!request.release) {
      track(
        new Promise<void>((resolve) => {
          request.release = resolve;
        }),
      );
    }
    return;
  }
  dispatch({ ids, includeWorkerOnly: true }, true);
}

/**
 * `prisma.$transaction` for a write that enqueues: the rows it enqueued are handed to the delivery
 * once it has committed (never when it rolled back).
 */
export async function runInTransaction<T>(
  fn: (tx: OutboxTx) => Promise<T>,
  options: RunInTransactionOptions = {},
): Promise<T> {
  const { deliverAfterCommit = true, ...transaction } = options;
  const scope = { ids: [] as string[] };

  const result = await prisma.$transaction(async (tx) => {
    scopes.set(tx, scope);
    return fn(tx as OutboxTx);
  }, transaction);

  if (deliverAfterCommit && scope.ids.length > 0) afterCommit(scope.ids);
  return result;
}

function assertWithin(label: string, value: string, limit: number): void {
  if (value.length > limit) {
    throw new Error(`outbox ${label} is ${value.length} characters; the column holds ${limit}`);
  }
}

export const outbox = {
  /**
   * Writes the events in the business write's transaction. A duplicate dedupe key is skipped.
   * Returns the ids written (what the delivery will be handed after the commit).
   */
  async enqueue(tx: OutboxTx, ...events: OutboxEventInput[]): Promise<string[]> {
    const scope = scopes.get(tx);
    if (!scope) {
      throw new Error('outbox.enqueue needs a transaction opened by runInTransaction');
    }

    const now = new Date();
    const rows: OutboxInsert[] = events.map((event) => {
      const id = outboxId();
      const payloadJson = JSON.stringify(event.payload);
      const dedupeKey = event.dedupeKey ?? `${event.topic}:${id}`;
      assertWithin('aggregateType', event.aggregateType, LIMITS.aggregateType);
      assertWithin('aggregateId', event.aggregateId, LIMITS.aggregateId);
      assertWithin('dedupeKey', dedupeKey, LIMITS.dedupeKey);
      if (Buffer.byteLength(payloadJson, 'utf8') > LIMITS.payloadBytes) {
        throw new Error(`outbox payload for ${event.topic} is larger than its column`);
      }
      return {
        id,
        topic: event.topic,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        payloadJson,
        dedupeKey,
        workerOnly: event.workerOnly ?? false,
        nextAttemptAt: event.notBefore && event.notBefore > now ? event.notBefore : now,
      };
    });

    const written = await outboxRepository.insert(tx, rows);
    const ids =
      written === rows.length
        ? rows.map((row) => row.id)
        : await outboxRepository.existingIds(
            tx,
            rows.map((row) => row.id),
          );
    scope.ids.push(...ids);
    return ids;
  },

  /** Registers this process's delivery (the API and the worker do; the seed does not). */
  setDeliverer(next: Deliverer | null): void {
    deliverer = next;
  },

  /**
   * The fast path: runs `next` with a per-request list of what the request's transactions wrote,
   * handed to the delivery once the response has been sent.
   */
  requestScope(response: NodeJS.EventEmitter, next: () => void, timeBudgetMs: number): void {
    const store: RequestOutbox = { ids: [], finished: false, release: null };
    const flush = (): void => {
      if (store.finished) return;
      store.finished = true;
      const ids = store.ids.splice(0);
      // A budget of 0: this process never delivers what its requests wrote; the worker does.
      if (timeBudgetMs > 0) dispatch({ ids, includeWorkerOnly: false, timeBudgetMs }, false);
      store.release?.();
    };
    response.once('finish', flush);
    response.once('close', flush);
    requests.run(store, next);
  },

  /**
   * Resolves once every delivery this process started has finished, and every request that wrote
   * rows has handed them over. Tests await it after a write; never await it inside a request.
   */
  async settled(): Promise<void> {
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
  },
};
