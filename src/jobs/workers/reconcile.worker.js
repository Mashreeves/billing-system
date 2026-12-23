import { Worker } from 'bullmq';
import { logger } from '../../lib/logger.js';
import { logRedisErrorThrottled } from '../../lib/redis.js';
import { buildBullConnectionOptions, QUEUE_NAMES } from '../queues.js';

/**
 * Periodic reconciliation processor that marks elapsed ACTIVE sessions EXPIRED,
 * cleans up stale router user entries, and re-enqueues stuck PROVISIONING sessions.
 */
export function createReconcileProcessor({ sessions, log = logger }) {
  return async function processReconcileJob() {
    const summary = await sessions.reconcileSessions();
    log.debug(summary, 'Reconcile sessions job finished');
    return summary;
  };
}

export function startReconcileWorker({ sessions, log = logger } = {}) {
  const processor = createReconcileProcessor({ sessions, log });

  const worker = new Worker(QUEUE_NAMES.RECONCILE_SESSIONS, processor, {
    connection: buildBullConnectionOptions(),
    concurrency: 1,
  });

  worker.on('failed', (job, err) => {
    log.warn({ jobId: job?.id, err: err.message }, 'Reconcile sessions job failed');
  });

  worker.on('error', (err) => {
    logRedisErrorThrottled(err, 'reconcile worker Redis error', log);
  });

  return worker;
}
