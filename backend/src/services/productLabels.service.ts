import { productRepository } from '../repositories/product.repository';

/**
 * UX-71 (BC-62) - pricing rows (price-list items, price rules, tier prices) name the product they
 * are about beside its id, so staff read "Kabir 3-Seater Fabric Sofa (CW-SOF-KABIR)" instead of
 * opening every row. Labelled in two queries per page, never one per row.
 */
export interface ProductLabelFields {
  /** The row's product, or its variant's product; null for a row about neither. */
  productName: string | null;
  productSku: string | null;
  /** The variant's SKU for a row about a variant; null otherwise. */
  variantSku: string | null;
}

export async function withProductLabels<
  T extends { productId: string | null; variantId: string | null },
>(rows: readonly T[]): Promise<(T & ProductLabelFields)[]> {
  const labels = await productRepository.labels(
    rows.flatMap((row) => (row.productId ? [row.productId] : [])),
    rows.flatMap((row) => (row.variantId ? [row.variantId] : [])),
  );

  return rows.map((row) => {
    const variant = row.variantId ? labels.variants.get(row.variantId) : undefined;
    const product = row.productId
      ? labels.products.get(row.productId)
      : variant
        ? { name: variant.productName, sku: variant.productSku }
        : undefined;

    return {
      ...row,
      productName: product?.name ?? null,
      productSku: product?.sku ?? null,
      variantSku: variant?.sku ?? null,
    };
  });
}
