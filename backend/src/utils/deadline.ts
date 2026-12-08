import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * A-132 (S7) - the time a piece of work may still take, and the signal that ends it.
 *
 * Every HTTP request runs inside a deadline (`middleware/requestDeadline.ts`,
 * `REQUEST_DEADLINE_MS`), kept in the request's async context so an outbound call deep in a driver
 * reads it with `currentDeadline()` instead of having it threaded through every signature. Its
 * signal aborts at the deadline, or earlier when the client goes away before the answer; an
 * outbound call combines it with its own per-attempt timeout (`attemptSignal`).
 *
 * Outside a request (the job runner, scripts, the seed) there is no deadline unless the caller
 * opens one (`withDeadline`): jobs are bounded by their own timeouts and leases. Once a request has
 * been answered its deadline is released: work it started and left running is no longer bounded
 * by a client who already has the answer (it is by its own budgets).
 */

/** The reason a deadline's signal carries when its time ran out. */
export class DeadlineExceededError extends Error {
  constructor(readonly deadlineMs: number) {
    super(`the deadline of ${deadlineMs} ms passed`);
    this.name = 'TimeoutError';
  }
}

/** The reason a request's signal carries when its client went away before the answer. */
export class ClientClosedError extends Error {
  constructor() {
    super('the client closed the connection before the answer');
    this.name = 'AbortError';
  }
}

export interface Deadline {
  /** Epoch milliseconds by which the work must be done. */
  readonly at: number;
  /** Aborts at `at`, or earlier if the work's caller went away. */
  readonly signal: AbortSignal;
  /** What is left, never below 0. */
  remainingMs(): number;
}

export interface DeadlineHandle {
  readonly deadline: Deadline;
  /** Runs `fn`, and everything it awaits or schedules, inside this deadline. */
  run<T>(fn: () => T): T;
  /** Ends the deadline now (the client went away); does nothing once released. */
  abort(reason: Error): void;
  /** Lifts the deadline: from now on `currentDeadline()` is null for this scope. */
  release(): void;
}

interface Scope {
  deadline: Deadline;
  released: boolean;
}

const storage = new AsyncLocalStorage<Scope>();

/** The deadline the current work runs under, or null (none was opened, or it was released). */
export function currentDeadline(): Deadline | null {
  const scope = storage.getStore();
  return scope && !scope.released ? scope.deadline : null;
}

/** Milliseconds left before the current deadline; Infinity without one. */
export function remainingMs(): number {
  return currentDeadline()?.remainingMs() ?? Number.POSITIVE_INFINITY;
}

/** Opens a deadline `deadlineMs` from now; nothing runs inside it until `run`. */
export function openDeadline(deadlineMs: number): DeadlineHandle {
  const controller = new AbortController();
  const at = Date.now() + deadlineMs;
  const scope: Scope = {
    released: false,
    deadline: {
      at,
      signal: controller.signal,
      remainingMs: () => Math.max(0, at - Date.now()),
    },
  };

  const timer = setTimeout(() => {
    if (!scope.released) controller.abort(new DeadlineExceededError(deadlineMs));
  }, deadlineMs);
  timer.unref();

  return {
    deadline: scope.deadline,
    run: (fn) => storage.run(scope, fn),
    abort: (reason) => {
      clearTimeout(timer);
      if (!scope.released && !controller.signal.aborted) controller.abort(reason);
    },
    release: () => {
      clearTimeout(timer);
      scope.released = true;
    },
  };
}

/** Runs `fn` under a deadline `deadlineMs` from now (a script, a test, work that wants one). */
export async function withDeadline<T>(deadlineMs: number, fn: () => Promise<T>): Promise<T> {
  const handle = openDeadline(deadlineMs);
  try {
    return await handle.run(fn);
  } finally {
    handle.release();
  }
}

/**
 * Runs `fn` outside any deadline: work that serves many requests at once (a batched send) must not
 * be cut short because the one request that happened to schedule it was.
 */
export function outsideDeadline<T>(fn: () => T): T {
  return storage.exit(fn);
}

/** A signal that aborts after `timeoutMs`, or as soon as `signal` does. */
export function timeoutSignal(timeoutMs: number, signal?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

/**
 * The bounds of one outbound attempt: its own timeout cut to what the current deadline leaves, and
 * a signal that aborts at that time or when the deadline's signal does.
 */
export function attemptSignal(timeoutMs: number): { timeoutMs: number; signal: AbortSignal } {
  const deadline = currentDeadline();
  const bounded = Math.max(0, Math.min(timeoutMs, deadline ? deadline.remainingMs() : timeoutMs));
  return { timeoutMs: bounded, signal: timeoutSignal(bounded, deadline?.signal) };
}

/**
 * Settles as `work` does, or rejects with the signal's reason as soon as it aborts - so a client
 * that ignores its signal still cannot hold the caller past it.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      work.catch(() => undefined);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Waits `ms`, or less when `signal` aborts first. Never rejects. */
export function pause(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();

  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
