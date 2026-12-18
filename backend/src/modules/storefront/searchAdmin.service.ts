import type { AdminJob, Prisma, SearchDocument, SearchIndexJob } from '@prisma/client';

import type { SearchEntityType } from '@shared/enums';
import type { ListQuery } from '@shared/schemas/common';
import type { SynonymCreateInput, SynonymUpdateInput } from '@shared/schemas/storefront';
import type { JobErrorDto } from '@shared/types/jobs';
import type {
  SearchDocumentInspectionDto,
  SearchIndexJobDto,
  StoredSearchDocumentDto,
  SynonymDto,
} from '@shared/types/storefront';

import { logger } from '../../config/logger';
import { search } from '../../container';
import { SqlSearchDriver } from '../../drivers/search';
import { runInTransaction } from '../../events/outbox';
import { JobLeaseLostError } from '../../jobs/jobRunner';
import { adminJobRepository } from '../../repositories/adminJob.repository';
import { searchIndexJobRepository } from '../../repositories/searchAnalytics.repository';
import {
  searchDocumentRepository,
  searchSynonymRepository,
} from '../../repositories/searchDocument.repository';
import { storefrontRepository } from '../../repositories/storefront.repository';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { catalogCacheService } from '../catalog-admin/catalogCache.service';
import { adminJobService, toJobStatusDto, type JobAudit } from '../jobs/adminJob.service';
import type { AdminJobContext, AdminJobOutcome } from '../jobs/adminJobKinds';

import { listingIndexService } from './listingIndex.service';
import { searchIndexerService } from './searchIndexer.service';

/** Admin-side search management: synonyms, reindex jobs and index inspection. */

const synonymList = jsonColumn<string[]>(undefined, 'SearchSynonym.synonymsJson');
const errorList = jsonColumn<string[]>(undefined, 'SearchIndexJob.errorsJson');

