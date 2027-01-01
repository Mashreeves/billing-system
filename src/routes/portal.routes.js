import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config/index.js';
import { asyncHandler } from '../lib/errors.js';
import { normalizeKenyanPhone, normalizeMacAddress } from '../lib/normalizers.js';
import {
  extractPortalAccessToken,
  setPortalAccessCookie,
  verifyPortalAccessToken,
} from '../lib/portalToken.js';
import { projectPublicPackage } from '../lib/pricing.js';
import { prisma } from '../lib/prisma.js';
import {
  catalogReadRateLimiter,
  publicRateLimiter,
  recoveryIpRateLimiter,
  recoveryMacRateLimiter,
} from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import { pricingService as defaultPricingService } from '../services/pricing.service.js';
import { sessionService as defaultSessionService } from '../services/session.service.js';
import { renderPortalHtml } from '../views/portal.view.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORTAL_CSS_PATH = path.resolve(__dirname, '../../public/portal/portal.css');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const portalSessionQuerySchema = z
  .object({
    mac: z
      .string({ required_error: 'mac query parameter is required' })
      .trim()
      .transform((value, ctx) => {
        const normalized = normalizeMacAddress(value);
        if (!normalized) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Enter a valid device MAC address (e.g. AA:BB:CC:DD:EE:FF)',
          });
          return z.NEVER;
        }
        return normalized;
      }),
    ip: z.string().trim().ip({ message: 'ip must be a valid IPv4 or IPv6 address' }).optional(),
  })
  .strict();

const optionalMacField = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeMacAddress(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Enter a valid device MAC address (e.g. AA:BB:CC:DD:EE:FF)',
      });
      return z.NEVER;
    }
    return normalized;
  })
  .optional();

const portalRecoverBodySchema = z
  .object({
    identifier: z.string().trim().min(6, 'Enter your phone number or M-Pesa receipt code').max(32).optional(),
    phone: z
      .string()
      .trim()
      .transform((value, ctx) => {
        const normalized = normalizeKenyanPhone(value);
        if (!normalized) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Enter a valid Kenyan phone number (e.g. 0712345678 or 254712345678)',
          });
          return z.NEVER;
        }
        return normalized;
      })
      .optional(),
    mpesaReceiptNumber: z
      .string()
      .trim()
      .min(6, 'M-Pesa receipt code is too short')
      .max(20, 'M-Pesa receipt code is too long')
      .regex(/^[A-Za-z0-9]+$/, 'M-Pesa receipt code must be letters and numbers only')
      .transform((v) => v.toUpperCase())
      .optional(),
    mac: optionalMacField,
    macAddress: optionalMacField,
    ip: z.string().trim().ip({ message: 'ip must be a valid IPv4 or IPv6 address' }).optional(),
    ipAddress: z
      .string()
      .trim()
      .ip({ message: 'ipAddress must be a valid IPv4 or IPv6 address' })
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.mac && !data.macAddress) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mac'],
        message: 'Device MAC address is required',
      });
    }
    if (!data.identifier && !data.phone && !data.mpesaReceiptNumber) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['identifier'],
        message: 'Enter your M-Pesa phone number or receipt code',
      });
      return;
    }
    if (data.identifier && !data.phone && !data.mpesaReceiptNumber) {
      const normalizedPhone = normalizeKenyanPhone(data.identifier);
      const cleanReceipt = data.identifier.replace(/\s+/g, '');
      const validReceipt = /^[A-Za-z0-9]{6,20}$/.test(cleanReceipt);
      if (!normalizedPhone && !validReceipt) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['identifier'],
          message: 'Enter a valid Kenyan phone number (07XX/01XX) or M-Pesa receipt code (e.g. QGR7X8Y9Z0)',
        });
      }
    }
  })
  .transform((data) => {
    let phone = data.phone || null;
    let mpesaReceiptNumber = data.mpesaReceiptNumber || null;
    if (!phone && !mpesaReceiptNumber && data.identifier) {
      const maybePhone = normalizeKenyanPhone(data.identifier);
      if (maybePhone) phone = maybePhone;
      else mpesaReceiptNumber = data.identifier.replace(/\s+/g, '').toUpperCase();
    }
    return {
      identifier: data.identifier || null,
      phone,
      mpesaReceiptNumber,
      macAddress: data.macAddress || data.mac,
      ipAddress: data.ipAddress || data.ip || null,
    };
  });

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function sanitizeNasIdentifier(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return '';
  return /^[A-Za-z0-9._-]+$/.test(trimmed) ? trimmed : '';
}

function hexToRgb(hex) {
  const clean = /^#[0-9A-Fa-f]{6}$/.test(hex) ? hex.slice(1) : '059669';
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return { r, g, b };
}

