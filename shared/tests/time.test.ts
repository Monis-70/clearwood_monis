import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  IST_OFFSET_MINUTES,
  financialYearKey,
  formatIstDate,
  isDateOnly,
  istDateString,
  istDateTimeString,
  istDayStart,
  istInstantSchema,
  istLocalToInstant,
  istNextDayStart,
  istParts,
  istRangeEndSchema,
  istRangeStartSchema,
  istWindowEndInclusiveSchema,
  istWindowEndSchema,
} from '../src/time';

/** 1 April 2027, 00:30 IST: still 31 March in UTC, and the first half hour of FY 2027-28. */
const BOUNDARY = new Date('2027-03-31T19:00:00.000Z');
/** The last millisecond of 31 March 2027 in IST. */
const LAST_OF_MARCH = new Date('2027-03-31T18:29:59.999Z');

const hostZone = process.env.TZ;
const resolvedZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function useZone(zone: string): void {
  process.env.TZ = zone;
}

afterEach(() => {
  // Node reads TZ when it changes; deleting it would leave the last zone in place.
  process.env.TZ = hostZone ?? resolvedZone;
});

describe('the IST calendar, whatever zone the process runs in', () => {
  it.each(['UTC', 'America/Los_Angeles', 'Asia/Kolkata', 'Pacific/Kiritimati'])(
    'under TZ=%s',
    (zone) => {
      useZone(zone);
      // G1: the zone really changed, or this would only prove one zone four times.
      const hours: Record<string, number> = {
        UTC: 19,
        'America/Los_Angeles': 12,
        'Asia/Kolkata': 0,
      };
      if (zone in hours) expect(BOUNDARY.getHours()).toBe(hours[zone]);

      expect(istParts(BOUNDARY)).toEqual({
        year: 2027,
        month: 4,
        day: 1,
        hour: 0,
        minute: 30,
        weekday: 4,
      });
      expect(istDateString(BOUNDARY)).toBe('2027-04-01');
      expect(formatIstDate(BOUNDARY)).toBe('01/04/2027');
      expect(financialYearKey(BOUNDARY)).toBe('2027-28');
      // H3 (A-175): what an export writes in a column whose header says IST.
      expect(istDateTimeString(BOUNDARY)).toBe('2027-04-01 00:30:00');
      expect(istDateTimeString(LAST_OF_MARCH)).toBe('2027-03-31 23:59:59');

      expect(istDateString(LAST_OF_MARCH)).toBe('2027-03-31');
      expect(formatIstDate(LAST_OF_MARCH)).toBe('31/03/2027');
      expect(financialYearKey(LAST_OF_MARCH)).toBe('2026-27');

      expect(istDayStart('2027-04-01').toISOString()).toBe('2027-03-31T18:30:00.000Z');
      expect(istLocalToInstant('2022-07-19 11:37:00')?.toISOString()).toBe(
        '2022-07-19T06:07:00.000Z',
      );
    },
  );

  it('is a fixed UTC+05:30 offset', () => {
    expect(IST_OFFSET_MINUTES).toBe(330);
    const start = istDayStart('2027-01-15');
    expect(start.toISOString()).toBe('2027-01-14T18:30:00.000Z');
    expect(istDayStart('2027-07-15').getTime() - istDayStart('2027-01-15').getTime()).toBe(
      181 * 86_400_000,
    );
  });
});

describe('date-only days', () => {
  it('accepts exactly YYYY-MM-DD for a day that exists', () => {
    expect(isDateOnly('2027-03-31')).toBe(true);
    expect(isDateOnly('2028-02-29')).toBe(true);

    for (const value of [
      '2027-02-29',
      '2027-02-30',
      '2027-13-01',
      '2027-00-10',
      '2027-3-31',
      '2027-03-31T00:00',
      ' 2027-03-31',
      '31/03/2027',
      20270331,
      null,
      undefined,
    ]) {
      expect(isDateOnly(value), String(value)).toBe(false);
    }
  });

  it('starts at 00:00 IST and ends where the next day starts', () => {
    expect(istDayStart('2027-03-31').toISOString()).toBe('2027-03-30T18:30:00.000Z');
    expect(istNextDayStart('2027-03-31').toISOString()).toBe('2027-03-31T18:30:00.000Z');
    // Across a month and a year end.
    expect(istNextDayStart('2027-12-31').toISOString()).toBe('2027-12-31T18:30:00.000Z');
    expect(istDateString(istNextDayStart('2027-12-31'))).toBe('2028-01-01');
  });

  it('refuses a day that does not exist instead of rolling it over', () => {
    expect(() => istDayStart('2027-02-30')).toThrow(RangeError);
    expect(() => istNextDayStart('2027-04-31')).toThrow(RangeError);
  });
});

