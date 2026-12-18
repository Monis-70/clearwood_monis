import type { Request, Response } from 'express';

import type {
  AdminReturnCreateInput,
  AdminReturnListQuery,
  AdminShipmentListQuery,
  AssignAwbInput,
  AwbParam,
  NdrActionInput,
  NdrListQuery,
  RefundPreviewInput,
  RefundRequestInput,
  ReturnApproveInput,
  ReturnCancelInput,
  ReturnCreateInput,
  ReturnInspectInput,
  ReturnPickupInput,
  ReturnRejectInput,
  SchedulePickupInput,
  ServiceabilityQuery,
  ShipmentCancelInput,
  ShipmentCreateInput,
  ShipmentStatusInput,
  ShippingSettingsInput,
} from '@shared/schemas/fulfilment';
import type { RefundApproveInput, RefundExecuteInput } from '@shared/schemas/fulfilment';
import type { ShippingSettingsDto } from '@shared/types/fulfilment';

import { auditService } from '../modules/auth/audit.service';
import { ndrService } from '../modules/fulfilment/ndr.service';
import { returnService } from '../modules/fulfilment/return.service';
import { shipmentService } from '../modules/fulfilment/shipment.service';
import { shippingSettingsService } from '../modules/fulfilment/shippingSettings.service';
import { trackingService } from '../modules/fulfilment/tracking.service';
import { orderService, shopperReturn } from '../modules/orders/order.service';
import { refundService } from '../modules/payments/refund/refund.service';
import { orderRepository } from '../repositories/order.repository';
import { refundRepository } from '../repositories/payment.repository';
import { AppError } from '../utils/AppError';
import { requestContext, type RequestContext } from '../utils/requestContext';
import { created, ok, paginated } from '../utils/response';

/** R1 — thin: resolve the caller, call a service, answer through the one envelope. */

interface Actor {
  actorType: 'ADMIN' | 'CUSTOMER' | 'SYSTEM';
  actorId: string | null;
  actorName: string | null;
  /** UX-45 - the request a status change came from, for the audit row its transaction writes. */
  actorEmail?: string | null;
  request?: RequestContext | null;
}

/** Narrower, for services that only ever act on behalf of staff or the system. */
type StaffActor = Actor & { actorType: 'ADMIN' | 'SYSTEM' };

function adminActor(req: Request): StaffActor {
  return {
    actorType: 'ADMIN',
    actorId: req.auth?.principalId ?? null,
    actorName: req.auth?.displayName ?? null,
    actorEmail: req.auth?.email ?? null,
    request: requestContext(req),
  };
}

function customerActor(req: Request): Actor {
  if (req.auth?.realm !== 'CUSTOMER') {
    throw new AppError(401, 'NOT_AUTHENTICATED', 'Sign in to continue');
  }

  return {
    actorType: 'CUSTOMER',
    actorId: req.auth.principalId,
    actorName: req.auth.displayName ?? null,
    request: requestContext(req),
  };
}

/** A customer may only ever see their own order. */
async function ownedOrder(req: Request, orderNumber: string) {
  const customerId = customerActor(req).actorId;
  const order = await orderRepository.findByNumber(orderNumber);

  if (!order || order.customerId !== customerId) {
    // Deliberately 404, not 403: existence is itself information.
    throw AppError.notFound('Order not found');
  }

  return order;
}

/* ------------------------------------------------------------- shipments */

