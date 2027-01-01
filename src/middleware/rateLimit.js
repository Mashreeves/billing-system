import rateLimit, { MemoryStore } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { config } from '../config/index.js';
import { normalizeKenyanPhone, normalizeMacAddress } from '../lib/normalizers.js';
import { redis as defaultRedis } from '../lib/redis.js';

/**
 * Resilient rate-limit store backed by rate-limit-redis using the shared ioredis client.
 * - Whenever Redis is ready (all dev/staging/prod runs & cluster workers), counters live in Redis
 *   so limits persist across process restarts and horizontal replicas.
 * - If Redis is intentionally disconnected (isolated unit tests or brief outages), falls back
 *   transparently to an in-memory store without breaking requests or losing protection.
 */
export function createResilientRedisStore({
  prefix = 'rl:default:',
  redisClient = defaultRedis,
  forceRedis = false,
} = {}) {
  const memoryFallback = new MemoryStore();
  let redisStore = null;
  let windowMs = 60_000;

  function isRedisReady() {
    if (!redisClient || typeof redisClient.call !== 'function') return false;
    return forceRedis || redisClient.status === 'ready';
  }

  function getRedisStore() {
    if (!redisStore) {
      redisStore = new RedisStore({
        prefix,
        sendCommand: (...args) => redisClient.call(...args),
      });
      if (typeof redisStore.init === 'function') {
        redisStore.init({ windowMs });
      }
    }
    return redisStore;
  }

  return {
    localKeys: true,
    prefix,
    init(options) {
      windowMs = options?.windowMs || windowMs;
      if (typeof memoryFallback.init === 'function') {
        memoryFallback.init(options);
      }
      if (redisStore && typeof redisStore.init === 'function') {
        redisStore.init(options);
      }
    },
    async increment(key) {
      if (isRedisReady()) {
        try {
          return await getRedisStore().increment(key);
        } catch {
          // Fall back cleanly if Redis disconnects mid-request
        }
      }
      return memoryFallback.increment(key);
    },
    async decrement(key) {
      if (isRedisReady()) {
        try {
          return await getRedisStore().decrement(key);
        } catch {
          // ignore
        }
      }
      return memoryFallback.decrement(key);
    },
    async resetKey(key) {
      if (isRedisReady()) {
        try {
          await getRedisStore().resetKey(key);
        } catch {
          // ignore
        }
      }
      return memoryFallback.resetKey(key);
    },
    shutdown() {
      if (typeof memoryFallback.shutdown === 'function') {
        memoryFallback.shutdown();
      }
    },
  };
}

/**
 * Factory for tiered Redis-backed rate limiters (public portal, STK Push per-IP & per-phone,
 * voucher redemption, recovery, device-switch OTP, M-Pesa callbacks, and admin auth).
 */
export function createRateLimiter({
  windowMs,
  max,
  message,
  keyGenerator,
  prefix = 'rl:generic:',
  redisClient = defaultRedis,
  forceRedis = false,
}) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    passOnStoreError: true,
    store: createResilientRedisStore({ prefix, redisClient, forceRedis }),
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
  prefix: 'rl:public:',
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.maxRequests,
  message: 'Too many requests from this client, please try again shortly.',
});

// High-ceiling limiter for read-only catalog/config endpoints shared behind hotspot NAT gateways.
export const catalogReadRateLimiter = createRateLimiter({
  prefix: 'rl:catalog-read:',
  windowMs: config.rateLimit.catalogReadWindowMs,
  max: config.rateLimit.catalogReadMaxRequests,
  message: 'Too many catalog requests from this network, please try again shortly.',
});

// Independent per-IP limiter on POST /api/payments/stk-push (blocks single-IP flooding).
export const stkPushIpRateLimiter = createRateLimiter({
  prefix: 'rl:stk-ip:',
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
  prefix: 'rl:stk-phone:',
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
  prefix: 'rl:payment:',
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
  prefix: 'rl:auth:',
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
  prefix: 'rl:voucher-ip:',
  windowMs: config.rateLimit.voucherWindowMs,
  max: config.rateLimit.voucherMaxRequests,
  message: 'Too many voucher attempts from this network. Please try again later.',
  keyGenerator(req) {
    return `voucher-ip:${req.ip}`;
  },
});

export const voucherRedeemMacRateLimiter = createRateLimiter({
  prefix: 'rl:voucher-mac:',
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
  prefix: 'rl:recover-ip:',
  windowMs: config.rateLimit.recoveryWindowMs,
  max: config.rateLimit.recoveryMaxRequests,
  message: 'Too many recovery attempts from this network. Please wait a few minutes.',
  keyGenerator(req) {
    return `recover-ip:${req.ip}`;
  },
});

export const recoveryMacRateLimiter = createRateLimiter({
  prefix: 'rl:recover-mac:',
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
  prefix: 'rl:switch-ip:',
  windowMs: config.rateLimit.deviceSwitchWindowMs,
  max: config.rateLimit.deviceSwitchMaxRequests * 2,
  message: 'Too many device-switch attempts from this network. Please wait before trying again.',
  keyGenerator(req) {
    return `switch-ip:${req.ip}`;
  },
});

export const deviceSwitchTargetRateLimiter = createRateLimiter({
  prefix: 'rl:switch-target:',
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
  prefix: 'rl:mpesa-cb:',
  windowMs: config.rateLimit.callbackWindowMs,
  max: config.rateLimit.callbackMaxRequests,
  message: 'Too many callback requests from this IP.',
  keyGenerator(req) {
    return `mpesa-cb:${req.ip}`;
  },
});
