import type { Request, Response } from 'express';

import type { IdParam, ListQuery } from '@shared/schemas/common';
import type {
  AdminOrderCancelInput,
  AdminOrderListQuery,
  AdminOrderStatusInput,
  CheckoutContactVerifyInput,
  CheckoutInitInput,
  CheckoutPatchInput,
  CodCollectedInput,
  MyOrderListQuery,
  OrderCancelInput,
  OrderNumberParam,
  OrderTrackInput,
  PaymentSettingsInput,
  PlaceOrderInput,
  ReconcileInput,
  SplitAccountCreateInput,
  SplitAccountUpdateInput,
  SplitRuleCreateInput,
  SplitRuleListQuery,
  SplitRuleUpdateInput,
  SplitSimulateInput,
  VerifyPaymentInput,
  WebhookListQuery,
} from '@shared/schemas/order';

import { auditService } from '../modules/auth/audit.service';
import { paymentReconciliationJob } from '../jobs/definitions';
import { PROCESS_OWNER, runJob } from '../jobs/jobRunner';
import { cartIdentity } from '../modules/cart/cartIdentity';
import { cartService } from '../modules/cart/cart.service';
import {
  checkoutService,
  type CheckoutOwner,
  type RequestMeta,
} from '../modules/orders/checkout.service';
import { ledgerIntegrityService } from '../modules/orders/ledgerIntegrity.service';
import { orderService } from '../modules/orders/order.service';
import { webhookService } from '../modules/orders/webhook.service';
import { paymentAdminService } from '../modules/payments/paymentAdmin.service';
import { codCollectionService } from '../modules/payments/codCollection.service';
import { refundService } from '../modules/payments/refund/refund.service';
import { splitService } from '../modules/payments/split/split.service';
import { orderRepository } from '../repositories/order.repository';
import { webhookEventRepository } from '../repositories/payment.repository';
import { AppError } from '../utils/AppError';
import { requestContext } from '../utils/requestContext';
import { created, ok, onSuccess, paginated } from '../utils/response';

/** R1 — thin: resolve the caller, call a service, answer through the one envelope. */

function customerIdOf(req: Request): string | null {
  return req.auth?.realm === 'CUSTOMER' ? req.auth.principalId : null;
}

function requireCustomer(req: Request): string {
  const customerId = customerIdOf(req);
  if (!customerId) throw new AppError(401, 'NOT_AUTHENTICATED', 'Sign in to continue');
  return customerId;
}

/**
 * A guest checks out with the same signed cart cookie they have been shopping with. A-202: given
 * `res`, the cookie is renewed only once the request has succeeded (a refused one stores nothing).
 */
function ownerOf(req: Request, res?: Response): CheckoutOwner {
  const owner = cartIdentity.resolve(req);
  if (res && !owner.customerId) onSuccess(res, () => cartIdentity.persist(res, owner));
  return { customerId: owner.customerId, sessionId: owner.sessionId };
}

/** A-023 - the caller's address, User-Agent and Referer, each fitting the order's columns. */
function metaOf(req: Request): RequestMeta {
  const { ip, userAgent, referrer } = requestContext(req);
  return { ip, userAgent, referrer };
}