export const adminShipmentController = {
  async list(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as AdminShipmentListQuery;
    const page = await shipmentService.listForAdmin(query);

    paginated(res, page.items.map(shipmentService.toDto), page);
  },

  async detail(req: Request, res: Response): Promise<void> {
    const { shipmentNumber } = req.params as { shipmentNumber: string };
    ok(res, shipmentService.toDto(await shipmentService.getByNumber(shipmentNumber)));
  },

  async forOrder(req: Request, res: Response): Promise<void> {
    const { orderNumber } = req.params as { orderNumber: string };
    const order = await orderRepository.findByNumber(orderNumber);
    if (!order) throw AppError.notFound('Order not found');

    const shipments = await shipmentService.listForOrder(order.id);
    ok(res, {
      shipments: shipments.map(shipmentService.toDto),
      remaining: await shipmentService.remainingQuantities(order),
    });
  },

  async create(req: Request, res: Response): Promise<void> {
    const { orderNumber } = req.params as { orderNumber: string };
    const shipment = await shipmentService.create(
      orderNumber,
      req.body as ShipmentCreateInput,
      adminActor(req),
    );

    await auditService.recordFromRequest(req, {
      action: 'CREATE',
      entity: 'Shipment',
      entityId: shipment.id,
      meta: { shipmentNumber: shipment.shipmentNumber, orderNumber },
    });

    created(res, shipmentService.toDto(shipment));
  },

  async serviceability(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as ServiceabilityQuery;
    const orderNumber = (req.params as { orderNumber?: string }).orderNumber;

    ok(res, await shipmentService.serviceability(query, orderNumber ? { orderNumber } : {}));
  },

  async assignAwb(req: Request, res: Response): Promise<void> {
    const { shipmentNumber } = req.params as { shipmentNumber: string };
    // UX-45 - each status move writes its own audit row (the AWB in it), in its transaction.
    const shipment = await shipmentService.assignAwb(
      shipmentNumber,
      req.body as AssignAwbInput,
      adminActor(req),
    );

    ok(res, shipmentService.toDto(shipment));
  },

  async schedulePickup(req: Request, res: Response): Promise<void> {
    const { shipmentNumber } = req.params as { shipmentNumber: string };

    ok(
      res,
      shipmentService.toDto(
        await shipmentService.schedulePickup(
          shipmentNumber,
          req.body as SchedulePickupInput,
          adminActor(req),
        ),
      ),
    );
  },

  async setStatus(req: Request, res: Response): Promise<void> {
    const { shipmentNumber } = req.params as { shipmentNumber: string };
    const body = req.body as ShipmentStatusInput;

    const shipment = await trackingService.setStatus(
      shipmentNumber,
      {
        status: body.status,
        ...(body.description === undefined ? {} : { description: body.description }),
        ...(body.location === undefined ? {} : { location: body.location }),
        ...(body.occurredAt === undefined ? {} : { occurredAt: body.occurredAt }),
        isCustomerVisible: body.isCustomerVisible,
      },
      adminActor(req),
    );

    ok(res, shipmentService.toDto(shipment));
  },

  async sync(req: Request, res: Response): Promise<void> {
    const { shipmentNumber } = req.params as { shipmentNumber: string };
    ok(res, shipmentService.toDto(await trackingService.sync(shipmentNumber)));
  },

  async cancel(req: Request, res: Response): Promise<void> {
    const { shipmentNumber } = req.params as { shipmentNumber: string };
    // UX-45 - the cancel's audit row (WARNING) is written with its status, in one transaction.
    const shipment = await shipmentService.cancel(
      shipmentNumber,
      req.body as ShipmentCancelInput,
      adminActor(req),
    );

    ok(res, shipmentService.toDto(shipment));
  },
};

/* ------------------------------------------------------------------- NDR */

export const adminNdrController = {
  async list(req: Request, res: Response): Promise<void> {
    const page = await ndrService.list(req.query as unknown as NdrListQuery);
    paginated(res, page.items, page);
  },

  async act(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const record = await ndrService.act(id, req.body as NdrActionInput, adminActor(req));

    await auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'NdrRecord',
      entityId: id,
      meta: { action: (req.body as NdrActionInput).action },
    });

    ok(res, record);
  },
};

/* --------------------------------------------------------------- returns */

