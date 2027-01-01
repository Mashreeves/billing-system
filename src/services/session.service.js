import crypto from 'node:crypto';
import { config } from '../config/index.js';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { normalizeKenyanPhone } from '../lib/normalizers.js';
import { signTransactionSocketToken } from '../lib/portalToken.js';
import { projectPublicPackage } from '../lib/pricing.js';
import { prisma } from '../lib/prisma.js';
import {
  invalidateDashboardCache,
  removeSessionFromPresenceSnapshot,
} from '../lib/redis.js';
import { extractVoucherLast4, maskVoucherLast4 } from '../lib/voucherCrypto.js';
import { jobQueues } from '../jobs/queues.js';
import { realtimeEvents } from '../sockets/index.js';
import {
  createPricingService,
  pricingService as defaultPricingService,
} from './pricing.service.js';
import { notificationService as defaultNotificationService } from './notification.service.js';
import { routerManager, routerService } from './router.js';
import { maskMacAddress, maskPhoneNumber, smsService } from './sms.js';

const TETHER_NOTICE_TEXT = 'Hotspot sharing detected. Turn it off to reconnect.';

function computeRemainingSeconds(expiresAt, now = new Date()) {
  if (!expiresAt) return null;
  return Math.max(0, Math.floor((new Date(expiresAt).getTime() - now.getTime()) / 1000));
}

function isSessionTimeExpired(session, now = new Date(), graceSeconds = 0) {
  if (!session?.expiresAt) return false;
  const graceMs = Math.max(0, Number(graceSeconds) || 0) * 1000;
  return new Date(session.expiresAt).getTime() + graceMs <= now.getTime();
}

