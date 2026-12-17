import { createHash } from 'node:crypto';

import type { Brand, Category, Collection } from '@prisma/client';

import type { SearchEntityType } from '@shared/enums';

import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { search } from '../../container';
import type { SearchDocumentInput } from '../../drivers/search';
import { DEFAULT_LOCALE } from '../../drivers/search';
import { cmsSearchRepository } from '../../repositories/cms.repository';
import { pageRepository } from '../../repositories/page.repository';
import {
  storefrontRepository,
  type ProductForIndex,
} from '../../repositories/storefront.repository';
import { categoryService } from '../../services/category.service';
import { isVariantAvailable } from '../catalog-admin/availability';
import { toPlainText } from '../cms/htmlSanitizer';
import { pageLive } from '../cms/pageLive';
import type { PageSnapshot } from '../cms/pageSnapshot';

import { listingIndexService, type PriceRange } from './listingIndex.service';
import { isFeaturedAt } from './merchandising';

/**
 * Builds the denormalised SearchDocument for every indexable entity.
 *
 * PRICE RULE - the indexed `minPricePaise`/`maxPricePaise` are copied from the catalog's listing
 * index (listingIndex.service), which resolves them through the Prompt 6 pricing facade for the
 * DEFAULT customer group. There is no pricing arithmetic in this file, and prices are computed
 * once per product change for the listing and the search document together.
 *
 * A-054 - nothing here ever empties the index. A rebuild (`reindexAll`) writes every current
 * document over the one it replaces (skipping unchanged checksums unless it is full), then removes
 * only the documents whose entity no longer qualifies, a page at a time in entity id order; so
 * search answers throughout, an interrupted rebuild leaves the previous documents in place, and
 * the job runner's next attempt carries on from where it stopped (`ReindexCheckpoint`). One
 * entity whose document cannot be built or written is named in the outcome and never fails the
 * rest. The daily `search-reconcile` job (`reconcile`) finds the documents missing for what should
 * be findable and those left for what no longer is, and repairs a bounded number a run.
 */

const NO_PRICE: PriceRange = { minPricePaise: null, maxPricePaise: null };

type DocumentPayload = Omit<SearchDocumentInput, 'checksum'>;

function hash(payload: DocumentPayload): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32);
}

function finalise(payload: DocumentPayload): SearchDocumentInput {
  return { ...payload, checksum: hash(payload) };
}

/**
 * The readable words inside a block config, for the page index.
 *
 * Deliberately shallow and forgiving: it pulls the string values a human would read and ignores
 * everything else. A block type this build does not recognise contributes whatever text it has
 * rather than breaking the index.
 */
function blockText(configJson: string): string {
  let config: unknown;
  try {
    config = JSON.parse(configJson);
  } catch {
    return '';
  }

  const READABLE = new Set([
    'html',
    'headline',
    'subheadline',
    'title',
    'subtitle',
    'body',
    'label',
    'caption',
    'quote',
  ]);

  const words: string[] = [];

  const walk = (node: unknown, depth: number): void => {
    if (depth > 6 || node === null || typeof node !== 'object') return;

    if (Array.isArray(node)) {
      for (const entry of node) walk(entry, depth + 1);
      return;
    }

    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (typeof value === 'string' && READABLE.has(key)) {
        words.push(key === 'html' ? toPlainText(value, 4_000) : value);
      } else {
        walk(value, depth + 1);
      }
    }
  };

  walk(config, 0);

  return words.join(' ');
}

