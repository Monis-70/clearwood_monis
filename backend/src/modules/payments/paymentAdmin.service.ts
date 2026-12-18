import type { SplitAccount, SplitRule } from '@prisma/client';
import type {
  AuthRealm,
  OrderStatus,
  PaymentAttentionKind,
  PaymentStatus,
  RefundStatus,
  ReservationStatus,
  SplitBasis,
  SplitMode,
  SplitScope,
  TransferStatus,
} from '@shared/enums';
import { formatINR } from '@shared/money';
import type { ListQuery } from '@shared/schemas/common';
import type {
  PaymentSettingsInput,
  SplitAccountCreateInput,
  SplitAccountUpdateInput,
  SplitRuleCreateInput,
  SplitRuleListQuery,
  SplitRuleUpdateInput,
} from '@shared/schemas/order';
import type {
  PaymentAttentionCountDto,
  PaymentAttentionCountsDto,
  PaymentAttentionDto,
  PaymentSettingsDto,
  SplitAccountDto,
  SplitRuleDto,
} from '@shared/types/order';

import { env } from '../../config/env';
import { runInTransaction } from '../../events/outbox';
import type { CappedRows, PageResult } from '../../repositories/helpers';
import { orderRepository, stockReservationRepository } from '../../repositories/order.repository';
import { outboxRepository } from '../../repositories/outbox.repository';
import {
  paymentTransferRepository,
  refundRepository,
  splitAccountRepository,
  splitRuleRepository,
  transferReversalRepository,
  webhookEventRepository,
} from '../../repositories/payment.repository';
import { rowLockRepository } from '../../repositories/rowLock.repository';
import { AppError } from '../../utils/AppError';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { otpService } from '../auth/otp.service';
import { rbacService, type ResolvedPermissions } from '../auth/rbac.service';
import { signInThrottleService } from '../auth/signInThrottle.service';
import { COMMITTED_STATUSES } from '../orders/orderStateMachine';

import { COD_COLLECTABLE_STATUSES } from './codCollection.service';
import { refundAllowedActions } from './paymentStates';
import { paymentSettingsService } from './paymentSettings.service';
import { refundRestock } from './refund/refundRestock';
import { splitService } from './split/split.service';

/**
 * Admin control over the payout side.
 *
 * Every number the split engine uses is DATA, not code: an admin changes who gets what without a
 * deploy. The guards here are the ones the engine relies on — one active REMAINDER rule, a
 * recipient that actually exists, and a value that matches the mode.
 */

/** A-037 - the settings live in paymentSettings.service, where checkout reads them too. */
export type PaymentSettings = PaymentSettingsDto;
export { DEFAULT_CAPTURE_WINDOW_MINUTES } from './paymentSettings.service';

/** A-040 - a Route transfer sent this long ago with no answer and no report is for a person. */
const TRANSFER_SILENCE_MS = 60 * 60_000;

/** A-040 - follow-up steps failing this many times in a row are for a person (A-029). */
const FOLLOW_UP_ATTENTION_ATTEMPTS = 3;

/** A-129 - the newest DEAD outbox events listed (S7: a bounded read whatever piled up). */
const OUTBOX_ATTENTION_LIMIT = 100;

const DAY_MS = 24 * 60 * 60_000;

/** Who is reading the attention queue: what they hold decides the entries about people (A-020). */
export type AttentionViewer = Pick<ResolvedPermissions, 'permissions' | 'isSuperAdmin'>;

/**
 * A-020 - least privilege: an admin account's sign-in alarm is for staff who may read admin
 * users, a customer's alarm and a number or address at the one-time code ceiling (personal data)
 * for staff who may read customers.
 */
function attentionScope(viewer: AttentionViewer): { realms: AuthRealm[]; destinations: boolean } {
  const customers = rbacService.can(viewer, 'order.customer.read');
  const realms: AuthRealm[] = [];
  if (rbacService.can(viewer, 'system.user.read')) realms.push('ADMIN');
  if (customers) realms.push('CUSTOMER');
  return { realms, destinations: customers };
}

/**
 * An attention reason's first sentence: what happened, then the words of its cause (Razorpay's, or
 * the error the system kept) after a colon, ended by one full stop - "…activated yet. Check…",
 * never "…activated yet.. Check…". Words that already end a sentence keep their own ending.
 */
