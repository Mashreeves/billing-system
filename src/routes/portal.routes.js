import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config/index.js';
import { asyncHandler } from '../lib/errors.js';
import { normalizeKenyanPhone, normalizeMacAddress } from '../lib/normalizers.js';
import { projectPublicPackage } from '../lib/pricing.js';
import { prisma } from '../lib/prisma.js';
import {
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

function hexToRgb(hex) {
  const clean = /^#[0-9A-Fa-f]{6}$/.test(hex) ? hex.slice(1) : '0f9d58';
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
  const safeHex = /^#[0-9A-Fa-f]{6}$/.test(accentHex) ? accentHex : '#0f9d58';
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
  recoverIpLimiter = recoveryIpRateLimiter,
  recoverMacLimiter = recoveryMacRateLimiter,
} = {}) {
  const router = Router();

  router.get(
    '/config',
    publicRateLimiter,
    asyncHandler(async (_req, res) => {
      const publicPricing = await pricingService.getPublicPricingConfig();
      res.status(200).json({
        data: {
          brandName: portalConfig.brandName,
          logoPath: portalConfig.logoPath,
          accentColor: portalConfig.accentColor,
          supportPhone: portalConfig.supportPhone,
          termsVersion: portalConfig.termsVersion || config.portal.termsVersion,
          termsTextEn: portalConfig.termsTextEn || config.portal.termsTextEn,
          termsTextSw: portalConfig.termsTextSw || config.portal.termsTextSw,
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
      const status = await sessionService.getPortalDeviceStatus({
        macAddress: req.query.mac,
        ipAddress: req.query.ip || null,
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
        await prismaClient.session.update({
          where: { id: session.id },
          data: {
            status: 'EXPIRED',
            endedAt: session.expiresAt,
          },
        });
        return res.status(200).json({ data: null });
      }

      const remainingSeconds =
        session.status === 'ACTIVE' && session.expiresAt
          ? Math.max(0, Math.floor((new Date(session.expiresAt).getTime() - now.getTime()) / 1000))
          : null;

      const settings = await pricingService.getSettings().catch(() => ({ showSpeedOnPortal: false }));

      return res.status(200).json({
        data: {
          sessionId: session.id,
          transactionId: session.transactionId,
          status: session.status,
          macAddress: session.macAddress,
          startsAt: session.startsAt,
          expiresAt: session.expiresAt,
          remainingSeconds,
          package: projectPublicPackage(session.package, {
            showSpeedOnPortal: Boolean(settings?.showSpeedOnPortal),
          }),
          // Returned only for an active session bound to this device's MAC so the captive
          // portal can auto-POST MikroTik link-login credentials without charging again.
          ...(session.status === 'ACTIVE'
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
  let cachedCss = null;

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const rawMac = typeof req.query.mac === 'string' ? req.query.mac.trim() : '';
      const normalizedMac = rawMac ? normalizeMacAddress(rawMac) : null;
      const rawIp = typeof req.query.ip === 'string' ? req.query.ip.trim() : '';
      const validIp = rawIp && net.isIP(rawIp) ? rawIp : '';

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
      const rawLang = typeof req.query.lang === 'string' ? req.query.lang.trim().toLowerCase() : '';
      const lang = rawLang === 'sw' ? 'sw' : 'en';

      const html = renderPortalHtml({
        branding: {
          ...config.portal,
          ...portalConfig,
        },
        lang,
        stkTimeoutMs: mpesaConfig.stkPendingTimeoutMs,
        redirect: {
          mac: normalizedMac || '',
          macInvalid: Boolean(rawMac && !normalizedMac),
          ip: validIp,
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
        cachedCss = `${baseCss}\n${buildAccentOverrideCss(portalConfig.accentColor)}`;
      }
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      res.setHeader('Cache-Control', isProd ? 'public, max-age=600' : 'no-cache');
      res.status(200).send(cachedCss);
    }),
  );

  return router;
}
