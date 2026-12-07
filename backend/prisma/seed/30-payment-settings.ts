import { env } from '../../src/config/env';
import {
  DEFAULT_COD_CAPS,
  DEFAULT_COD_COLLECTION_ALERT_DAYS,
  DEFAULT_COD_GUEST_VERIFICATION,
} from '../../src/modules/payments/paymentDefaults';

import { log, prisma } from './context';

/**
 * Payment and order settings.
 *
 * Structural, not demo data: checkout needs to know whether COD is on and how long a payment hold
 * lasts on any install. A-037 - every row here is read where it acts (paymentSettings.service), so
 * the admin's value is the one in effect; the env keys used below only give a NEW install its first
 * value. The order number prefix is not here: it is env-only (ORDER_NUMBER_PREFIX), and the copy
 * this seed used to write was removed by migration 20261207090000_drop_env_only_settings.
 */

interface SeedSetting {
  key: string;
  value: string;
  group: string;
  valueType: 'string' | 'number' | 'boolean' | 'json';
  isPublic: boolean;
}

const SETTINGS: SeedSetting[] = [
  {
    key: 'payment.split.enabled',
    value: String(env.SPLIT_ENABLED === 'true'),
    group: 'payment',
    valueType: 'boolean',
    // Public since Prompt 1; 9A only flips the value.
    isPublic: true,
  },
  {
    key: 'payment.cod.enabled',
    value: String(env.COD_ENABLED === 'true'),
    group: 'payment',
    valueType: 'boolean',
    // Public: the storefront decides whether to offer COD before the customer signs in.
    isPublic: true,
  },
  {
    key: 'payment.cod.max_order_paise',
    value: String(env.COD_MAX_ORDER_PAISE),
    group: 'payment',
    valueType: 'number',
    isPublic: true,
  },
  {
    key: 'payment.cod.fee_paise',
    value: String(env.COD_FEE_PAISE),
    group: 'payment',
    valueType: 'number',
    isPublic: true,
  },
  {
    key: 'payment.methods_enabled',
    value: JSON.stringify(['RAZORPAY', 'COD']),
    group: 'payment',
    valueType: 'json',
    isPublic: true,
  },
  {
    // AUTOMATIC: Razorpay captures on authorisation, so there is no second manual step.
    key: 'payment.capture_mode',
    value: 'AUTOMATIC',
    group: 'payment',
    valueType: 'string',
    isPublic: false,
  },
  {
    key: 'payment.hold_minutes',
    value: String(env.CHECKOUT_HOLD_MINUTES),
    group: 'payment',
    valueType: 'number',
    isPublic: false,
  },
  // A-026 (D2): guest cash on delivery - undelivered COD orders allowed per phone, email, device
  // and (per 24 hours) connection, and whether a guest confirms their mobile number by a code.
  {
    key: 'payment.cod.max_open_per_phone',
    value: String(DEFAULT_COD_CAPS.codMaxOpenPerPhone),
    group: 'payment',
    valueType: 'number',
    isPublic: false,
  },
  {
    key: 'payment.cod.max_open_per_email',
    value: String(DEFAULT_COD_CAPS.codMaxOpenPerEmail),
    group: 'payment',
    valueType: 'number',
    isPublic: false,
  },
  {
    key: 'payment.cod.max_open_per_device',
    value: String(DEFAULT_COD_CAPS.codMaxOpenPerDevice),
    group: 'payment',
    valueType: 'number',
    isPublic: false,
  },
  {
    key: 'payment.cod.max_per_ip_per_day',
    value: String(DEFAULT_COD_CAPS.codMaxPerIpPerDay),
    group: 'payment',
    valueType: 'number',
    isPublic: false,
  },
  {
    key: 'payment.cod.guest_verification',
    value: DEFAULT_COD_GUEST_VERIFICATION,
    group: 'payment',
    valueType: 'string',
    isPublic: false,
  },
  // A-038 (D3): days after delivery before uncollected COD cash goes on the attention queue.
  {
    key: 'payment.cod.collection_alert_days',
    value: String(DEFAULT_COD_COLLECTION_ALERT_DAYS),
    group: 'payment',
    valueType: 'number',
    isPublic: false,
  },
  {
    key: 'order.cancellation_window_hours',
    value: '24',
    group: 'order',
    valueType: 'number',
    isPublic: true,
  },
  {
    key: 'order.auto_confirm_cod',
    value: 'true',
    group: 'order',
    valueType: 'boolean',
    isPublic: false,
  },
];

/**
 * CREATE-ONLY (A-008): every value here is an admin's decision once the row exists - including
 * `payment.split.enabled`, which takes SPLIT_ENABLED on a fresh install and is never resynced.
 */
export async function seedPaymentSettings(): Promise<void> {
  for (const setting of SETTINGS) {
    await prisma.appSetting.upsert({
      where: { key: setting.key },
      update: {},
      create: setting,
    });
  }

  log('payment-settings', `${SETTINGS.length} payment and order settings ensured`);
}
