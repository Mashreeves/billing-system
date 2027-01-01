import { Router } from 'express';
import { createSessionsController } from '../controllers/sessions.controller.js';
import {
  deviceSwitchIpRateLimiter,
  deviceSwitchTargetRateLimiter,
  paymentRateLimiter,
  publicRateLimiter,
} from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import {
  currentSessionQuerySchema,
  reconnectSessionBodySchema,
  requestDeviceSwitchBodySchema,
  verifyDeviceSwitchBodySchema,
} from '../validators/sessions.validator.js';

export function createSessionsRouter(
  sessionService,
  {
    authConfig,
    switchIpLimiter = deviceSwitchIpRateLimiter,
    switchTargetLimiter = deviceSwitchTargetRateLimiter,
  } = {},
) {
  const router = Router();
  const controller = createSessionsController(sessionService, { authConfig });

  router.get(
    '/current',
    publicRateLimiter,
    validate({ query: currentSessionQuerySchema }),
    controller.getCurrentSession,
  );

  // Strict rate limit prevents brute-force guessing of M-Pesa receipt codes.
  router.post(
    '/reconnect',
    paymentRateLimiter,
    validate({ body: reconnectSessionBodySchema }),
    controller.reconnectSession,
  );

  // R1 SMS-verified switch-device endpoints (rate-limited by IP and target phone/challenge).
  router.post(
    '/switch-device/request',
    switchIpLimiter,
    switchTargetLimiter,
    validate({ body: requestDeviceSwitchBodySchema }),
    controller.requestDeviceSwitch,
  );

  router.post(
    '/switch-device/verify',
    switchIpLimiter,
    switchTargetLimiter,
    validate({ body: verifyDeviceSwitchBodySchema }),
    controller.verifyDeviceSwitch,
  );

  return router;
}