export const checkoutController = {
  async init(req: Request, res: Response): Promise<void> {
    const owner = ownerOf(req, res);
    // A-066's class: a shopper with no cart has nothing to check out, and none is opened for them.
    const cart = await cartService.find(owner);
    if (cart) await cartService.markGuestActive(owner, cart);

    created(
      res,
      await checkoutService.init(cart, req.body as CheckoutInitInput, owner, metaOf(req)),
    );
  },

  async get(req: Request, res: Response): Promise<void> {
    const { sessionId } = req.params as { sessionId: string };
    ok(res, await checkoutService.get(sessionId, ownerOf(req), metaOf(req)));
  },

  async patch(req: Request, res: Response): Promise<void> {
    const { sessionId } = req.params as { sessionId: string };
    ok(
      res,
      await checkoutService.patch(
        sessionId,
        req.body as CheckoutPatchInput,
        ownerOf(req),
        metaOf(req),
      ),
    );
  },

  /** A-026 (D2): a one-time code to the session's mobile number, before paying on delivery. */
  async requestContactCode(req: Request, res: Response): Promise<void> {
    const { sessionId } = req.params as { sessionId: string };
    ok(res, await checkoutService.requestContactCode(sessionId, ownerOf(req), metaOf(req)));
  },

  async verifyContact(req: Request, res: Response): Promise<void> {
    const { sessionId } = req.params as { sessionId: string };
    ok(
      res,
      await checkoutService.verifyContact(
        sessionId,
        req.body as CheckoutContactVerifyInput,
        ownerOf(req),
        metaOf(req),
      ),
    );
  },

  /** L1 — the body carries a provider and nothing that could influence the amount. */
  async place(req: Request, res: Response): Promise<void> {
    const { sessionId } = req.params as { sessionId: string };
    const owner = ownerOf(req, res);

    created(
      res,
      await checkoutService.place(sessionId, req.body as PlaceOrderInput, owner, metaOf(req)),
    );
  },

  async verify(req: Request, res: Response): Promise<void> {
    ok(res, await checkoutService.verifyPayment(req.body as VerifyPaymentInput));
  },

  async abandon(req: Request, res: Response): Promise<void> {
    const { sessionId } = req.params as { sessionId: string };
    ok(res, await checkoutService.abandon(sessionId, ownerOf(req)));
  },
};

export const orderController = {
  async list(req: Request, res: Response): Promise<void> {
    const customerId = requireCustomer(req);
    const page = await orderService.listForCustomer(
      customerId,
      req.query as unknown as MyOrderListQuery,
    );

    paginated(res, page.items, page);
  },

  async get(req: Request, res: Response): Promise<void> {
    const customerId = requireCustomer(req);
    const { orderNumber } = req.params as unknown as OrderNumberParam;

    ok(res, await orderService.getForCustomer(customerId, orderNumber));
  },

  async timeline(req: Request, res: Response): Promise<void> {
    const customerId = requireCustomer(req);
    const { orderNumber } = req.params as unknown as OrderNumberParam;

    ok(res, await orderService.timelineForCustomer(customerId, orderNumber));
  },

  /** Public and hard rate-limited: order number plus a matching contact, nothing sensitive back. */
  async track(req: Request, res: Response): Promise<void> {
    ok(res, await orderService.track(req.body as OrderTrackInput));
  },

  async cancel(req: Request, res: Response): Promise<void> {
    const customerId = requireCustomer(req);
    const { orderNumber } = req.params as unknown as OrderNumberParam;

    ok(
      res,
      await orderService.cancelForCustomer(customerId, orderNumber, req.body as OrderCancelInput, {
        request: requestContext(req),
      }),
    );
  },
};

export const webhookController = {
  /**
   * The raw body matters: the signature is computed over the exact bytes the provider sent, so
   * this route is mounted with `express.raw` and never sees the JSON parser.
   */
  async razorpay(req: Request, res: Response): Promise<void> {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body));
    const signature = req.get('x-razorpay-signature') ?? undefined;
    // A-012 - Razorpay identifies the event here; its body carries no id.
    const eventId = req.get('x-razorpay-event-id') ?? null;

    const result = await webhookService.receive('RAZORPAY', rawBody, signature, eventId);

    // 200 once the event is stored (A-033): processing is the worker's, and its failures are ours
    // to retry, not the provider's to hammer. Not stored is a 503, so Razorpay delivers it again.
    ok(res, result);
  },
};

