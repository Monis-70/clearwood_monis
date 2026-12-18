import type { Response } from 'express';

import { csvRow } from './csv';

/** So Excel reads the file as UTF-8. */
const BOM = '\uFEFF';

export interface CsvDownload {
  filename: string;
  header: readonly string[];
  /** The rows, one batch at a time; the first batch is read before anything is sent. */
  batches: AsyncIterable<unknown[][]>;
}

/** The client went away mid-download: nothing is left to send it. */
class DownloadClosed extends Error {
  constructor() {
    super('The client closed the download before it was complete');
  }
}

/** One chunk out, waiting while the socket's buffer is full so an export never piles up in memory. */
function send(res: Response, chunk: string): Promise<void> {
  if (res.destroyed) return Promise.reject(new DownloadClosed());
  if (res.write(chunk)) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const onDrain = (): void => {
      res.off('close', onClose);
      resolve();
    };
    const onClose = (): void => {
      res.off('drain', onDrain);
      reject(new DownloadClosed());
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
  });
}

/**
 * A-150 - a CSV download answers a clean 200 only when it is whole. The first batch is read before
 * the status and headers go out, so a failure there is an ordinary error answer from the error
 * middleware: 503 with Retry-After when the database is unavailable, 500 otherwise. A failure after
 * the first bytes destroys the connection, so the client sees a download that did not finish -
 * never a short file that looks whole - and the error goes on to the error middleware to be logged.
 * Answers how many rows were written.
 */
export async function sendCsv(res: Response, download: CsvDownload): Promise<number> {
  const batches = download.batches[Symbol.asyncIterator]();
  let batch = await batches.next();

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${download.filename}"`);
  res.setHeader('Cache-Control', 'no-store');

  let written = 0;
  try {
    await send(res, BOM + csvRow([...download.header]));
    while (!batch.done) {
      if (batch.value.length > 0) await send(res, batch.value.map(csvRow).join(''));
      written += batch.value.length;
      batch = await batches.next();
    }
  } catch (error) {
    res.destroy();
    await batches.return?.();
    throw error;
  }

  res.end();
  return written;
}

/**
 * The rows of a table read a batch at a time, in a fixed order, by the id of the last row read
 * (never an offset, which slows with every page), until `limit` rows or the end of the table.
 */
export async function* inBatches<T extends { id: string }>(
  read: (after: string | null, take: number) => Promise<T[]>,
  batchSize: number,
  limit = Number.POSITIVE_INFINITY,
): AsyncGenerator<T[]> {
  let after: string | null = null;
  let left = limit;

  while (left > 0) {
    const take = Math.min(batchSize, left);
    const rows = await read(after, take);
    if (rows.length > 0) yield rows;
    if (rows.length < take) return;
    left -= rows.length;
    after = rows[rows.length - 1]!.id;
  }
}

/** Each batch of rows as the CSV cells it writes (a batch may look up what its rows name). */
export async function* asCells<T>(
  batches: AsyncIterable<T[]>,
  cells: (rows: T[]) => unknown[][] | Promise<unknown[][]>,
): AsyncGenerator<unknown[][]> {
  for await (const rows of batches) yield await cells(rows);
}
