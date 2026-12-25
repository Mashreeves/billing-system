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
import {
  createSessionService,
  sessionService as defaultSessionService,
} from '../../services/session.service.js';
import { realtimeEvents } from '../../sockets/index.js';
import { buildBullConnectionOptions, QUEUE_NAMES } from '../queues.js';

function isManagedBillingUsername(username, comment = '') {
  const name = String(username || '');
  const note = String(comment || '');
  return name.startsWith('wf_') || name.startsWith('wv_') || note.startsWith('session:');
}

/**
 * Repeatable router presence sync & orphan sweep processor ("router-sync").
 *
 * 1. Polls active hotspot entries from every active router driver and reconciles
 *    presence onto Session rows (`lastSeenAt`, `isOnline`) plus a lightweight Redis
 *    presence cache (`presence:sessions`).
 * 2. Safety net (Stage C): automatically expires ACTIVE sessions whose time has
 *    elapsed past `EXPIRY_GRACE_SECONDS` OR whose router byte usage reached their
 *    package `dataLimitMb`, disconnecting active sessions + tracked connections.
 * 3. Safety net (Stage C): sweeps any billing-managed router user (`wf_*` / `wv_*`
 *    or `comment` starting with `session:`) that no longer has an ACTIVE session
 *    in PostgreSQL (strictly idempotent; never touches static/operator users).
 */
