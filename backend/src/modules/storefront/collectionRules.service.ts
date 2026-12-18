import type { Prisma } from '@prisma/client';

import type { CollectionRuleField, CollectionRuleOperator } from '@shared/enums';
import type { CollectionRules } from '@shared/schemas/catalogAdmin';
import { collectionRulesSchema } from '@shared/schemas/catalogAdmin';
import type { CollectionEvaluationDto } from '@shared/types/storefront';

import { logger } from '../../config/logger';
import { catalogOutbox } from '../../events/catalogOutbox';
import { runInTransaction } from '../../events/outbox';
import { browsableWhere, storefrontRepository } from '../../repositories/storefront.repository';
import { AppError } from '../../utils/AppError';
import { jsonColumn } from '../../utils/jsonColumn';
import { auditService, type StatusActor } from '../auth/audit.service';
import { catalogCacheService } from '../catalog-admin/catalogCache.service';

import { loadMerchandising } from './merchandising';

/**
 * Evaluates AUTOMATIC collections.
 *
 * The rule tree is COMPILED to a Prisma `where` object — there is no `eval`, no string
 * concatenation and no raw SQL anywhere in this file. A field outside the whitelist or an operator
 * outside the enum cannot reach this code because Zod rejects it at the boundary, and the compiler
 * below still refuses it a second time.
 */

const rulesColumn = jsonColumn<CollectionRules>(undefined, 'Collection.rulesJson');

type RuleValue = string | number | boolean | (string | number)[];

function asArray(value: RuleValue): (string | number)[] {
  if (!Array.isArray(value)) {
    throw AppError.validation('This operator needs a list of values', { value });
  }
  return value;
}

function asNumber(value: RuleValue): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    throw AppError.validation('This operator needs a number', { value });
  }
  return parsed;
}

function asString(value: RuleValue): string {
  if (typeof value !== 'string') {
    throw AppError.validation('This operator needs a string', { value });
  }
  return value;
}

/** Scalar Product columns a rule may compare directly. */
const DIRECT_COLUMNS: Partial<Record<CollectionRuleField, keyof Prisma.ProductWhereInput>> = {
  brandId: 'brandId',
  taxClassId: 'taxClassId',
  basePricePaise: 'basePricePaise',
  compareAtPricePaise: 'compareAtPricePaise',
  productType: 'productType',
  searchKeywords: 'searchKeywords',
  createdAt: 'createdAt',
  isFeatured: 'isFeatured',
  isNewArrival: 'isNewArrival',
  isBestSeller: 'isBestSeller',
  isSpecialCollection: 'isSpecialCollection',
  isMadeToOrder: 'isMadeToOrder',
  soldCount: 'soldCount',
  ratingAvgBp: 'ratingAvgBp',
};

function scalarCondition(
  operator: CollectionRuleOperator,
  value: RuleValue,
): Prisma.IntFilter | Prisma.StringFilter | boolean | string | number | object {
  switch (operator) {
    case 'EQUALS':
      return typeof value === 'boolean' ? value : { equals: value as string | number };
    case 'NOT_EQUALS':
      return { not: value as string | number };
    case 'GREATER_THAN':
      return { gt: asNumber(value) };
    case 'GREATER_OR_EQUAL':
      return { gte: asNumber(value) };
    case 'LESS_THAN':
      return { lt: asNumber(value) };
    case 'LESS_OR_EQUAL':
      return { lte: asNumber(value) };
    case 'BETWEEN': {
      const [from, to] = asArray(value);
      return { gte: asNumber(from as number), lte: asNumber(to as number) };
    }
    case 'CONTAINS':
      return { contains: asString(value) };
    case 'STARTS_WITH':
      return { startsWith: asString(value) };
    case 'IN':
      return { in: asArray(value) };
    case 'NOT_IN':
      return { notIn: asArray(value) };
    default:
      throw AppError.validation(`Unsupported operator "${String(operator)}"`);
  }
}

/** When a rule is judged: "new arrival" and "featured" depend on the clock and a setting. */
export interface RuleContext {
  now: Date;
  newArrivalSince: Date | null;
}

