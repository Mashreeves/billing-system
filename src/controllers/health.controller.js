import { config } from '../config/index.js';
import { asyncHandler } from '../lib/errors.js';
import { checkDatabaseHealth } from '../lib/prisma.js';
import { checkRedisHealth } from '../lib/redis.js';

export function createHealthController({
  checkDatabase = checkDatabaseHealth,
  checkRedis = checkRedisHealth,
} = {}) {
  const getHealth = asyncHandler(async (_req, res) => {
    const [postgres, redis] = await Promise.all([checkDatabase(), checkRedis()]);
    const isHealthy = postgres.status === 'up' && redis.status === 'up';

    res.status(isHealthy ? 200 : 503).json({
      status: isHealthy ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Number(process.uptime().toFixed(1)),
      environment: config.nodeEnv,
      routerDriver: config.routerDriver,
      dependencies: {
        postgres,
        redis,
      },
    });
  });

  return { getHealth };
}
