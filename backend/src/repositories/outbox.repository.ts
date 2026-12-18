import { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma';

import { cappedRows } from './helpers';

/**
 * R1 - `OutboxEvent`, the transactional outbox (A-129; `events/outbox.ts` writes it,
 * `events/outboxDelivery.ts` delivers it).
 *
 * Every transition of a row is ONE conditional UPDATE. A claim takes due, unleased rows for a
 * token unique to that claim round; an acknowledgement (DONE), a retry or a DEAD settles the row
 * only while that same token still holds it and it is still PENDING. A claim that lost its lease
 * (it expired, another claim took the row) therefore changes nothing, and of two deliverers that
 * raced for a row only the one that claimed it can settle it (PROJECT_CONTEXT §37). Times come
 * from the caller, the application clock.
 */

export interface OutboxInsert {
  id: string;
  topic: string;
  aggregateType: string;
  aggregateId: string;
  payloadJson: string;
  dedupeKey: string;
  /** Only the worker's drain claims it (S7). */
  workerOnly: boolean;
  /** The application clock, like every time a claim compares (never the database's own). */
  nextAttemptAt: Date;
}

export interface ClaimedOutboxEvent {
  id: string;
  topic: string;
  aggregateType: string;
  aggregateId: string;
  payloadJson: string;
  attempts: number;
}

export interface OutboxClaim {
  token: string;
  now: Date;
  leaseUntil: Date;
  limit: number;
  /** The topics this deliverer handles: the fast path leaves worker-only ones, and a release
   * that does not know a topic yet (a deploy in progress) leaves it to one that does. */
  topics: string[];
  /** False (the API's fast path): rows written worker-only are left to the worker. */
  includeWorkerOnly: boolean;
  /** Only these rows (the fast path: what one request wrote). */
  ids?: string[];
}

export const outboxRepository = {
  /**
   * Writes the rows in the caller's transaction. A row whose dedupe key exists already is skipped,
   * never an error (INSERT IGNORE: the caller bounds every other column, see `outbox.enqueue`).
   * Returns how many were written.
   */
  async insert(tx: Prisma.TransactionClient, rows: OutboxInsert[]): Promise<number> {
    if (rows.length === 0) return 0;
    const { count } = await tx.outboxEvent.createMany({ data: rows, skipDuplicates: true });
    return count;
  },

  /** Which of these ids exist: what an insert that skipped a duplicate actually wrote. */
  async existingIds(tx: Prisma.TransactionClient, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await tx.outboxEvent.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  },

  /**
   * Claims due rows for `token`: PENDING, due, and not under a live lease. One predicated UPDATE,
   * so two claimers can never both take a row; each claim counts an attempt before the handler
   * runs. Returns how many rows the token now holds.
   *
   * READ COMMITTED: the UPDATE judges a row another transaction holds by its last committed
   * version (a row a transactional delivery is acknowledging is still under its lease there, so it
   * is passed over rather than waited for), and it takes no gap locks - so a claim never holds up
   * the business writes that enqueue rows, nor a handler that enqueues a follow-up (a lock cycle
   * MySQL would break by failing one of them).
   */
  async claim(claim: OutboxClaim): Promise<number> {
    if (claim.topics.length === 0 || (claim.ids && claim.ids.length === 0)) return 0;
    const onlyIds = claim.ids ? Prisma.sql`AND id IN (${Prisma.join(claim.ids)})` : Prisma.empty;
    const notWorkerOnly = claim.includeWorkerOnly
      ? Prisma.empty
      : Prisma.sql`AND workerOnly = FALSE`;

    const [taken] = await prisma.$transaction(
      [
        prisma.$executeRaw`
          UPDATE OutboxEvent
          SET leaseOwner = ${claim.token}, leaseExpiresAt = ${claim.leaseUntil},
            attempts = attempts + 1, updatedAt = ${claim.now}
          WHERE status = 'PENDING' AND nextAttemptAt <= ${claim.now}
            AND (leaseExpiresAt IS NULL OR leaseExpiresAt < ${claim.now})
            AND topic IN (${Prisma.join(claim.topics)}) ${notWorkerOnly} ${onlyIds}
          ORDER BY nextAttemptAt
          LIMIT ${claim.limit}`,
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
    return taken;
  },

  /** The rows a claim holds, oldest due first. */
  claimed(token: string): Promise<ClaimedOutboxEvent[]> {
    return prisma.outboxEvent.findMany({
      where: { leaseOwner: token, status: 'PENDING' },
      orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        topic: true,
        aggregateType: true,
        aggregateId: true,
        payloadJson: true,
        attempts: true,
      },
    });
  },

  /**
   * The fenced acknowledgement: DONE only while `token` holds the row and it is still PENDING.
   * False means the lease was lost (another claim took the row, or settled it).
   */
  async markDone(
    id: string,
    token: string,
    now: Date,
    client: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await client.outboxEvent.updateMany({
      where: { id, leaseOwner: token, status: 'PENDING' },
      data: {
        status: 'DONE',
        deliveredAt: now,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: null,
      },
    });
    return count === 1;
  },

  /** A failed attempt, fenced like `markDone`: due again at `nextAttemptAt`, or DEAD. */
  async markFailed(
    id: string,
    token: string,
    outcome: { dead: boolean; nextAttemptAt: Date; error: string },
  ): Promise<boolean> {
    const { count } = await prisma.outboxEvent.updateMany({
      where: { id, leaseOwner: token, status: 'PENDING' },
      data: {
        status: outcome.dead ? 'DEAD' : 'PENDING',
        nextAttemptAt: outcome.nextAttemptAt,
        lastError: outcome.error.slice(0, 1000),
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });
    return count === 1;
  },

  /**
   * Gives back rows a claim took but never ran (its time ran out): free at once, and the attempt
   * the claim counted is not charged to them.
   */
  async release(ids: string[], token: string): Promise<number> {
    if (ids.length === 0) return 0;
    const { count } = await prisma.outboxEvent.updateMany({
      where: { id: { in: ids }, leaseOwner: token, status: 'PENDING' },
      data: { leaseOwner: null, leaseExpiresAt: null, attempts: { decrement: 1 } },
    });
    return count;
  },

  /**
   * The newest DEAD rows, for the attention queue. A DEAD row's `nextAttemptAt` is when its last
   * attempt failed, so the claim's (status, nextAttemptAt) index serves this read as well. Beside
   * them, how many there are in all (A-318's class).
   */
  dead(limit: number) {
    const where: Prisma.OutboxEventWhereInput = { status: 'DEAD' };
    return cappedRows(
      prisma.outboxEvent.findMany({
        where,
        orderBy: [{ nextAttemptAt: 'desc' }, { id: 'desc' }],
        take: limit,
        select: {
          id: true,
          topic: true,
          aggregateType: true,
          aggregateId: true,
          attempts: true,
          lastError: true,
          nextAttemptAt: true,
        },
      }),
      prisma.outboxEvent.count({ where }),
    );
  },
};
