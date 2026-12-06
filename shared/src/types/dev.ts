/**
 * BC-28: one message the `log` mail or OTP driver "sent", as `GET /api/v1/dev/outbox` lists it.
 * Development and test only: the route does not exist in production.
 */
export interface DevOutboxMessageDto {
  /** The driver's message id (one entry per recipient, so a mail to two shares one id). */
  id: string;
  kind: 'MAIL' | 'OTP';
  /** The email address or phone number, as the sender addressed it. */
  to: string;
  /** Mail only. */
  subject: string | null;
  /** The body as it would have been delivered (mail text, else HTML; the SMS text). */
  text: string;
  /** The reset, confirmation or invite token a mail carries; null otherwise. */
  token: string | null;
  /** The one-time code an OTP message carries; null otherwise. */
  code: string | null;
  sentAt: string;
}
