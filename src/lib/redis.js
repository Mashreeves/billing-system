import Redis from 'ioredis';
import { config } from '../config/index.js';
import { logger } from './logger.js';

const HEALTH_TIMEOUT_MS = 2000;
const REDIS_ERROR_THROTTLE_MS = 30_000;

let lastRedisErrorLogMs = 0;

/**
 * Throttles repeated Redis connection error logs across ioredis and all BullMQ
 * workers to at most once every 30 seconds so temporary outages do not flood logs.
 */
export function logRedisErrorThrottled(error, context = 'Redis connection error', log = logger) {
  const now = Date.now();
  if (now - lastRedisErrorLogMs < REDIS_ERROR_THROTTLE_MS) {
    return;
  }
  lastRedisErrorLogMs = now;
  log.warn({ message: error?.message || String(error), code: error?.code }, context);
}

// App-level Redis client used for health checks and lightweight caching.
// Fails fast (maxRetriesPerRequest: 1) so /health never stalls when Redis is down.
export const redis = new Redis(config.redisUrl, {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  connectTimeout: HEALTH_TIMEOUT_MS,
  enableOfflineQueue: false,
  retryStrategy(times) {
    return Math.min(times * 250, 5000);
  },
});

redis.on('error', (error) => {
  logRedisErrorThrottled(error, 'Redis connection error');
});

function withTimeout(promise, ms, message) {
  // Suppress unhandledRejection if Redis rejects after the timeout wins the race.
  promise.catch(() => {});

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function checkRedisHealth() {
  const startedAt = performance.now();
  try {
    if (redis.status === 'wait') {
      await withTimeout(redis.connect(), HEALTH_TIMEOUT_MS, 'Redis connection timed out');
    }
    const pong = await withTimeout(redis.ping(), HEALTH_TIMEOUT_MS, 'Redis PING timed out');
    if (pong !== 'PONG') {
      throw new Error(`Unexpected Redis PING response: ${pong}`);
    }
    return {
      status: 'up',
      latencyMs: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    return {
      status: 'down',
      latencyMs: Math.round(performance.now() - startedAt),
      error: config.isProd ? 'Redis unreachable' : error.message,
    };
  }
}

export async function disconnectRedis() {
  if (redis.status === 'wait' || redis.status === 'end') {
    return;
  }
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}

const DASHBOARD_CACHE_KEY_PREFIX = 'admin:dashboard:';
const PRESENCE_SNAPSHOT_KEY = 'presence:sessions';

/**
 * Best-effort JSON cache read used for short-lived (5-10s) dashboard aggregates.
 * Never throws or blocks if Redis is disconnected (e.g. in unit tests).
 */
export async function cacheGetJson(key) {
  if (redis.status !== 'ready') return null;
  try {
    const raw = await redis.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function cacheSetJson(key, value, ttlSeconds = 8) {
  if (redis.status !== 'ready' || !ttlSeconds || ttlSeconds <= 0) return false;
  try {
    await redis.set(key, JSON.stringify(value), 'EX', Math.max(1, Math.round(ttlSeconds)));
    return true;
  } catch {
    return false;
  }
}

export async function invalidateDashboardCache() {
  if (redis.status !== 'ready') return 0;
  try {
    let cursor = '0';
    let deleted = 0;
    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        'MATCH',
        `${DASHBOARD_CACHE_KEY_PREFIX}*`,
        'COUNT',
        100,
      );
      cursor = nextCursor;
      if (Array.isArray(keys) && keys.length > 0) {
        deleted += await redis.del(...keys);
      }
    } while (cursor !== '0');
    return deleted;
  } catch {
    return 0;
  }
}

export async function setSessionPresenceSnapshot(snapshot, ttlSeconds = 180) {
  return cacheSetJson(PRESENCE_SNAPSHOT_KEY, snapshot, ttlSeconds);
}

export async function getSessionPresenceSnapshot() {
  return cacheGetJson(PRESENCE_SNAPSHOT_KEY);
}

/**
 * Evict a single disconnected/expired session from the Redis presence snapshot
 * immediately so /api/admin/online never displays a stale revoked user between syncs.
 */
export async function removeSessionFromPresenceSnapshot(sessionId) {
  if (!sessionId || redis.status !== 'ready') return false;
  try {
    const snap = await getSessionPresenceSnapshot();
    if (!snap || !Array.isArray(snap.sessions)) return false;
    const filtered = snap.sessions.filter((s) => s && s.sessionId !== sessionId);
    if (filtered.length === snap.sessions.length) return false;
    const ttl = await redis.ttl(PRESENCE_SNAPSHOT_KEY).catch(() => 180);
    return await setSessionPresenceSnapshot(
      {
        ...snap,
        onlineCount: filtered.length,
        sessions: filtered,
      },
      ttl > 5 ? ttl : 180,
    );
  } catch {
    return false;
  }
}

export default redis;