function darkenHex(hex, factor = 0.82) {
  const { r, g, b } = hexToRgb(hex);
  const clamp = (n) => Math.max(0, Math.min(255, Math.round(n * factor)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
  );
}

function buildAccentOverrideCss(accentHex) {
  const safeHex = /^#[0-9A-Fa-f]{6}$/.test(accentHex) ? accentHex : '#059669';
  const hoverHex = darkenHex(safeHex, 0.82);
  const { r, g, b } = hexToRgb(safeHex);
  return (
    `:root{--accent:${safeHex};--accent-hover:${hoverHex};--accent-rgb:${r},${g},${b};}\n`
  );
}

/**
 * Returning-customer auto-detection, recovery & portal branding API mounted at /api/portal:
 *   GET  /api/portal/config
 *   GET  /api/portal/session?mac=...
 *   GET  /api/portal/status?mac=...&ip=...
 *   POST /api/portal/recover
 */
export function createPortalApiRouter({
  prismaClient = prisma,
  sessionService = defaultSessionService,
  pricingService = defaultPricingService,
  portalConfig = config.portal,
  mpesaConfig = config.mpesa,
  deviceSwitchConfig = config.deviceSwitch,
  authConfig = config.auth,
  recoverIpLimiter = recoveryIpRateLimiter,
  recoverMacLimiter = recoveryMacRateLimiter,
} = {}) {
  const router = Router();

  router.get(
    '/config',
    catalogReadRateLimiter,
    asyncHandler(async (_req, res) => {
      const publicPricing = await pricingService.getPublicPricingConfig();
      res.status(200).json({
        data: {
          brandName: portalConfig.brandName,
          logoPath: portalConfig.logoPath,
          accentColor: portalConfig.accentColor,
          supportPhone: portalConfig.supportPhone,
          termsVersion: portalConfig.termsVersion || config.portal.termsVersion,
          termsText: portalConfig.termsText || config.portal.termsText,
          stkTimeoutMs: mpesaConfig.stkPendingTimeoutMs,
          vouchersEnabled: true,
          showSpeedOnPortal: publicPricing.showSpeedOnPortal,
          hourlyPricing: publicPricing.hourlyPricing,
          deviceSwitch: {
            maxPerSession: deviceSwitchConfig.maxPerSession,
            cooldownSeconds: deviceSwitchConfig.cooldownSeconds,
          },
        },
      });
    }),
  );

  router.get(
    '/status',
    publicRateLimiter,
    validate({ query: portalSessionQuerySchema }),
    asyncHandler(async (req, res) => {
      const portalToken = extractPortalAccessToken(req);
      const status = await sessionService.getPortalDeviceStatus({
        macAddress: req.query.mac,
        ipAddress: req.query.ip || null,
        authConfig,
        verifyPortalAccess: ({ sessionId = null, transactionId = null } = {}) =>
          Boolean(
            verifyPortalAccessToken(portalToken, {
              macAddress: req.query.mac,
              sessionId,
              transactionId,
              secret: authConfig?.jwtSecret || null,
            }),
          ),
      });
      res.status(200).json({ data: status });
    }),
  );

  router.post(
    '/recover',
    recoverIpLimiter,
    recoverMacLimiter,
    validate({ body: portalRecoverBodySchema }),
    asyncHandler(async (req, res) => {
      const result = await sessionService.recoverPaidAccess(req.body);
      // Only mint a portal credential cookie when ownership was proven by a verified M-Pesa receipt
      // (never on a bare phone + MAC lookup, which can be spoofed on open Wi-Fi).
      if (result.credentialsVerified === true && (result.sessionId || result.id || result.transactionId)) {
        setPortalAccessCookie(req, res, {
          macAddress: req.body.macAddress,
          sessionId: result.sessionId || result.id || null,
          transactionId: result.transactionId || null,
          authConfig,
        });
      }
      const statusCode = result.outcome === 'PROVISIONING' ? 202 : 200;
      res.status(statusCode).json({ data: result });
    }),
  );

  router.get(
    '/session',
    publicRateLimiter,
    validate({ query: portalSessionQuerySchema }),
    asyncHandler(async (req, res) => {
      const macAddress = req.query.mac;
      const session = await prismaClient.session.findFirst({
        where: {
          macAddress,
          status: { in: ['ACTIVE', 'PROVISIONING'] },
        },
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { id: true, phone: true } },
          transaction: { select: { id: true, phone: true } },
          package: {
            select: {
              id: true,
              code: true,
              name: true,
              durationMinutes: true,
              downloadSpeedKbps: true,
              uploadSpeedKbps: true,
              dataLimitMb: true,
              maxDevices: true,
            },
          },
        },
      });

      if (!session) {
        return res.status(200).json({ data: null });
      }

      const now = new Date();
      if (session.status === 'ACTIVE' && session.expiresAt && new Date(session.expiresAt) <= now) {
        // Always delegate expiry through sessionService.expireSession so router disconnect,
        // voucher expiry, final byte accounting, Socket.IO events, and expiry SMS run consistently.
        await sessionService.expireSession(session, { reason: 'TIME_EXPIRED', now });
        return res.status(200).json({ data: null });
      }

      const remainingSeconds =
        session.status === 'ACTIVE' && session.expiresAt
          ? Math.max(0, Math.floor((new Date(session.expiresAt).getTime() - now.getTime()) / 1000))
          : null;

      const settings = await pricingService.getSettings().catch(() => ({ showSpeedOnPortal: false }));
      const portalToken = extractPortalAccessToken(req);
      const canExposeRouterLogin =
        session.status === 'ACTIVE' &&
        Boolean(
          verifyPortalAccessToken(portalToken, {
            macAddress,
            sessionId: session.id,
            transactionId: session.transactionId,
            secret: authConfig?.jwtSecret || null,
          }),
        );

      return res.status(200).json({
        data: {
          sessionId: session.id,
          transactionId: session.transactionId,
          status: session.status,
          macAddress: session.macAddress,
          startsAt: session.startsAt,
          expiresAt: session.expiresAt,
          remainingSeconds,
          hasRouterLogin: Boolean(session.routerUsername && session.routerPassword),
          package: projectPublicPackage(session.package, {
            showSpeedOnPortal: Boolean(settings?.showSpeedOnPortal),
          }),
          // Returned ONLY when the caller holds a valid signed HTTP-only wifi_portal_access
          // cookie (or X-Portal-Token) issued on checkout, voucher redemption, or OTP recovery.
          ...(canExposeRouterLogin
            ? {
                routerLogin: {
                  username: session.routerUsername,
                  password: session.routerPassword,
                },
              }
            : {}),
        },
      });
    }),
  );

  return router;
}

