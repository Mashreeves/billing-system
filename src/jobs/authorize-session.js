import crypto from 'node:crypto';
import { Worker } from 'bullmq';
import { config } from '../config/index.js';
import { NotFoundError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { logRedisErrorThrottled } from '../lib/redis.js';
import { notificationService } from '../services/notification.service.js';
import { createRouterManager, routerManager, routerService } from '../services/router.js';
import { createVoucherService, voucherService as defaultVoucherService } from '../services/voucher.service.js';
import { realtimeEvents } from '../sockets/index.js';
import { buildBullConnectionOptions, QUEUE_NAMES } from './queues.js';

function generateRouterCredentials() {
  return {
    routerUsername: `wf_${crypto.randomBytes(5).toString('hex')}`,
    routerPassword: crypto.randomBytes(8).toString('hex'),
  };
}

/**
 * Idempotent processor for the "authorize-session" BullMQ job.
 * Given a PAID transactionId:
 *   1. Guarantees at most one Session ever exists per PAID transaction — OR if the device
 *      already has an ACTIVE session ("Add time" purchase), extends that same session.
 *   2. Calls services/router.js (mock router in dev, MikroTik in prod) to grant/extend access.
 *   3. Issues AT MOST ONE cryptographically random post-payment Voucher (source = PAYMENT)
 *      linked uniquely to transactionId (duplicate callbacks/retries never create a second).
 *   4. Emits Socket.IO session:active ONCE (including the newly issued voucher code) and sends
 *      a non-blocking receipt SMS containing the code (redacted in sms_notifications storage).
 */
export function createAuthorizeSessionProcessor({
  prismaClient = prisma,
  router = routerService,
  manager = null,
  notifications = null,
  vouchers = null,
  realtime = realtimeEvents,
  log = logger,
} = {}) {
  const effectiveManager =
    manager ||
    (router === routerService
      ? routerManager
      : prismaClient?.router?.findUnique
        ? createRouterManager({ prismaClient, defaultRouter: router, log })
        : null);
  const resolvedNotifications =
    notifications || (prismaClient === prisma ? notificationService : null);
  const resolvedVouchers =
    vouchers ||
    (prismaClient === prisma
      ? defaultVoucherService
      : prismaClient?.voucher?.create
        ? createVoucherService({ prismaClient, notifications: resolvedNotifications, log })
        : null);

  async function resolveRouter(routerId) {
    if (routerId && effectiveManager?.getRouterById) {
      return effectiveManager.getRouterById(routerId);
    }
    return router;
  }

  async function ensurePaymentVoucher(transaction, session) {
    if (!resolvedVouchers?.issuePaymentVoucherForTransaction) return null;
    try {
      return await resolvedVouchers.issuePaymentVoucherForTransaction({ transaction, session });
    } catch (error) {
      // Never lose network access if voucher creation hits an unexpected error; log without secrets.
      log.error(
        { err: error.message, transactionId: transaction.id, sessionId: session?.id },
        'Failed to issue post-payment voucher code',
      );
      return null;
    }
  }

  return async function processAuthorizeSessionJob(job) {
    const { transactionId } = job.data;

    const transaction = await prismaClient.transaction.findUnique({
      where: { id: transactionId },
      include: {
        package: true,
        session: true,
      },
    });

    if (!transaction) {
      throw new NotFoundError(`Transaction ${transactionId} not found`);
    }

    if (transaction.status !== 'PAID') {
      log.warn(
        { transactionId, status: transaction.status },
        'Skipped authorize-session: transaction is not PAID',
      );
      return { authorized: false, skipped: true, reason: 'not_paid' };
    }

    let session = transaction.session;
    const addedDurationMinutes =
      transaction.requestedDurationMinutes || transaction.package.durationMinutes;

    // Hard idempotency check: if this transaction already provisioned a session (or already
    // extended an active session and received a PAYMENT voucher), never grant access twice.
    if (session && session.status !== 'PROVISIONING') {
      const existingVoucher = await ensurePaymentVoucher(transaction, session);
      log.debug(
        { transactionId, sessionId: session.id, status: session.status },
        'Skipped authorize-session: session already authorized or terminal',
      );
      return {
        authorized: false,
        skipped: true,
        reason: 'already_authorized',
        session,
        voucher: existingVoucher?.voucher || null,
      };
    }

    // Check if an "Add time" transaction already extended a session and received its unique voucher
    if (!session && prismaClient.voucher?.findUnique) {
      const existingTxVoucher = await prismaClient.voucher
        .findUnique({
          where: { transactionId: transaction.id },
          include: { boundSession: true },
        })
        .catch(() => null);
      if (existingTxVoucher && existingTxVoucher.boundSession) {
        log.debug(
          { transactionId, voucherId: existingTxVoucher.id },
          'Skipped authorize-session: add-time transaction already extended session',
        );
        return {
          authorized: false,
          skipped: true,
          reason: 'already_authorized',
          session: existingTxVoucher.boundSession,
          voucher: existingTxVoucher,
        };
      }
    }

    // "Add time" stacking: if no session is linked to THIS transaction yet, check if the device
    // already has an ACTIVE session with time remaining and extend THAT same session.
    const now = new Date();
    let existingActiveForAddTime = null;
    if (!session && prismaClient.session?.findFirst) {
      existingActiveForAddTime = await prismaClient.session
        .findFirst({
          where: {
            macAddress: transaction.macAddress,
            status: 'ACTIVE',
            expiresAt: { gt: now },
          },
          orderBy: { expiresAt: 'desc' },
        })
        .catch(() => null);
    }

    if (existingActiveForAddTime) {
      const baseExpiryMs = Math.max(now.getTime(), new Date(existingActiveForAddTime.expiresAt).getTime());
      const newExpiresAt = new Date(baseExpiryMs + addedDurationMinutes * 60_000);
      const newTotalDurationMinutes =
        (existingActiveForAddTime.durationMinutes || 0) + addedDurationMinutes;
      const effectiveRemainingMinutes = Math.max(
        1,
        Math.ceil((newExpiresAt.getTime() - now.getTime()) / 60_000),
      );

      const targetRouter = await resolveRouter(
        existingActiveForAddTime.routerId || transaction.routerId,
      );
      const routerResult = await targetRouter.grantAccess({
        username: existingActiveForAddTime.routerUsername,
        password: existingActiveForAddTime.routerPassword,
        macAddress: existingActiveForAddTime.macAddress,
        ipAddress: transaction.ipAddress || existingActiveForAddTime.ipAddress,
        profileName: existingActiveForAddTime.routerProfileName,
        durationMinutes: effectiveRemainingMinutes,
        graceSeconds: config.expiry?.graceSeconds || 0,
        dataLimitMb: transaction.package?.dataLimitMb ?? null,
        downloadSpeedKbps: transaction.package?.downloadSpeedKbps ?? null,
        uploadSpeedKbps: transaction.package?.uploadSpeedKbps ?? null,
        maxDevices: Math.max(1, Number(transaction.package?.maxDevices ?? 1)),
        comment: `session:${existingActiveForAddTime.id}|tx:${transaction.id}|add-time`,
      });

      const extendedSession = await prismaClient.session.update({
        where: { id: existingActiveForAddTime.id },
        data: {
          expiresAt: newExpiresAt,
          durationMinutes: newTotalDurationMinutes,
          routerUserId: routerResult.routerUserId ?? existingActiveForAddTime.routerUserId,
          expiryReminderSentAt: null,
          expirySmsSentAt: null,
          provisionError: null,
        },
      });

      // Keep existing active vouchers on this session valid until the new extended expiry
      if (prismaClient.voucher?.updateMany) {
        await prismaClient.voucher
          .updateMany({
            where: {
              boundSessionId: extendedSession.id,
              source: 'PAYMENT',
              status: 'ACTIVE',
            },
            data: { expiresAt: newExpiresAt },
          })
          .catch(() => {});
      }

      // Issue a fresh unique PAYMENT voucher for this "Add time" transaction linked to the same session
      const issuedVoucher = await ensurePaymentVoucher(transaction, extendedSession);

      const remainingSeconds = Math.max(
        0,
        Math.floor((newExpiresAt.getTime() - Date.now()) / 1000),
      );

      realtime.emitSessionActive(transaction.id, {
        transactionId: transaction.id,
        sessionId: extendedSession.id,
        status: 'ACTIVE',
        extended: true,
        startsAt: extendedSession.startsAt,
        expiresAt: newExpiresAt,
        remainingSeconds,
        loggedInImmediately: Boolean(routerResult.loggedInImmediately),
        routerLogin: {
          username: extendedSession.routerUsername,
          password: extendedSession.routerPassword,
        },
        ...(issuedVoucher?.created
          ? {
              voucher: {
                code: issuedVoucher.plainCode,
                maskedCode: issuedVoucher.maskedCode,
                last4: issuedVoucher.last4,
                expiresAt: newExpiresAt,
              },
            }
          : {}),
      });

      log.info(
        {
          transactionId: transaction.id,
          sessionId: extendedSession.id,
          addedDurationMinutes,
          expiresAt: newExpiresAt,
          voucherMasked: issuedVoucher?.maskedCode || null,
        },
        'Extended active WiFi hotspot session (Add time) and issued payment voucher',
      );

      if (resolvedNotifications?.sendPaymentReceipt) {
        await resolvedNotifications
          .sendPaymentReceipt({
            transaction,
            session: extendedSession,
            voucherCode: issuedVoucher?.created ? issuedVoucher.plainCode : null,
          })
          .catch((err) => {
            log.warn(
              { err: err.message, transactionId: transaction.id, sessionId: extendedSession.id },
              'Payment receipt SMS failed after add-time extension (non-blocking)',
            );
          });
      }

      return {
        authorized: true,
        skipped: false,
        extended: true,
        session: extendedSession,
        voucher: issuedVoucher?.voucher || null,
        issuedCode: issuedVoucher?.created ? issuedVoucher.plainCode : null,
        loggedInImmediately: Boolean(routerResult.loggedInImmediately),
      };
    }

    if (!session) {
      const { routerUsername, routerPassword } = generateRouterCredentials();
      try {
        session = await prismaClient.session.create({
          data: {
            transactionId: transaction.id,
            customerId: transaction.customerId,
            packageId: transaction.packageId,
            ...(transaction.routerId ? { routerId: transaction.routerId } : {}),
            macAddress: transaction.macAddress,
            ipAddress: transaction.ipAddress,
            routerUsername,
            routerPassword,
            routerProfileName: transaction.package.routerProfileName,
            durationMinutes: addedDurationMinutes,
            status: 'PROVISIONING',
          },
        });
      } catch (error) {
        // Handle concurrent race on sessions.transaction_id @unique gracefully.
        if (error?.code === 'P2002') {
          const existingTx = await prismaClient.transaction.findUnique({
            where: { id: transactionId },
            include: { session: true },
          });
          if (existingTx?.session) {
            return {
              authorized: false,
              skipped: true,
              reason: 'already_authorized',
              session: existingTx.session,
            };
          }
        }
        throw error;
      }
    }

    await prismaClient.session.update({
      where: { id: session.id },
      data: { provisionAttempts: { increment: 1 } },
    });

    const targetRouterId = session.routerId || transaction.routerId || null;
    const targetRouter = await resolveRouter(targetRouterId);
    let routerResult;
    try {
      routerResult = await targetRouter.grantAccess({
        username: session.routerUsername,
        password: session.routerPassword,
        macAddress: session.macAddress,
        ipAddress: session.ipAddress,
        profileName: session.routerProfileName,
        durationMinutes: session.durationMinutes,
        graceSeconds: config.expiry?.graceSeconds || 0,
        dataLimitMb: transaction.package?.dataLimitMb ?? null,
        downloadSpeedKbps: transaction.package?.downloadSpeedKbps ?? null,
        uploadSpeedKbps: transaction.package?.uploadSpeedKbps ?? null,
        maxDevices: Math.max(1, Number(transaction.package?.maxDevices ?? 1)),
        comment: `session:${session.id}|tx:${transaction.id}`,
      });
    } catch (error) {
      await prismaClient.session.update({
        where: { id: session.id },
        data: {
          provisionError: error.message?.slice(0, 500) || 'Router authorization failed',
        },
      });
      throw error;
    }

    const startsAt = new Date();
    const expiresAt = new Date(startsAt.getTime() + session.durationMinutes * 60_000);

    const activeSession = await prismaClient.session.update({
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

    // Issue exactly ONE post-payment voucher code linked uniquely to transaction.id
    const issuedVoucher = await ensurePaymentVoucher(transaction, activeSession);

    const remainingSeconds = Math.max(
      0,
      Math.floor((expiresAt.getTime() - startsAt.getTime()) / 1000),
    );

    realtime.emitSessionActive(transaction.id, {
      transactionId: transaction.id,
      sessionId: activeSession.id,
      status: 'ACTIVE',
      startsAt,
      expiresAt,
      remainingSeconds,
      loggedInImmediately: Boolean(routerResult.loggedInImmediately),
      routerLogin: {
        username: activeSession.routerUsername,
        password: activeSession.routerPassword,
      },
      ...(issuedVoucher?.created
        ? {
            voucher: {
              code: issuedVoucher.plainCode,
              maskedCode: issuedVoucher.maskedCode,
              last4: issuedVoucher.last4,
              expiresAt,
            },
          }
        : {}),
    });

    log.info(
      {
        transactionId: transaction.id,
        sessionId: activeSession.id,
        routerId: targetRouterId,
        macAddress: activeSession.macAddress,
        driver: targetRouter.driverName,
        expiresAt,
        voucherMasked: issuedVoucher?.maskedCode || null,
      },
      'Authorized WiFi hotspot session',
    );

    // Best-effort payment receipt SMS (including reconnect code, redacted in sms_notifications):
    // strictly non-blocking so SMS errors never affect provisioning.
    if (resolvedNotifications?.sendPaymentReceipt) {
      await resolvedNotifications
        .sendPaymentReceipt({
          transaction,
          session: activeSession,
          voucherCode: issuedVoucher?.created ? issuedVoucher.plainCode : null,
        })
        .catch((err) => {
          log.warn(
            { err: err.message, transactionId: transaction.id, sessionId: activeSession.id },
            'Payment receipt SMS failed after provisioning (non-blocking)',
          );
        });
    }

    return {
      authorized: true,
      skipped: false,
      session: activeSession,
      voucher: issuedVoucher?.voucher || null,
      issuedCode: issuedVoucher?.created ? issuedVoucher.plainCode : null,
      loggedInImmediately: Boolean(routerResult.loggedInImmediately),
    };
  };
}

export function startAuthorizeSessionWorker({
  prismaClient = prisma,
  router = routerService,
  realtime = realtimeEvents,
  log = logger,
} = {}) {
  const processor = createAuthorizeSessionProcessor({ prismaClient, router, realtime, log });

  const worker = new Worker(QUEUE_NAMES.AUTHORIZE_SESSION, processor, {
    connection: buildBullConnectionOptions(),
    concurrency: 5,
  });

  worker.on('failed', (job, err) => {
    const maxAttempts = job?.opts?.attempts ?? 1;
    const isFinalFailure = Boolean(job && job.attemptsMade >= maxAttempts);

    log.warn(
      {
        jobId: job?.id,
        transactionId: job?.data?.transactionId,
        attemptsMade: job?.attemptsMade,
        maxAttempts,
        isFinalFailure,
        err: err.message,
      },
      'authorize-session job attempt failed',
    );

    if (isFinalFailure && job?.data?.transactionId) {
      realtime.emitSessionFailed(job.data.transactionId, {
        transactionId: job.data.transactionId,
        status: 'FAILED',
        message: 'Payment succeeded, but router activation failed after retries. Please contact support.',
      });
    }
  });

  worker.on('error', (error) => {
    logRedisErrorThrottled(error, 'authorize-session worker Redis error', log);
  });

  return worker;
}
