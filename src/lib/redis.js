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

export default redis;
