import { z } from 'zod';

/**
 * S4 — time as a person in India reads it.
 *
 * Instants are stored and compared in UTC. Whatever a person reads as a DATE — a tax document, a
 * financial year, a report day, a shipment date, "today" — is the date in India Standard Time, and
 * it is computed here and nowhere else. India keeps no daylight saving, so IST is a fixed
 * UTC+05:30 and every function below is arithmetic on UTC fields: no clock, no I/O and no host
 * zone. A UTC server, an IST laptop and a browser anywhere get the same answer.
 *
 * A date-only input (`YYYY-MM-DD`) means that IST calendar day, and a range is half-open: it
 * starts at 00:00 IST on `from` and ends just before 00:00 IST on the day after `to`. A date-time
 * without a zone is IST wall-clock time. Only ISO 8601 is read, never a form the host's `Date`
 * would read in its own zone, and a day or a time that does not exist is refused.
 */

export const IST_OFFSET_MINUTES = 330;

const OFFSET_MS = IST_OFFSET_MINUTES * 60_000;
const DAY_MS = 86_400_000;

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;
/** An ISO 8601 date-time that carries its own zone: `Z`, `+05:30` or `+0530`. */
const ZONED_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))$/;

/** 00:00 UTC on a calendar date, or NaN when the date does not exist (`2027-02-30`). */
function utcMidnight(year: number, month: number, day: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date.getTime()
    : Number.NaN;
}

/**
 * The date and the wall-clock time a date-time pattern matched, as milliseconds read as if in UTC,
 * or NaN when the day or the time does not exist (`2027-02-30`, `24:00`). A fraction finer than a
 * millisecond is cut to the millisecond.
 */
function wallClockMs(match: RegExpExecArray): number {
  const midnight = utcMidnight(Number(match[1]), Number(match[2]), Number(match[3]));
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? '0');
  const millisecond = Number((match[7] ?? '0').slice(0, 3).padEnd(3, '0'));
  if (Number.isNaN(midnight) || hour > 23 || minute > 59 || second > 59) return Number.NaN;
  return midnight + ((hour * 60 + minute) * 60 + second) * 1_000 + millisecond;
}

function dateOnlyMidnight(value: unknown): number {
  if (typeof value !== 'string') return Number.NaN;
  const match = DATE_ONLY.exec(value);
  return match ? utcMidnight(Number(match[1]), Number(match[2]), Number(match[3])) : Number.NaN;
}

/** The instant moved onto IST wall-clock time, so its UTC fields read as IST. */
function onIstWallClock(instant: Date): Date {
  const time = instant.getTime();
  if (Number.isNaN(time)) throw new RangeError('Invalid instant');
  return new Date(time + OFFSET_MS);
}

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');

/** Exactly `YYYY-MM-DD`, and a day that exists. */
export function isDateOnly(value: unknown): value is string {
  return !Number.isNaN(dateOnlyMidnight(value));
}

/** The instant an IST calendar day begins: `2027-04-01` → `2027-03-31T18:30:00.000Z`. */
export function istDayStart(dateOnly: string): Date {
  const midnight = dateOnlyMidnight(dateOnly);
  if (Number.isNaN(midnight)) throw new RangeError(`Not a YYYY-MM-DD day: ${dateOnly}`);
  return new Date(midnight - OFFSET_MS);
}

/** The instant the NEXT IST day begins: the exclusive end of a range that keeps all of this one. */
export function istNextDayStart(dateOnly: string): Date {
  return new Date(istDayStart(dateOnly).getTime() + DAY_MS);
}

export interface IstParts {
  year: number;
  /** 1 – 12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday … 6 = Saturday, the day of the week in India. */
  weekday: number;
}

/** An instant's calendar fields in IST. */
export function istParts(instant: Date): IstParts {
  const wall = onIstWallClock(instant);
  return {
    year: wall.getUTCFullYear(),
    month: wall.getUTCMonth() + 1,
    day: wall.getUTCDate(),
    hour: wall.getUTCHours(),
    minute: wall.getUTCMinutes(),
    weekday: wall.getUTCDay(),
  };
}

