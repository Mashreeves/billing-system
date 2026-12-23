import rateLimit from 'express-rate-limit';
import { config } from '../config/index.js';
import { normalizeKenyanPhone, normalizeMacAddress } from '../lib/normalizers.js';

/**
 * Factory for tiered rate limiters (public portal, STK Push per-IP & per-phone, admin auth).
 * When scaling horizontally beyond one Node instance, attach a Redis store here.
 */
export function createRateLimiter({ windowMs, max, message, keyGenerator }) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    ...(keyGenerator ? { keyGenerator } : {}),
    handler(req, res) {
      res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: message || 'Too many requests, please try again shortly.',
          requestId: req.id,
        },
      });
    },
  });
}

export const publicRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.maxRequests,
  message: 'Too many requests from this client, please try again shortly.',
});

// Independent per-IP limiter on POST /api/payments/stk-push (blocks single-IP flooding).
export const stkPushIpRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.paymentIpWindowMs,
  max: config.rateLimit.paymentIpMaxRequests,
  message: 'Too many payment requests from this IP. Please wait a minute before trying again.',
  keyGenerator(req) {
    return `stk-ip:${req.ip}`;
  },
});

// Independent per-phone limiter on POST /api/payments/stk-push (blocks STK prompt bombing
// against a handset even when requests rotate across multiple IPs).
export const stkPushPhoneRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.paymentPhoneWindowMs,
  max: config.rateLimit.paymentPhoneMaxRequests,
  message: 'Too many payment attempts for this phone number. Please wait a minute before trying again.',
  keyGenerator(req) {
    const normalizedPhone = normalizeKenyanPhone(req.body?.phone);
    return normalizedPhone ? `stk-phone:${normalizedPhone}` : `stk-phone-ip:${req.ip}`;
  },
});

// Strict limiter for session reconnect to prevent brute-forcing M-Pesa receipt codes.
export const paymentRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.paymentPhoneWindowMs,
  max: config.rateLimit.paymentPhoneMaxRequests,
  message: 'Too many attempts. Please wait a minute before trying again.',
  keyGenerator(req) {
    const mac = normalizeMacAddress(req.body?.mac || req.body?.macAddress);
    const phone = normalizeKenyanPhone(req.body?.phone);
    const identity = mac || phone || 'anon';
    return `${req.ip}:${identity}`;
  },
});

// Strict limiter on admin login to throttle password brute-forcing per IP + email.
export const authRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.authWindowMs,
  max: config.rateLimit.authMaxRequests,
  message: 'Too many login attempts. Please wait before trying again.',
  keyGenerator(req) {
    const email =
      typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : 'anon';
    return `${req.ip}:${email}`;
  },
});

// Strict dual rate limiters on POST /api/vouchers/redeem to prevent voucher brute-forcing.
export const voucherRedeemIpRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.voucherWindowMs,
  max: config.rateLimit.voucherMaxRequests,
  message: 'Too many voucher attempts from this network. Please try again later.',
  keyGenerator(req) {
    return `voucher-ip:${req.ip}`;
  },
});

export const voucherRedeemMacRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.voucherWindowMs,
  max: config.rateLimit.voucherMaxRequests,
  message: 'Too many voucher attempts from this device. Please try again later.',
  keyGenerator(req) {
    const mac = normalizeMacAddress(req.body?.mac || req.body?.macAddress);
    return mac ? `voucher-mac:${mac}` : `voucher-mac-ip:${req.ip}`;
  },
});

// Strict rate limiters for "I already paid" recovery lookups (per-IP & per-MAC).
export const recoveryIpRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.recoveryWindowMs,
  max: config.rateLimit.recoveryMaxRequests,
  message: 'Too many recovery attempts from this network. Please wait a few minutes.',
  keyGenerator(req) {
    return `recover-ip:${req.ip}`;
  },
});

export const recoveryMacRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.recoveryWindowMs,
  max: config.rateLimit.recoveryMaxRequests,
  message: 'Too many recovery attempts from this device. Please wait a few minutes.',
  keyGenerator(req) {
    const mac = normalizeMacAddress(req.body?.mac || req.body?.macAddress);
    return mac ? `recover-mac:${mac}` : `recover-mac-ip:${req.ip}`;
  },
});

// Strict rate limiters for SMS OTP device-switch requests and verifications.
export const deviceSwitchIpRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.deviceSwitchWindowMs,
  max: config.rateLimit.deviceSwitchMaxRequests * 2,
  message: 'Too many device-switch attempts from this network. Please wait before trying again.',
  keyGenerator(req) {
    return `switch-ip:${req.ip}`;
  },
});

export const deviceSwitchTargetRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.deviceSwitchWindowMs,
  max: config.rateLimit.deviceSwitchMaxRequests,
  message: 'Too many verification attempts. Please wait before requesting or trying another code.',
  keyGenerator(req) {
    const phone = normalizeKenyanPhone(req.body?.phone);
    const challengeId = typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim() : '';
    const mac = normalizeMacAddress(req.body?.mac || req.body?.macAddress || req.body?.newMacAddress);
    return `switch-target:${phone || challengeId || mac || req.ip}`;
  },
});

// High-ceiling flood limiter for M-Pesa callback endpoints (blocks brute-force secret probing
// without throttling legitimate Safaricom webhook bursts).
export const mpesaCallbackRateLimiter = createRateLimiter({
  windowMs: config.rateLimit.callbackWindowMs,
  max: config.rateLimit.callbackMaxRequests,
  message: 'Too many callback requests from this IP.',
  keyGenerator(req) {
    return `mpesa-cb:${req.ip}`;
  },
});