export const adminReturnController = {
  async list(req: Request, res: Response): Promise<void> {
    const page = await returnService.listForAdmin(req.query as unknown as AdminReturnListQuery);
    paginated(res, page.items.map(returnService.toAdminDto), page);
  },

  /**
   * A-047 (D2) - staff raise a return for the customer who called or wrote; its audit row and the
   * order's move are written with it.
   */
  async raise(req: Request, res: Response): Promise<void> {
    const { orderNumber } = req.params as { orderNumber: string };
    const request = await returnService.create(
      orderNumber,
      req.body as AdminReturnCreateInput,
      adminActor(req),
    );

    created(res, returnService.toAdminDto(request));
  },

  async detail(req: Request, res: Response): Promise<void> {
    const { returnNumber } = req.params as { returnNumber: string };
    ok(res, returnService.toAdminDto(await returnService.getByNumber(returnNumber)));
  },

  async approve(req: Request, res: Response): Promise<void> {
    const { returnNumber } = req.params as { returnNumber: string };
    // UX-45 - every step of a return writes its audit row in its own transaction.
    const request = await returnService.approve(
      returnNumber,
      req.body as ReturnApproveInput,
      adminActor(req),
    );

    ok(res, returnService.toAdminDto(request));
  },

  async reject(req: Request, res: Response): Promise<void> {
    const { returnNumber } = req.params as { returnNumber: string };

    ok(
      res,
      returnService.toAdminDto(
        await returnService.reject(returnNumber, req.body as ReturnRejectInput, adminActor(req)),
      ),
    );
  },

  async receive(req: Request, res: Response): Promise<void> {
    const { returnNumber } = req.params as { returnNumber: string };
    ok(
      res,
      returnService.toAdminDto(await returnService.markReceived(returnNumber, adminActor(req))),
    );
  },

  /** D2 - who collects the goods and when; its audit row is written with the change. */
  async updatePickup(req: Request, res: Response): Promise<void> {
    const { returnNumber } = req.params as { returnNumber: string };
    const request = await returnService.updatePickup(
      returnNumber,
      req.body as ReturnPickupInput,
      adminActor(req),
    );

    ok(res, returnService.toAdminDto(request));
  },

  async inspect(req: Request, res: Response): Promise<void> {
    const { returnNumber } = req.params as { returnNumber: string };
    const request = await returnService.inspect(
      returnNumber,
      req.body as ReturnInspectInput,
      adminActor(req),
    );

    ok(res, returnService.toAdminDto(request));
  },

  /** D2 - the customer no longer sends the goods; its audit row is written with it (WARNING). */
  async cancel(req: Request, res: Response): Promise<void> {
    const { returnNumber } = req.params as { returnNumber: string };
    const { note } = req.body as ReturnCancelInput;

    ok(
      res,
      returnService.toAdminDto(await returnService.cancel(returnNumber, adminActor(req), note)),
    );
  },

  async complete(req: Request, res: Response): Promise<void> {
    const { returnNumber } = req.params as { returnNumber: string };
    const request = await returnService.complete(returnNumber, adminActor(req));

    ok(res, returnService.toAdminDto(request));
  },
};

/* --------------------------------------------------------------- refunds */

export const adminRefundController = {
  /**
   * A live preview, with no side effects.
   *
   * An admin about to return somebody's money should see the line maths AND which linked account
   * each rupee comes out of before they commit.
   */
  async preview(req: Request, res: Response): Promise<void> {
    const { orderNumber } = req.params as { orderNumber: string };
    ok(res, await refundService.preview(orderNumber, req.body as RefundPreviewInput));
  },

  async request(req: Request, res: Response): Promise<void> {
    const { orderNumber } = req.params as { orderNumber: string };
    const refund = await refundService.request(
      orderNumber,
      req.body as RefundRequestInput,
      adminActor(req),
    );

    await auditService.recordFromRequest(req, {
      action: 'CREATE',
      entity: 'Refund',
      entityId: refund.id,
      severity: 'CRITICAL',
      meta: { refundNumber: refund.refundNumber, amountPaise: refund.amountPaise },
    });

    created(res, refundService.withActions(refund));
  },

  async approve(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const refund = await refundService.approve(id, adminActor(req));

    await auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'Refund',
      entityId: id,
      severity: 'CRITICAL',
      meta: { note: (req.body as RefundApproveInput).note ?? null },
    });

    ok(res, refundService.withActions(refund));
  },

  async execute(req: Request, res: Response): Promise<void> {
    const { id } = req.params as { id: string };
    const body = req.body as RefundExecuteInput;

    const refund = await auditService.attempt(
      req,
      {
        action: 'UPDATE',
        entity: 'Refund',
        entityId: id,
        // UX-76: named for the refund's number.
        entityLabel: (await refundRepository.findById(id))?.refundNumber ?? null,
        severity: 'CRITICAL',
        // A-038 (D3): the offline payout of a cash-on-delivery refund, by its reference only.
        meta: body.payout
          ? { payoutMethod: body.payout.method, payoutReference: body.payout.reference }
          : {},
      },
      () =>
        refundService.execute(
          id,
          {
            speed: body.speed,
            ...(body.reverseTransfers === undefined
              ? {}
              : { reverseTransfers: body.reverseTransfers }),
            ...(body.payout ? { payout: body.payout } : {}),
          },
          adminActor(req),
        ),
      (executed) => ({
        status: executed?.status ?? null,
        providerRefundId: executed?.providerRefundId ?? null,
      }),
    );

    ok(res, refund ? refundService.withActions(refund) : refund);
  },
};