function collapse(...parts: (string | null | undefined)[]): string {
  return parts
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Ancestors included: a product in "Fabric Sofas" must be findable by searching "sofas". */
function categoryText(links: ProductForIndex['categories']): string {
  const parts = new Set<string>();

  for (const link of links) {
    parts.add(link.category.name);
    for (const slug of link.category.path.split('/')) {
      if (slug) parts.add(slug.replace(/-/g, ' '));
    }
  }
  return collapse(...parts);
}

function attributeText(product: ProductForIndex): string {
  const parts = new Set<string>();

  for (const row of product.attributeValues) {
    parts.add(row.attribute.name);
    if (row.attributeValue) parts.add(row.attributeValue.label);
    if (row.valueText) parts.add(row.valueText);
  }
  for (const variant of product.variants) {
    for (const row of variant.attributeValues) parts.add(row.attributeValue.label);
  }
  return collapse(...parts);
}

function stockRollup(product: ProductForIndex): boolean {
  if (product.isMadeToOrder) return true;

  return product.variants.some(
    (variant) => variant.isActive && isVariantAvailable(variant, product),
  );
}

/* ------------------------------------------------- the small families' documents */

function categoryPayload(category: Category): DocumentPayload {
  return {
    entityType: 'CATEGORY',
    entityId: category.id,
    title: category.name,
    subtitle: category.shortDescription,
    bodyText: collapse(category.description),
    keywordsText: collapse(category.seoKeywords, category.path.replace(/[-/]/g, ' ')),
    brandText: null,
    categoryText: category.path.replace(/[-/]/g, ' '),
    attributeText: '',
    sku: null,
    slug: category.slug,
    locale: DEFAULT_LOCALE,
    minPricePaise: null,
    maxPricePaise: null,
    inStock: true,
    isActive: category.isActive,
    popularityScore: category.productCountCache,
    boostScore: category.isFeatured ? 5 : 0,
  };
}

function collectionPayload(collection: Collection & { _count: { products: number } }) {
  const payload: DocumentPayload = {
    entityType: 'COLLECTION',
    entityId: collection.id,
    title: collection.name,
    subtitle: null,
    bodyText: collapse(collection.description),
    keywordsText: collection.slug.replace(/-/g, ' '),
    brandText: null,
    categoryText: '',
    attributeText: '',
    sku: null,
    slug: collection.slug,
    locale: DEFAULT_LOCALE,
    minPricePaise: null,
    maxPricePaise: null,
    inStock: true,
    isActive: collection.isActive,
    popularityScore: collection._count.products,
    boostScore: 0,
  };
  return payload;
}

function brandPayload(brand: Brand): DocumentPayload {
  return {
    entityType: 'BRAND',
    entityId: brand.id,
    title: brand.name,
    subtitle: null,
    bodyText: collapse(brand.description),
    keywordsText: brand.slug.replace(/-/g, ' '),
    brandText: brand.name,
    categoryText: '',
    attributeText: '',
    sku: null,
    slug: brand.slug,
    locale: DEFAULT_LOCALE,
    minPricePaise: null,
    maxPricePaise: null,
    inStock: true,
    isActive: brand.isActive,
    popularityScore: 0,
    boostScore: 0,
  };
}

/**
 * Published CMS pages (Prompt B1 Task 4), as their live revision shows them (D3, A-052): site
 * search returning the shipping policy is expected behaviour, and the body is the SANITISED html
 * flattened to text, the copy that actually reaches a reader.
 */
function pagePayload(live: { id: string; viewCount: number; snapshot: PageSnapshot }) {
  const { id, viewCount, snapshot: page } = live;
  const payload: DocumentPayload = {
    entityType: 'PAGE',
    entityId: id,
    title: page.seoTitle ?? page.title,
    subtitle: null,
    bodyText: collapse(
      page.excerpt,
      page.seoDescription,
      ...page.blocks.filter((block) => block.isActive).map((block) => blockText(block.configJson)),
    ).slice(0, 8_000),
    keywordsText: collapse(page.seoKeywords, page.slug.replace(/-/g, ' ')),
    brandText: null,
    categoryText: '',
    attributeText: '',
    sku: null,
    slug: page.slug,
    locale: DEFAULT_LOCALE,
    minPricePaise: null,
    maxPricePaise: null,
    inStock: true,
    // A noIndex page is excluded from search for the same reason it is kept out of the sitemap.
    isActive: !page.noIndex,
    popularityScore: viewCount,
    boostScore: page.type === 'HOME' ? 100 : 0,
  };
  return payload;
}

type IndexableHelpArticle = Awaited<
  ReturnType<typeof cmsSearchRepository.indexableHelpArticles>
>[number];

function helpArticlePayload(article: IndexableHelpArticle): DocumentPayload {
  return {
    entityType: 'HELP_ARTICLE',
    entityId: article.id,
    title: article.seoTitle ?? article.title,
    subtitle: article.category?.name ?? null,
    bodyText: toPlainText(article.bodyHtml, 8_000),
    keywordsText: collapse(article.slug.replace(/-/g, ' '), article.category?.name),
    brandText: null,
    categoryText: collapse(article.category?.name),
    attributeText: '',
    sku: null,
    slug: article.slug,
    locale: DEFAULT_LOCALE,
    minPricePaise: null,
    maxPricePaise: null,
    inStock: true,
    isActive: true,
    popularityScore: article.viewCount,
    boostScore: 0,
  };
}

/* ------------------------------------------------------------ building, writing */

const FAMILIES = ['CATEGORY', 'COLLECTION', 'BRAND', 'PAGE', 'HELP_ARTICLE'] as const;
type Family = (typeof FAMILIES)[number];

const isFamily = (type: SearchEntityType): type is Family =>
  (FAMILIES as readonly string[]).includes(type);

/** A rebuild of everything takes the small families first and the products last. */
export const REBUILD_ORDER: readonly SearchEntityType[] = [...FAMILIES, 'PRODUCT'];

const FAMILY_WORDS: Record<Family, string> = {
  CATEGORY: 'category',
  COLLECTION: 'collection',
  BRAND: 'brand',
  PAGE: 'page',
  HELP_ARTICLE: 'help article',
};

/** One entity's document, or why it could not be built: entities are built one by one. */
interface BuiltEntry {
  id: string;
  /** How the outcome names it: a product's SKU, any other entity's slug. */
  label: string;
  document: SearchDocumentInput | null;
  error: string | null;
}

/** What an outcome keeps of errors: enough to act on, never an unbounded list. */
const MAX_ERRORS = 50;
const MAX_ERROR_LENGTH = 300;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : 'unknown error';

function noteError(errors: string[], type: SearchEntityType, label: string, message: string) {
  if (errors.length >= MAX_ERRORS) return;
  const subject = isFamily(type) ? `${FAMILY_WORDS[type]} ${label}` : label;
  errors.push(`${subject}: ${message}`.slice(0, MAX_ERROR_LENGTH));
}

function buildEach<Row extends { id: string }>(
  rows: Row[],
  label: (row: Row) => string,
  build: (row: Row) => DocumentPayload,
): BuiltEntry[] {
  return rows
    .map((row): BuiltEntry => {
      try {
        return { id: row.id, label: label(row), document: finalise(build(row)), error: null };
      } catch (error) {
        return { id: row.id, label: label(row), document: null, error: messageOf(error) };
      }
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Every entity of a small family that qualifies now, built, in id order. */
async function familyEntries(type: Family, now: Date): Promise<BuiltEntry[]> {
  switch (type) {
    case 'CATEGORY': {
      // A hidden category (or one under a hidden parent) is not findable.
      const live = await categoryService.liveIds();
      const rows = (await storefrontRepository.findIndexableCategories()).filter((category) =>
        live.has(category.id),
      );
      return buildEach(rows, (row) => row.slug, categoryPayload);
    }
    case 'COLLECTION':
      return buildEach(
        await storefrontRepository.findIndexableCollections(),
        (row) => row.slug,
        collectionPayload,
      );
    case 'BRAND':
      return buildEach(
        await storefrontRepository.findIndexableBrands(),
        (row) => row.slug,
        brandPayload,
      );
    case 'PAGE':
      // D3 (A-052): what a live page's revision shows, never the draft an editor is changing.
      return buildEach(await pageLive.snapshots(now), (row) => row.snapshot.slug, pagePayload);
    case 'HELP_ARTICLE':
      return buildEach(
        await cmsSearchRepository.indexableHelpArticles(),
        (row) => row.slug,
        helpArticlePayload,
      );
  }
}

/** The ids of a small family that qualify now: what decides that a document must go. */
async function familyIds(type: Family, now: Date): Promise<Set<string>> {
  switch (type) {
    case 'CATEGORY':
      return categoryService.liveIds();
    case 'COLLECTION':
      return new Set(await storefrontRepository.listIndexableCollectionIds());
    case 'BRAND':
      return new Set(await storefrontRepository.listIndexableBrandIds());
    case 'PAGE':
      return new Set((await pageRepository.listLive(now)).map((row) => row.id));
    case 'HELP_ARTICLE':
      return new Set(await cmsSearchRepository.indexableHelpArticleIds());
  }
}

interface WriteTally {
  written: number;
  failed: number;
}

/**
 * Writes a page of built entries. An entity that could not be built, or whose document the store
 * refuses, is counted and named; the others are written all the same.
 */
async function writeEntries(
  type: SearchEntityType,
  entries: BuiltEntry[],
  force: boolean,
  tally: WriteTally,
  errors: string[],
): Promise<void> {
  for (const entry of entries) {
    if (entry.error === null) continue;
    tally.failed += 1;
    noteError(errors, type, entry.label, entry.error);
  }

  const documents = entries.flatMap((entry) => (entry.document ? [entry.document] : []));
  if (documents.length === 0) return;

  try {
    tally.written += await search.indexMany(documents, { force });
  } catch (error) {
    // One refused document must not fail its page: the page is written again one by one. What the
    // failed attempt wrote is current by then, so outside a full rebuild it is not counted.
    logger.warn({ err: error, entityType: type }, 'search: a page of documents failed; one by one');
    for (const entry of entries) {
      if (!entry.document) continue;
      try {
        if (await search.indexOne(entry.document, { force })) tally.written += 1;
      } catch (entryError) {
        tally.failed += 1;
        noteError(errors, type, entry.label, messageOf(entryError));
      }
    }
  }
}

/** Writes every document of a small family; throws after the others are written if one failed. */
async function writeFamily(type: Family): Promise<number> {
  const entries = await familyEntries(type, new Date());
  const tally: WriteTally = { written: 0, failed: 0 };
  const errors: string[] = [];
  for (let index = 0; index < entries.length; index += env.SEARCH_INDEX_BATCH) {
    await writeEntries(
      type,
      entries.slice(index, index + env.SEARCH_INDEX_BATCH),
      false,
      tally,
      errors,
    );
  }
  // The outbox delivers this again after its back-off: the others are current by then.
  if (tally.failed > 0) {
    throw new Error(`${tally.failed} ${type} search documents could not be written: ${errors[0]}`);
  }
  return tally.written;
}

/**
 * Every document of `type` after `afterId`, a page at a time in entity id order, with the entities
 * that no longer qualify and the moment that was read (`checkedAt`: a document written later knows
 * better and is never removed for it). Products are judged a page at a time; a small family's
 * qualifying ids are read once.
 */
async function eachDocumentPage(
  type: SearchEntityType,
  afterId: string | null,
  take: number,
  visit: (page: {
    ids: string[];
    stale: string[];
    checkedAt: Date;
    lastId: string;
  }) => Promise<void>,
): Promise<void> {
  let cursor = afterId;
  let family: { checkedAt: Date; ids: Set<string> } | null = null;

  for (;;) {
    const documents = await search.listDocuments(type, cursor, take);
    if (documents.length === 0) return;
    const ids = documents.map((document) => document.entityId);

    let checkedAt: Date;
    let live: Set<string>;
    if (isFamily(type)) {
      if (!family) {
        const at = new Date();
        family = { checkedAt: at, ids: await familyIds(type, at) };
      }
      checkedAt = family.checkedAt;
      live = family.ids;
    } else {
      checkedAt = new Date();
      live = new Set(await storefrontRepository.searchableIdsAmong(ids));
    }

    cursor = ids[ids.length - 1]!;
    await visit({ ids, stale: ids.filter((id) => !live.has(id)), checkedAt, lastId: cursor });
  }
}

/** Removes every document of `type` whose entity no longer qualifies; returns how many went. */
async function pruneType(type: SearchEntityType): Promise<number> {
  let removed = 0;
  await eachDocumentPage(type, null, env.SEARCH_INDEX_BATCH, async (page) => {
    if (page.stale.length > 0)
      removed += await search.removeStale(type, page.stale, page.checkedAt);
  });
  return removed;
}

/** One whole-family rebuild at a time: an overlapping older snapshot would prune newer documents. */
function oneAtATime(rebuild: () => Promise<number>): () => Promise<number> {
  let tail: Promise<unknown> = Promise.resolve();
  let queued: Promise<number> | null = null;

  return () => {
    if (queued) return queued;
    const next = tail
      .catch(() => undefined)
      .then(() => {
        queued = null;
        return rebuild();
      });
    queued = next;
    tail = next;
    return next;
  };
}

/** A small family written and then pruned (the outbox's category, collection and brand events). */
async function rebuildFamily(type: Family): Promise<number> {
  let written = 0;
  let failure: unknown = null;
  try {
    written = await writeFamily(type);
  } catch (error) {
    failure = error;
  }
  // The entities that could not be written still qualify, so the prune keeps their documents.
  await pruneType(type);
  if (failure) throw failure;
  return written;
}

/* ----------------------------------------------------------------- the rebuild */

/** What one entity type's part of a rebuild did (BC-71: every type is counted). */
export interface EntityReindexOutcome {
  /** Entities that qualified when the rebuild began. */
  total: number;
  /** Entities it went through: written, already current, or failed. */
  processed: number;
  /** Documents it wrote (an unchanged one is skipped unless the rebuild is full). */
  written: number;
  /** Documents it removed because their entity no longer qualifies. */
  deleted: number;
  /** Entities whose document could not be built or written; they keep the one they had. */
  failed: number;
}

export interface ReindexOutcome extends EntityReindexOutcome {
  /** The failed entities, each with why (at most fifty). */
  errors: string[];
  /** The same counts for each entity type the rebuild covered. */
  entities: Partial<Record<SearchEntityType, EntityReindexOutcome>>;
}

type RebuildStep = 'prices' | 'write' | 'prune';

const stepsOf = (type: SearchEntityType): readonly RebuildStep[] =>
  type === 'PRODUCT' ? ['prices', 'write', 'prune'] : ['write', 'prune'];

const CHECKPOINT_VERSION = 1;

/**
 * Where a rebuild got to, reported after every page it finished: the job form keeps it with the
 * job's progress, so the attempt that runs a job again after its worker died carries on from it.
 */
export interface ReindexCheckpoint {
  version: typeof CHECKPOINT_VERSION;
  /** What the rebuild covers: one entity type, or every one. */
  scope: SearchEntityType | 'ALL';
  full: boolean;
  entityType: SearchEntityType;
  step: RebuildStep;
  /** The last entity id the step finished; it carries on after it. */
  afterId: string | null;
  outcome: ReindexOutcome;
}

export interface ReindexOptions {
  /** Write every document again, even an unchanged one. Nothing is ever cleared first. */
  full?: boolean;
  /** The checkpoint an earlier attempt of this same rebuild reported last. */
  resumeFrom?: unknown;
}

const emptyTally = (): EntityReindexOutcome => ({
  total: 0,
  processed: 0,
  written: 0,
  deleted: 0,
  failed: 0,
});

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

function isTally(value: unknown): value is EntityReindexOutcome {
  if (typeof value !== 'object' || value === null) return false;
  const tally = value as Record<string, unknown>;
  return ['total', 'processed', 'written', 'deleted', 'failed'].every((key) => isCount(tally[key]));
}

/** The checkpoint to carry on from, or null to start over (none, or not this rebuild's). */
function resumable(
  value: unknown,
  scope: SearchEntityType | 'ALL',
  full: boolean,
  types: readonly SearchEntityType[],
): ReindexCheckpoint | null {
  if (value === null || value === undefined) return null;
  const checkpoint = value as Partial<ReindexCheckpoint>;
  const outcome = checkpoint.outcome as Partial<ReindexOutcome> | undefined;
  const outcomeFits =
    isTally(checkpoint.outcome) &&
    Array.isArray(outcome?.errors) &&
    typeof outcome?.entities === 'object' &&
    outcome.entities !== null &&
    Object.values(outcome.entities).every(isTally);
  const fits =
    checkpoint.version === CHECKPOINT_VERSION &&
    checkpoint.scope === scope &&
    checkpoint.full === full &&
    checkpoint.entityType !== undefined &&
    types.includes(checkpoint.entityType) &&
    checkpoint.step !== undefined &&
    stepsOf(checkpoint.entityType).includes(checkpoint.step) &&
    (checkpoint.afterId === null || typeof checkpoint.afterId === 'string') &&
    outcomeFits;

  if (!fits) {
    logger.warn(
      { scope, full },
      'search rebuild: the saved resume point does not fit; starting over',
    );
    return null;
  }
  return structuredClone(checkpoint as ReindexCheckpoint);
}

interface RebuildRun {
  scope: SearchEntityType | 'ALL';
  full: boolean;
  outcome: ReindexOutcome;
  onProgress?: (processed: number, total: number, checkpoint: ReindexCheckpoint) => Promise<void>;
  keepAlive?: () => Promise<void>;
}

function tallyWrite(run: RebuildRun, type: SearchEntityType, entries: number, tally: WriteTally) {
  const counts = (run.outcome.entities[type] ??= emptyTally());
  counts.processed += entries;
  counts.written += tally.written;
  counts.failed += tally.failed;
  run.outcome.processed += entries;
  run.outcome.written += tally.written;
  run.outcome.failed += tally.failed;
}

/** One entity type of a rebuild: (products: re-price,) write every document, prune the rest. */
async function rebuildType(
  type: SearchEntityType,
  start: { step: RebuildStep; afterId: string | null } | null,
  run: RebuildRun,
): Promise<void> {
  const steps = stepsOf(type);
  const first = start ? Math.max(0, steps.indexOf(start.step)) : 0;
  run.outcome.entities[type] ??= emptyTally();

  for (let index = first; index < steps.length; index += 1) {
    const step = steps[index]!;
    const from = index === first ? (start?.afterId ?? null) : null;
    const done = async (afterId: string): Promise<void> => {
      if (run.onProgress) {
        await run.onProgress(run.outcome.processed, run.outcome.total, {
          version: CHECKPOINT_VERSION,
          scope: run.scope,
          full: run.full,
          entityType: type,
          step,
          afterId,
          outcome: structuredClone(run.outcome),
        });
      }
      if (run.keepAlive) await run.keepAlive();
    };

    if (step === 'prices') {
      // Prices first, into the catalog's own index; the documents below copy them.
      await listingIndexService.rebuildAll(done, from);
    } else if (step === 'write') {
      await writeStep(type, from, run, done);
    } else {
      await eachDocumentPage(type, from, env.SEARCH_INDEX_BATCH, async (page) => {
        if (page.stale.length > 0) {
          const went = await search.removeStale(type, page.stale, page.checkedAt);
          run.outcome.entities[type]!.deleted += went;
          run.outcome.deleted += went;
        }
        await done(page.lastId);
      });
    }
  }
}

async function writeStep(
  type: SearchEntityType,
  afterId: string | null,
  run: RebuildRun,
  done: (afterId: string) => Promise<void>,
): Promise<void> {
  if (!isFamily(type)) {
    // Keyset on the id, strictly after the last page (A-206 class): a product unpublished while
    // this runs leaves the filter without the page after it skipping anything.
    let cursor = afterId;
    for (;;) {
      const batch = await storefrontRepository.findIndexable(cursor, env.SEARCH_INDEX_BATCH);
      if (batch.length === 0) return;
      const entries = await searchIndexerService.productEntries(batch);
      const tally: WriteTally = { written: 0, failed: 0 };
      await writeEntries(type, entries, run.full, tally, run.outcome.errors);
      tallyWrite(run, type, entries.length, tally);
      cursor = batch[batch.length - 1]!.id;
      await done(cursor);
    }
  }

  const entries = (await familyEntries(type, new Date())).filter(
    (entry) => afterId === null || entry.id > afterId,
  );
  for (let index = 0; index < entries.length; index += env.SEARCH_INDEX_BATCH) {
    const page = entries.slice(index, index + env.SEARCH_INDEX_BATCH);
    const tally: WriteTally = { written: 0, failed: 0 };
    await writeEntries(type, page, run.full, tally, run.outcome.errors);
    tallyWrite(run, type, page.length, tally);
    await done(page[page.length - 1]!.id);
  }
}

/* -------------------------------------------------------------- the reconciler */

/** What the reconciler found and did for one entity type. */
export interface ReconcileEntityRun {
  /** Entities that qualify, each looked up in the index. */
  checked: number;
  /** Of them, without a document. */
  missing: number;
  /** Missing documents written. */
  repaired: number;
  /** Documents whose entity no longer qualifies. */
  orphaned: number;
  /** Orphaned documents removed. */
  removed: number;
  /** Missing documents that could not be built or written. */
  failed: number;
}

export interface SearchReconcileRun extends ReconcileEntityRun {
  /** The run stopped at its time before it had looked at everything; the next run starts over. */
  unfinished: boolean;
  entities: Partial<Record<SearchEntityType, ReconcileEntityRun>>;
  errors: string[];
}

export interface ReconcileOptions {
  /** Entities or documents read at a time. */
  batchSize?: number;
  /** Repairs per entity type and run, of each kind; past it a run only counts. */
  maxRepairs?: number;
  keepAlive?: () => Promise<void>;
  /** `Date.now()` past which the run stops between pages (`unfinished`). */
  stopAt?: number;
}

/** A reconcile run's own time is up. */
class OutOfTime extends Error {}

const DEFAULT_MAX_REPAIRS = 1_000;

/* ------------------------------------------------------------------- the service */

export const searchIndexerService = {
  async buildProductDocument(
    product: ProductForIndex,
    prices: PriceRange = NO_PRICE,
    live?: Set<string>,
  ): Promise<SearchDocumentInput> {
    const { minPricePaise, maxPricePaise } = prices;
    // A hidden category must not keep making its products findable under its name.
    const liveCategories = live ?? (await categoryService.liveIds());

    return finalise({
      entityType: 'PRODUCT',
      entityId: product.id,
      title: product.name,
      subtitle: product.subtitle,
      bodyText: collapse(product.shortDescription, product.description),
      keywordsText: collapse(
        product.searchKeywords,
        product.seoKeywords,
        ...product.variants.map((variant) => variant.sku),
      ),
      brandText: product.brand?.name ?? null,
      categoryText: categoryText(
        product.categories.filter((link) => liveCategories.has(link.categoryId)),
      ),
      attributeText: attributeText(product),
      sku: product.sku,
      slug: product.slug,
      locale: DEFAULT_LOCALE,
      minPricePaise,
      maxPricePaise,
      inStock: stockRollup(product),
      isActive: true,
      popularityScore: product.soldCount,
      // `featuredUntil` in the past: no longer featured. The reconciler reindexes at the boundary.
      boostScore: (isFeaturedAt(product, new Date()) ? 10 : 0) + (product.isBestSeller ? 5 : 0),
    });
  },

  /**
   * A page of products' documents, each built on its own from the prices in the listing index: a
   * product whose document cannot be built is named, and the others are built all the same.
   */
  async productEntries(products: ProductForIndex[]): Promise<BuiltEntry[]> {
    if (products.length === 0) return [];
    const [prices, live] = await Promise.all([
      listingIndexService.read(products.map((product) => product.id)),
      categoryService.liveIds(),
    ]);

    const entries: BuiltEntry[] = [];
    for (const product of products) {
      try {
        entries.push({
          id: product.id,
          label: product.sku,
          document: await this.buildProductDocument(product, prices.get(product.id), live),
          error: null,
        });
      } catch (error) {
        entries.push({
          id: product.id,
          label: product.sku,
          document: null,
          error: messageOf(error),
        });
      }
    }
    return entries;
  },

  /**
   * `reprice: false` when nothing price-relevant moved (stock, sales counts): the listing index
   * row is reused instead of quoting every variant again.
   */
  async indexProduct(productId: string, options: { reprice?: boolean } = {}): Promise<boolean> {
    const reuse =
      options.reprice === false
        ? (await listingIndexService.read([productId])).get(productId)
        : null;
    const prices = reuse ?? (await listingIndexService.refresh(productId)) ?? NO_PRICE;

    const product = await storefrontRepository.findIndexableById(productId);

    // Unpublished, archived or soft-deleted: the document must disappear, not go stale.
    if (!product) {
      await search.remove('PRODUCT', productId);
      return true;
    }

    return search.indexOne(await this.buildProductDocument(product, prices));
  },

  async removeProduct(productId: string): Promise<void> {
    await search.remove('PRODUCT', productId);
  },

  /**
   * Documents for many products at once, from the prices already in the listing index (the caller
   * refreshed them): one read per batch instead of two queries a product.
   */
  async indexProducts(productIds: string[]): Promise<number> {
    let written = 0;
    for (let index = 0; index < productIds.length; index += env.SEARCH_INDEX_BATCH) {
      const ids = productIds.slice(index, index + env.SEARCH_INDEX_BATCH);
      const [products, prices, live] = await Promise.all([
        storefrontRepository.findIndexableByIds(ids),
        listingIndexService.read(ids),
        categoryService.liveIds(),
      ]);

      const indexable = new Set(products.map((product) => product.id));
      for (const id of ids) if (!indexable.has(id)) await search.remove('PRODUCT', id);

      const documents = await Promise.all(
        products.map((product) => this.buildProductDocument(product, prices.get(product.id), live)),
      );
      written += await search.indexMany(documents);
    }
    return written;
  },

  indexCategories: oneAtATime(() => rebuildFamily('CATEGORY')),

  indexCollections: oneAtATime(() => rebuildFamily('COLLECTION')),

  indexBrands: oneAtATime(() => rebuildFamily('BRAND')),

  /** Published CMS pages, from their live revisions (D3); `pruneContent` drops withdrawn ones. */
  indexPages(): Promise<number> {
    return writeFamily('PAGE');
  },

  /** Published help articles, from their sanitised html; `pruneContent` drops withdrawn ones. */
  indexHelpArticles(): Promise<number> {
    return writeFamily('HELP_ARTICLE');
  },

  /** Drops indexed content that is no longer published, a page at a time. */
  async pruneContent(): Promise<number> {
    return (await pruneType('PAGE')) + (await pruneType('HELP_ARTICLE'));
  },

  /**
   * A-054 - rebuilds the documents of one entity type, or of every one (`REBUILD_ORDER`), without
   * ever emptying the index: each type's current documents are written over the ones they replace
   * (an unchanged one is skipped unless `full`), then the documents whose entity no longer
   * qualifies are removed; products are re-priced into the listing index first. In pages of
   * `SEARCH_INDEX_BATCH` in id order; after each page `onProgress` hears the counts and the
   * checkpoint to carry on from, and `keepAlive` runs (the job's lease). `resumeFrom`: the last
   * checkpoint an earlier attempt of the same rebuild reported.
   */
  async reindexAll(
    entityType?: SearchEntityType,
    onProgress?: (processed: number, total: number, checkpoint: ReindexCheckpoint) => Promise<void>,
    keepAlive?: () => Promise<void>,
    options: ReindexOptions = {},
  ): Promise<ReindexOutcome> {
    const types = entityType ? [entityType] : REBUILD_ORDER;
    const scope = entityType ?? 'ALL';
    const full = options.full ?? false;
    const resume = resumable(options.resumeFrom, scope, full, types);

    let outcome: ReindexOutcome;
    if (resume) {
      outcome = resume.outcome;
    } else {
      outcome = { ...emptyTally(), errors: [], entities: {} };
      for (const type of types) {
        const total = isFamily(type)
          ? (await familyIds(type, new Date())).size
          : await storefrontRepository.countIndexable();
        outcome.entities[type] = { ...emptyTally(), total };
        outcome.total += total;
      }
    }

    const run: RebuildRun = {
      scope,
      full,
      outcome,
      ...(onProgress ? { onProgress } : {}),
      ...(keepAlive ? { keepAlive } : {}),
    };

    let reached = resume === null;
    for (const type of types) {
      if (!reached && type !== resume!.entityType) continue;
      const start = reached ? null : { step: resume!.step, afterId: resume!.afterId };
      reached = true;
      await rebuildType(type, start, run);
    }
    return outcome;
  },

  /**
   * A-054 - the `search-reconcile` job: for each entity type, the entities that qualify but have no
   * document are indexed, and the documents whose entity no longer qualifies are removed (never
   * one written after that was read), at most `maxRepairs` of each kind per type and run; past it,
   * and past `stopAt`, a run only counts. What it found is its result, per entity type.
   */
  async reconcile(options: ReconcileOptions = {}): Promise<SearchReconcileRun> {
    const take = options.batchSize ?? env.SEARCH_INDEX_BATCH;
    const cap = options.maxRepairs ?? DEFAULT_MAX_REPAIRS;
    const run: SearchReconcileRun = {
      checked: 0,
      missing: 0,
      repaired: 0,
      orphaned: 0,
      removed: 0,
      failed: 0,
      unfinished: false,
      entities: {},
      errors: [],
    };

    const between = async (): Promise<void> => {
      if (options.stopAt !== undefined && Date.now() >= options.stopAt) throw new OutOfTime();
      if (options.keepAlive) await options.keepAlive();
    };

    /** Writes the missing ones among `entries`, within the type's repairs. */
    const repair = async (
      type: SearchEntityType,
      counts: ReconcileEntityRun,
      missing: BuiltEntry[],
    ): Promise<void> => {
      const room = Math.max(0, cap - counts.repaired - counts.failed);
      const now = missing.slice(0, room);
      if (now.length === 0) return;
      const tally: WriteTally = { written: 0, failed: 0 };
      await writeEntries(type, now, false, tally, run.errors);
      counts.repaired += tally.written;
      counts.failed += tally.failed;
    };

    try {
      for (const type of REBUILD_ORDER) {
        const counts: ReconcileEntityRun = {
          checked: 0,
          missing: 0,
          repaired: 0,
          orphaned: 0,
          removed: 0,
          failed: 0,
        };
        run.entities[type] = counts;

        if (isFamily(type)) {
          const entries = await familyEntries(type, new Date());
          for (let index = 0; index < entries.length; index += take) {
            await between();
            const page = entries.slice(index, index + take);
            const present = await search.indexedIds(
              type,
              page.map((entry) => entry.id),
            );
            const missing = page.filter((entry) => !present.has(entry.id));
            counts.checked += page.length;
            counts.missing += missing.length;
            await repair(type, counts, missing);
          }
        } else {
          let cursor: string | null = null;
          for (;;) {
            await between();
            const ids: string[] = await storefrontRepository.listIndexableIdsAfter(cursor, take);
            if (ids.length === 0) break;
            const present = await search.indexedIds(type, ids);
            const missingIds = ids.filter((id) => !present.has(id));
            counts.checked += ids.length;
            counts.missing += missingIds.length;
            const room = Math.max(0, cap - counts.repaired - counts.failed);
            if (missingIds.length > 0 && room > 0) {
              const rows = await storefrontRepository.findIndexableByIds(missingIds.slice(0, room));
              await repair(type, counts, await this.productEntries(rows));
            }
            cursor = ids[ids.length - 1]!;
          }
        }

        await eachDocumentPage(type, null, take, async (page) => {
          await between();
          counts.orphaned += page.stale.length;
          const room = Math.max(0, cap - counts.removed);
          if (page.stale.length > 0 && room > 0) {
            counts.removed += await search.removeStale(
              type,
              page.stale.slice(0, room),
              page.checkedAt,
            );
          }
        });
      }
    } catch (error) {
      if (!(error instanceof OutOfTime)) throw error;
      run.unfinished = true;
    }

    for (const counts of Object.values(run.entities)) {
      run.checked += counts.checked;
      run.missing += counts.missing;
      run.repaired += counts.repaired;
      run.orphaned += counts.orphaned;
      run.removed += counts.removed;
      run.failed += counts.failed;
    }
    if (run.missing > 0 || run.orphaned > 0) {
      // Something wrote the catalogue or the content without its search document following.
      logger.warn(
        {
          missing: run.missing,
          repaired: run.repaired,
          orphaned: run.orphaned,
          removed: run.removed,
          failed: run.failed,
        },
        'search reconcile found documents out of step with what is findable',
      );
    }
    return run;
  },
};