/** The same judgement as merchandising.ts and the listing SQL (listing.repository). */
function effectiveFact(
  field: 'isNewArrival' | 'isFeatured',
  context: RuleContext,
): Prisma.ProductWhereInput {
  if (field === 'isFeatured') {
    return {
      isFeatured: true,
      OR: [{ featuredUntil: null }, { featuredUntil: { gt: context.now } }],
    };
  }

  const since = context.newArrivalSince;
  if (!since) return { isNewArrival: true };
  return {
    OR: [
      { isNewArrival: true },
      { publishedAt: { gte: since } },
      { publishedAt: null, createdAt: { gte: since } },
    ],
  };
}

function compileRule(
  rule: {
    field: CollectionRuleField;
    operator: CollectionRuleOperator;
    value: RuleValue;
  },
  context: RuleContext,
): Prisma.ProductWhereInput {
  const { field, operator, value } = rule;

  if (
    (field === 'isNewArrival' || field === 'isFeatured') &&
    (operator === 'EQUALS' || operator === 'NOT_EQUALS') &&
    typeof value === 'boolean'
  ) {
    const fact = effectiveFact(field, context);
    return value === (operator === 'EQUALS') ? fact : { NOT: fact };
  }

  const column = DIRECT_COLUMNS[field];
  if (column) {
    return { [column]: scalarCondition(operator, value) } as Prisma.ProductWhereInput;
  }

  switch (field) {
    case 'categoryId': {
      const ids = operator === 'IN' || operator === 'NOT_IN' ? asArray(value) : [value];
      const some = { categoryId: { in: ids.map(String) } };
      return operator === 'NOT_IN' || operator === 'NOT_EQUALS'
        ? { categories: { none: some } }
        : { categories: { some } };
    }
    case 'categoryPath': {
      const path = asString(value);
      return {
        categories: {
          some: {
            category: {
              OR: [{ path }, { path: { startsWith: `${path}/` } }],
            },
          },
        },
      };
    }
    case 'attributeValueId': {
      const ids = (operator === 'IN' || operator === 'NOT_IN' ? asArray(value) : [value]).map(
        String,
      );
      const clause: Prisma.ProductWhereInput = {
        OR: [
          { attributeValues: { some: { attributeValueId: { in: ids } } } },
          {
            variants: {
              some: {
                deletedAt: null,
                attributeValues: { some: { attributeValueId: { in: ids } } },
              },
            },
          },
        ],
      };
      return operator === 'NOT_IN' || operator === 'NOT_EQUALS' ? { NOT: clause } : clause;
    }
    case 'tags':
      return { searchKeywords: { contains: asString(value) } };
    case 'stockStatus': {
      const statuses = (operator === 'IN' ? asArray(value) : [value]).map(String);
      return {
        variants: { some: { deletedAt: null, isActive: true, stockStatus: { in: statuses } } },
      };
    }
    default:
      throw AppError.validation(`Unsupported rule field "${String(field)}"`);
  }
}

export function compileRules(
  rules: CollectionRules,
  context: RuleContext,
): Prisma.ProductWhereInput {
  const groups = rules.groups.map((group) => {
    const clauses = group.rules.map((rule) => compileRule(rule, context));
    return group.match === 'ANY' ? { OR: clauses } : { AND: clauses };
  });

  // AND, not a spread: both sides carry an `OR`, and a spread let an ANY rule replace the
  // publishedAt clause, which put scheduled products into automatic collections.
  return {
    AND: [browsableWhere(context.now), rules.match === 'ANY' ? { OR: groups } : { AND: groups }],
  };
}

