import { Router } from 'express';
import { createPaymentsController } from '../controllers/payments.controller.js';
import { createMpesaCallbackGuard } from '../middleware/mpesaSecurity.js';
import {
  mpesaCallbackRateLimiter,
  publicRateLimiter,
  stkPushIpRateLimiter,
  stkPushPhoneRateLimiter,
} from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import {
  hourlyStkPushBodySchema,
  stkPushBodySchema,
  transactionStatusParamsSchema,
} from '../validators/payments.validator.js';

export function createPaymentsRouter({ billingService, mpesaConfig, authConfig } = {}) {
  const router = Router();
  const controller = createPaymentsController(billingService, { authConfig });
  const callbackGuard = createMpesaCallbackGuard(mpesaConfig);

  // Dual rate limiting: per IP and per phone number independently.
  router.post(
    '/stk-push',
    stkPushIpRateLimiter,
    stkPushPhoneRateLimiter,
    validate({ body: stkPushBodySchema }),
    controller.initiateStkPush,
  );

  // Optional "Buy by the hour" STK Push — server validates hour bounds & computes whole KES price.
  router.post(
    '/hourly-stk-push',
    stkPushIpRateLimiter,
    stkPushPhoneRateLimiter,
    validate({ body: hourlyStkPushBodySchema }),
    controller.initiateHourlyStkPush,
  );

  // Legacy callback alias (header X-Mpesa-Callback-Secret only; query ?token= disabled).
  router.post(
    '/mpesa/callback',
    mpesaCallbackRateLimiter,
    callbackGuard,
    controller.handleMpesaCallback,
  );

  router.get(
    '/:transactionId/status',
    publicRateLimiter,
    validate({ params: transactionStatusParamsSchema }),
    controller.getTransactionStatus,
  );

  return router;
}

/**
 * Primary M-Pesa Daraja callback router mounted at /api/mpesa:
 *   POST /api/mpesa/callback/:secret
 */
export function createMpesaCallbackRouter({ billingService, mpesaConfig } = {}) {
  const router = Router();
  const controller = createPaymentsController(billingService);
  const callbackGuard = createMpesaCallbackGuard(mpesaConfig);

  // Raw callback payload is intentionally NOT rejected by Zod before archiving
  // so every inbound Safaricom request (valid, invalid, or duplicate) is stored.
  router.post(
    '/callback/:secret',
    mpesaCallbackRateLimiter,
    callbackGuard,
    controller.handleMpesaCallback,
  );

  return router;
}
