import fs from 'node:fs';
import path from 'node:path';

import compression from 'compression';
import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import helmet from 'helmet';
import hpp from 'hpp';
import swaggerUi from 'swagger-ui-express';

import { env } from './config/env';
import { logger } from './config/logger';
import { buildOpenApiDocument } from './docs/openapi';
import { normaliseStorageKey, privateLocalDir, verifyKeySignature } from './drivers/storage';
import { startOutboxDelivery } from './events/outboxDelivery';
import {
  apiRateLimiter,
  errorHandler,
  httpLogger,
  notFound,
  outboxRequestScope,
  queryCount,
  realmCors,
  requestDeadline,
  requestId,
  requestScopeContext,
} from './middleware';
import { asyncHandler, refusePrivateMedia } from './middleware';
import { seoRootController } from './controllers/content.controller';
import { realmConfig } from './modules/auth/realm.config';
import { apiRouter, healthRouter, webhookRouter } from './routes';
import { AppError } from './utils/AppError';

const swaggerCustomCss = `
  .swagger-ui .topbar { display: none }
  .swagger-ui { font-family: Inter, system-ui, sans-serif }
  body { background: #FAF7F2 }
  .swagger-ui .info .title { font-family: Fraunces, "Playfair Display", Georgia, serif; color: #1E1A16 }
  .swagger-ui .info .title small.version-stamp { background-color: #B4613A }
  .swagger-ui .scheme-container { background: #FFFFFF; box-shadow: 0 10px 30px rgba(30,26,22,.08); border-radius: 14px }
  .swagger-ui .opblock.opblock-get .opblock-summary-method { background: #8A5A3B }
  .swagger-ui .btn.execute { background-color: #B4613A; border-color: #B4613A }
`;

export function createApp(): Express {
  const app = express();

  // A-129: what a write announces in its transaction (the outbox) is delivered by this process
  // after the commit - after the response, for a request - and by the worker otherwise.
  startOutboxDelivery();

  app.disable('x-powered-by');
  // `false` unless TRUST_PROXY names the proxies in front of us; env.ts refuses anything broader.
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(requestId);
  // A-132: every request has a deadline its outbound calls take (and lose when the client goes).
  app.use(requestDeadline);
  app.use(requestScopeContext);
  app.use(outboxRequestScope);
  app.use(queryCount);
  app.use(httpLogger);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  // R10, A-021: credentialed CORS from each realm's own origins only.
  app.use(realmCors);
  app.use(compression());

  /*
   * Payment webhooks are mounted BEFORE the JSON parser and with `express.raw`, because the HMAC
   * is computed over the exact bytes the provider sent. Re-serialising parsed JSON would change
   * key order and whitespace and break every signature. This is the only route with raw bodies.
   */
  app.use(
    '/api/v1/webhooks',
    express.raw({ type: '*/*', limit: '1mb' }),
    cookieParser(),
    webhookRouter,
  );

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: false, limit: '2mb' }));
  app.use(hpp());
  app.use(cookieParser());

  // Static media for STORAGE_DRIVER=local; the S3 driver serves from its own CDN base URL.
  if (env.STORAGE_DRIVER === 'local') {
    const uploadDir = path.resolve(env.LOCAL_UPLOAD_DIR);
    fs.mkdirSync(uploadDir, { recursive: true });

    // A-009 — invoices and credit notes are never served from here, however the path is spelt.
    const roots = { publicRoot: uploadDir, privateRoot: privateLocalDir(uploadDir) };
    app.use('/media', refusePrivateMedia(roots));
    app.use('/media-signed', refusePrivateMedia(roots));

    app.use(
      '/media',
      express.static(uploadDir, { index: false, dotfiles: 'deny', maxAge: '7d', etag: true }),
    );

    // HMAC-verified counterpart of LocalStorageDriver.signedUrl() — the local stand-in for an
    // S3 presigned GET, so private assets behave the same on both drivers.
    app.get('/media-signed/*', (req, res, next) => {
      const key = String((req.params as Record<string, string>)[0] ?? '');
      const expires = Number(req.query.expires);
      const signature = String(req.query.signature ?? '');

      const check = verifyKeySignature(key, expires, signature, env.MEDIA_SIGNING_SECRET);
      if (!check.valid) {
        next(
          new AppError(
            403,
            check.reason === 'EXPIRED' ? 'SIGNED_URL_EXPIRED' : 'SIGNED_URL_INVALID',
            'This link is no longer valid',
          ),
        );
        return;
      }

      try {
        const target = path.resolve(uploadDir, normaliseStorageKey(key));
        if (path.relative(uploadDir, target).startsWith('..')) throw new Error('escapes root');
        res.sendFile(target, (error) => {
          if (error) next(AppError.notFound('Asset not found', { key }));
        });
      } catch {
        next(AppError.notFound('Asset not found', { key }));
      }
    });
  }

  // R7 — generated spec + branded Swagger UI. Swagger UI needs inline styles/scripts, so the
  // global CSP is relaxed for this path only.
  app.get('/openapi.json', (_req, res) => {
    res.json(buildOpenApiDocument());
  });

  app.use(
    '/docs',
    helmet.contentSecurityPolicy({
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
      },
    }),
    swaggerUi.serve,
    swaggerUi.setup(undefined, {
      customSiteTitle: `${env.APP_NAME} API docs`,
      customCss: swaggerCustomCss,
      swaggerOptions: { url: '/openapi.json', displayRequestDuration: true, docExpansion: 'list' },
    }),
  );

  // Probes stay outside the rate limiter so a monitor can never lock itself out.
  app.use(healthRouter);

  /*
   * Crawlers look for these at the root and nowhere else, so they cannot live under /api/v1.
   * Outside the API rate limiter too: throttling Googlebot is a way to get deindexed.
   */
  app.get('/sitemap.xml', asyncHandler(seoRootController.sitemapIndex));
  app.get('/sitemap-:section.xml', asyncHandler(seoRootController.sitemapSection));
  app.get('/robots.txt', asyncHandler(seoRootController.robots));

  app.use('/api', apiRateLimiter);
  app.use(env.API_PREFIX, apiRouter);

  app.use(notFound);
  app.use(errorHandler);

  logger.debug(
    {
      prefix: env.API_PREFIX,
      origins: {
        admin: realmConfig('ADMIN').allowedOrigins,
        web: realmConfig('CUSTOMER').allowedOrigins,
        narrowedTo: env.CORS_ORIGINS ?? null,
      },
    },
    'express app created',
  );

  return app;
}
