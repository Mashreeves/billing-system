/**
 * Playwright End-to-End Test Suite (Stage G):
 * Runs a REAL Express + Socket.IO server backed by an isolated PostgreSQL test
 * database (`wifi_billing_test`) and the mock router driver.
 *
 * Daraja STK Push is stubbed ONLY inside this automated E2E harness so we can
 * verify the full browser experience end-to-end without real M-Pesa charges:
 *   1. Captive Portal flow: open /portal -> verify zero console/CSP errors, no
 *      speed chip & zero accept checkbox -> select package -> enter phone -> click Pay
 *      -> post realistic Daraja callback -> watch Socket.IO switch live UI to
 *      "Welcome back" active session -> reload and verify automatic MAC detection.
 *   2. Admin Dashboard flow: open /admin -> redirect to /admin/login -> login
 *      (httpOnly cookie + CSRF) -> inspect Overview & Transactions -> navigate
 *      to Sessions -> Revoke the active session with confirmation -> verify
 *      status becomes REVOKED in UI, PostgreSQL test DB, and mock router ->
 *      verify /admin/tether and /admin/notifications render with zero console errors.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
import { chromium } from 'playwright-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../..');

dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });

function buildTestDatabaseUrl(baseUrlString) {
  if (process.env.TEST_DATABASE_URL) {
    return process.env.TEST_DATABASE_URL;
  }
  const u = new URL(baseUrlString);
  u.pathname = '/wifi_billing_test';
  return u.toString();
}

function findPsqlBinary() {
  const candidates = [
    'C:\\Program Files\\PostgreSQL\\16\\bin\\psql.exe',
    'C:\\Program Files\\PostgreSQL\\15\\bin\\psql.exe',
    'psql',
  ];
  for (const c of candidates) {
    if (c === 'psql' || fs.existsSync(c)) return c;
  }
  return 'psql';
}

function findChromeExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function ensureIsolatedTestDatabase(testDbUrl) {
  const u = new URL(testDbUrl);
  const dbName = u.pathname.replace(/^\//, '');
  if (!/test/i.test(dbName)) {
    throw new Error(`Refusing to run E2E against non-test database "${dbName}"`);
  }

  const psql = findPsqlBinary();
  const env = { ...process.env, PGPASSWORD: decodeURIComponent(u.password || '') };
  const exists = execFileSync(
    psql,
    [
      '-h',
      u.hostname,
      '-p',
      u.port || '5432',
      '-U',
      decodeURIComponent(u.username || 'postgres'),
      '-d',
      'postgres',
      '-tAc',
      `SELECT 1 FROM pg_database WHERE datname = '${dbName}'`,
    ],
    { env, encoding: 'utf8' },
  ).trim();

  if (exists !== '1') {
    console.log(`[e2e] Creating isolated PostgreSQL test database "${dbName}"...`);
    execFileSync(
      psql,
      [
        '-h',
        u.hostname,
        '-p',
        u.port || '5432',
        '-U',
        decodeURIComponent(u.username || 'postgres'),
        '-d',
        'postgres',
        '-c',
        `CREATE DATABASE "${dbName}"`,
      ],
      { env, stdio: 'inherit' },
    );
  }

  // Apply committed Prisma migrations and seed idempotently against ONLY the test database
  const prismaBin = path.join(PROJECT_ROOT, 'node_modules/prisma/build/index.js');
  execFileSync(process.execPath, [prismaBin, 'migrate', 'deploy'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl },
    stdio: 'pipe',
  });
  execFileSync(process.execPath, [path.join(PROJECT_ROOT, 'prisma/seed.js')], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl },
    stdio: 'pipe',
  });
}

async function runE2E() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required in .env to derive the isolated test database URL');
  }

  const testDbUrl = buildTestDatabaseUrl(process.env.DATABASE_URL);
  ensureIsolatedTestDatabase(testDbUrl);

  // Configure isolated test environment BEFORE importing application modules
  process.env.NODE_ENV = 'test';
  process.env.LOG_LEVEL = 'silent';
  process.env.ENABLE_WORKERS = 'false';
  process.env.ROUTER_DRIVER = 'mock';
  process.env.DATABASE_URL = testDbUrl;
  process.env.JWT_SECRET = 'e2e-stage-g-jwt-secret-must-be-at-least-32-chars-long';
  process.env.MPESA_CALLBACK_SECRET = 'e2e-stage-g-callback-secret-token';
  process.env.ADMIN_COOKIE_SECURE = 'false';

  const adminDistIndex = path.join(PROJECT_ROOT, 'admin/dist/index.html');
  if (!fs.existsSync(adminDistIndex)) {
    throw new Error('admin/dist/index.html missing — run "npm run admin:build" first');
  }

  const { PrismaClient } = await import('@prisma/client');
  const testPrisma = new PrismaClient({ datasources: { db: { url: testDbUrl } } });

  const { createApp } = await import('../../src/app.js');
  const { parseStkCallback } = await import('../../src/lib/normalizers.js');
  const { createAuthorizeSessionProcessor } = await import('../../src/jobs/authorize-session.js');
  const { createAdminService } = await import('../../src/services/admin.service.js');
  const { createBillingService } = await import('../../src/services/billing.service.js');
  const { createDashboardService } = await import('../../src/services/dashboard.service.js');
  const { createMockRouter } = await import('../../src/services/drivers/mock.router.js');
  const { createNotificationService } = await import('../../src/services/notification.service.js');
  const { createPricingService } = await import('../../src/services/pricing.service.js');
  const { createSessionService } = await import('../../src/services/session.service.js');
  const { createSmsService } = await import('../../src/services/sms.js');
  const { createVoucherService } = await import('../../src/services/voucher.service.js');
  const { createRealtimeEmitter, initSocketServer } = await import('../../src/sockets/index.js');

  const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
  const runId = crypto.randomBytes(3).toString('hex');
  const e2eEmail = `e2e-owner-${runId}@test.local`;
  const e2ePassword = 'E2eStrongOwner!2026';
  const e2ePhone = `2547${Math.floor(10000000 + Math.random() * 89999999)}`;
  const e2eMac = `AA:BB:CC:E2:${runId.slice(0, 2).toUpperCase()}:${runId.slice(2, 4).toUpperCase()}`;
  const e2eReceipt = `E2E${runId.toUpperCase()}99`;
  const stubCheckoutId = `ws_CO_E2E_${runId}`;
  const e2eExpPhone = `2547${Math.floor(10000000 + Math.random() * 89999999)}`;
  const e2eExpMac = `AA:BB:CC:E3:${runId.slice(0, 2).toUpperCase()}:${runId.slice(2, 4).toUpperCase()}`;
  const e2eExpReceipt = `E2X${runId.toUpperCase()}88`;
  const stubExpCheckoutId = `ws_CO_E2X_${runId}`;
  const callbackSecret = process.env.MPESA_CALLBACK_SECRET;

  let server;
  let ioServer;
  let browser;
  let e2eAdmin;
  let createdTxId = null;
  let createdExpTxId = null;
  let stkCallCount = 0;

  try {
    // Ensure default portal speed setting is OFF on test DB
    await testPrisma.pricingSettings.upsert({
      where: { id: 'default' },
      update: { showSpeedOnPortal: false },
      create: { id: 'default', showSpeedOnPortal: false },
    });

    e2eAdmin = await testPrisma.adminUser.create({
      data: {
        email: e2eEmail,
        passwordHash: await bcrypt.hash(e2ePassword, 10),
        name: 'E2E Owner',
        role: 'OWNER',
        isActive: true,
        mustChangePassword: false,
      },
    });

    const mockRouter = createMockRouter({ log: silentLogger });
    const realtime = createRealtimeEmitter(() => ioServer);
    const sms = createSmsService({ provider: 'log', isProd: false, log: silentLogger });
    const pricingSvc = createPricingService({ prismaClient: testPrisma, log: silentLogger });
    const notifSvc = createNotificationService({
      prismaClient: testPrisma,
      sms,
      log: silentLogger,
    });

    let voucherSvc = null;
    const authorizeProcessor = createAuthorizeSessionProcessor({
      prismaClient: testPrisma,
      router: mockRouter,
      notifications: notifSvc,
      vouchers: {
        issuePaymentVoucherForTransaction: (args) =>
          voucherSvc.issuePaymentVoucherForTransaction(args),
      },
      realtime,
      log: silentLogger,
    });

    const inlineQueues = {
      async enqueueAuthorizeSession({ transactionId }) {
        setImmediate(() => {
          authorizeProcessor({ data: { transactionId } }).catch(() => {});
        });
      },
      async enqueueProvisionSession() {},
    };

    const sessionSvc = createSessionService({
      prismaClient: testPrisma,
      router: mockRouter,
      queues: inlineQueues,
      realtime,
      sms,
      notifications: notifSvc,
      pricing: pricingSvc,
      log: silentLogger,
    });

    voucherSvc = createVoucherService({
      prismaClient: testPrisma,
      sessions: sessionSvc,
      queues: inlineQueues,
      pricing: pricingSvc,
      notifications: notifSvc,
      sms,
      log: silentLogger,
    });

    // Daraja STK Push stubbed ONLY inside this automated E2E harness
    const billingSvc = createBillingService({
      prismaClient: testPrisma,
      mpesa: {
        parseStkCallback,
        async initiateStkPush() {
          stkCallCount += 1;
          const isSecond = stkCallCount > 1;
          return {
            merchantRequestId: isSecond ? `mr_e2x_${runId}` : `mr_e2e_${runId}`,
            checkoutRequestId: isSecond ? stubExpCheckoutId : stubCheckoutId,
            responseCode: '0',
            responseDescription: 'Success. Request accepted for processing',
            customerMessage: 'Enter your M-Pesa PIN on your phone.',
          };
        },
      },
      queues: inlineQueues,
      realtime,
      pricing: pricingSvc,
      log: silentLogger,
    });

    const dashboardSvc = createDashboardService({
      prismaClient: testPrisma,
      router: mockRouter,
      sessions: sessionSvc,
      queues: inlineQueues,
      realtime,
      cacheGet: null,
      cacheSet: null,
      invalidateCache: async () => {},
      log: silentLogger,
    });

    const adminSvc = createAdminService({
      prismaClient: testPrisma,
      billing: billingSvc,
      sessions: sessionSvc,
      router: mockRouter,
      queues: inlineQueues,
      log: silentLogger,
    });

    const app = createApp({
      prismaClient: testPrisma,
      billingService: billingSvc,
      sessionService: sessionSvc,
      voucherService: voucherSvc,
      pricingService: pricingSvc,
      dashboardService: dashboardSvc,
      adminService: adminSvc,
      notificationService: notifSvc,
      mpesaConfig: { callbackSecret, callbackAllowedIps: [] },
    });

    server = http.createServer(app);
    ioServer = initSocketServer(server, {
      corsOrigins: '*',
      prismaClient: testPrisma,
      log: silentLogger,
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    console.log(`[e2e] Test server listening on ${baseUrl} (DB: wifi_billing_test)`);

    const executablePath = findChromeExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });

    // =========================================================================
    // FLOW 1: Customer Captive Portal -> STK Push -> Callback -> Connected -> Reload
    // =========================================================================
    const portalContext = await browser.newContext();
    const portalPage = await portalContext.newPage();
    const portalErrors = [];
    portalPage.on('console', (msg) => {
      if (msg.type() === 'error') portalErrors.push(msg.text());
    });
    portalPage.on('pageerror', (err) => portalErrors.push(err.message));

    await portalPage.goto(`${baseUrl}/portal?mac=${encodeURIComponent(e2eMac)}&ip=10.5.50.77`, {
      waitUntil: 'networkidle',
    });

    // Wait for packages to render and verify speed chips are hidden by default & zero checkbox exists
    await portalPage.waitForSelector('.pkg-card');
    const pkgText = await portalPage.locator('#packages-grid').innerText();
    assert.ok(pkgText.includes('KES '), 'Expected package cards with KES prices');
    assert.ok(!/Mbps/i.test(pkgText), 'Expected speed (Mbps) to be hidden on portal by default');
    assert.equal(await portalPage.locator('input[type="checkbox"]').count(), 0, 'Expected zero accept checkboxes on /portal');

    // Clicking a package card opens the focused checkout modal and auto-focuses the M-Pesa phone input
    assert.equal(await portalPage.locator('#checkout-modal').isVisible(), false, 'Checkout modal should start closed');
    await portalPage.locator('.pkg-card').first().click();
    await portalPage.waitForSelector('#checkout-modal:not([hidden])');
    const focusedId = await portalPage.evaluate(() => document.activeElement?.id);
    assert.equal(focusedId, 'phone-input', 'Expected #phone-input to be auto-focused on modal open');

    // Invalid phone number shows inline validation error without closing the checkout modal
    await portalPage.fill('#phone-input', '0712');
    await portalPage.click('#pay-submit-btn');
    assert.equal(await portalPage.locator('#checkout-modal').isVisible(), true, 'Checkout modal must stay open on invalid phone');
    assert.match(await portalPage.locator('#phone-feedback').innerText(), /valid Kenyan number/i);

    // Terms modal opens above checkout modal and closes cleanly back to checkout modal
    await portalPage.click('#open-terms-btn');
    await portalPage.waitForSelector('#terms-modal:not([hidden])');
    await portalPage.click('#terms-ok-btn');
    await portalPage.waitForSelector('#terms-modal', { state: 'hidden' });
    assert.equal(await portalPage.locator('#checkout-modal').isVisible(), true, 'Checkout modal should remain open after closing Terms');

    // Escape closes the checkout modal cleanly; clicking a package card reopens it
    await portalPage.keyboard.press('Escape');
    await portalPage.waitForSelector('#checkout-modal', { state: 'hidden' });
    await portalPage.locator('.pkg-card').first().click();
    await portalPage.waitForSelector('#checkout-modal:not([hidden])');

    // English-only portal (no Swahili switcher)
    assert.equal(await portalPage.locator('#lang-sw').count(), 0, 'Expected no Swahili switcher on /portal');
    assert.match(await portalPage.locator('#plans-heading').innerText(), /Choose a plan/i);

    // Fill valid phone -> click Proceed -> modal closes and waiting screen appears
    await portalPage.fill('#phone-input', e2ePhone);
    assert.equal(await portalPage.locator('#pay-submit-btn').isDisabled(), false, 'Proceed button must be enabled for valid phone');
    assert.match(await portalPage.locator('#pay-submit-btn').innerText(), /Proceed/i);
    await portalPage.click('#pay-submit-btn');

    // Waiting screen appears ("Check your phone") and checkout modal closes
    await portalPage.waitForSelector('#checkout-modal', { state: 'hidden' });
    await portalPage.waitForSelector('#payment-status-card:not([hidden])');
    const waitTitle = await portalPage.locator('#status-title').innerText();
    assert.match(waitTitle, /Check your phone/i);

    // Fetch created PENDING transaction from test DB to match exact amount & server-recorded terms acceptance
    const pendingTx = await testPrisma.transaction.findUnique({
      where: { checkoutRequestId: stubCheckoutId },
    });
    assert.ok(pendingTx, 'Expected PENDING transaction in test DB');
    assert.ok(pendingTx.termsVersion, 'Expected server-side termsVersion recorded on Transaction');
    assert.ok(pendingTx.termsAcceptedAt, 'Expected server-side termsAcceptedAt recorded on Transaction');
    createdTxId = pendingTx.id;

    // Post realistic Daraja success callback (Daraja stubbed in test ONLY)
    const cbRes = await fetch(`${baseUrl}/api/mpesa/callback/${callbackSecret}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            MerchantRequestID: pendingTx.merchantRequestId,
            CheckoutRequestID: stubCheckoutId,
            ResultCode: 0,
            ResultDesc: 'The service request is processed successfully.',
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: pendingTx.amountKes },
                { Name: 'MpesaReceiptNumber', Value: e2eReceipt },
                { Name: 'TransactionDate', Value: 20261223133000 },
                { Name: 'PhoneNumber', Value: Number(e2ePhone) },
              ],
            },
          },
        },
      }),
    });
    assert.equal(cbRes.status, 200);

    // Watch live UI automatically advance to active session card ("You are connected" + "Welcome back" + post-payment voucher code + "Add time")
    await portalPage.waitForSelector('#active-session-card:not([hidden])', { timeout: 10000 });
    const activeHeading = await portalPage.locator('#active-session-card').innerText();
    assert.match(activeHeading, /You are connected/i);
    assert.match(activeHeading, /Welcome back/i);
    assert.equal(await portalPage.locator('#add-time-btn').isVisible(), true, 'Expected visible Add time button');

    // Stage B: Post-payment voucher code shown on the connected screen with Copy button & "Keep this code to reconnect"
    await portalPage.waitForSelector('#active-voucher-box:not([hidden])', { timeout: 5000 });
    const issuedCode = (await portalPage.locator('#active-voucher-code').innerText()).trim();
    assert.match(
      issuedCode,
      /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/,
      `Expected 12-char grouped voucher code, got "${issuedCode}"`,
    );
    assert.equal(await portalPage.locator('#copy-voucher-btn').isVisible(), true, 'Expected Copy button next to reconnect code');
    assert.match(await portalPage.locator('#active-voucher-note').innerText(), /Keep this code to reconnect/i);
    await portalPage.click('#copy-voucher-btn');

    // Clicking "Add time" reveals plans underneath with Add Time mode banner & cancels back cleanly
    await portalPage.click('#add-time-btn');
    await portalPage.waitForSelector('#portal-flow:not([hidden])');
    await portalPage.waitForSelector('#add-time-banner:not([hidden])');
    await portalPage.locator('.pkg-card').first().click();
    await portalPage.waitForSelector('#checkout-modal:not([hidden])');
    assert.match(await portalPage.locator('#pay-submit-btn').innerText(), /Add Time/i);
    await portalPage.click('#ck-cancel-btn');
    await portalPage.waitForSelector('#checkout-modal', { state: 'hidden' });
    assert.equal(await portalPage.locator('#active-session-card').isVisible(), true);
    await portalPage.click('#cancel-add-time-btn');
    await portalPage.waitForSelector('#portal-flow', { state: 'hidden' });

    // Reload portal on SAME browser -> auto-detected & exact same voucher code restored from localStorage
    await portalPage.reload({ waitUntil: 'networkidle' });
    await portalPage.waitForSelector('#active-session-card:not([hidden])', { timeout: 10000 });
    await portalPage.waitForSelector('#active-voucher-box:not([hidden])', { timeout: 5000 });
    assert.equal(
      (await portalPage.locator('#active-voucher-code').innerText()).trim(),
      issuedCode,
      'Expected exact same reconnect code persisted in localStorage across reload',
    );
    assert.equal(portalErrors.length, 0, `Portal console/page errors: ${portalErrors.join('; ')}`);
    await portalContext.close();

    // Stage B security check: fresh browser (empty localStorage) on SAME MAC NEVER receives plain code from server again
    const freshSameMacCtx = await browser.newContext();
    const freshSameMacPage = await freshSameMacCtx.newPage();
    const freshErrors = [];
    freshSameMacPage.on('console', (msg) => {
      if (msg.type() === 'error') freshErrors.push(msg.text());
    });
    freshSameMacPage.on('pageerror', (err) => freshErrors.push(err.message));

    await freshSameMacPage.goto(`${baseUrl}/portal?mac=${encodeURIComponent(e2eMac)}&ip=10.5.50.77`, {
      waitUntil: 'networkidle',
    });
    await freshSameMacPage.waitForSelector('#active-voucher-box:not([hidden])', { timeout: 10000 });
    const maskedShown = (await freshSameMacPage.locator('#active-voucher-code').innerText()).trim();
    assert.equal(maskedShown, `••••-••••-${issuedCode.slice(-4)}`, 'Server must NEVER return plain code a second time');
    assert.equal(await freshSameMacPage.locator('#copy-voucher-btn').isVisible(), false);
    assert.equal(await freshSameMacPage.locator('#active-lost-code-btn').isVisible(), true);

    // Clicking "Lost your code? Get a replacement" opens the SMS OTP replacement panel cleanly
    await freshSameMacPage.click('#active-lost-code-btn');
    await freshSameMacPage.waitForSelector('#panel-lost-code:not([hidden])');
    assert.equal(await freshSameMacPage.locator('#lost-req-form').isVisible(), true);
    assert.equal(freshErrors.length, 0, `Fresh-browser portal errors: ${freshErrors.join('; ')}`);
    await freshSameMacCtx.close();

    // Stage B unknown-MAC check: Enter voucher code, Already paid (with Randomised MAC note), and Lost your code panels open cleanly
    const unknownMacCtx = await browser.newContext();
    const unknownMacPage = await unknownMacCtx.newPage();
    const unknownErrors = [];
    unknownMacPage.on('console', (msg) => {
      if (msg.type() === 'error') unknownErrors.push(msg.text());
    });
    unknownMacPage.on('pageerror', (err) => unknownErrors.push(err.message));
    await unknownMacPage.goto(`${baseUrl}/portal?mac=AA:BB:CC:DD:FE:01&ip=10.5.50.88`, { waitUntil: 'networkidle' });
    await unknownMacPage.waitForSelector('.pkg-card');
    await unknownMacPage.click('#open-voucher-btn');
    await unknownMacPage.waitForSelector('#panel-voucher:not([hidden])');
    await unknownMacPage.click('#open-recover-btn');
    await unknownMacPage.waitForSelector('#panel-reconnect:not([hidden])');
    assert.match(await unknownMacPage.locator('#panel-reconnect').innerText(), /Randomised MAC/i);
    await unknownMacPage.click('#open-lost-code-btn');
    await unknownMacPage.waitForSelector('#panel-lost-code:not([hidden])');
    assert.equal(unknownErrors.length, 0, `Unknown-MAC portal errors: ${unknownErrors.join('; ')}`);
    await unknownMacCtx.close();

    // Stage C live expiry -> buy-again screen + pre-filled phone + expired code prompt
    const expCtx = await browser.newContext();
    const expPage = await expCtx.newPage();
    const expErrors = [];
    expPage.on('console', (msg) => {
      if (msg.type() === 'error') expErrors.push(msg.text());
    });
    expPage.on('pageerror', (err) => expErrors.push(err.message));

    await expPage.goto(`${baseUrl}/portal?mac=${encodeURIComponent(e2eExpMac)}&ip=10.5.50.79`, {
      waitUntil: 'networkidle',
    });
    await expPage.waitForSelector('.pkg-card');
    await expPage.locator('.pkg-card').first().click();
    await expPage.waitForSelector('#checkout-modal:not([hidden])');
    await expPage.fill('#phone-input', e2eExpPhone);
    await expPage.click('#pay-submit-btn');
    await expPage.waitForSelector('#payment-status-card:not([hidden])');

    const expPendingTx = await testPrisma.transaction.findUnique({
      where: { checkoutRequestId: stubExpCheckoutId },
    });
    assert.ok(expPendingTx, 'Expected second PENDING tx for Stage C E2E');
    createdExpTxId = expPendingTx.id;

    const expCb = await fetch(`${baseUrl}/api/mpesa/callback/${callbackSecret}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            MerchantRequestID: expPendingTx.merchantRequestId,
            CheckoutRequestID: stubExpCheckoutId,
            ResultCode: 0,
            ResultDesc: 'The service request is processed successfully.',
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: expPendingTx.amountKes },
                { Name: 'MpesaReceiptNumber', Value: e2eExpReceipt },
                { Name: 'TransactionDate', Value: 20261224103000 },
                { Name: 'PhoneNumber', Value: Number(e2eExpPhone) },
              ],
            },
          },
        },
      }),
    });
    assert.equal(expCb.status, 200);
    await expPage.waitForSelector('#active-voucher-box:not([hidden])', { timeout: 10000 });
    const expIssuedCode = (await expPage.locator('#active-voucher-code').innerText()).trim();
    // Allow brief WebSocket handshake for device:subscribe room join before firing live expiry
    await expPage.waitForTimeout(300);

    // Trigger automatic session expiry on the server -> open browser tab receives Socket.IO session:expired live!
    const expDbSess = await testPrisma.session.findUnique({
      where: { transactionId: createdExpTxId },
    });
    assert.ok(expDbSess, 'Expected active session for Stage C E2E');
    await sessionSvc.expireSession(expDbSess.id, { reason: 'TIME_EXPIRED' });

    await expPage.waitForSelector('#expired-banner:not([hidden])', { timeout: 10000 });
    assert.match(await expPage.locator('#expired-banner').innerText(), /Your time has ended/i);
    assert.equal(await expPage.locator('#buy-again-btn').isVisible(), true);

    // Reload /portal (simulating returning to captive portal after router disconnects device) -> phone pre-filled from last purchase!
    await expPage.reload({ waitUntil: 'networkidle' });
    await expPage.waitForSelector('#expired-banner:not([hidden])', { timeout: 10000 });
    assert.equal(await expPage.locator('#phone-input').inputValue(), e2eExpPhone);
    assert.equal(expErrors.length, 0, `Stage C expiry portal errors before 400 probe: ${expErrors.join('; ')}`);

    // Entering the expired code shows exact prompt: "This code has expired. Buy a new package."
    await expPage.click('#open-voucher-btn');
    await expPage.waitForSelector('#panel-voucher:not([hidden])');
    await expPage.fill('#voucher-code-input', expIssuedCode);
    await expPage.click('#voucher-submit-btn');
    await expPage.waitForSelector('#portal-alert:not([hidden])', { timeout: 5000 });
    assert.match(
      await expPage.locator('#portal-alert').innerText(),
      /This code has expired\. Buy a new package\./,
    );
    // Ignore only the intentional HTTP 400 network log from submitting an expired code; zero JS/CSP errors allowed
    const unexpectedExpErrors = expErrors.filter((msg) => !/status of 400 \(Bad Request\)/i.test(msg));
    assert.equal(unexpectedExpErrors.length, 0, `Stage C unexpected portal errors: ${unexpectedExpErrors.join('; ')}`);
    await expCtx.close();

    console.log('[e2e] PASS: Portal flow (checkout -> callback -> live code + Copy + localStorage -> masked on fresh browser -> Add time -> live expiry buy-again + pre-filled phone + expired-code prompt, 0 console errors)');

    // =========================================================================
    // FLOW 2: Admin Login -> Overview -> Transactions -> Sessions Revoke -> Tether & Notifications
    // =========================================================================
    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    const adminErrors = [];
    adminPage.on('console', (msg) => {
      if (msg.type() === 'error') adminErrors.push(msg.text());
    });
    adminPage.on('pageerror', (err) => adminErrors.push(err.message));

    // Unauthenticated visit to /admin triggers expected 401 on /auth/me and redirects to /admin/login
    await adminPage.goto(`${baseUrl}/admin`, { waitUntil: 'networkidle' });
    await adminPage.waitForURL(/\/admin\/login/);
    // Reset console errors after the intentional unauthenticated 401 probe; all authenticated flows must have 0 errors
    adminErrors.length = 0;

    // Sign in with test OWNER credentials
    await adminPage.fill('#login-email', e2eEmail);
    await adminPage.fill('#login-password', e2ePassword);
    await adminPage.click('button[type="submit"]');

    // Overview loads with live data including Stage D voucher & lockout KPIs
    await adminPage.waitForSelector('h1:has-text("Overview")', { timeout: 10000 });
    await adminPage.waitForSelector('text=Codes Issued Today', { timeout: 10000 });
    const overviewText = await adminPage.locator('main').innerText();
    assert.match(overviewText, /Codes Issued Today/i);
    assert.match(overviewText, /Active Codes/i);
    assert.match(overviewText, /Failed Redemptions & Lockouts/i);

    // Vouchers page lists PAYMENT voucher masked ONLY (never plain code)
    await adminPage.click('a[href="/admin/vouchers"]');
    await adminPage.waitForSelector('h1:has-text("Vouchers")');
    await adminPage.waitForSelector(`text=••••-••••-${issuedCode.slice(-4)}`, { timeout: 10000 });
    const vouchersText = await adminPage.locator('main').innerText();
    assert.ok(!vouchersText.includes(issuedCode), 'Admin Vouchers page must NEVER display plain PAYMENT code');

    // Transactions page shows the portal payment & receipt
    await adminPage.click('a[href="/admin/transactions"]');
    await adminPage.waitForSelector('h1:has-text("Transactions")');
    await adminPage.waitForSelector(`text=${e2eReceipt}`, { timeout: 10000 });

    // Sessions page -> revoke the active session with confirmation
    await adminPage.click('a[href="/admin/sessions"]');
    await adminPage.waitForSelector('h1:has-text("Sessions")');
    const sessionRow = adminPage.locator('tr', { hasText: e2eMac });
    await sessionRow.waitFor({ timeout: 10000 });
    await sessionRow.getByRole('button', { name: /Revoke/i }).click();

    // Confirm modal dialog
    const dialog = adminPage.locator('[role="dialog"]');
    await dialog.waitFor({ timeout: 5000 });
    const reasonInput = dialog.locator('input, textarea').first();
    if (await reasonInput.isVisible()) {
      await reasonInput.fill('E2E verification revoke');
    }
    await dialog.getByRole('button', { name: /Confirm Revoke|Revoke Session|Revoke/i }).last().click();

    // Verify REVOKED status in UI & PostgreSQL & mock router
    await adminPage.waitForFunction(
      (mac) => {
        const rows = Array.from(document.querySelectorAll('tr'));
        const row = rows.find((r) => r.textContent && r.textContent.includes(mac));
        return Boolean(row && /REVOKED/i.test(row.textContent || ''));
      },
      e2eMac,
      { timeout: 10000 },
    );

    const revokedDbSession = await testPrisma.session.findUnique({
      where: { transactionId: createdTxId },
    });
    assert.equal(revokedDbSession.status, 'REVOKED');
    assert.equal(mockRouter._inspect().active.size, 0);

    // Verify Tether & Notifications admin pages load cleanly with zero console errors
    await adminPage.click('a[href="/admin/tether"]');
    await adminPage.waitForSelector('h1:has-text("Tether & Reviews")');
    await adminPage.click('a[href="/admin/notifications"]');
    await adminPage.waitForSelector('h1:has-text("SMS Notifications")');

    assert.equal(adminErrors.length, 0, `Admin console/page errors: ${adminErrors.join('; ')}`);
    await adminContext.close();
    console.log('[e2e] PASS: Admin flow (login -> overview -> transactions -> revoke session -> tether & notifications, 0 console errors)');
  } finally {
    if (browser) await browser.close();
    if (ioServer) await new Promise((resolve) => ioServer.close(resolve));
    if (server) await new Promise((resolve) => server.close(resolve));

    // Clean up ONLY the rows created by this E2E run inside wifi_billing_test
    for (const txId of [createdTxId, createdExpTxId].filter(Boolean)) {
      await testPrisma.smsNotification.deleteMany({ where: { transactionId: txId } });
      await testPrisma.session.deleteMany({ where: { transactionId: txId } });
      await testPrisma.voucher.deleteMany({ where: { transactionId: txId } });
      await testPrisma.paymentCallback.deleteMany({ where: { transactionId: txId } });
      await testPrisma.transaction.deleteMany({ where: { id: txId } });
    }
    await testPrisma.customer.deleteMany({ where: { phone: { in: [e2ePhone, e2eExpPhone] } } }).catch(() => {});
    if (e2eAdmin?.id) {
      await testPrisma.adminAuditLog.deleteMany({ where: { adminId: e2eAdmin.id } });
      await testPrisma.adminUser.deleteMany({ where: { id: e2eAdmin.id } });
    }
    await testPrisma.$disconnect();
  }
}

runE2E()
  .then(() => {
    console.log('[e2e] ALL PLAYWRIGHT E2E FLOWS PASSED');
    process.exit(0);
  })
  .catch((error) => {
    console.error('[e2e] FAILED:', error);
    process.exit(1);
  });
