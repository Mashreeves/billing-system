import crypto from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { createAuthorizeSessionProcessor } = await import('../src/jobs/authorize-session.js');
const { parseStkCallback } = await import('../src/lib/normalizers.js');
const { signPortalAccessToken } = await import('../src/lib/portalToken.js');
const { prisma } = await import('../src/lib/prisma.js');
const { createAdminService } = await import('../src/services/admin.service.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { createDashboardService } = await import('../src/services/dashboard.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createNotificationService } = await import('../src/services/notification.service.js');
const { createPricingService } = await import('../src/services/pricing.service.js');
const { createSessionService } = await import('../src/services/session.service.js');
const { createSmsService } = await import('../src/services/sms.js');
const { createVoucherService } = await import('../src/services/voucher.service.js');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const TEST_PEPPER = 'stage-d-admin-vouchers-test-pepper-32-chars-minimum';

describe('Stage D: Admin Vouchers (Both Sources, Masked Only, Revoke + Audit) & Overview Voucher/Lockout KPIs', () => {
  const runId = crypto.randomBytes(3).toString('hex');
  const createdSessionIds = [];
  const createdVoucherIds = [];
  const createdTransactionIds = [];
  const createdCustomerIds = [];
  const createdPackageIds = [];
  const createdSecurityEventIds = [];

  let adminUser = null;
  let adminCookies = '';
  let adminCsrf = '';
  let testPkg = null;
  let mockRouter = null;
  let server = null;
  let baseUrl = '';
  let billingSvc = null;
  let sessionSvc = null;
  let voucherSvc = null;
  let authorizeProcessor = null;

  function extractCookies(res) {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const pairs = [];
    let csrf = '';
    for (const line of raw) {
      const part = line.split(';')[0];
      if (!part) continue;
      pairs.push(part);
      if (part.startsWith('wifi_admin_csrf=')) {
        csrf = decodeURIComponent(part.slice('wifi_admin_csrf='.length));
      }
    }
    return { cookieHeader: pairs.join('; '), csrf };
  }

  beforeAll(async () => {
    const ownerPass = 'StageDOwner!2026';
    adminUser = await prisma.adminUser.create({
      data: {
        email: `stgd-${runId}@test.local`,
        passwordHash: await bcrypt.hash(ownerPass, 10),
        name: 'Stage D Owner',
        role: 'OWNER',
        isActive: true,
        mustChangePassword: false,
      },
    });

    testPkg = await prisma.package.create({
      data: {
        code: `STGD_${runId}`.toUpperCase(),
        name: 'Stage D 1Hr Pass',
        priceKes: 20,
        durationMinutes: 60,
        downloadSpeedKbps: 5120,
        uploadSpeedKbps: 2048,
        maxDevices: 1,
        routerProfileName: 'pkg-1hr-5m',
        isActive: true,
        sortOrder: 97,
      },
    });
    createdPackageIds.push(testPkg.id);

    mockRouter = createMockRouter({ log: silentLogger });
    const sms = createSmsService({ provider: 'log', isProd: false, log: silentLogger });
    const pricingSvc = createPricingService({ prismaClient: prisma, log: silentLogger });
    const notifSvc = createNotificationService({ prismaClient: prisma, sms, log: silentLogger });
    const realtime = {
      emitPaymentUpdated() {},
      emitSessionProvisioning() {},
      emitSessionActive() {},
      emitSessionFailed() {},
      emitSessionExpired() {},
      emitSessionTether() {},
      emitAdminUpdate() {},
    };

    const inlineQueues = {
      async enqueueAuthorizeSession({ transactionId }) {
        await authorizeProcessor({ data: { transactionId } });
      },
      async enqueueProvisionSession() {},
    };

    sessionSvc = createSessionService({
      prismaClient: prisma,
      router: mockRouter,
      queues: inlineQueues,
      realtime,
      sms,
      notifications: notifSvc,
      pricing: pricingSvc,
      invalidateCache: async () => {},
      log: silentLogger,
    });

    voucherSvc = createVoucherService({
      prismaClient: prisma,
      sessions: sessionSvc,
      queues: inlineQueues,
      pricing: pricingSvc,
      notifications: notifSvc,
      sms,
      voucherConfig: {
        pepper: TEST_PEPPER,
        previousPepper: '',
        minResponseMs: 0,
        revealTtlSeconds: 600,
      },
      log: silentLogger,
    });

    authorizeProcessor = createAuthorizeSessionProcessor({
      prismaClient: prisma,
      router: mockRouter,
      notifications: notifSvc,
      vouchers: voucherSvc,
      realtime,
      log: silentLogger,
    });

    billingSvc = createBillingService({
      prismaClient: prisma,
      mpesa: {
        parseStkCallback,
        async initiateStkPush() {
          return {
            merchantRequestId: `mr_stgd_${crypto.randomBytes(3).toString('hex')}`,
            checkoutRequestId: `ws_CO_STGD_${crypto.randomBytes(4).toString('hex')}`,
            responseCode: '0',
            responseDescription: 'Accepted',
            customerMessage: 'Enter PIN',
          };
        },
      },
      queues: inlineQueues,
      realtime,
      pricing: pricingSvc,
      log: silentLogger,
    });

    const dashboardSvc = createDashboardService({
      prismaClient: prisma,
      router: mockRouter,
      sessions: sessionSvc,
      queues: inlineQueues,
      realtime,
      cacheGet: null,
      cacheSet: null,
      invalidateCache: async () => {},
      log: silentLogger,
    });

    const testAuthConfig = {
      jwtSecret: 'stage-d-jwt-secret-must-be-at-least-32-chars-long',
      jwtExpiresIn: '1h',
      sessionTimeoutMinutes: 60,
      cookieSecure: false,
    };

    const adminSvc = createAdminService({
      prismaClient: prisma,
      billing: billingSvc,
      sessions: sessionSvc,
      router: mockRouter,
      queues: inlineQueues,
      authConfig: testAuthConfig,
      log: silentLogger,
    });

    const app = createApp({
      prismaClient: prisma,
      billingService: billingSvc,
      sessionService: sessionSvc,
      voucherService: voucherSvc,
      pricingService: pricingSvc,
      dashboardService: dashboardSvc,
      adminService: adminSvc,
      notificationService: notifSvc,
      authConfig: testAuthConfig,
    });

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const loginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: adminUser.email, password: ownerPass }),
    });
    expect(loginRes.status).toBe(200);
    const extracted = extractCookies(loginRes);
    adminCookies = extracted.cookieHeader;
    adminCsrf = extracted.csrf;
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (createdSecurityEventIds.length > 0) {
      await prisma.voucherSecurityEvent.deleteMany({ where: { id: { in: createdSecurityEventIds } } });
    }
    if (createdSessionIds.length > 0) {
      await prisma.smsNotification.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await prisma.session.deleteMany({ where: { id: { in: createdSessionIds } } });
    }
    if (createdVoucherIds.length > 0) {
      await prisma.voucher.deleteMany({ where: { id: { in: createdVoucherIds } } });
    }
    if (createdTransactionIds.length > 0) {
      await prisma.smsNotification.deleteMany({ where: { transactionId: { in: createdTransactionIds } } });
      await prisma.paymentCallback.deleteMany({ where: { transactionId: { in: createdTransactionIds } } });
      await prisma.transaction.deleteMany({ where: { id: { in: createdTransactionIds } } });
    }
    if (createdCustomerIds.length > 0) {
      await prisma.customer.deleteMany({ where: { id: { in: createdCustomerIds } } });
    }
    if (createdPackageIds.length > 0) {
      await prisma.package.deleteMany({ where: { id: { in: createdPackageIds } } });
    }
    if (adminUser?.id) {
      await prisma.adminAuditLog.deleteMany({ where: { adminId: adminUser.id } });
      await prisma.adminUser.deleteMany({ where: { id: adminUser.id } });
    }
  });

  it('lists BOTH PAYMENT and ADMIN_BATCH vouchers with masked codes ONLY, revokes with reason + router disconnect + audit log, and exposes real Overview voucher/lockout KPIs', async () => {
    const phone = `25475${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    const mac = `AA:BB:CC:D1:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const receipt = `QSD${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    // 1. Create a PAYMENT voucher via real payment settlement
    const init = await billingSvc.initiatePayment({
      packageId: testPkg.id,
      phone,
      mac,
      ipAddress: '10.5.50.161',
    });
    createdTransactionIds.push(init.transactionId);
    const txRow = await prisma.transaction.findUnique({ where: { id: init.transactionId } });
    createdCustomerIds.push(txRow.customerId);

    await billingSvc.settleTransaction({
      checkoutRequestId: txRow.checkoutRequestId,
      resultCode: 0,
      mpesaReceiptNumber: receipt,
      paidAmount: testPkg.priceKes,
      paidPhone: phone,
      source: 'callback',
    });

    const payVoucher = await prisma.voucher.findUnique({ where: { transactionId: init.transactionId } });
    expect(payVoucher).toBeTruthy();
    createdVoucherIds.push(payVoucher.id);
    createdSessionIds.push(payVoucher.boundSessionId);

    // Reveal once with bound portal cookie to prove the admin API NEVER returns this plain code
    const revealCookie = `wifi_portal_access=${signPortalAccessToken({
      macAddress: mac,
      transactionId: init.transactionId,
      secret: 'stage-d-jwt-secret-must-be-at-least-32-chars-long',
    })}`;
    const revealRes = await fetch(`${baseUrl}/api/vouchers/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: revealCookie },
      body: JSON.stringify({ transactionId: init.transactionId, mac }),
    });
    const plainPaymentCode = (await revealRes.json()).data.code;
    expect(plainPaymentCode).toBeTruthy();

    // 2. Create an ADMIN_BATCH of 2 vouchers via Admin API
    const batchRes = await fetch(`${baseUrl}/api/admin/vouchers/batch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookies,
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({ packageId: testPkg.id, quantity: 2 }),
    });
    expect(batchRes.status).toBe(201);
    const batchData = (await batchRes.json()).data;
    expect(batchData.codes).toHaveLength(2);
    const batchRows = await prisma.voucher.findMany({ where: { batchId: batchData.batchId } });
    createdVoucherIds.push(...batchRows.map((b) => b.id));

    // Mark one batch voucher EXPIRED to verify Overview expiredToday counter
    await prisma.voucher.update({ where: { id: batchRows[1].id }, data: { status: 'EXPIRED' } });

    // Record real voucher security events (FAILED_REDEEM + LOCKOUT_TRIGGERED)
    const ev1 = await prisma.voucherSecurityEvent.create({
      data: {
        eventType: 'FAILED_REDEEM',
        scope: 'ip',
        ipAddress: '198.51.100.210',
        macAddress: mac,
        failureCount: 3,
        reason: 'not_found',
      },
    });
    const ev2 = await prisma.voucherSecurityEvent.create({
      data: {
        eventType: 'LOCKOUT_TRIGGERED',
        scope: 'ip',
        ipAddress: '198.51.100.210',
        macAddress: mac,
        failureCount: 5,
        lockoutSeconds: 900,
        lockoutLevel: 1,
        reason: 'threshold_exceeded',
      },
    });
    createdSecurityEventIds.push(ev1.id, ev2.id);

    // 3. GET /api/admin/vouchers -> lists BOTH sources, masked codes ONLY, never exposes plaintext or codeHash
    const listAllRes = await fetch(
      `${baseUrl}/api/admin/vouchers?packageId=${encodeURIComponent(testPkg.id)}&limit=20`,
      { headers: { cookie: adminCookies } },
    );
    expect(listAllRes.status).toBe(200);
    const listAllText = await listAllRes.text();
    expect(listAllText).not.toContain(plainPaymentCode);
    expect(listAllText).not.toContain(payVoucher.codeHash);
    expect(listAllText).not.toContain(batchData.codes[0]);

    const listAll = JSON.parse(listAllText);
    expect(listAll.data).toHaveLength(3);
    const payItem = listAll.data.find((v) => v.id === payVoucher.id);
    expect(payItem).toMatchObject({
      source: 'PAYMENT',
      status: 'ACTIVE',
      maskedCode: `••••-••••-${payVoucher.codeLast4}`,
      boundMacAddress: mac,
      boundPhone: phone,
    });
    expect(payItem.transaction?.mpesaReceiptNumber).toBe(receipt);
    expect(payItem.issuedAt).toBeTruthy();
    expect(payItem.expiresAt).toBeTruthy();

    // Filter by source=PAYMENT and search by receipt
    const listPayRes = await fetch(
      `${baseUrl}/api/admin/vouchers?source=PAYMENT&search=${encodeURIComponent(receipt)}`,
      { headers: { cookie: adminCookies } },
    );
    const listPay = await listPayRes.json();
    expect(listPayRes.status).toBe(200);
    expect(listPay.data).toHaveLength(1);
    expect(listPay.data[0].id).toBe(payVoucher.id);

    // 4. GET /api/admin/dashboard/overview -> verifies voucher & security KPIs
    const ovRes = await fetch(`${baseUrl}/api/admin/dashboard/overview?range=today`, {
      headers: { cookie: adminCookies },
    });
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()).data;
    expect(ov.kpis.vouchers.issuedToday).toBeGreaterThanOrEqual(3);
    expect(ov.kpis.vouchers.paymentIssuedToday).toBeGreaterThanOrEqual(1);
    expect(ov.kpis.vouchers.batchIssuedToday).toBeGreaterThanOrEqual(2);
    expect(ov.kpis.vouchers.activeCodes).toBeGreaterThanOrEqual(1);
    expect(ov.kpis.vouchers.expiredToday).toBeGreaterThanOrEqual(1);
    expect(ov.kpis.vouchers.failedRedemptionsToday).toBeGreaterThanOrEqual(1);
    expect(ov.kpis.vouchers.lockoutsToday).toBeGreaterThanOrEqual(1);
    expect(ov.needsAttentionPreview.voucherLockouts24h).toBeGreaterThanOrEqual(1);

    // 5. POST /api/admin/vouchers/:id/revoke requires reason (>= 3 chars)
    const badRevokeRes = await fetch(`${baseUrl}/api/admin/vouchers/${payVoucher.id}/revoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookies,
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({ reason: 'no' }),
    });
    expect(badRevokeRes.status).toBe(400);

    // Valid revoke disconnects bound active session on router & writes audit log WITHOUT plain code
    const revokeRes = await fetch(`${baseUrl}/api/admin/vouchers/${payVoucher.id}/revoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookies,
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({ reason: 'Customer requested refund in Stage D test' }),
    });
    expect(revokeRes.status).toBe(200);
    const revokedBody = (await revokeRes.json()).data;
    expect(revokedBody.status).toBe('REVOKED');
    expect(revokedBody.maskedCode).toBe(`••••-••••-${payVoucher.codeLast4}`);
    expect(revokedBody.sessionRevoked).toBe(true);

    const dbSessAfter = await prisma.session.findUnique({ where: { id: payVoucher.boundSessionId } });
    expect(dbSessAfter.status).toBe('REVOKED');
    expect(mockRouter._inspect().active.size).toBe(0);

    // Audit log recorded VOUCHER_REVOKED with reason & masked code only
    const auditRow = await prisma.adminAuditLog.findFirst({
      where: { action: 'VOUCHER_REVOKED', targetId: payVoucher.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(auditRow).toBeTruthy();
    expect(JSON.stringify(auditRow.metadata)).toContain('Customer requested refund in Stage D test');
    expect(JSON.stringify(auditRow.metadata)).not.toContain(plainPaymentCode);

    // Second revoke on already-revoked voucher returns 409
    const dupRevokeRes = await fetch(`${baseUrl}/api/admin/vouchers/${payVoucher.id}/revoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookies,
        'x-csrf-token': adminCsrf,
      },
      body: JSON.stringify({ reason: 'Duplicate revoke attempt' }),
    });
    expect(dupRevokeRes.status).toBe(409);
  });
});
