import { config } from '../config/index.js';
import { logger } from './logger.js';
import { prisma } from './prisma.js';
import { redis as defaultRedis } from './redis.js';
import { decryptEphemeralCode, encryptEphemeralCode } from './voucherCrypto.js';

const KEY_PREFIX = 'voucher:lock';
const REVEAL_PREFIX = 'voucher:onetime';
const ESCALATION_DECAY_SECONDS = 24 * 60 * 60;

/**
 * Redis-backed escalating lockout guard for voucher redemption & lost-code attempts.
 * Tracks failures independently across IP, MAC, and phone (when known):
 *   - After `maxFailures` (default 5) failures within `windowSeconds` (default 600s = 10 min):
 *     locks the scope for `baseLockoutSeconds` (default 900s = 15 min).
 *   - Each subsequent lockout escalation within 24h doubles the lockout duration
 *     (15m -> 30m -> 60m -> 120m ... capped at `maxLockoutSeconds` default 24h).
 *   - Persists VoucherSecurityEvent rows in PostgreSQL WITHOUT ever storing any code.
 *   - Falls back cleanly to an isolated in-memory store when Redis is disconnected (e.g. unit tests).
 */
export function createVoucherLockoutGuard({
  redisClient = defaultRedis,
  prismaClient = prisma,
  maxFailures = config.vouchers?.lockoutMaxFailures ?? 5,
  windowSeconds = config.vouchers?.lockoutWindowSeconds ?? 600,
  baseLockoutSeconds = config.vouchers?.lockoutBaseSeconds ?? 900,
  maxLockoutSeconds = config.vouchers?.lockoutMaxSeconds ?? 86_400,
  nowFn = () => Date.now(),
  log = logger,
} = {}) {
  // In-memory fallback used only when Redis is not ready (e.g. isolated Vitest runs).
  const memKv = new Map();

  function useRedis() {
    return Boolean(redisClient && redisClient.status === 'ready');
  }

  function memGet(key) {
    const entry = memKv.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt <= nowFn()) {
      memKv.delete(key);
      return null;
    }
    return entry.value;
  }

  function memSet(key, value, ttlSec) {
    memKv.set(key, {
      value: String(value),
      expiresAt: ttlSec > 0 ? nowFn() + ttlSec * 1000 : null,
    });
  }

  function memIncr(key, ttlSec) {
    const existing = memGet(key);
    const next = (existing ? Number.parseInt(existing, 10) || 0 : 0) + 1;
    const prevExpiry = memKv.get(key)?.expiresAt;
    memKv.set(key, {
      value: String(next),
      expiresAt: prevExpiry && prevExpiry > nowFn() ? prevExpiry : nowFn() + ttlSec * 1000,
    });
    return next;
  }

  function memDel(key) {
    memKv.delete(key);
  }

  async function kvGet(key) {
    if (useRedis()) {
      try {
        return await redisClient.get(key);
      } catch {
        // Fall through to memory store if transient Redis blip occurs
      }
    }
    return memGet(key);
  }

  async function kvSetEx(key, value, ttlSec) {
    const safeTtl = Math.max(1, Math.round(ttlSec));
    if (useRedis()) {
      try {
        await redisClient.set(key, String(value), 'EX', safeTtl);
        return;
      } catch {
        // Fall through to memory store
      }
    }
    memSet(key, value, safeTtl);
  }

  async function kvIncrWithWindow(key, ttlSec) {
    const safeTtl = Math.max(1, Math.round(ttlSec));
    if (useRedis()) {
      try {
        const count = await redisClient.incr(key);
        if (count === 1) {
          await redisClient.expire(key, safeTtl);
        }
        return count;
      } catch {
        // Fall through to memory store
      }
    }
    return memIncr(key, safeTtl);
  }

  async function kvDel(key) {
    if (useRedis()) {
      try {
        await redisClient.del(key);
      } catch {
        // ignore
      }
    }
    memDel(key);
  }

  function buildScopes({ ipAddress = null, macAddress = null, phone = null } = {}) {
    const scopes = [];
    if (ipAddress && String(ipAddress).trim()) {
      scopes.push({ scope: 'ip', id: String(ipAddress).trim() });
    }
    if (macAddress && String(macAddress).trim()) {
      scopes.push({ scope: 'mac', id: String(macAddress).trim().toUpperCase() });
    }
    if (phone && String(phone).trim()) {
      scopes.push({ scope: 'phone', id: String(phone).trim() });
    }
    return scopes;
  }

  async function recordSecurityEvent({
    eventType,
    scope = null,
    ipAddress = null,
    macAddress = null,
    phone = null,
    failureCount = 0,
    lockoutSeconds = 0,
    lockoutLevel = 0,
    reason = null,
  }) {
    if (!prismaClient?.voucherSecurityEvent?.create) return null;
    try {
      return await prismaClient.voucherSecurityEvent.create({
        data: {
          eventType,
          scope,
          ipAddress,
          macAddress,
          phone,
          failureCount,
          lockoutSeconds,
          lockoutLevel,
          reason: reason ? String(reason).slice(0, 120) : null,
        },
      });
    } catch (error) {
      log.warn({ err: error.message, eventType }, 'Failed to persist VoucherSecurityEvent');
      return null;
    }
  }

  /**
   * Check whether any active scope (IP, MAC, or phone) is currently locked out.
   */
  async function checkLockout({ ipAddress = null, macAddress = null, phone = null } = {}) {
    const scopes = buildScopes({ ipAddress, macAddress, phone });
    const now = nowFn();
    let blocking = null;

    for (const s of scopes) {
      const untilRaw = await kvGet(`${KEY_PREFIX}:until:${s.scope}:${s.id}`);
      if (!untilRaw) continue;
      const untilMs = Number.parseInt(untilRaw, 10);
      if (Number.isFinite(untilMs) && untilMs > now) {
        const retryAfterSeconds = Math.max(1, Math.ceil((untilMs - now) / 1000));
        const levelRaw = await kvGet(`${KEY_PREFIX}:level:${s.scope}:${s.id}`);
        const lockoutLevel = levelRaw ? Number.parseInt(levelRaw, 10) || 1 : 1;
        if (!blocking || retryAfterSeconds > blocking.retryAfterSeconds) {
          blocking = {
            locked: true,
            scope: s.scope,
            retryAfterSeconds,
            lockoutLevel,
          };
        }
      }
    }

    if (blocking) {
      await recordSecurityEvent({
        eventType: 'LOCKOUT_BLOCKED',
        scope: blocking.scope,
        ipAddress,
        macAddress,
        phone,
        lockoutSeconds: blocking.retryAfterSeconds,
        lockoutLevel: blocking.lockoutLevel,
        reason: 'active_lockout',
      });
      return blocking;
    }

    return { locked: false, scope: null, retryAfterSeconds: 0, lockoutLevel: 0 };
  }

  /**
   * Record a failed redemption attempt across all known scopes (IP, MAC, phone).
   * Escalates lockout exponentially (base * 2^(level-1)) when failures reach threshold.
   */
  async function recordFailure({
    ipAddress = null,
    macAddress = null,
    phone = null,
    reason = 'invalid_code',
  } = {}) {
    const scopes = buildScopes({ ipAddress, macAddress, phone });
    const now = nowFn();
    let triggeredLockout = null;
    let highestCount = 0;

    for (const s of scopes) {
      const failKey = `${KEY_PREFIX}:fail:${s.scope}:${s.id}`;
      const untilKey = `${KEY_PREFIX}:until:${s.scope}:${s.id}`;
      const levelKey = `${KEY_PREFIX}:level:${s.scope}:${s.id}`;

      const count = await kvIncrWithWindow(failKey, windowSeconds);
      if (count > highestCount) highestCount = count;

      if (count >= maxFailures) {
        const prevLevelRaw = await kvGet(levelKey);
        const nextLevel = (prevLevelRaw ? Number.parseInt(prevLevelRaw, 10) || 0 : 0) + 1;
        const lockoutSec = Math.min(
          maxLockoutSeconds,
          Math.round(baseLockoutSeconds * Math.pow(2, nextLevel - 1)),
        );
        const untilMs = now + lockoutSec * 1000;

        await kvSetEx(levelKey, nextLevel, Math.max(ESCALATION_DECAY_SECONDS, lockoutSec * 2));
        await kvSetEx(untilKey, untilMs, lockoutSec);
        await kvDel(failKey);

        await recordSecurityEvent({
          eventType: 'LOCKOUT_TRIGGERED',
          scope: s.scope,
          ipAddress,
          macAddress,
          phone,
          failureCount: count,
          lockoutSeconds: lockoutSec,
          lockoutLevel: nextLevel,
          reason,
        });

        log.warn(
          {
            scope: s.scope,
            ipAddress,
            macAddress,
            failureCount: count,
            lockoutSeconds: lockoutSec,
            lockoutLevel: nextLevel,
          },
          'Voucher brute-force lockout triggered',
        );

        if (!triggeredLockout || lockoutSec > triggeredLockout.retryAfterSeconds) {
          triggeredLockout = {
            locked: true,
            scope: s.scope,
            retryAfterSeconds: lockoutSec,
            lockoutLevel: nextLevel,
          };
        }
      }
    }

    if (!triggeredLockout) {
      await recordSecurityEvent({
        eventType: 'REDEMPTION_FAILED',
        scope: scopes[0]?.scope || null,
        ipAddress,
        macAddress,
        phone,
        failureCount: highestCount,
        reason,
      });
    }

    return triggeredLockout || { locked: false, failureCount: highestCount, retryAfterSeconds: 0, lockoutLevel: 0 };
  }

  /**
   * Clear active failure window counters after a successful redemption.
   */
  async function clearFailures({ ipAddress = null, macAddress = null, phone = null } = {}) {
    const scopes = buildScopes({ ipAddress, macAddress, phone });
    for (const s of scopes) {
      await kvDel(`${KEY_PREFIX}:fail:${s.scope}:${s.id}`);
    }
  }

  /**
   * Ephemeral one-time encrypted reveal buffer (consumed ONCE via GETDEL).
   */
  async function storeOneTimeReveal(transactionId, { plainCode, macAddress }, ttlSeconds = config.vouchers?.revealTtlSeconds ?? 600) {
    if (!transactionId || !plainCode) return false;
    const key = `${REVEAL_PREFIX}:${transactionId}`;
    const payload = JSON.stringify({
      c: encryptEphemeralCode(plainCode),
      m: macAddress ? String(macAddress).toUpperCase() : '',
    });
    await kvSetEx(key, payload, ttlSeconds);
    return true;
  }

  async function consumeOneTimeReveal(transactionId, macAddress) {
    if (!transactionId) return null;
    const key = `${REVEAL_PREFIX}:${transactionId}`;
    const raw = await kvGet(key);
    if (!raw) return null;

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await kvDel(key);
      return null;
    }

    const reqMac = macAddress ? String(macAddress).toUpperCase() : '';
    if (parsed.m && reqMac && parsed.m !== reqMac) {
      return null;
    }

    // Atomic single-consume: delete immediately so the plain code can NEVER be returned again.
    if (useRedis() && typeof redisClient.getdel === 'function') {
      try {
        const atomicRaw = await redisClient.getdel(key);
        if (!atomicRaw) return null;
        const atomicParsed = JSON.parse(atomicRaw);
        return decryptEphemeralCode(atomicParsed.c);
      } catch {
        // Fallback for Redis 5.x (which predates GETDEL in Redis 6.2): delete via DEL
        const deleted = await redisClient.del(key).catch(() => 0);
        if (!deleted) return null;
        return decryptEphemeralCode(parsed.c);
      }
    }

    if (useRedis()) {
      const deleted = await redisClient.del(key).catch(() => 0);
      if (!deleted) return null;
      return decryptEphemeralCode(parsed.c);
    }

    // In-memory single-consume
    if (!memKv.delete(key)) return null;
    return decryptEphemeralCode(parsed.c);
  }

  return {
    checkLockout,
    recordFailure,
    clearFailures,
    recordSecurityEvent,
    storeOneTimeReveal,
    consumeOneTimeReveal,
  };
}

export const voucherLockoutGuard = createVoucherLockoutGuard();
export default voucherLockoutGuard;
