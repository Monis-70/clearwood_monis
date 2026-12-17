import { Router } from 'express';

import { API_PREFIX } from '@shared/constants';
import { publicSettingsDtoSchema } from '@shared/schemas/cms';

import { settingController } from '../controllers/setting.controller';
import {
  commonErrorResponses,
  jsonContent,
  registry,
  successBodySchema,
  z,
} from '../docs/registry';
import { asyncHandler, validate } from '../middleware';
import { publicSettingsQuerySchema } from '../schemas/setting.schema';

// BC-39: the shared DTO's named keys; every other public setting rides beside them as stored.
const publicSettingsSchema = registry.register(
  'PublicSettings',
  publicSettingsDtoSchema.catchall(z.any()).openapi({
    description:
      'Flat key/value map of every AppSetting with isPublic=true. R8/R9 — the storefront reads its ' +
      'contact details, USP lines, free-delivery threshold and so on from here, never from ' +
      'hardcoded values. Two keys are present only while an admin has set them (BC-35, BC-38): ' +
      '`checkout.assisted_enquiry_form`, the lead form key the assisted-order panel offers, and ' +
      '`shipping.typical_eta_days`, `{min, max}` whole days shown until a pincode gives the exact ' +
      'estimate. DEPRECATED (A-185, removed in Phase 8): `site.phone`, `site.whatsapp` and ' +
      '`site.email` are copies of `site.contact_phone`, `site.whatsapp_number` and ' +
      '`site.support_email`, empty when they are; read those instead. `site.currency`, ' +
      '`site.gst_percent` and `address.indian_states` are no longer created (nothing read them); ' +
      'an older install still answers its rows. BC-75: `order.cancellation_window_hours` (also ' +
      'under `?group=order`) is always present: the whole hours after placing in which a shopper ' +
      'may still cancel a confirmed order online, exactly the window `POST ' +
      '/me/orders/{orderNumber}/cancel` holds them to (the admin\u2019s payment settings, or the ' +
      'default while none is readable); 0 means only staff can cancel. ' +
      '`fulfilment.return_window_days` (also under `?group=fulfilment`) is likewise always the ' +
      'window the returns service enforces: the whole days after delivery a return may still be ' +
      'raised in (A-185). No HTTP caching: the map is kept server-side for 60 s and every admin ' +
      'settings write invalidates it at once.',
    example: {
      'site.name': 'ClearWood Furnitures',
      'site.contact_phone': '+91 99999 99999',
      'site.usp_line': '100% in-house manufacturing. Zero outsourcing.',
      'fulfilment.return_window_days': 7,
      'order.cancellation_window_hours': 24,
      'checkout.assisted_enquiry_form': 'bulk-order',
      'shipping.typical_eta_days': { min: 3, max: 6 },
    },
  }),
);

registry.registerPath({
  method: 'get',
  path: `${API_PREFIX}/settings/public`,
  tags: ['Settings'],
  summary: 'Public application settings',
  request: { query: publicSettingsQuerySchema },
  responses: {
    200: jsonContent(successBodySchema(publicSettingsSchema), 'Public settings'),
    ...commonErrorResponses,
  },
});

export const settingRouter: Router = Router();

settingRouter.get(
  '/settings/public',
  validate({ query: publicSettingsQuerySchema }),
  asyncHandler(settingController.listPublic),
);
