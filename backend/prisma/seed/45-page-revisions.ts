import { searchIndexerService } from '../../src/container';
import { pagePublicationService } from '../../src/modules/cms/pagePublication.service';

import { log } from './context';

/**
 * D3 (A-052): customers see a page's live revision, never its rows, so every page the seed
 * published is given its live revision from its seeded rows - the same step the post-deploy
 * command runs (`npm run cms:snapshot-live`) - and the page documents are built from them.
 * Create-only: a page that already has its live revision is not touched, so an admin's later
 * publish is never undone by a re-seed.
 */
export async function seedPageRevisions(): Promise<void> {
  const outcome = await pagePublicationService.snapshotLegacyPages();
  const documents = outcome.live > 0 ? await searchIndexerService.indexPages() : 0;
  log(
    'page-revisions',
    `${outcome.live} pages given their live revision, ${documents} page documents written`,
  );
}