/**
 * Server-rendered captive portal HTML & dynamic operator-themed CSS mounted at /portal.
 */
export function createPortalPageRouter({
  portalConfig = config.portal,
  mpesaConfig = config.mpesa,
  isProd = config.isProd,
} = {}) {
  const router = Router();
  const mergedBranding = Object.freeze({
    ...config.portal,
    ...portalConfig,
  });
  const accentOverrideCss = buildAccentOverrideCss(portalConfig.accentColor);
  let cachedCss = null;

  // Preload portal.css once at startup in production to eliminate per-request disk I/O.
  if (isProd) {
    try {
      const baseCss = fsSync.readFileSync(PORTAL_CSS_PATH, 'utf8');
      cachedCss = `${baseCss}\n${accentOverrideCss}`;
    } catch {
      cachedCss = null;
    }
  }

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const rawMac = typeof req.query.mac === 'string' ? req.query.mac.trim() : '';
      const normalizedMac = rawMac ? normalizeMacAddress(rawMac) : null;
      const rawIp = typeof req.query.ip === 'string' ? req.query.ip.trim() : '';
      const validIp = rawIp && net.isIP(rawIp) ? rawIp : '';
      const rawNasId =
        typeof req.query.nas_id === 'string'
          ? req.query.nas_id
          : typeof req.query.nasId === 'string'
            ? req.query.nasId
            : typeof req.query.router_id === 'string'
              ? req.query.router_id
              : typeof req.query.routerId === 'string'
                ? req.query.routerId
                : '';
      const validNasId = sanitizeNasIdentifier(rawNasId);

      const linkLogin = sanitizeHttpUrl(
        typeof req.query['link-login-only'] === 'string'
          ? req.query['link-login-only']
          : typeof req.query['link-login'] === 'string'
            ? req.query['link-login']
            : '',
      );
      const linkOrig = sanitizeHttpUrl(
        typeof req.query['link-orig'] === 'string' ? req.query['link-orig'] : '',
      );
      const rawTx = typeof req.query.tx === 'string' ? req.query.tx.trim() : '';
      const validTx = UUID_RE.test(rawTx) ? rawTx : '';

      const html = renderPortalHtml({
        branding: mergedBranding,
        stkTimeoutMs: mpesaConfig.stkPendingTimeoutMs,
        redirect: {
          mac: normalizedMac || '',
          macInvalid: Boolean(rawMac && !normalizedMac),
          ip: validIp,
          nasId: validNasId,
          linkLogin,
          linkOrig,
          tx: validTx,
        },
      });

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(html);
    }),
  );

  router.get(
    '/portal.css',
    asyncHandler(async (_req, res) => {
      if (!cachedCss || !isProd) {
        const baseCss = await fs.readFile(PORTAL_CSS_PATH, 'utf8');
        cachedCss = `${baseCss}\n${accentOverrideCss}`;
      }
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      res.setHeader('Cache-Control', isProd ? 'public, max-age=600' : 'no-cache');
      res.status(200).send(cachedCss);
    }),
  );

  return router;
}
