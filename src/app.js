import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { config } from './config/index.js';
import { logger } from './lib/logger.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createRouter } from './routes/index.js';
import { createPortalPageRouter } from './routes/portal.routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const ADMIN_DIST_DIR = path.resolve(__dirname, '../admin/dist');

function sanitizeUrlForLogs(url) {
  if (typeof url !== 'string') return url;
  return url
    .replace(/(\/api\/mpesa\/callback\/)[^/?#]+/i, '$1[REDACTED]')
    .replace(/([?&](?:token|code|voucher)=)[^&]+/gi, '$1[REDACTED]');
}

export function createApp(deps = {}) {
  const app = express();

  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');

  app.use(
    helmet({
      // Strict script/style policies with WebSocket support and HTTP/HTTPS form-action
      // so the captive portal can auto-POST credentials to a local MikroTik link-login-only URL.
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          // Strict 'self' + exact SHA-256 hash for @radix-ui/react-dialog's react-remove-scroll lock (zero 'unsafe-inline')
          styleSrc: ["'self'", "'sha256-nzTgYzXYDNe6BAHiiI7NNlfK8n/auuOAhh2t92YvuXo='"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          formAction: ["'self'", 'http:', 'https:'],
          upgradeInsecureRequests: null,
        },
      },
    }),
  );

  app.use(
    cors({
      origin: config.corsOrigins,
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'X-CSRF-Token', 'X-Portal-Token'],
    }),
  );

  app.use(
    pinoHttp({
      logger,
      autoLogging: {
        ignore(req) {
          const url = req.url || '';
          return (
            url === '/health' ||
            url === '/health/live' ||
            url === '/health/ready' ||
            url === '/favicon.ico' ||
            url.startsWith('/portal/portal.css') ||
            url.startsWith('/portal/portal.js') ||
            url.startsWith('/portal/logo.svg') ||
            url.startsWith('/socket.io/')
          );
        },
      },
      serializers: {
        req(req) {
          return {
            id: req.id,
            method: req.method,
            url: sanitizeUrlForLogs(req.url),
            remoteAddress: req.remoteAddress,
          };
        },
      },
      genReqId(req, res) {
        const existingId = req.headers['x-request-id'];
        const id = typeof existingId === 'string' && existingId.trim() ? existingId.trim() : crypto.randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      customLogLevel(_req, res, err) {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
    }),
  );

  // Small body cap defends public endpoints against oversized JSON payloads.
  app.use(express.json({ limit: '100kb' }));

  // Avoid browser console 404 noise on automatic /favicon.ico probes
  app.get('/favicon.ico', (_req, res) => {
    res.status(204).end();
  });

  // Preserve MikroTik hotspot query parameters (?mac=...&ip=...) when redirecting / -> /portal/
  app.get('/', (req, res) => {
    const queryIndex = req.originalUrl.indexOf('?');
    const query = queryIndex >= 0 ? req.originalUrl.slice(queryIndex) : '';
    res.redirect(302, `/portal/${query}`);
  });

  // Server-rendered Captive Portal (/portal, /portal/, and operator-themed /portal/portal.css)
  // Mounted before root static middleware so /portal/portal.css receives operator accent CSS vars.
  app.use(
    '/portal',
    createPortalPageRouter({
      portalConfig: deps.portalConfig,
      mpesaConfig: deps.mpesaConfig,
    }),
  );

  // Serve shared root static assets (/shared.css, /shared.js) without shadowing GET /
  app.use(
    express.static(PUBLIC_DIR, {
      index: false,
      maxAge: config.isProd ? '10m' : 0,
    }),
  );

  app.use(
    '/portal',
    express.static(path.join(PUBLIC_DIR, 'portal'), {
      index: false,
      maxAge: config.isProd ? '10m' : 0,
    }),
  );

  // Admin Dashboard (React + Vite production bundle in admin/dist)
  const adminIndexPath = path.join(ADMIN_DIST_DIR, 'index.html');
  app.use(
    '/admin/assets',
    express.static(path.join(ADMIN_DIST_DIR, 'assets'), {
      immutable: true,
      maxAge: config.isProd ? '1y' : 0,
    }),
  );

  app.use(
    '/admin',
    express.static(ADMIN_DIST_DIR, {
      index: 'index.html',
      maxAge: 0,
    }),
  );

  // SPA fallback for React Router routes (/admin/login, /admin/security, /admin/system, 404, etc.)
  app.get('/admin/*', (req, res, next) => {
    if (req.path.startsWith('/admin/assets/')) {
      return next();
    }
    if (!fs.existsSync(adminIndexPath)) {
      return res
        .status(503)
        .type('text/plain')
        .send('Admin UI bundle is not built yet. Run "npm run admin:build" or use "npm run admin:dev".');
    }
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(adminIndexPath);
  });

  app.use(createRouter(deps));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export default createApp;
