import { Router } from 'express';
import { createPackagesService } from '../services/packages.service.js';
import { createPricingService, pricingService as defaultPricingService } from '../services/pricing.service.js';
import { createAdminRouter } from './admin.routes.js';
import { createHealthRouter } from './health.routes.js';
import { createPackagesRouter } from './packages.routes.js';
import { createMpesaCallbackRouter, createPaymentsRouter } from './payments.routes.js';
import { createPortalApiRouter } from './portal.routes.js';
import { createSessionsRouter } from './sessions.routes.js';
import { createVouchersRouter } from './vouchers.routes.js';

export function createRouter(deps = {}) {
  const router = Router();
  const resolvedPricingService =
    deps.pricingService ||
    (deps.prismaClient ? createPricingService({ prismaClient: deps.prismaClient }) : defaultPricingService);
  const resolvedPackagesService =
    deps.packagesService ||
    (deps.prismaClient
      ? createPackagesService({ prismaClient: deps.prismaClient, pricing: resolvedPricingService })
      : undefined);

  router.use('/health', createHealthRouter(deps.healthChecks));
  router.use(
    '/api/portal',
    createPortalApiRouter({
      prismaClient: deps.prismaClient,
      sessionService: deps.sessionService,
      pricingService: resolvedPricingService,
      portalConfig: deps.portalConfig,
      mpesaConfig: deps.mpesaConfig,
      deviceSwitchConfig: deps.deviceSwitchConfig,
      recoverIpLimiter: deps.recoveryIpRateLimiter,
      recoverMacLimiter: deps.recoveryMacRateLimiter,
    }),
  );
  router.use('/api/packages', createPackagesRouter(resolvedPackagesService));
  router.use(
    '/api/payments',
    createPaymentsRouter({
      billingService: deps.billingService,
      mpesaConfig: deps.mpesaConfig,
    }),
  );
  router.use(
    '/api/mpesa',
    createMpesaCallbackRouter({
      billingService: deps.billingService,
      mpesaConfig: deps.mpesaConfig,
    }),
  );
  router.use(
    '/api/sessions',
    createSessionsRouter(deps.sessionService, {
      switchIpLimiter: deps.deviceSwitchIpRateLimiter,
      switchTargetLimiter: deps.deviceSwitchTargetRateLimiter,
    }),
  );
  router.use(
    '/api/vouchers',
    createVouchersRouter({
      voucherService: deps.voucherService,
      ipRateLimiter: deps.voucherIpRateLimiter,
      macRateLimiter: deps.voucherMacRateLimiter,
    }),
  );
  router.use(
    '/api/admin',
    createAdminRouter({
      adminService: deps.adminService,
      pricingService: resolvedPricingService,
      prismaClient: deps.prismaClient,
      authConfig: deps.authConfig,
    }),
  );

  return router;
}
