import { env } from '../config/env';
import { logger } from '../config/logger';
import { attemptSignal, outsideDeadline } from '../utils/deadline';

/**
 * Tells the storefront which of its cached reads an admin write made stale, so the next shopper
 * sees the change instead of waiting out the storefront's own TTLs (1-5 minutes).
 *
 * Fire-and-forget by design: tags requested within `delayMs` of each other go out as ONE request,
 * a failure is logged and dropped (the TTLs still bound staleness), and nothing here can fail or
 * slow down the admin write that triggered it.
 *
 * A-132: the call is bounded by its timeout and by the deadline of whoever awaits it (`flush()`
 * inside a request). The batched send is scheduled outside any request's deadline: it serves every
 * request that asked within the window, so no single one of them may cut it short.
 */

export const STOREFRONT_CACHE_TAGS = ['catalog', 'nav', 'cms', 'settings'] as const;
export type StorefrontCacheTag = (typeof STOREFRONT_CACHE_TAGS)[number];

export interface StorefrontRevalidatorOptions {
  url?: string;
  secret?: string;
  delayMs?: number;
  timeoutMs?: number;
}

export interface StorefrontRevalidator {
  readonly enabled: boolean;
  request(tags: Iterable<StorefrontCacheTag>): void;
  /** Sends whatever is pending now and resolves when it has been answered (tests, shutdown). */
  flush(): Promise<void>;
}

export const SECRET_HEADER = 'x-cw-revalidate-secret';

export function createStorefrontRevalidator(
  options: StorefrontRevalidatorOptions,
): StorefrontRevalidator {
  const { url, secret, delayMs = 250, timeoutMs = 3_000 } = options;
  const enabled = Boolean(url && secret);

  const pending = new Set<StorefrontCacheTag>();
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> = Promise.resolve();

  async function send(tags: StorefrontCacheTag[]): Promise<void> {
    try {
      const response = await fetch(url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [SECRET_HEADER]: secret! },
        body: JSON.stringify({ tags }),
        signal: attemptSignal(timeoutMs).signal,
      });
      if (!response.ok) {
        logger.warn({ status: response.status, tags }, 'storefront revalidation refused');
        return;
      }
      logger.debug({ tags }, 'storefront revalidated');
    } catch (error) {
      logger.warn({ err: (error as Error).message, tags }, 'storefront revalidation failed');
    }
  }

  function drain(): Promise<void> {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.size === 0) return inFlight;

    const tags = [...pending].sort();
    pending.clear();
    inFlight = inFlight.then(() => send(tags));
    return inFlight;
  }

  return {
    enabled,

    request(tags) {
      if (!enabled) return;
      for (const tag of tags) pending.add(tag);
      if (pending.size === 0 || timer) return;
      timer = outsideDeadline(() => setTimeout(() => void drain(), delayMs));
      timer.unref();
    },

    flush: drain,
  };
}

export const storefrontRevalidator = createStorefrontRevalidator({
  url: env.STOREFRONT_REVALIDATE_URL,
  secret: env.STOREFRONT_REVALIDATE_SECRET,
});
