import type { DevOutboxMessageDto } from '@shared/types/dev';

import { devOutboxEnabled } from '../../config/env';

/**
 * BC-28: what the `log` mail and OTP drivers "sent", kept so end-to-end tests can read a reset
 * token or a one-time code without the database or the API's logs.
 *
 * Development and test only: nothing is recorded unless `GET /api/v1/dev/outbox` is mounted
 * (`devOutboxEnabled`, never in production). Held in this process's memory, newest first, the
 * last `CAPACITY` messages; a restart empties it.
 */

const CAPACITY = 200;

const messages: DevOutboxMessageDto[] = [];

/** One address or number, however it was typed: emails case-insensitively, phones by digits. */
function normalise(destination: string): string {
  const trimmed = destination.trim().toLowerCase();
  return trimmed.includes('@') ? trimmed : trimmed.replace(/\D/g, '');
}

function keep(message: DevOutboxMessageDto): void {
  if (!devOutboxEnabled) return;
  messages.unshift(message);
  if (messages.length > CAPACITY) messages.length = CAPACITY;
}

export const devOutbox = {
  recordMail(
    id: string,
    mail: {
      to: string | string[];
      subject: string;
      text?: string;
      html?: string;
      devToken?: string;
    },
  ): void {
    const sentAt = new Date().toISOString();
    for (const to of ([] as string[]).concat(mail.to)) {
      keep({
        id,
        kind: 'MAIL',
        to,
        subject: mail.subject,
        text: mail.text ?? mail.html ?? '',
        token: mail.devToken ?? null,
        code: null,
        sentAt,
      });
    }
  },

  recordOtp(id: string, otp: { destination: string; message: string; code?: string }): void {
    keep({
      id,
      kind: 'OTP',
      to: otp.destination,
      subject: null,
      text: otp.message,
      token: null,
      code: otp.code ?? null,
      sentAt: new Date().toISOString(),
    });
  },

  /** Newest first; only the messages to `to` when it is given. */
  list(to?: string): DevOutboxMessageDto[] {
    if (!to) return [...messages];
    const wanted = normalise(to);
    return messages.filter((message) => normalise(message.to) === wanted);
  },

  /** Tests only. */
  clear(): void {
    messages.length = 0;
  },
};
