import { logger } from '../../config/logger';
import {
  pageBlockRepository,
  pageRepository,
  pageRevisionRepository,
  type LivePageRecord,
  type PageWithBlocks,
} from '../../repositories/page.repository';
import { jsonColumn } from '../../utils/jsonColumn';

import {
  livePage,
  parseSnapshot,
  toSnapshot,
  type PageSnapshot,
  type RenderablePage,
} from './pageSnapshot';

const blockConfig = jsonColumn<Record<string, unknown>>(undefined, 'PageBlock.configJson');

/** The pages served from their rows so far, each warned about once per process (bounded). */
const warnedFromRows = new Set<string>();

/**
 * D3 - a live page the previous release left without a revision pointer (the deploy snapshot has
 * not reached it yet) is shown from its rows, exactly as that release showed it. Logged once per
 * page at warn: the worker's `cms-snapshot-live` job, the page's first write or
 * `npm run cms:snapshot-live` gives it its revision, after which it is served from that, unchanged.
 */
function fromRows(page: PageWithBlocks): PageSnapshot {
  if (!warnedFromRows.has(page.id)) {
    if (warnedFromRows.size >= 1_000) warnedFromRows.clear();
    warnedFromRows.add(page.id);
    logger.warn(
      { pageId: page.id, slug: page.slug },
      'cms: a live page has no live revision yet and is served from its rows',
    );
  }
  return toSnapshot(page);
}

/**
 * The previous release's rule for a page with no revision pointer (its `isLive`): PUBLISHED from
 * `publishedAt` (or at once), SCHEDULED from `publishedAt`, either until `expiresAt`. The JS twin
 * of `livePageWhere`'s rows branch (D3).
 */
export function liveFromRows(
  page: {
    status: string;
    publishedAt: Date | null;
    expiresAt: Date | null;
    publishedRevisionId: string | null;
    scheduledRevisionId: string | null;
  },
  now: Date,
): boolean {
  if (page.publishedRevisionId !== null || page.scheduledRevisionId !== null) return false;
  if (page.expiresAt && page.expiresAt <= now) return false;
  if (page.status === 'PUBLISHED') return !page.publishedAt || page.publishedAt <= now;
  if (page.status === 'SCHEDULED') return page.publishedAt !== null && page.publishedAt <= now;
  return false;
}

/**
 * D3 (A-052) - reading what customers are shown: a live page as its revision froze it, or, until
 * it has one, as its rows show it (`fromRows`).
 *
 * The render, the SEO meta, the search documents and the enquiry check read through here, never
 * the rows of a page that has a revision. Its own module, importing repositories only, because the
 * search indexer is loaded with the service container and must not pull the CMS cache in with it
 * (an import cycle).
 */
export const pageLive = {
  /**
   * The live page customers see. Null when its revision cannot be read, which is logged at error:
   * a live page with no readable revision is an outage of that page.
   */
  async pageOf(row: LivePageRecord): Promise<RenderablePage | null> {
    if (!row.publishedRevisionId) {
      const page = await pageRepository.findById(row.id);
      if (!page) return null;
      return livePage(
        { ...row, liveAt: page.updatedAt },
        { id: page.id, createdAt: page.updatedAt },
        fromRows(page),
      );
    }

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

  /** Every live page and what it shows (the search documents): three queries at most. */
  async snapshots(now: Date): Promise<{ id: string; viewCount: number; snapshot: PageSnapshot }[]> {
    const rows = await pageRepository.listLive(now);
    const [revisions, drafts] = await Promise.all([
      pageRevisionRepository.findByIds(
        rows.map((row) => row.publishedRevisionId).filter((id): id is string => id !== null),
      ),
      pageRepository.findManyByIds(
        rows.filter((row) => row.publishedRevisionId === null).map((row) => row.id),
      ),
    ]);
    const byId = new Map(revisions.map((revision) => [revision.id, revision]));
    const rowsById = new Map(drafts.map((page) => [page.id, page]));

    return rows.flatMap((row) => {
      if (row.publishedRevisionId === null) {
        const page = rowsById.get(row.id);
        return page ? [{ id: row.id, viewCount: row.viewCount, snapshot: fromRows(page) }] : [];
      }
      const revision = byId.get(row.publishedRevisionId);
      const snapshot = revision ? parseSnapshot(revision.snapshotJson) : null;
      return snapshot ? [{ id: row.id, viewCount: row.viewCount, snapshot }] : [];
    });
  },

  /**
   * Does a live page show an active LEAD_FORM_CTA block for this form (an enquiry is accepted
   * only for a form customers are offered)? Only revisions and rows whose text holds the key are
   * read.
   */
  async offersFormKey(formKey: string, now: Date): Promise<boolean> {
    const rows = await pageRepository.listLive(now);
    const [revisions, blocks] = await Promise.all([
      pageRevisionRepository.findByIdsContaining(
        rows.map((row) => row.publishedRevisionId).filter((id): id is string => id !== null),
        formKey,
      ),
      pageBlockRepository.findActiveHolding(
        rows.filter((row) => row.publishedRevisionId === null).map((row) => row.id),
        'LEAD_FORM_CTA',
        formKey,
      ),
    ]);

    return [
      ...revisions.flatMap((revision) => parseSnapshot(revision.snapshotJson)?.blocks ?? []),
      ...blocks,
    ].some((block) => {
      if (block.type !== 'LEAD_FORM_CTA' || !block.isActive) return false;
      return blockConfig.parse(block.configJson, {}).leadFormKey === formKey;
    });
  },
};