function sentenceWith(text: string, cause: string | null): string {
  const said = cause?.trim();
  const sentence = said ? `${text}: ${said}` : text;
  return /[.!?…]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** A-318 - a capped list in numbers: how many entries it has in all, and whether it is cut. */
function countOf(list: CappedRows<unknown>): PaymentAttentionCountDto {
  return { total: list.total, truncated: list.total > list.rows.length };
}

function toAccountDto(row: SplitAccount): SplitAccountDto {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    providerAccountId: row.providerAccountId,
    isActive: row.isActive,
    isPrimary: row.isPrimary,
    notes: row.notes,
    version: row.version,
  };
}

function toRuleDto(row: SplitRule): SplitRuleDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    scope: row.scope as SplitScope,
    scopeEntityId: row.scopeEntityId,
    basis: row.basis as SplitBasis,
    mode: row.mode as SplitMode,
    valuePaise: row.valuePaise,
    valueBp: row.valueBp,
    recipientKey: row.recipientKey,
    priority: row.priority,
    isActive: row.isActive,
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    minOrderPaise: row.minOrderPaise,
    maxTransferPaise: row.maxTransferPaise,
    onHold: row.onHold,
    onHoldUntil: row.onHoldUntil?.toISOString() ?? null,
    notes: row.notes,
    version: row.version,
  };
}

