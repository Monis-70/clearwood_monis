/**
 * S4 — the one clock the backend's date code reads.
 *
 * Financial years, document dates and file-name days are computed from `clock.now()`, so a test
 * can stand on any instant (the first minute of a financial year, the last of a month) and prove
 * what a person would read there, without faking `Date` for the whole process. Production never
 * replaces it.
 */

type Now = () => Date;

const systemNow: Now = () => new Date();

let current: Now = systemNow;

export const clock = {
  now(): Date {
    return current();
  },
};

/** Tests only: pin the clock to an instant, or to a function of your own. */
export function setClock(now: Date | Now): void {
  if (typeof now === 'function') {
    current = now;
    return;
  }
  const pinned = now.getTime();
  current = () => new Date(pinned);
}

/** Tests only: back to the system clock. */
export function resetClock(): void {
  current = systemNow;
}
