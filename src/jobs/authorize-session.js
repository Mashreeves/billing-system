import crypto from 'node:crypto';
import { Worker } from 'bullmq';
import { NotFoundError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { logRedisErrorThrottled } from '../lib/redis.js';
import { notificationService } from '../services/notification.service.js';
import { routerManager, routerService } from '../services/router.js';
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
 *   1. Guarantees at most one Session ever exists per PAID transaction.
 *   2. Calls services/router.js (mock router in dev, MikroTik in prod) to grant hotspot access.
 *   3. Sets Session ACTIVE with startsAt and expiresAt from Package.durationMinutes.
 *   4. Emits Socket.IO updates to the room named after transactionId.
 */
export function createAuthorizeSessionProcessor({
  prismaClient = prisma,
  router = routerService,
  manager = null,
  notifications = null,
  realtime = realtimeEvents,
  log = logger,
} = {}) {
  const effectiveManager = manager || (router === routerService ? routerManager : null);
  const resolvedNotifications =
    notifications || (prismaClient === prisma ? notificationService : null);

  async function resolveRouter(routerId) {
    if (routerId && effectiveManager?.getRouterById) {
      return effectiveManager.getRouterById(routerId);
    }
    return router;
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

    // Hard idempotency check: if already ACTIVE, EXPIRED, or REVOKED, never grant access twice.
    if (session && session.status !== 'PROVISIONING') {
      log.debug(
        { transactionId, sessionId: session.id, status: session.status },
        'Skipped authorize-session: session already authorized or terminal',
      );
      return {
        authorized: false,
        skipped: true,
        reason: 'already_authorized',
        session,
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
            durationMinutes:
              transaction.requestedDurationMinutes || transaction.package.durationMinutes,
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

    const targetRouter = await resolveRouter(session.routerId || transaction.routerId);
    let routerResult;
    try {
      routerResult = await targetRouter.grantAccess({
        username: session.routerUsername,
        password: session.routerPassword,
        macAddress: session.macAddress,
        ipAddress: session.ipAddress,
        profileName: session.routerProfileName,
        durationMinutes: session.durationMinutes,
        dataLimitMb: transaction.package?.dataLimitMb ?? null,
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
    });

    log.info(
      {
        transactionId: transaction.id,
        sessionId: activeSession.id,
        macAddress: activeSession.macAddress,
        driver: targetRouter.driverName,
        expiresAt,
      },
      'Authorized WiFi hotspot session',
    );

    // Best-effort payment receipt SMS: strictly non-blocking so SMS errors never affect provisioning.
    if (resolvedNotifications?.sendPaymentReceipt) {
      await resolvedNotifications
        .sendPaymentReceipt({ transaction, session: activeSession })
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
        message:
          'Payment was confirmed, but activating WiFi on the router is delayed. Use Reconnect with your M-Pesa receipt or contact support.',
      });
    }
  });

  worker.on('error', (err) => {
    logRedisErrorThrottled(err, 'authorize-session worker Redis error', log);
  });

  return worker;
}
