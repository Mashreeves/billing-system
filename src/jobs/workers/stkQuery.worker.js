import { Worker } from 'bullmq';
import { config } from '../../config/index.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { mpesaService } from '../../services/mpesa.js';
import { buildBullConnectionOptions, QUEUE_NAMES } from '../queues.js';

const STK_TIMEOUT_RESULT_CODE = 1037;

/**
 * Fallback reconciliation processor for PENDING M-Pesa transactions.
 * If Safaricom never delivered the callback, queries Daraja directly and routes
 * the outcome through the same idempotent billingService.settleTransaction() path.
 */
export function createStkQueryProcessor({
  prismaClient = prisma,
  mpesa = mpesaService,
  billing,
  mpesaConfig = config.mpesa,
  log = logger,
}) {
  return async function processStkQueryJob(job) {
    const { transactionId } = job.data;

    const transaction = await prismaClient.transaction.findUnique({
      where: { id: transactionId },
      select: {
        id: true,
        status: true,
        checkoutRequestId: true,
        createdAt: true,
      },
    });

    if (!transaction) {
      log.warn({ transactionId }, 'STK query job skipped: transaction not found');
      return { skipped: true, reason: 'not_found' };
    }

    if (transaction.status !== 'PENDING') {
      log.debug(
        { transactionId, status: transaction.status },
        'STK query job skipped: transaction already settled',
      );
      return { skipped: true, reason: 'already_settled' };
    }

    if (!transaction.checkoutRequestId) {
      log.warn({ transactionId }, 'STK query job skipped: missing checkoutRequestId');
      return { skipped: true, reason: 'missing_checkout_request_id' };
    }

    const queryResult = await mpesa.queryStkStatus({
      checkoutRequestId: transaction.checkoutRequestId,
    });

    if (queryResult.state === 'SETTLED') {
      const settlement = await billing.settleTransaction({
        checkoutRequestId: transaction.checkoutRequestId,
        resultCode: queryResult.resultCode,
        resultDesc: queryResult.resultDesc,
        mpesaReceiptNumber: null, // Daraja STK Query does not return MpesaReceiptNumber
        paidAmount: null,
        callbackId: null,
        source: 'stk-query',
      });

      log.info(
        { transactionId, outcome: settlement.outcome, resultCode: queryResult.resultCode },
        'Settled transaction via STK Query fallback',
      );

      return { settled: true, outcome: settlement.outcome };
    }

    // Still pending on Daraja's side: mark FAILED only after the configured expiry window.
    const elapsedMs = Date.now() - new Date(transaction.createdAt).getTime();
    if (elapsedMs >= mpesaConfig.stkPendingTimeoutMs) {
      const settlement = await billing.settleTransaction({
        checkoutRequestId: transaction.checkoutRequestId,
        resultCode: STK_TIMEOUT_RESULT_CODE,
        resultDesc: 'Payment timed out awaiting M-Pesa PIN confirmation',
        mpesaReceiptNumber: null,
        paidAmount: null,
        callbackId: null,
        source: 'stk-query-timeout',
      });

      log.info({ transactionId, elapsedMs }, 'Marked timed-out PENDING transaction as FAILED');
      return { timedOut: true, outcome: settlement.outcome };
    }

    // Throw so BullMQ retries after the configured fixed backoff delay.
    throw new Error(`Transaction ${transactionId} is still pending on Daraja`);
  };
}

export function startStkQueryWorker({ billing, log = logger } = {}) {
  const processor = createStkQueryProcessor({ billing, log });

  const worker = new Worker(QUEUE_NAMES.STK_QUERY, processor, {
    connection: buildBullConnectionOptions(),
    concurrency: 5,
  });

  worker.on('failed', (job, err) => {
    log.warn(
      { jobId: job?.id, attemptsMade: job?.attemptsMade, err: err.message },
      'STK query worker attempt did not finalize',
    );
  });

  worker.on('error', (err) => {
    log.warn({ err }, 'STK query worker Redis error');
  });

  return worker;
}
