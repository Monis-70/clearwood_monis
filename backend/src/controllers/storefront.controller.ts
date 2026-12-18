import type { Request, Response } from 'express';

import type { IdParam, ListQuery, SlugParam } from '@shared/schemas/common';
import type {
  AnalyticsQuery,
  CollectionListQuery,
  CollectionRulePreviewInput,
  OptionsQuery,
  PdpQuery,
  ProductBatchInput,
  RelatedQueryInput,
  ReindexQuery,
  ResolvePathInput,
  SearchClickInput,
  SearchQueryInput,
  StorefrontListQuery,
  SuggestQueryInput,
  SynonymCreateInput,
  SynonymUpdateInput,
  ViewBeaconInput,
} from '@shared/schemas/storefront';
import { buildPaginationMeta, type PaginationInput, type PaginationMeta } from '@shared/types/api';

import { PROCESS_OWNER, runJob } from '../jobs/jobRunner';
import { popularityRecomputeJob } from '../jobs/popularity.job';
import { auditService, staffActor } from '../modules/auth/audit.service';
import { collectionRulesService } from '../modules/storefront/collectionRules.service';
import { optionAvailabilityService } from '../modules/storefront/optionAvailability.service';
import { pdpService } from '../modules/storefront/pdp.service';
import { popularityService } from '../modules/storefront/popularity.service';
import { redirectService } from '../modules/storefront/redirect.service';
import { searchAdminService } from '../modules/storefront/searchAdmin.service';
import { searchAnalyticsService } from '../modules/storefront/searchAnalytics.service';
import { storefrontFacade } from '../modules/storefront/storefront.facade';
import { suggestionService } from '../modules/storefront/suggestion.service';
import { storefrontRepository } from '../repositories/storefront.repository';
import { AppError } from '../utils/AppError';
import { sendCacheHeaders } from '../utils/httpCache';
import { requestContext } from '../utils/requestContext';
import { ok, paginated } from '../utils/response';

/** R1 — thin: already-validated input in, service out, one envelope. */

function identityOf(req: Request): { customerId: string | null } {
  return { customerId: req.auth?.realm === 'CUSTOMER' ? req.auth.principalId : null };
}

/**
 * Weak ETag over the payload, public for anonymous shoppers and private once signed in (BC-7).
 * Nothing in a catalog answer depends on the device, so it never varies on the User-Agent.
 */
function withETag(req: Request, res: Response, body: unknown, maxAgeSeconds: number): boolean {
  return sendCacheHeaders(req, res, body, { maxAgeSeconds, staleWhileRevalidateSeconds: 60 });
}

const LISTING_MAX_AGE = 60;
const PDP_MAX_AGE = 120;

/**
 * R5's `meta` for a listing, by the one rule every list answers with (A-115): an empty listing has
 * `totalPages` 0, as an empty admin list has.
 */
function listingMeta(pagination: PaginationInput): PaginationMeta {
  return buildPaginationMeta(pagination);
}

