import crypto from 'node:crypto';
import { config } from '../config/index.js';
import { decryptSecret } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { createMikrotikRouter } from './drivers/mikrotik.router.js';
import { createMockRouter } from './drivers/mock.router.js';
import { createRadiusRouter } from './drivers/radius.router.js';

/**
 * Router service factory selected by ROUTER_DRIVER ("mock" | "mikrotik" | "radius").
 * Keeps all business logic decoupled from vendor-specific router/NAS protocols.
 */
export function createRouterService({
  driver = config.routerDriver,
  routerConfig = config.router,
  radiusConfig = config.radius,
  prismaClient = prisma,
  log = logger,
} = {}) {
  if (driver === 'mock') {
    return createMockRouter({ log });
  }

  if (driver === 'mikrotik') {
    return createMikrotikRouter({ routerConfig, log });
  }

  if (driver === 'radius') {
    return createRadiusRouter({ prismaClient, radiusConfig, log });
  }

  throw new Error(
    `Unsupported ROUTER_DRIVER: "${driver}". Expected "mock", "mikrotik", or "radius".`,
  );
}

export const routerService = createRouterService();

function buildRouterFingerprint(record) {
  const passwordDigest = record.password
    ? crypto.createHash('sha256').update(String(record.password)).digest('hex').slice(0, 16)
    : 'none';
  const radiusSecretDigest = record.radiusSecret
    ? crypto.createHash('sha256').update(String(record.radiusSecret)).digest('hex').slice(0, 16)
    : 'none';
  return [
    record.id,
    record.driver,
    record.host,
    record.port,
    record.username || '',
    passwordDigest,
    radiusSecretDigest,
    record.nasIdentifier || '',
    record.useTls ? 'tls' : 'plain',
    record.hotspotServer || 'all',
  ].join('|');
}

/**
 * Multi-router driver registry backed by PostgreSQL Router records with AES-256-GCM
 * encrypted credentials. Supports mixed fleets (mock, mikrotik API, and FreeRADIUS + CoA)
 * and falls back transparently to the default configured driver when no routerId is bound.
 */
export function createRouterManager({
  prismaClient = prisma,
  defaultRouter = routerService,
  routerDefaults = config.router,
  radiusDefaults = config.radius,
  encryptionKey = config.security?.encryptionKey || (config.isProd ? '' : config.auth?.jwtSecret),
  createMikrotik = createMikrotikRouter,
  createMock = createMockRouter,
  createRadius = createRadiusRouter,
  log = logger,
} = {}) {
  const cache = new Map(); // routerId -> { fingerprint, driver }

  function getRouterForRecord(record) {
    if (!record) return defaultRouter;

    if (record.driver === 'mock') {
      if (defaultRouter?.driverName === 'mock') {
        return defaultRouter;
      }
      const fp = buildRouterFingerprint(record);
      const cached = cache.get(record.id);
      if (cached && cached.fingerprint === fp) {
        return cached.driver;
      }
      const instance = createMock({ log });
      cache.set(record.id, { fingerprint: fp, driver: instance });
      return instance;
    }

    const fp = buildRouterFingerprint(record);
    const cached = cache.get(record.id);
    if (cached && cached.fingerprint === fp) {
      return cached.driver;
    }

    if (cached?.driver?.close) {
      cached.driver.close().catch(() => {});
    }

    if (record.driver === 'radius') {
      const plainRadiusSecret = record.radiusSecret
        ? decryptSecret(record.radiusSecret, encryptionKey)
        : radiusDefaults?.defaultSecret || '';
      const coaPort =
        record.port && record.port !== 8728 && record.port !== 8729
          ? Number(record.port)
          : radiusDefaults?.coaPort || 3799;

      const instance = createRadius({
        prismaClient,
        radiusConfig: radiusDefaults,
        nasIp: record.host,
        coaPort,
        radiusSecret: plainRadiusSecret,
        nasIdentifier: record.nasIdentifier || record.name,
        log,
      });
      cache.set(record.id, { fingerprint: fp, driver: instance });
      return instance;
    }

    const plainPassword = record.password
      ? decryptSecret(record.password, encryptionKey)
      : '';

    const instance = createMikrotik({
      routerConfig: {
        driver: 'mikrotik',
        host: record.host,
        port: Number(record.port) || (record.useTls ? 8729 : 8728),
        user: record.username || '',
        password: plainPassword,
        tls: Boolean(record.useTls),
        tlsRejectUnauthorized:
          routerDefaults?.tlsRejectUnauthorized ?? Boolean(config.isProd),
        tlsCa: routerDefaults?.tlsCa || '',
        tlsCaPath: routerDefaults?.tlsCaPath || '',
        timeoutSeconds: routerDefaults?.timeoutSeconds ?? 10,
        reuseConnections: routerDefaults?.reuseConnections ?? true,
        maxRetries: routerDefaults?.maxRetries ?? 2,
        retryDelayMs: routerDefaults?.retryDelayMs ?? 500,
        poolIdleMs: routerDefaults?.poolIdleMs ?? 60_000,
        hotspotServer: record.hotspotServer || 'all',
        dropTrackedConnections: routerDefaults?.dropTrackedConnections ?? true,
      },
      log,
    });

    cache.set(record.id, { fingerprint: fp, driver: instance });
    return instance;
  }

  async function getRouterById(routerId) {
    if (!routerId || !prismaClient?.router?.findUnique) {
      return defaultRouter;
    }
    const record = await prismaClient.router.findUnique({ where: { id: routerId } });
    if (!record || !record.isActive) {
      return defaultRouter;
    }
    return getRouterForRecord(record);
  }

  async function listActiveRouterTargets() {
    if (!prismaClient?.router?.findMany) {
      return [
        {
          routerId: null,
          routerName: defaultRouter?.driverName === 'mock' ? 'Local Mock Router' : 'Default Router',
          driverName: defaultRouter?.driverName || config.routerDriver,
          router: defaultRouter,
        },
      ];
    }

    const activeRecords = await prismaClient.router.findMany({
      where: { isActive: true },
      orderBy: { createdAt: 'asc' },
    });

    if (activeRecords.length === 0) {
      return [
        {
          routerId: null,
          routerName: defaultRouter?.driverName === 'mock' ? 'Local Mock Router' : 'Default Router',
          driverName: defaultRouter?.driverName || config.routerDriver,
          router: defaultRouter,
        },
      ];
    }

    return activeRecords.map((record) => ({
      routerId: record.id,
      routerName: record.name,
      driverName: record.driver,
      router: getRouterForRecord(record),
    }));
  }

  async function closeAll() {
    const closers = [];
    for (const entry of cache.values()) {
      if (entry?.driver?.close) {
        closers.push(entry.driver.close());
      }
    }
    cache.clear();
    if (defaultRouter?.close) {
      closers.push(defaultRouter.close());
    }
    await Promise.allSettled(closers);
  }

  return {
    getDefaultRouter: () => defaultRouter,
    getRouterForRecord,
    getRouterById,
    listActiveRouterTargets,
    closeAll,
  };
}

export const routerManager = createRouterManager();
export default routerService;
