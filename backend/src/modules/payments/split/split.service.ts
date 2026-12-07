import { createHash } from 'node:crypto';

import type { Prisma, SplitRule as SplitRuleRow } from '@prisma/client';
import type { SplitBasis, SplitMode, SplitScope, TransferStatus } from '@shared/enums';
import type { SplitAllocationDto, SplitPreviewDto } from '@shared/types/order';

import { splitEnabled, splitOnHoldByDefault } from '../../../config/env';
import { logger } from '../../../config/logger';
import { prisma } from '../../../config/prisma';
import { payment as paymentDriver } from '../../../container';
import {
  classifyProviderError,
  redactedJson,
  type ProviderTransfer,
} from '../../../drivers/payment/payment.driver';
import type { OrderWithDetail } from '../../../repositories/order.repository';
import {
  paymentTransferRepository,
  splitAccountRepository,
  splitAllocationRepository,
  splitFactsRepository,
  splitRuleRepository,
} from '../../../repositories/payment.repository';
import { AppError } from '../../../utils/AppError';
import { paymentSettingsService } from '../paymentSettings.service';
import { transferStatusFromProvider } from '../paymentStates';

import {
  computeSplit,
  SplitInvariantError,
  type ComputedAllocation,
  type SplitAccountInput,
  type SplitOrderContext,
  type SplitOrderLine,
  type SplitRuleInput,
} from './split.engine';

/**
 * The split, persisted.
 *
 * ORDER OF OPERATIONS MATTERS: allocations are computed and WRITTEN BEFORE the provider is called.
 * If the transfer API then fails, the intent is still on record and an admin can retry it — which
 * is the difference between "we owe the partner ₹1,000 and here is the row proving it" and a
 * silent loss.
 *
 * A transfer failure never rolls back a capture. The customer's money arrived; unwinding it because
 * a payout leg failed would be strictly worse for everyone. The transfer is marked FAILED, the
 * order stays CONFIRMED, and `/admin/orders/:id/retry-transfers` fixes it.
 */

/**
 * A transfer request older than this has had its answer: a transfer Razorpay had not made by then
 * was never made, so reconciliation may read a leg sent with no answer back and settle it.
 */
const UNANSWERED_AFTER_MS = 10 * 60_000;

/** A-083 - a planned allocation names its order line by position until the order exists. */
const PLAN_LINE = 'line:';

/** The split of an order about to be placed, computed before its transaction (A-083). */
export interface SplitPlan {
  transferablePaise: number;
  allocations: ComputedAllocation[];
}

/** What a leg's Razorpay transfer carries, so a read-back finds the transfer this leg made. */
function transferNotes(
  orderId: string,
  leg: { splitAllocationId: string | null; attempt: number },
): Record<string, string> {
  return { orderId, allocationId: leg.splitAllocationId ?? '', attempt: String(leg.attempt) };
}

/** Whether a Razorpay transfer is the one this attempt of the leg made. */
function madeBy(
  leg: { splitAllocationId: string | null; attempt: number },
  transfer: ProviderTransfer,
): boolean {
  return (
    transfer.notes.allocationId === leg.splitAllocationId &&
    Number(transfer.notes.attempt ?? '1') === leg.attempt
  );
}

function toRuleInput(row: SplitRuleRow): SplitRuleInput {
  return {
    id: row.id,
    code: row.code,
    scope: row.scope as SplitScope,
    scopeEntityId: row.scopeEntityId,
    basis: row.basis as SplitBasis,
    mode: row.mode as SplitMode,
    valuePaise: row.valuePaise,
    valueBp: row.valueBp,
    recipientKey: row.recipientKey,
    priority: row.priority,
    minOrderPaise: row.minOrderPaise,
    maxTransferPaise: row.maxTransferPaise,
    onHold: row.onHold || splitOnHoldByDefault,
    onHoldUntil: row.onHoldUntil,
  };
}

