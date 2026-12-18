import { describe, expect, it } from 'vitest';

import { env } from '../src/config/env';
import { createSearch, SqlSearchDriver } from '../src/drivers/search';
import { MeiliSearchDriver } from '../src/drivers/search/meili.search.driver';

/**
 * Going live is a config change (SEARCH_DRIVER): the factory hands out the driver the env names,
 * and the Meilisearch stub (A-134) refuses every call with 503 SERVICE_UNAVAILABLE - never a
 * silent empty answer - until it is built. Its interface carries A-054's rebuild methods.
 */
describe('the search driver behind SEARCH_DRIVER', () => {
  it('builds the SQL driver by default and the Meilisearch stub when the env names it', () => {
    expect(createSearch({ ...env, SEARCH_DRIVER: 'sql' })).toBeInstanceOf(SqlSearchDriver);
    expect(createSearch({ ...env, SEARCH_DRIVER: 'meili' })).toBeInstanceOf(MeiliSearchDriver);
  });

  it('refuses every Meilisearch call with 503 until the driver is built, and reports itself unhealthy', async () => {
    const meili = new MeiliSearchDriver();
    const calls: [string, () => unknown][] = [
      ['indexOne', () => meili.indexOne({} as never)],
      ['indexMany', () => meili.indexMany([], { force: true })],
      ['remove', () => meili.remove('PRODUCT', 'p1')],
      ['listDocuments', () => meili.listDocuments('PRODUCT', null, 10)],
      ['indexedIds', () => meili.indexedIds('PRODUCT', ['p1'])],
      ['removeStale', () => meili.removeStale('PRODUCT', ['p1'], new Date())],
      ['search', () => meili.search({} as never)],
      ['suggest', () => meili.suggest('so', 5)],
    ];
    for (const [method, call] of calls) {
      expect(call, method).toThrow(
        expect.objectContaining({
          statusCode: 503,
          code: 'SERVICE_UNAVAILABLE',
          message: `Meilisearch driver is not implemented yet (${method})`,
        }),
      );
    }
    expect(await meili.health()).toMatchObject({ name: 'meili', healthy: false, documentCount: 0 });
  });
});
