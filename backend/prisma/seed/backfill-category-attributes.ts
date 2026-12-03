import { prisma } from '../../src/config/prisma';
import { attributeAdminService } from '../../src/modules/catalog-admin/attribute.admin.service';

import { CATEGORY_ATTRIBUTE_OVERRIDES, CATEGORY_TREE, type SeedCategory } from './data/categories';

/**
 * BC-22: a database seeded before a category declared an attribute keeps the category without that
 * link (04-categories links only categories it creates), so seed products holding the spec fail the
 * publish gate. This adds the links the seed tree declares and the database lacks; it never
 * changes or removes an existing link. Note: it re-adds a declared link an admin removed on purpose.
 */

export interface MissingCategoryAttribute {
  categorySlug: string;
  attributeCode: string;
}

export interface CategoryAttributeBackfill {
  missing: MissingCategoryAttribute[];
  created: number;
}

export async function backfillCategoryAttributes(
  apply: boolean,
): Promise<CategoryAttributeBackfill> {
  const missing: MissingCategoryAttribute[] = [];
  let created = 0;

  const walk = async (nodes: SeedCategory[]): Promise<void> => {
    for (const node of nodes) {
      const category = await prisma.category.findFirst({
        where: { slug: node.slug, deletedAt: null },
        select: { id: true },
      });

      if (category) {
        const overrides = CATEGORY_ATTRIBUTE_OVERRIDES[node.slug] ?? [];
        const codes = [...new Set([...(node.attributes ?? []), ...overrides.map((o) => o.code)])];

        for (const [index, code] of codes.entries()) {
          const attribute = await prisma.attribute.findFirst({
            where: { code, deletedAt: null },
            select: { id: true, isVariantDefining: true },
          });
          if (!attribute) continue;

          const link = await prisma.categoryAttribute.findUnique({
            where: {
              categoryId_attributeId: { categoryId: category.id, attributeId: attribute.id },
            },
            select: { id: true },
          });
          if (link) continue;

          missing.push({ categorySlug: node.slug, attributeCode: code });
          if (!apply) continue;

          await attributeAdminService.upsertCategoryAttribute(category.id, {
            attributeId: attribute.id,
            isRequired: overrides.find((entry) => entry.code === code)?.isRequired ?? false,
            isVariantDefining: attribute.isVariantDefining,
            isFilterable: true,
            position: index + 1,
          });
          created += 1;
        }
      }

      if (node.children?.length) await walk(node.children);
    }
  };

  await walk(CATEGORY_TREE);
  return { missing, created };
}