export const paymentAdminService = {
  toAccountDto,
  toRuleDto,

  /* --------------------------------------------------------- accounts */

  /** A-115: the split accounts, paged (R5). */
  async listAccounts(query: ListQuery): Promise<PageResult<SplitAccountDto>> {
    const page = await splitAccountRepository.page(query);
    return { ...page, items: page.items.map(toAccountDto) };
  },

  async createAccount(
    input: SplitAccountCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<SplitAccountDto> {
    const existing = await splitAccountRepository.findByKey(input.key);
    if (existing) {
      throw AppError.conflict(`A split account with the key ${input.key} already exists`, {
        field: 'key',
      });
    }

    // A-128: the account, the primary flag it may take over and its audit row commit together.
    const created = await runInTransaction(async (tx) => {
      const row = await splitAccountRepository.create(input, tx);
      if (input.isPrimary) await splitAccountRepository.setPrimary(row.id, tx);
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'SplitAccount',
        entityId: row.id,
        entityLabel: row.name,
        severity: 'CRITICAL',
        actor,
        meta: { key: row.key },
      });
      return row;
    });

    return toAccountDto((await splitAccountRepository.findById(created.id))!);
  },

  async updateAccount(
    id: string,
    input: SplitAccountUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<SplitAccountDto> {
    const existing = await splitAccountRepository.findById(id);
    if (!existing) throw AppError.notFound('Split account not found', { id });

    if (input.version !== undefined && input.version !== existing.version) {
      throw new AppError(409, 'STALE_RESOURCE', 'Somebody else changed this account — reload', {
        expected: input.version,
        actual: existing.version,
      });
    }

    const { version, isPrimary, ...rest } = input;
    // A-128: the edit and its audit row commit together; the account is read under its row lock,
    // so the `changes` are exactly what the edit replaced.
    const updated = await runInTransaction(async (tx) => {
      await rowLockRepository.lock(tx, 'SplitAccount', id);
      const before = await splitAccountRepository.findById(id, tx);
      if (!before) throw AppError.notFound('Split account not found', { id });

      if (version === undefined) {
        await splitAccountRepository.update(id, rest, tx);
      } else if (!(await splitAccountRepository.updateFromVersion(id, version, rest, tx))) {
        // A-164 - another edit from the same version landed between the check above and this write.
        throw new AppError(409, 'STALE_RESOURCE', 'Somebody else changed this account — reload', {
          expected: version,
          actual: before.version,
        });
      }
      if (isPrimary) await splitAccountRepository.setPrimary(id, tx);

      const after = (await splitAccountRepository.findById(id, tx))!;
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'SplitAccount',
        entityId: id,
        entityLabel: after.name,
        severity: 'CRITICAL',
        actor,
        changes: auditService.recordChanges(before, after),
        meta: { key: after.key },
      });
      return after;
    });

    return toAccountDto(updated);
  },

  /* ------------------------------------------------------------ rules */

  async listRules(query: SplitRuleListQuery) {
    const page = await splitRuleRepository.list(query);
    return { ...page, items: page.items.map(toRuleDto) };
  },

  async createRule(
    input: SplitRuleCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<SplitRuleDto> {
    await this.assertRecipientExists(input.recipientKey);
    await splitService.assertSingleRemainder(input.mode, input.isActive);

    const existing = await splitRuleRepository.findByCode(input.code);
    if (existing) {
      throw AppError.conflict(`A split rule with the code ${input.code} already exists`, {
        field: 'code',
      });
    }

    // A-128: the rule and its audit row commit together.
    const created = await runInTransaction(async (tx) => {
      const rule = await splitRuleRepository.create(
        {
          ...input,
          valuePaise: input.valuePaise ?? null,
          valueBp: input.valueBp ?? null,
          scopeEntityId: input.scopeEntityId ?? null,
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
          minOrderPaise: input.minOrderPaise ?? null,
          maxTransferPaise: input.maxTransferPaise ?? null,
          onHoldUntil: input.onHoldUntil ?? null,
          notes: input.notes ?? null,
        },
        tx,
      );
      await auditService.recordActionIn(tx, {
        action: 'CREATE',
        entity: 'SplitRule',
        entityId: rule.id,
        entityLabel: rule.name,
        severity: 'WARNING',
        actor,
        meta: { code: rule.code, mode: rule.mode, recipientKey: rule.recipientKey },
      });
      return rule;
    });

    return toRuleDto(created);
  },

  async updateRule(
    id: string,
    input: SplitRuleUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<SplitRuleDto> {
    const existing = await splitRuleRepository.findById(id);
    if (!existing) throw AppError.notFound('Split rule not found', { id });

    if (input.version !== undefined && input.version !== existing.version) {
      throw new AppError(409, 'STALE_RESOURCE', 'Somebody else changed this rule — reload', {
        expected: input.version,
        actual: existing.version,
      });
    }

    if (input.recipientKey) await this.assertRecipientExists(input.recipientKey);

    const mode = input.mode ?? (existing.mode as SplitMode);
    const isActive = input.isActive ?? existing.isActive;
    await splitService.assertSingleRemainder(mode, isActive, id);

    const { version, ...rest } = input;
    // A-128: the edit and its audit row commit together; the rule is read under its row lock, so
    // the `changes` are exactly what the edit replaced.
    const updated = await runInTransaction(async (tx) => {
      await rowLockRepository.lock(tx, 'SplitRule', id);
      const before = await splitRuleRepository.findById(id, tx);
      if (!before) throw AppError.notFound('Split rule not found', { id });

      if (version === undefined) {
        await splitRuleRepository.update(id, rest, tx);
      } else if (!(await splitRuleRepository.updateFromVersion(id, version, rest, tx))) {
        // A-164 - another edit from the same version landed between the check above and this write.
        throw new AppError(409, 'STALE_RESOURCE', 'Somebody else changed this rule — reload', {
          expected: version,
          actual: before.version,
        });
      }

      const after = (await splitRuleRepository.findById(id, tx))!;
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'SplitRule',
        entityId: id,
        entityLabel: after.name,
        severity: 'WARNING',
        actor,
        changes: auditService.recordChanges(before, after),
        meta: { code: after.code },
      });
      return after;
    });

    return toRuleDto(updated);
  },

  async removeRule(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const existing = await splitRuleRepository.findById(id);
    if (!existing) throw AppError.notFound('Split rule not found', { id });

    // A-128: the delete and its audit row (keeping the rule's name, UX-76) commit together.
    await runInTransaction(async (tx) => {
      await splitRuleRepository.remove(id, tx);
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'SplitRule',
        entityId: id,
        entityLabel: existing.name,
        severity: 'WARNING',
        actor,
        meta: { code: existing.code },
      });
    });
  },

  async assertRecipientExists(key: string): Promise<void> {
    const account = await splitAccountRepository.findByKey(key);
    if (!account) {
      throw AppError.validation(`There is no split account with the key ${key}`, {
        key,
        field: 'recipientKey',
      });
    }
    if (!account.isActive) {
      throw AppError.validation(`The split account ${key} is inactive`, {
        key,
        field: 'recipientKey',
      });
    }
  },

  /* --------------------------------------------------------- settings */

  /**
   * H6 - the needs-attention queue (BC-40: `PaymentAttentionDto` in @shared/types/order).
   *
   * PENDING_VERIFICATION is the important entry: it means a provider call may or may not have moved
   * a customer's money, and no sweep is allowed to guess. Everything here waits for a person.
   * Every entry carries its order (BC-41) and a `kind` (A-040): refunds, reversals, stock (A-010),
   * Route transfers refused or never answered, Razorpay events that ran out of attempts, orders
   * whose follow-up steps keep failing (A-029), cash on delivery not recorded (A-038) and
   * background updates that failed on every attempt (A-129); and, with no order, accounts failing
   * to sign in from many clients and numbers at the ceiling of one-time codes (A-020) - each only
   * to a `viewer` who may read that account or customer, and `total` counts what the viewer sees.
   * A-318: a list that stops at a cap (200 or 100) says beside it (`counts`) how many entries it
   * has in all and whether it is cut, and `total` counts those past the cap too.
   */
  async needsAttention(viewer: AttentionViewer): Promise<PaymentAttentionDto> {
    const now = Date.now();
    const cutoff = new Date(now - env.REFUND_LOCK_TIMEOUT_MINUTES * 60_000);
    const { codCollectionAlertDays } = await paymentSettingsService.read();
    const scope = attentionScope(viewer);

    const [
      refundsRead,
      reversalsRead,
      unsold,
      unrecorded,
      stockHeld,
      stockUnrecorded,
      legsRead,
      eventsRead,
      followUpsRead,
      uncollected,
      deadRead,
      signInsRead,
      oneTimeCodesRead,
    ] = await Promise.all([
      refundRepository.needsAttention(cutoff),
      transferReversalRepository.needsAttention(),
      // A-010 — stock a confirmed order never took off, and consumptions with no ledger row.
      stockReservationRepository.heldForOrdersIn(COMMITTED_STATUSES),
      stockReservationRepository.consumedWithoutLedger(),
      stockReservationRepository.countHeldForOrdersIn(COMMITTED_STATUSES),
      stockReservationRepository.countConsumedWithoutLedger(),
      paymentTransferRepository.needsAttention(new Date(now - TRANSFER_SILENCE_MS)),
      webhookEventRepository.exhausted('RAZORPAY', env.WEBHOOK_MAX_ATTEMPTS),
      orderRepository.followUpsFailing(FOLLOW_UP_ATTENTION_ATTEMPTS),
      // A-038 (D3) - cash a crew or courier should have handed in by now.
      orderRepository.uncollectedCod(
        new Date(now - codCollectionAlertDays * DAY_MS),
        COD_COLLECTABLE_STATUSES,
      ),
      // A-129 - background updates that ran out of attempts.
      outboxRepository.dead(OUTBOX_ATTENTION_LIMIT),
      // A-020 (D5) - accounts failing to sign in from many clients, and numbers at the ceiling
      // of one-time codes: only those the viewer may read.
      signInThrottleService.attention(scope.realms),
      scope.destinations ? otpService.attention() : { rows: [], total: 0 },
    ]);
    const refunds = refundsRead.rows;
    const reversals = reversalsRead.rows;
    const legs = legsRead.rows;
    const events = eventsRead.rows;
    const followUps = followUpsRead.rows;
    const dead = deadRead.rows;

    const counts: PaymentAttentionCountsDto = {
      refunds: countOf(refundsRead),
      reversals: countOf(reversalsRead),
      // Two reads of 100: the list is cut when either is.
      stock: countOf({ rows: [...unsold, ...unrecorded], total: stockHeld + stockUnrecorded }),
      transfers: countOf(legsRead),
      webhooks: countOf(eventsRead),
      orders: countOf(followUpsRead),
      outbox: countOf(deadRead),
      signIns: countOf(signInsRead),
      oneTimeCodes: countOf(oneTimeCodesRead),
    };

    const refundKind = (refund: (typeof refunds)[number]): PaymentAttentionKind => {
      if (refund.status === 'PENDING_VERIFICATION') return 'REFUND_UNVERIFIED';
      if (refund.status === 'PROCESSING') return 'REFUND_STUCK';
      // A-165 - booked, so only its restock can be why it is here.
      if (refund.status === 'PROCESSED') {
        return refund.capacityConfirmed ? 'REFUND_NOT_RESTOCKED' : 'REFUND_NOT_BOOKED';
      }
      if (refund.status === 'REQUESTED' || refund.status === 'APPROVED') {
        return 'CAPTURE_ON_CLOSED_ORDER';
      }
      return 'REFUND_FAILED';
    };

    const restockOf = (refund: (typeof refunds)[number]) =>
      refundRestock({
        ...refund,
        items: refund.items.map((item) => ({
          qty: item.qty,
          restockedQty: item.restockedQty,
          hasStock: item.orderItem.variantId !== null,
        })),
      });

    const reason = (refund: (typeof refunds)[number]): string => {
      if (refund.status === 'PENDING_VERIFICATION') {
        return refund.capacityReserved
          ? 'The provider never confirmed this refund. Its capacity is still held, so the order cannot be fully refunded until it is verified.'
          : 'The provider never confirmed this refund. Verify it before doing anything else.';
      }
      if (refund.status === 'PROCESSING') {
        return refund.executionLockedAt
          ? 'Execution has been locked longer than the timeout — the worker probably died.'
          : 'Razorpay has held this refund as pending for longer than usual. It is booked only once Razorpay processes it; reconciliation keeps checking.';
      }
      if (refund.status === 'PROCESSED' && refund.capacityConfirmed) {
        const restock = restockOf(refund);
        const left = (restock?.units ?? 0) - (restock?.restockedUnits ?? 0);
        return `This refund was to put ${restock?.units ?? 0} unit(s) back on sale and ${left} did not go back: their stock change failed. The money is refunded. The reconciliation run puts them back by itself; do not adjust that stock by hand meanwhile, or it is added twice. If it stays here, check that the product's variant still exists and tell the technical team.`;
      }
      if (refund.status === 'PROCESSED') {
        return (
          refund.errorDescription ??
          'Razorpay processed this refund but it is not booked on the order yet. Check this order’s refunds.'
        );
      }
      if (refund.status === 'REQUESTED' || refund.status === 'APPROVED') {
        return 'The order is closed but still holds this money. Approve and execute the refund.';
      }
      return refund.errorDescription ?? 'The provider rejected this refund.';
    };

    const eventOrders = await orderRepository.numbersFor([
      ...events.flatMap((event) =>
        event.relatedEntityType === 'Order' && event.relatedEntityId ? [event.relatedEntityId] : [],
      ),
      ...dead.flatMap((row) => (row.aggregateType === 'Order' ? [row.aggregateId] : [])),
    ]);

    const queue: Omit<PaymentAttentionDto, 'total' | 'counts'> = {
      refunds: refunds.map((refund) => ({
        kind: refundKind(refund),
        orderId: refund.order.id,
        orderNumber: refund.order.orderNumber,
        id: refund.id,
        refundNumber: refund.refundNumber,
        status: refund.status as RefundStatus,
        amountPaise: refund.amountPaise,
        executionAttempt: refund.executionAttempt,
        executionLockedAt: refund.executionLockedAt?.toISOString() ?? null,
        providerRefundId: refund.providerRefundId,
        // H7 - held capacity is why an order may refuse a further refund.
        capacityHeldPaise: refund.capacityReserved ? refund.amountPaise : 0,
        restock: restockOf(refund),
        reason: reason(refund),
        // Only reconciliation may resolve a PENDING_VERIFICATION; the UI must not offer a retry.
        canRetry: refund.status === 'FAILED',
        // A-210 - what the refund routes accept now, as the order detail's refunds say.
        allowedActions: refundAllowedActions(refund),
      })),
      reversals: reversals.map((reversal) => ({
        kind: reversal.status === 'FAILED' ? 'REVERSAL_FAILED' : 'REVERSAL_UNVERIFIED',
        orderId: reversal.refund?.orderId ?? null,
        orderNumber: reversal.refund?.order.orderNumber ?? null,
        id: reversal.id,
        refundNumber: reversal.refund?.refundNumber ?? null,
        status: reversal.status,
        amountPaise: reversal.amountPaise,
        error: reversal.errorDescription,
        reason:
          reversal.status === 'FAILED'
            ? `${sentenceWith("Razorpay refused to take this partner's share back", reversal.errorDescription)} Retry it once the cause is fixed.`
            : "Razorpay never answered this reversal of a partner's share. Reconciliation reads it back; nothing to do unless it stays here.",
        canRetry: reversal.status === 'FAILED',
      })),
      stock: [...unsold, ...unrecorded].map((reservation) => ({
        kind: reservation.status === 'RESERVED' ? 'STOCK_NOT_TAKEN' : 'STOCK_NOT_RECORDED',
        orderId: reservation.orderId,
        orderNumber: reservation.order.orderNumber,
        id: reservation.id,
        orderStatus: reservation.order.status as OrderStatus,
        variantId: reservation.variantId,
        qty: reservation.qty,
        status: reservation.status as ReservationStatus,
        reason:
          reservation.status === 'RESERVED'
            ? 'The order is confirmed but this stock was never taken off. The reconciliation sweep retries it; if it keeps failing, check the variant.'
            : 'This hold is marked consumed but no stock movement was recorded. Check the variant’s stock against its ledger.',
        canRetry: false,
      })),
      transfers: legs.map((leg) => ({
        kind: leg.status === 'FAILED' ? 'TRANSFER_FAILED' : 'TRANSFER_AMBIGUOUS',
        orderId: leg.payment.orderId,
        orderNumber: leg.payment.order.orderNumber,
        id: leg.id,
        accountKey: leg.account.key,
        status: leg.status as TransferStatus,
        amountPaise: leg.amountPaise,
        providerTransferId: leg.providerTransferId,
        sentAt: leg.sentAt?.toISOString() ?? null,
        error: leg.errorDescription,
        reason:
          leg.status === 'FAILED'
            ? `${sentenceWith(`Razorpay refused this Route transfer to ${leg.account.key}`, leg.errorDescription)} Check the linked account, then retry the order's transfers.`
            : 'This Route transfer was sent and Razorpay never answered or reported it. Reconciliation keeps reading it back; if it stays here, look for it in the Razorpay Dashboard before doing anything.',
        canRetry: leg.status === 'FAILED',
      })),
      webhooks: events.map((event) => {
        const orderId =
          event.relatedEntityType === 'Order' ? (event.relatedEntityId ?? null) : null;
        return {
          kind: 'WEBHOOK_FAILED' as const,
          orderId,
          orderNumber: orderId ? (eventOrders.get(orderId) ?? null) : null,
          id: event.id,
          eventType: event.eventType,
          attempts: event.attempts,
          error: event.errorMessage,
          reason: `${sentenceWith(`Razorpay's ${event.eventType} event failed on every attempt`, event.errorMessage)} Fix the cause, then replay it.`,
          canRetry: true,
        };
      }),
      orders: followUps.map((order) => ({
        kind: 'FOLLOW_UP_FAILING' as const,
        orderId: order.id,
        orderNumber: order.orderNumber,
        status: order.status as OrderStatus,
        paymentStatus: order.paymentStatus as PaymentStatus,
        followUpAttempts: order.followUpAttempts,
        error: order.followUpError,
        reason: `${sentenceWith(`What follows this order's confirmation (its stock, its Route transfers, the confirmation email) has failed ${order.followUpAttempts} times`, order.followUpError)} It keeps retrying on its own; fix the cause.`,
        canRetry: false,
      })),
      cod: uncollected.map((order) => {
        const deliveredAt = order.history[0]?.createdAt ?? new Date(now);
        const days = Math.floor((now - deliveredAt.getTime()) / DAY_MS);
        return {
          kind: 'COD_UNCOLLECTED' as const,
          orderId: order.id,
          orderNumber: order.orderNumber,
          status: order.status as OrderStatus,
          duePaise: order.duePaise,
          deliveredAt: deliveredAt.toISOString(),
          daysSinceDelivery: days,
          reason: `Delivered ${days} days ago, and the ${formatINR(order.duePaise)} collected on delivery is not recorded. Get the cash from the crew or courier, then record it with "COD collected".`,
          canRetry: false,
        };
      }),
      outbox: dead.map((row) => {
        const orderId = row.aggregateType === 'Order' ? row.aggregateId : null;
        return {
          kind: 'OUTBOX_DEAD' as const,
          orderId,
          orderNumber: orderId ? (eventOrders.get(orderId) ?? null) : null,
          id: row.id,
          topic: row.topic,
          aggregateType: row.aggregateType,
          aggregateId: row.aggregateId,
          attempts: row.attempts,
          error: row.lastError,
          failedAt: row.nextAttemptAt.toISOString(),
          reason: `A background update failed after ${row.attempts} tries: ${row.topic} for ${row.aggregateType} ${row.aggregateId}. Nothing retries it, so the search index, the storefront or a count may stay out of date. Pass the error on to the technical team; for a catalogue or content record, saving the record again sends a fresh update.`,
          canRetry: false,
        };
      }),
      signIns: signInsRead.rows,
      oneTimeCodes: oneTimeCodesRead.rows,
    };

    // A-318 - a capped list counts every entry it has, listed or not.
    const totalOf = (list: keyof typeof queue): number =>
      list in counts ? counts[list as keyof PaymentAttentionCountsDto].total : queue[list].length;
    return {
      ...queue,
      counts,
      total: (Object.keys(queue) as (keyof typeof queue)[]).reduce(
        (sum, list) => sum + totalOf(list),
        0,
      ),
    };
  },
  /** A-037 - what checkout, the split engine and cancellation read. */
  readSettings(): Promise<PaymentSettings> {
    return paymentSettingsService.read();
  },

  updateSettings(
    input: PaymentSettingsInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<PaymentSettings> {
    return paymentSettingsService.update(input, actor);
  },
};