export const adminOrderController = {
  async list(req: Request, res: Response): Promise<void> {
    const page = await orderService.listForAdmin(req.query as unknown as AdminOrderListQuery);
    paginated(res, page.items, page);
  },

  async detail(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    ok(res, await orderService.detailForAdmin(id));
  },

  async setStatus(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    const body = req.body as AdminOrderStatusInput;

    // UX-45 - the change writes its own audit row, in its transaction, with this request's context.
    const { order } = await orderService.setStatusForAdmin(id, body, {
      actorId: req.auth?.principalId ?? null,
      actorName: req.auth?.email ?? null,
      actorEmail: req.auth?.email ?? null,
      request: requestContext(req),
    });

    ok(res, order);
  },

  async cancel(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    const order = await orderRepository.findById(id);
    if (!order) throw AppError.notFound('Order not found', { id });

    // UX-45 - the cancel's audit row (severity WARNING) is written with the status, in one transaction.
    const result = await orderService.cancelForCustomer(
      null,
      order.orderNumber,
      req.body as AdminOrderCancelInput,
      {
        actorType: 'ADMIN',
        actorId: req.auth?.principalId ?? null,
        actorName: req.auth?.email ?? null,
        actorEmail: req.auth?.email ?? null,
        request: requestContext(req),
      },
    );

    ok(res, result);
  },

  /** A-038 (D3): the cash collected on delivery, recorded once - money only, audited. */
  async codCollected(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    const result = await codCollectionService.collect(id, req.body as CodCollectedInput, {
      actorId: req.auth?.principalId ?? null,
    });

    await auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'Order',
      entityId: id,
      severity: 'CRITICAL',
      meta: {
        action: 'COD_COLLECTED',
        paymentId: result.paymentId,
        amountPaise: result.amountPaise,
        reference: result.reference,
      },
    });

    ok(res, result);
  },

  async splitPreview(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    const order = await orderRepository.findById(id);
    if (!order) throw AppError.notFound('Order not found', { id });

    ok(res, await splitService.preview(order));
  },

  async retryTransfers(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    const result = await auditService.attempt(
      req,
      { action: 'UPDATE', entity: 'PaymentTransfer', entityId: id },
      () => splitService.retryTransfers(id),
      (outcome) => outcome,
    );

    ok(res, result);
  },

  /** A-018 - staff retry a reversal Razorpay refused; Razorpay is read back first. */
  async retryReversal(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    const reversal = await auditService.attempt(
      req,
      { action: 'UPDATE', entity: 'TransferReversal', entityId: id },
      () => refundService.retryReversal(id),
      (row) => ({ status: row.status, amountPaise: row.amountPaise }),
    );

    ok(res, {
      id: reversal.id,
      refundId: reversal.refundId,
      paymentTransferId: reversal.paymentTransferId,
      status: reversal.status,
      amountPaise: reversal.amountPaise,
      providerReversalId: reversal.providerReversalId,
      error: reversal.errorDescription,
    });
  },

  async ledgerCheck(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    ok(res, await ledgerIntegrityService.verifyOrder(id));
  },

  /**
   * @deprecated A-191 (lead decision D12): use `POST /api/v1/admin/jobs` with kind
   * `orders.reconcile` (the same options; the job's result is this report). This synchronous route
   * keeps its 200, its report and its 409 RECONCILIATION_RUNNING until the admin's final pass
   * (Phase 8): run inside a request, a backlog reads Razorpay past the request deadline.
   */
  async reconcile(req: Request, res: Response): Promise<void> {
    const input = req.body as ReconcileInput;

    // A-028, A-034 - under the worker's lease and within its batch: a click never runs beside it.
    const run = await runJob(paymentReconciliationJob, {
      owner: `admin:${req.auth?.principalId ?? 'unknown'}@${PROCESS_OWNER}`,
      force: true,
      ...(input.limit === undefined ? {} : { batchSize: input.limit }),
      input:
        input.olderThanMinutes === undefined ? {} : { olderThanMinutes: input.olderThanMinutes },
    });
    if (!run.ran || !run.result) {
      throw new AppError(
        409,
        'RECONCILIATION_RUNNING',
        'Reconciliation is already running. Try again in a minute.',
      );
    }
    const report = run.result;

    await auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'Order',
      entityId: null,
      meta: { ...report },
    });

    ok(res, report);
  },
};

