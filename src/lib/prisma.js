import { PrismaClient } from '@prisma/client';
import { config } from '../config/index.js';

const HEALTH_TIMEOUT_MS = 3000;

// Single shared PrismaClient avoids exhausting PostgreSQL connection limits.
export const prisma = new PrismaClient({
  log: config.isDev ? ['warn', 'error'] : ['error'],
});

function withTimeout(promise, ms, message) {
  // Suppress unhandledRejection if the underlying query rejects after the timeout wins the race.
  promise.catch(() => {});

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function checkDatabaseHealth() {
  const startedAt = performance.now();
  try {
    await withTimeout(prisma.$queryRaw`SELECT 1`, HEALTH_TIMEOUT_MS, 'Database health check timed out');
    return {
      status: 'up',
      latencyMs: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    return {
      status: 'down',
      latencyMs: Math.round(performance.now() - startedAt),
      error: config.isProd ? 'Database unreachable' : error.message,
    };
  }
}

export async function disconnectPrisma() {
  await prisma.$disconnect();
}

export default prisma;
