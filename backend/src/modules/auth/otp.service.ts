import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

import type { OtpChannel, OtpPurpose } from '@shared/enums';
import type { PaymentAttentionOtpDto } from '@shared/types/order';

import { env, otpDevCodeEnabled } from '../../config/env';
import { logger } from '../../config/logger';
import { otpSender } from '../../container';
import { otpChallengeRepository } from '../../repositories/otpChallenge.repository';
import { AppError } from '../../utils/AppError';

import { throttleClient } from './signInThrottle.service';

/**
 * Six-digit codes, hashed at rest, single-use, rate-limited on both send and verify.
 * Comparison is constant time so the code cannot be guessed digit by digit.
 *
 * A-020 (lead decision D5): sends are budgeted per REQUESTER - the client (an IPv4 address, or an
 * IPv6 /64) for one destination and in all - so nobody can use up the codes of somebody else's
 * number; the destination-wide ceiling is cost protection only, logged at error level and put on
 * the attention queue when it is reached.
 */

export interface OtpIssueResult {
  destination: string;
  channel: OtpChannel;
  expiresInSeconds: number;
  resendAfterSeconds: number;
  /** Development only — this is what makes the flow testable without an SMS provider. */
  devCode?: string;
}

function hashCode(code: string, destination: string): string {
  return createHash('sha256').update(`${destination}:${code}`).digest('hex');
}

function equals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function generateCode(length: number): string {
  const max = 10 ** length;
  return String(randomInt(0, max)).padStart(length, '0');
}

/** A destination gets this many codes' worth of guesses per hour, however many codes it asks for. */
const GUESS_BUDGET_CODES = 2;

const HOUR_MS = 3_600_000;

/** The most destinations the attention queue lists at once. */
const ATTENTION_MAX = 100;

function tooMany(): AppError {
  return new AppError(429, 'OTP_RATE_LIMITED', 'Too many codes requested — try again later');
}

