import type { ShipmentEvent } from '@prisma/client';

import type { ShipmentStatus } from '@shared/enums';
import type { PublicShipmentTrackingDto } from '@shared/types/fulfilment';

/**
 * What a shopper reads of a parcel's timeline: anyone holding its tracking number (BC-47) and the
 * order's owner (`GET /me/orders/{orderNumber}/shipments`) alike.
 *
 * Staff write free text on a shipment - a cancel reason, a manual status's description and place,
 * an NDR note - for each other. None of it reaches a shopper: an entry staff or the system wrote
 * answers the standard words for its status, and no place. A courier's scans (Phase 10) keep the
 * courier's own words and place. What staff mean a customer to read goes on the order, in a note
 * marked for the customer.
 */
export const PUBLIC_TRACKING_WORDS: Readonly<Record<ShipmentStatus, string>> = {
  DRAFT: 'Your order is being prepared for dispatch.',
  READY: 'Your parcel is packed and ready to leave.',
  AWB_ASSIGNED: 'Your parcel has been booked for delivery.',
  PICKUP_SCHEDULED: 'A pickup has been booked for your parcel.',
  PICKED_UP: 'Your parcel has left our workshop.',
  IN_TRANSIT: 'Your parcel is on its way.',
  OUT_FOR_DELIVERY: 'Your parcel is out for delivery today.',
  DELIVERED: 'Your parcel was delivered.',
  UNDELIVERED:
    'We couldn’t deliver your parcel this time. We’ll be in touch to arrange another try.',
  RTO_INITIATED: 'This parcel is on its way back to us. We’ll be in touch.',
  RTO_DELIVERED: 'This parcel has come back to us. We’ll contact you about it.',
  CANCELLATION_REQUESTED: 'This shipment is being cancelled.',
  CANCELLED: 'This shipment was cancelled.',
  LOST: 'We can’t find this parcel right now. We’re looking into it — call us if you need it sooner.',
};

/** Where a courier's own words come from: its webhook and its tracking feed. */
const COURIER_SOURCES: ReadonlySet<string> = new Set(['PROVIDER_WEBHOOK', 'PROVIDER_POLL']);

type TimelineEvent = Pick<
  ShipmentEvent,
  'status' | 'description' | 'location' | 'source' | 'occurredAt' | 'isCustomerVisible'
>;

/** The customer-visible events, oldest first, in the words a shopper may read. */
export function publicTimeline(events: TimelineEvent[]): PublicShipmentTrackingDto['timeline'] {
  return events
    .filter((event) => event.isCustomerVisible)
    .flatMap((event) => {
      const status = event.status as ShipmentStatus | null;
      const occurredAt = event.occurredAt.toISOString();

      if (COURIER_SOURCES.has(event.source)) {
        return [{ status, description: event.description, location: event.location, occurredAt }];
      }

      // Nothing standard can be said of an entry without a status: it stays off the public page.
      return status
        ? [{ status, description: PUBLIC_TRACKING_WORDS[status], location: null, occurredAt }]
        : [];
    });
}
