import { createHash } from 'node:crypto';

import type { AdminJob } from '@prisma/client';
import type { Request } from 'express';

import type { JobKind, JobStatus, Permission } from '@shared/enums';
import type { AdminJobCreateInput, AdminJobListQuery } from '@shared/schemas/jobs';
import type { JobErrorDto, JobProgressDto, JobStatusDto } from '@shared/types/jobs';

import { adminJobRepository } from '../../repositories/adminJob.repository';
import type { PageResult } from '../../repositories/helpers';
import { AppError } from '../../utils/AppError';
import { isUniqueViolation, isWriteConflict } from '../../utils/prismaErrors';
import { jsonColumn } from '../../utils/jsonColumn';
import { auditService, staffActor, type StatusActor } from '../auth/audit.service';

import {
  adminJobKind,
  anyKindRequires,
  kindsVisibleTo,
  mayRunKind,
  type AnyAdminJobKind,
} from './adminJobKinds';

/**
 * A-132 (lead decision D12) - the job form. Long admin work is queued here and run by the
 * `admin-jobs` job (src/jobs/adminJobRunner.ts); the request answers 202 at once with the job,
 * which the admin polls. A second request for the same work while it is queued or running answers
 * that job instead of queueing another (the unique `dedupeHash`, so two requests at once queue it
 * once). Each kind needs the permission of the route it replaces, and the list shows only kinds
 * the caller holds.
 */

const optionsColumn = jsonColumn<Record<string, unknown>>(undefined, 'AdminJob.optionsJson');
const progressColumn = jsonColumn<JobProgressDto>(undefined, 'AdminJob.progressJson');
const resultColumn = jsonColumn<unknown>(undefined, 'AdminJob.resultJson');
const errorColumn = jsonColumn<JobErrorDto>(undefined, 'AdminJob.errorJson');

/** JSON with its keys in one order, so the same options always hash the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function toJobStatusDto(row: AdminJob): JobStatusDto {
  const progress = progressColumn.parseOrNull(row.progressJson);
  return {
    id: row.id,
    kind: row.kind as JobKind,
    status: row.status as JobStatus,
    options: optionsColumn.parse(row.optionsJson, {}),
    // Only how far it is: a running job's resume point is stored beside it, never answered.
    progress: progress ? { processed: progress.processed, total: progress.total } : null,
    queuedAt: row.queuedAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    result: resultColumn.parse(row.resultJson, null),
    error: errorColumn.parseOrNull(row.errorJson),
  };
}

/**
 * The refusal a permission guard gives (requirePermission): audited, 403, naming what is needed.
 * The audit row's `entityId` holds at most 64 characters; the whole list is in its `meta`.
 */
function refuse(req: Request, required: readonly Permission[]): AppError {
  void auditService.recordFromRequest(req, {
    action: 'PERMISSION_DENIED',
    entity: 'Permission',
    entityId: required.join(',').slice(0, 64),
    severity: auditService.severityForPermission(required[0] ?? ''),
    meta: { required, method: req.method, path: req.originalUrl, held: req.auth?.roles ?? [] },
  });
  return AppError.forbidden('You do not have permission to do that', { required });
}

/** A-128 - the audit row a queued job commits with: who asked for it, and in what words. */
export interface JobAudit {
  actor: StatusActor;
  /** The options as the request gave them, for the row (the kind's defaults are applied after). */
  options?: Record<string, unknown>;
}

function authOf(req: Request) {
  if (!req.auth) throw new AppError(401, 'NOT_AUTHENTICATED', 'Authentication required');
  return req.auth;
}