export function createRouterSyncProcessor({
  prismaClient = prisma,
  router = routerService,
  manager = null,
  sessions = null,
  presenceStore = setSessionPresenceSnapshot,
  invalidateCache = invalidateDashboardCache,
  realtime = realtimeEvents,
  onlineWindowSeconds = config.dashboard?.onlinePresenceWindowSeconds ?? 90,
  expiryConfig = config.expiry,
  nowFn = () => new Date(),
  log = logger,
} = {}) {
  const effectiveManager = manager || (router === routerService ? routerManager : null);
  const resolvedSessions =
    sessions ||
    (prismaClient === prisma && router === routerService && !manager
      ? defaultSessionService
      : createSessionService({
          prismaClient,
          router,
          manager: effectiveManager,
          realtime,
          invalidateCache,
          expiryConfig,
          log,
        }));
  const graceMs = Math.max(0, Number(expiryConfig?.graceSeconds ?? config.expiry?.graceSeconds ?? 0)) * 1000;

  return async function processRouterSyncJob() {
    const now = nowFn();
    const staleCutoffMs = now.getTime() - onlineWindowSeconds * 1000;

    let routerActiveEntries = [];
    const targetSnapshots = [];
    let routerReachable = true;

    if (effectiveManager?.listActiveRouterTargets) {
      const targets = await effectiveManager.listActiveRouterTargets();
      let reachableCount = 0;
      for (const target of targets) {
        try {
          const rows = (await target.router.listActiveSessions()) || [];
          const users =
            typeof target.router.listHotspotUsers === 'function'
              ? (await target.router.listHotspotUsers().catch(() => [])) || []
              : [];
          routerActiveEntries.push(...rows);
          targetSnapshots.push({ target, activeRows: rows, users });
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
        const users =
          typeof router.listHotspotUsers === 'function'
            ? (await router.listHotspotUsers().catch(() => [])) || []
            : [];
        targetSnapshots.push({
          target: { routerId: null, routerName: router.driverName || 'default', router },
          activeRows: routerActiveEntries,
          users,
        });
      } catch (error) {
        routerReachable = false;
        log.warn({ err: error.message }, 'router-sync failed to fetch active hotspot sessions');
      }
    }

    const activeByUser = new Map();
    const activeByMac = new Map();
    const userRecordByName = new Map();

    for (const snap of targetSnapshots) {
      for (const user of snap.users || []) {
        if (user?.name) {
          userRecordByName.set(String(user.name), user);
        }
      }
    }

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
      },
      include: {
        package: { select: { id: true, code: true, name: true, dataLimitMb: true } },
        customer: { select: { id: true, phone: true } },
        transaction: { select: { id: true, phone: true } },
      },
    });

    let onlineCount = 0;
    let markedOnlineCount = 0;
    let markedOfflineCount = 0;
    let expiredTimeCount = 0;
    let expiredDataCount = 0;
    const liveActiveUsernames = new Set();
    const handledExpiredUsernames = new Set();
    const onlinePresenceList = [];

    for (const session of activeSessions) {
      // Safety net 1: Time expiry (respecting EXPIRY_GRACE_SECONDS)
      if (session.expiresAt && new Date(session.expiresAt).getTime() + graceMs <= now.getTime()) {
        if (resolvedSessions?.expireSession) {
          const res = await resolvedSessions
            .expireSession(session, { reason: 'TIME_EXPIRED', now })
            .catch((err) => {
              log.warn({ err: err.message, sessionId: session.id }, 'router-sync failed to expire elapsed session');
              return null;
            });
          if (res?.expired) {
            expiredTimeCount += 1;
            if (session.routerUsername && !res.routerCleanupError) {
              handledExpiredUsernames.add(session.routerUsername);
            }
          }
        }
        continue;
      }

      const matched =
        (session.routerUsername && activeByUser.get(session.routerUsername)) ||
        (session.macAddress && activeByMac.get(session.macAddress)) ||
        null;
      const routerUser = session.routerUsername ? userRecordByName.get(session.routerUsername) : null;

      // Safety net 2: Data cap exhaustion (bytesIn + bytesOut >= dataLimitMb * 1024 * 1024)
      const dataLimitMb = Number(session.package?.dataLimitMb || 0);
      if (dataLimitMb > 0) {
        const limitBytes = dataLimitMb * 1024 * 1024;
        const activeBytes = matched ? Number(matched.bytesIn || 0) + Number(matched.bytesOut || 0) : 0;
        const userBytes = routerUser ? Number(routerUser.bytesIn || 0) + Number(routerUser.bytesOut || 0) : 0;
        if (Math.max(activeBytes, userBytes) >= limitBytes) {
          if (resolvedSessions?.expireSession) {
            const res = await resolvedSessions
              .expireSession(session, { reason: 'DATA_EXHAUSTED', now })
              .catch((err) => {
                log.warn(
                  { err: err.message, sessionId: session.id },
                  'router-sync failed to expire data-exhausted session',
                );
                return null;
              });
            if (res?.expired) {
              expiredDataCount += 1;
              if (session.routerUsername && !res.routerCleanupError) {
                handledExpiredUsernames.add(session.routerUsername);
              }
            }
          }
          continue;
        }
      }

      if (session.routerUsername) {
        liveActiveUsernames.add(session.routerUsername);
      }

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

    // Safety net 3: Sweep any billing-managed router user without an ACTIVE session in PostgreSQL.
    // Protect in-flight PROVISIONING sessions from being swept before they become ACTIVE.
    let sweptOrphanUsersCount = 0;
    const provisioningSessions = prismaClient.session?.findMany
      ? await prismaClient.session
          .findMany({
            where: { status: 'PROVISIONING' },
            select: { routerUsername: true },
          })
          .catch(() => [])
      : [];
    const protectedUsernames = new Set([...liveActiveUsernames, ...handledExpiredUsernames]);
    for (const p of provisioningSessions || []) {
      if (p?.routerUsername) protectedUsernames.add(p.routerUsername);
    }

    for (const snap of targetSnapshots) {
      const candidatesByName = new Map();
      for (const user of snap.users || []) {
        if (!user?.name || protectedUsernames.has(user.name)) continue;
        if (!isManagedBillingUsername(user.name, user.comment)) continue;
        candidatesByName.set(user.name, {
          routerUserId: user.id || null,
          username: user.name,
          macAddress: user.macAddress || null,
          ipAddress: null,
        });
      }
      for (const active of snap.activeRows || []) {
        if (!active?.user || protectedUsernames.has(active.user)) continue;
        if (!isManagedBillingUsername(active.user)) continue;
        const prev = candidatesByName.get(active.user) || {
          routerUserId: null,
          username: active.user,
          macAddress: active.macAddress ? normalizeMacAddress(active.macAddress) : null,
          ipAddress: null,
        };
        if (active.address) prev.ipAddress = active.address;
        candidatesByName.set(active.user, prev);
      }

      for (const orphan of candidatesByName.values()) {
        try {
          await snap.target.router.revokeAccess(orphan);
          sweptOrphanUsersCount += 1;
        } catch (err) {
          log.warn(
            { err: err.message, username: orphan.username, routerName: snap.target.routerName },
            'router-sync failed to sweep orphaned hotspot user',
          );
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

    const remainingActiveCount = liveActiveUsernames.size;
    if (realtime?.emitAdminUpdate) {
      realtime.emitAdminUpdate({
        reason: 'router-sync',
        onlineCount,
        paidOfflineCount: Math.max(0, remainingActiveCount - onlineCount),
        expiredTimeCount,
        expiredDataCount,
        sweptOrphanUsersCount,
        routerReachable,
        checkedAt: now.toISOString(),
      });
    }

    const summary = {
      routerReachable,
      routerActiveCount: routerActiveEntries.length,
      activeSessionsCount: remainingActiveCount,
      onlineCount,
      markedOnlineCount,
      markedOfflineCount,
      expiredTimeCount,
      expiredDataCount,
      sweptOrphanUsersCount,
    };

    log.debug(summary, 'router-sync presence & expiry sweep completed');
    return summary;
  };
}

export function startRouterSyncWorker({
  prismaClient = prisma,
  router = routerService,
  sessions = defaultSessionService,
  realtime = realtimeEvents,
  log = logger,
} = {}) {
  const processor = createRouterSyncProcessor({ prismaClient, router, sessions, realtime, log });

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