describe('printing an instant', () => {
  it('pads every field', () => {
    const early = new Date('0999-01-04T18:30:00.000Z');
    expect(istDateString(early)).toBe('0999-01-05');
    expect(formatIstDate(early)).toBe('05/01/0999');
  });

  it('names the financial year by its first April in IST', () => {
    expect(financialYearKey(istDayStart('2026-04-01'))).toBe('2026-27');
    expect(financialYearKey(new Date(istDayStart('2026-04-01').getTime() - 1))).toBe('2025-26');
    expect(financialYearKey(istDayStart('2099-12-01'))).toBe('2099-00');
  });

  it('refuses an invalid instant rather than printing NaN', () => {
    expect(() => formatIstDate(new Date(Number.NaN))).toThrow(RangeError);
    expect(() => financialYearKey(new Date('not a date'))).toThrow(RangeError);
  });
});

describe('istLocalToInstant', () => {
  it('reads a zone-less wall-clock time as IST', () => {
    expect(istLocalToInstant('2022-07-19T11:37')?.toISOString()).toBe('2022-07-19T06:07:00.000Z');
    expect(istLocalToInstant('2022-07-19 00:15:30.5')?.toISOString()).toBe(
      '2022-07-18T18:45:30.500Z',
    );
  });

  it('is null for a time with its own zone and for anything that is not a time', () => {
    for (const value of [
      '2022-07-19T11:37:00Z',
      '2022-07-19T11:37:00+05:30',
      '2022-07-19',
      '2022-02-30 10:00',
      '2022-07-19 24:00',
      '2022-07-19 11:60',
      'yesterday',
    ]) {
      expect(istLocalToInstant(value), value).toBeNull();
    }
  });
});

describe('range bounds in a query', () => {
  const range = z.object({
    from: istRangeStartSchema.optional(),
    to: istRangeEndSchema.optional(),
  });

  it('turns date-only days into a half-open IST range', () => {
    const parsed = range.parse({ from: '2027-03-01', to: '2027-03-31' });

    expect(parsed.from?.toISOString()).toBe('2027-02-28T18:30:00.000Z');
    expect(parsed.to?.toISOString()).toBe('2027-03-31T18:30:00.000Z');
    // 31 March 23:59 IST is inside; 1 April 00:00 IST is the first moment outside.
    expect(new Date('2027-03-31T18:29:00.000Z') < parsed.to!).toBe(true);
    expect(istDateString(parsed.to!)).toBe('2027-04-01');
  });

  it('passes an instant through unchanged and reads a zone-less time as IST', () => {
    const parsed = range.parse({
      from: '2027-03-31T10:00:00.000Z',
      to: '2027-03-31T14:00',
    });

    expect(parsed.from?.toISOString()).toBe('2027-03-31T10:00:00.000Z');
    expect(parsed.to?.toISOString()).toBe('2027-03-31T08:30:00.000Z');
    expect(range.parse({ to: '2027-03-31T14:00:00+05:30' }).to?.toISOString()).toBe(
      '2027-03-31T08:30:00.000Z',
    );
  });

  it('keeps Date values, trims, and leaves a missing bound missing', () => {
    expect(range.parse({ from: BOUNDARY }).from?.toISOString()).toBe(BOUNDARY.toISOString());
    expect(range.parse({ from: ' 2027-04-01 ' }).from?.toISOString()).toBe(
      '2027-03-31T18:30:00.000Z',
    );
    expect(range.parse({})).toEqual({});
  });

  it('refuses a day that does not exist and anything that is not a date', () => {
    expect(range.safeParse({ from: '2027-02-30' }).success).toBe(false);
    expect(range.safeParse({ to: '2027-02-30' }).success).toBe(false);
    expect(range.safeParse({ from: '2027-02-30T10:00' }).success).toBe(false);
    expect(range.safeParse({ to: '2027-03-31 24:00' }).success).toBe(false);
    expect(range.safeParse({ to: 'soon' }).success).toBe(false);
  });
});

