import { PAYMENT_PROVIDERS, type PaymentProvider } from '@shared/enums';
import type { PaymentSettingsInput } from '@shared/schemas/order';
import type { PaymentSettingsDto } from '@shared/types/order';

import {
  codEnabled,
  env,
  onlinePaymentsEnabled,
  otpDeliverable,
  splitEnabled,
} from '../../config/env';
import { cache, payment as paymentDriver } from '../../container';
import { settingRepository } from '../../repositories/setting.repository';
import { settingService } from '../../services/setting.service';
import { AppError } from '../../utils/AppError';
import { SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';

import { DEFAULT_COD_CAPS, DEFAULT_COD_COLLECTION_ALERT_DAYS } from './paymentDefaults';

/**
 * A-037 - the admin's payment settings, read where they act: checkout (the methods, the COD switch,
 * cap and fee, the hold), the split engine, cancellation and the worker. Before, checkout read the
 * env and an admin who switched COD off was told "saved" while COD went on being accepted.
 *
 * One place holds each value: the settings row. The env keys COD_ENABLED, COD_MAX_ORDER_PAISE,
 * COD_FEE_PAISE and CHECKOUT_HOLD_MINUTES only give the seed its first value for a new install
 * (and stand in while a row is missing); SPLIT_ENABLED and RAZORPAY_ENABLED say what this server
 * can do at all (`availability`), which no setting can widen.
 *
 * Cached under the settings namespace, so any settings write (`settingService.invalidate`) drops
 * it at once; with the memory cache another process may serve the old value for `TTL_SECONDS`.
 */

interface SettingKey {
  key: string;
  type: 'boolean' | 'number' | 'string' | 'json';
  group: 'payment' | 'order';
  isPublic: boolean;
}

/** Group and visibility match the seed (30-payment-settings.ts), for a row a PUT creates. */
const SETTING_KEYS = {
  splitEnabled: { key: 'payment.split.enabled', type: 'boolean', group: 'payment', isPublic: true },
  codEnabled: { key: 'payment.cod.enabled', type: 'boolean', group: 'payment', isPublic: true },
  codMaxOrderPaise: {
    key: 'payment.cod.max_order_paise',
    type: 'number',
    group: 'payment',
    isPublic: true,
  },
  codFeePaise: { key: 'payment.cod.fee_paise', type: 'number', group: 'payment', isPublic: true },
  methodsEnabled: {
    key: 'payment.methods_enabled',
    type: 'json',
    group: 'payment',
    isPublic: true,
  },
  captureMode: { key: 'payment.capture_mode', type: 'string', group: 'payment', isPublic: false },
  captureWindowMinutes: {
    key: 'payment.capture_window_minutes',
    type: 'number',
    group: 'payment',
    isPublic: false,
  },
  holdMinutes: { key: 'payment.hold_minutes', type: 'number', group: 'payment', isPublic: false },
  cancellationWindowHours: {
    key: 'order.cancellation_window_hours',
    type: 'number',
    group: 'order',
    isPublic: true,
  },
  autoConfirmCod: {
    key: 'order.auto_confirm_cod',
    type: 'boolean',
    group: 'order',
    isPublic: false,
  },
  codMaxOpenPerPhone: {
    key: 'payment.cod.max_open_per_phone',
    type: 'number',
    group: 'payment',
    isPublic: false,
  },
  codMaxOpenPerEmail: {
    key: 'payment.cod.max_open_per_email',
    type: 'number',
    group: 'payment',
    isPublic: false,
  },
  codMaxOpenPerDevice: {
    key: 'payment.cod.max_open_per_device',
    type: 'number',
    group: 'payment',
    isPublic: false,
  },
  codMaxPerIpPerDay: {
    key: 'payment.cod.max_per_ip_per_day',
    type: 'number',
    group: 'payment',
    isPublic: false,
  },
  codGuestVerification: {
    key: 'payment.cod.guest_verification',
    type: 'string',
    group: 'payment',
    isPublic: false,
  },
  codCollectionAlertDays: {
    key: 'payment.cod.collection_alert_days',
    type: 'number',
    group: 'payment',
    isPublic: false,
  },
} as const satisfies Record<keyof PaymentSettingsInput, SettingKey>;

/** A-128: the audit row names each setting as the payment screen does (`holdMinutes` ...). */
const SETTING_FIELDS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(SETTING_KEYS).map(([field, { key }]) => [key, field]),
);

