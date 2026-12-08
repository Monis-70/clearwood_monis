/**
 * S4 — the one clock the backend's date code reads.
 *
 * Financial years, document dates and file-name days are computed from `clock.now()`, so a test
 * can stand on any instant (the first minute of a financial year, the last of a month) and prove
 * what a person would read there, without faking `Date` for the whole process. Production never
 * replaces it.
 */

let pinned: number | null = null;

export const clock = {
  now(): Date {
    return pinned === null ? new Date() : new Date(pinned);
  },
};

/** Tests only: stop the clock at an instant. */
export function setClock(instant: Date): void {
  pinned = instant.getTime();
}

/** Tests only: back to the system clock. */
export function resetClock(): void {
  pinned = null;
}
