import { Worker } from 'bullmq';
import { config } from '../../config/index.js';
import { logger } from '../../lib/logger.js';
import { normalizeMacAddress } from '../../lib/normalizers.js';
import { prisma } from '../../lib/prisma.js';
import { invalidateDashboardCache, logRedisErrorThrottled } from '../../lib/redis.js';
import { notificationService } from '../../services/notification.service.js';
import { routerManager, routerService } from '../../services/router.js';
import { smsService } from '../../services/sms.js';
import { realtimeEvents } from '../../sockets/index.js';
import { buildBullConnectionOptions, QUEUE_NAMES } from '../queues.js';

export const TETHER_CUSTOMER_MESSAGE = 'Hotspot sharing detected. Turn it off to reconnect.';

/**
 * Repeatable hotspot (tethering) monitor & policy engine ("tether-monitor").
 *
 * Reads the router's TTL-flagged firewall address-list (`TETHER_ADDRESS_LIST`, default
 * "tether-suspect"), resolves each suspect IP -> MAC -> ACTIVE session, and enforces:
 *   - off     : No new enforcement (still restores any previously suspended active session)
 *   - warn    : Records WARNED TetherEvent, increments strike counter, optional SMS
 *   - suspend : Disables hotspot user & kicks active entry for TETHER_SUSPEND_COOLDOWN_SECONDS;
 *               auto-restores once cooldown elapses so the device reconnects by MAC when
 *               hotspot sharing is turned off. Optionally pauses/extends expiry when
 *               TETHER_COUNT_SUSPENDED_TIME=false.
 *   - block   : Disables hotspot user & flags session for admin review (no auto-restore)
 *
 * When a session reaches TETHER_STRIKES_BEFORE_REVIEW, it is flagged for admin review
 * (never revoked/terminated automatically).
 *
 * Race-condition protections:
 *   - Never double-strikes or re-suspends a session that is already suspended.
 *   - Never re-enables a session on the router if it EXPIRED or was REVOKED while suspended.
 *   - Never re-suspends a session on the exact same tick it was restored.
 */