export const storefrontController = {
  async listProducts(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as StorefrontListQuery;
    const result = await storefrontFacade.listProducts(query, identityOf(req));

    if (withETag(req, res, result.data, LISTING_MAX_AGE)) return;
    ok(res, result.data, listingMeta(result.pagination));
  },

  async productDetail(req: Request, res: Response): Promise<void> {
    const { slug } = req.params as unknown as SlugParam;
    const query = req.query as unknown as PdpQuery;

    const detail = await pdpService.cached(slug, query, identityOf(req));
    if (withETag(req, res, detail, PDP_MAX_AGE)) return;
    ok(res, detail);
  },

  async productOptions(req: Request, res: Response): Promise<void> {
    const { slug } = req.params as unknown as SlugParam;
    const query = req.query as unknown as OptionsQuery;

    const card = await storefrontRepository.findCardBySlug(slug);
    if (!card) throw AppError.notFound(`Product "${slug}" not found`, { slug });

    ok(
      res,
      await optionAvailabilityService.forProduct(card.id, {
        variantId: query.variantId,
        optionValueIds: query.optionValueIds,
      }),
    );
  },

  async related(req: Request, res: Response): Promise<void> {
    const { slug } = req.params as unknown as SlugParam;
    const query = req.query as unknown as RelatedQueryInput;

    const card = await storefrontRepository.findCardBySlug(slug);
    if (!card) throw AppError.notFound(`Product "${slug}" not found`, { slug });

    const relations = await storefrontRepository.findRelations(card.id, query.type);
    const outcome = await pdpService.relatedCards(
      card.id,
      relations,
      card.categories.map((link) => link.categoryId),
      identityOf(req),
    );

    // A named type is exactly that curated group - never the category fallback under its name.
    const items = query.type
      ? (outcome.groups.find((group) => group.type === query.type)?.items ?? [])
      : outcome.related;
    ok(res, items.slice(0, query.limit));
  },

  async batch(req: Request, res: Response): Promise<void> {
    const input = req.body as ProductBatchInput;
    ok(res, await storefrontFacade.batch(input, identityOf(req)));
  },

  async categoryLanding(req: Request, res: Response): Promise<void> {
    const { slug } = req.params as unknown as SlugParam;
    const query = req.query as unknown as StorefrontListQuery;

    const landing = await storefrontFacade.categoryLanding(slug, identityOf(req), query);
    if (withETag(req, res, landing, LISTING_MAX_AGE)) return;
    ok(res, landing);
  },

  async collections(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as CollectionListQuery;
    const page = await storefrontFacade.collections(query);
    paginated(res, page.items, page);
  },

  async collectionBySlug(req: Request, res: Response): Promise<void> {
    const { slug } = req.params as unknown as SlugParam;
    const query = req.query as unknown as StorefrontListQuery;

    const result = await storefrontFacade.collectionBySlug(slug, query, identityOf(req));

    ok(
      res,
      { collection: result.collection, products: result.products.data },
      listingMeta(result.products.pagination),
    );
  },

  async filters(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as StorefrontListQuery;
    const facets = await storefrontFacade.filters(query, identityOf(req));

    if (withETag(req, res, facets, LISTING_MAX_AGE)) return;
    ok(res, facets);
  },

  /**
   * The four curated strips every storefront home page needs. Each has its own order unless the
   * caller names one (H2, A-106: a `sort` that is validated is never ignored).
   */
  curated(preset: 'new-arrivals' | 'best-sellers' | 'deals' | 'featured') {
    return async (req: Request, res: Response): Promise<void> => {
      const base = req.query as unknown as StorefrontListQuery;

      const query: StorefrontListQuery = {
        ...base,
        includeFacets: false,
        ...(preset === 'new-arrivals' ? { isNewArrival: true, sort: base.sort ?? 'NEWEST' } : {}),
        ...(preset === 'best-sellers' ? { sort: base.sort ?? 'BEST_SELLING' } : {}),
        ...(preset === 'deals' ? { onSale: true, sort: base.sort ?? 'POPULARITY' } : {}),
        ...(preset === 'featured' ? { isFeatured: true, sort: base.sort ?? 'CURATED' } : {}),
      };

      const result = await storefrontFacade.listProducts(query, identityOf(req));
      ok(res, result.data.items, listingMeta(result.pagination));
    };
  },

  async search(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as SearchQueryInput;

    ok(
      res,
      await storefrontFacade.search(query, identityOf(req), {
        ip: requestContext(req).ip ?? undefined,
        sessionId: query.sessionId,
      }),
    );
  },

  async suggest(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as SuggestQueryInput;
    ok(res, await suggestionService.suggest(query.q, query.limit));
  },

  async searchClick(req: Request, res: Response): Promise<void> {
    const input = req.body as SearchClickInput;

    const recorded = await searchAnalyticsService.logClick({
      queryLogId: input.queryLogId,
      query: input.query,
      entityType: input.entityType,
      entityId: input.entityId,
      position: input.position,
    });

    ok(res, { recorded }, null, 202);
  },

  async resolve(req: Request, res: Response): Promise<void> {
    const { path } = req.query as unknown as ResolvePathInput;
    ok(res, await redirectService.resolvePath(path));
  },

  async recordView(req: Request, res: Response): Promise<void> {
    const { slug } = req.params as unknown as SlugParam;
    const input = req.body as ViewBeaconInput;

    const card = await storefrontRepository.findCardBySlug(slug);
    if (!card) throw AppError.notFound(`Product "${slug}" not found`, { slug });

    const counted = await popularityService.recordView(
      card.id,
      input.sessionId ?? null,
      req.headers['user-agent'],
    );

    ok(res, { counted }, null, 202);
  },
};

