import type { Request } from 'express';

import type { NotificationLogQuery, NotificationTemplateInput } from '@shared/schemas/fulfilment';
import type { NotificationLogDto } from '@shared/types/fulfilment';

import { notificationRepository } from '../../repositories/document.repository';
import { orderRepository } from '../../repositories/order.repository';
import type { PageResult } from '../../repositories/helpers';
import { auditService } from '../auth/audit.service';

import { tokensIn } from './templateRenderer';

/** The admin's notification screens: the templates and the log (R1: the controller calls this). */

interface TemplateRow {
  id: string;
  event: string;
  channel: string;
  subject: string | null;
  body: string;
  isActive: boolean;
  version: number;
  updatedAt: Date;
}

interface LogRow {
  id: string;
  event: string;
  channel: string;
  recipient: string;
  subject: string | null;
  status: string;
  error: string | null;
  orderId: string | null;
  shipmentId: string | null;
  sentAt: Date | null;
  createdAt: Date;
}

function toTemplateDto(template: TemplateRow) {
  return {
    id: template.id,
    event: template.event,
    channel: template.channel,
    subject: template.subject,
    body: template.body,
    isActive: template.isActive,
    version: template.version,
    // The vocabulary an editor is allowed to use, so the console can show it beside the textarea.
    tokens: tokensIn(`${template.subject ?? ''}\n${template.body}`),
    updatedAt: template.updatedAt.toISOString(),
  };
}

function toLogDto(log: LogRow, orderNumbers: Map<string, string>): NotificationLogDto {
  return {
    id: log.id,
    event: log.event as NotificationLogDto['event'],
    channel: log.channel as NotificationLogDto['channel'],
    // Already masked when written. There is no unmasked copy to leak here.
    recipient: log.recipient,
    subject: log.subject,
    status: log.status as NotificationLogDto['status'],
    error: log.error,
    orderId: log.orderId,
    // UX-16 - staff read the order's number, never its id.
    orderNumber: log.orderId ? (orderNumbers.get(log.orderId) ?? null) : null,
    shipmentId: log.shipmentId,
    sentAt: log.sentAt?.toISOString() ?? null,
    createdAt: log.createdAt.toISOString(),
  };
}

export const notificationAdminService = {
  async listTemplates() {
    const templates = await notificationRepository.listTemplates();
    return templates.map(toTemplateDto);
  },

  async upsertTemplate(req: Request, input: NotificationTemplateInput) {
    const template = await notificationRepository.upsertTemplate(input.event, input.channel, {
      subject: input.subject ?? null,
      body: input.body,
      isActive: input.isActive,
    });

    await auditService.recordFromRequest(req, {
      action: 'UPDATE',
      entity: 'NotificationTemplate',
      entityId: template.id,
      severity: 'NOTICE',
      meta: { event: input.event, channel: input.channel, version: template.version },
    });

    return toTemplateDto(template);
  },

  async listLogs(query: NotificationLogQuery): Promise<PageResult<NotificationLogDto>> {
    const page = await notificationRepository.listLogs(query);
    const orderIds = [...new Set(page.items.flatMap((log) => (log.orderId ? [log.orderId] : [])))];
    const orderNumbers = await orderRepository.numbersFor(orderIds);

    return { ...page, items: page.items.map((log) => toLogDto(log, orderNumbers)) };
  },
};