export const collectionRulesService = {
  parse(rulesJson: string | null): CollectionRules | null {
    if (!rulesJson) return null;

    const raw = rulesColumn.parseOrNull(rulesJson);
    if (!raw) return null;

    const parsed = collectionRulesSchema.safeParse(raw);
    if (!parsed.success) {
      throw AppError.validation('The stored collection rules are not valid', {
        issues: parsed.error.issues,
      });
    }
    return parsed.data;
  },

  /** Dry run for the admin: how many products match, plus a sample, without writing anything. */
  async preview(
    rules: CollectionRules,
    sampleSize: number,
  ): Promise<{ matched: number; sample: { id: string; sku: string; name: string }[] }> {
    const where = compileRules(rules, await loadMerchandising());

    const [matched, sample] = await Promise.all([
      storefrontRepository.countMatching(where),
      storefrontRepository.findMatchingSample(where, sampleSize),
    ]);

    return { matched, sample };
  },

  /**
   * Materialises CollectionProduct rows for one AUTOMATIC collection.
   *
   * Manual position overrides survive: a product that is still matched keeps the position it had.
   * MANUAL collections are never touched. `quiet` (the reconciler's periodic pass): caches and
   * listeners only hear about it when the membership actually changed. `actor` (A-128): a staff
   * evaluation's audit row commits with the membership it writes.
   */
  async evaluate(
    collectionId: string,
    options: { quiet?: boolean; actor?: StatusActor } = {},
  ): Promise<CollectionEvaluationDto> {
    const collection = await storefrontRepository.findCollectionById(collectionId);
    if (!collection) throw AppError.notFound('Collection not found', { collectionId });

    if (collection.type !== 'AUTOMATIC') {
      throw AppError.badRequest(
        'Only AUTOMATIC collections can be evaluated',
        'COLLECTION_NOT_AUTOMATIC',
        { collectionId, type: collection.type },
      );
    }

    const rules = this.parse(collection.rulesJson);
    if (!rules) {
      throw AppError.badRequest(
        'This collection has no rules to evaluate',
        'COLLECTION_RULES_MISSING',
        { collectionId },
      );
    }

    const matchedIds = await storefrontRepository.findMatchingIds(
      compileRules(rules, await loadMerchandising()),
      rules.limit,
    );
    const evaluatedAt = new Date();
    const announces = (outcome: { added: number; removed: number }) =>
      !options.quiet || outcome.added > 0 || outcome.removed > 0;
    // A-129: the membership and what it announces (the collection's documents) commit together.
    const outcome = await runInTransaction(async (tx) => {
      const synced = await storefrontRepository.syncCollectionMembers(
        collectionId,
        matchedIds,
        evaluatedAt,
        tx,
      );
      if (announces(synced)) {
        await catalogOutbox.collection(tx, { type: 'Collection', id: collectionId }, 'evaluated');
      }
      if (options.actor) {
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'Collection',
          entityId: collectionId,
          entityLabel: collection.name,
          actor: options.actor,
          meta: {
            evaluated: evaluatedAt.toISOString(),
            matched: matchedIds.length,
            added: synced.added,
            removed: synced.removed,
          },
        });
      }
      return synced;
    });

    if (announces(outcome)) await catalogCacheService.invalidateCollection();

    return {
      collectionId,
      slug: collection.slug,
      matched: matchedIds.length,
      added: outcome.added,
      removed: outcome.removed,
      kept: outcome.kept,
      evaluatedAt: evaluatedAt.toISOString(),
    };
  },

  /**
   * Every AUTOMATIC collection, in one pass. Run at seed time, on demand and by the job runner
   * (A-132), which renews its lease (`keepAlive`) and records progress between collections. One
   * collection's failure is logged (and handed to `failed`) and never stops the others.
   */
  async evaluateAll(
    hooks: {
      keepAlive?: () => Promise<void>;
      progress?: (processed: number, total: number) => Promise<void>;
      failed?: (collectionId: string, error: unknown) => void;
      /** A-128: a staff run - each collection's evaluation commits with its own audit row. */
      actor?: StatusActor;
    } = {},
  ): Promise<CollectionEvaluationDto[]> {
    const collections = await storefrontRepository.findAutomaticCollectionIds();

    const results: CollectionEvaluationDto[] = [];
    for (const [index, collection] of collections.entries()) {
      try {
        results.push(await this.evaluate(collection.id, hooks.actor ? { actor: hooks.actor } : {}));
      } catch (error) {
        logger.warn({ err: error, collectionId: collection.id }, 'collection evaluation failed');
        hooks.failed?.(collection.id, error);
      }
      await hooks.progress?.(index + 1, collections.length);
      await hooks.keepAlive?.();
    }
    return results;
  },
};
