import type { SearchEntityType } from '@shared/enums';

import { AppError } from '../../utils/AppError';

import type {
  IndexedDocumentRef,
  IndexOptions,
  SearchDocumentInput,
  SearchDriver,
  SearchHealth,
  SearchQuery,
  SearchResult,
  SearchSuggestion,
} from './search.driver';

/**
 * TODO (A-134): a Meilisearch-backed implementation, for when the catalog outgrows a table
 * scan. Nothing wires it yet — `SEARCH_DRIVER=meili` is rejected by the factory until the methods
 * below are real.
 *
 * The shape is fixed by `SearchDriver`, so the migration is: implement these methods against
 * `MEILI_HOST`/`MEILI_API_KEY`, flip the env var, run a full reindex. No route, service or test
 * changes — that is the entire point of the interface.
 *
 * Mapping notes for whoever picks this up:
 *   - one Meili index per locale, primary key `entityType_entityId`
 *   - searchableAttributes in weight order: title, sku, brandText, categoryText, attributeText,
 *     keywordsText, bodyText (Meili ranks by attribute position, so the order IS the weighting)
 *   - filterableAttributes: entityType, isActive, inStock, minPricePaise, entityId, indexedAt
 *   - sortableAttributes: popularityScore, minPricePaise, entityId (the rebuild's prune and the
 *     reconciler walk a type's documents in entity id order)
 *   - synonyms: push SearchSynonym rows into the index settings instead of expanding at query time
 *   - A-054: never empty or swap out the index during a rebuild; `removeStale` deletes by filter
 *     (`entityId IN … AND indexedAt <= checkedAt`), so a newer write survives
 */
export class MeiliSearchDriver implements SearchDriver {
  readonly name = 'meili' as const;

  private notImplemented(method: string): never {
    throw AppError.serviceUnavailable(`Meilisearch driver is not implemented yet (${method})`, {
      driver: 'meili',
      hint: 'Set SEARCH_DRIVER=sql',
    });
  }

  indexOne(_doc: SearchDocumentInput, _options?: IndexOptions): Promise<boolean> {
    this.notImplemented('indexOne');
  }

  indexMany(_docs: SearchDocumentInput[], _options?: IndexOptions): Promise<number> {
    this.notImplemented('indexMany');
  }

  remove(_entityType: SearchEntityType, _entityId: string): Promise<void> {
    this.notImplemented('remove');
  }

  listDocuments(
    _entityType: SearchEntityType,
    _afterEntityId: string | null,
    _take: number,
  ): Promise<IndexedDocumentRef[]> {
    this.notImplemented('listDocuments');
  }

  indexedIds(_entityType: SearchEntityType, _entityIds: string[]): Promise<Set<string>> {
    this.notImplemented('indexedIds');
  }

  removeStale(
    _entityType: SearchEntityType,
    _entityIds: string[],
    _checkedAt: Date,
  ): Promise<number> {
    this.notImplemented('removeStale');
  }

  search(_query: SearchQuery): Promise<SearchResult> {
    this.notImplemented('search');
  }

  suggest(_prefix: string, _limit: number): Promise<SearchSuggestion[]> {
    this.notImplemented('suggest');
  }

  async health(): Promise<SearchHealth> {
    return {
      name: this.name,
      healthy: false,
      documentCount: 0,
      detail: 'driver stub — not implemented',
    };
  }
}