function hashSwitchOtp(challengeId, code) {
  return crypto
    .createHash('sha256')
    .update(`${challengeId}:${String(code).trim()}`, 'utf8')
    .digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function generateRouterCredentials() {
  return {
    routerUsername: `wf_${crypto.randomBytes(5).toString('hex')}`,
    routerPassword: crypto.randomBytes(8).toString('hex'),
  };
}

function formatPublicSession(session, now = new Date(), switchPolicy = null, { showSpeedOnPortal = false } = {}) {
  const tetherSuspended = Boolean(session.isSuspendedForTether);
  return {
    sessionId: session.id,
    transactionId: session.transactionId,
    status: session.status,
    macAddress: session.macAddress,
    startsAt: session.startsAt,
    expiresAt: session.expiresAt,
    remainingSeconds:
      session.status === 'ACTIVE' ? computeRemainingSeconds(session.expiresAt, now) : null,
    switchCount: session.switchCount ?? 0,
    tetherSuspended,
    tetherSuspendedUntil: session.tetherSuspendedUntil || null,
    tetherMessage: tetherSuspended ? TETHER_NOTICE_TEXT : null,
    ...(switchPolicy ? { switchPolicy } : {}),
    package: session.package
      ? projectPublicPackage(session.package, { showSpeedOnPortal })
      : null,
  };
}

/**
 * Network-access session orchestrator. Strictly separated from financial state:
 * router outages or retries update Session metadata only and never mutate Transaction.
 */
export function createSessionService({
  prismaClient = prisma,
  router = routerService,
  manager = null,
  queues = jobQueues,
  realtime = realtimeEvents,
  sms = smsService,
  notifications = null,
  pricing = null,
  invalidateCache = invalidateDashboardCache,
  expiryConfig = config.expiry,
  switchConfig = config.deviceSwitch,
  portalConfig = config.portal,
  mpesaConfig = config.mpesa,
  log = logger,
} = {}) {
  const effectiveManager = manager || (router === routerService ? routerManager : null);
  const resolvedNotifications =
    notifications || (sms === smsService && prismaClient === prisma ? defaultNotificationService : null);
  const effectiveGraceSeconds = () =>
    Math.max(0, Number(expiryConfig?.graceSeconds ?? config.expiry?.graceSeconds ?? 0));

  async function resolveSessionRouter(routerId) {
    if (routerId && effectiveManager?.getRouterById) {
      return effectiveManager.getRouterById(routerId);
    }
    return router;
  }

  /**
   * Idempotent automatic disconnect & expiry handler (Stage C — Requirement 4):
   *   1. Removes hotspot user & active entry on the router and drops existing connections.
   *   2. Marks Session EXPIRED (`isOnline=false`, `endedAt`, `endedReason`) atomically.
   *   3. Marks linked active/redeemed Voucher(s) EXPIRED.
   *   4. Invalidates dashboard aggregate cache so live KPIs update immediately.
   *   5. Emits Socket.IO `session:expired` to BOTH the transaction room AND device MAC room
   *      (plus `admin:metrics:updated`).
   *   6. Sends optional EN/SW expiry SMS once (non-blocking, switchable in NotificationSettings).
   */
  async function expireSession(
    sessionOrId,
    { reason = 'TIME_EXPIRED', now = new Date(), accounting = null } = {},
  ) {
    let session = typeof sessionOrId === 'string' ? null : sessionOrId;
    const sessionId = typeof sessionOrId === 'string' ? sessionOrId : session?.id;
    if (!sessionId) return { expired: false, alreadyEnded: true };

    if (!session && prismaClient.session?.findUnique) {
      session = await prismaClient.session.findUnique({
        where: { id: sessionId },
        include: {
          customer: { select: { id: true, phone: true } },
          transaction: { select: { id: true, phone: true } },
          package: { select: { id: true, code: true, name: true } },
        },
      });
    }
    if (!session) return { expired: false, alreadyEnded: true, sessionId };
    if (session.status === 'EXPIRED' || session.status === 'REVOKED') {
      return { expired: false, alreadyEnded: true, sessionId: session.id, status: session.status };
    }

    let routerCleanupError = null;
    let routerResult = null;
    try {
      const targetRouter = await resolveSessionRouter(session.routerId);
      routerResult = await targetRouter.revokeAccess({
        routerUserId: session.routerUserId,
        username: session.routerUsername,
        macAddress: session.macAddress,
        ipAddress: session.ipAddress || null,
      });
    } catch (error) {
      routerCleanupError = error;
      log.warn(
        { err: error.message, sessionId: session.id, username: session.routerUsername },
        'Failed to disconnect expired user from router (DB expiry proceeds; router-sync will sweep)',
      );
    }

    const endedAt =
      reason === 'TIME_EXPIRED' && session.expiresAt && new Date(session.expiresAt) <= now
        ? new Date(session.expiresAt)
        : now;

    // Persist cumulative final byte/uptime counters from router-sync, revokeAccess, or prior DB snapshots.
    const toNonNeg = (v) => {
      const n = Number(v ?? 0);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    const finalBytesIn = Math.max(
      toNonNeg(session.bytesIn),
      toNonNeg(accounting?.bytesIn),
      toNonNeg(routerResult?.accounting?.bytesIn),
    );
    const finalBytesOut = Math.max(
      toNonNeg(session.bytesOut),
      toNonNeg(accounting?.bytesOut),
      toNonNeg(routerResult?.accounting?.bytesOut),
    );
    const wallSeconds = session.startsAt
      ? Math.max(0, Math.floor((endedAt.getTime() - new Date(session.startsAt).getTime()) / 1000))
      : 0;
    const finalAcctSessionTime = Math.max(
      toNonNeg(session.acctSessionTime),
      toNonNeg(accounting?.acctSessionTime),
      toNonNeg(routerResult?.accounting?.acctSessionTime),
      wallSeconds,
    );

    // Atomically transition ACTIVE -> EXPIRED so concurrent workers never double-fire SMS or events.
    let transitioned = true;
    const updateData = {
      status: 'EXPIRED',
      isOnline: false,
      isSuspendedForTether: false,
      tetherSuspendedAt: null,
      tetherSuspendedUntil: null,
      endedAt,
      endedReason: reason,
      bytesIn: BigInt(finalBytesIn),
      bytesOut: BigInt(finalBytesOut),
      acctSessionTime: finalAcctSessionTime,
    };

    if (prismaClient.session?.updateMany) {
      const claim = await prismaClient.session.updateMany({
        where: { id: session.id, status: { notIn: ['EXPIRED', 'REVOKED'] } },
        data: updateData,
      });
      if (claim && typeof claim.count === 'number' && claim.count === 0) {
        transitioned = false;
      }
    } else if (prismaClient.session?.update) {
      await prismaClient.session.update({
        where: { id: session.id },
        data: updateData,
      });
    }

    // Expire every linked voucher (both PAYMENT bound vouchers and redeemed ADMIN_BATCH voucher).
    if (prismaClient.voucher?.updateMany) {
      const voucherOr = [{ boundSessionId: session.id }];
      if (session.voucherId) voucherOr.push({ id: session.voucherId });
      await prismaClient.voucher
        .updateMany({
          where: {
            OR: voucherOr,
            status: { in: ['ACTIVE', 'REDEEMED'] },
          },
          data: { status: 'EXPIRED' },
        })
        .catch((err) => {
          log.warn({ err: err.message, sessionId: session.id }, 'Failed to mark linked vouchers EXPIRED');
        });
    }

    if (!transitioned) {
      return {
        expired: false,
        alreadyEnded: true,
        sessionId: session.id,
        status: 'EXPIRED',
        routerCleanupError,
      };
    }

    if (typeof invalidateCache === 'function') {
      await invalidateCache().catch(() => {});
    }
    await removeSessionFromPresenceSnapshot(session.id).catch(() => {});

    realtime.emitSessionExpired(session.transactionId, {
      transactionId: session.transactionId || null,
      sessionId: session.id,
      macAddress: session.macAddress || null,
      status: 'EXPIRED',
      reason,
      endedAt,
      packageName: session.package?.name || null,
    });

    // Optional expiry SMS (EN & SW, switchable via NotificationSettings.expirySmsEnabled, non-blocking).
    let expirySms = null;
    if (resolvedNotifications?.sendSessionExpiredSms) {
      try {
        let targetPhone = session.customer?.phone || session.transaction?.phone || null;
        if (!targetPhone && prismaClient.session?.findUnique) {
          const withPhones = await prismaClient.session
            .findUnique({
              where: { id: session.id },
              select: {
                customer: { select: { phone: true } },
                transaction: { select: { phone: true } },
              },
            })
            .catch(() => null);
          targetPhone = withPhones?.customer?.phone || withPhones?.transaction?.phone || null;
        }

        if (targetPhone) {
          let canSendSms = true;
          if (prismaClient.session?.updateMany) {
            const smsClaim = await prismaClient.session
              .updateMany({
                where: { id: session.id, expirySmsSentAt: null },
                data: { expirySmsSentAt: now },
              })
              .catch(() => ({ count: 1 }));
            if (smsClaim && typeof smsClaim.count === 'number' && smsClaim.count === 0) {
              canSendSms = false;
            }
          }
          if (canSendSms) {
            expirySms = await resolvedNotifications.sendSessionExpiredSms({
              session,
              phone: targetPhone,
              portalUrl: portalConfig?.publicUrl || config.portal.publicUrl,
            });
          }
        }
      } catch (smsErr) {
        log.warn(
          { err: smsErr.message, sessionId: session.id },
          'Optional expiry SMS failed (never blocks session disconnect)',
        );
      }
    }

    return {
      expired: true,
      alreadyEnded: false,
      sessionId: session.id,
      status: 'EXPIRED',
      reason,
      endedAt,
      routerCleanupError,
      droppedConnectionsCount: routerResult?.droppedConnectionsCount ?? 0,
      expirySms,
    };
  }

  const resolvedPricing =
    pricing || (prismaClient === prisma ? defaultPricingService : createPricingService({ prismaClient, log }));

  async function getShowSpeed() {
    try {
      const s = await resolvedPricing.getSettings();
      return Boolean(s?.showSpeedOnPortal);
    } catch {
      return false;
    }
  }
  const effectiveSwitchConfig = {
    maxPerSession: switchConfig?.maxPerSession ?? config.deviceSwitch.maxPerSession,
    cooldownSeconds: switchConfig?.cooldownSeconds ?? config.deviceSwitch.cooldownSeconds,
    otpTtlSeconds: switchConfig?.otpTtlSeconds ?? config.deviceSwitch.otpTtlSeconds,
    otpMaxAttempts: switchConfig?.otpMaxAttempts ?? config.deviceSwitch.otpMaxAttempts,
  };

  function evaluateSwitchEligibility(session, now = new Date()) {
    const switchesUsed = Number(session?.switchCount || 0);
    const maxSwitches = effectiveSwitchConfig.maxPerSession;
    const switchesRemaining = Math.max(0, maxSwitches - switchesUsed);

    let cooldownRemainingSeconds = 0;
    if (session?.lastSwitchedAt && effectiveSwitchConfig.cooldownSeconds > 0) {
      const elapsedSec = Math.floor((now.getTime() - new Date(session.lastSwitchedAt).getTime()) / 1000);
      cooldownRemainingSeconds = Math.max(0, effectiveSwitchConfig.cooldownSeconds - elapsedSec);
    }

    let switchBlockedReason = null;
    if (switchesUsed >= maxSwitches) {
      switchBlockedReason = 'SWITCH_LIMIT_REACHED';
    } else if (cooldownRemainingSeconds > 0) {
      switchBlockedReason = 'SWITCH_COOLDOWN_ACTIVE';
    }

    return {
      canSwitchDevice: switchBlockedReason === null,
      switchesUsed,
      maxSwitches,
      switchesRemaining,
      cooldownRemainingSeconds,
      switchBlockedReason,
    };
  }

  async function recordSwitchAudit({
    sessionId,
    transactionId = null,
    phone = null,
    fromMacAddress,
    toMacAddress,
    ipAddress = null,
    verificationMethod = 'sms_otp',
    reason = 'device_switch',
  }) {
    if (!prismaClient.deviceSwitchAudit?.create) return null;
    try {
      return await prismaClient.deviceSwitchAudit.create({
        data: {
          sessionId,
          transactionId,
          phone,
          fromMacAddress,
          toMacAddress,
          ipAddress,
          verificationMethod,
          reason,
        },
      });
    } catch (error) {
      log.warn({ err: error, sessionId }, 'Failed to write DeviceSwitchAudit row');
      return null;
    }
  }

  async function provisionSession(sessionId) {
    const session = await prismaClient.session.findUnique({
      where: { id: sessionId },
      include: {
        package: {
          select: {
            id: true,
            code: true,
            name: true,
            durationMinutes: true,
            dataLimitMb: true,
            downloadSpeedKbps: true,
            uploadSpeedKbps: true,
            maxDevices: true,
          },
        },
      },
    });

    if (!session) {
      throw new NotFoundError(`Session ${sessionId} not found`);
    }

    // Idempotent guard: already provisioned or already ended sessions are never re-provisioned.
    if (session.status === 'ACTIVE') {
      log.debug({ sessionId }, 'Session already ACTIVE; skipping duplicate provisioning');
      return { provisioned: false, skipped: true, reason: 'already_active' };
    }

    if (session.status === 'EXPIRED' || session.status === 'REVOKED') {
      log.debug({ sessionId, status: session.status }, 'Session already terminal; skipping provisioning');
      return { provisioned: false, skipped: true, reason: 'terminal_status' };
    }

    await prismaClient.session.update({
      where: { id: session.id },
      data: {
        provisionAttempts: { increment: 1 },
      },
    });

    const targetRouter = await resolveSessionRouter(session.routerId);
    let routerResult;
    try {
      routerResult = await targetRouter.grantAccess({
        username: session.routerUsername,
        password: session.routerPassword,
        macAddress: session.macAddress,
        ipAddress: session.ipAddress,
        profileName: session.routerProfileName,
        durationMinutes: session.durationMinutes,
        graceSeconds: effectiveGraceSeconds(),
        dataLimitMb: session.package?.dataLimitMb ?? null,
        downloadSpeedKbps: session.package?.downloadSpeedKbps ?? null,
        uploadSpeedKbps: session.package?.uploadSpeedKbps ?? null,
        maxDevices: Math.max(1, Number(session.package?.maxDevices ?? 1)),
        comment: `session:${session.id}|tx:${session.transactionId}`,
      });
    } catch (error) {
      await prismaClient.session.update({
        where: { id: session.id },
        data: {
          provisionError: error.message?.slice(0, 500) || 'Router provisioning error',
        },
      });
      throw error;
    }

    // Start the paid clock only once MikroTik confirms access so router outages never shortchange users.
    const startsAt = new Date();
    const expiresAt = new Date(startsAt.getTime() + session.durationMinutes * 60_000);

    const updated = await prismaClient.session.update({
      where: { id: session.id },
      data: {
        status: 'ACTIVE',
        routerUserId: routerResult.routerUserId ?? session.routerUserId,
        startsAt,
        expiresAt,
        provisionError: null,
        ...(routerResult.loggedInImmediately ? { isOnline: true, lastSeenAt: startsAt } : {}),
      },
    });

    const remainingSeconds = computeRemainingSeconds(expiresAt, startsAt);

    realtime.emitSessionActive(session.transactionId, {
      transactionId: session.transactionId,
      sessionId: updated.id,
      status: 'ACTIVE',
      startsAt,
      expiresAt,
      remainingSeconds,
      loggedInImmediately: Boolean(routerResult.loggedInImmediately),
      // Returned to the subscribed captive-portal client so it can auto-POST to MikroTik's
      // link-login-only form whenever immediate server-side active login was skipped.
      routerLogin: {
        username: session.routerUsername,
        password: session.routerPassword,
      },
    });

    return {
      provisioned: true,
      session: updated,
      loggedInImmediately: Boolean(routerResult.loggedInImmediately),
    };
  }

  async function getCurrentSessionByMac(macAddress) {
    const session = await prismaClient.session.findFirst({
      where: {
        macAddress,
        status: { in: ['ACTIVE', 'PROVISIONING'] },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        package: {
          select: {
            id: true,
            code: true,
            name: true,
            durationMinutes: true,
            downloadSpeedKbps: true,
            uploadSpeedKbps: true,
            dataLimitMb: true,
            maxDevices: true,
          },
        },
      },
    });

    if (!session) {
      return null;
    }

    const now = new Date();
    if (
      session.status === 'ACTIVE' &&
      isSessionTimeExpired(session, now, effectiveGraceSeconds())
    ) {
      await expireSession(session, { reason: 'TIME_EXPIRED', now });
      return null;
    }

    const showSpeedOnPortal = await getShowSpeed();
    return formatPublicSession(session, now, evaluateSwitchEligibility(session, now), {
      showSpeedOnPortal,
    });
  }

  /**
   * R2 automatic portal detection on every portal open:
   *   1. ACTIVE session for MAC -> return ACTIVE (routerLogin included ONLY when caller
   *      presents a valid signed portal access cookie/token proving checkout/recovery/OTP)
   *   2. PAID transaction with PROVISIONING or missing Session -> auto-retry provisioning & return PROVISIONING
   *   3. Recent PENDING transaction for MAC -> return PENDING so portal resumes STK waiting screen
   *   4. Otherwise -> return NONE so portal displays packages
   */
  async function getPortalDeviceStatus({
    macAddress,
    ipAddress = null,
    verifyPortalAccess = null,
    authConfig = config.auth,
  }) {
    const now = new Date();
    const showSpeedOnPortal = await getShowSpeed();
    const hasVerifiedAccess = (target) =>
      typeof verifyPortalAccess === 'function' ? Boolean(verifyPortalAccess(target)) : false;

    const session = await prismaClient.session.findFirst({
      where: {
        macAddress,
        status: { in: ['ACTIVE', 'PROVISIONING'] },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        package: {
          select: {
            id: true,
            code: true,
            name: true,
            durationMinutes: true,
            downloadSpeedKbps: true,
            uploadSpeedKbps: true,
            dataLimitMb: true,
            maxDevices: true,
          },
        },
      },
    });

    let recentlyExpired = null;

    if (session) {
      if (
        session.status === 'ACTIVE' &&
        isSessionTimeExpired(session, now, effectiveGraceSeconds())
      ) {
        const expResult = await expireSession(session, { reason: 'TIME_EXPIRED', now });
        recentlyExpired = {
          sessionId: session.id,
          endedAt: expResult?.endedAt || session.expiresAt || now,
          expiresAt: session.expiresAt || null,
          reason: 'TIME_EXPIRED',
          packageName: session.package?.name || null,
        };
      } else if (session.status === 'ACTIVE') {
        let maskedVoucherCode = null;
        if (prismaClient.voucher?.findFirst) {
          const activeVoucher = await prismaClient.voucher
            .findFirst({
              where: { boundSessionId: session.id, source: 'PAYMENT', status: 'ACTIVE' },
              orderBy: { issuedAt: 'desc' },
              select: { codeLast4: true, codePrefix: true },
            })
            .catch(() => null);
          if (activeVoucher) {
            maskedVoucherCode = maskVoucherLast4(
              activeVoucher.codeLast4 || extractVoucherLast4(activeVoucher.codePrefix),
            );
          }
        }
        const canExposeRouterLogin = hasVerifiedAccess({
          sessionId: session.id,
          transactionId: session.transactionId,
        });
        return {
          state: 'ACTIVE',
          session: {
            ...formatPublicSession(session, now, evaluateSwitchEligibility(session, now), {
              showSpeedOnPortal,
            }),
            ...(maskedVoucherCode ? { maskedVoucherCode } : {}),
            hasRouterLogin: Boolean(session.routerUsername && session.routerPassword),
            ...(canExposeRouterLogin
              ? {
                  routerLogin: {
                    username: session.routerUsername,
                    password: session.routerPassword,
                  },
                }
              : {}),
          },
          transaction: null,
        };
      } else if (session.status === 'PROVISIONING') {
        if (ipAddress && ipAddress !== session.ipAddress) {
          await prismaClient.session
            .update({ where: { id: session.id }, data: { ipAddress } })
            .catch(() => {});
        }
        let retryTriggered = false;
        try {
          if (queues?.enqueueProvisionSession) {
            await queues.enqueueProvisionSession(
              { sessionId: session.id, transactionId: session.transactionId },
              { force: true },
            );
            retryTriggered = true;
          }
        } catch (error) {
          log.warn({ err: error, sessionId: session.id }, 'Failed to re-enqueue provisioning on portal open');
        }

        const provSocketToken =
          session.transactionId &&
          hasVerifiedAccess({ sessionId: session.id, transactionId: session.transactionId })
            ? signTransactionSocketToken({
                transactionId: session.transactionId,
                macAddress,
                secret: authConfig?.jwtSecret || null,
              })
            : null;

        return {
          state: 'PROVISIONING',
          retryTriggered,
          session: formatPublicSession(session, now, evaluateSwitchEligibility(session, now), {
            showSpeedOnPortal,
          }),
          transaction: session.transactionId
            ? {
                transactionId: session.transactionId,
                status: 'PAID',
                ...(provSocketToken ? { socketToken: provSocketToken } : {}),
              }
            : null,
        };
      }
    }

    // Case 2b: Transaction is PAID for this MAC, but no Session row exists yet (e.g. Redis outage).
    if (prismaClient.transaction?.findFirst) {
      const paidWithoutSession = await prismaClient.transaction.findFirst({
        where: {
          macAddress,
          status: 'PAID',
          session: null,
        },
        orderBy: { createdAt: 'desc' },
        include: {
          package: {
            select: {
              id: true,
              code: true,
              name: true,
              durationMinutes: true,
              downloadSpeedKbps: true,
              uploadSpeedKbps: true,
              dataLimitMb: true,
              maxDevices: true,
            },
          },
        },
      });

      if (paidWithoutSession) {
        const paidAtMs = new Date(paidWithoutSession.paidAt || paidWithoutSession.createdAt).getTime();
        const durationMs = Math.max(60, Number(paidWithoutSession.package?.durationMinutes || 60)) * 60_000;
        if (paidAtMs + durationMs > now.getTime()) {
          let retryTriggered = false;
          try {
            if (queues?.enqueueAuthorizeSession) {
              await queues.enqueueAuthorizeSession(
                { transactionId: paidWithoutSession.id },
                { force: true },
              );
              retryTriggered = true;
            }
          } catch (error) {
            log.warn(
              { err: error, transactionId: paidWithoutSession.id },
              'Failed to re-enqueue authorize-session on portal open',
            );
          }

          const paidSocketToken = hasVerifiedAccess({ transactionId: paidWithoutSession.id })
            ? signTransactionSocketToken({
                transactionId: paidWithoutSession.id,
                macAddress,
                secret: authConfig?.jwtSecret || null,
              })
            : null;

          return {
            state: 'PROVISIONING',
            retryTriggered,
            session: null,
            transaction: {
              transactionId: paidWithoutSession.id,
              status: 'PAID',
              amountKes: paidWithoutSession.amountKes,
              mpesaReceiptNumber: paidWithoutSession.mpesaReceiptNumber,
              paidAt: paidWithoutSession.paidAt,
              createdAt: paidWithoutSession.createdAt,
              ...(paidSocketToken ? { socketToken: paidSocketToken } : {}),
              package: projectPublicPackage(paidWithoutSession.package, { showSpeedOnPortal }),
            },
          };
        }
      }

      // Case 3: Recent PENDING M-Pesa transaction for this MAC -> resume waiting screen.
      const stkTimeoutMs = mpesaConfig?.stkPendingTimeoutMs || 300_000;
      const pendingCutoff = new Date(now.getTime() - stkTimeoutMs);
      const pendingTx = await prismaClient.transaction.findFirst({
        where: {
          macAddress,
          status: 'PENDING',
          createdAt: { gte: pendingCutoff },
        },
        orderBy: { createdAt: 'desc' },
        include: {
          package: {
            select: {
              id: true,
              code: true,
              name: true,
              durationMinutes: true,
              downloadSpeedKbps: true,
              uploadSpeedKbps: true,
              dataLimitMb: true,
              maxDevices: true,
            },
          },
        },
      });

      if (pendingTx) {
        const pendingSocketToken = hasVerifiedAccess({ transactionId: pendingTx.id })
          ? signTransactionSocketToken({
              transactionId: pendingTx.id,
              macAddress,
              secret: authConfig?.jwtSecret || null,
            })
          : null;

        return {
          state: 'PENDING',
          session: null,
          transaction: {
            transactionId: pendingTx.id,
            checkoutRequestId: pendingTx.checkoutRequestId,
            status: 'PENDING',
            amountKes: pendingTx.amountKes,
            createdAt: pendingTx.createdAt,
            expiresAt: new Date(new Date(pendingTx.createdAt).getTime() + stkTimeoutMs),
            ...(pendingSocketToken ? { socketToken: pendingSocketToken } : {}),
            package: projectPublicPackage(pendingTx.package, { showSpeedOnPortal }),
          },
        };
      }
    }

    if (!recentlyExpired && prismaClient.session?.findFirst) {
      const cutoff24h = new Date(now.getTime() - 24 * 60 * 60_000);
      const latestEnded = await prismaClient.session
        .findFirst({
          where: {
            macAddress,
            status: 'EXPIRED',
          },
          orderBy: { createdAt: 'desc' },
          include: {
            package: { select: { name: true } },
          },
        })
        .catch(() => null);
      const endedTs = latestEnded?.endedAt || latestEnded?.expiresAt || null;
      if (latestEnded && (!endedTs || new Date(endedTs) >= cutoff24h)) {
        recentlyExpired = {
          sessionId: latestEnded.id,
          endedAt: latestEnded.endedAt || latestEnded.expiresAt || null,
          expiresAt: latestEnded.expiresAt || null,
          reason: latestEnded.endedReason || 'TIME_EXPIRED',
          packageName: latestEnded.package?.name || null,
        };
      }
    }

    if (recentlyExpired) {
      return {
        state: 'EXPIRED',
        expiredSession: recentlyExpired,
        session: null,
        transaction: null,
      };
    }

    return {
      state: 'NONE',
      session: null,
      transaction: null,
    };
  }

  /**
   * R2 "I already paid" recovery:
   * Accepts a phone number OR M-Pesa receipt code, verifies the transaction is PAID with
   * remaining time, and enforces R1 single-device binding:
   *   - Same MAC -> restores/provisions immediately without paying again.
   *   - Different MAC (other device or randomized phone MAC) -> refuses with 409
   *     SESSION_BOUND_TO_OTHER_DEVICE and switch-device eligibility metadata so the customer
   *     can verify their phone via SMS OTP and move the binding cleanly.
   */
  async function recoverPaidAccess({
    identifier = null,
    phone = null,
    mpesaReceiptNumber = null,
    macAddress,
    ipAddress = null,
  }) {
    const now = new Date();
    let resolvedPhone = phone || null;
    let resolvedReceipt = mpesaReceiptNumber || null;

    if (!resolvedPhone && !resolvedReceipt && identifier) {
      const normalizedPhone = normalizeKenyanPhone(identifier);
      if (normalizedPhone) {
        resolvedPhone = normalizedPhone;
      } else {
        resolvedReceipt = String(identifier).trim().toUpperCase();
      }
    }

    const pkgSelect = {
      id: true,
      code: true,
      name: true,
      durationMinutes: true,
      downloadSpeedKbps: true,
      uploadSpeedKbps: true,
      dataLimitMb: true,
      maxDevices: true,
      routerProfileName: true,
    };

    let transaction = null;
    let fallbackExpiredOrRevoked = null;
    let fallbackPending = null;

    if (resolvedReceipt) {
      transaction = await prismaClient.transaction.findUnique({
        where: { mpesaReceiptNumber: resolvedReceipt },
        include: { package: { select: pkgSelect }, session: true },
      });
    } else if (resolvedPhone) {
      const candidates = await prismaClient.transaction.findMany({
        where: { phone: resolvedPhone },
        orderBy: { createdAt: 'desc' },
        take: 15,
        include: { package: { select: pkgSelect }, session: true },
      });

      for (const tx of candidates) {
        if (tx.status === 'PENDING' && !fallbackPending) {
          const stkTimeoutMs = mpesaConfig?.stkPendingTimeoutMs || 300_000;
          if (new Date(tx.createdAt).getTime() + stkTimeoutMs > now.getTime()) {
            fallbackPending = tx;
          }
          continue;
        }
        if (tx.status !== 'PAID') continue;

        const sess = tx.session;
        if (sess) {
          if (sess.status === 'REVOKED' || sess.status === 'EXPIRED') {
            if (!fallbackExpiredOrRevoked) fallbackExpiredOrRevoked = tx;
            continue;
          }
          if (
            sess.status === 'ACTIVE' &&
            isSessionTimeExpired(sess, now, effectiveGraceSeconds())
          ) {
            await expireSession(sess, { reason: 'TIME_EXPIRED', now });
            if (!fallbackExpiredOrRevoked) fallbackExpiredOrRevoked = tx;
            continue;
          }
          transaction = tx;
          break;
        } else {
          const paidAtMs = new Date(tx.paidAt || tx.createdAt).getTime();
          const durationMs = Math.max(1, Number(tx.package?.durationMinutes || 60)) * 60_000;
          if (paidAtMs + durationMs > now.getTime()) {
            transaction = tx;
            break;
          }
          if (!fallbackExpiredOrRevoked) fallbackExpiredOrRevoked = tx;
        }
      }

      if (!transaction) {
        if (fallbackPending) {
          throw new AppError(
            'Your M-Pesa payment is still awaiting confirmation. Please complete the PIN prompt on your phone.',
            {
              statusCode: 409,
              code: 'PAYMENT_PENDING',
              details: { transactionId: fallbackPending.id },
            },
          );
        }
        if (fallbackExpiredOrRevoked) {
          throw new AppError(
            'Your previous WiFi pass has already expired or ended. Choose a package to reconnect.',
            { statusCode: 409, code: 'SESSION_EXPIRED' },
          );
        }
      }
    }

    if (!transaction) {
      throw new NotFoundError(
        'No active paid WiFi pass was found for that phone number or M-Pesa receipt.',
      );
    }

    if (transaction.status === 'PENDING') {
      throw new AppError(
        'This M-Pesa payment is still pending confirmation. Enter your PIN or wait a moment.',
        {
          statusCode: 409,
          code: 'PAYMENT_PENDING',
          details: { transactionId: transaction.id },
        },
      );
    }

    if (transaction.status !== 'PAID') {
      throw new ConflictError('That payment did not complete successfully, so no WiFi pass was created.');
    }

    let session = transaction.session;
    if (session) {
      if (session.status === 'REVOKED') {
        throw new ConflictError('This WiFi pass was revoked and can no longer be used.');
      }
      if (
        session.status === 'EXPIRED' ||
        (session.status === 'ACTIVE' &&
          isSessionTimeExpired(session, now, effectiveGraceSeconds()))
      ) {
        if (session.status === 'ACTIVE') {
          await expireSession(session, { reason: 'TIME_EXPIRED', now });
        }
        throw new AppError('This WiFi pass has already expired.', {
          statusCode: 409,
          code: 'SESSION_EXPIRED',
        });
      }
    } else {
      const paidAtMs = new Date(transaction.paidAt || transaction.createdAt).getTime();
      const durationMs = Math.max(1, Number(transaction.package?.durationMinutes || 60)) * 60_000;
      if (paidAtMs + durationMs <= now.getTime()) {
        throw new AppError('This WiFi pass has already expired.', {
          statusCode: 409,
          code: 'SESSION_EXPIRED',
        });
      }
    }

    const boundMac = session?.macAddress || transaction.macAddress;

    // Same device MAC -> restore or trigger provisioning immediately without counting as a switch.
    if (boundMac === macAddress) {
      const showSpeedOnPortal = await getShowSpeed();
      if (session && session.status === 'ACTIVE') {
        return {
          outcome: 'CONNECTED',
          ...formatPublicSession(
            { ...session, package: transaction.package },
            now,
            evaluateSwitchEligibility(session, now),
            { showSpeedOnPortal },
          ),
          routerLogin: {
            username: session.routerUsername,
            password: session.routerPassword,
          },
        };
      }

      let retryTriggered = false;
      try {
        if (session && queues?.enqueueProvisionSession) {
          await queues.enqueueProvisionSession(
            { sessionId: session.id, transactionId: transaction.id },
            { force: true },
          );
          retryTriggered = true;
        } else if (!session && queues?.enqueueAuthorizeSession) {
          await queues.enqueueAuthorizeSession(
            { transactionId: transaction.id },
            { force: true },
          );
          retryTriggered = true;
        }
      } catch (error) {
        log.warn({ err: error, transactionId: transaction.id }, 'Failed to re-enqueue provisioning in recover');
      }

      return {
        outcome: 'PROVISIONING',
        retryTriggered,
        transactionId: transaction.id,
        sessionId: session?.id || null,
        status: 'PROVISIONING',
        macAddress,
        mpesaReceiptNumber: transaction.mpesaReceiptNumber,
        package: projectPublicPackage(transaction.package, { showSpeedOnPortal }),
      };
    }

    // Different MAC -> refuse immediate access; ensure a Session record exists so SMS switch-device can target it.
    if (!session) {
      const creds = generateRouterCredentials();
      session = await prismaClient.session.create({
        data: {
          transactionId: transaction.id,
          customerId: transaction.customerId,
          packageId: transaction.packageId,
          macAddress: transaction.macAddress,
          ipAddress: transaction.ipAddress,
          routerUsername: creds.routerUsername,
          routerPassword: creds.routerPassword,
          routerProfileName: transaction.package?.routerProfileName || 'default',
          durationMinutes: transaction.package?.durationMinutes || 60,
          status: 'PROVISIONING',
        },
      });
    }

    const eligibility = evaluateSwitchEligibility(session, now);
    const remainingSeconds =
      session.status === 'ACTIVE'
        ? computeRemainingSeconds(session.expiresAt, now)
        : (session.durationMinutes || 0) * 60;

    throw new AppError(
      'This paid WiFi pass is already bound to another device. Verify your M-Pesa phone number with an SMS code to switch it to this device.',
      {
        statusCode: 409,
        code: 'SESSION_BOUND_TO_OTHER_DEVICE',
        details: {
          sessionId: session.id,
          transactionId: transaction.id,
          maskedPhone: maskPhoneNumber(transaction.phone),
          maskedBoundMac: maskMacAddress(boundMac),
          packageName: transaction.package?.name || null,
          expiresAt: session.expiresAt,
          remainingSeconds,
          ...eligibility,
          macRandomizationHint: true,
        },
      },
    );
  }

  /**
   * R1 Switch Device — Step 1: Verify owner phone, enforce switch limit & cool-down,
   * store hashed 6-digit OTP, and send code via the pluggable SMS interface.
   */
  async function requestDeviceSwitch({ sessionId, phone, newMacAddress, ipAddress = null }) {
    const now = new Date();
    const session = await prismaClient.session.findUnique({
      where: { id: sessionId },
      include: {
        transaction: { select: { id: true, phone: true, status: true } },
        customer: { select: { id: true, phone: true } },
        package: { select: { id: true, name: true, maxDevices: true } },
      },
    });

    if (!session) {
      throw new NotFoundError('WiFi session not found');
    }

    if (session.status === 'EXPIRED' || session.status === 'REVOKED') {
      throw new ConflictError('This WiFi session has already expired or been revoked');
    }

    if (
      session.status === 'ACTIVE' &&
      isSessionTimeExpired(session, now, effectiveGraceSeconds())
    ) {
      await expireSession(session, { reason: 'TIME_EXPIRED', now });
      throw new AppError('This WiFi session has already expired.', {
        statusCode: 409,
        code: 'SESSION_EXPIRED',
      });
    }

    const ownerPhone = session.transaction?.phone || session.customer?.phone || null;
    if (!ownerPhone) {
      throw new ForbiddenError('This session does not have a verified phone number for device switching');
    }

    if (ownerPhone !== phone) {
      throw new ForbiddenError('Phone number does not match the payment for this WiFi pass');
    }

    if (session.macAddress === newMacAddress) {
      throw new ConflictError('This device is already connected to that WiFi session');
    }

    // Refuse moving onto a MAC that already owns another live session.
    const existingOnTarget = await prismaClient.session.findFirst({
      where: {
        macAddress: newMacAddress,
        OR: [
          { status: 'PROVISIONING' },
          { status: 'ACTIVE', expiresAt: { gt: now } },
          { status: 'ACTIVE', expiresAt: null },
        ],
      },
      select: { id: true },
    });
    if (existingOnTarget && existingOnTarget.id !== session.id) {
      throw new ConflictError('This device already has an active WiFi session');
    }

    const eligibility = evaluateSwitchEligibility(session, now);
    if (!eligibility.canSwitchDevice) {
      if (eligibility.switchBlockedReason === 'SWITCH_LIMIT_REACHED') {
        throw new AppError(
          `This WiFi pass has reached its maximum of ${eligibility.maxSwitches} device switch${eligibility.maxSwitches === 1 ? '' : 'es'}.`,
          {
            statusCode: 403,
            code: 'SWITCH_LIMIT_REACHED',
            details: eligibility,
          },
        );
      }
      throw new AppError(
        `Please wait ${eligibility.cooldownRemainingSeconds} seconds before switching this session again.`,
        {
          statusCode: 429,
          code: 'SWITCH_COOLDOWN_ACTIVE',
          details: {
            ...eligibility,
            retryAfterSeconds: eligibility.cooldownRemainingSeconds,
          },
        },
      );
    }

    // Invalidate any prior open OTP challenges for this session.
    if (prismaClient.deviceSwitchOtp?.updateMany) {
      await prismaClient.deviceSwitchOtp.updateMany({
        where: { sessionId: session.id, consumedAt: null },
        data: { consumedAt: now },
      });
    }

    const challengeId = crypto.randomUUID();
    const otpCode = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashSwitchOtp(challengeId, otpCode);
    const ttlSeconds = effectiveSwitchConfig.otpTtlSeconds;
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

    await prismaClient.deviceSwitchOtp.create({
      data: {
        id: challengeId,
        sessionId: session.id,
        phone: ownerPhone,
        fromMacAddress: session.macAddress,
        toMacAddress: newMacAddress,
        codeHash,
        attempts: 0,
        maxAttempts: effectiveSwitchConfig.otpMaxAttempts,
        expiresAt,
      },
    });

    const brand = portalConfig?.brandName || config.portal.brandName || 'WiFi Hotspot';
    const ttlMinutes = Math.max(1, Math.round(ttlSeconds / 60));

    if (resolvedNotifications?.sendDeviceSwitchOtp) {
      await resolvedNotifications.sendDeviceSwitchOtp({
        sessionId: session.id,
        transactionId: session.transactionId,
        challengeId,
        phone: ownerPhone,
        otpCode,
        ttlMinutes,
        ipAddress,
      });
    } else {
      const smsText = `Your ${brand} device-switch code is ${otpCode}. Valid for ${ttlMinutes} min. Do not share this code.`;
      await sms.sendSms({
        to: ownerPhone,
        message: smsText,
        category: 'device_switch_otp',
        metadata: {
          sessionId: session.id,
          challengeId,
          ipAddress,
        },
      });
    }

    log.info(
      {
        sessionId: session.id,
        challengeId,
        phone: maskPhoneNumber(ownerPhone),
        fromMac: session.macAddress,
        toMac: newMacAddress,
      },
      'Issued SMS OTP for WiFi session device switch',
    );

    return {
      challengeId,
      sessionId: session.id,
      maskedPhone: maskPhoneNumber(ownerPhone),
      expiresAt,
      expiresInSeconds: ttlSeconds,
      switchesUsed: eligibility.switchesUsed,
      maxSwitches: eligibility.maxSwitches,
      switchesRemaining: eligibility.switchesRemaining,
    };
  }

  /**
   * R1 Switch Device — Step 2: Verify the 6-digit SMS code, enforce limits & cool-down again,
   * move the router MAC binding (disconnecting the previous device), update session counters,
   * and write an immutable DeviceSwitchAudit entry.
   */
  async function verifyDeviceSwitch({ challengeId, code, macAddress, ipAddress = null }) {
    const now = new Date();
    const challenge = await prismaClient.deviceSwitchOtp.findUnique({
      where: { id: challengeId },
      include: {
        session: {
          include: {
            package: {
              select: {
                id: true,
                code: true,
                name: true,
                durationMinutes: true,
                downloadSpeedKbps: true,
                uploadSpeedKbps: true,
                dataLimitMb: true,
                maxDevices: true,
              },
            },
          },
        },
      },
    });

    if (!challenge || !challenge.session) {
      throw new NotFoundError('Verification code challenge was not found. Request a new SMS code.');
    }

    if (challenge.consumedAt) {
      throw new AppError('This verification code has already been used or superseded. Request a new code.', {
        statusCode: 409,
        code: 'OTP_ALREADY_USED',
      });
    }

    if (new Date(challenge.expiresAt) <= now) {
      throw new AppError('This verification code has expired. Request a new SMS code.', {
        statusCode: 410,
        code: 'OTP_EXPIRED',
      });
    }

    if (challenge.toMacAddress !== macAddress) {
      throw new ForbiddenError('This verification code was requested for a different device.');
    }

    if (challenge.attempts >= challenge.maxAttempts) {
      throw new AppError('Too many incorrect code attempts. Please request a new SMS code.', {
        statusCode: 429,
        code: 'OTP_MAX_ATTEMPTS',
      });
    }

    const expectedHash = hashSwitchOtp(challenge.id, code);
    if (!safeEqualHex(expectedHash, challenge.codeHash)) {
      const nextAttempts = challenge.attempts + 1;
      const locked = nextAttempts >= challenge.maxAttempts;
      await prismaClient.deviceSwitchOtp.update({
        where: { id: challenge.id },
        data: {
          attempts: nextAttempts,
          ...(locked ? { consumedAt: now } : {}),
        },
      });

      if (locked) {
        throw new AppError('Too many incorrect code attempts. Please request a new SMS code.', {
          statusCode: 429,
          code: 'OTP_MAX_ATTEMPTS',
        });
      }

      throw new AppError('Invalid verification code. Please check your SMS and try again.', {
        statusCode: 400,
        code: 'INVALID_OTP',
        details: {
          attemptsRemaining: challenge.maxAttempts - nextAttempts,
        },
      });
    }

    const session = challenge.session;
    if (session.status === 'EXPIRED' || session.status === 'REVOKED') {
      throw new ConflictError('This WiFi session has already expired or been revoked');
    }
    if (
      session.status === 'ACTIVE' &&
      isSessionTimeExpired(session, now, effectiveGraceSeconds())
    ) {
      await expireSession(session, { reason: 'TIME_EXPIRED', now });
      throw new AppError('This WiFi session has already expired.', {
        statusCode: 409,
        code: 'SESSION_EXPIRED',
      });
    }

    // Re-check limits & cool-down right before moving the binding to prevent concurrent bypass.
    const eligibility = evaluateSwitchEligibility(session, now);
    if (!eligibility.canSwitchDevice) {
      const statusCode = eligibility.switchBlockedReason === 'SWITCH_COOLDOWN_ACTIVE' ? 429 : 403;
      throw new AppError('This session cannot be switched right now.', {
        statusCode,
        code: eligibility.switchBlockedReason,
        details: eligibility,
      });
    }

    // Atomically consume the OTP challenge so concurrent calls cannot replay the same code.
    if (prismaClient.deviceSwitchOtp.updateMany) {
      const consumed = await prismaClient.deviceSwitchOtp.updateMany({
        where: { id: challenge.id, consumedAt: null },
        data: { consumedAt: now },
      });
      if (consumed && typeof consumed.count === 'number' && consumed.count === 0) {
        throw new AppError('This verification code has already been used.', {
          statusCode: 409,
          code: 'OTP_ALREADY_USED',
        });
      }
    } else {
      await prismaClient.deviceSwitchOtp.update({
        where: { id: challenge.id },
        data: { consumedAt: now },
      });
    }

    const oldMacAddress = session.macAddress;
    let routerResult = { routerUserId: session.routerUserId, loggedInImmediately: false };

    if (session.status === 'ACTIVE') {
      const targetRouter = await resolveSessionRouter(session.routerId);
      routerResult = await targetRouter.updateDeviceBinding({
        routerUserId: session.routerUserId,
        username: session.routerUsername,
        password: session.routerPassword,
        oldMacAddress,
        newMacAddress: macAddress,
        ipAddress,
      });
    }

    const updatedSession = await prismaClient.session.update({
      where: { id: session.id },
      data: {
        macAddress,
        ipAddress: ipAddress ?? session.ipAddress,
        routerUserId: routerResult.routerUserId ?? session.routerUserId,
        switchCount: (session.switchCount || 0) + 1,
        lastSwitchedAt: now,
      },
    });

    // Keep active post-payment voucher MAC bindings synchronized with the switched device.
    if (prismaClient.voucher?.updateMany) {
      await prismaClient.voucher
        .updateMany({
          where: {
            boundSessionId: session.id,
            source: 'PAYMENT',
            status: 'ACTIVE',
          },
          data: { boundMacAddress: macAddress },
        })
        .catch((err) => {
          log.warn({ err, sessionId: session.id }, 'Failed to sync payment voucher MAC after device switch');
        });
    }

    if (session.status === 'PROVISIONING') {
      try {
        await provisionSession(session.id);
      } catch {
        if (queues?.enqueueProvisionSession) {
          await queues
            .enqueueProvisionSession(
              { sessionId: session.id, transactionId: session.transactionId },
              { force: true },
            )
            .catch(() => {});
        }
      }
    }

    if (session.customerId && prismaClient.customer?.update) {
      await prismaClient.customer
        .update({
          where: { id: session.customerId },
          data: { lastMacAddress: macAddress },
        })
        .catch((err) => {
          log.warn({ err, customerId: session.customerId }, 'Failed to update customer lastMacAddress');
        });
    }

    await recordSwitchAudit({
      sessionId: session.id,
      transactionId: session.transactionId,
      phone: challenge.phone,
      fromMacAddress: oldMacAddress,
      toMacAddress: macAddress,
      ipAddress,
      verificationMethod: 'sms_otp',
      reason: 'device_switch',
    });

    const refreshed =
      (await prismaClient.session.findUnique({
        where: { id: session.id },
        include: { package: true },
      })) || { ...updatedSession, package: session.package };

    const nextPolicy = evaluateSwitchEligibility(refreshed, now);

    log.info(
      {
        sessionId: session.id,
        fromMac: oldMacAddress,
        toMac: macAddress,
        switchCount: refreshed.switchCount,
        maxSwitches: nextPolicy.maxSwitches,
      },
      'Completed SMS-verified device switch for WiFi session',
    );

    const showSpeedOnPortal = await getShowSpeed();
    return {
      ...formatPublicSession({ ...refreshed, package: session.package }, now, nextPolicy, {
        showSpeedOnPortal,
      }),
      loggedInImmediately: Boolean(routerResult.loggedInImmediately),
      routerLogin: {
        username: session.routerUsername,
        password: session.routerPassword,
      },
    };
  }

  /**
   * Re-bind an active paid session to a device's current MAC/IP after MAC randomization
   * or DHCP lease changes. Requires the private M-Pesa receipt number to prevent session hijacking.
   */
  async function reconnectSession({ mpesaReceiptNumber, phone = null, macAddress, ipAddress = null }) {
    const transaction = await prismaClient.transaction.findUnique({
      where: { mpesaReceiptNumber },
      include: {
        package: {
          select: {
            id: true,
            code: true,
            name: true,
            durationMinutes: true,
            downloadSpeedKbps: true,
            uploadSpeedKbps: true,
            dataLimitMb: true,
            maxDevices: true,
          },
        },
        session: true,
      },
    });

    if (!transaction) {
      throw new NotFoundError('No payment found for that M-Pesa receipt number');
    }

    if (phone && transaction.phone !== phone) {
      throw new ForbiddenError('Phone number does not match the M-Pesa receipt');
    }

    if (transaction.status !== 'PAID' || !transaction.session) {
      throw new ConflictError('This payment does not have an active WiFi session');
    }

    const session = transaction.session;
    const now = new Date();

    if (session.status === 'EXPIRED' || session.status === 'REVOKED') {
      throw new ConflictError('This WiFi session has already expired or been revoked');
    }

    if (session.status === 'PROVISIONING') {
      const oldMac = session.macAddress;
      await prismaClient.session.update({
        where: { id: session.id },
        data: {
          macAddress,
          ...(ipAddress ? { ipAddress } : {}),
        },
      });

      if (oldMac !== macAddress) {
        await recordSwitchAudit({
          sessionId: session.id,
          transactionId: transaction.id,
          phone: transaction.phone,
          fromMacAddress: oldMac,
          toMacAddress: macAddress,
          ipAddress,
          verificationMethod: 'receipt_reconnect',
          reason: 'receipt_reconnect',
        });
      }

      await queues.enqueueProvisionSession({
        sessionId: session.id,
        transactionId: transaction.id,
      });

      const showSpeedOnPortal = await getShowSpeed();
      return {
        ...formatPublicSession({ ...session, macAddress, package: transaction.package }, now, null, {
          showSpeedOnPortal,
        }),
        loggedInImmediately: false,
      };
    }

    if (session.expiresAt && isSessionTimeExpired(session, now, effectiveGraceSeconds())) {
      await expireSession(session, { reason: 'TIME_EXPIRED', now });
      throw new ConflictError('This WiFi session has expired');
    }

    const oldMacAddress = session.macAddress;
    const targetRouter = await resolveSessionRouter(session.routerId);
    const routerResult = await targetRouter.updateDeviceBinding({
      routerUserId: session.routerUserId,
      username: session.routerUsername,
      password: session.routerPassword,
      oldMacAddress,
      newMacAddress: macAddress,
      ipAddress,
    });

    const macChanged = oldMacAddress !== macAddress;
    const updatedSession = await prismaClient.session.update({
      where: { id: session.id },
      data: {
        macAddress,
        ipAddress: ipAddress ?? session.ipAddress,
        routerUserId: routerResult.routerUserId ?? session.routerUserId,
        ...(macChanged ? { switchCount: (session.switchCount || 0) + 1, lastSwitchedAt: now } : {}),
      },
    });

    if (macChanged) {
      await recordSwitchAudit({
        sessionId: session.id,
        transactionId: transaction.id,
        phone: transaction.phone,
        fromMacAddress: oldMacAddress,
        toMacAddress: macAddress,
        ipAddress,
        verificationMethod: 'receipt_reconnect',
        reason: 'receipt_reconnect',
      });
    }

    // Update customer's last known MAC (best-effort) so portal recognition stays fresh.
    try {
      await prismaClient.customer.update({
        where: { id: transaction.customerId },
        data: { lastMacAddress: macAddress },
      });
    } catch (error) {
      log.warn({ err: error, customerId: transaction.customerId }, 'Failed to update customer lastMacAddress');
    }

    const showSpeedOnPortal = await getShowSpeed();
    return {
      ...formatPublicSession({ ...updatedSession, package: transaction.package }, now, null, {
        showSpeedOnPortal,
      }),
      loggedInImmediately: Boolean(routerResult.loggedInImmediately),
      routerLogin: {
        username: session.routerUsername,
        password: session.routerPassword,
      },
    };
  }

  async function revokeSession(sessionId, { reason = null } = {}) {
    const session = await prismaClient.session.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundError('Session not found');
    }

    if (session.status === 'EXPIRED' || session.status === 'REVOKED') {
      return {
        revoked: false,
        alreadyEnded: true,
        sessionId: session.id,
        status: session.status,
      };
    }

    const targetRouter = await resolveSessionRouter(session.routerId);
    await targetRouter.revokeAccess({
      routerUserId: session.routerUserId,
      username: session.routerUsername,
      macAddress: session.macAddress,
      ipAddress: session.ipAddress || null,
    });

    const endedAt = new Date();
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : null;
    await prismaClient.session.update({
      where: { id: session.id },
      data: {
        status: 'REVOKED',
        isOnline: false,
        isSuspendedForTether: false,
        tetherSuspendedAt: null,
        tetherSuspendedUntil: null,
        endedAt,
        endedReason: 'REVOKED',
        ...(cleanReason ? { revokeReason: cleanReason } : {}),
      },
    });

    if (prismaClient.voucher?.updateMany) {
      await prismaClient.voucher
        .updateMany({
          where: { boundSessionId: session.id, source: 'PAYMENT', status: 'ACTIVE' },
          data: { status: 'REVOKED', revokedAt: endedAt, revokedReason: cleanReason || 'Session revoked' },
        })
        .catch(() => {});
    }

    if (typeof invalidateCache === 'function') {
      await invalidateCache().catch(() => {});
    }
    await removeSessionFromPresenceSnapshot(session.id).catch(() => {});

    realtime.emitSessionExpired(session.transactionId, {
      transactionId: session.transactionId,
      sessionId: session.id,
      macAddress: session.macAddress || null,
      status: 'REVOKED',
      reason: 'REVOKED',
      endedAt,
    });

    return {
      revoked: true,
      alreadyEnded: false,
      sessionId: session.id,
      status: 'REVOKED',
      endedAt,
      revokeReason: cleanReason,
    };
  }

  /**
   * Periodic background reconciliation:
   * 1. Marks elapsed ACTIVE sessions EXPIRED and cleans stale router user entries
   *    (RouterOS limit-uptime already enforced cutoff in hardware).
   * 2. Self-heals stuck PROVISIONING sessions (e.g. if Redis blipped right after a PAID callback).
   */
  async function reconcileSessions({
    batchSize = 100,
    stuckProvisioningAgeMs = 60_000,
    maxAutoRecoveryAttempts = 5,
    now = new Date(),
  } = {}) {
    const graceMs = effectiveGraceSeconds() * 1000;
    const expiryCutoff = new Date(now.getTime() - graceMs);

    const expiredSessions = await prismaClient.session.findMany({
      where: {
        status: 'ACTIVE',
        expiresAt: { lte: expiryCutoff },
      },
      take: batchSize,
      orderBy: { expiresAt: 'asc' },
      include: {
        customer: { select: { id: true, phone: true } },
        transaction: { select: { id: true, phone: true } },
        package: { select: { id: true, code: true, name: true } },
      },
    });

    let expiredCount = 0;
    let routerCleanupErrors = 0;

    for (const session of expiredSessions) {
      const outcome = await expireSession(session, { reason: 'TIME_EXPIRED', now });
      if (outcome?.routerCleanupError) {
        routerCleanupErrors += 1;
      }
      if (outcome?.expired) {
        expiredCount += 1;
      }
    }

    const stuckCutoff = new Date(now.getTime() - stuckProvisioningAgeMs);
    const stuckProvisioning = await prismaClient.session.findMany({
      where: {
        status: 'PROVISIONING',
        createdAt: { lte: stuckCutoff },
        provisionAttempts: { lt: maxAutoRecoveryAttempts },
      },
      take: batchSize,
      orderBy: { createdAt: 'asc' },
      select: { id: true, transactionId: true },
    });

    let recoveredCount = 0;
    for (const session of stuckProvisioning) {
      try {
        await queues.enqueueProvisionSession({
          sessionId: session.id,
          transactionId: session.transactionId,
        });
        recoveredCount += 1;
      } catch (error) {
        log.warn(
          { err: error, sessionId: session.id },
          'Failed to re-enqueue stuck PROVISIONING session during reconciliation',
        );
      }
    }

    if (expiredCount > 0 || recoveredCount > 0) {
      log.info(
        { expiredCount, routerCleanupErrors, recoveredCount },
        'Session reconciliation sweep completed',
      );
    }

    return { expiredCount, routerCleanupErrors, recoveredCount };
  }

  return {
    evaluateSwitchEligibility,
    expireSession,
    provisionSession,
    getCurrentSessionByMac,
    getPortalDeviceStatus,
    recoverPaidAccess,
    requestDeviceSwitch,
    verifyDeviceSwitch,
    reconnectSession,
    revokeSession,
    reconcileSessions,
  };
}

export const sessionService = createSessionService();
export default sessionService;
