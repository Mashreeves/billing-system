import { Worker } from 'bullmq';
import { config } from '../config/index.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { logRedisErrorThrottled } from '../lib/redis.js';
import { mpesaService } from '../services/mpesa.js';
import { buildBullConnectionOptions, QUEUE_NAMES } from './queues.js';

const STK_TIMEOUT_RESULT_CODE = 1037;

/**
 * Repeatable job (every 1 minute) that reconciles Transactions stuck in PENDING
 * for more than 2 minutes by calling Daraja STK Query and routing the result
 * through the same idempotent billingService.settleTransaction() path.
 */
export function createReconcilePendingProcessor({
  prismaClient = prisma,
  mpesa = mpesaService,
  billing,
  mpesaConfig = config.mpesa,
  log = logger,
} = {}) {
  return async function processReconcilePendingJob() {
    const now = Date.now();
    const staleCutoff = new Date(now - mpesaConfig.stkPendingStaleMs);

    const stalePending = await prismaClient.transaction.findMany({
      where: {
        status: 'PENDING',
        checkoutRequestId: { not: null },
        createdAt: { lte: staleCutoff },
      },
      orderBy: { createdAt: 'asc' },
      take: 50,
      select: {
        id: true,
        checkoutRequestId: true,
        createdAt: true,
      },
    });

    let settledCount = 0;
    let timedOutCount = 0;
    let errorCount = 0;

    for (const tx of stalePending) {
      try {
        const queryResult = await mpesa.queryStkStatus({
          checkoutRequestId: tx.checkoutRequestId,
        });

        if (queryResult.state === 'SETTLED') {
          await billing.settleTransaction({
            checkoutRequestId: tx.checkoutRequestId,
            resultCode: queryResult.resultCode,
            resultDesc: queryResult.resultDesc,
            mpesaReceiptNumber: null, // Daraja STK Query does not return MpesaReceiptNumber
            paidAmount: null,
            paidPhone: null,
            transactionDate: null,
            callbackId: null,
            source: 'reconcile-pending',
          });
          settledCount += 1;
          continue;
        }

        const ageMs = now - new Date(tx.createdAt).getTime();
        if (ageMs >= mpesaConfig.stkPendingTimeoutMs) {
          await billing.settleTransaction({
            checkoutRequestId: tx.checkoutRequestId,
            resultCode: STK_TIMEOUT_RESULT_CODE,
            resultDesc: 'Payment timed out awaiting M-Pesa PIN confirmation',
            mpesaReceiptNumber: null,
            paidAmount: null,
            paidPhone: null,
            transactionDate: null,
            callbackId: null,
            source: 'reconcile-pending-timeout',
          });
          timedOutCount += 1;
        }
      } catch (error) {
        errorCount += 1;
        log.warn(
          {
            transactionId: tx.id,
            checkoutRequestId: tx.checkoutRequestId,
            err: error.message,
          },
          'reconcile-pending failed to query Daraja for transaction',
        );
      }
    }

    const summary = {
      checkedCount: stalePending.length,
      settledCount,
      timedOutCount,
      errorCount,
    };

    if (stalePending.length > 0) {
      log.info(summary, 'Completed reconcile-pending sweep');
    }

    return summary;
  };
}

export function startReconcilePendingWorker({ billing, log = logger } = {}) {
  const processor = createReconcilePendingProcessor({ billing, log });

  const worker = new Worker(QUEUE_NAMES.RECONCILE_PENDING, processor, {
    connection: buildBullConnectionOptions(),
    concurrency: 1,
  });

  worker.on('failed', (job, err) => {
    log.warn({ jobId: job?.id, err: err.message }, 'reconcile-pending job failed');
  });

  worker.on('error', (err) => {
    logRedisErrorThrottled(err, 'reconcile-pending worker Redis error', log);
  });

  return worker;
}