export const splitService = {
  async accounts(): Promise<SplitAccountInput[]> {
    const rows = await splitAccountRepository.list();
    return rows.map((row) => ({
      id: row.id,
      key: row.key,
      name: row.name,
      providerAccountId: row.providerAccountId,
      isPrimary: row.isPrimary,
      isActive: row.isActive,
    }));
  },

  async rules(now = new Date()): Promise<SplitRuleInput[]> {
    return (await splitRuleRepository.activeAt(now)).map(toRuleInput);
  },

  /** Turns a persisted order into the pure engine's fixture shape. */
  async contextFor(order: OrderWithDetail): Promise<SplitOrderContext> {
    const facts = await splitFactsRepository.forProducts(order.items.map((item) => item.productId));
    const factsByProduct = new Map(facts.map((entry) => [entry.productId, entry]));

    const lines: SplitOrderLine[] = order.items.map((item) => {
      const fact = factsByProduct.get(item.productId);
      return {
        orderItemId: item.id,
        productId: item.productId,
        categoryIds: fact?.categoryIds ?? [],
        collectionIds: fact?.collectionIds ?? [],
        brandId: fact?.brandId ?? null,
        lineSubtotalPaise: item.lineSubtotalPaise,
        lineTotalPaise: item.lineTotalPaise,
      };
    });

    return {
      orderId: order.id,
      subtotalPaise: order.subtotalPaise,
      grandTotalPaise: order.grandTotalPaise,
      lines,
    };
  },

  /** Read-only: what WOULD be allocated. Used by the admin simulator and by the tests. */
  async preview(order: OrderWithDetail, transferablePaise?: number): Promise<SplitPreviewDto> {
    const [rules, accounts] = await Promise.all([this.rules(), this.accounts()]);
    const context = await this.contextFor(order);
    const amount = transferablePaise ?? order.grandTotalPaise;

    const computed = computeSplit(context, amount, rules, accounts);
    return this.toPreviewDto(computed);
  },

  /** The admin simulator: an arbitrary amount against a synthetic single-line order. */
  async simulate(amountPaise: number, sample?: OrderWithDetail): Promise<SplitPreviewDto> {
    const [rules, accounts] = await Promise.all([this.rules(), this.accounts()]);

    const context: SplitOrderContext = sample
      ? { ...(await this.contextFor(sample)), grandTotalPaise: amountPaise }
      : {
          orderId: 'simulated',
          subtotalPaise: amountPaise,
          grandTotalPaise: amountPaise,
          lines: [],
        };

    return this.toPreviewDto(computeSplit(context, amountPaise, rules, accounts));
  },

  toPreviewDto(computed: ReturnType<typeof computeSplit>): SplitPreviewDto {
    return {
      transferablePaise: computed.transferablePaise,
      allocatedPaise: computed.allocatedPaise,
      rulesApplied: computed.rulesApplied,
      allocations: computed.allocations.map((allocation) => this.toAllocationDto(allocation)),
    };
  },

  toAllocationDto(allocation: ComputedAllocation, id?: string): SplitAllocationDto {
    return {
      ...(id ? { id } : {}),
      splitAccountKey: allocation.accountKey,
      splitAccountName: allocation.accountName,
      providerAccountId: allocation.providerAccountId,
      splitRuleCode: allocation.ruleCode,
      orderItemId: allocation.orderItemId,
      amountPaise: allocation.amountPaise,
      basisAmountPaise: allocation.basisAmountPaise,
      mode: allocation.mode,
      sequence: allocation.sequence,
      isRemainder: allocation.isRemainder,
      note: allocation.note,
    };
  },

  /**
   * A-083 - the split of an order about to be placed, computed BEFORE its transaction opens: the
   * rules, accounts and catalog facts are read here, through the pool, so the placement's
   * transaction holds one connection and only inserts (`persistPlan`). A misconfiguration the
   * engine refuses (no REMAINDER rule, no active primary account) therefore stops the placement
   * before anything is held (A-027). Lines are keyed by their position until the order exists.
   *
   * A-037 - only while the admin's split switch is on (and Route is configured here): an order
   * placed while it is off carries no split, and its money stays with the primary account. An
   * order placed while it was on keeps its split, so a switch flipped later never strands a plan.
   */
  async planForPlacement(
    order: {
      subtotalPaise: number;
      grandTotalPaise: number;
      lines: { productId: string; lineSubtotalPaise: number; lineTotalPaise: number }[];
    },
    transferablePaise: number,
  ): Promise<SplitPlan | null> {
    if (!splitEnabled) return null;
    if (!(await paymentSettingsService.read()).splitEnabled) return null;

    const [rules, accounts] = await Promise.all([this.rules(), this.accounts()]);
    if (accounts.length === 0) return null;

    const facts = await splitFactsRepository.forProducts(order.lines.map((line) => line.productId));
    const factsByProduct = new Map(facts.map((entry) => [entry.productId, entry]));
    const context: SplitOrderContext = {
      orderId: 'placing',
      subtotalPaise: order.subtotalPaise,
      grandTotalPaise: order.grandTotalPaise,
      lines: order.lines.map((line, position) => {
        const fact = factsByProduct.get(line.productId);
        return {
          orderItemId: `${PLAN_LINE}${position}`,
          productId: line.productId,
          categoryIds: fact?.categoryIds ?? [],
          collectionIds: fact?.collectionIds ?? [],
          brandId: fact?.brandId ?? null,
          lineSubtotalPaise: line.lineSubtotalPaise,
          lineTotalPaise: line.lineTotalPaise,
        };
      }),
    };

    return {
      transferablePaise,
      allocations: computeSplit(context, transferablePaise, rules, accounts).allocations,
    };
  },

  /**
   * Writes a plan inside the placement's transaction (A-027), its lines mapped to the order's
   * items by position: an order never exists without its payout intent beside it, and nothing is
   * read here.
   */
  async persistPlan(
    plan: SplitPlan | null,
    order: { id: string; items: { id: string; position: number }[] },
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    if (!plan) return;

    const itemAt = (key: string | null): string | null => {
      if (key === null || !key.startsWith(PLAN_LINE)) return key;
      const position = Number(key.slice(PLAN_LINE.length));
      return order.items.find((item) => item.position === position)?.id ?? null;
    };

    const computedAtHash = createHash('sha256')
      .update(
        JSON.stringify({
          orderId: order.id,
          transferablePaise: plan.transferablePaise,
          allocations: plan.allocations.map((entry) => [entry.accountKey, entry.amountPaise]),
        }),
      )
      .digest('hex')
      .slice(0, 32);

    const rows: Prisma.SplitAllocationUncheckedCreateInput[] = plan.allocations.map(
      (allocation) => ({
        orderId: order.id,
        splitAccountId: allocation.accountId,
        splitRuleId: allocation.ruleId,
        orderItemId: itemAt(allocation.orderItemId),
        amountPaise: allocation.amountPaise,
        basisAmountPaise: allocation.basisAmountPaise,
        mode: allocation.mode,
        sequence: allocation.sequence,
        isRemainder: allocation.isRemainder,
        note: allocation.note,
        computedAtHash,
      }),
    );

    // Zero-value rows ARE persisted: the audit trail should show a rule that matched but paid out
    // nothing, and only the transfer step drops them (providers reject zero-amount transfers).
    await splitAllocationRepository.createMany(rows, tx);
  },
  /**
   * The Route transfers of a captured payment (A-018, A-163).
   *
   * The intent comes first: one PENDING leg per payable allocation is on record before Razorpay is
   * asked, so a request that dies leaves its legs to be settled, never a payout nobody can see.
   * A leg is then sent once, whoever runs this (`sendPending`), and moves only as Razorpay says.
   * A transfer failure never unwinds the capture: the leg waits, FAILED, for an admin retry.
   */
  async createTransfers(
    orderId: string,
    paymentId: string,
    providerPaymentId: string,
  ): Promise<{ created: number; failed: number }> {
    if (!splitEnabled) return { created: 0, failed: 0 };
    if (!paymentDriver.capabilities().supportsSplit) return { created: 0, failed: 0 };

    await splitAllocationRepository.attachPayment(orderId, paymentId);
    const allocations = await splitAllocationRepository.forOrder(orderId);

    // Providers reject zero-amount transfers, so only payable allocations become legs.
    const payable = allocations.filter((allocation) => allocation.amountPaise > 0);
    if (payable.length === 0) return { created: 0, failed: 0 };

    await paymentTransferRepository.recordIntents(paymentId, payable);
    return this.sendPending(orderId, paymentId, providerPaymentId);
  },

  /**
   * Sends every leg of a payment that is on record and not sent yet: a new intent, or a FAILED leg
   * claimed for a retry. M1 - each leg is claimed (`sentAt`) before the one request that carries
   * it, so it is sent once whoever runs this, and a request with no answer leaves its legs claimed
   * and unanswered for reconciliation to read back by their notes, never to send again.
   */
  async sendPending(
    orderId: string,
    paymentId: string,
    providerPaymentId: string,
  ): Promise<{ created: number; failed: number }> {
    const legs = await paymentTransferRepository.unsent(paymentId);
    if (legs.length === 0) return { created: 0, failed: 0 };

    // A retry is reconciled with Razorpay first: a transfer an earlier attempt did make (its answer
    // lost) is adopted, never paid a second time.
    const retrying = legs.some((leg) => leg.status === 'RETRYING');
    const atRazorpay = retrying ? await paymentDriver.fetchTransfers(providerPaymentId) : [];

    const claimed: typeof legs = [];
    const now = new Date();
    for (const leg of legs) {
      const made =
        leg.status === 'RETRYING'
          ? atRazorpay.find(
              (transfer) =>
                transfer.notes.allocationId === leg.splitAllocationId &&
                transfer.status !== 'failed',
            )
          : undefined;
      if (made) {
        await this.recordProviderTransfer(leg, made);
        continue;
      }
      if (await this.withdrawnByRefunds(leg)) continue;
      if (await paymentTransferRepository.claimSend(leg.id, now)) claimed.push(leg);
    }
    if (claimed.length === 0) return { created: 0, failed: 0 };

    let results: ProviderTransfer[];
    try {
      results = await paymentDriver.createTransfers(
        providerPaymentId,
        claimed.map((leg) => ({
          account: leg.providerRecipientId,
          amountPaise: leg.amountPaise,
          currency: 'INR',
          notes: transferNotes(orderId, leg),
          onHold: splitOnHoldByDefault,
        })),
      );
    } catch (error) {
      return this.sendFailed(orderId, claimed, error);
    }

    const echoed = results.some((result) => result.notes.allocationId);
    let created = 0;
    let failed = 0;
    for (const [index, leg] of claimed.entries()) {
      // Matched by the notes it carries; by position only when Razorpay echoed none.
      const result = echoed ? results.find((entry) => madeBy(leg, entry)) : results[index];
      // No answer for this leg: it stays claimed and unanswered, and reconciliation reads it back.
      if (!result) continue;

      const status = await this.recordProviderTransfer(leg, result);
      if (status === 'FAILED') failed += 1;
      else created += 1;
    }

    if (failed > 0) {
      logger.error(
        { orderId, paymentId, failed, created },
        'some split transfers failed — the capture stands and needs an admin retry',
      );
    }
    return { created, failed };
  },

  /** What a failed transfer request means for the legs it carried (M1). */
  async sendFailed(
    orderId: string,
    legs: { id: string }[],
    error: unknown,
  ): Promise<{ created: number; failed: number }> {
    const outcome = classifyProviderError(error);
    const message = error instanceof Error ? error.message : 'unknown error';

    if (outcome === 'UNKNOWN') {
      // Razorpay may have made them: never sent again; reconciliation reads them back by notes.
      logger.error(
        { err: error, orderId, legs: legs.length },
        'split transfers sent with no answer — reconciliation reads them back',
      );
      return { created: 0, failed: 0 };
    }

    if (outcome === 'RETRYABLE') {
      // Nothing reached Razorpay: the legs are intents again, and the next sweep sends them.
      await paymentTransferRepository.unclaimSend(legs.map((leg) => leg.id));
      logger.warn({ err: error, orderId }, 'split transfers could not be sent — left as intents');
      return { created: 0, failed: 0 };
    }

    // Razorpay refused the request, so it made nothing; staff retry the legs.
    for (const leg of legs) {
      await paymentTransferRepository.advance(leg.id, 'FAILED', {
        failedAt: new Date(),
        errorCode: 'TRANSFER_REQUEST_REJECTED',
        errorDescription: message.slice(0, 500),
      });
    }
    logger.error({ err: error, orderId }, 'Razorpay refused the split transfers');
    return { created: 0, failed: legs.length };
  },

  /**
   * Records what Razorpay says about a leg (A-163): its transfer id, and its status through the one
   * mapping, forward only - a late or repeated answer changes nothing. A leg Razorpay processed
   * takes back the refund shares waiting on it (A-018). Returns the leg's status after.
   */
  async recordProviderTransfer(
    leg: { id: string; status: string },
    transfer: ProviderTransfer,
  ): Promise<TransferStatus> {
    // Razorpay's id is adopted whatever its status: it is how every later answer finds the leg.
    await paymentTransferRepository.adoptProviderTransfer(leg.id, {
      providerTransferId: transfer.providerTransferId,
      ...(transfer.providerRecipientId
        ? { providerRecipientId: transfer.providerRecipientId }
        : {}),
      ...(transfer.feePaise === null ? {} : { feePaise: transfer.feePaise }),
      ...(transfer.taxPaise === null ? {} : { taxPaise: transfer.taxPaise }),
      onHold: transfer.onHold,
      settlementStatus: transfer.settlementStatus,
      rawResponseJson: redactedJson(transfer.raw),
    });

    const status = transferStatusFromProvider(transfer.status);
    const now = new Date();

    if (status === 'PENDING') {
      // A retry Razorpay accepted is pending like any other leg.
      await paymentTransferRepository.advance(leg.id, 'PENDING');
    } else if (status === 'FAILED') {
      await paymentTransferRepository.advance(leg.id, 'FAILED', {
        failedAt: now,
        errorCode: transfer.errorCode ?? 'TRANSFER_FAILED',
        errorDescription: transfer.errorDescription,
      });
    } else {
      // processed, or reversed since: either way Razorpay processed it.
      const processed = await paymentTransferRepository.advance(leg.id, 'PROCESSED', {
        processedAt: now,
      });
      if (processed) {
        const { refundService } = await import('../refund/refund.service');
        await refundService.executeAwaitingReversals(leg.id);
      }
      if (status !== 'PROCESSED') await paymentTransferRepository.advance(leg.id, status);
    }

    const after = await paymentTransferRepository.findById(leg.id);
    return (after?.status ?? leg.status) as TransferStatus;
  },

  /**
   * A-018 - the transfer step reads the refunds again before it sends. A leg the processed refunds
   * already took back in full is never sent: it is CANCELLED and their shares on it released (the
   * partner was never paid, so there is nothing to take back). A leg they took in part is sent
   * whole and its shares reversed once Razorpay processes it. True: not this caller's to send.
   */
  async withdrawnByRefunds(leg: { id: string; amountPaise: number }): Promise<boolean> {
    const taken = await prisma.transferReversal.aggregate({
      where: {
        paymentTransferId: leg.id,
        status: 'AWAITING_TRANSFER',
        refund: { status: 'PROCESSED' },
      },
      _sum: { amountPaise: true },
    });
    if ((taken._sum.amountPaise ?? 0) < leg.amountPaise) return false;

    // Another sender claimed it first; it is sent, and the shares wait on it.
    if (!(await paymentTransferRepository.cancelUnsent(leg.id))) return true;

    const { refundService } = await import('../refund/refund.service');
    await refundService.cancelAwaitingReversals(
      leg.id,
      'Refunded before it was paid out, so the transfer was never sent.',
    );
    return true;
  },

  /**
   * Retries the FAILED legs of an order (A-018). Each leg is claimed FAILED → RETRYING first, so
   * of two admins pressing retry at once only one sends it, and the send reads Razorpay back
   * before paying anything. `succeeded`: legs Razorpay has accepted (pending or processed).
   */
  async retryTransfers(orderId: string): Promise<{ retried: number; succeeded: number }> {
    const transfers = await paymentTransferRepository.forOrder(orderId);
    const failed = transfers.filter((transfer) => transfer.status === 'FAILED');
    if (failed.length === 0) return { retried: 0, succeeded: 0 };

    const payment = await import('../../../repositories/payment.repository').then((module) =>
      module.paymentRepository.capturedFor(orderId),
    );

    if (!payment?.providerPaymentId) {
      throw new AppError(422, 'NO_CAPTURED_PAYMENT', 'There is nothing captured to transfer from');
    }

    const claimed: string[] = [];
    for (const transfer of failed) {
      if (await paymentTransferRepository.claimRetry(transfer.id)) claimed.push(transfer.id);
    }
    if (claimed.length === 0) return { retried: 0, succeeded: 0 };

    await this.sendPending(orderId, payment.id, payment.providerPaymentId);

    const after = await paymentTransferRepository.forOrder(orderId);
    const succeeded = after.filter(
      (transfer) =>
        claimed.includes(transfer.id) &&
        transfer.providerTransferId !== null &&
        (transfer.status === 'PENDING' || transfer.status === 'PROCESSED'),
    ).length;

    return { retried: claimed.length, succeeded };
  },

  /**
   * The reconciliation sweep's transfer step (A-018). Sends legs on record and never sent; reads
   * back, by their notes, legs sent with no answer once that answer is overdue (a leg Razorpay
   * never made is FAILED, for an admin retry); and settles legs Razorpay holds as pending whose
   * webhook may never come. One fetch per payment, bounded, one payment never stopping the rest.
   */
  async reconcileTransfers(
    options: { limit?: number; now?: Date } = {},
  ): Promise<{ checked: number; settled: number }> {
    const now = options.now ?? new Date();
    const legs = await paymentTransferRepository.unsettled(options.limit ?? 100);

    const byPayment = new Map<string, typeof legs>();
    for (const leg of legs)
      byPayment.set(leg.paymentId, [...(byPayment.get(leg.paymentId) ?? []), leg]);

    let settled = 0;
    for (const [paymentId, group] of byPayment) {
      const { orderId, providerPaymentId } = group[0]!.payment;
      if (!providerPaymentId) continue;

      try {
        if (group.some((leg) => leg.sentAt === null)) {
          await this.sendPending(orderId, paymentId, providerPaymentId);
        }

        const sent = group.filter(
          (leg) =>
            leg.sentAt !== null &&
            (leg.providerTransferId !== null ||
              now.getTime() - leg.sentAt.getTime() >= UNANSWERED_AFTER_MS),
        );
        if (sent.length > 0) {
          const atRazorpay = await paymentDriver.fetchTransfers(providerPaymentId);
          for (const leg of sent) {
            const match = leg.providerTransferId
              ? atRazorpay.find((entry) => entry.providerTransferId === leg.providerTransferId)
              : atRazorpay.find((entry) => madeBy(leg, entry));

            if (match) {
              if ((await this.recordProviderTransfer(leg, match)) !== leg.status) settled += 1;
            } else if (!leg.providerTransferId) {
              const failed = await paymentTransferRepository.advance(leg.id, 'FAILED', {
                failedAt: now,
                errorCode: 'TRANSFER_NOT_CREATED',
                errorDescription: 'Razorpay has no transfer for this leg. Retry it.',
              });
              if (failed) settled += 1;
            }
          }
        }

        await paymentTransferRepository.touch(group.map((leg) => leg.id));
      } catch (error) {
        // M8 - left exactly as it is for the next sweep.
        logger.warn(
          { err: error, paymentId },
          'could not settle split transfers with Razorpay — left for the next run',
        );
      }
    }

    return { checked: legs.length, settled };
  },
  /** Guard used by the admin write paths so two REMAINDER rules can never both be active. */
  async assertSingleRemainder(mode: string, isActive: boolean, excludeId?: string): Promise<void> {
    if (mode !== 'REMAINDER' || !isActive) return;

    const existing = await splitRuleRepository.countActiveRemainders(excludeId);
    if (existing > 0) {
      throw new AppError(
        409,
        'DUPLICATE_REMAINDER_RULE',
        'Only one active REMAINDER rule is allowed — the residue can have exactly one owner',
      );
    }
  },

  isInvariantError(error: unknown): error is SplitInvariantError {
    return error instanceof SplitInvariantError;
  },
};