/**
 * Razorpay's own default (capture-settings): payments authorised within 3 days are captured, and
 * a late authorisation can arrive up to then. Lower it (Razorpay allows 12 minutes at least) to
 * free held stock sooner; Razorpay then refunds a later authorisation instead of capturing it.
 */
export const DEFAULT_CAPTURE_WINDOW_MINUTES = 4320;

export const DEFAULT_CANCELLATION_WINDOW_HOURS = 24;

/**
 * BC-75 - where the cancellation window is stored (a public `order` setting): `GET
 * /settings/public` serves it as `read()` gives it, the window the cancel enforces.
 */
export const CANCELLATION_WINDOW_SETTING = SETTING_KEYS.cancellationWindowHours;

export { DEFAULT_COD_CAPS };

const CACHE_KEY = 'settings:payment:v1';
const TTL_SECONDS = 30;

const DEFAULT_METHODS: PaymentProvider[] = ['RAZORPAY', 'COD'];

async function load(): Promise<PaymentSettingsDto> {
  const rows = await settingRepository.findByKeys(
    Object.values(SETTING_KEYS).map((entry) => entry.key),
  );
  const byKey = new Map(rows.map((row) => [row.key, row.value]));

  // A corrupt row must not take checkout down: it reads as the install default, never as NaN.
  const bool = (key: string, fallback: boolean): boolean => {
    const value = byKey.get(key);
    return value === undefined ? fallback : value === 'true' || value === '1';
  };
  const num = (key: string, fallback: number): number => {
    const value = Number(byKey.get(key));
    return byKey.has(key) && Number.isInteger(value) && value >= 0 ? value : fallback;
  };

  let methodsEnabled = DEFAULT_METHODS;
  const rawMethods = byKey.get(SETTING_KEYS.methodsEnabled.key);
  if (rawMethods) {
    try {
      const parsed = JSON.parse(rawMethods) as unknown;
      const known = Array.isArray(parsed)
        ? parsed.filter((value): value is PaymentProvider =>
            (PAYMENT_PROVIDERS as readonly unknown[]).includes(value),
          )
        : [];
      if (known.length > 0) methodsEnabled = [...new Set(known)];
    } catch {
      // As above: the default stands.
    }
  }

  return {
    splitEnabled: bool(SETTING_KEYS.splitEnabled.key, splitEnabled),
    codEnabled: bool(SETTING_KEYS.codEnabled.key, codEnabled),
    codMaxOrderPaise: num(SETTING_KEYS.codMaxOrderPaise.key, env.COD_MAX_ORDER_PAISE),
    codFeePaise: num(SETTING_KEYS.codFeePaise.key, env.COD_FEE_PAISE),
    methodsEnabled,
    captureMode: byKey.get(SETTING_KEYS.captureMode.key) === 'MANUAL' ? 'MANUAL' : 'AUTOMATIC',
    captureWindowMinutes: Math.max(
      12,
      num(SETTING_KEYS.captureWindowMinutes.key, DEFAULT_CAPTURE_WINDOW_MINUTES),
    ),
    holdMinutes: Math.max(1, num(SETTING_KEYS.holdMinutes.key, env.CHECKOUT_HOLD_MINUTES)),
    cancellationWindowHours: num(
      SETTING_KEYS.cancellationWindowHours.key,
      DEFAULT_CANCELLATION_WINDOW_HOURS,
    ),
    // COD orders are confirmed when placed (D2): no staff-confirmation hold exists to switch to.
    autoConfirmCod: true,
    codMaxOpenPerPhone: Math.max(
      1,
      num(SETTING_KEYS.codMaxOpenPerPhone.key, DEFAULT_COD_CAPS.codMaxOpenPerPhone),
    ),
    codMaxOpenPerEmail: Math.max(
      1,
      num(SETTING_KEYS.codMaxOpenPerEmail.key, DEFAULT_COD_CAPS.codMaxOpenPerEmail),
    ),
    codMaxOpenPerDevice: Math.max(
      1,
      num(SETTING_KEYS.codMaxOpenPerDevice.key, DEFAULT_COD_CAPS.codMaxOpenPerDevice),
    ),
    codMaxPerIpPerDay: Math.max(
      1,
      num(SETTING_KEYS.codMaxPerIpPerDay.key, DEFAULT_COD_CAPS.codMaxPerIpPerDay),
    ),
    codGuestVerification:
      byKey.get(SETTING_KEYS.codGuestVerification.key) === 'OTP' ? 'OTP' : 'OFF',
    codCollectionAlertDays: Math.max(
      1,
      num(SETTING_KEYS.codCollectionAlertDays.key, DEFAULT_COD_COLLECTION_ALERT_DAYS),
    ),
    availability: {
      onlinePayments: onlinePaymentsEnabled,
      split: splitEnabled && paymentDriver.capabilities().supportsSplit,
      otpDelivery: otpDeliverable,
    },
  };
}

