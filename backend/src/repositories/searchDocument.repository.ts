import type { Prisma, SearchSynonym } from '@prisma/client';

import type { SearchEntityType } from '@shared/enums';
import type { ListQuery } from '@shared/schemas/common';

import { prisma } from '../config/prisma';
import type { SearchDocumentInput } from '../drivers/search/search.driver';
import { isUniqueViolation } from '../utils/prismaErrors';

import { skipTake, sortKey } from './helpers';

/** H2 (A-106): what the admin's synonym list sorts by. */
const SYNONYM_SORTS = ['term', 'isActive', 'createdAt', 'updatedAt'] as const;

/**
 * R1 — the SQL search driver reads and writes its index through here, so Prisma stays confined to
 * the repository layer even though the driver owns the relevance logic.
 */

export interface SearchScanFilter {
  entityTypes?: SearchEntityType[];
  entityIds?: string[] | undefined;
  locale: string;
  inStockOnly?: boolean;
}

/** What a query needs of every candidate; the long text columns are read once per checksum. */
const headSelect = {
  id: true,
  entityType: true,
  entityId: true,
  slug: true,
  title: true,
  subtitle: true,
  boostScore: true,
  popularityScore: true,
  checksum: true,
} satisfies Prisma.SearchDocumentSelect;

const textSelect = {
  id: true,
  checksum: true,
  title: true,
  sku: true,
  brandText: true,
  categoryText: true,
  attributeText: true,
  keywordsText: true,
  bodyText: true,
} satisfies Prisma.SearchDocumentSelect;

export type SearchDocumentHead = Prisma.SearchDocumentGetPayload<{ select: typeof headSelect }>;
export type SearchDocumentText = Prisma.SearchDocumentGetPayload<{ select: typeof textSelect }>;

const TEXT_FIELDS = [
  'title',
  'sku',
  'brandText',
  'categoryText',
  'attributeText',
  'keywordsText',
] as const;

/** Ties broken by id DESC: MySQL then reads SearchDocument_popularityScore_idx backwards, no sort. */
const POPULAR_FIRST = [
  { popularityScore: 'desc' },
  { id: 'desc' },
] satisfies Prisma.SearchDocumentOrderByWithRelationInput[];

function scanWhere(filter: SearchScanFilter): Prisma.SearchDocumentWhereInput {
  return {
    isActive: true,
    locale: filter.locale,
    ...(filter.entityTypes?.length ? { entityType: { in: filter.entityTypes } } : {}),
    ...(filter.entityIds ? { entityId: { in: filter.entityIds } } : {}),
    ...(filter.inStockOnly ? { inStock: true } : {}),
  };
}

