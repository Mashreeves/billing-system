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
  auditLogsQuerySchema,
  changePasswordBodySchema,
  connectNeedsAttentionBodySchema,
  createPackageBodySchema,
  createRouterBodySchema,
  createStaffBodySchema,
  createVoucherBatchBodySchema,
  dashboardOverviewQuerySchema,
  disconnectOnlineBodySchema,
  listOnlineQuerySchema,
  listFlaggedSessionsQuerySchema,
  listNotificationLogsQuerySchema,
  listSessionsQuerySchema,
  listTetherEventsQuerySchema,
  listTransactionsQuerySchema,
  listUsersQuerySchema,
  listVouchersQuerySchema,
  mpesaDiagnosticsQuerySchema,
  needsAttentionQuerySchema,
  previewPricingBodySchema,
  priceHistoryQuerySchema,
  reportsExportQuerySchema,
  reportsQuerySchema,
  resetStaffPasswordBodySchema,
  revokeSessionBodySchema,
  revokeVoucherBodySchema,
  sendTestSmsBodySchema,
  statsSummaryQuerySchema,
  tetherSessionActionBodySchema,
  updateNotificationSettingsBodySchema,
  updatePackageBodySchema,
  updatePricingBodySchema,
  updateRouterBodySchema,
  updateStaffBodySchema,
  uuidIdParamsSchema,
} from '../validators/admin.validator.js';

export function createAdminRouter({
  adminService,
  pricingService,
  dashboardService,
  notificationService,
  prismaClient,
  authConfig,
} = {}) {
  const router = Router();
  const controller = createAdminController(adminService, {
    authConfig,
    pricingService,
    dashboardService,
    notificationService,
  });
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

  // Auth lifecycle routes accessible even before rotating a default or reset password
  router.get('/auth/me', controller.getMe);
  router.post('/auth/logout', controller.logout);
  router.post(
    '/auth/change-password',
    authRateLimiter,
    validate({ body: changePasswordBodySchema }),
    controller.changePassword,
  );

  // Enforce mandatory password rotation when default seed password or admin reset flag is active
  router.use(requirePasswordRotated);

  // OWNER-only system overview, Daraja diagnostics, audit logs & staff management
  router.get('/system/info', requireOwner, controller.getSystemInfo);
  router.get(
    '/mpesa/diagnostics',
    requireOwner,
    validate({ query: mpesaDiagnosticsQuerySchema }),
    controller.getMpesaDiagnostics,
  );
  router.get(
    '/audit-logs',
    requireOwner,
    validate({ query: auditLogsQuerySchema }),
    controller.listAuditLogs,
  );
  router.get('/staff', requireOwner, controller.listStaff);
  router.post(
    '/staff',
    requireOwner,
    validate({ body: createStaffBodySchema }),
    controller.createStaff,
  );
  router.patch(
    '/staff/:id',
    requireOwner,
    validate({ params: uuidIdParamsSchema, body: updateStaffBodySchema }),
    controller.updateStaff,
  );
  router.post(
    '/staff/:id/reset-password',
    requireOwner,
    validate({ params: uuidIdParamsSchema, body: resetStaffPasswordBodySchema }),
    controller.resetStaffPassword,
  );

  // Live Overview, Users, Online Now & Needs Attention operational queues
  router.get(
    '/dashboard/overview',
    validate({ query: dashboardOverviewQuerySchema }),
    controller.getDashboardOverview,
  );
  router.get('/users', validate({ query: listUsersQuerySchema }), controller.listUsers);
  router.get('/users/:id', validate({ params: uuidIdParamsSchema }), controller.getUserDetail);
  router.get('/online', validate({ query: listOnlineQuerySchema }), controller.listOnlineNow);
  router.post(
    '/online/:id/disconnect',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema, body: disconnectOnlineBodySchema }),
    controller.disconnectOnlineSession,
  );
  router.get(
    '/needs-attention',
    validate({ query: needsAttentionQuerySchema }),
    controller.getNeedsAttention,
  );
  router.post(
    '/needs-attention/:id/connect',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema, body: connectNeedsAttentionBodySchema }),
    controller.connectNeedsAttention,
  );

  // Vouchers management (hashed storage; plain codes shown once at batch creation)
  router.get('/vouchers', validate({ query: listVouchersQuerySchema }), controller.listVouchers);
  router.post(
    '/vouchers/batch',
    requireStaffWrite,
    validate({ body: createVoucherBatchBodySchema }),
    controller.createVoucherBatch,
  );
  router.post(
    '/vouchers/:id/cancel',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema }),
    controller.cancelVoucher,
  );
  router.post(
    '/vouchers/:id/revoke',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema, body: revokeVoucherBodySchema }),
    controller.revokeVoucher,
  );

  // Revenue reports & CSV export
  router.get('/reports', validate({ query: reportsQuerySchema }), controller.getReports);
  router.get(
    '/reports/export',
    validate({ query: reportsExportQuerySchema }),
    controller.exportReportsCsv,
  );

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

  // Packages management (no hard-delete to preserve financial history)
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
    validate({ params: uuidIdParamsSchema, body: revokeSessionBodySchema }),
    controller.revokeSession,
  );

  // Hotspot (tethering) detection events & sessions flagged for admin review
  router.get(
    '/tether/events',
    validate({ query: listTetherEventsQuerySchema }),
    controller.listTetherEvents,
  );
  router.get(
    '/tether/flagged',
    validate({ query: listFlaggedSessionsQuerySchema }),
    controller.listFlaggedSessions,
  );
  router.post(
    '/tether/sessions/:id/clear-flag',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema, body: tetherSessionActionBodySchema }),
    controller.clearSessionReviewFlag,
  );
  router.post(
    '/tether/sessions/:id/resume',
    requireStaffWrite,
    validate({ params: uuidIdParamsSchema, body: tetherSessionActionBodySchema }),
    controller.resumeTetherSession,
  );

  // SMS Notifications settings (STAFF read-only; OWNER write), delivery logs & test SMS
  router.get('/notifications/settings', controller.getNotificationSettings);
  router.put(
    '/notifications/settings',
    requireOwner,
    validate({ body: updateNotificationSettingsBodySchema }),
    controller.updateNotificationSettings,
  );
  router.get(
    '/notifications/logs',
    validate({ query: listNotificationLogsQuerySchema }),
    controller.listNotificationLogs,
  );
  router.post(
    '/notifications/test',
    requireStaffWrite,
    authRateLimiter,
    validate({ body: sendTestSmsBodySchema }),
    controller.sendTestSms,
  );

  // Router diagnostics, router registry & legacy revenue KPIs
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
  router.delete(
    '/routers/:id',
    requireOwner,
    validate({ params: uuidIdParamsSchema }),
    controller.deleteRouter,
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
