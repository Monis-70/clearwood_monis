import type { Response } from 'express';

import { buildPaginationMeta, type ApiMeta, type ApiSuccess } from '@shared/types/api';
import type { PaginationInput } from '@shared/types/api';

/**
 * R3 — every successful response leaves the API through one of these two helpers, so the envelope
 * can never drift between endpoints.
 */

/**
 * A-202 - work a request may do only if it succeeds, run by `ok` just before the envelope is sent.
 * An error response (the error middleware) never runs it. Renewing the guest cookie is one: a
 * refused request stores nothing, so it must not keep a guest's rows readable any longer.
 */
const successHooks = new WeakMap<Response, Array<() => void>>();

export function onSuccess(res: Response, hook: () => void): void {
  const hooks = successHooks.get(res);
  if (hooks) hooks.push(hook);
  else successHooks.set(res, [hook]);
}

export function ok<T>(res: Response, data: T, meta: ApiMeta | null = null, status = 200): Response {
  const hooks = successHooks.get(res) ?? [];
  successHooks.delete(res);
  for (const hook of hooks) hook();

  const body: ApiSuccess<T> = { success: true, data, meta };
  return res.status(status).json(body);
}

export function created<T>(res: Response, data: T, meta: ApiMeta | null = null): Response {
  return ok(res, data, meta, 201);
}

export function noContent(res: Response): Response {
  return ok(res, null, null, 200);
}

/** R5 — the only way a list endpoint may answer. */
export function paginated<T>(res: Response, items: T[], pagination: PaginationInput): Response {
  return ok(res, items, buildPaginationMeta(pagination));
}
