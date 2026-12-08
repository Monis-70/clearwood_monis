import { logger } from '../../config/logger';
import {
  pageRepository,
  pageRevisionRepository,
  type LivePageRecord,
} from '../../repositories/page.repository';

import { livePage, parseSnapshot, type PageSnapshot, type RenderablePage } from './pageSnapshot';

/**
 * D3 (A-052) - reading what customers are shown: a live page as its revision froze it.
 *
 * The render, the SEO meta and the search documents read through here, never the rows. Its own
 * module, importing repositories only, because the search indexer is loaded with the service
 * container and must not pull the CMS cache in with it (an import cycle).
 */
export const pageLive = {
  /**
   * The live page as its revision froze it. Null when the revision cannot be read, which is
   * logged at error: a live page with no readable revision is an outage of that page.
   */
  async pageOf(row: LivePageRecord): Promise<RenderablePage | null> {
    if (!row.publishedRevisionId) return null;
    const revision = await pageRevisionRepository.findById(row.publishedRevisionId);
    const snapshot = revision ? parseSnapshot(revision.snapshotJson) : null;
    if (!revision || !snapshot) {
      logger.error(
        { pageId: row.id, revisionId: row.publishedRevisionId },
        'cms: a live page revision is missing or unreadable',
      );
      return null;
    }
    return livePage(row, revision, snapshot);
  },

  /** Every live page and what its revision shows, in two queries (the search documents). */
  async snapshots(now: Date): Promise<{ id: string; viewCount: number; snapshot: PageSnapshot }[]> {
    const rows = await pageRepository.listLive(now);
    const revisions = await pageRevisionRepository.findByIds(
      rows.map((row) => row.publishedRevisionId).filter((id): id is string => id !== null),
    );
    const byId = new Map(revisions.map((revision) => [revision.id, revision]));

    return rows.flatMap((row) => {
      const revision = row.publishedRevisionId ? byId.get(row.publishedRevisionId) : undefined;
      const snapshot = revision ? parseSnapshot(revision.snapshotJson) : null;
      return snapshot ? [{ id: row.id, viewCount: row.viewCount, snapshot }] : [];
    });
  },
};
