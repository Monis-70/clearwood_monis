import { describe, expect, it } from 'vitest';

import { contentSettingsSchema } from '../src/schemas/cms';
import { indianMobileSchema, phoneNumberSchema } from '../src/schemas/common';

/**
 * The Part H sweep (UX-62's class): the phone numbers the shop shows its customers are held to a
 * rule, each failure in its own words, as the GSTIN is.
 */

const problemOf =
  (schema: typeof phoneNumberSchema) =>
  (value: unknown): string | null => {
    const parsed = schema.safeParse(value);
    return parsed.success ? null : parsed.error.issues[0]!.message;
  };

describe('phoneNumberSchema', () => {
  const problem = problemOf(phoneNumberSchema);

  it('takes a number a shopper can dial, as people write it', () => {
    for (const phone of [
      '+91 98765 43210',
      '+91-80-4123-4567',
      '080 4123 4567',
      '(080) 4123 4567',
      '1800 123 4567',
      '9876543210',
      '+919876543210',
    ]) {
      expect(problem(phone), phone).toBeNull();
    }
  });

  it('refuses words, padding and the wrong number of digits', () => {
    expect(problem('call us')).toBe(
      'A phone number has only digits, spaces, dashes, dots, brackets and a leading +',
    );
    expect(problem('98765 ext 21')).toBe(
      'A phone number has only digits, spaces, dashes, dots, brackets and a leading +',
    );
    expect(problem('98+765')).toBe(
      'A phone number has only digits, spaces, dashes, dots, brackets and a leading +',
    );
    expect(problem(' 9876543210')).toBe('A phone number has no spaces before or after it');
    expect(problem('12345')).toBe('A phone number has 8 to 15 digits');
    expect(problem('+91 98765 43210 12345')).toBe('A phone number has 8 to 15 digits');
    expect(problem(9876543210)).toBe('Expected string, received number');
  });
});

describe('indianMobileSchema', () => {
  const problem = problemOf(indianMobileSchema);

  it('takes an Indian mobile number with its country code', () => {
    for (const phone of ['+91 98765 43210', '919876543210', '+91-98765-43210', '+916000000000']) {
      expect(problem(phone), phone).toBeNull();
    }
  });

  it('refuses one without the country code, one that is not a mobile, and anything else', () => {
    expect(problem('98765 43210')).toBe('Add the country code: +91 before the ten digits');
    expect(problem('+91 58765 43210')).toBe(
      'An Indian mobile number starts with 6, 7, 8 or 9 after +91',
    );
    expect(problem('+44 7911 123456')).toBe('An Indian mobile number is +91 and ten digits');
    expect(problem('+91 98765 4321')).toBe('An Indian mobile number is +91 and ten digits');
    expect(problem('+91 (98765) 43210')).toBe(
      'A mobile number has only digits, spaces, dashes and a leading +',
    );
    expect(problem('+91 98765 43210 ')).toBe('A phone number has no spaces before or after it');
  });
});

describe('the phone numbers the storefront shows (site.contact_phone, site.whatsapp_number)', () => {
  const issues = (key: string, value: unknown) => {
    const parsed = contentSettingsSchema.safeParse({ [key]: value });
    return parsed.success
      ? []
      : parsed.error.issues.map(({ path, message }) => ({ path, message }));
  };

  it('are well formed, or empty or null to show none', () => {
    for (const key of ['site.contact_phone', 'site.whatsapp_number']) {
      expect(issues(key, '+91 98765 43210'), key).toEqual([]);
      expect(issues(key, ''), key).toEqual([]);
      expect(issues(key, null), key).toEqual([]);
    }
  });

  it('refuses a malformed one on its own key', () => {
    expect(issues('site.contact_phone', 'call us')).toEqual([
      {
        path: ['site.contact_phone'],
        message: 'A phone number has only digits, spaces, dashes, dots, brackets and a leading +',
      },
    ]);
    expect(issues('site.whatsapp_number', '98765 43210')).toEqual([
      {
        path: ['site.whatsapp_number'],
        message: 'Add the country code: +91 before the ten digits',
      },
    ]);
  });
});
