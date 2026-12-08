import type { ReturnAction, ReturnStatus } from '@shared/enums';
import { istDateString, istNextDayStart } from '@shared/time';
import type { ReturnAllowedAction } from '@shared/types/fulfilment';

import { AppError } from '../../utils/AppError';

/**
 * The return lifecycle, as data - the third declared table beside the order's
 * (`orderStateMachine.ts`) and the shipment's (`shipmentStateMachine.ts`). Every return status
 * write is a compare-and-set predicated on it (`returnRepository.transitionStatus`), and the
 * admin's `allowedActions` are read from it, never from a client's copy (D10, S9).
 */
export const RETURN_TRANSITIONS: Record<ReturnStatus, ReturnStatus[]> = {
  REQUESTED: ['APPROVED', 'REJECTED', 'CANCELLED'],
  APPROVED: ['PICKUP_SCHEDULED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED'],
  PICKUP_SCHEDULED: ['IN_TRANSIT', 'RECEIVED', 'CANCELLED'],
  IN_TRANSIT: ['RECEIVED', 'CANCELLED'],
  RECEIVED: ['INSPECTED'],
  INSPECTED: ['COMPLETING', 'REJECTED'],
  // Claimed by one `complete` call; the restock and the refund happen in between (A-017).
  COMPLETING: ['COMPLETED'],
  // Terminal.
  COMPLETED: [],
  REJECTED: [],
  CANCELLED: [],
};

/** A COMPLETING return untouched this long belonged to a request that died (A-017). */
export const COMPLETION_LEASE_MS = 120_000;

const DAY_MS = 86_400_000;

/**
 * A-090 (S4) - the instant the customer's return window closes: whole IST calendar days counted
 * from the IST day the goods were delivered, the end exclusive. Delivered on 10 March with a 7-day
 * window, a return may be raised until the end of 17 March IST and not from 00:00 IST on 18 March,
 * whatever the hour of the delivery. A 0-day window keeps the delivery day itself. `windowDays` is
 * the window's length, whichever setting feeds it.
 */
export function returnWindowClosesAt(deliveredAt: Date, windowDays: number): Date {
  return new Date(istNextDayStart(istDateString(deliveredAt)).getTime() + windowDays * DAY_MS);
}

/**
 * Whether a customer may still raise a return at `now`. Nothing delivered yet means the window has
 * not started, not that it has closed.
 */
export function withinReturnWindow(
  deliveredAt: Date | null,
  windowDays: number,
  now: Date,
): boolean {
  if (!deliveredAt) return true;
  return now.getTime() < returnWindowClosesAt(deliveredAt, windowDays).getTime();
}

export function canTransition(from: ReturnStatus, to: ReturnStatus): boolean {
  return RETURN_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * The table's answer for one move: RETURN_TRANSITION_INVALID when it is no. The table has no edge
 * from a status to itself, so approving an approved return (or inspecting an inspected one again,
 * which would overwrite what was found in the box) is refused rather than redone.
 */
export function assertTransition(returnNumber: string, from: ReturnStatus, to: ReturnStatus): void {
  if (!canTransition(from, to)) {
    throw new AppError(
      409,
      'RETURN_TRANSITION_INVALID',
      `Return ${returnNumber} cannot go from ${from} to ${to}`,
      { from, to, allowed: RETURN_TRANSITIONS[from] ?? [] },
    );
  }
}

/** The status each admin action moves a return to: the edge the table must allow. */
const ACTION_TARGET: Record<ReturnAction, ReturnStatus> = {
  APPROVE: 'APPROVED',
  REJECT: 'REJECTED',
  RECEIVE: 'RECEIVED',
  INSPECT: 'INSPECTED',
  COMPLETE: 'COMPLETING',
};

/**
 * D10 - what the admin can do to this return now. COMPLETE is also offered for a completion a dead
 * request left behind (COMPLETING past its lease), which `complete` takes over.
 */
export function returnAllowedActions(
  request: { status: string; updatedAt: Date },
  now: Date = new Date(),
): ReturnAllowedAction[] {
  const status = request.status as ReturnStatus;
  const staleCompletion =
    status === 'COMPLETING' && request.updatedAt.getTime() < now.getTime() - COMPLETION_LEASE_MS;

  return (Object.keys(ACTION_TARGET) as ReturnAction[])
    .filter(
      (action) =>
        canTransition(status, ACTION_TARGET[action]) || (action === 'COMPLETE' && staleCompletion),
    )
    .map((action) => ({ action }));
}