export const adminSearchController = {
  async listSynonyms(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as ListQuery;
    const page = await searchAdminService.listSynonyms(query);
    paginated(res, page.items, { page: query.page, limit: query.limit, total: page.total });
  },

  /** A-128 (Appendix E): each synonym write commits with its audit row (in the service). */
  async createSynonym(req: Request, res: Response): Promise<void> {
    ok(
      res,
      await searchAdminService.createSynonym(req.body as SynonymCreateInput, staffActor(req)),
      null,
      201,
    );
  },

  async updateSynonym(req: Request, res: Response): Promise<void> {
    const { term } = req.params as { term: string };
    ok(
      res,
      await searchAdminService.updateSynonym(term, req.body as SynonymUpdateInput, staffActor(req)),
    );
  },

  async deleteSynonym(req: Request, res: Response): Promise<void> {
    const { term } = req.params as { term: string };
    await searchAdminService.deleteSynonym(term, staffActor(req));
    ok(res, { deleted: true });
  },

  /** A-128 (Appendix E): the rebuild is queued with its audit row (in the job's transaction). */
  async reindex(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as ReindexQuery;
    const triggeredById = req.auth?.principalId ?? null;

    ok(
      res,
      await searchAdminService.reindex(query.entityType, query.full, triggeredById, {
        actor: staffActor(req),
        options: {
          ...(query.entityType ? { entityType: query.entityType } : {}),
          full: query.full,
        },
      }),
      null,
      202,
    );
  },

  async job(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    ok(res, await searchAdminService.job(id));
  },

  async jobs(_req: Request, res: Response): Promise<void> {
    ok(res, await searchAdminService.recentJobs());
  },

  async analytics(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as AnalyticsQuery;
    ok(res, await searchAnalyticsService.report(query.days, query.limit));
  },

  async searchDocument(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    ok(res, await searchAdminService.documentFor(id));
  },

  /**
   * @deprecated A-187 (lead decision D12): use `POST /api/v1/admin/jobs` with kind
   * `popularity.recompute`. This synchronous route keeps its status code and shape until the
   * admin's final pass (Phase 8).
   *
   * Runs under the `popularity-recompute` job's lease, the one the worker's daily run takes: a
   * click beside a running recompute is 409 POPULARITY_RECOMPUTE_RUNNING, never a second run.
   */
  async popularity(req: Request, res: Response): Promise<void> {
    // A-128 (Appendix E): a run no transaction can hold - its row before it starts, its report after.
    const report = await auditService.attempt(
      req,
      {
        action: 'UPDATE',
        entity: 'Product',
        entityId: null,
        entityLabel: 'Popularity scores',
        meta: { run: 'popularity.recompute' },
      },
      async () => {
        const run = await runJob(popularityRecomputeJob, {
          owner: `admin:${req.auth?.principalId ?? 'unknown'}@${PROCESS_OWNER}`,
          force: true,
        });
        if (!run.ran || !run.result) {
          throw new AppError(
            409,
            'POPULARITY_RECOMPUTE_RUNNING',
            'Popularity scores are being recomputed right now. Try again in a few minutes.',
          );
        }
        return run.result;
      },
      (result) => ({ ...result }),
    );
    ok(res, report);
  },
};

export const adminCollectionRulesController = {
  /** A-128 (Appendix E): the membership commits with its audit row (in the service). */
  async evaluate(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    ok(res, await collectionRulesService.evaluate(id, { actor: staffActor(req) }));
  },

  async preview(req: Request, res: Response): Promise<void> {
    const input = req.body as CollectionRulePreviewInput;
    ok(res, await collectionRulesService.preview(input.rules, input.sampleSize));
  },

  /**
   * @deprecated A-132 (lead decision D12): use `POST /api/v1/admin/jobs` with kind
   * `collections.evaluate-all`. This synchronous route keeps its status codes and shape until the
   * admin's final pass (Phase 8). A-128 (Appendix E): each collection's membership commits with
   * its own audit row; one whose row cannot be written is left as it was, as a failure is.
   */
  async evaluateAll(req: Request, res: Response): Promise<void> {
    ok(res, await collectionRulesService.evaluateAll({ actor: staffActor(req) }));
  },
};