/** BC-39: a synonym as `SynonymDto` (shared), never the row. */
function toDto(row: {
  term: string;
  synonymsJson: string;
  isTwoWay: boolean;
  isActive: boolean;
  note: string | null;
  updatedAt: Date;
}): SynonymDto {
  return {
    term: row.term,
    synonyms: synonymList.parse(row.synonymsJson, []),
    isTwoWay: row.isTwoWay,
    isActive: row.isActive,
    note: row.note,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * A reindex as its own row says, with the job form's fields (A-132): the admin job of the same id
 * when there is one (every reindex since Phases 4-5), else what an older row says of itself.
 */
function toJobDto(job: SearchIndexJob, adminJob: AdminJob | null): SearchIndexJobDto {
  const errors = errorList.parse(job.errorsJson, []);
  const legacyError: JobErrorDto | null =
    job.status === 'FAILED'
      ? { code: 'REINDEX_FAILED', message: errors[0] ?? 'The reindex failed' }
      : null;
  const form = adminJob ? toJobStatusDto(adminJob) : null;

  return {
    id: job.id,
    status: job.status,
    entityType: job.entityType,
    isFull: job.isFull,
    total: job.total,
    processed: job.processed,
    failed: job.failed,
    startedAt: job.startedAt?.toISOString() ?? null,
    finishedAt: job.finishedAt?.toISOString() ?? null,
    errors,
    kind: 'search.reindex',
    queuedAt: form?.queuedAt ?? job.createdAt.toISOString(),
    progress: form
      ? form.progress
      : job.status === 'PENDING'
        ? null
        : { processed: job.processed, total: job.total },
    result: form ? form.result : null,
    error: form ? form.error : legacyError,
  };
}

/** The synonym cache lives inside the SQL driver; a write has to be visible on the next query. */
function refreshDriverSynonyms(): void {
  if (search instanceof SqlSearchDriver) search.invalidateSynonyms();
}

export const searchAdminService = {
  async listSynonyms(query: ListQuery): Promise<{ items: SynonymDto[]; total: number }> {
    const page = await searchSynonymRepository.list(query);
    return { items: page.items.map(toDto), total: page.total };
  },

  /** A-128 (Appendix E): each synonym write commits with its audit row, named for its term. */
  async createSynonym(
    input: SynonymCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<SynonymDto> {
    const term = input.term.trim().toLowerCase();

    if (await searchSynonymRepository.findByTerm(term)) {
      throw AppError.conflict(`A synonym for "${term}" already exists`, { term, field: 'term' });
    }

    const row = await runInTransaction(async (tx) => {
      const created = await searchSynonymRepository.upsert(
        term,
        {
          synonymsJson: JSON.stringify(input.synonyms.map((value) => value.trim().toLowerCase())),
          isTwoWay: input.isTwoWay,
          isActive: input.isActive,
          note: input.note ?? null,
        },
        tx,
      );
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'SearchSynonym',
        entityId: term,
        entityLabel: term,
        actor,
        meta: { synonyms: synonymList.parse(created.synonymsJson, []) },
      });
      return created;
    });

    refreshDriverSynonyms();
    await catalogCacheService.invalidateStorefront();
    return toDto(row);
  },

  async updateSynonym(
    term: string,
    input: SynonymUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<SynonymDto> {
    const key = term.trim().toLowerCase();

    const row = await runInTransaction(async (tx) => {
      // A-128: the synonym as this transaction found it, under its row's lock.
      const existing = await searchSynonymRepository.findForUpdate(key, tx);
      if (!existing) throw AppError.notFound(`No synonym for "${key}"`, { term: key });

      const updated = await searchSynonymRepository.upsert(
        key,
        {
          synonymsJson: input.synonyms
            ? JSON.stringify(input.synonyms.map((value) => value.trim().toLowerCase()))
            : existing.synonymsJson,
          isTwoWay: input.isTwoWay ?? existing.isTwoWay,
          isActive: input.isActive ?? existing.isActive,
          note: input.note === undefined ? existing.note : (input.note ?? null),
        },
        tx,
      );
      const shown = (synonym: typeof existing) => ({
        synonyms: synonymList.parse(synonym.synonymsJson, []),
        isTwoWay: synonym.isTwoWay,
        isActive: synonym.isActive,
        note: synonym.note,
      });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'SearchSynonym',
        entityId: key,
        entityLabel: key,
        actor,
        changes: auditService.recordChanges(shown(existing), shown(updated)),
      });
      return updated;
    });

    refreshDriverSynonyms();
    await catalogCacheService.invalidateStorefront();
    return toDto(row);
  },

  async deleteSynonym(term: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const key = term.trim().toLowerCase();
    const existing = await searchSynonymRepository.findByTerm(key);
    if (!existing) throw AppError.notFound(`No synonym for "${key}"`, { term: key });

    await runInTransaction(async (tx) => {
      await searchSynonymRepository.remove(key, tx);
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'SearchSynonym',
        entityId: key,
        entityLabel: key,
        actor,
        meta: { synonyms: synonymList.parse(existing.synonymsJson, []) },
      });
    });
    refreshDriverSynonyms();
    await catalogCacheService.invalidateStorefront();
  },

  /**
   * A-132 - queues the rebuild as an admin job (`search.reindex`) and answers at once: the job
   * runner does the work, never this request. Its SearchIndexJob row has the job's id and is written
   * in the same transaction, PENDING until the runner starts it, with the request's audit row
   * (A-128, `audit`). A second request for the same rebuild while it is queued or running answers
   * that job.
   */
  async reindex(
    entityType: SearchEntityType | undefined,
    full: boolean,
    triggeredById: string | null,
    audit?: JobAudit,
  ): Promise<SearchIndexJobDto> {
    const { job } = await adminJobService.enqueue({
      kind: 'search.reindex',
      options: { ...(entityType ? { entityType } : {}), full },
      requestedById: triggeredById,
      ...(audit ? { audit } : {}),
    });
    return this.job(job.id);
  },

  /** The SearchIndexJob row a queued reindex starts as (the admin job's `prepare`). */
  pendingRow(
    tx: Prisma.TransactionClient,
    jobId: string,
    options: { entityType?: SearchEntityType; full: boolean },
    triggeredById: string | null,
  ): Promise<SearchIndexJob> {
    return searchIndexJobRepository.create(
      {
        id: jobId,
        status: 'PENDING',
        entityType: options.entityType ?? null,
        isFull: options.full,
        triggeredById,
      },
      tx,
    );
  },

  /**
   * The rebuild itself, run by the job runner on the job's lease (A-132): chunked, its progress on
   * both rows, the lease renewed between pages. A-054: it never clears the index - every current
   * document is written over the one it replaces (`full`: even an unchanged one), then only those
   * whose entity no longer qualifies are removed - so search answers throughout, and an attempt
   * that runs the job again after its worker died carries on from the last page it finished.
   */
  async runReindex(
    context: AdminJobContext,
    options: { entityType?: SearchEntityType; full: boolean },
  ): Promise<AdminJobOutcome> {
    const jobId = context.jobId;
    await searchIndexJobRepository.update(jobId, {
      status: 'RUNNING',
      startedAt: new Date(),
      finishedAt: null,
      processed: 0,
      failed: 0,
      errorsJson: null,
    });

    try {
      const outcome = await searchIndexerService.reindexAll(
        options.entityType,
        async (processed, total, checkpoint) => {
          await searchIndexJobRepository.update(jobId, { processed, total });
          await context.progress(processed, total, checkpoint);
        },
        context.keepAlive,
        { full: options.full, resumeFrom: context.resumeFrom },
      );

      // A runner that lost the job must not write its end over the one now running it.
      await context.assertLease();
      await searchIndexJobRepository.update(jobId, {
        status: outcome.failed > 0 ? 'FAILED' : 'COMPLETED',
        total: outcome.total,
        processed: outcome.processed,
        failed: outcome.failed,
        finishedAt: new Date(),
        errorsJson: outcome.errors.length > 0 ? JSON.stringify(outcome.errors) : null,
      });
      await catalogCacheService.invalidateStorefront();

      const result = {
        total: outcome.total,
        processed: outcome.processed,
        written: outcome.written,
        failed: outcome.failed,
        errors: outcome.errors,
        deleted: outcome.deleted,
        entities: outcome.entities,
      };
      return outcome.failed > 0
        ? {
            result,
            failure: {
              code: 'REINDEX_INCOMPLETE',
              message: `${outcome.failed} of ${outcome.total} search entries could not be rebuilt; each keeps the entry it had, and the result names them.`,
            },
          }
        : { result };
    } catch (error) {
      // Another runner holds the job now: its rows are that runner's to write.
      if (error instanceof JobLeaseLostError) throw error;

      logger.error({ err: error, jobId }, 'reindex failed');
      await searchIndexJobRepository.update(jobId, {
        status: 'FAILED',
        finishedAt: new Date(),
        errorsJson: JSON.stringify([error instanceof Error ? error.message : 'unknown error']),
      });
      throw error;
    }
  },

  /** A reindex the runner gave up (its workers died on every attempt) says so on its own row. */
  async abandonReindex(jobId: string): Promise<void> {
    await searchIndexJobRepository.update(jobId, {
      status: 'FAILED',
      finishedAt: new Date(),
      errorsJson: JSON.stringify(['The job was given up: its worker stopped on every attempt']),
    });
  },

  async job(id: string): Promise<SearchIndexJobDto> {
    const job = await searchIndexJobRepository.findById(id);
    if (!job) throw AppError.notFound('Reindex job not found', { id });
    return toJobDto(job, await adminJobRepository.findById(id));
  },

  async recentJobs(take = 10): Promise<SearchIndexJobDto[]> {
    const jobs = await searchIndexJobRepository.listRecent(take);
    const forms = new Map(
      (await adminJobRepository.findByIds(jobs.map((job) => job.id))).map((row) => [row.id, row]),
    );
    return jobs.map((job) => toJobDto(job, forms.get(job.id) ?? null));
  },

  /** What the index actually holds for one product — the first thing to check when relevance lies. */
  async documentFor(productId: string): Promise<SearchDocumentInspectionDto> {
    const stored = await searchDocumentRepository.findActive('PRODUCT', productId, 'en');

    const product = await storefrontRepository.findIndexableById(productId);
    // Rebuilt from the prices the index holds, so a mismatch means the text drifted.
    const prices = (await listingIndexService.read([productId])).get(productId);
    const rebuilt = product
      ? await searchIndexerService.buildProductDocument(product, prices)
      : null;

    return { stored: stored ? toStoredDocumentDto(stored) : null, rebuilt };
  },
};

/** BC-39, A-151: the stored search document as its DTO, never the row. */
function toStoredDocumentDto(row: SearchDocument): StoredSearchDocumentDto {
  return {
    id: row.id,
    entityType: row.entityType as SearchEntityType,
    entityId: row.entityId,
    title: row.title,
    subtitle: row.subtitle,
    bodyText: row.bodyText,
    keywordsText: row.keywordsText,
    brandText: row.brandText,
    categoryText: row.categoryText,
    attributeText: row.attributeText,
    sku: row.sku,
    slug: row.slug,
    locale: row.locale,
    minPricePaise: row.minPricePaise,
    maxPricePaise: row.maxPricePaise,
    inStock: row.inStock,
    isActive: row.isActive,
    popularityScore: row.popularityScore,
    boostScore: row.boostScore,
    checksum: row.checksum,
    indexedAt: row.indexedAt.toISOString(),
  };
}
