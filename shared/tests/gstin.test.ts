import { describe, expect, it } from 'vitest';

import { contentSettingsSchema } from '../src/schemas/cms';
import { gstinSchema } from '../src/schemas/common';

/** UX-62 (BC-59): the one GSTIN rule. Valid examples are issued GSTINs, as published. */

const problem = (value: unknown): string | null => {
  const parsed = gstinSchema.safeParse(value);
  return parsed.success ? null : parsed.error.issues[0]!.message;
};

describe('gstinSchema', () => {
  it('takes well-formed GSTINs', () => {
    for (const gstin of [
      '27AAACR5055K1Z7',
      '27AAPFU0939F1ZV',
      '33AAACH7409R1Z8',
      '24AAACC1206D1ZM',
    ]) {
      expect(problem(gstin), gstin).toBeNull();
    }
  });

  it('refuses a wrong check character, a typo and a transposition', () => {
    for (const gstin of ['27AAACR5055K1Z8', '27AAACR5056K1Z7', '27AAACR5505K1Z7']) {
      expect(problem(gstin), gstin).toBe(
        'The last character of this GSTIN does not match the rest: check it for a typo',
      );
    }
  });

  it('refuses the wrong length, case or characters', () => {
    expect(problem('27AAACR5055K1Z')).toBe('A GSTIN is 15 characters');
    expect(problem('27AAACR5055K1Z77')).toBe('A GSTIN is 15 characters');
    expect(problem(' 27AAACR5055K1Z')).toBe('A GSTIN has only digits and capital letters');
    expect(problem('27aaacr5055k1z7')).toBe('A GSTIN has only digits and capital letters');
    expect(problem('27AAACR-055K1Z7')).toBe('A GSTIN has only digits and capital letters');
    expect(problem(27)).toBe('Expected string, received number');
  });

  it('refuses a state code GST does not use, 25 (retired in 2020) included', () => {
    for (const code of ['00', '25', '39', '72', '99']) {
      expect(problem(`${code}AAACR5055K1Z7`), code).toBe(
        `A GSTIN starts with a GST state code; "${code}" is not one`,
      );
    }
  });

  it('refuses a GSTIN whose PAN, entity number or 14th character is malformed', () => {
    expect(problem('27AAAC15055K1Z7')).toBe(
      'Characters 3 to 12 of a GSTIN are a PAN: five letters, four digits and a letter',
    );
    expect(problem('27AAACR50551KZ7')).toBe(
      'Characters 3 to 12 of a GSTIN are a PAN: five letters, four digits and a letter',
    );
    expect(problem('27AAACR5055K0Z7')).toBe(
      'The 13th character of a GSTIN is a digit from 1 to 9 or a letter',
    );
    expect(problem('27AAACR5055K1Y7')).toBe('The 14th character of a GSTIN is Z');
  });
});

describe('the GSTIN shown in the footer (site.gstin_display)', () => {
  const issues = (value: unknown) => {
    const parsed = contentSettingsSchema.safeParse({ 'site.gstin_display': value });
    return parsed.success
      ? []
      : parsed.error.issues.map(({ path, message }) => ({ path, message }));
  };

  it('is a GSTIN, or empty or null to show none', () => {
    expect(issues('27AAACR5055K1Z7')).toEqual([]);
    expect(issues('')).toEqual([]);
    expect(issues(null)).toEqual([]);
  });

  it('refuses a malformed one on its own key', () => {
    expect(issues('27AAACR5055K1Z8')).toEqual([
      {
        path: ['site.gstin_display'],
        message: 'The last character of this GSTIN does not match the rest: check it for a typo',
      },
    ]);
  });
});
