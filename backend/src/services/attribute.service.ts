import type { AttributeDataType, AttributeInput } from '@shared/enums';
import type { AttributeListQuery } from '@shared/schemas/catalog';
import type { AttributeDto } from '@shared/types/catalog';

import {
  attributeRepository,
  type AttributeWithValues,
} from '../repositories/attribute.repository';
import { sortKey, type PageResult } from '../repositories/helpers';

import { categoryAttributeService, toAttributeValueDto } from './categoryAttribute.service';

/**
 * H2 (A-106): a category's inherited set is resolved in memory, so it is sorted there, by one of
 * these; without `sort` it keeps the category's own order.
 */
const RESOLVED_SORTS = ['code', 'name', 'position'] as const;

function sortResolved<T extends { id: string; code: string; name: string; position: number }>(
  rows: T[],
  query: AttributeListQuery,
): T[] {
  if (!query.sort) return rows;
  const key = sortKey(query.sort, RESOLVED_SORTS);
  const direction = query.order === 'asc' ? 1 : -1;

  return [...rows].sort((a, b) => {
    const left = a[key];
    const right = b[key];
    const compared =
      typeof left === 'number' && typeof right === 'number'
        ? left - right
        : String(left).localeCompare(String(right));
    return direction * compared || a.id.localeCompare(b.id);
  });
}

export function toAttributeDto(attribute: AttributeWithValues): AttributeDto {
  return {
    id: attribute.id,
    code: attribute.code,
    name: attribute.name,
    groupCode: attribute.group?.code ?? null,
    groupName: attribute.group?.name ?? null,
    inputType: attribute.inputType as AttributeInput,
    dataType: attribute.dataType as AttributeDataType,
    unit: attribute.unit,
    isVariantDefining: attribute.isVariantDefining,
    isFilterable: attribute.isFilterable,
    isSearchable: attribute.isSearchable,
    isRequired: attribute.isRequired,
    isComparable: attribute.isComparable,
    showInSwatch: attribute.showInSwatch,
    position: attribute.position,
    helpText: attribute.helpText,
    values: attribute.values.map(toAttributeValueDto),
  };
}

export const attributeService = {
  /**
   * Without `categorySlug` this lists the global attribute dictionary; with it, the list is the
   * inherited set resolved for that category (so a child shows everything its ancestors define).
   */
  async list(query: AttributeListQuery): Promise<PageResult<AttributeDto>> {
    if (query.categorySlug) {
      const resolved = await categoryAttributeService.resolveForCategorySlug(query.categorySlug);
      const filtered = sortResolved(
        query.filterableOnly
          ? resolved.filter((attribute) => attribute.isFilterableForCategory)
          : resolved,
        query,
      );

      const start = (query.page - 1) * query.limit;
      return {
        items: filtered.slice(start, start + query.limit),
        total: filtered.length,
        page: query.page,
        limit: query.limit,
      };
    }

    const page = await attributeRepository.list(query, { filterableOnly: query.filterableOnly });
    return { ...page, items: page.items.map(toAttributeDto) };
  },
};