export const otpService = {
  channelFor(destination: string): OtpChannel {
    return destination.includes('@') ? 'EMAIL' : 'SMS';
  },

  /**
   * A-020: OTP_CEILING_REACHED entries of the attention queue - every number or address sent
   * OTP_DESTINATION_MAX_PER_HOUR codes or more in the last hour, the busiest first.
   */
  async attention(): Promise<PaymentAttentionOtpDto[]> {
    const ceiling = env.OTP_DESTINATION_MAX_PER_HOUR;
    const busy = await otpChallengeRepository.busyDestinations(
      new Date(Date.now() - HOUR_MS),
      ceiling,
      ATTENTION_MAX,
    );
    return busy.map(({ destination, sent }) => ({
      kind: 'OTP_CEILING_REACHED' as const,
      orderId: null,
      orderNumber: null,
      reason:
        `${sent} one-time codes were sent to ${destination} in the last hour, the most allowed ` +
        `(${ceiling}): until the hour has passed nobody can get a code for it, its owner ` +
        'included. Each person asking has a small budget of their own, so this took several ' +
        'browsers or networks: someone may be sending codes to this number or address on ' +
        'purpose. Nothing to do unless it keeps happening.',
      canRetry: false,
      destination,
      sent,
      ceiling,
    }));
  },

  async issue(input: {
    destination: string;
    purpose: OtpPurpose;
    channel?: OtpChannel;
    principalType?: string | null;
    principalId?: string | null;
    ip?: string | null;
  }): Promise<OtpIssueResult> {
    const destination = input.destination.trim().toLowerCase();
    const channel = input.channel ?? this.channelFor(destination);

    const latest = await otpChallengeRepository.findLatest(destination, input.purpose);
    if (latest) {
      const elapsed = (Date.now() - latest.lastSentAt.getTime()) / 1000;
      if (elapsed < env.OTP_RESEND_COOLDOWN_SECONDS) {
        throw new AppError(
          429,
          'OTP_RESEND_TOO_SOON',
          `Please wait ${Math.ceil(env.OTP_RESEND_COOLDOWN_SECONDS - elapsed)}s before asking for another code`,
          { resendAfterSeconds: Math.ceil(env.OTP_RESEND_COOLDOWN_SECONDS - elapsed) },
        );
      }
    }

    const hourAgo = new Date(Date.now() - HOUR_MS);
    const client = throttleClient(input.ip ?? undefined);

    // A-020: the requester's own budgets, for this destination and in all...
    const [byClientHere, byClient] = await Promise.all([
      otpChallengeRepository.countForClientSince(client.hash, hourAgo, destination),
      otpChallengeRepository.countForClientSince(client.hash, hourAgo),
    ]);
    if (byClientHere >= env.OTP_MAX_PER_HOUR || byClient >= env.OTP_CLIENT_MAX_PER_HOUR) {
      throw tooMany();
    }

    // ...and the destination's ceiling, from every client together: cost protection only.
    const sentThisHour = await otpChallengeRepository.countSince(destination, hourAgo);
    if (sentThisHour >= env.OTP_DESTINATION_MAX_PER_HOUR) {
      logger.error(
        {
          channel,
          sent: sentThisHour,
          ceiling: env.OTP_DESTINATION_MAX_PER_HOUR,
          client: client.label,
        },
        'one-time code ceiling reached',
      );
      throw tooMany();
    }

    // A-002 — a fresh code must not buy a fresh set of guesses: guesses are budgeted per
    // destination across every code sent to it in the hour.
    const guessed = await otpChallengeRepository.attemptsSince(destination, hourAgo);
    if (guessed >= env.OTP_MAX_ATTEMPTS * GUESS_BUDGET_CODES) {
      throw tooMany();
    }

    await otpChallengeRepository.consumeOutstanding(destination, input.purpose);

    const code = generateCode(env.OTP_LENGTH);
    const expiresAt = new Date(Date.now() + env.OTP_TTL_SECONDS * 1000);

    await otpChallengeRepository.create({
      channel,
      purpose: input.purpose,
      destination,
      codeHash: hashCode(code, destination),
      principalType: input.principalType ?? null,
      principalId: input.principalId ?? null,
      maxAttempts: env.OTP_MAX_ATTEMPTS,
      expiresAt,
      resendCount: sentThisHour,
      ip: input.ip ?? null,
      clientHash: client.hash,
    });

    await otpSender.send({
      channel,
      destination,
      code,
      message: `${code} is your ClearWood verification code. It expires in ${Math.round(env.OTP_TTL_SECONDS / 60)} minutes.`,
    });

    return {
      destination,
      channel,
      expiresInSeconds: env.OTP_TTL_SECONDS,
      resendAfterSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
      ...(otpDevCodeEnabled ? { devCode: code } : {}),
    };
  },

  /**
   * Consumes the challenge on success; increments attempts and blocks after the cap on failure.
   * `field` is the request key the code arrived in (`code`, or `emailCode`/`phoneCode` on a
   * profile change), which a wrong code names (UX-58).
   */
  async verify(
    destination: string,
    code: string,
    purpose: OtpPurpose,
    field = 'code',
  ): Promise<void> {
    const normalised = destination.trim().toLowerCase();
    const challenge = await otpChallengeRepository.findActive(normalised, purpose);

    if (!challenge) {
      throw new AppError(400, 'OTP_INVALID', 'That code is invalid or has expired', { field });
    }

    // A-002 — the attempt is spent BEFORE the code is compared, by one conditional increment, so
    // guesses sent at once cannot share an attempt and those past the cap never reach the compare.
    const attempt = await otpChallengeRepository.claimAttempt(challenge.id);

    if (attempt === null) {
      const current = await otpChallengeRepository.findById(challenge.id);
      if (current && current.attempts >= current.maxAttempts) {
        throw new AppError(429, 'OTP_ATTEMPTS_EXCEEDED', 'Too many attempts — request a new code');
      }
      throw new AppError(400, 'OTP_INVALID', 'That code is invalid or has expired', { field });
    }

    if (!equals(challenge.codeHash, hashCode(code, normalised))) {
      if (attempt >= challenge.maxAttempts) {
        await otpChallengeRepository.consume(challenge.id);
        throw new AppError(429, 'OTP_ATTEMPTS_EXCEEDED', 'Too many attempts — request a new code');
      }
      throw new AppError(400, 'OTP_INVALID', 'That code is invalid or has expired', {
        attemptsRemaining: challenge.maxAttempts - attempt,
        field,
      });
    }

    // Success is a compare-and-set as well: the right code sent twice at once is used once.
    if (!(await otpChallengeRepository.consume(challenge.id))) {
      throw new AppError(400, 'OTP_INVALID', 'That code is invalid or has expired', { field });
    }
  },
};
