import { Router } from 'express';
import { createAdminController } from '../controllers/admin.controller.js';
import {
  createAuthenticateAdmin,
  requireOwner,
  requirePasswordRotated,
  requireRole,
  STAFF_WRITE_ROLES,
  verifyCsrfForCookieAuth,
} from '../middleware/auth.js';
import { authRateLimiter } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import {
  adminLoginBodySchema,
  changePasswordBodySchema,
  createPackageBodySchema,
  createRouterBodySchema,
  listSessionsQuerySchema,
  listTransactionsQuerySchema,
  previewPricingBodySchema,
  priceHistoryQuerySchema,
  statsSummaryQuerySchema,
  updatePackageBodySchema,
  updatePricingBodySchema,
  updateRouterBodySchema,
  uuidIdParamsSchema,
} from '../validators/admin.validator.js';

export function createAdminRouter({ adminService, pricingService, prismaClient, authConfig } = {}) {
  const router = Router();
  const controller = createAdminController(adminService, { authConfig, pricingService });
  const authenticate = createAuthenticateAdmin({ prismaClient, authConfig });
  const requireStaffWrite = requireRole(...STAFF_WRITE_ROLES);

  // Public auth endpoint (strictly rate-limited; sets httpOnly session + CSRF cookies)
  router.post(
    '/auth/login',
    authRateLimiter,
    validate({ body: adminLoginBodySchema }),
    controller.login,
  );

  // All subsequent admin endpoints require a valid, active AdminUser session (cookie or Bearer JWT)
  // plus CSRF verification for all cookie-authenticated state-changing requests.
  router.use(authenticate);
  router.use(verifyCsrfForCookieAuth);

  // Auth lifecycle routes accessible even before rotating a default seed password
  router.get('/auth/me', controller.getMe);
  router.post('/auth/logout', controller.logout);
  router.post(
    '/auth/change-password',
    authRateLimiter,
    validate({ body: changePasswordBodySchema }),
    controller.changePassword,
  );

  // Enforce mandatory password rotation on first login when the seed password is still active
  router.use(requirePasswordRotated);

  // OWNER-only system overview (role enforced on server AND hidden for STAFF in UI)
  router.get('/system/info', requireOwner, controller.getSystemInfo);

  // Pricing & portal speed display settings (STAFF read-only; OWNER-only mutations)
  router.get('/pricing', controller.getPricing);
  router.post(
    '/pricing/preview',
    validate({ body: previewPricingBodySchema }),
    controller.previewPricing,
  );
  router.put(
    '/pricing',
    requireOwner,
    validate({ body: updatePricingBodySchema }),
    controller.updatePricing,
  );
  router.get(
    '/pricing/history',
    validate({ query: priceHistoryQuerySchema }),
    controller.listPriceHistory,
  );

  // Packages management
  router.get('/packages', controller.listPackages);
  router.post(
    '/packages',
    requireStaffWrite,
    validate({ body: createPackageBodySchema }),
    controller.createPackage,
  );
  router.patch(
    '/packages/:id',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema, body: updatePackageBodySchema }),
    controller.updatePackage,
  );

  // Transactions ledger, CSV export & manual Daraja reconciliation
  router.get(
    '/transactions',
    validate({ query: listTransactionsQuerySchema }),
    controller.listTransactions,
  );
  router.get(
    '/transactions/export',
    validate({ query: listTransactionsQuerySchema }),
    controller.exportTransactionsCsv,
  );
  router.get(
    '/transactions/:id',
    validate({ params: uuidIdParamsSchema }),
    controller.getTransactionDetail,
  );
  router.post(
    '/transactions/:id/reconcile',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema }),
    controller.reconcileTransaction,
  );

  // Sessions ledger, provisioning retry & manual revoke
  router.get('/sessions', validate({ query: listSessionsQuerySchema }), controller.listSessions);
  router.post(
    '/sessions/:id/retry-provision',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema }),
    controller.retryProvisionSession,
  );
  router.post(
    '/sessions/:id/revoke',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema }),
    controller.revokeSession,
  );

  // Router diagnostics, router registry & revenue KPIs
  router.get('/router/status', controller.getRouterStatus);
  router.get('/routers', controller.listRouters);
  router.post(
    '/routers',
    requireStaffWrite,
    validate({ body: createRouterBodySchema }),
    controller.createRouter,
  );
  router.patch(
    '/routers/:id',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema, body: updateRouterBodySchema }),
    controller.updateRouter,
  );
  router.post(
    '/routers/:id/test',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema }),
    controller.testRouterConnection,
  );
  router.get('/stats/summary', validate({ query: statsSummaryQuerySchema }), controller.getStatsSummary);

  return router;
}
