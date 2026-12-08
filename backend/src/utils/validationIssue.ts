import type { ZodIssue } from 'zod';

/**
 * One 422 issue as every client reads it: where (`location`, when known), which key (`path`,
 * dotted), what (`code`, `message`), and - for a value too long, too short, too many or too few -
 * the limit it broke, so a client can say "at most 60 characters" without hard-coding 60 (S5).
 * Dates and big integers keep no bound: an epoch number is no use in a sentence.
 */
export interface ValidationIssueDetail {
  location?: string;
  path: string;
  code: string;
  message: string;
  type?: string;
  minimum?: number;
  maximum?: number;
  inclusive?: boolean;
}

const BOUNDED_TYPES = new Set(['string', 'array', 'number', 'set']);

export function validationIssue(issue: ZodIssue, location?: string): ValidationIssueDetail {
  const detail: ValidationIssueDetail = {
    ...(location ? { location } : {}),
    path: issue.path.join('.'),
    code: issue.code,
    message: issue.message,
  };

  if (issue.code === 'too_big' && BOUNDED_TYPES.has(issue.type)) {
    return {
      ...detail,
      type: issue.type,
      maximum: Number(issue.maximum),
      inclusive: issue.inclusive,
    };
  }
  if (issue.code === 'too_small' && BOUNDED_TYPES.has(issue.type)) {
    return {
      ...detail,
      type: issue.type,
      minimum: Number(issue.minimum),
      inclusive: issue.inclusive,
    };
  }
  return detail;
}
