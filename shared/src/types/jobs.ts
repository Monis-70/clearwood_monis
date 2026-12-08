import type { JobKind, JobStatus } from '../enums';

/**
 * A-132 (lead decision D12) - the one shape of long admin work the job runner does instead of a
 * request: `POST /api/v1/admin/jobs` answers it (202), `GET /api/v1/admin/jobs/{id}` is polled for
 * it. Its Zod twin is `jobStatusDtoSchema` (schemas/jobs.ts).
 */

/** How far a run is: `total` is null while the run does not know it yet. */
export interface JobProgressDto {
  processed: number;
  total: number | null;
}

/** Why a job failed, as a stable code and words for the person who asked. */
export interface JobErrorDto {
  code: string;
  message: string;
}

export interface JobStatusDto {
  id: string;
  kind: JobKind;
  status: JobStatus;
  /** What was asked for: the kind's options as validated (e.g. `{ importJobId }`). */
  options: Record<string, unknown>;
  /** Null until the run reports. */
  progress: JobProgressDto | null;
  queuedAt: string;
  /** The latest run's start; null while QUEUED for the first time. */
  startedAt: string | null;
  finishedAt: string | null;
  /** What the run produced, per kind; null until it ends. */
  result: unknown;
  /** Set when FAILED. */
  error: JobErrorDto | null;
}
