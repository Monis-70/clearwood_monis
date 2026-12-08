/**
 * Node version ranges as `engines.node` writes them (`>=22.12.0`, `^18 || ^20 || >= 21`), compared
 * x.y.z. One implementation for `npm run preflight` (does this Node run the app?) and
 * `tests/dependencies.test.ts` (does the declared floor meet every runtime dependency's?).
 */

type Version = [number, number, number];

function parse(raw: string): Version | null {
  const match = /^v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/.exec(raw.trim());
  if (!match) return null;
  const part = (value: string | undefined) => (value && /^\d+$/.test(value) ? Number(value) : 0);
  return [Number(match[1]), part(match[2]), part(match[3])];
}

export function compareVersions(a: string, b: string): number {
  const left = parse(a) ?? [0, 0, 0];
  const right = parse(b) ?? [0, 0, 0];
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return 0;
}

/** How many leading parts a partial version names: `20` → 1, `20.19` → 2, `20.19.0` → 3. */
function precision(raw: string): number {
  return raw
    .replace(/^v/, '')
    .split('.')
    .filter((part) => /^\d+$/.test(part)).length;
}

function satisfiesComparator(version: string, comparator: string): boolean {
  if (comparator === '' || comparator === '*' || comparator === 'x') return true;
  const match = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(comparator);
  const operator = match?.[1] ?? '';
  const target = match?.[2] ?? '';
  if (!parse(target)) return false;
  const difference = compareVersions(version, target);
  const [major, minor] = parse(target)!;
  const have = parse(version)!;

  switch (operator) {
    case '>=':
      return difference >= 0;
    case '>':
      return difference > 0;
    case '<=':
      return difference <= 0;
    case '<':
      return difference < 0;
    case '^':
      return difference >= 0 && have[0] === major;
    case '~':
      return difference >= 0 && have[0] === major && (precision(target) < 2 || have[1] === minor);
    default: {
      // `20`, `20.x`, `20.19.0`: the parts named must match.
      const parts = precision(target);
      return have.slice(0, parts).every((value, index) => value === parse(target)![index]);
    }
  }
}

/** Whether `version` (`v22.12.0`) is inside `range`, written the way `engines.node` writes it. */
export function satisfiesNodeRange(version: string, range: string): boolean {
  return range.split('||').some((set) =>
    set
      .trim()
      .replace(/^node\s+/i, '')
      .replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
      .split(/\s+/)
      .every((comparator) => satisfiesComparator(version, comparator)),
  );
}

/** The lowest version a `>=x.y.z` floor allows, or null for any other form of range. */
export function floorOf(range: string): string | null {
  return /^>=\s*(\d+\.\d+\.\d+)$/.exec(range.trim())?.[1] ?? null;
}
