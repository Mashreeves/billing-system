import { Router } from 'express';
import { config } from '../config/index.js';
import { asyncHandler, BadRequestError, ForbiddenError, UnauthorizedError } from '../lib/errors.js';
import {
  extractPortalAccessToken,
  setPortalAccessCookie,
  verifyPortalAccessToken,
} from '../lib/portalToken.js';
import {
  deviceSwitchIpRateLimiter,
  deviceSwitchTargetRateLimiter,
  voucherRedeemIpRateLimiter,
  voucherRedeemMacRateLimiter,
} from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import { voucherService as defaultVoucherService } from '../services/voucher.service.js';
import {
  lostCodeRequestBodySchema,
  lostCodeVerifyBodySchema,
  redeemVoucherBodySchema,
  revealVoucherBodySchema,
} from '../validators/vouchers.validator.js';

function rejectCodeInQueryString(req, _res, next) {
  if (req.query && (req.query.code !== undefined || req.query.voucher !== undefined)) {
    return next(
      new BadRequestError('Voucher codes must be sent in the POST body, never in URLs or query strings'),
    );
  }
  return next();
}

export function createVouchersRouter({
  voucherService = defaultVoucherService,
  authConfig = config.auth,
  ipRateLimiter = voucherRedeemIpRateLimiter,
  macRateLimiter = voucherRedeemMacRateLimiter,
  lostCodeIpLimiter = deviceSwitchIpRateLimiter,
  lostCodeTargetLimiter = deviceSwitchTargetRateLimiter,
} = {}) {
  const router = Router();

  router.use(rejectCodeInQueryString);

  router.post(
    '/redeem',
    ipRateLimiter,
    macRateLimiter,
    validate({ body: redeemVoucherBodySchema }),
    asyncHandler(async (req, res) => {
      try {
        const result = await voucherService.redeemVoucher({
          ...req.body,
          requestIp: req.ip,
        });
        const mac = result.macAddress || req.body.mac || req.body.macAddress;
        if (mac && (result.sessionId || result.id || result.transactionId)) {
          setPortalAccessCookie(req, res, {
            macAddress: mac,
            sessionId: result.sessionId || result.id || null,
            transactionId: result.transactionId || null,
            authConfig,
          });
        }
        const statusCode = result.status === 'PROVISIONING' ? 202 : 200;
        res.status(statusCode).json({ data: result });
      } catch (error) {
        if (error?.statusCode === 429 && error?.details?.retryAfterSeconds) {
          res.setHeader('Retry-After', String(error.details.retryAfterSeconds));
        }
        throw error;
      }
    }),
  );

  // One-time reveal fallback for polling clients after payment completes; returns code at most ONCE.
  // Strictly gated by a valid signed wifi_portal_access cookie/token bound to the target MAC + transactionId.
  router.post(
    '/reveal',
    ipRateLimiter,
    validate({ body: revealVoucherBodySchema }),
    asyncHandler(async (req, res) => {
      const portalToken = extractPortalAccessToken(req);
      if (!portalToken) {
        throw new UnauthorizedError('A verified portal session is required to reveal this voucher code');
      }
      const verified = verifyPortalAccessToken(portalToken, {
        macAddress: req.body.macAddress,
        transactionId: req.body.transactionId,
        secret: authConfig?.jwtSecret || null,
      });
      if (!verified || verified.tid !== req.body.transactionId) {
        throw new ForbiddenError('Portal session does not match this transaction or device');
      }

      const result = await voucherService.claimOneTimePaymentCode(req.body);
      res.status(200).json({ data: result });
    }),
  );

  // "Lost your code?" Step 1: verify phone & send 6-digit SMS OTP
  router.post(
    '/lost-code/request',
    lostCodeIpLimiter,
    lostCodeTargetLimiter,
    validate({ body: lostCodeRequestBodySchema }),
    asyncHandler(async (req, res) => {
      const result = await voucherService.requestLostCodeReplacement({
        ...req.body,
        requestIp: req.ip,
      });
      res.status(200).json({ data: result });
    }),
  );

  // "Lost your code?" Step 2: verify SMS OTP, invalidate old code, return replacement ONCE
  router.post(
    '/lost-code/verify',
    lostCodeIpLimiter,
    lostCodeTargetLimiter,
    validate({ body: lostCodeVerifyBodySchema }),
    asyncHandler(async (req, res) => {
      try {
        const result = await voucherService.verifyLostCodeReplacement({
          ...req.body,
          requestIp: req.ip,
        });
        const mac = req.body.mac || req.body.macAddress;
        if (mac && result.sessionId) {
          setPortalAccessCookie(req, res, {
            macAddress: mac,
            sessionId: result.sessionId,
            authConfig,
          });
        }
        res.status(200).json({ data: result });
      } catch (error) {
        if (error?.statusCode === 429 && error?.details?.retryAfterSeconds) {
          res.setHeader('Retry-After', String(error.details.retryAfterSeconds));
        }
        throw error;
      }
    }),
  );

  return router;
}
