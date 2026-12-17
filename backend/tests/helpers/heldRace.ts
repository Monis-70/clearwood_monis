import { prisma } from '../../src/config/prisma';

/**
 * Races decided by the code, never by a timer (PROJECT_CONTEXT §34), as
 * `cms-search-and-tree.test.ts` holds them: one write is held part-way (a spy on a call it makes
 * after the reads it decides from) while the other runs, and is let go only once the other has
 * ended or MySQL shows it waiting for a row lock.
 */

export interface Held {
  reach(): void;
  reached: Promise<void>;
  release(): void;
  released: Promise<void>;
}

/** A write held part-way: `reached` once it got there, and it waits until `release()`. */
export function hold(): Held {
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  return { reach, reached, release, released };
}

/**
 * Row-lock waits on this file's database right now. Read live from performance_schema:
 * information_schema.INNODB_TRX is a cache that refreshes only after 100 ms without a reader.
 */
export async function lockWaits(): Promise<number> {
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w
    JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
    WHERE l.OBJECT_SCHEMA = DATABASE()`;
  return Number(rows[0]?.n ?? 0);
}

/**
 * Lets the held write go once every racing call has ended or waits for a lock - and always, even
 * when that is not seen in time, so a held transaction never outlives the test. Any lock wait
 * counts: settle the deliveries of earlier writes (`catalogEvents.settled()`) before the held
 * write starts, or one of them waiting on it lets it go before the racing call has run.
 */
export async function raceAgainst(held: Pick<Held, 'release'>, racing: Promise<unknown>[]) {
  let ended = 0;
  for (const pending of racing) {
    void pending.then(
      () => (ended += 1),
      () => (ended += 1),
    );
  }
  try {
    for (const stop = Date.now() + 5_000; ended + (await lockWaits()) < racing.length;) {
      if (Date.now() > stop)
        throw new Error('the racing calls neither ended nor waited for a lock');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    held.release();
  }
}
