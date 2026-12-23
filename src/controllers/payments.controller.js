import { asyncHandler } from '../lib/errors.js';
import { billingService as defaultBillingService } from '../services/billing.service.js';

function normalizeIp(ip) {
  if (!ip) return null;
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

export function createPaymentsController(billingService = defaultBillingService) {
  const initiateStkPush = asyncHandler(async (req, res) => {
    const result = await billingService.initiatePayment(req.body);

    // 202 Accepted reflects asynchronous M-Pesa PIN confirmation.
    // Top-level transactionId satisfies direct consumers; data preserves envelope compatibility.
    res.status(202).json({
      transactionId: result.transactionId,
      data: result,
    });
  });

  const initiateHourlyStkPush = asyncHandler(async (req, res) => {
    const result = await billingService.initiateHourlyPayment(req.body);

    res.status(202).json({
      transactionId: result.transactionId,
      data: result,
    });
  });

  const handleMpesaCallback = asyncHandler(async (req, res) => {
    await billingService.handleMpesaCallback({
      rawPayload: req.body,
      sourceIp: normalizeIp(req.ip),
    });

    // Always acknowledge valid-secret Daraja callbacks with ResultCode 0 quickly.
    res.status(200).json({
      ResultCode: 0,
      ResultDesc: 'Accepted',
    });
  });

  const getTransactionStatus = asyncHandler(async (req, res) => {
    const status = await billingService.getTransactionStatus(req.params.transactionId);

    res.status(200).json({
      ...status,
      data: status,
    });
  });

  return {
    initiateStkPush,
    initiateHourlyStkPush,
    handleMpesaCallback,
    getTransactionStatus,
  };
}
