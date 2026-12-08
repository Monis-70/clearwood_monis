import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';

import { env } from '../config/env';
import { logger } from '../config/logger';
import { outboxRepository, type ClaimedOutboxEvent } from '../repositories/outbox.repository';
import { jsonColumn } from '../utils/jsonColumn';

import { outbox, runInTransaction } from './outbox';
import { OUTBOX_TOPICS, deliverableTopics, type OutboxTopic } from './outboxTopics';

/**
 * A-129 - the one delivery path of the outbox, used by the API's fast path and by the worker's
 * `outbox-drain` job alike.
 *
 *   1. Claim: one predicated UPDATE takes due rows (PENDING, `nextAttemptAt` passed, no live lease;
 *      optionally only some ids, only the topics this deliverer handles) for a token unique to the
 *      claim round, counting an attempt; then the rows holding that token are read.
 *   2. Run each row's handler, isolated: one failure never fails the others.
 *   3. Settle each row with a FENCED write - only while that token still holds it and it is still
 *      PENDING: DONE; or, on failure, due again after an exponential back-off with jitter, or DEAD
 *      after OUTBOX_MAX_ATTEMPTS claims (logged at error; on the attention queue). A fenced write
 *      that matches nothing means the lease was lost: logged, and left to whoever holds the row.
 *
 * A transactional topic's handler runs inside the acknowledgement's transaction, so its writes
 * commit if and only if the row becomes DONE. Rows claimed but never run (the time budget or the
 * job's timeout ran out) are given back at once without charging the attempt.
 */

export interface DeliverOptions {
  /** Names the deliverer in each claim's token (a process, a job run, a test). */
  owner: string;
  /** At most this many rows in this call. */
  limit?: number;
  /** Stops claiming (and running) further rows once this much time has passed. */
  timeBudgetMs?: number;
  /** False: the API's fast path, which leaves worker-only topics and rows to the worker. */
  includeWorkerOnly: boolean;
  /** Only these rows (what one request or one transaction wrote). */
  ids?: string[];
  /** The application clock; tests move it. */
  now?: () => Date;
  /** The job's lease renewal between rows; a throw stops the run (its time is up). */
  keepAlive?: () => Promise<void>;
}

export interface DeliveryRun {
  claimed: number;
  delivered: number;
  retried: number;
  dead: number;
  leaseLost: number;
  released: number;
}

const DEFAULT_LIMIT = 100;
/** Rows per claim round: a run that stops early holds at most this many under its lease. */
const CLAIM_CHUNK = 20;

const payloadColumn = jsonColumn<unknown>(undefined, 'OutboxEvent.payloadJson');

class LeaseLostError extends Error {
  constructor(id: string) {
    super(`outbox event ${id} is no longer held by this claim`);
    this.name = 'LeaseLostError';
  }
}

