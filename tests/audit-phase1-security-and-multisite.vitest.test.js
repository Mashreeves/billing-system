import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { io as createSocketClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/config/index.js');
const { createAuthorizeSessionProcessor } = await import('../src/jobs/authorize-session.js');
const { decryptSecret, encryptSecret } = await import('../src/lib/crypto.js');
const { parseStkCallback } = await import('../src/lib/normalizers.js');
const { signPortalAccessToken, signTransactionSocketToken } = await import('../src/lib/portalToken.js');
const { prisma } = await import('../src/lib/prisma.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { buildMikrotikClientOptions } = await import('../src/services/drivers/mikrotik.router.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createNotificationService } = await import('../src/services/notification.service.js');
const { createPricingService } = await import('../src/services/pricing.service.js');
const { createSessionService } = await import('../src/services/session.service.js');
const { createSmsService } = await import('../src/services/sms.js');
const { createVoucherService } = await import('../src/services/voucher.service.js');
const { createRealtimeEmitter, initSocketServer } = await import('../src/sockets/index.js');

const TEST_CALLBACK_SECRET = 'phase1-audit-callback-secret-token-9988';
const TEST_JWT_SECRET = 'phase1-audit-jwt-secret-must-be-at-least-32-chars';
const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_PEPPER = 'phase1-audit-voucher-pepper-secret-32-chars-min';
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

describe('Audit Phase 1: Security Hardening, Multi-Site nas_id & Portal Auth', () => {
  const runId = crypto.randomBytes(3).toString('hex');
  const createdRouterIds = [];
  const createdPackageIds = [];
  const createdTxIds = [];
  const createdSessionIds = [];
  const createdVoucherIds = [];
  const createdCustomerIds = [];
  const warnings = [];

  const captureLogger = {
    debug() {},
    info() {},
    warn(meta, msg) {
      warnings.push({ meta, msg });
    },
    error() {},
  };

  let testPkg = null;
  let siteRouterRecord = null;
  let defaultMockRouter = null;
  let siteMockRouter = null;
  let server = null;
  let ioServer = null;
  let baseUrl = '';
  let authorizeProcessor = null;

  beforeAll(async () => {
    testPkg = await prisma.package.create({
      data: {
        code: `PH1_${runId}`.toUpperCase(),
        name: 'Phase 1 Audit 1Hr',
        priceKes: 25,
        durationMinutes: 60,
        downloadSpeedKbps: 5120,
        uploadSpeedKbps: 2048,
        maxDevices: 1,
        routerProfileName: 'pkg-1hr-5m',
        isActive: true,
        sortOrder: 96,
      },
    });
    createdPackageIds.push(testPkg.id);

    siteRouterRecord = await prisma.router.create({
      data: {
        name: `Westlands Site ${runId}`,
        nasIdentifier: `site-westlands-${runId}`,
        siteId: `westlands-${runId}`,
        driver: 'mock',
        host: '10.10.0.2',
        port: 8729,
        username: 'billing-api',
        password: encryptSecret('site-api-pass-99', TEST_ENC_KEY),
        radiusSecret: encryptSecret('site-radius-shared-secret-99', TEST_ENC_KEY),
        useTls: true,
        isActive: true,
      },
    });
    createdRouterIds.push(siteRouterRecord.id);

    defaultMockRouter = createMockRouter({ log: silentLogger });
    siteMockRouter = createMockRouter({ log: silentLogger });

    const multiRouterManager = {
      async getRouterById(routerId) {
        if (routerId === siteRouterRecord.id) return siteMockRouter;
        return defaultMockRouter;
      },
      getDefaultRouter: () => defaultMockRouter,
    };

    const sms = createSmsService({ provider: 'log', isProd: false, log: silentLogger });
    const pricingSvc = createPricingService({ prismaClient: prisma, log: silentLogger });
    const notifSvc = createNotificationService({ prismaClient: prisma, sms, log: silentLogger });
    const realtime = createRealtimeEmitter(() => ioServer);
    const authConfig = {
      jwtSecret: TEST_JWT_SECRET,
      jwtExpiresIn: '1h',
      sessionTimeoutMinutes: 60,
      cookieSecure: false,
    };

    const inlineQueues = {
      async enqueueAuthorizeSession({ transactionId }) {
        await authorizeProcessor({ data: { transactionId } });
      },
      async enqueueProvisionSession() {},
    };

    const sessionSvc = createSessionService({
      prismaClient: prisma,
      router: defaultMockRouter,
      manager: multiRouterManager,
      queues: inlineQueues,
      realtime,
      sms,
      notifications: notifSvc,
      pricing: pricingSvc,
      invalidateCache: async () => {},
      log: silentLogger,
    });

    const voucherSvc = createVoucherService({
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
      router: defaultMockRouter,
      manager: multiRouterManager,
      notifications: notifSvc,
      vouchers: voucherSvc,
      realtime,
      log: silentLogger,
    });

    const billingSvc = createBillingService({
      prismaClient: prisma,
      mpesa: {
        parseStkCallback,
        async initiateStkPush() {
          return {
            merchantRequestId: `mr_ph1_${crypto.randomBytes(3).toString('hex')}`,
            checkoutRequestId: `ws_CO_PH1_${crypto.randomBytes(4).toString('hex')}`,
            responseCode: '0',
            responseDescription: 'Accepted',
            customerMessage: 'Enter PIN',
          };
        },
      },
      queues: inlineQueues,
      realtime,
      pricing: pricingSvc,
      authConfig,
      log: captureLogger,
    });

    const app = createApp({
      prismaClient: prisma,
      billingService: billingSvc,
      sessionService: sessionSvc,
      voucherService: voucherSvc,
      pricingService: pricingSvc,
      notificationService: notifSvc,
      authConfig,
      mpesaConfig: {
        callbackSecret: TEST_CALLBACK_SECRET,
        callbackAllowedIps: [],
        stkPendingTimeoutMs: 300_000,
      },
    });

    server = http.createServer(app);
    ioServer = initSocketServer(server, {
      corsOrigins: '*',
      prismaClient: prisma,
      authConfig,
      log: silentLogger,
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    if (ioServer) await new Promise((resolve) => ioServer.close(resolve));
    if (server) await new Promise((resolve) => server.close(resolve));
    if (createdSessionIds.length > 0) {
      await prisma.smsNotification.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await prisma.session.deleteMany({ where: { id: { in: createdSessionIds } } });
    }
    if (createdVoucherIds.length > 0) {
      await prisma.voucher.deleteMany({ where: { id: { in: createdVoucherIds } } });
    }
    if (createdTxIds.length > 0) {
      await prisma.smsNotification.deleteMany({ where: { transactionId: { in: createdTxIds } } });
      await prisma.paymentCallback.deleteMany({ where: { transactionId: { in: createdTxIds } } });
      await prisma.transaction.deleteMany({ where: { id: { in: createdTxIds } } });
    }
    if (createdCustomerIds.length > 0) {
      await prisma.customer.deleteMany({ where: { id: { in: createdCustomerIds } } });
    }
    if (createdRouterIds.length > 0) {
      await prisma.router.deleteMany({ where: { id: { in: createdRouterIds } } });
    }
    if (createdPackageIds.length > 0) {
      await prisma.package.deleteMany({ where: { id: { in: createdPackageIds } } });
    }
  });

  it('Task 1: disables Nginx access_log on /api/mpesa/callback/ and rejects legacy ?token= query callbacks', async () => {
    const nginxConf = fs.readFileSync(
      path.resolve('deploy/nginx-wifi-billing.conf'),
      'utf8',
    );
    expect(nginxConf).toMatch(/location\s+~\s+\^\/api\/mpesa\/callback\/\s*\{[\s\S]*access_log\s+off;[\s\S]*proxy_pass\s+http:\/\/wifi_billing_upstream;/);

    // Query-string ?token= MUST be rejected even with the valid secret
    const legacyQueryRes = await fetch(
      `${baseUrl}/api/payments/mpesa/callback?token=${encodeURIComponent(TEST_CALLBACK_SECRET)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ Body: {} }),
      },
    );
    expect(legacyQueryRes.status).toBe(401);

    // Primary path-secret callback still succeeds cleanly
    const pathSecretRes = await fetch(
      `${baseUrl}/api/mpesa/callback/${encodeURIComponent(TEST_CALLBACK_SECRET)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ Body: {} }),
      },
    );
    expect(pathSecretRes.status).toBe(200);
  });

  it('Task 2: requires ENCRYPTION_KEY in production, forbids JWT_SECRET fallback in prod, and enforces RouterOS TLS defaults + MIKROTIK_TLS_CA_PATH', () => {
    const baseProdEnv = {
      NODE_ENV: 'production',
      TRUST_PROXY: '1',
      CORS_ORIGIN: 'https://wifi.example.co.ke',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      REDIS_URL: 'redis://localhost:6379',
      ROUTER_DRIVER: 'mikrotik',
      MIKROTIK_HOST: '10.10.0.2',
      MIKROTIK_USER: 'billing-api',
      MIKROTIK_PASSWORD: 'StrongRouterApiPassword!',
      MPESA_ENV: 'production',
      MPESA_SHORTCODE: '4123456',
      MPESA_CONSUMER_KEY: 'k',
      MPESA_CONSUMER_SECRET: 's',
      MPESA_PASSKEY: 'p',
      MPESA_CALLBACK_BASE_URL: 'https://wifi.example.co.ke',
      MPESA_CALLBACK_SECRET: 'prod-callback-secret-123456',
      JWT_SECRET: 'prod-jwt-secret-must-be-at-least-32-chars',
      VOUCHER_PEPPER: 'prod-voucher-pepper-must-be-32-chars-long',
    };

    // Missing ENCRYPTION_KEY in production must fail fast
    expect(() => loadConfig(baseProdEnv)).toThrow(/ENCRYPTION_KEY/);

    // With ENCRYPTION_KEY set, production defaults MIKROTIK_TLS_REJECT_UNAUTHORIZED to true
    const prodCfg = loadConfig({
      ...baseProdEnv,
      ENCRYPTION_KEY: TEST_ENC_KEY,
    });
    expect(prodCfg.router.tlsRejectUnauthorized).toBe(true);

    // Explicit override to false still works for lab/self-signed routers
    const prodOverrideCfg = loadConfig({
      ...baseProdEnv,
      ENCRYPTION_KEY: TEST_ENC_KEY,
      MIKROTIK_TLS_REJECT_UNAUTHORIZED: 'false',
    });
    expect(prodOverrideCfg.router.tlsRejectUnauthorized).toBe(false);

    // MIKROTIK_TLS_CA_PATH loads PEM content and populates buildMikrotikClientOptions().tls.ca
    const tmpCaPath = path.join(os.tmpdir(), `mikrotik-test-ca-${runId}.pem`);
    const fakePem = '-----BEGIN CERTIFICATE-----\nMIIFAKECERTDATA\n-----END CERTIFICATE-----\n';
    fs.writeFileSync(tmpCaPath, fakePem, 'utf8');
    try {
      const caCfg = loadConfig({
        ...baseProdEnv,
        ENCRYPTION_KEY: TEST_ENC_KEY,
        MIKROTIK_TLS: 'true',
        MIKROTIK_TLS_CA_PATH: tmpCaPath,
      });
      expect(caCfg.router.tlsCa).toBe(fakePem);
      const clientOpts = buildMikrotikClientOptions(caCfg.router);
      expect(clientOpts.tls).toEqual({
        rejectUnauthorized: true,
        ca: fakePem,
      });
    } finally {
      fs.unlinkSync(tmpCaPath);
    }

    // Missing CA file fails fast
    expect(() =>
      loadConfig({
        ...baseProdEnv,
        ENCRYPTION_KEY: TEST_ENC_KEY,
        MIKROTIK_TLS_CA_PATH: path.join(os.tmpdir(), `missing-ca-${runId}.pem`),
      }),
    ).toThrow(/MIKROTIK_TLS_CA_PATH/);

    // crypto.js refuses silent fallback to JWT_SECRET when NODE_ENV === 'production'
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => encryptSecret('top-secret', '')).toThrow(/ENCRYPTION_KEY is not configured/);
      const cipher = encryptSecret('router-pass-1', TEST_ENC_KEY);
      expect(decryptSecret(cipher, TEST_ENC_KEY)).toBe('router-pass-1');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('Task 3 & 4: wires nas_id end-to-end onto Transaction + target Router, authenticates Socket.IO rooms with socketToken, and gates routerLogin behind HTTP-only portal cookie', async () => {
    // 1. MikroTik login.html passes &nas_id=$(identity) and GET /portal captures & sanitizes it
    const loginHtml = fs.readFileSync(path.resolve('mikrotik/hotspot-html/login.html'), 'utf8');
    expect(loginHtml).toContain('&nas_id=$(identity)');

    const portalRes = await fetch(
      `${baseUrl}/portal?mac=AA:BB:CC:DD:E1:01&ip=10.5.50.101&nas_id=${encodeURIComponent(siteRouterRecord.nasIdentifier)}`,
    );
    const portalHtml = await portalRes.text();
    expect(portalRes.status).toBe(200);
    expect(portalHtml).toContain(`data-nas-id="${siteRouterRecord.nasIdentifier}"`);

    const badNasPortalRes = await fetch(
      `${baseUrl}/portal?mac=AA:BB:CC:DD:E1:01&nas_id=${encodeURIComponent('<script>alert(1)</script>')}`,
    );
    expect(await badNasPortalRes.text()).toContain('data-nas-id=""');

    // 2. Checkout WITH nas_id persists routerId on Transaction, returns socketToken, and sets HttpOnly cookie
    const mac = `AA:BB:CC:E1:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const phone = `25479${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    const stkRes = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: testPkg.id,
        phone,
        mac,
        ipAddress: '10.5.50.101',
        nas_id: siteRouterRecord.nasIdentifier,
      }),
    });
    expect(stkRes.status).toBe(202);
    const stkBody = await stkRes.json();
    const { transactionId, socketToken, checkoutRequestId, routerId } = stkBody.data;
    createdTxIds.push(transactionId);

    expect(socketToken).toBeTruthy();
    expect(stkBody.socketToken).toBe(socketToken);
    expect(routerId).toBe(siteRouterRecord.id);

    const setCookies = stkRes.headers.getSetCookie?.() || [];
    const portalCookieLine = setCookies.find((c) => c.startsWith('wifi_portal_access='));
    expect(portalCookieLine).toBeTruthy();
    expect(portalCookieLine.toLowerCase()).toContain('httponly');
    const portalCookie = portalCookieLine.split(';')[0];

    const dbTx = await prisma.transaction.findUnique({ where: { id: transactionId } });
    createdCustomerIds.push(dbTx.customerId);
    expect(dbTx.routerId).toBe(siteRouterRecord.id);

    // 3. Socket.IO room authorization: attacker without token or wrong transactionId token is rejected
    const attackerSocket = createSocketClient(baseUrl, { transports: ['websocket'] });
    const ownerSocket = createSocketClient(baseUrl, { transports: ['websocket'] });
    let attackerReceived = false;

    try {
      await Promise.all([
        new Promise((resolve, reject) => {
          attackerSocket.on('connect', resolve);
          attackerSocket.on('connect_error', reject);
        }),
        new Promise((resolve, reject) => {
          ownerSocket.on('connect', resolve);
          ownerSocket.on('connect_error', reject);
        }),
      ]);

      const noTokAck = await new Promise((resolve) =>
        attackerSocket.emit('transaction:subscribe', { transactionId }, resolve),
      );
      expect(noTokAck.ok).toBe(false);

      const wrongTxTok = signTransactionSocketToken({
        transactionId: crypto.randomUUID(),
        secret: TEST_JWT_SECRET,
      });
      const wrongTokAck = await new Promise((resolve) =>
        attackerSocket.emit('transaction:subscribe', { transactionId, socketToken: wrongTxTok }, resolve),
      );
      expect(wrongTokAck.ok).toBe(false);

      attackerSocket.on('session:active', () => {
        attackerReceived = true;
      });

      const okAck = await new Promise((resolve) =>
        ownerSocket.emit('transaction:subscribe', { transactionId, socketToken }, resolve),
      );
      expect(okAck).toEqual({ ok: true, room: transactionId });

      const activePromise = new Promise((resolve) => ownerSocket.once('session:active', resolve));

      // 4. Settle callback -> authorize-session provisions onto SITE router (NOT defaultMockRouter)
      const cbRes = await fetch(
        `${baseUrl}/api/mpesa/callback/${encodeURIComponent(TEST_CALLBACK_SECRET)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            Body: {
              stkCallback: {
                MerchantRequestID: dbTx.merchantRequestId,
                CheckoutRequestID: checkoutRequestId,
                ResultCode: 0,
                ResultDesc: 'Success',
                CallbackMetadata: {
                  Item: [
                    { Name: 'Amount', Value: testPkg.priceKes },
                    { Name: 'MpesaReceiptNumber', Value: `QPH1${runId.toUpperCase()}` },
                    { Name: 'PhoneNumber', Value: Number(phone) },
                  ],
                },
              },
            },
          }),
        },
      );
      expect(cbRes.status).toBe(200);

      const activeEvent = await activePromise;
      expect(activeEvent.status).toBe('ACTIVE');
      expect(activeEvent.voucher?.code).toBeTruthy();
      expect(attackerReceived).toBe(false);

      createdSessionIds.push(activeEvent.sessionId);
      const txVoucher = await prisma.voucher.findUnique({ where: { transactionId } });
      if (txVoucher) createdVoucherIds.push(txVoucher.id);

      // Verify Site 2 router received the grant and default router did NOT
      const siteActive = await siteMockRouter.listActiveSessions();
      const defaultActive = await defaultMockRouter.listActiveSessions();
      expect(siteActive.some((s) => s.macAddress === mac)).toBe(true);
      expect(defaultActive.some((s) => s.macAddress === mac)).toBe(false);
    } finally {
      attackerSocket.disconnect();
      ownerSocket.disconnect();
    }

    // 5. Unauthenticated /api/portal/status & /api/portal/session NEVER return routerLogin
    const [anonStatusRes, anonSessionRes] = await Promise.all([
      fetch(`${baseUrl}/api/portal/status?mac=${encodeURIComponent(mac)}`),
      fetch(`${baseUrl}/api/portal/session?mac=${encodeURIComponent(mac)}`),
    ]);
    const anonStatus = (await anonStatusRes.json()).data;
    const anonSession = (await anonSessionRes.json()).data;
    expect(anonStatus.state).toBe('ACTIVE');
    expect(anonStatus.session.hasRouterLogin).toBe(true);
    expect(anonStatus.session.routerLogin).toBeUndefined();
    expect(anonSession.status).toBe('ACTIVE');
    expect(anonSession.hasRouterLogin).toBe(true);
    expect(anonSession.routerLogin).toBeUndefined();

    // 6. Another MAC's signed portal token MUST NOT unlock routerLogin for this MAC
    const otherMacToken = signPortalAccessToken({
      macAddress: 'AA:BB:CC:DD:EE:99',
      secret: TEST_JWT_SECRET,
    });
    const wrongMacRes = await fetch(`${baseUrl}/api/portal/status?mac=${encodeURIComponent(mac)}`, {
      headers: { 'x-portal-token': otherMacToken },
    });
    expect((await wrongMacRes.json()).data.session.routerLogin).toBeUndefined();

    // 7. Authenticated caller with checkout HTTP-only cookie DOES receive routerLogin
    const [authStatusRes, authSessionRes] = await Promise.all([
      fetch(`${baseUrl}/api/portal/status?mac=${encodeURIComponent(mac)}`, {
        headers: { cookie: portalCookie },
      }),
      fetch(`${baseUrl}/api/portal/session?mac=${encodeURIComponent(mac)}`, {
        headers: { cookie: portalCookie },
      }),
    ]);
    const authStatus = (await authStatusRes.json()).data;
    const authSession = (await authSessionRes.json()).data;
    expect(authStatus.session.routerLogin?.username).toMatch(/^wf_/);
    expect(authStatus.session.routerLogin?.password).toBeTruthy();
    expect(authSession.routerLogin?.username).toBe(authStatus.session.routerLogin.username);

    // 8. Checkout WITHOUT nas_id falls back to default router (routerId: null) and logs a warning
    const warnCountBefore = warnings.length;
    const mac2 = `AA:BB:CC:E2:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const phone2 = `25478${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    const fallbackRes = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ packageId: testPkg.id, phone: phone2, mac: mac2 }),
    });
    expect(fallbackRes.status).toBe(202);
    const fbBody = await fallbackRes.json();
    createdTxIds.push(fbBody.data.transactionId);
    const fbTx = await prisma.transaction.findUnique({ where: { id: fbBody.data.transactionId } });
    createdCustomerIds.push(fbTx.customerId);
    expect(fbTx.routerId).toBeNull();
    expect(warnings.length).toBeGreaterThan(warnCountBefore);
    expect(warnings.some((w) => /without nas_id/i.test(String(w.msg)))).toBe(true);
  });
});
