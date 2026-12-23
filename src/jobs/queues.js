import { Queue } from 'bullmq';
import { config } from '../config/index.js';

export const QUEUE_NAMES = Object.freeze({
  AUTHORIZE_SESSION: 'authorize-session',
  RECONCILE_PENDING: 'reconcile-pending',
  STK_QUERY: 'stk-query',
  PROVISION_SESSION: 'provision-session',
  RECONCILE_SESSIONS: 'reconcile-sessions',
  ROUTER_SYNC: 'router-sync',
  TETHER_MONITOR: 'tether-monitor',
  EXPIRY_REMINDER: 'expiry-reminder',
});

/**
 * Parse REDIS_URL into BullMQ connection options.
 * BullMQ requires maxRetriesPerRequest: null on worker/queue connections.
 */
export function buildBullConnectionOptions(redisUrl = config.redisUrl) {
  const url = new URL(redisUrl);
  const dbPath = url.pathname.replace(/^\//, '');
  const db = dbPath ? Number.parseInt(dbPath, 10) : 0;

  return {
    host: url.hostname,
    port: url.port ? Number.parseInt(url.port, 10) : 6379,
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(Number.isInteger(db) && db > 0 ? { db } : {}),
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
}

let authorizeSessionQueue = null;
let reconcilePendingQueue = null;
let stkQueryQueue = null;
let provisionSessionQueue = null;
let reconcileSessionsQueue = null;
let routerSyncQueue = null;
let tetherMonitorQueue = null;
let expiryReminderQueue = null;

export function getAuthorizeSessionQueue() {
  if (!authorizeSessionQueue) {
    authorizeSessionQueue = new Queue(QUEUE_NAMES.AUTHORIZE_SESSION, {
      connection: buildBullConnectionOptions(),
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 5000,
        },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    });
  }
  return authorizeSessionQueue;
}

export function getReconcilePendingQueue() {
  if (!reconcilePendingQueue) {
    reconcilePendingQueue = new Queue(QUEUE_NAMES.RECONCILE_PENDING, {
      connection: buildBullConnectionOptions(),
      defaultJobOptions: {
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 },
      },
    });
  }
  return reconcilePendingQueue;
}

export function getStkQueryQueue() {
  if (!stkQueryQueue) {
    stkQueryQueue = new Queue(QUEUE_NAMES.STK_QUERY, {
      connection: buildBullConnectionOptions(),
      defaultJobOptions: {
        attempts: 4,
        backoff: {
          type: 'fixed',
          delay: config.mpesa.stkReconcileIntervalMs,
        },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    });
  }
  return stkQueryQueue;
}

export function getProvisionSessionQueue() {
  if (!provisionSessionQueue) {
    provisionSessionQueue = new Queue(QUEUE_NAMES.PROVISION_SESSION, {
      connection: buildBullConnectionOptions(),
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 5000,
        },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    });
  }
  return provisionSessionQueue;
}

export function getReconcileSessionsQueue() {
  if (!reconcileSessionsQueue) {
    reconcileSessionsQueue = new Queue(QUEUE_NAMES.RECONCILE_SESSIONS, {
      connection: buildBullConnectionOptions(),
      defaultJobOptions: {
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 },
      },
    });
  }
  return reconcileSessionsQueue;
}

export function getRouterSyncQueue() {
  if (!routerSyncQueue) {
    routerSyncQueue = new Queue(QUEUE_NAMES.ROUTER_SYNC, {
      connection: buildBullConnectionOptions(),
      defaultJobOptions: {
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
      },
    });
  }
  return routerSyncQueue;
}

export function getTetherMonitorQueue() {
  if (!tetherMonitorQueue) {
    tetherMonitorQueue = new Queue(QUEUE_NAMES.TETHER_MONITOR, {
      connection: buildBullConnectionOptions(),
      defaultJobOptions: {
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
      },
    });
  }
  return tetherMonitorQueue;
}

export function getExpiryReminderQueue() {
  if (!expiryReminderQueue) {
    expiryReminderQueue = new Queue(QUEUE_NAMES.EXPIRY_REMINDER, {
      connection: buildBullConnectionOptions(),
      defaultJobOptions: {
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
      },
    });
  }
  return expiryReminderQueue;
}

