import { Worker } from 'bullmq';
import { logger } from '../../lib/logger.js';
import { logRedisErrorThrottled } from '../../lib/redis.js';
import { realtimeEvents } from '../../sockets/index.js';
import { buildBullConnectionOptions, QUEUE_NAMES } from '../queues.js';

/**
 * Processor for granting MikroTik (or mock) hotspot access after payment settlement.
 * Retries with exponential backoff on transient router outages without altering Transaction state.
 */
export function createProvisionProcessor({ sessions, log = logger }) {
  return async function processProvisionJob(job) {
    const { sessionId, transactionId } = job.data;
    const result = await sessions.provisionSession(sessionId);

    log.info(
      {
        jobId: job.id,
        sessionId,
        transactionId,
        provisioned: result.provisioned,
        skipped: Boolean(result.skipped),
      },
      'Session provisioning job completed',
    );

    return result;
  };
}

export function startProvisionWorker({ sessions, realtime = realtimeEvents, log = logger } = {}) {
  const processor = createProvisionProcessor({ sessions, log });

  const worker = new Worker(QUEUE_NAMES.PROVISION_SESSION, processor, {
    connection: buildBullConnectionOptions(),
    concurrency: 5,
  });

  worker.on('failed', (job, err) => {
    const maxAttempts = job?.opts?.attempts ?? 1;
    const isFinalFailure = Boolean(job && job.attemptsMade >= maxAttempts);

    log.warn(
      {
        jobId: job?.id,
        sessionId: job?.data?.sessionId,
        attemptsMade: job?.attemptsMade,
        maxAttempts,
        isFinalFailure,
        err: err.message,
      },
      'Session provisioning attempt failed',
    );

    if (isFinalFailure && job?.data?.transactionId) {
      realtime.emitSessionFailed(job.data.transactionId, {
        transactionId: job.data.transactionId,
        sessionId: job.data.sessionId,
        message:
          'Payment was received, but activating WiFi on the router is delayed. Try Reconnect with your M-Pesa receipt or contact support.',
      });
    }
  });

  worker.on('error', (err) => {
    logRedisErrorThrottled(err, 'provision worker Redis error', log);
  });

  return worker;
}