export const adminJobService = {
  /**
   * `POST /api/v1/admin/jobs`: the caller must hold the kind (403 otherwise) and the kind's own
   * checks must pass; then the job is queued with its audit row (A-128: in the job's transaction)
   * - or the same work already queued or running is answered, and that request is audited.
   */
  async request(req: Request, input: AdminJobCreateInput): Promise<JobStatusDto> {
    const auth = authOf(req);
    const definition = adminJobKind(input.kind);
    if (!definition) {
      throw AppError.validation(`Unknown job kind "${input.kind}"`, { field: 'kind' });
    }
    if (!mayRunKind(definition, auth)) throw refuse(req, definition.required);
    await definition.authorise?.(auth, input.options);

    const { job, queued } = await this.enqueue({
      kind: input.kind,
      options: input.options,
      requestedById: auth.principalId,
      audit: { actor: staffActor(req), options: input.options },
    });

    // A request answered with the same work already queued wrote nothing: its row is the
    // request's own, as a sign-in attempt's is.
    if (!queued) {
      void auditService.recordFromRequest(req, {
        action: 'CREATE',
        entity: 'AdminJob',
        entityId: job.id,
        entityLabel: job.kind,
        severity: definition.auditSeverity,
        meta: { kind: job.kind, options: input.options, queued },
      });
    }

    return toJobStatusDto(job);
  },

  /**
   * Queues `kind` with `options` - its own rows in the same transaction - or answers the job already
   * queued or running for the same work (`queued: false`). The options are the kind's, defaults
   * applied, so every caller asking for the same work asks for it in the same words. `audit`
   * (A-128): a staff request's row, committed with the job it queues.
   */
  async enqueue(request: {
    kind: JobKind;
    options: Record<string, unknown>;
    requestedById: string | null;
    audit?: JobAudit;
  }): Promise<{ job: AdminJob; queued: boolean }> {
    const definition = adminJobKind(request.kind) as AnyAdminJobKind;
    const options = definition.options.parse(request.options);
    const optionsJson = canonical(options);
    const dedupeHash = createHash('sha256').update(`${request.kind}\n${optionsJson}`).digest('hex');

    // A twin can win the insert, then finish, between our two reads; a third try settles it, and a
    // fourth the deadlock below (its retry can still meet the twin's uncommitted row).
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const active = await adminJobRepository.findActive(dedupeHash);
      if (active) return { job: active, queued: false };

      try {
        const job = await adminJobRepository.queue(
          { kind: request.kind, optionsJson, dedupeHash, requestedById: request.requestedById },
          async (tx, row) => {
            await definition.prepare?.(tx, row.id, options, request.requestedById);
            if (!request.audit) return;
            await auditService.recordActionIn(tx, {
              action: 'CREATE',
              entity: 'AdminJob',
              entityId: row.id,
              entityLabel: request.kind,
              severity: definition.auditSeverity,
              actor: request.audit.actor,
              meta: { kind: request.kind, options: request.audit.options ?? options, queued: true },
            });
          },
        );
        return { job, queued: true };
      } catch (error) {
        // The same work was queued a moment ago by another request: answer that job. Two requests
        // that both waited on a third's insert of this hash deadlock when it rolls back or its row
        // was just removed (each holds the shared lock the other's insert needs): the victim wrote
        // nothing, so it is the same race (S3).
        if (!isUniqueViolation(error, 'dedupeHash') && !isWriteConflict(error)) throw error;
      }
    }

    throw new AppError(
      409,
      'JOB_QUEUE_CONFLICT',
      'That job is being queued right now. Try again.',
      {
        kind: request.kind,
      },
    );
  },

  /** `GET /api/v1/admin/jobs/{id}`: a job of a kind the caller holds; anything else is not theirs. */
  async get(req: Request, id: string): Promise<JobStatusDto> {
    const auth = authOf(req);
    if (kindsVisibleTo(auth).length === 0) throw refuse(req, anyKindRequires());

    const job = await adminJobRepository.findById(id);
    if (!job) throw AppError.notFound('Job not found', { id });

    const definition = adminJobKind(job.kind);
    if (!definition || !mayRunKind(definition, auth)) {
      throw refuse(req, definition?.required ?? anyKindRequires());
    }
    return toJobStatusDto(job);
  },

  /** `GET /api/v1/admin/jobs`: newest first, only the kinds the caller holds (R5). */
  async list(req: Request, query: AdminJobListQuery): Promise<PageResult<JobStatusDto>> {
    const auth = authOf(req);
    const visible = kindsVisibleTo(auth);

    if (query.kind) {
      const definition = adminJobKind(query.kind);
      if (!definition || !mayRunKind(definition, auth)) {
        throw refuse(req, definition?.required ?? anyKindRequires());
      }
    } else if (visible.length === 0) {
      throw refuse(req, anyKindRequires());
    }

    const page = await adminJobRepository.list({
      kinds: query.kind ? [query.kind] : visible,
      ...(query.status ? { status: query.status } : {}),
      page: query.page,
      limit: query.limit,
      ...(query.sort ? { sort: query.sort } : {}),
      order: query.order,
    });
    return { ...page, items: page.items.map(toJobStatusDto) };
  },
};
