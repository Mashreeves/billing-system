import { config } from '../config/index.js';
import { asyncHandler } from '../lib/errors.js';
import { checkDatabaseHealth } from '../lib/prisma.js';
import { checkRedisHealth } from '../lib/redis.js';

export function createHealthController({
  checkDatabase = checkDatabaseHealth,
  checkRedis = checkRedisHealth,
  cacheTtlMs,
} = {}) {
  // Default to a 2.5s in-memory readiness cache on real dependencies; disable automatically
  // when unit tests inject custom mock check functions unless cacheTtlMs is passed explicitly.
  const hasCustomChecks = checkDatabase !== checkDatabaseHealth || checkRedis !== checkRedisHealth;
  const resolvedCacheTtlMs =
    typeof cacheTtlMs === 'number' ? cacheTtlMs : hasCustomChecks ? 0 : config.healthCacheTtlMs;

  let cachedReadiness = null;
  let inFlightReadiness = null;

  async function evaluateReadiness() {
    const now = Date.now();
    if (resolvedCacheTtlMs > 0 && cachedReadiness && cachedReadiness.expiresAt > now) {
      return { ...cachedReadiness.result, cached: true };
    }

    if (inFlightReadiness) {
      return inFlightReadiness;
    }

    inFlightReadiness = (async () => {
      const [postgres, redis] = await Promise.all([checkDatabase(), checkRedis()]);
      const isHealthy = postgres.status === 'up' && redis.status === 'up';
      const result = { isHealthy, postgres, redis };

      if (resolvedCacheTtlMs > 0) {
        cachedReadiness = {
          result,
          expiresAt: Date.now() + resolvedCacheTtlMs,
        };
      }

      return { ...result, cached: false };
    })();

    try {
      return await inFlightReadiness;
    } finally {
      inFlightReadiness = null;
    }
  }

  // Zero-DB / zero-Redis liveness probe for load balancers and process supervisors.
  const getLiveness = (_req, res) => {
    res.status(200).json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Number(process.uptime().toFixed(1)),
      environment: config.nodeEnv,
      routerDriver: config.routerDriver,
    });
  };

  const getHealth = asyncHandler(async (_req, res) => {
    const { isHealthy, postgres, redis, cached } = await evaluateReadiness();

    res.status(isHealthy ? 200 : 503).json({
      status: isHealthy ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Number(process.uptime().toFixed(1)),
      environment: config.nodeEnv,
      routerDriver: config.routerDriver,
      cached,
      dependencies: {
        postgres,
        redis,
      },
    });
  });

  return { getHealth, getLiveness };
}
