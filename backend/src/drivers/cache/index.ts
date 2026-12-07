import type { Env } from '../../config/env';
import { logger } from '../../config/logger';
import { currentRelease } from '../../config/release';

import type { CacheDriver } from './cache.driver';
import { RELEASE_SHARED_PREFIXES } from './cache.driver';
import { MemoryCacheDriver } from './memory.cache';
import { RedisCacheDriver } from './redis.cache';
import { closeSharedRedis, sharedRedis } from './redis.connection';

export type { CacheDriver };
export { DEFAULT_TTL_SECONDS } from './cache.driver';
export { MemoryCacheDriver } from './memory.cache';

export function createCache(env: Env): CacheDriver {
  switch (env.CACHE_DRIVER) {
    case 'redis': {
      // A-180: one release for every worker of a deploy; production refuses to start without one.
      const release = currentRelease();
      logger.info({ release: release.value, from: release.source }, 'cache release');
      if (release.source === 'version') {
        logger.warn(
          'No APP_RELEASE, build stamp or git checkout: every restart shares one cache release, so ' +
            'a changed answer is served stale until it expires.',
        );
      }
      // REDIS_URL is guaranteed by the env schema whenever CACHE_DRIVER=redis.
      return new RedisCacheDriver(sharedRedis({ ...env, REDIS_URL: env.REDIS_URL! }), {
        keyPrefix: env.REDIS_KEY_PREFIX,
        release: release.value,
        sharedPrefixes: RELEASE_SHARED_PREFIXES,
        maxValueBytes: env.CACHE_MAX_VALUE_BYTES,
        onClose: closeSharedRedis,
      });
    }
    case 'memory':
    default:
      if (env.NODE_ENV === 'production') {
        logger.warn(
          'CACHE_DRIVER=memory in production: every PM2 worker keeps its own cache and rate-limit ' +
            'counters, so an edit reaches other workers only by TTL. Use CACHE_DRIVER=redis.',
        );
      }
      logger.debug({ driver: 'memory', maxItems: env.CACHE_MAX_ITEMS }, 'cache driver ready');
      return new MemoryCacheDriver(env.CACHE_MAX_ITEMS, env.CACHE_MAX_VALUE_BYTES);
  }
}
