import http from 'node:http';
import { createApp } from './app.js';
import { config } from './config/index.js';
import { startWorkers, stopWorkers } from './jobs/index.js';
import { logger } from './lib/logger.js';
import { checkDatabaseHealth, disconnectPrisma } from './lib/prisma.js';
import { checkRedisHealth, disconnectRedis } from './lib/redis.js';
import { billingService } from './services/billing.service.js';
import { routerManager } from './services/router.js';
import { sessionService } from './services/session.service.js';
import { closeSocketServer, initSocketServer } from './sockets/index.js';

const app = createApp();
const server = http.createServer(app);

let isShuttingDown = false;

async function verifyStartupDependencies() {
  const [db, redisStatus] = await Promise.all([checkDatabaseHealth(), checkRedisHealth()]);

  if (db.status !== 'up') {
    console.error(
      `[Startup Error] PostgreSQL is unreachable (${db.error || 'connection failed'}).\n` +
        `Fix: Confirm the "postgresql-x64-16" service is Running and check DATABASE_URL in .env.`,
    );
    await Promise.allSettled([disconnectPrisma(), disconnectRedis()]);
    process.exit(1);
  }

  if (redisStatus.status !== 'up') {
    console.error(
      `[Startup Error] Redis is unreachable (${redisStatus.error || 'connection failed'}).\n` +
        `Fix: Start Redis (run .\\scripts\\start-redis.ps1) or verify REDIS_URL in .env.`,
    );
    await Promise.allSettled([disconnectPrisma(), disconnectRedis()]);
    process.exit(1);
  }
}

async function shutdown(signal, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info({ signal }, 'Shutdown signal received, closing server and workers');

  const forceExitTimer = setTimeout(() => {
    logger.fatal('Graceful shutdown timed out after 10s; forcing exit');
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  try {
    await closeSocketServer();
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
    await Promise.allSettled([
      stopWorkers(),
      routerManager.closeAll(),
      disconnectPrisma(),
      disconnectRedis(),
    ]);
    clearTimeout(forceExitTimer);
    logger.info('Clean shutdown completed');
    process.exit(exitCode);
  } catch (error) {
    logger.error({ err: error }, 'Error during graceful shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'Unhandled promise rejection');
  shutdown('unhandledRejection', 1);
});

process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'Uncaught exception');
  shutdown('uncaughtException', 1);
});

async function start() {
  await verifyStartupDependencies();

  initSocketServer(server);
  startWorkers({ billingService, sessionService });

  const onListening = () => {
    const addr = server.address();
    logger.info(
      {
        host: typeof addr === 'object' && addr ? addr.address : config.host,
        port: config.port,
        env: config.nodeEnv,
        mpesaEnv: config.mpesa.env,
        routerDriver: config.routerDriver,
        workersEnabled: config.enableWorkers,
      },
      'WiFi billing API server listening',
    );

    if (config.nodeEnv === 'development') {
      const baseUrl = `http://localhost:${config.port}`;
      console.log(
        `\nLocal URLs:\n` +
          `  Portal:  ${baseUrl}\n` +
          `  Admin:   ${baseUrl}/admin\n` +
          `  Health:  ${baseUrl}/health\n`,
      );
    }
  };

  // Omitting host for wildcard binds ("0.0.0.0" / "::") lets Node bind dual-stack on
  // Windows so localhost works over both IPv4 (127.0.0.1) and IPv6 ([::1]).
  if (!config.host || config.host === '0.0.0.0' || config.host === '::') {
    server.listen(config.port, onListening);
  } else {
    server.listen(config.port, config.host, onListening);
  }
}

start().catch((error) => {
  logger.fatal({ err: error }, 'Failed to start WiFi billing server');
  process.exit(1);
});
