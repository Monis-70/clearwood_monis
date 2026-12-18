import { Prisma } from '@prisma/client';

/**
 * A-128 (S3) - an update with no version to guard it reads the record it is about to change under
 * a row lock, in its own transaction, so the `changes` its audit row records are exactly what it
 * replaced: a write racing it waits for the commit instead of changing the row in between.
 *
 * The table names are this fixed list, never input: the one identifier the SQL is built from.
 */
const LOCKABLE_TABLES = [
  'AttributeGroup',
  'Media',
  'Role',
  'SplitAccount',
  'SplitRule',
  'TaxClass',
  'TierPrice',
  'WebhookEvent',
] as const;

export type LockableTable = (typeof LOCKABLE_TABLES)[number];

export const rowLockRepository = {
  /** Holds the row to the end of `tx`; false when there is no such row. */
  async lock(tx: Prisma.TransactionClient, table: LockableTable, id: string): Promise<boolean> {
    if (!(LOCKABLE_TABLES as readonly string[]).includes(table)) {
      throw new Error(`${table} is not a lockable table`);
    }
    const rows = await tx.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT id FROM ${Prisma.raw(`\`${table}\``)} WHERE id = ${id} FOR UPDATE`,
    );
    return rows.length > 0;
  },
};
