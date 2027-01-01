import { asyncHandler } from '../lib/errors.js';
import {
  ADMIN_CSRF_COOKIE,
  clearAdminAuthCookies,
  generateCsrfToken,
  parseCookies,
  setAdminAuthCookies,
} from '../middleware/auth.js';
import { adminService as defaultAdminService } from '../services/admin.service.js';
import { dashboardService as defaultDashboardService } from '../services/dashboard.service.js';
import { notificationService as defaultNotificationService } from '../services/notification.service.js';
import { pricingService as defaultPricingService } from '../services/pricing.service.js';

function cleanRequestIp(req) {
  const ip = req?.ip;
  return typeof ip === 'string' && ip.startsWith('::ffff:') ? ip.slice(7) : ip || null;
}

export function createAdminController(
  adminService = defaultAdminService,
  {
    authConfig,
    pricingService = defaultPricingService,
    dashboardService = defaultDashboardService,
    notificationService = defaultNotificationService,
  } = {},
) {
  const login = asyncHandler(async (req, res) => {
    const result = await adminService.login(req.body, { ipAddress: cleanRequestIp(req) });
    const csrfToken = generateCsrfToken();

    setAdminAuthCookies(req, res, {
      accessToken: result.accessToken,
      csrfToken,
      authConfig,
    });

    res.status(200).json({
      data: {
        ...result,
        csrfToken,
      },
    });
  });

  const logout = asyncHandler(async (req, res) => {
    clearAdminAuthCookies(req, res, { authConfig });
    res.status(200).json({ data: { loggedOut: true } });
  });

  const getMe = asyncHandler(async (req, res) => {
    const profile = await adminService.getProfile(req.admin.id);
    const cookies = parseCookies(req.headers.cookie);
    const csrfToken = cookies[ADMIN_CSRF_COOKIE] || null;

    res.status(200).json({
      data: {
        ...profile,
        csrfToken,
        sessionExpiresAt: req.sessionExpiresAt || null,
      },
    });
  });

  const changePassword = asyncHandler(async (req, res) => {
    const result = await adminService.changePassword(req.admin.id, req.body);
    res.status(200).json({ data: result });
  });

  const getSystemInfo = asyncHandler(async (_req, res) => {
    const info = await adminService.getSystemInfo();
    res.status(200).json({ data: info });
  });

  const getMpesaDiagnostics = asyncHandler(async (req, res) => {
    const diagnostics = await adminService.getMpesaDiagnostics({
      probeCallback: Boolean(req.query?.probeCallback),
    });
    res.status(200).json({ data: diagnostics });
  });

  const getDashboardOverview = asyncHandler(async (req, res) => {
    const overview = await dashboardService.getOverview(req.query);
    res.status(200).json({ data: overview });
  });

  const listUsers = asyncHandler(async (req, res) => {
    const result = await dashboardService.listUsers(req.query);
    res.status(200).json({ data: result.items, meta: result.pagination });
  });

  const getUserDetail = asyncHandler(async (req, res) => {
    const detail = await dashboardService.getUserDetail(req.params.id);
    res.status(200).json({ data: detail });
  });

  const listOnlineNow = asyncHandler(async (req, res) => {
    const result = await dashboardService.listOnlineNow(req.query);
    res.status(200).json({ data: result.items, meta: result.pagination });
  });

  const disconnectOnlineSession = asyncHandler(async (req, res) => {
    const result = await dashboardService.disconnectOnlineSession(req.params.id, {
      reason: req.body.reason,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: result });
  });

  const getNeedsAttention = asyncHandler(async (req, res) => {
    const result = await dashboardService.getNeedsAttention(req.query);
    res.status(200).json({ data: result });
  });

  const connectNeedsAttention = asyncHandler(async (req, res) => {
    const result = await dashboardService.connectPaidTransaction(req.params.id, {
      note: req.body?.note ?? null,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: result });
  });

  const listVouchers = asyncHandler(async (req, res) => {
    const result = await dashboardService.listVouchers(req.query);
    res.status(200).json({
      data: result.items,
      meta: { ...result.pagination, ...(result.summary ? { summary: result.summary } : {}) },
    });
  });

  const createVoucherBatch = asyncHandler(async (req, res) => {
    const result = await dashboardService.createVoucherBatch(req.body, {
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(201).json({ data: result });
  });

  const cancelVoucher = asyncHandler(async (req, res) => {
    const result = await dashboardService.cancelVoucher(req.params.id, {
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: result });
  });

  const revokeVoucher = asyncHandler(async (req, res) => {
    const result = await dashboardService.revokeVoucher(req.params.id, {
      reason: req.body.reason,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: result });
  });

  const getReports = asyncHandler(async (req, res) => {
    const result = await dashboardService.getReports(req.query);
    res.status(200).json({ data: result });
  });

  const exportReportsCsv = asyncHandler(async (req, res) => {
    const csv = await dashboardService.exportReportsCsv(req.query);
    const suffix = req.query.groupBy || 'day';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="wifi-billing-report-${suffix}.csv"`);
    res.status(200).send(csv);
  });

  const listAuditLogs = asyncHandler(async (req, res) => {
    const result = await dashboardService.listAuditLogs(req.query);
    res.status(200).json({ data: result.items, meta: { ...result.pagination, type: result.type } });
  });

  const listStaff = asyncHandler(async (_req, res) => {
    const staff = await dashboardService.listStaff();
    res.status(200).json({ data: staff, meta: { count: staff.length } });
  });

  const createStaff = asyncHandler(async (req, res) => {
    const created = await dashboardService.createStaff(req.body, {
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(201).json({ data: created });
  });

  const updateStaff = asyncHandler(async (req, res) => {
    const updated = await dashboardService.updateStaff(req.params.id, req.body, {
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: updated });
  });

  const resetStaffPassword = asyncHandler(async (req, res) => {
    const result = await dashboardService.resetStaffPassword(req.params.id, req.body, {
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: result });
  });

  const listPackages = asyncHandler(async (_req, res) => {
    const packages = await adminService.listAllPackages();
    res.status(200).json({ data: packages, meta: { count: packages.length } });
  });

  const createPackage = asyncHandler(async (req, res) => {
    const created = await adminService.createPackage(req.body, {
      adminId: req.admin.id,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(201).json({ data: created });
  });

  const updatePackage = asyncHandler(async (req, res) => {
    const updated = await adminService.updatePackage(req.params.id, req.body, {
      adminId: req.admin.id,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: updated });
  });

  const listTransactions = asyncHandler(async (req, res) => {
    const result = await adminService.listTransactions(req.query);
    res.status(200).json({ data: result.items, meta: result.pagination });
  });

  const exportTransactionsCsv = asyncHandler(async (req, res) => {
    const csv = await adminService.exportTransactionsCsv(req.query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="wifi-hub-transactions.csv"');
    res.status(200).send(csv);
  });

  const getTransactionDetail = asyncHandler(async (req, res) => {
    const detail = await adminService.getTransactionDetail(req.params.id);
    res.status(200).json({ data: detail });
  });

  const reconcileTransaction = asyncHandler(async (req, res) => {
    const result = await adminService.reconcileTransaction(req.params.id, {
      adminId: req.admin.id,
    });
    res.status(200).json({ data: result });
  });

  const listSessions = asyncHandler(async (req, res) => {
    const result = await adminService.listSessions(req.query);
    res.status(200).json({ data: result.items, meta: result.pagination });
  });

  const retryProvisionSession = asyncHandler(async (req, res) => {
    const result = await adminService.retryProvisionSession(req.params.id, {
      adminId: req.admin.id,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(202).json({ data: result });
  });

  const revokeSession = asyncHandler(async (req, res) => {
    const result = await adminService.revokeSession(req.params.id, {
      adminId: req.admin.id,
      admin: req.admin,
      reason: req.body?.reason ?? null,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: result });
  });

  const getRouterStatus = asyncHandler(async (_req, res) => {
    const result = await adminService.getRouterStatus();
    res.status(200).json({ data: result });
  });

  const listRouters = asyncHandler(async (_req, res) => {
    const routers = await adminService.listRouters();
    res.status(200).json({ data: routers, meta: { count: routers.length } });
  });

  const createRouter = asyncHandler(async (req, res) => {
    const created = await adminService.createRouter(req.body, {
      adminId: req.admin.id,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(201).json({ data: created });
  });

  const updateRouter = asyncHandler(async (req, res) => {
    const updated = await adminService.updateRouter(req.params.id, req.body, {
      adminId: req.admin.id,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: updated });
  });

  const deleteRouter = asyncHandler(async (req, res) => {
    const deleted = await adminService.deleteRouter(req.params.id, {
      adminId: req.admin.id,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: deleted });
  });

  const testRouterConnection = asyncHandler(async (req, res) => {
    const result = await adminService.testRouterConnection(req.params.id, {
      adminId: req.admin.id,
    });
    res.status(200).json({ data: result });
  });

  const getStatsSummary = asyncHandler(async (req, res) => {
    const summary = await adminService.getStatsSummary(req.query);
    res.status(200).json({ data: summary });
  });

  const getPricing = asyncHandler(async (_req, res) => {
    const overview = await pricingService.getAdminPricingOverview();
    res.status(200).json({ data: overview });
  });

  const previewPricing = asyncHandler(async (req, res) => {
    const preview = await pricingService.previewPricing(req.body);
    res.status(200).json({ data: preview });
  });

  const updatePricing = asyncHandler(async (req, res) => {
    const updated = await pricingService.updatePricing(req.body, {
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: updated });
  });

  const listPriceHistory = asyncHandler(async (req, res) => {
    const result = await pricingService.listPriceHistory(req.query);
    res.status(200).json({ data: result.items, meta: result.pagination });
  });

  const listTetherEvents = asyncHandler(async (req, res) => {
    const result = await dashboardService.listTetherEvents(req.query);
    res.status(200).json({
      data: result.items,
      meta: {
        ...result.pagination,
        policy: result.policy,
        counts: result.counts,
      },
    });
  });

  const listFlaggedSessions = asyncHandler(async (req, res) => {
    const result = await dashboardService.listFlaggedSessions(req.query);
    res.status(200).json({ data: result.items, meta: result.pagination });
  });

  const clearSessionReviewFlag = asyncHandler(async (req, res) => {
    const result = await dashboardService.clearSessionReviewFlag(req.params.id, {
      note: req.body?.note ?? null,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: result });
  });

  const resumeTetherSession = asyncHandler(async (req, res) => {
    const result = await dashboardService.resumeTetherSuspendedSession(req.params.id, {
      note: req.body?.note ?? null,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: result });
  });

  const getNotificationSettings = asyncHandler(async (_req, res) => {
    const overview = await notificationService.getAdminSettingsOverview();
    res.status(200).json({ data: overview });
  });

  const updateNotificationSettings = asyncHandler(async (req, res) => {
    const updated = await notificationService.updateSettings(req.body, {
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: updated });
  });

  const listNotificationLogs = asyncHandler(async (req, res) => {
    const result = await notificationService.listNotifications(req.query);
    res.status(200).json({ data: result.items, meta: result.pagination });
  });

  const sendTestSms = asyncHandler(async (req, res) => {
    const result = await notificationService.sendTestSms({
      phone: req.body.phone,
      language: req.body.language,
      admin: req.admin,
      ipAddress: cleanRequestIp(req),
    });
    res.status(200).json({ data: result });
  });

  return {
    login,
    logout,
    getMe,
    changePassword,
    getSystemInfo,
    getMpesaDiagnostics,
    getDashboardOverview,
    listUsers,
    getUserDetail,
    listOnlineNow,
    disconnectOnlineSession,
    getNeedsAttention,
    connectNeedsAttention,
    listVouchers,
    createVoucherBatch,
    cancelVoucher,
    revokeVoucher,
    getReports,
    exportReportsCsv,
    listAuditLogs,
    listStaff,
    createStaff,
    updateStaff,
    resetStaffPassword,
    getPricing,
    previewPricing,
    updatePricing,
    listPriceHistory,
    listPackages,
    createPackage,
    updatePackage,
    listTransactions,
    exportTransactionsCsv,
    getTransactionDetail,
    reconcileTransaction,
    listSessions,
    retryProvisionSession,
    revokeSession,
    getRouterStatus,
    listRouters,
    createRouter,
    updateRouter,
    deleteRouter,
    testRouterConnection,
    getStatsSummary,
    listTetherEvents,
    listFlaggedSessions,
    clearSessionReviewFlag,
    resumeTetherSession,
    getNotificationSettings,
    updateNotificationSettings,
    listNotificationLogs,
    sendTestSms,
  };
}