/**
 * Enqueue the idempotent "authorize-session" job for a PAID transaction.
 * Deduplicated by transactionId so duplicate callbacks can never queue twice.
 */
export async function enqueueAuthorizeSession({ transactionId }, { force = false } = {}) {
  const queue = getAuthorizeSessionQueue();
  const jobId = `authorize-session-${transactionId}`;

  if (force) {
    const existing = await queue.getJob(jobId);
    if (existing && (await existing.isFailed())) {
      await existing.remove();
    }
  }

  return queue.add(
    'authorize-session',
    { transactionId },
    {
      jobId,
    },
  );
}

/**
 * Register the repeatable 1-minute "reconcile-pending" scheduler for stale PENDING transactions.
 */
export async function ensureReconcilePendingSchedule(
  intervalMs = config.mpesa.stkReconcileIntervalMs,
) {
  const queue = getReconcilePendingQueue();
  return queue.upsertJobScheduler(
    'reconcile-pending-every-minute',
    { every: intervalMs },
    {
      name: 'reconcile-pending',
      data: {},
    },
  );
}

export async function enqueueStkQuery(
  { transactionId },
  { delayMs = config.mpesa.stkPendingStaleMs } = {},
) {
  const queue = getStkQueryQueue();
  return queue.add(
    'query-stk-status',
    { transactionId },
    {
      jobId: `stk-query-${transactionId}`,
      delay: delayMs,
    },
  );
}

/**
 * Enqueue router access provisioning for a paid session (kept for admin manual retry).
 */
export async function enqueueProvisionSession({ sessionId, transactionId }, { force = false } = {}) {
  const queue = getProvisionSessionQueue();
  const jobId = `provision-${sessionId}`;

  if (force) {
    const existing = await queue.getJob(jobId);
    if (existing && (await existing.isFailed())) {
      await existing.remove();
    }
  }

  return queue.add(
    'provision-session',
    { sessionId, transactionId },
    {
      jobId,
    },
  );
}

export async function ensureReconcileSchedule(intervalMs = config.router.reconcileIntervalMs) {
  const queue = getReconcileSessionsQueue();
  return queue.upsertJobScheduler(
    'reconcile-sessions-periodic',
    { every: intervalMs },
    {
      name: 'reconcile-sessions',
      data: {},
    },
  );
}

export async function ensureRouterSyncSchedule(intervalMs = config.router.syncIntervalMs) {
  const queue = getRouterSyncQueue();
  return queue.upsertJobScheduler(
    'router-sync-periodic',
    { every: intervalMs },
    {
      name: 'router-sync',
      data: {},
    },
  );
}

export async function ensureTetherMonitorSchedule(
  intervalMs = config.tether.monitorIntervalMs,
) {
  const queue = getTetherMonitorQueue();
  return queue.upsertJobScheduler(
    'tether-monitor-periodic',
    { every: intervalMs },
    {
      name: 'tether-monitor',
      data: {},
    },
  );
}

export async function ensureExpiryReminderSchedule(
  intervalMs = config.sms.expiryReminderIntervalMs,
) {
  const queue = getExpiryReminderQueue();
  return queue.upsertJobScheduler(
    'expiry-reminder-periodic',
    { every: intervalMs },
    {
      name: 'expiry-reminder',
      data: {},
    },
  );
}

export async function closeQueues() {
  const closers = [];
  for (const q of [
    authorizeSessionQueue,
    reconcilePendingQueue,
    stkQueryQueue,
    provisionSessionQueue,
    reconcileSessionsQueue,
    routerSyncQueue,
    tetherMonitorQueue,
    expiryReminderQueue,
  ]) {
    if (q) closers.push(q.close());
  }
  authorizeSessionQueue = null;
  reconcilePendingQueue = null;
  stkQueryQueue = null;
  provisionSessionQueue = null;
  reconcileSessionsQueue = null;
  routerSyncQueue = null;
  tetherMonitorQueue = null;
  expiryReminderQueue = null;
  await Promise.allSettled(closers);
}

export const jobQueues = {
  enqueueAuthorizeSession,
  ensureReconcilePendingSchedule,
  enqueueStkQuery,
  enqueueProvisionSession,
  ensureReconcileSchedule,
  ensureRouterSyncSchedule,
  ensureTetherMonitorSchedule,
  ensureExpiryReminderSchedule,
  closeQueues,
};
