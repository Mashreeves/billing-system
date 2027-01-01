import crypto from 'node:crypto';
import { config } from '../config/index.js';
import { ForbiddenError, ServiceUnavailableError, UnauthorizedError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

function normalizeIp(ip) {
  if (!ip) return '';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

function timingSafeEquals(expected, provided) {
  if (typeof expected !== 'string' || typeof provided !== 'string') {
    return false;
  }
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Protects POST /api/mpesa/callback/:secret from forged requests using
 * optional IP allowlisting and a fail-closed constant-time secret comparison.
 */
export function createMpesaCallbackGuard(mpesaConfig = config.mpesa) {
  return function mpesaCallbackGuard(req, _res, next) {
    const reqLogger = req.log || logger;
    const sourceIp = normalizeIp(req.ip);

    if (mpesaConfig.callbackAllowedIps?.length > 0) {
      const isAllowedIp = mpesaConfig.callbackAllowedIps.includes(sourceIp);
      if (!isAllowedIp) {
        reqLogger.warn({ sourceIp }, 'Rejected M-Pesa callback from non-allowlisted IP');
        return next(new ForbiddenError('Callback origin not permitted'));
      }
    }

    if (!mpesaConfig.callbackSecret) {
      reqLogger.error('MPESA_CALLBACK_SECRET is not configured; refusing callback');
      return next(new ServiceUnavailableError('M-Pesa callback endpoint is not configured'));
    }

    // Never accept callback secrets via query strings (?token=), which leak into proxy/access logs.
    // Accept only the constant-time path param (:secret) or explicit X-Mpesa-Callback-Secret header.
    const providedSecret =
      (typeof req.params?.secret === 'string' && req.params.secret) ||
      (typeof req.headers['x-mpesa-callback-secret'] === 'string' &&
        req.headers['x-mpesa-callback-secret']) ||
      '';

    if (!timingSafeEquals(mpesaConfig.callbackSecret, providedSecret)) {
      reqLogger.warn({ sourceIp }, 'Rejected M-Pesa callback with invalid or missing secret');
      return next(new UnauthorizedError('Invalid callback secret'));
    }

    return next();
  };
}

export const mpesaCallbackGuard = createMpesaCallbackGuard();