export const searchDocumentRepository = {
  /** The candidate window the driver scores in memory: the most popular documents first. */
  scanHeads(filter: SearchScanFilter, take: number): Promise<SearchDocumentHead[]> {
    return prisma.searchDocument.findMany({
      where: scanWhere(filter),
      select: headSelect,
      orderBy: POPULAR_FIRST,
      take,
    });
  },

  /**
   * The most popular documents containing EVERY word in a short field (title, SKU, brand,
   * category, attributes, keywords - the body would double the scan for the weakest field). Only
   * asked for when the index is larger than the window, so an exact title or SKU can never fall
   * outside it. The columns' utf8mb4_0900_ai_ci collation folds case and accents as `normalise`.
   */
  headsWithEveryWord(
    filter: SearchScanFilter,
    words: string[],
    take: number,
  ): Promise<SearchDocumentHead[]> {
    return prisma.searchDocument.findMany({
      where: {
        ...scanWhere(filter),
        AND: words.map((word) => ({
          OR: TEXT_FIELDS.map(
            (field) => ({ [field]: { contains: word } }) as Prisma.SearchDocumentWhereInput,
          ),
        })),
      },
      select: headSelect,
      orderBy: POPULAR_FIRST,
      take,
    });
  },

  texts(ids: string[]): Promise<SearchDocumentText[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.searchDocument.findMany({ where: { id: { in: ids } }, select: textSelect });
  },

  /** The whole stored document, for the admin index inspector. */
  findActive(entityType: SearchEntityType, entityId: string, locale: string) {
    return prisma.searchDocument.findFirst({
      where: { entityType, entityId, locale, isActive: true },
    });
  },

  findChecksums(
    entityType: SearchEntityType,
    entityIds: string[],
    locale: string,
  ): Promise<{ entityId: string; checksum: string }[]> {
    return prisma.searchDocument.findMany({
      where: { entityType, entityId: { in: entityIds }, locale },
      select: { entityId: true, checksum: true },
    });
  },

  async upsert(doc: SearchDocumentInput): Promise<void> {
    const { entityType, entityId, locale, ...rest } = doc;
    const where = { entityType_entityId_locale: { entityType, entityId, locale } };

    try {
      await prisma.searchDocument.upsert({
        where,
        create: { entityType, entityId, locale, ...rest, indexedAt: new Date() },
        update: { ...rest, indexedAt: new Date() },
      });
    } catch (error) {
      // Prisma's MySQL upsert is read-then-insert: a concurrent indexer won the insert, so update it.
      if (!isUniqueViolation(error, 'entityType_entityId_locale')) throw error;
      await prisma.searchDocument.update({ where, data: { ...rest, indexedAt: new Date() } });
    }
  },

  async remove(entityType: SearchEntityType, entityId: string): Promise<void> {
    await prisma.searchDocument.deleteMany({ where: { entityType, entityId } });
  },

  count(entityType?: SearchEntityType): Promise<number> {
    return prisma.searchDocument.count({ where: entityType ? { entityType } : {} });
  },

  /**
   * A-054 - one page of a type's documents, keyset on the entity id (the unique
   * (entityType, entityId, locale) index serves it): what the rebuild's prune and the reconciler
   * walk, a page at a time. Every locale's row of an entity is on the same page or the next.
   */
  async listDocuments(
    entityType: SearchEntityType,
    afterEntityId: string | null,
    take: number,
  ): Promise<{ entityId: string; indexedAt: Date }[]> {
    const rows = await prisma.searchDocument.findMany({
      where: { entityType, ...(afterEntityId ? { entityId: { gt: afterEntityId } } : {}) },
      select: { entityId: true, indexedAt: true },
      orderBy: [{ entityId: 'asc' }, { locale: 'asc' }],
      take,
    });
    const seen = new Map<string, { entityId: string; indexedAt: Date }>();
    for (const row of rows) {
      const known = seen.get(row.entityId);
      if (!known || row.indexedAt > known.indexedAt) seen.set(row.entityId, row);
    }
    return [...seen.values()];
  },

  /** Which of these entities have a document, in any locale. */
  async indexedIds(entityType: SearchEntityType, entityIds: string[]): Promise<string[]> {
    if (entityIds.length === 0) return [];
    const rows = await prisma.searchDocument.findMany({
      where: { entityType, entityId: { in: entityIds } },
      select: { entityId: true },
      distinct: ['entityId'],
    });
    return rows.map((row) => row.entityId);
  },

  /**
   * A-054 - removes these entities' documents, but never one written after `checkedAt`, when the
   * caller read that they no longer qualify: a write since then (the outbox indexing it again)
   * knew better than the caller.
   */
  async removeStale(
    entityType: SearchEntityType,
    entityIds: string[],
    checkedAt: Date,
  ): Promise<number> {
    if (entityIds.length === 0) return 0;
    const result = await prisma.searchDocument.deleteMany({
      where: { entityType, entityId: { in: entityIds }, indexedAt: { lte: checkedAt } },
    });
    return result.count;
  },

  async setPopularity(entityId: string, popularityScore: number): Promise<void> {
    await prisma.searchDocument.updateMany({
      where: { entityType: 'PRODUCT', entityId },
      data: { popularityScore },
    });
  },
};

export const searchSynonymRepository = {
  findActive(): Promise<SearchSynonym[]> {
    return prisma.searchSynonym.findMany({ where: { isActive: true }, orderBy: { term: 'asc' } });
  },

  findAll(): Promise<SearchSynonym[]> {
    return prisma.searchSynonym.findMany({ orderBy: { term: 'asc' } });
  },

  /**
   * H2 (A-106): the admin's page of synonyms, by `sort` and `order` (else by term). The term is
   * the key, so it ends every ordering.
   */
  async list(query: ListQuery): Promise<{ items: SearchSynonym[]; total: number }> {
    const ordering: Prisma.SearchSynonymOrderByWithRelationInput[] = query.sort
      ? [{ [sortKey(query.sort, SYNONYM_SORTS)]: query.order }, { term: 'asc' }]
      : [{ term: 'asc' }];
    const [items, total] = await Promise.all([
      prisma.searchSynonym.findMany({ orderBy: ordering, ...skipTake(query) }),
      prisma.searchSynonym.count(),
    ]);
    return { items, total };
  },

  findByTerm(term: string): Promise<SearchSynonym | null> {
    return prisma.searchSynonym.findUnique({ where: { term } });
  },

  /**
   * A-128 (S3) - the synonym, read under its row's lock in the caller's transaction: the audit row
   * of the write that follows records exactly what it replaced.
   */
  async findForUpdate(term: string, tx: Prisma.TransactionClient): Promise<SearchSynonym | null> {
    await tx.$queryRaw`SELECT term FROM SearchSynonym WHERE term = ${term} FOR UPDATE`;
    return tx.searchSynonym.findUnique({ where: { term } });
  },

  /** `client`: the write's own transaction, which also stores its audit row (A-128). */
  upsert(
    term: string,
    data: Omit<Prisma.SearchSynonymCreateInput, 'term'>,
    client: Prisma.TransactionClient = prisma,
  ): Promise<SearchSynonym> {
    return client.searchSynonym.upsert({
      where: { term },
      create: { term, ...data },
      update: data,
    });
  },

  async remove(term: string, client: Prisma.TransactionClient = prisma): Promise<void> {
    await client.searchSynonym.delete({ where: { term } });
  },
};
