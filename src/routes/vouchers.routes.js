import { Router } from 'express';
import { asyncHandler } from '../lib/errors.js';
import {
  voucherRedeemIpRateLimiter,
  voucherRedeemMacRateLimiter,
} from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import { voucherService as defaultVoucherService } from '../services/voucher.service.js';
import { redeemVoucherBodySchema } from '../validators/vouchers.validator.js';

export function createVouchersRouter({
  voucherService = defaultVoucherService,
  ipRateLimiter = voucherRedeemIpRateLimiter,
  macRateLimiter = voucherRedeemMacRateLimiter,
} = {}) {
  const router = Router();

  router.post(
    '/redeem',
    ipRateLimiter,
    macRateLimiter,
    validate({ body: redeemVoucherBodySchema }),
    asyncHandler(async (req, res) => {
      const result = await voucherService.redeemVoucher(req.body);
      const statusCode = result.status === 'PROVISIONING' ? 202 : 200;
      res.status(statusCode).json({ data: result });
    }),
  );

  return router;
}
