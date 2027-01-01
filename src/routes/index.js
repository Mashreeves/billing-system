import { Router } from 'express';
import { createDashboardService, dashboardService as defaultDashboardService } from '../services/dashboard.service.js';
import { createNotificationService, notificationService as defaultNotificationService } from '../services/notification.service.js';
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
  const resolvedDashboardService =
    deps.dashboardService ||
    (deps.prismaClient
      ? createDashboardService({
          prismaClient: deps.prismaClient,
          sessions: deps.sessionService,
          router: deps.routerService,
          queues: deps.jobQueues,
          realtime: deps.realtimeEvents,
        })
      : defaultDashboardService);

  const resolvedNotificationService =
    deps.notificationService ||
    (deps.prismaClient
      ? createNotificationService({ prismaClient: deps.prismaClient })
      : defaultNotificationService);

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
      authConfig: deps.authConfig,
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
      authConfig: deps.authConfig,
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
      authConfig: deps.authConfig,
      switchIpLimiter: deps.deviceSwitchIpRateLimiter,
      switchTargetLimiter: deps.deviceSwitchTargetRateLimiter,
    }),
  );
  router.use(
    '/api/vouchers',
    createVouchersRouter({
      voucherService: deps.voucherService,
      authConfig: deps.authConfig,
      ipRateLimiter: deps.voucherIpRateLimiter,
      macRateLimiter: deps.voucherMacRateLimiter,
      lostCodeIpLimiter: deps.lostCodeIpRateLimiter,
      lostCodeTargetLimiter: deps.lostCodeTargetLimiter,
    }),
  );
  router.use(
    '/api/admin',
    createAdminRouter({
      adminService: deps.adminService,
      pricingService: resolvedPricingService,
      dashboardService: resolvedDashboardService,
      notificationService: resolvedNotificationService,
      prismaClient: deps.prismaClient,
      authConfig: deps.authConfig,
    }),
  );

  return router;
}
