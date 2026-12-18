import { NDR_ACTIONS, type NdrAction, type NdrStatus } from '@shared/enums';
import type { NdrActionInput, NdrListQuery } from '@shared/schemas/fulfilment';
import { istDateString } from '@shared/time';
import type { NdrActionResultDto, NdrAllowedAction, NdrRecordDto } from '@shared/types/fulfilment';

import { logger } from '../../config/logger';
import { runInTransaction } from '../../events/outbox';
import type { PageResult } from '../../repositories/helpers';
import {
  NDR_WAITING_STATUSES,
  ndrRepository,
  shipmentRepository,
  type NdrWithParcel,
} from '../../repositories/shipment.repository';
import { AppError } from '../../utils/AppError';
import type { RequestContext } from '../../utils/requestContext';
import { auditService } from '../auth/audit.service';

import { providerGateway } from './providerGateway.service';
import { shipmentService } from './shipment.service';

/**
 * NDR — a delivery that failed and now needs a decision.
 *
 * An undelivered parcel is not a system error, it is a customer who was out. Somebody has to
 * choose: try again, or send it back. This is the queue that choice is made from.
 *
 * Only what the manual and mock drivers exercise is implemented; a provider that cannot act on an
 * NDR still records the decision locally, so the queue never silently swallows one.
 */

interface Actor {
  actorType: 'ADMIN' | 'SYSTEM';
  actorId: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  /** A-128 - the request the decision came from, for the audit row its transaction writes. */
  request?: RequestContext | null;
}

/** A-088 - the refusal of a decision for a parcel no longer waiting on one. */
function notActionable(
  record: { id: string },
  shipment: { shipmentNumber: string; status: string },
): AppError {
  return new AppError(
    422,
    'NDR_NOT_ACTIONABLE',
    `Shipment ${shipment.shipmentNumber} is ${shipment.status}: its failed delivery is no longer waiting on a decision`,
    {
      ndrId: record.id,
      shipmentNumber: shipment.shipmentNumber,
      shipmentStatus: shipment.status,
    },
  );
}

/** A-088 - an NDR that still waits on an outcome: a decision can be recorded on it. */
function waiting(status: string): boolean {
  return (NDR_WAITING_STATUSES as readonly string[]).includes(status);
}

/**
 * BC-72 sibling - what makes one decision one courier call in the operation journal: the action,
 * the failed attempt it answers (`attemptCount` as the decision recorded it) and, for a
 * reattempt, its day in India. A retried click asks the courier nothing more; a decision after
 * another failed attempt, or for another day, is a new instruction and is sent.
 */
function decisionSalt(input: NdrActionInput, attemptCount: number): string {
  const day = input.reattemptDate ? istDateString(input.reattemptDate) : '';
  return `${input.action}:${attemptCount}:${day}`;
}

/**
 * A-210 - the decisions `act` accepts now, from the rules it enforces: every action while the NDR
 * still waits on an outcome and its parcel is UNDELIVERED; none otherwise.
 */
export function ndrAllowedActions(
  record: { status: string },
  parcelStatus: string,
): NdrAllowedAction[] {
  return waiting(record.status) && parcelStatus === 'UNDELIVERED'
    ? NDR_ACTIONS.map((action) => ({ action }))
    : [];
}

/**
 * BC-66 - the admin's `NdrRecordDto`: no raw row leaves this module (A-151). `shipment` is kept as
 * the list answered it before (deprecated until Phase 8). A-210 - with what can be decided now.
 */
function toDto(record: NdrWithParcel): NdrRecordDto {
  return {
    id: record.id,
    shipmentId: record.shipmentId,
    shipmentNumber: record.shipment.shipmentNumber,
    orderId: record.shipment.orderId,
    orderNumber: record.shipment.order.orderNumber,
    awbNumber: record.shipment.awbNumber,
    reason: record.reason,
    reasonCode: record.reasonCode,
    attemptCount: record.attemptCount,
    status: record.status as NdrStatus,
    actionTaken: record.actionTaken as NdrAction | null,
    actionNote: record.actionNote,
    actedById: record.actedById,
    actedAt: record.actedAt?.toISOString() ?? null,
    raisedAt: record.raisedAt.toISOString(),
    providerNdrId: record.providerNdrId,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    shipment: {
      shipmentNumber: record.shipment.shipmentNumber,
      awbNumber: record.shipment.awbNumber,
      orderId: record.shipment.orderId,
    },
    allowedActions: ndrAllowedActions(record, record.shipment.status),
  };
}

