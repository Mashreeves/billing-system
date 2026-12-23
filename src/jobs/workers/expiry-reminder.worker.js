import { Worker } from 'bullmq';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { logRedisErrorThrottled } from '../../lib/redis.js';
import { notificationService } from '../../services/notification.service.js';
import { buildBullConnectionOptions, QUEUE_NAMES } from '../queues.js';

/**
 * Repeatable pre-expiry SMS reminder worker ("expiry-reminder").
 *
 * Scans ACTIVE sessions expiring within `NotificationSettings.expiryReminderMinutes`
 * (default 10 minutes) that have not yet received a reminder (`expiryReminderSentAt IS NULL`).
 *
 * Idempotency & safety:
 *   - Skips immediately when `smsEnabled` or `expiryRemindersEnabled` is OFF in settings.
 *   - Atomically claims each session (`updateMany` where `expiryReminderSentAt: null`) BEFORE
 *     calling the SMS gateway so overlapping worker runs can never double-SMS a customer.
 *   - Skips short sessions whose total duration is <= reminder lead time.
 *   - SMS provider errors are recorded in `sms_notifications` (`FAILED`) and never crash the worker.
 */
export function createExpiryReminderProcessor({
  prismaClient = prisma,
  notifications = notificationService,
  nowFn = () => new Date(),
  batchSize = 100,
  log = logger,
} = {}) {
  return async function processExpiryReminderJob() {
    const now = nowFn();
    const settings = await notifications.getSettings();

    if (!settings.smsEnabled || !settings.expiryRemindersEnabled) {
      return {
        skipped: true,
        reason: 'disabled',
        checked: 0,
        sentCount: 0,
        failedCount: 0,
        skippedNoPhoneCount: 0,
      };
    }

    const reminderMinutes = Math.max(1, Number(settings.expiryReminderMinutes || 10));
    const windowEnd = new Date(now.getTime() + reminderMinutes * 60_000);

    const eligibleSessions = await prismaClient.session.findMany({
      where: {
        status: 'ACTIVE',
        expiryReminderSentAt: null,
        expiresAt: {
          gt: now,
          lte: windowEnd,
        },
        durationMinutes: {
          gt: reminderMinutes,
        },
      },
      orderBy: { expiresAt: 'asc' },
      take: batchSize,
      include: {
        customer: { select: { id: true, phone: true } },
        transaction: { select: { id: true, phone: true } },
        package: { select: { id: true, code: true, name: true } },
      },
    });

    let sentCount = 0;
    let failedCount = 0;
    let skippedNoPhoneCount = 0;

    for (const session of eligibleSessions) {
      // Atomic claim prevents duplicate reminders if two workers overlap.
      const claim = await prismaClient.session.updateMany({
        where: {
          id: session.id,
          expiryReminderSentAt: null,
        },
        data: {
          expiryReminderSentAt: now,
        },
      });
      if (claim && typeof claim.count === 'number' && claim.count === 0) {
        continue;
      }

      const phone = session.customer?.phone || session.transaction?.phone || null;
      if (!phone) {
        skippedNoPhoneCount += 1;
        continue;
      }

      const remainingMinutes = Math.max(
        1,
        Math.ceil((new Date(session.expiresAt).getTime() - now.getTime()) / 60_000),
      );

      const res = await notifications.sendExpiryReminder({
        session,
        phone,
        remainingMinutes,
      });

      if (res?.sent) {
        sentCount += 1;
      } else if (res?.status === 'FAILED') {
        failedCount += 1;
      }
    }

    const summary = {
      skipped: false,
      reminderMinutes,
      checked: eligibleSessions.length,
      sentCount,
      failedCount,
      skippedNoPhoneCount,
    };

    if (eligibleSessions.length > 0) {
      log.info(summary, 'expiry-reminder sweep completed');
    } else {
      log.debug(summary, 'expiry-reminder sweep completed (no sessions due)');
    }

    return summary;
  };
}

export function startExpiryReminderWorker({
  prismaClient = prisma,
  notifications = notificationService,
  log = logger,
} = {}) {
  const processor = createExpiryReminderProcessor({ prismaClient, notifications, log });

  const worker = new Worker(QUEUE_NAMES.EXPIRY_REMINDER, processor, {
    connection: buildBullConnectionOptions(),
    concurrency: 1,
  });

  worker.on('failed', (job, err) => {
    log.warn({ jobId: job?.id, err: err.message }, 'expiry-reminder job failed');
  });

  worker.on('error', (err) => {
    logRedisErrorThrottled(err, 'expiry-reminder worker Redis error', log);
  });

  return worker;
}
