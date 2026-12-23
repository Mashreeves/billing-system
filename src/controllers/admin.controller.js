import { asyncHandler } from '../lib/errors.js';
import {
  ADMIN_CSRF_COOKIE,
  clearAdminAuthCookies,
  generateCsrfToken,
  parseCookies,
  setAdminAuthCookies,
} from '../middleware/auth.js';
import { adminService as defaultAdminService } from '../services/admin.service.js';
import { pricingService as defaultPricingService } from '../services/pricing.service.js';

export function createAdminController(
  adminService = defaultAdminService,
  { authConfig, pricingService = defaultPricingService } = {},
) {
  const login = asyncHandler(async (req, res) => {
    const result = await adminService.login(req.body);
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

  const listPackages = asyncHandler(async (_req, res) => {
    const packages = await adminService.listAllPackages();
    res.status(200).json({ data: packages, meta: { count: packages.length } });
  });

  const createPackage = asyncHandler(async (req, res) => {
    const created = await adminService.createPackage(req.body, { adminId: req.admin.id });
    res.status(201).json({ data: created });
  });

  const updatePackage = asyncHandler(async (req, res) => {
    const updated = await adminService.updatePackage(req.params.id, req.body, {
      adminId: req.admin.id,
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
    });
    res.status(202).json({ data: result });
  });

  const revokeSession = asyncHandler(async (req, res) => {
    const result = await adminService.revokeSession(req.params.id, {
      adminId: req.admin.id,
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
    const created = await adminService.createRouter(req.body, { adminId: req.admin.id });
    res.status(201).json({ data: created });
  });

  const updateRouter = asyncHandler(async (req, res) => {
    const updated = await adminService.updateRouter(req.params.id, req.body, {
      adminId: req.admin.id,
    });
    res.status(200).json({ data: updated });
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
    const ipAddress = typeof req.ip === 'string' && req.ip.startsWith('::ffff:') ? req.ip.slice(7) : req.ip;
    const updated = await pricingService.updatePricing(req.body, {
      admin: req.admin,
      ipAddress,
    });
    res.status(200).json({ data: updated });
  });

  const listPriceHistory = asyncHandler(async (req, res) => {
    const result = await pricingService.listPriceHistory(req.query);
    res.status(200).json({ data: result.items, meta: result.pagination });
  });

  return {
    login,
    logout,
    getMe,
    changePassword,
    getSystemInfo,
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
    testRouterConnection,
    getStatsSummary,
  };
}