describe('instants and windows an admin enters (A-082 class)', () => {
  const window = z.object({
    at: istInstantSchema.optional(),
    endsAt: istWindowEndSchema.nullish(),
    lastAt: istWindowEndInclusiveSchema.nullish(),
  });

  it('reads a date-time without a zone as IST wall-clock time on a UTC host', () => {
    useZone('UTC');
    // G1: this process really reads a zone-less time as UTC, so IST is not the host's reading.
    expect(new Date('2027-04-01T10:00').toISOString()).toBe('2027-04-01T10:00:00.000Z');

    const parsed = window.parse({
      at: '2027-04-01T10:00',
      endsAt: '2027-04-30 18:00',
      lastAt: '2027-04-30T23:59:30',
    });
    expect(parsed.at?.toISOString()).toBe('2027-04-01T04:30:00.000Z');
    expect(parsed.endsAt?.toISOString()).toBe('2027-04-30T12:30:00.000Z');
    expect(parsed.lastAt?.toISOString()).toBe('2027-04-30T18:29:30.000Z');
  });

  it('takes a date-only day as its first moment, or as its whole day for a window end', () => {
    useZone('UTC');
    const parsed = window.parse({ at: '2027-04-01', endsAt: '2027-04-30', lastAt: '2027-04-30' });

    expect(parsed.at?.toISOString()).toBe('2027-03-31T18:30:00.000Z');
    // Kept while `endsAt > now`: closed from 00:00 IST on 1 May.
    expect(parsed.endsAt?.toISOString()).toBe('2027-04-30T18:30:00.000Z');
    // Kept while `endsAt >= now`: its last millisecond, so 00:00 IST on 1 May is outside too.
    expect(parsed.lastAt?.toISOString()).toBe('2027-04-30T18:29:59.999Z');
    expect(istDateString(parsed.lastAt!)).toBe('2027-04-30');
    expect(parsed.endsAt!.getTime() - parsed.lastAt!.getTime()).toBe(1);
  });

  it('passes an instant and a Date through, and keeps null and a missing value', () => {
    const parsed = window.parse({
      at: '2027-04-01T10:00:00.000Z',
      endsAt: '2027-04-30T23:00:00+05:30',
      lastAt: BOUNDARY,
    });
    expect(parsed.at?.toISOString()).toBe('2027-04-01T10:00:00.000Z');
    expect(parsed.endsAt?.toISOString()).toBe('2027-04-30T17:30:00.000Z');
    expect(parsed.lastAt?.toISOString()).toBe(BOUNDARY.toISOString());

    expect(window.parse({ endsAt: null, lastAt: null })).toEqual({ endsAt: null, lastAt: null });
    expect(window.parse({})).toEqual({});
  });

  it('refuses a day or a time that does not exist instead of rolling it over', () => {
    for (const value of [
      '2027-02-30',
      '2027-02-29T10:00',
      '2027-04-31 09:00',
      '2027-04-01T24:00',
    ]) {
      expect(window.safeParse({ at: value }).success, value).toBe(false);
      expect(window.safeParse({ endsAt: value }).success, value).toBe(false);
      expect(window.safeParse({ lastAt: value }).success, value).toBe(false);
    }
  });
});

describe('a date or a time is read only in ISO 8601 (A-082 class)', () => {
  const schemas = {
    istRangeStartSchema,
    istRangeEndSchema,
    istInstantSchema,
    istWindowEndSchema,
    istWindowEndInclusiveSchema,
  };

  it('reads a zone-less time with a fraction finer than milliseconds as IST', () => {
    useZone('UTC');
    for (const [name, schema] of Object.entries(schemas)) {
      expect(schema.parse('2027-04-01T10:00:00.123456').toISOString(), name).toBe(
        '2027-04-01T04:30:00.123Z',
      );
      expect(schema.parse('2027-04-01 10:00:00.000000').toISOString(), name).toBe(
        '2027-04-01T04:30:00.000Z',
      );
    }
  });

  it('refuses a form the server would read in its own zone, and a zoned day that does not exist', () => {
    useZone('UTC');
    // G1: the host really reads these, so refusing them is this module's doing.
    expect(new Date('04/01/2027 10:00').toISOString()).toBe('2027-04-01T10:00:00.000Z');
    expect(new Date('2027-02-30T10:00:00Z').toISOString()).toBe('2027-03-02T10:00:00.000Z');

    for (const [name, schema] of Object.entries(schemas)) {
      for (const value of [
        '04/01/2027 10:00',
        'April 1, 2027 10:00',
        '2027/04/01',
        'Thu Apr 01 2027 10:00:00 GMT+0530',
        '2027-02-30T10:00:00Z',
        '2027-04-31T10:00:00+05:30',
        '2027-04-01T24:00:00Z',
        '2027-04-01T10:00:00+24:00',
      ]) {
        expect(schema.safeParse(value).success, `${name}: ${value}`).toBe(false);
      }
    }
  });

  it('reads every ISO 8601 instant by its own zone', () => {
    for (const [name, schema] of Object.entries(schemas)) {
      const read = (value: string) => schema.parse(value).toISOString();
      expect(read('2027-04-01T10:00:00Z'), name).toBe('2027-04-01T10:00:00.000Z');
      expect(read('2027-04-01t10:00:00z'), name).toBe('2027-04-01T10:00:00.000Z');
      expect(read('2027-04-01T10:00:00.5+05:30'), name).toBe('2027-04-01T04:30:00.500Z');
      expect(read('2027-04-01 10:00+0530'), name).toBe('2027-04-01T04:30:00.000Z');
      expect(read('2027-03-31T23:00:00-02:00'), name).toBe('2027-04-01T01:00:00.000Z');
      expect(read('2027-04-01T10:00:00.123456789Z'), name).toBe('2027-04-01T10:00:00.123Z');
    }
  });
});
