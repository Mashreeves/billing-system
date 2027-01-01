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
import { parseRouterOsUptimeSeconds } from '../../services/drivers/mikrotik.router.js';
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

function toSafeNonNegInt(value) {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

/**
 * Repeatable router presence sync & orphan sweep processor ("router-sync").
 *
 * 1. Polls active hotspot entries from every active router driver and reconciles
 *    presence + byte/uptime accounting onto Session rows using O(1) batched updates
 *    (a single parameterized `UPDATE sessions ... FROM unnest(...)` for online rows
 *    and a single `updateMany` for newly-offline rows — zero N+1 write loops), plus
 *    a rich Redis presence cache (`presence:sessions`) read directly by /api/admin/online.
 * 2. Safety net (Stage C): automatically expires ACTIVE sessions whose time has
 *    elapsed past `EXPIRY_GRACE_SECONDS` OR whose router byte usage reached their
 *    package `dataLimitMb`, disconnecting active sessions + tracked connections and
 *    persisting final byte/uptime counters.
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
        router: { select: { id: true, name: true, host: true } },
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
    const onlineBatchUpdates = [];
    const offlineBatchIds = [];

    const defaultRouterMeta = {
      id: null,
      name: router?.driverName === 'mock' ? 'Local Mock Router' : 'Default Router',
      host: null,
    };

    for (const session of activeSessions) {
      const matched =
        (session.routerUsername && activeByUser.get(session.routerUsername)) ||
        (session.macAddress && activeByMac.get(session.macAddress)) ||
        null;
      const routerUser = session.routerUsername ? userRecordByName.get(session.routerUsername) : null;

      const bytesIn = Math.max(
        toSafeNonNegInt(session.bytesIn),
        toSafeNonNegInt(matched?.bytesIn),
        toSafeNonNegInt(routerUser?.bytesIn),
      );
      const bytesOut = Math.max(
        toSafeNonNegInt(session.bytesOut),
        toSafeNonNegInt(matched?.bytesOut),
        toSafeNonNegInt(routerUser?.bytesOut),
      );
      const parsedUptime = parseRouterOsUptimeSeconds(matched?.uptime);
      const elapsedFromStart = session.startsAt
        ? Math.max(0, Math.floor((now.getTime() - new Date(session.startsAt).getTime()) / 1000))
        : 0;
      const acctSessionTime = Math.max(
        toSafeNonNegInt(session.acctSessionTime),
        parsedUptime ?? 0,
        matched ? elapsedFromStart : 0,
      );

      // Safety net 1: Time expiry (respecting EXPIRY_GRACE_SECONDS)
      if (session.expiresAt && new Date(session.expiresAt).getTime() + graceMs <= now.getTime()) {
        if (resolvedSessions?.expireSession) {
          const res = await resolvedSessions
            .expireSession(session, {
              reason: 'TIME_EXPIRED',
              now,
              accounting: { bytesIn, bytesOut, acctSessionTime },
            })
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

      // Safety net 2: Data cap exhaustion (bytesIn + bytesOut >= dataLimitMb * 1024 * 1024)
      const dataLimitMb = Number(session.package?.dataLimitMb || 0);
      if (dataLimitMb > 0) {
        const limitBytes = dataLimitMb * 1024 * 1024;
        const activeBytes = matched ? toSafeNonNegInt(matched.bytesIn) + toSafeNonNegInt(matched.bytesOut) : 0;
        const userBytes = routerUser
          ? toSafeNonNegInt(routerUser.bytesIn) + toSafeNonNegInt(routerUser.bytesOut)
          : 0;
        if (Math.max(activeBytes, userBytes) >= limitBytes) {
          if (resolvedSessions?.expireSession) {
            const res = await resolvedSessions
              .expireSession(session, {
                reason: 'DATA_EXHAUSTED',
                now,
                accounting: { bytesIn, bytesOut, acctSessionTime },
              })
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

      const routerMeta = session.router || defaultRouterMeta;
      const pkgMeta = session.package
        ? { id: session.package.id, code: session.package.code, name: session.package.name }
        : null;

      if (matched) {
        onlineCount += 1;
        const effectiveIp = matched.address || session.ipAddress || null;
        onlinePresenceList.push({
          sessionId: session.id,
          transactionId: session.transactionId || null,
          routerId: session.routerId || null,
          router: routerMeta,
          customerId: session.customer?.id || session.customerId || null,
          phone: session.customer?.phone || session.transaction?.phone || null,
          macAddress: session.macAddress,
          ipAddress: effectiveIp,
          routerUsername: session.routerUsername,
          package: pkgMeta,
          startsAt: session.startsAt ? new Date(session.startsAt).toISOString() : null,
          expiresAt: session.expiresAt ? new Date(session.expiresAt).toISOString() : null,
          lastSeenAt: now.toISOString(),
          uptime: matched.uptime ?? null,
          acctSessionTime,
          bytesIn,
          bytesOut,
        });

        onlineBatchUpdates.push({
          id: session.id,
          ipAddress: effectiveIp,
          bytesIn,
          bytesOut,
          acctSessionTime,
        });
        markedOnlineCount += 1;
      } else {
        const lastSeenMs = session.lastSeenAt ? new Date(session.lastSeenAt).getTime() : 0;
        const stillWithinWindow = Boolean(session.isOnline && lastSeenMs >= staleCutoffMs);
        if (stillWithinWindow) {
          onlineCount += 1;
          onlinePresenceList.push({
            sessionId: session.id,
            transactionId: session.transactionId || null,
            routerId: session.routerId || null,
            router: routerMeta,
            customerId: session.customer?.id || session.customerId || null,
            phone: session.customer?.phone || session.transaction?.phone || null,
            macAddress: session.macAddress,
            ipAddress: session.ipAddress || null,
            routerUsername: session.routerUsername,
            package: pkgMeta,
            startsAt: session.startsAt ? new Date(session.startsAt).toISOString() : null,
            expiresAt: session.expiresAt ? new Date(session.expiresAt).toISOString() : null,
            lastSeenAt: new Date(lastSeenMs).toISOString(),
            acctSessionTime,
            bytesIn,
            bytesOut,
          });
        } else if (session.isOnline) {
          offlineBatchIds.push(session.id);
          markedOfflineCount += 1;
        }
      }
    }

    // Batched O(1) DB persistence for online sessions (eliminates N+1 update storm at 300-2,000+ users)
    if (onlineBatchUpdates.length > 0) {
      if (typeof prismaClient.$executeRaw === 'function') {
        const ids = onlineBatchUpdates.map((u) => u.id);
        const ips = onlineBatchUpdates.map((u) => u.ipAddress);
        const bytesInArr = onlineBatchUpdates.map((u) => BigInt(u.bytesIn));
        const bytesOutArr = onlineBatchUpdates.map((u) => BigInt(u.bytesOut));
        const acctTimeArr = onlineBatchUpdates.map((u) => u.acctSessionTime);

        await prismaClient.$executeRaw`
          UPDATE sessions AS s
          SET
            is_online = TRUE,
            last_seen_at = ${now},
            ip_address = COALESCE(v.ip_address, s.ip_address),
            bytes_in = GREATEST(COALESCE(s.bytes_in, 0), v.bytes_in),
            bytes_out = GREATEST(COALESCE(s.bytes_out, 0), v.bytes_out),
            acct_session_time = GREATEST(COALESCE(s.acct_session_time, 0), v.acct_session_time),
            updated_at = ${now}
          FROM unnest(
            ${ids}::text[],
            ${ips}::text[],
            ${bytesInArr}::bigint[],
            ${bytesOutArr}::bigint[],
            ${acctTimeArr}::integer[]
          ) AS v(id, ip_address, bytes_in, bytes_out, acct_session_time)
          WHERE s.id = v.id
            AND s.status = 'ACTIVE'
        `;
      } else if (typeof prismaClient.session?.updateMany === 'function') {
        await prismaClient.session.updateMany({
          where: { id: { in: onlineBatchUpdates.map((u) => u.id) }, status: 'ACTIVE' },
          data: { isOnline: true, lastSeenAt: now },
        });
      }
    }

    // Batched O(1) DB persistence for sessions transitioning online -> offline
    if (offlineBatchIds.length > 0) {
      if (typeof prismaClient.session?.updateMany === 'function') {
        await prismaClient.session.updateMany({
          where: { id: { in: offlineBatchIds }, status: 'ACTIVE' },
          data: { isOnline: false },
        });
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

    // Best-effort rich presence snapshot in Redis (read directly by /api/admin/online).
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
