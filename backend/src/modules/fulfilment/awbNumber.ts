/**
 * The spellings a docket somebody types may be stored in. `Shipment.awbNumber` compares bytes
 * (utf8mb4_bin, `db/caseSensitiveColumns.ts`), so a lookup must name the stored spelling exactly.
 *
 * Since B4 a docket is stored trimmed and upper-cased (`awbNumberSchema`): that spelling first. One
 * stored before B4 kept the case it was typed in, so the number as typed (trimmed) is looked for
 * too, and such a docket is found when typed as it was stored. One spelling when the two agree.
 */
export function awbSpellings(typed: string): string[] {
  const asTyped = typed.trim();
  const stored = asTyped.toUpperCase();
  return stored === asTyped ? [stored] : [stored, asTyped];
}