function serialise(type: SettingKey['type'], value: unknown): string {
  return type === 'json' ? JSON.stringify(value) : String(value);
}

export const paymentSettingsService = {
  read(): Promise<PaymentSettingsDto> {
    return cache.wrap(CACHE_KEY, TTL_SECONDS, load);
  },

  /**
   * Every field given is written together; the answer is what checkout now reads. `actor`
   * (A-128): who the audit row the save commits with names.
   */
  async update(
    input: PaymentSettingsInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<PaymentSettingsDto> {
    if (input.autoConfirmCod === false) {
      throw new AppError(
        422,
        'SETTING_NOT_AVAILABLE',
        'Holding cash-on-delivery orders for staff confirmation is not available: COD orders are ' +
          'confirmed when they are placed. Leave this on.',
        { field: 'autoConfirmCod' },
      );
    }
    // D2 - a code that cannot reach the shopper would only lock guests out of cash on delivery.
    if (input.codGuestVerification === 'OTP' && !otpDeliverable) {
      throw new AppError(
        422,
        'SETTING_NOT_AVAILABLE',
        "Confirming a guest's mobile number needs a working SMS provider: this server sends " +
          'one-time codes only to its log (OTP_DRIVER=log), so no shopper would receive one. Set ' +
          'up SMS first, then switch this on.',
        { field: 'codGuestVerification' },
      );
    }

    const rows = (Object.keys(SETTING_KEYS) as (keyof PaymentSettingsInput)[])
      .filter((field) => input[field] !== undefined)
      .map((field) => {
        const mapping: SettingKey = SETTING_KEYS[field];
        return {
          key: mapping.key,
          value: serialise(mapping.type, input[field]),
          group: mapping.group,
          valueType: mapping.type,
          isPublic: mapping.isPublic,
        };
      });

    if (rows.length > 0) {
      // A-146: the rows, and the outbox row that drops the whole settings namespace (this cache
      // and the public map the storefront reads) and tells the storefront, commit together, with
      // the save's audit row and the values it replaced (A-128).
      await settingService.write('payment', rows, [], [], {
        actor,
        action: 'UPDATE',
        entity: 'AppSetting',
        entityId: 'payment',
        entityLabel: 'Payment settings',
        severity: 'CRITICAL',
        fields: SETTING_FIELDS,
      });
    }

    return this.read();
  },

  /** The end of a checkout session's or an unpaid order's hold, placed at `from`. */
  holdUntil(settings: Pick<PaymentSettingsDto, 'holdMinutes'>, from = new Date()): Date {
    return new Date(from.getTime() + settings.holdMinutes * 60_000);
  },
};