export const adminPaymentController = {
  async listRules(req: Request, res: Response): Promise<void> {
    const page = await paymentAdminService.listRules(req.query as unknown as SplitRuleListQuery);
    paginated(res, page.items, page);
  },

  async createRule(req: Request, res: Response): Promise<void> {
    const rule = await paymentAdminService.createRule(req.body as SplitRuleCreateInput);

    await auditService.recordFromRequest(req, {
      action: 'CREATE',
      entity: 'SplitRule',
      entityId: rule.id,
      severity: 'WARNING',
      meta: { code: rule.code, mode: rule.mode, recipientKey: rule.recipientKey },
    });

    created(res, rule);
  },

  async updateRule(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    const before = req.body as SplitRuleUpdateInput;
    const rule = await paymentAdminService.updateRule(id, before);

    await auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'SplitRule',
      entityId: id,
      severity: 'WARNING',
      meta: { code: rule.code },
    });

    ok(res, rule);
  },

  async deleteRule(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    await paymentAdminService.removeRule(id);

    await auditService.recordFromRequest(req, {
      action: 'DELETE',
      entity: 'SplitRule',
      entityId: id,
      severity: 'WARNING',
    });

    ok(res, { deleted: true });
  },

  async listAccounts(req: Request, res: Response): Promise<void> {
    const page = await paymentAdminService.listAccounts(req.query as unknown as ListQuery);
    paginated(res, page.items, page);
  },

  async createAccount(req: Request, res: Response): Promise<void> {
    const account = await paymentAdminService.createAccount(req.body as SplitAccountCreateInput);

    await auditService.recordFromRequest(req, {
      action: 'CREATE',
      entity: 'SplitAccount',
      entityId: account.id,
      severity: 'CRITICAL',
      meta: { key: account.key },
    });

    created(res, account);
  },

  async updateAccount(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    const account = await paymentAdminService.updateAccount(
      id,
      req.body as SplitAccountUpdateInput,
    );

    await auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'SplitAccount',
      entityId: id,
      severity: 'CRITICAL',
      meta: { key: account.key },
    });

    ok(res, account);
  },

  async simulate(req: Request, res: Response): Promise<void> {
    const body = req.body as SplitSimulateInput;
    const sample = body.sampleOrderId ? await orderRepository.findById(body.sampleOrderId) : null;

    ok(res, await splitService.simulate(body.amountPaise, sample ?? undefined));
  },

  async readSettings(_req: Request, res: Response): Promise<void> {
    ok(res, await paymentAdminService.readSettings());
  },

  /**
   * H6 - everything no automated path can resolve.
   *
   * A refund held for verification is money whose fate we genuinely do not know, so it has to be
   * somewhere a person looks rather than somewhere a sweep silently retries. Entries about people
   * go only to staff who may read them (A-020).
   */
  async attention(req: Request, res: Response): Promise<void> {
    ok(res, await paymentAdminService.needsAttention(req.auth!));
  },

  async updateSettings(req: Request, res: Response): Promise<void> {
    const settings = await paymentAdminService.updateSettings(req.body as PaymentSettingsInput);

    await auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'AppSetting',
      entityId: 'payment',
      severity: 'CRITICAL',
      meta: { ...settings },
    });

    ok(res, settings);
  },

  async listWebhooks(req: Request, res: Response): Promise<void> {
    const page = await webhookEventRepository.list(req.query as unknown as WebhookListQuery);
    paginated(res, page.items, page);
  },

  async replayWebhook(req: Request, res: Response): Promise<void> {
    const { id } = req.params as unknown as IdParam;
    const result = await webhookService.replay(id);

    await auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'WebhookEvent',
      entityId: id,
      meta: { ...result },
    });

    ok(res, result);
  },
};