/* ------------------------------------------------------ shipping settings */

/** The values an audit row compares: what the admin can change, not the choices offered. */
function settingValues(settings: ShippingSettingsDto): Record<string, unknown> {
  return {
    defaultProviderCode: settings.defaultProviderCode,
    defaultPickupLocationCode: settings.defaultPickupLocationCode,
    returnWindowDays: settings.returnWindowDays,
  };
}

export const adminShippingSettingsController = {
  async read(_req: Request, res: Response): Promise<void> {
    ok(res, await shippingSettingsService.read());
  },

  /** A-185: the fields given are written together; the answer is what shipments now act on. */
  async update(req: Request, res: Response): Promise<void> {
    const before = await shippingSettingsService.read();
    const after = await shippingSettingsService.update(req.body as ShippingSettingsInput);

    await auditService.recordFromRequest(req, {
      action: 'SETTING_CHANGED',
      entity: 'ShippingSettings',
      entityId: null,
      severity: 'NOTICE',
      changes: auditService.diff(settingValues(before), settingValues(after)),
    });

    ok(res, after);
  },
};

/* ------------------------------------------------ customer-facing surface */

export const customerFulfilmentController = {
  /** The shipment timeline for one of my orders. */
  async shipments(req: Request, res: Response): Promise<void> {
    const { orderNumber } = req.params as { orderNumber: string };
    const order = await ownedOrder(req, orderNumber);

    const shipments = await shipmentService.listForOrder(order.id);
    ok(
      res,
      shipments.map((shipment) => shipmentService.toCustomerDto(shipment)),
    );
  },

  /**
   * FEATURE-FLAGGED: the shopper's own returns of this order, as the shopper reads them (D2, A-200's
   * rule: `ShopperReturnDto`, never who collects one or what staff typed).
   */
  async returns(req: Request, res: Response): Promise<void> {
    const { orderNumber } = req.params as { orderNumber: string };
    const order = await ownedOrder(req, orderNumber);

    ok(res, await orderService.returnsForCustomer(order.id));
  },

  /** What is still eligible to come back, so the UI never offers an impossible return. */
  async returnable(req: Request, res: Response): Promise<void> {
    const { orderNumber } = req.params as { orderNumber: string };
    const order = await ownedOrder(req, orderNumber);

    ok(res, {
      withinWindow: await returnService.isWithinWindow(order),
      items: await returnService.returnableQuantities(order),
    });
  },

  async requestReturn(req: Request, res: Response): Promise<void> {
    const { orderNumber } = req.params as { orderNumber: string };
    await ownedOrder(req, orderNumber);

    const request = await returnService.create(
      orderNumber,
      req.body as Omit<ReturnCreateInput, 'orderNumber'>,
      customerActor(req),
    );

    // Just raised: no refund yet.
    created(res, shopperReturn(request, []));
  },

  /**
   * Public tracking by AWB, for the link in a delivery email.
   *
   * BC-47: the shared `PublicShipmentTrackingDto` and nothing else - no addresses, no totals, no
   * customer identity.
   */
  async trackByAwb(req: Request, res: Response): Promise<void> {
    const { awb } = req.params as unknown as AwbParam;
    ok(res, await shipmentService.trackByAwb(awb));
  },
};

export const fulfilmentOrderController = { orderService };
