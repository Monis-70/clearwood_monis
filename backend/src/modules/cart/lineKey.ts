import { createHash } from 'node:crypto';

import { parseOptions } from './cartPricing.service';

/**
 * RULE 2 — a cart line is identified by a deterministic key, not by a row id.
 *
 * `sha256(productId | variantId ?? '' | sortedOptionValueIds | customizationHash ?? '')`
 *
 * Sorting the option ids is what makes the key stable: the same configuration arriving with its
 * attributes in a different order must land on the same line. The trailing customization segment is
 * reserved for Prompt 11, so adding a configurator changes neither this formula nor the schema.
 */

/**
 * JSON with the keys of every object sorted, at every depth: equal values give equal text,
 * whatever order their keys arrived in. For an object whose values hold no object this is exactly
 * what the hash read before A-094, so such a customization keeps its key.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value
      .map((item) =>
        item === undefined || typeof item === 'function' ? 'null' : canonicalJson(item),
      )
      .join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined && typeof record[key] !== 'function')
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * A-094 - every key at every depth is part of the hash: two made-to-order configurations that
 * differ only inside a nested object (`{ dims: { width: 180 } }`, `{ dims: { width: 240 } }`) are two
 * lines. (It used to pass the top-level keys as JSON.stringify's allowlist, which dropped every
 * nested key no top-level key shared.)
 */
export function hashCustomization(customization: unknown): string | null {
  if (customization === null || customization === undefined) return null;
  return createHash('sha256').update(canonicalJson(customization)).digest('hex').slice(0, 32);
}

export function buildLineKey(input: {
  productId: string;
  variantId?: string | null;
  optionValueIds?: string[];
  customizationHash?: string | null;
}): string {
  const parts = [
    input.productId,
    input.variantId ?? '',
    [...(input.optionValueIds ?? [])].sort().join(','),
    input.customizationHash ?? '',
  ];

  return createHash('sha256').update(parts.join('|')).digest('hex');
}

/**
 * A-094 - a stored line's key as the formula makes it today. A line with a customization written
 * before A-094 may hold a key hashed without its nested keys: this is the key it should have, so a
 * line already in a cart is found (and re-keyed) rather than split when the same thing is added.
 */
export function canonicalKeyOf(line: {
  lineKey: string;
  productId: string;
  variantId: string | null;
  selectedOptionsJson: string | null;
  customizationJson: string | null;
}): string {
  if (!line.customizationJson) return line.lineKey;

  let customization: unknown;
  try {
    customization = JSON.parse(line.customizationJson);
  } catch {
    return line.lineKey;
  }
  return buildLineKey({
    productId: line.productId,
    variantId: line.variantId,
    optionValueIds: parseOptions(line.selectedOptionsJson),
    customizationHash: hashCustomization(customization),
  });
}