export const ndrService = {
  async list(query: NdrListQuery): Promise<PageResult<NdrRecordDto>> {
    const page = await ndrRepository.list(query);
    return { ...page, items: page.items.map(toDto) };
  },

  async get(id: string) {
    const record = await ndrRepository.findById(id);
    if (!record) throw AppError.notFound('NDR record not found');
    return record;
  },

  /**
   * Records the decision, and asks the courier to carry it out when it can.
   *
   * The local record is written even when the provider cannot act, because the decision itself is
   * the thing that must not be lost — a reattempt nobody booked is recoverable, a reattempt nobody
   * remembers deciding is not. A-088 - it is decided and written in one transaction that takes the
   * order's lock first, like every move of its parcels: the parcel read again, still UNDELIVERED,
   * the NDR written by compare-and-set on a status still waiting on an outcome, and for RETURN the
   * parcel sent back with it. A parcel that moved meanwhile (delivered, lost, out again) is 422
   * NDR_NOT_ACTIONABLE and nothing is written. The courier is asked only once the decision is
   * written, outside the transaction, so a decision that lost its race asks the courier nothing.
   */
  async act(id: string, input: NdrActionInput, actor: Actor): Promise<NdrActionResultDto> {
    const record = await this.get(id);

    if (!waiting(record.status)) {
      throw new AppError(409, 'NDR_ALREADY_RESOLVED', 'This NDR has already been dealt with');
    }

    const shipment = await shipmentRepository.findById(record.shipmentId);
    if (!shipment) throw AppError.notFound('Shipment not found');

    // A-088 - a decision is for a parcel that failed delivery and still waits on one. Acted on
    // after the parcel moved on, RETURN would ask the courier to bring back a parcel it is
    // delivering or has delivered.
    if (shipment.status !== 'UNDELIVERED') throw notActionable(record, shipment);

    const updated = await runInTransaction(async (tx) => {
      await shipmentRepository.lockOrder(shipment.orderId, tx);
      const parcel = await shipmentRepository.findById(shipment.id, tx);
      if (!parcel || parcel.status !== 'UNDELIVERED')
        throw notActionable(record, parcel ?? shipment);

      // A-128: the record as the decision finds it, under the order's lock every decision takes.
      const before = await ndrRepository.findById(record.id, tx);
      const decided = await ndrRepository.decideIn(tx, record.id, {
        // RETURN is the decision to send it back; everything else keeps the NDR open for an outcome.
        status: input.action === 'RETURN' ? 'RTO' : 'ACTION_REQUESTED',
        actionTaken: input.action,
        actionNote: input.note ?? null,
        actedById: actor.actorId,
        actedAt: new Date(),
      });
      if (!decided) throw notActionable(record, parcel);
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'NdrRecord',
        entityId: record.id,
        entityLabel: parcel.shipmentNumber,
        actor,
        changes: auditService.diff(
          {
            status: before?.status ?? null,
            actionTaken: before?.actionTaken ?? null,
            actionNote: before?.actionNote ?? null,
          },
          {
            status: decided.status,
            actionTaken: decided.actionTaken,
            actionNote: decided.actionNote,
          },
        ),
        meta: { action: input.action },
      });

      // RTO is a real movement of goods, so the parcel follows the decision, with it.
      if (input.action === 'RETURN') {
        const moved = await shipmentService.moveIn(tx, parcel, 'RTO_INITIATED', {
          actor,
          event: {
            description: input.note ?? 'Return to origin requested',
            isCustomerVisible: true,
          },
        });
        if (!moved) throw notActionable(record, parcel);
        await shipmentService.allocateCod(parcel.orderId, tx);
        await shipmentService.followParcelsIn(tx, parcel.orderId, actor, moved);
        // A-210 - the answer reads the parcel where the decision left it.
        return { ...decided, shipment: { ...decided.shipment, status: moved.to } };
      }

      return decided;
    });

    let providerAccepted = false;

    if (shipment.awbNumber) {
      const { row, driver } = await providerGateway.resolve(shipment.providerCode);

      if (driver.capabilities().supportsNdr) {
        try {
          const result = await providerGateway.run(
            {
              providerCode: row.code,
              providerId: row.id,
              operation: 'actOnNdr',
              entityType: 'NdrRecord',
              entityId: record.id,
              salt: decisionSalt(input, updated.attemptCount),
            },
            (candidate) =>
              candidate.actOnNdr({
                awbNumber: shipment.awbNumber!,
                action: input.action,
                ...(input.note === undefined ? {} : { note: input.note }),
                ...(input.reattemptDate === undefined
                  ? {}
                  : { reattemptDate: input.reattemptDate }),
              }),
          );

          providerAccepted = result.accepted;
        } catch (error) {
          // The decision stands; the courier can be chased separately.
          logger.error(
            { ndrId: record.id, err: error },
            'courier refused the NDR action — decision recorded locally',
          );
        }
      }
    }

    logger.info(
      { ndrId: record.id, action: input.action, providerAccepted },
      'NDR action recorded',
    );

    return { ...toDto(updated), providerAccepted };
  },
};
