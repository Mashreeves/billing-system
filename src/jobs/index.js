import { config } from '../config/index.js';
import { logger } from '../lib/logger.js';
import { startAuthorizeSessionWorker } from './authorize-session.js';
import {
  closeQueues,
  ensureExpiryReminderSchedule,
  ensureReconcilePendingSchedule,
  ensureReconcileSchedule,
  ensureRouterSyncSchedule,
  ensureTetherMonitorSchedule,
} from './queues.js';
import { startReconcilePendingWorker } from './reconcile-pending.js';
import { startExpiryReminderWorker } from './workers/expiry-reminder.worker.js';
import { startProvisionWorker } from './workers/provision.worker.js';
import { startReconcileWorker } from './workers/reconcile.worker.js';
import { startRouterSyncWorker } from './workers/router-sync.worker.js';
import { startTetherMonitorWorker } from './workers/tether-monitor.worker.js';

const activeWorkers = [];

export function startWorkers({ billingService, sessionService, log = logger } = {}) {
  if (!config.enableWorkers) {
    log.info('Background workers disabled via ENABLE_WORKERS=false');
    return [];
  }

  const authorizeSessionWorker = startAuthorizeSessionWorker({ log });
  const reconcilePendingWorker = startReconcilePendingWorker({ billing: billingService, log });
  const provisionWorker = startProvisionWorker({ sessions: sessionService, log });
  const reconcileSessionsWorker = startReconcileWorker({ sessions: sessionService, log });
  const routerSyncWorker = startRouterSyncWorker({ sessions: sessionService, log });
  const tetherMonitorWorker = startTetherMonitorWorker({ log });
  const expiryReminderWorker = startExpiryReminderWorker({ log });

  activeWorkers.push(
    authorizeSessionWorker,
    reconcilePendingWorker,
    provisionWorker,
    reconcileSessionsWorker,
    routerSyncWorker,
    tetherMonitorWorker,
    expiryReminderWorker,
  );

  // Register repeatable schedulers without crashing boot if Redis is still starting.
  ensureReconcilePendingSchedule().catch((error) => {
    log.warn({ err: error }, 'Failed to register 1-minute reconcile-pending schedule');
  });
  ensureReconcileSchedule().catch((error) => {
    log.warn({ err: error }, 'Failed to register periodic session reconciliation schedule');
  });
  ensureRouterSyncSchedule().catch((error) => {
    log.warn({ err: error }, 'Failed to register periodic router presence sync schedule');
  });
  ensureTetherMonitorSchedule().catch((error) => {
    log.warn({ err: error }, 'Failed to register periodic tether-monitor schedule');
  });
  ensureExpiryReminderSchedule().catch((error) => {
    log.warn({ err: error }, 'Failed to register periodic expiry-reminder schedule');
  });

  log.info({ workerCount: activeWorkers.length }, 'BullMQ background workers started');
  return activeWorkers;
}

export async function stopWorkers() {
  const workers = activeWorkers.splice(0, activeWorkers.length);
  await Promise.allSettled([...workers.map((worker) => worker.close()), closeQueues()]);
}
