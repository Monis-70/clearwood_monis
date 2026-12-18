import { Prisma } from '@prisma/client';

/** True when `error` is a unique violation on an index whose name contains `indexFragment`. */
export function isUniqueViolation(error: unknown, indexFragment: string): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const target = error.meta?.target;
  const names = Array.isArray(target) ? target.join(',') : String(target ?? '');
  return names.includes(indexFragment);
}

/**
 * True when MySQL chose `error`'s transaction as a deadlock's victim: it was rolled back whole. A
 * Prisma query says so as P2034; a raw query (`$queryRaw`) as P2010 with MySQL's 1213 (A-338).
 */
export function isWriteConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return error.code === 'P2034' || (error.code === 'P2010' && String(error.meta?.code) === '1213');
}

/**
 * A-338 (A-294's rule) - runs `transaction` again, once, when MySQL chose it as a deadlock's
 * victim. The victim was rolled back whole, so nothing of its first run stands and running it
 * again is the same request; the second run meets what the other one committed.
 */
export async function retryOnceOnWriteConflict<T>(transaction: () => Promise<T>): Promise<T> {
  try {
    return await transaction();
  } catch (error) {
    if (!isWriteConflict(error)) throw error;
    return transaction();
  }
}
