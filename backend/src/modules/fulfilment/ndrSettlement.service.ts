import type { Prisma } from '@prisma/client';

import { prisma } from '../../config/prisma';
import { ndrRepository, shipmentRepository } from '../../repositories/shipment.repository';
import { auditService, type StatusActor } from '../auth/audit.service';

/*
 * A-088 - a delivery problem (NDR) ends with its parcel: RESOLVED when the parcel was delivered
 * after all, CLOSED when it came back to us, was cancelled or was lost.
 */

/** Parcel statuses that end a delivery problem. */
const ENDED_STATUSES: readonly string[] = ['DELIVERED', 'RTO_DELIVERED', 'CANCELLED', 'LOST'];

const SYSTEM_ACTOR: StatusActor = { actorType: 'SYSTEM', actorName: 'ndr:settle' };

/** A parcel that reached its end, as the settlement names it. */
interface EndedParcel {
  id: string;
  status: string;
  shipmentNumber: string;
  orderId: string;
}

/** One delivery problem settled (or, in a dry run, one that would be). */
export interface NdrSettlement {
  ndrId: string;
  shipmentNumber: string;
  shipmentStatus: string;
  from: string;
  to: 'RESOLVED' | 'CLOSED';
}

function outcomeFor(parcelStatus: string): 'RESOLVED' | 'CLOSED' {
  return parcelStatus === 'DELIVERED' ? 'RESOLVED' : 'CLOSED';
}

export const ndrSettlementService = {
  /**
   * Settles the delivery problems still waiting on a parcel that reached its end, in the caller's
   * transaction (which holds the order's lock): each by compare-and-set on a status still waiting
   * on an outcome, with an audit row. The move that ends the parcel calls it
   * (`shipmentService.moveIn`), and so does the repair of NDRs left open before it did.
   */
  async settleIn(
    tx: Prisma.TransactionClient,
    parcel: EndedParcel,
    actor: StatusActor,
  ): Promise<NdrSettlement[]> {
    const to = outcomeFor(parcel.status);
    const settled: NdrSettlement[] = [];

    for (const ndr of await ndrRepository.waitingFor(parcel.id, tx)) {
      if (!(await ndrRepository.settleIn(tx, ndr.id, to))) continue;
      await auditService.recordStatusChangeIn(tx, {
        entity: 'NdrRecord',
        entityId: ndr.id,
        from: ndr.status,
        to,
        actor,
        meta: {
          shipmentNumber: parcel.shipmentNumber,
          orderId: parcel.orderId,
          shipmentStatus: parcel.status,
        },
      });
      settled.push({
        ndrId: ndr.id,
        shipmentNumber: parcel.shipmentNumber,
        shipmentStatus: parcel.status,
        from: ndr.status,
        to,
      });
    }

    return settled;
  },

  /**
   * `npm run ndr:settle` - the delivery problems left waiting on parcels that had already ended
   * (delivered, back with us, cancelled, lost) by moves made before A-088. A dry run lists what
   * it would settle and writes nothing; `apply` settles them through `settleIn`, one parcel per
   * transaction under its order's lock. Bounded: pages of `batch`, at most `limit` NDRs a run
   * (`more` says another run has work). Idempotent: a settled NDR is no longer found.
   */
  async settleStale(options: { apply: boolean; batch?: number; limit?: number }): Promise<{
    applied: boolean;
    checked: number;
    settled: NdrSettlement[];
    failures: { ndrId: string; error: string }[];
    more: boolean;
  }> {
    const batch = options.batch ?? 100;
    const limit = options.limit ?? 1_000;
    const settled: NdrSettlement[] = [];
    const failures: { ndrId: string; error: string }[] = [];
    const parcelsDone = new Set<string>();
    let checked = 0;
    let after: string | undefined;

    while (checked < limit) {
      const page = await ndrRepository.listUnsettled(
        ENDED_STATUSES,
        Math.min(batch, limit - checked),
        after,
      );
      if (page.length === 0) break;

      for (const ndr of page) {
        checked += 1;
        const parcel = ndr.shipment;

        if (!options.apply) {
          settled.push({
            ndrId: ndr.id,
            shipmentNumber: parcel.shipmentNumber,
            shipmentStatus: parcel.status,
            from: ndr.status,
            to: outcomeFor(parcel.status),
          });
          continue;
        }

        // A parcel's first waiting NDR settles all of them.
        if (parcelsDone.has(parcel.id)) continue;
        parcelsDone.add(parcel.id);
        try {
          const done = await prisma.$transaction(async (tx) => {
            await shipmentRepository.lockOrder(parcel.orderId, tx);
            const current = await shipmentRepository.findById(parcel.id, tx);
            if (!current || !ENDED_STATUSES.includes(current.status)) return [];
            return this.settleIn(tx, current, SYSTEM_ACTOR);
          });
          settled.push(...done);
        } catch (error) {
          failures.push({
            ndrId: ndr.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      after = page[page.length - 1]!.id;
    }

    const more =
      checked >= limit && (await ndrRepository.listUnsettled(ENDED_STATUSES, 1, after)).length > 0;

    return { applied: options.apply, checked, settled, failures, more };
  },
};