/** The IST calendar day as `YYYY-MM-DD`: `2027-03-31T19:00:00Z` → `2027-04-01`. */
export function istDateString(instant: Date): string {
  const { year, month, day } = istParts(instant);
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

/** The IST calendar day as Indian documents print it: `DD/MM/YYYY`. */
export function formatIstDate(instant: Date): string {
  const { year, month, day } = istParts(instant);
  return `${pad(day)}/${pad(month)}/${pad(year, 4)}`;
}

/**
 * An instant as India's wall clock shows it, to the second, `YYYY-MM-DD HH:mm:ss` - what an export
 * writes in a column whose header says IST: `2027-03-31T19:00:05Z` → `2027-04-01 00:30:05`.
 */
export function istDateTimeString(instant: Date): string {
  const wall = onIstWallClock(instant);
  return (
    `${pad(wall.getUTCFullYear(), 4)}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())} ` +
    `${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}:${pad(wall.getUTCSeconds())}`
  );
}

/**
 * The Indian financial year (April to March) of an instant's IST date: `2027-28` from 00:00 IST
 * on 1 April 2027 (`2027-03-31T18:30:00Z`).
 */
export function financialYearKey(instant: Date): string {
  const { year, month } = istParts(instant);
  const startYear = month >= 4 ? year : year - 1;
  return `${startYear}-${pad((startYear + 1) % 100)}`;
}

/**
 * A wall-clock time in India written without a zone — `2022-07-19 11:37:00`, `2022-07-19T11:37` —
 * as the instant it names (`2022-07-19T06:07:00.000Z`). Null for anything else, including a
 * time that carries its own zone, which is already an instant.
 */
export function istLocalToInstant(value: string): Date | null {
  const match = LOCAL_DATE_TIME.exec(value);
  if (!match) return null;

  const wall = wallClockMs(match);
  return Number.isNaN(wall) ? null : new Date(wall - OFFSET_MS);
}

/**
 * An ISO 8601 date-time with its own zone (`2027-04-01T10:00:00Z`, `…+05:30`) as the instant it
 * names, or null for anything else and for a day or a time that does not exist. Read here rather
 * than by `Date`, which rolls `2027-02-30` into March and reads other forms in the host's zone.
 */
function zonedToInstant(value: string): Date | null {
  const match = ZONED_DATE_TIME.exec(value);
  if (!match) return null;

  const wall = wallClockMs(match);
  if (Number.isNaN(wall)) return null;
  if (match[8]) return new Date(wall);

  const hours = Number(match[10]);
  const minutes = Number(match[11]);
  if (hours > 23 || minutes > 59) return null;
  const offset = (hours * 60 + minutes) * 60_000;
  return new Date(match[9] === '-' ? wall + offset : wall - offset);
}

/* ---------------------------------------------------- range bounds and instants */

type Edge = 'start' | 'end' | 'endInclusive';

/**
 * What a date or a time typed into a request means. Only ISO 8601 is read: a date-time without a
 * zone is IST wall-clock time; a date-time with its own zone, or a `Date`, is already an instant;
 * a day or a time that does not exist, and any other form (which `Date` would read in the server's
 * zone), is refused. A date-only day is its first moment for a `start`; for an end it keeps the
 * whole IST day: the next day's first moment for an exclusive `end`, its own last millisecond for
 * an `endInclusive`.
 */
function istReading(edge: Edge) {
  return (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    const text = value.trim();

    if (DATE_ONLY.test(text)) {
      if (!isDateOnly(text)) return new Date(Number.NaN);
      if (edge === 'start') return istDayStart(text);
      const next = istNextDayStart(text);
      return edge === 'end' ? next : new Date(next.getTime() - 1);
    }
    if (LOCAL_DATE_TIME.test(text)) return istLocalToInstant(text) ?? new Date(Number.NaN);

    return zonedToInstant(text) ?? new Date(Number.NaN);
  };
}

/**
 * The START of a date range (inclusive). A date-only `YYYY-MM-DD` is 00:00 IST that day, a
 * date-time without a zone is IST wall-clock time, and an ISO 8601 instant passes unchanged.
 */
export const istRangeStartSchema = z.preprocess(istReading('start'), z.coerce.date());

/**
 * The END of a date range, always EXCLUSIVE. A date-only `YYYY-MM-DD` keeps that whole IST day
 * (the range stops at 00:00 IST on the day after); an instant is the first moment left out.
 */
export const istRangeEndSchema = z.preprocess(istReading('end'), z.coerce.date());

/**
 * A moment an admin enters (S4): a single instant (`publishAt`, `scheduledAt`, `occurredAt`, a
 * pickup day, the simulator's `now`) or the START of a window (`startsAt`). A date-only
 * `YYYY-MM-DD` is 00:00 IST that day, a date-time without a zone is IST wall-clock time, an ISO
 * 8601 instant passes unchanged, and a day or a time that does not exist is refused.
 */
export const istInstantSchema = z.preprocess(istReading('start'), z.coerce.date());

/**
 * The END of a window the service keeps open while `end > now` (banners, blocks, announcements,
 * collections, a page's `expiresAt`, `featuredUntil`, a payout's `onHoldUntil`). A date-only day
 * keeps that whole IST day: the window closes at 00:00 IST on the next one. Otherwise as
 * `istInstantSchema`.
 */
export const istWindowEndSchema = z.preprocess(istReading('end'), z.coerce.date());

/**
 * The END of a window the service keeps open while `end >= now` (the pricing windows: price
 * adjustments, price lists, coupons, discount rules, split rules). A date-only day keeps that whole
 * IST day: it ends on its last millisecond, 23:59:59.999 IST, so 00:00 IST on the next day is
 * outside, exactly as with an exclusive end. Otherwise as `istInstantSchema`.
 */
export const istWindowEndInclusiveSchema = z.preprocess(
  istReading('endInclusive'),
  z.coerce.date(),
);