export function createTetherMonitorProcessor({
  prismaClient = prisma,
  router = routerService,
  manager = null,
  sms = smsService,
  notifications = null,
  realtime = realtimeEvents,
  invalidateCache = invalidateDashboardCache,
  tetherConfig = config.tether,
  portalBrandName = config.portal?.brandName || 'WiFi Hotspot',
  nowFn = () => new Date(),
  log = logger,
} = {}) {
  const effectiveManager = manager || (router === routerService ? routerManager : null);
  const resolvedNotifications =
    notifications || (sms === smsService && prismaClient === prisma ? notificationService : null);

  async function resolveTargets() {
    if (effectiveManager?.listActiveRouterTargets) {
      return effectiveManager.listActiveRouterTargets();
    }
    return [
      {
        routerId: null,
        routerName: router?.driverName === 'mock' ? 'Local Mock Router' : 'Default Router',
        driverName: router?.driverName || 'mock',
        router,
      },
    ];
  }

  async function resolveSessionRouter(sessionRouterId) {
    if (sessionRouterId && effectiveManager?.getRouterById) {
      return effectiveManager.getRouterById(sessionRouterId);
    }
    return router;
  }

  async function maybeSendTetherSms({ session, phone, action, cooldownSeconds, sessionId }) {
    if (!phone) return;
    if (resolvedNotifications?.sendTetherWarning) {
      await resolvedNotifications
        .sendTetherWarning({
          session: session || { id: sessionId },
          phone,
          action,
          cooldownSeconds,
          forceWhenEnvEnabled: Boolean(tetherConfig.notifySms),
        })
        .catch((error) => {
          log.warn({ err: error.message, sessionId }, 'Optional tether SMS alert failed (non-blocking)');
        });
      return;
    }

    if (!tetherConfig.notifySms || !sms?.sendSms) return;
    const text =
      action === 'BLOCKED'
        ? `${portalBrandName}: ${TETHER_CUSTOMER_MESSAGE} Your pass is paused pending review.`
        : action === 'SUSPENDED'
          ? `${portalBrandName}: ${TETHER_CUSTOMER_MESSAGE} Access resumes automatically in ${cooldownSeconds}s once sharing is off.`
          : `${portalBrandName}: ${TETHER_CUSTOMER_MESSAGE}`;
    try {
      await sms.sendSms({
        to: phone,
        message: text,
        category: 'tether_alert',
        metadata: { sessionId, action },
      });
    } catch (error) {
      log.warn({ err: error.message, sessionId }, 'Optional tether SMS alert failed (non-blocking)');
    }
  }

  async function markOpenSuspendEventsRestored(sessionId, restoredAt) {
    if (!prismaClient.tetherEvent?.updateMany) return;
    await prismaClient.tetherEvent
      .updateMany({
        where: {
          sessionId,
          action: { in: ['SUSPENDED', 'BLOCKED'] },
          restoredAt: null,
        },
        data: { restoredAt },
      })
      .catch(() => {});
  }

  return async function processTetherMonitorJob() {
    const now = nowFn();
    const policy = tetherConfig.policy || 'suspend';
    const addressListName = tetherConfig.addressListName || 'tether-suspect';
    const cooldownSeconds = Math.max(5, Number(tetherConfig.suspendCooldownSeconds ?? 45));
    const strikesBeforeReview = Math.max(1, Number(tetherConfig.strikesBeforeReview ?? 5));
    const countSuspendedTime = tetherConfig.countSuspendedTime !== false;

    const summary = {
      policy,
      checkedAt: now.toISOString(),
      routersPolled: 0,
      suspectsSeen: 0,
      warnedCount: 0,
      suspendedCount: 0,
      blockedCount: 0,
      restoredCount: 0,
      expiredWhileSuspendedCount: 0,
      flaggedCount: 0,
    };

    const justRestoredSessionIds = new Set();

    // -------------------------------------------------------------------------
    // Phase 1: Reconcile currently suspended sessions (auto-restore & race guards)
    // -------------------------------------------------------------------------
    const suspendedSessions = await prismaClient.session.findMany({
      where: { isSuspendedForTether: true },
      include: {
        customer: { select: { id: true, phone: true } },
        transaction: { select: { id: true, phone: true } },
      },
    });

    for (const session of suspendedSessions) {
      const expiresAtMs = session.expiresAt ? new Date(session.expiresAt).getTime() : null;
      const isExpired = expiresAtMs !== null && expiresAtMs <= now.getTime();
      const isTerminal = session.status !== 'ACTIVE' || isExpired;

      // Race condition protection: NEVER re-enable a session that expired or was revoked while suspended.
      if (isTerminal) {
        const justExpired = session.status === 'ACTIVE' && isExpired;
        await prismaClient.session.update({
          where: { id: session.id },
          data: {
            isSuspendedForTether: false,
            tetherSuspendedAt: null,
            tetherSuspendedUntil: null,
            isOnline: false,
            ...(justExpired
              ? { status: 'EXPIRED', endedAt: session.expiresAt, endedReason: 'TIME_EXPIRED' }
              : {}),
          },
        });
        if (justExpired && prismaClient.voucher?.updateMany) {
          await prismaClient.voucher
            .updateMany({
              where: { boundSessionId: session.id, status: { in: ['ACTIVE', 'REDEEMED'] } },
              data: { status: 'EXPIRED' },
            })
            .catch(() => {});
        }
        if (justExpired && realtime?.emitSessionExpired) {
          realtime.emitSessionExpired(session.transactionId, {
            transactionId: session.transactionId || null,
            sessionId: session.id,
            macAddress: session.macAddress || null,
            status: 'EXPIRED',
            reason: 'TIME_EXPIRED',
            endedAt: session.expiresAt || now,
          });
        }
        summary.expiredWhileSuspendedCount += 1;
        log.info(
          { sessionId: session.id, status: session.status, isExpired },
          'Cleared tether suspension on terminal/expired session without re-enabling on router',
        );
        continue;
      }

      // Blocked sessions (tetherSuspendedUntil === null) do not auto-restore unless policy was turned off.
      const dueForRestore =
        policy === 'off' ||
        (session.tetherSuspendedUntil && new Date(session.tetherSuspendedUntil) <= now);

      if (!dueForRestore) {
        continue;
      }

      const targetRouter = await resolveSessionRouter(session.routerId);
      if (typeof targetRouter?.resumeUser !== 'function') {
        continue;
      }

      try {
        const resumeResult = await targetRouter.resumeUser({
          routerUserId: session.routerUserId,
          username: session.routerUsername,
          password: session.routerPassword,
          macAddress: session.macAddress,
          ipAddress: session.ipAddress,
        });

        const suspendedAtMs = session.tetherSuspendedAt
          ? new Date(session.tetherSuspendedAt).getTime()
          : now.getTime();
        const suspendedMs = Math.max(0, now.getTime() - suspendedAtMs);
        const nextExpiresAt =
          !countSuspendedTime && session.expiresAt
            ? new Date(new Date(session.expiresAt).getTime() + suspendedMs)
            : session.expiresAt;

        await prismaClient.session.update({
          where: { id: session.id },
          data: {
            isSuspendedForTether: false,
            tetherSuspendedAt: null,
            tetherSuspendedUntil: null,
            ...(nextExpiresAt && !countSuspendedTime ? { expiresAt: nextExpiresAt } : {}),
            ...(resumeResult?.loggedInImmediately ? { isOnline: true, lastSeenAt: now } : {}),
          },
        });

        await markOpenSuspendEventsRestored(session.id, now);

        await prismaClient.tetherEvent.create({
          data: {
            sessionId: session.id,
            routerId: session.routerId || null,
            macAddress: session.macAddress,
            ipAddress: session.ipAddress || null,
            policy,
            action: 'RESTORED',
            strikeNumber: session.tetherStrikes || 0,
            detectedAt: now,
            restoredAt: now,
            details: {
              autoRestored: true,
              suspendedSeconds: Math.round(suspendedMs / 1000),
              extendedExpiry: !countSuspendedTime && Boolean(session.expiresAt),
              loggedInImmediately: Boolean(resumeResult?.loggedInImmediately),
            },
          },
        });

        justRestoredSessionIds.add(session.id);
        summary.restoredCount += 1;

        if (realtime?.emitSessionTether) {
          realtime.emitSessionTether(session.transactionId, {
            sessionId: session.id,
            action: 'RESTORED',
            tetherSuspended: false,
            tetherSuspendedUntil: null,
            expiresAt: nextExpiresAt,
            message: 'Hotspot connection restored.',
          });
        }
      } catch (error) {
        log.warn(
          { err: error.message, sessionId: session.id },
          'tether-monitor failed to auto-restore suspended session; will retry on next tick',
        );
      }
    }

    if (policy === 'off') {
      if (summary.restoredCount > 0 || summary.expiredWhileSuspendedCount > 0) {
        await invalidateCache?.().catch(() => {});
      }
      return summary;
    }

    // -------------------------------------------------------------------------
    // Phase 2: Poll suspect address-list on each active router & enforce policy
    // -------------------------------------------------------------------------
    const targets = await resolveTargets();
    const handledSessionIds = new Set();

    for (const target of targets) {
      const targetRouter = target.router;
      if (typeof targetRouter?.listSuspectAddresses !== 'function') {
        continue;
      }

      let suspects = [];
      try {
        suspects = (await targetRouter.listSuspectAddresses(addressListName)) || [];
        summary.routersPolled += 1;
      } catch (error) {
        log.warn(
          { err: error.message, routerName: target.routerName, routerId: target.routerId },
          'tether-monitor failed to read firewall suspect address-list',
        );
        continue;
      }

      summary.suspectsSeen += suspects.length;

      for (const suspect of suspects) {
        const ipAddress = suspect?.address ? String(suspect.address).trim() : null;
        if (!ipAddress) continue;

        let resolvedMac = null;
        let lookupSource = 'session-ip';
        if (typeof targetRouter.lookupMacByIp === 'function') {
          try {
            const lookup = await targetRouter.lookupMacByIp(ipAddress);
            if (lookup?.macAddress) {
              resolvedMac = normalizeMacAddress(lookup.macAddress) || lookup.macAddress;
              lookupSource = lookup.source || 'router';
            }
          } catch (error) {
            log.debug({ err: error.message, ipAddress }, 'MAC lookup for suspect IP failed');
          }
        }

        // Match an ACTIVE, unexpired session by MAC first, falling back to session IP.
        const sessionWhere = {
          status: 'ACTIVE',
          OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
          ...(resolvedMac ? { macAddress: resolvedMac } : { ipAddress }),
        };

        let session = await prismaClient.session.findFirst({
          where: sessionWhere,
          orderBy: { createdAt: 'desc' },
          include: {
            customer: { select: { id: true, phone: true } },
            transaction: { select: { id: true, phone: true } },
          },
        });

        if (!session && resolvedMac) {
          session = await prismaClient.session.findFirst({
            where: {
              status: 'ACTIVE',
              ipAddress,
              OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
            },
            orderBy: { createdAt: 'desc' },
            include: {
              customer: { select: { id: true, phone: true } },
              transaction: { select: { id: true, phone: true } },
            },
          });
        }

        if (!session) {
          continue;
        }

        // Guard against duplicate enforcement in the same tick, while already suspended,
        // or on the exact tick a session was just restored.
        if (
          handledSessionIds.has(session.id) ||
          justRestoredSessionIds.has(session.id) ||
          session.isSuspendedForTether
        ) {
          continue;
        }
        handledSessionIds.add(session.id);

        const customerPhone = session.customer?.phone || session.transaction?.phone || null;
        const effectiveRouterId = session.routerId || target.routerId || null;

        if (policy === 'warn') {
          // Throttle repeat warnings per session to once per cooldown window.
          const recentWarnCutoff = new Date(now.getTime() - cooldownSeconds * 1000);
          const recentWarn = await prismaClient.tetherEvent.findFirst({
            where: {
              sessionId: session.id,
              action: 'WARNED',
              detectedAt: { gte: recentWarnCutoff },
            },
            select: { id: true },
          });
          if (recentWarn) {
            continue;
          }

          const newStrikes = (session.tetherStrikes || 0) + 1;
          const shouldFlag = newStrikes >= strikesBeforeReview && !session.flaggedForReview;

          await prismaClient.session.update({
            where: { id: session.id },
            data: {
              tetherStrikes: newStrikes,
              ...(shouldFlag
                ? {
                    flaggedForReview: true,
                    flaggedReason: `Reached tether strike threshold (${newStrikes}/${strikesBeforeReview})`,
                    flaggedAt: now,
                  }
                : {}),
            },
          });

          await prismaClient.tetherEvent.create({
            data: {
              sessionId: session.id,
              routerId: effectiveRouterId,
              macAddress: session.macAddress,
              ipAddress,
              policy: 'warn',
              action: 'WARNED',
              strikeNumber: newStrikes,
              detectedAt: now,
              details: {
                addressList: addressListName,
                lookupSource,
                timeout: suspect.timeout ?? null,
                comment: suspect.comment ?? null,
              },
            },
          });

          if (shouldFlag) {
            await prismaClient.tetherEvent.create({
              data: {
                sessionId: session.id,
                routerId: effectiveRouterId,
                macAddress: session.macAddress,
                ipAddress,
                policy: 'warn',
                action: 'FLAGGED_REVIEW',
                strikeNumber: newStrikes,
                detectedAt: now,
                details: { strikesBeforeReview },
              },
            });
            summary.flaggedCount += 1;
          }

          summary.warnedCount += 1;
          if (realtime?.emitSessionTether) {
            realtime.emitSessionTether(session.transactionId, {
              sessionId: session.id,
              action: 'WARNED',
              tetherSuspended: false,
              strikeNumber: newStrikes,
              message: TETHER_CUSTOMER_MESSAGE,
            });
          }
          await maybeSendTetherSms({
            session,
            phone: customerPhone,
            action: 'WARNED',
            cooldownSeconds,
            sessionId: session.id,
          });
          continue;
        }

        if (policy === 'suspend' || policy === 'block') {
          if (typeof targetRouter.suspendUser !== 'function') {
            continue;
          }

          let suspendResult;
          try {
            suspendResult = await targetRouter.suspendUser({
              routerUserId: session.routerUserId,
              username: session.routerUsername,
              macAddress: session.macAddress,
            });
          } catch (error) {
            log.warn(
              { err: error.message, sessionId: session.id, macAddress: session.macAddress },
              'tether-monitor failed to suspend user on router',
            );
            continue;
          }

          const newStrikes = (session.tetherStrikes || 0) + 1;
          const isBlock = policy === 'block';
          const suspendedUntil = isBlock
            ? null
            : new Date(now.getTime() + cooldownSeconds * 1000);
          const shouldFlag =
            isBlock || (newStrikes >= strikesBeforeReview && !session.flaggedForReview);

          await prismaClient.session.update({
            where: { id: session.id },
            data: {
              tetherStrikes: newStrikes,
              isSuspendedForTether: true,
              tetherSuspendedAt: now,
              tetherSuspendedUntil: suspendedUntil,
              isOnline: false,
              ...(shouldFlag
                ? {
                    flaggedForReview: true,
                    flaggedReason: isBlock
                      ? 'Blocked by hotspot-sharing policy (manual review required)'
                      : `Reached tether strike threshold (${newStrikes}/${strikesBeforeReview})`,
                    flaggedAt: session.flaggedAt || now,
                  }
                : {}),
            },
          });

          const primaryAction = isBlock ? 'BLOCKED' : 'SUSPENDED';
          await prismaClient.tetherEvent.create({
            data: {
              sessionId: session.id,
              routerId: effectiveRouterId,
              macAddress: session.macAddress,
              ipAddress,
              policy,
              action: primaryAction,
              strikeNumber: newStrikes,
              detectedAt: now,
              details: {
                addressList: addressListName,
                lookupSource,
                cooldownSeconds: isBlock ? null : cooldownSeconds,
                disconnectedActiveCount: suspendResult?.disconnectedActiveCount ?? 0,
                timeout: suspect.timeout ?? null,
                comment: suspect.comment ?? null,
              },
            },
          });

          if (!isBlock && shouldFlag) {
            await prismaClient.tetherEvent.create({
              data: {
                sessionId: session.id,
                routerId: effectiveRouterId,
                macAddress: session.macAddress,
                ipAddress,
                policy,
                action: 'FLAGGED_REVIEW',
                strikeNumber: newStrikes,
                detectedAt: now,
                details: { strikesBeforeReview },
              },
            });
            summary.flaggedCount += 1;
          } else if (isBlock && !session.flaggedForReview) {
            summary.flaggedCount += 1;
          }

          if (isBlock) {
            summary.blockedCount += 1;
          } else {
            summary.suspendedCount += 1;
          }

          if (realtime?.emitSessionTether) {
            realtime.emitSessionTether(session.transactionId, {
              sessionId: session.id,
              action: primaryAction,
              tetherSuspended: true,
              tetherSuspendedUntil: suspendedUntil,
              strikeNumber: newStrikes,
              message: TETHER_CUSTOMER_MESSAGE,
            });
          }

          await maybeSendTetherSms({
            session,
            phone: customerPhone,
            action: primaryAction,
            cooldownSeconds,
            sessionId: session.id,
          });
        }
      }
    }

    const hadMutation =
      summary.warnedCount > 0 ||
      summary.suspendedCount > 0 ||
      summary.blockedCount > 0 ||
      summary.restoredCount > 0 ||
      summary.expiredWhileSuspendedCount > 0;

    if (hadMutation) {
      await invalidateCache?.().catch(() => {});
    }

    log.debug(summary, 'tether-monitor sweep completed');
    return summary;
  };
}

export function startTetherMonitorWorker({
  prismaClient = prisma,
  router = routerService,
  realtime = realtimeEvents,
  log = logger,
} = {}) {
  const processor = createTetherMonitorProcessor({ prismaClient, router, realtime, log });

  const worker = new Worker(QUEUE_NAMES.TETHER_MONITOR, processor, {
    connection: buildBullConnectionOptions(),
    concurrency: 1,
  });

  worker.on('failed', (job, err) => {
    log.warn({ jobId: job?.id, err: err.message }, 'tether-monitor job failed');
  });

  worker.on('error', (err) => {
    logRedisErrorThrottled(err, 'tether-monitor worker Redis error', log);
  });

  return worker;
}