/** Seconds before the next attempt: doubling from the base, capped, with "equal jitter". */
export function retryDelayMs(attempts: number, random: () => number = Math.random): number {
  const ceiling = Math.min(
    env.OUTBOX_RETRY_MAX_SECONDS,
    env.OUTBOX_RETRY_BASE_SECONDS * 2 ** Math.max(0, attempts - 1),
  );
  return Math.round((ceiling / 2 + (random() * ceiling) / 2) * 1_000);
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function runHandler(
  row: ClaimedOutboxEvent,
  token: string,
  now: () => Date,
): Promise<boolean> {
  const definition = OUTBOX_TOPICS[row.topic as OutboxTopic];
  const payload = payloadColumn.parseOrNull(row.payloadJson);
  if (payload === null) throw new Error('the payload could not be read');

  if (definition.transactional) {
    // READ COMMITTED: a handler reads what has committed when it reads (a recount counts every
    // write before it), and its locks are records, never gaps a business write would wait for.
    await runInTransaction(
      async (tx) => {
        // Fenced first: a claim that lost the row writes nothing, and the handler's writes commit
        // only together with this DONE.
        if (!(await outboxRepository.markDone(row.id, token, now(), tx))) {
          throw new LeaseLostError(row.id);
        }
        await definition.handle(payload as never, tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
    return true;
  }

  await definition.handle(payload as never);
  return outboxRepository.markDone(row.id, token, now());
}

async function settleFailure(
  row: ClaimedOutboxEvent,
  token: string,
  error: unknown,
  now: Date,
  run: DeliveryRun,
): Promise<void> {
  const dead = row.attempts >= env.OUTBOX_MAX_ATTEMPTS;
  const nextAttemptAt = dead ? now : new Date(now.getTime() + retryDelayMs(row.attempts));
  const context = {
    outboxId: row.id,
    topic: row.topic,
    aggregateType: row.aggregateType,
    aggregateId: row.aggregateId,
    attempts: row.attempts,
  };

  const settled = await outboxRepository
    .markFailed(row.id, token, { dead, nextAttemptAt, error: describe(error) })
    .catch((recordError: unknown) => {
      // The lease then expires on its own and the row is claimed again.
      logger.warn({ ...context, err: recordError }, 'could not record a failed outbox delivery');
      return null;
    });

  if (settled === false) {
    run.leaseLost += 1;
    logger.warn(context, 'outbox delivery failed after its lease was lost');
  } else if (settled && dead) {
    run.dead += 1;
    logger.error(
      { ...context, err: error },
      `outbox event is DEAD after ${row.attempts} attempts; it is on the attention queue`,
    );
  } else if (settled) {
    run.retried += 1;
    logger.warn({ ...context, err: error, nextAttemptAt }, 'outbox delivery failed; retrying');
  }
}

async function deliverOne(
  row: ClaimedOutboxEvent,
  token: string,
  now: () => Date,
  run: DeliveryRun,
): Promise<void> {
  try {
    if (await runHandler(row, token, now)) {
      run.delivered += 1;
    } else {
      run.leaseLost += 1;
      logger.warn(
        { outboxId: row.id, topic: row.topic },
        'outbox event delivered after its lease was lost; its holder settles it',
      );
    }
  } catch (error) {
    if (error instanceof LeaseLostError) {
      run.leaseLost += 1;
      logger.warn({ outboxId: row.id, topic: row.topic }, error.message);
      return;
    }
    await settleFailure(row, token, error, now(), run);
  }
}

/** Claims and delivers due rows; see the file comment. Never throws for one row's failure. */
export async function deliver(options: DeliverOptions): Promise<DeliveryRun> {
  const run: DeliveryRun = {
    claimed: 0,
    delivered: 0,
    retried: 0,
    dead: 0,
    leaseLost: 0,
    released: 0,
  };
  const now = options.now ?? (() => new Date());
  const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
  const started = Date.now();
  const outOfTime = (): boolean =>
    options.timeBudgetMs !== undefined && Date.now() - started >= options.timeBudgetMs;
  const topics = deliverableTopics(options.includeWorkerOnly);
  const ids = options.ids ? [...new Set(options.ids)] : undefined;
  if (ids?.length === 0) return run;

  let stopped = false;
  while (!stopped && run.claimed < limit && !outOfTime()) {
    // Bounded: the lease column holds 191 characters, whatever a host calls itself.
    const token = `${options.owner.slice(0, 170)}:${randomUUID().slice(0, 13)}`;
    const claimedAt = now();
    const chunk = Math.min(CLAIM_CHUNK, limit - run.claimed);
    const taken = await outboxRepository
      .claim({
        token,
        now: claimedAt,
        leaseUntil: new Date(claimedAt.getTime() + env.OUTBOX_LEASE_SECONDS * 1_000),
        limit: chunk,
        topics,
        includeWorkerOnly: options.includeWorkerOnly,
        ...(ids ? { ids } : {}),
      })
      .catch((error: unknown) => {
        // A deadlock with a concurrent claim, or the database is away: the next run retries.
        logger.warn({ err: error, owner: options.owner }, 'outbox claim failed');
        return 0;
      });
    if (taken === 0) break;

    const rows = await outboxRepository.claimed(token);
    run.claimed += rows.length;

    for (let index = 0; index < rows.length; index += 1) {
      let stop = outOfTime();
      if (!stop && options.keepAlive) {
        stop = await options.keepAlive().then(
          () => false,
          () => true,
        );
      }
      if (stop) {
        const rest = rows.slice(index).map((row) => row.id);
        run.released += await outboxRepository.release(rest, token).catch(() => 0);
        stopped = true;
        break;
      }
      await deliverOne(rows[index]!, token, now, run);
    }

    // Fewer than asked for: nothing more is due for this deliverer right now.
    if (taken < chunk) break;
  }

  return run;
}

/** The owner token prefix of this process's fast-path and after-commit deliveries. */
const PROCESS_DELIVERER = `outbox:${process.pid}:${randomUUID().slice(0, 8)}`;

/**
 * Makes this process deliver what its own commits wrote (`outbox.setDeliverer`): the API at
 * startup (`createApp`) and the worker. A process that never calls it leaves its rows to the
 * worker's drain.
 */
export function startOutboxDelivery(): void {
  outbox.setDeliverer((dispatch) =>
    deliver({
      owner: PROCESS_DELIVERER,
      ids: dispatch.ids,
      includeWorkerOnly: dispatch.includeWorkerOnly,
      limit: Math.max(dispatch.ids.length, 1),
      ...(dispatch.timeBudgetMs === undefined ? {} : { timeBudgetMs: dispatch.timeBudgetMs }),
    }),
  );
}
