import { Worker } from 'bullmq';
import { config } from '../../config/index.js';
import { logger } from '../../lib/logger.js';
import { normalizeMacAddress } from '../../lib/normalizers.js';
import { prisma } from '../../lib/prisma.js';
import {
  invalidateDashboardCache,
  logRedisErrorThrottled,
  setSessionPresenceSnapshot,
} from '../../lib/redis.js';
import { routerManager, routerService } from '../../services/router.js';
import { realtimeEvents } from '../../sockets/index.js';
import { buildBullConnectionOptions, QUEUE_NAMES } from '../queues.js';

/**
 * Repeatable router presence sync processor ("router-sync").
 *
 * Polls active hotspot entries from the router driver and reconciles presence
 * onto Session rows (`lastSeenAt`, `isOnline`) plus a lightweight Redis presence
 * cache (`presence:sessions`), then notifies live admin dashboard clients via Socket.IO.
 *
 * Presence definition (exact):
 *   - Online now: ACTIVE session (not expired) AND seen in the router's active
 *     hotspot list within the last `onlineWindowSeconds` (default 90 seconds).
 *   - Paid but offline: ACTIVE session with time remaining whose device is NOT
 *     seen online within the last 90 seconds.
 */
export function createRouterSyncProcessor({
  prismaClient = prisma,
  router = routerService,
  manager = null,
  presenceStore = setSessionPresenceSnapshot,
  invalidateCache = invalidateDashboardCache,
  realtime = realtimeEvents,
  onlineWindowSeconds = config.dashboard?.onlinePresenceWindowSeconds ?? 90,
  log = logger,
} = {}) {
  const effectiveManager = manager || (router === routerService ? routerManager : null);

  return async function processRouterSyncJob() {
    const now = new Date();
    const staleCutoffMs = now.getTime() - onlineWindowSeconds * 1000;

    let routerActiveEntries = [];
    let routerReachable = true;

    if (effectiveManager?.listActiveRouterTargets) {
      const targets = await effectiveManager.listActiveRouterTargets();
      let reachableCount = 0;
      for (const target of targets) {
        try {
          const rows = (await target.router.listActiveSessions()) || [];
          routerActiveEntries.push(...rows);
          reachableCount += 1;
          if (target.routerId && prismaClient.router?.update) {
            await prismaClient.router
              .update({
                where: { id: target.routerId },
                data: { lastStatus: 'ONLINE', lastCheckedAt: now, lastError: null },
              })
              .catch(() => {});
          }
        } catch (error) {
          log.warn(
            { err: error.message, routerName: target.routerName, routerId: target.routerId },
            'router-sync failed to fetch active hotspot sessions',
          );
          if (target.routerId && prismaClient.router?.update) {
            await prismaClient.router
              .update({
                where: { id: target.routerId },
                data: {
                  lastStatus: 'OFFLINE',
                  lastCheckedAt: now,
                  lastError: String(error.message || 'Unreachable').slice(0, 300),
                },
              })
              .catch(() => {});
          }
        }
      }
      routerReachable = targets.length === 0 || reachableCount > 0;
    } else {
      try {
        routerActiveEntries = (await router.listActiveSessions()) || [];
      } catch (error) {
        routerReachable = false;
        log.warn({ err: error.message }, 'router-sync failed to fetch active hotspot sessions');
      }
    }

    const activeByUser = new Map();
    const activeByMac = new Map();
    for (const entry of routerActiveEntries) {
      if (entry?.user) {
        activeByUser.set(String(entry.user), entry);
      }
      const normMac = entry?.macAddress ? normalizeMacAddress(entry.macAddress) : null;
      if (normMac) {
        activeByMac.set(normMac, entry);
      }
    }

    const activeSessions = await prismaClient.session.findMany({
      where: {
        status: 'ACTIVE',
        OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
      },
      select: {
        id: true,
        routerUsername: true,
        macAddress: true,
        ipAddress: true,
        isOnline: true,
        lastSeenAt: true,
      },
    });

    let onlineCount = 0;
    let markedOnlineCount = 0;
    let markedOfflineCount = 0;
    const onlinePresenceList = [];

    for (const session of activeSessions) {
      const matched =
        (session.routerUsername && activeByUser.get(session.routerUsername)) ||
        (session.macAddress && activeByMac.get(session.macAddress)) ||
        null;

      if (matched) {
        onlineCount += 1;
        onlinePresenceList.push({
          sessionId: session.id,
          macAddress: session.macAddress,
          ipAddress: matched.address || session.ipAddress || null,
          routerUsername: session.routerUsername,
          lastSeenAt: now.toISOString(),
          uptime: matched.uptime ?? null,
          bytesIn: matched.bytesIn ?? 0,
          bytesOut: matched.bytesOut ?? 0,
        });

        await prismaClient.session.update({
          where: { id: session.id },
          data: {
            isOnline: true,
            lastSeenAt: now,
            ...(matched.address && matched.address !== session.ipAddress
              ? { ipAddress: matched.address }
              : {}),
          },
        });
        markedOnlineCount += 1;
      } else {
        const lastSeenMs = session.lastSeenAt ? new Date(session.lastSeenAt).getTime() : 0;
        const stillWithinWindow = Boolean(session.isOnline && lastSeenMs >= staleCutoffMs);
        if (stillWithinWindow) {
          onlineCount += 1;
          onlinePresenceList.push({
            sessionId: session.id,
            macAddress: session.macAddress,
            ipAddress: session.ipAddress || null,
            routerUsername: session.routerUsername,
            lastSeenAt: new Date(lastSeenMs).toISOString(),
          });
        } else if (session.isOnline) {
          await prismaClient.session.update({
            where: { id: session.id },
            data: { isOnline: false },
          });
          markedOfflineCount += 1;
        }
      }
    }

    // Best-effort lightweight presence cache in Redis (never fails sync if Redis is offline).
    if (typeof presenceStore === 'function') {
      await presenceStore(
        {
          updatedAt: now.toISOString(),
          routerReachable,
          onlineCount,
          sessions: onlinePresenceList,
        },
        Math.max(120, onlineWindowSeconds * 2),
      ).catch(() => {});
    }

    if (typeof invalidateCache === 'function') {
      await invalidateCache().catch(() => {});
    }

    if (realtime?.emitAdminUpdate) {
      realtime.emitAdminUpdate({
        reason: 'router-sync',
        onlineCount,
        paidOfflineCount: Math.max(0, activeSessions.length - onlineCount),
        routerReachable,
        checkedAt: now.toISOString(),
      });
    }

    const summary = {
      routerReachable,
      routerActiveCount: routerActiveEntries.length,
      activeSessionsCount: activeSessions.length,
      onlineCount,
      markedOnlineCount,
      markedOfflineCount,
    };

    log.debug(summary, 'router-sync presence sweep completed');
    return summary;
  };
}

export function startRouterSyncWorker({
  prismaClient = prisma,
  router = routerService,
  realtime = realtimeEvents,
  log = logger,
} = {}) {
  const processor = createRouterSyncProcessor({ prismaClient, router, realtime, log });

  const worker = new Worker(QUEUE_NAMES.ROUTER_SYNC, processor, {
    connection: buildBullConnectionOptions(),
    concurrency: 1,
  });

  worker.on('failed', (job, err) => {
    log.warn({ jobId: job?.id, err: err.message }, 'router-sync job failed');
  });

  worker.on('error', (err) => {
    logRedisErrorThrottled(err, 'router-sync worker Redis error', log);
  });

  return worker;
}
