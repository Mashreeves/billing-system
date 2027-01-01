import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/config/index.js');
const { signPortalAccessToken } = await import('../src/lib/portalToken.js');
const { prisma } = await import('../src/lib/prisma.js');
const {
  VOUCHER_ALPHABET,
  VOUCHER_CODE_LENGTH,
  computeVoucherLookupHashes,
  extractVoucherLast4,
  generateSecureVoucherCode,
  hashVoucherCode,
  maskVoucherLast4,
  normalizeVoucherCode,
  redactVoucherCodes,
} = await import('../src/lib/voucherCrypto.js');
const { createVoucherLockoutGuard } = await import('../src/lib/voucherLockout.js');
const { createAuthorizeSessionProcessor } = await import('../src/jobs/authorize-session.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { createDashboardService } = await import('../src/services/dashboard.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createNotificationService } = await import('../src/services/notification.service.js');
const { createSessionService } = await import('../src/services/session.service.js');
const { createSmsService } = await import('../src/services/sms.js');
const { createVoucherService } = await import('../src/services/voucher.service.js');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const TEST_PEPPER = 'stage-a-test-voucher-pepper-secret-64-bytes-minimum-entropy-ok!!';
const OLD_PEPPER = 'stage-a-previous-voucher-pepper-secret-64-bytes-minimum-entropy!';
const TEST_CALLBACK_SECRET = 'stage-a-voucher-callback-secret-32chars';

describe('Stage A: Post-Payment Vouchers, Cryptographic Generation, Uniform Redemption & Escalating Lockouts', () => {
  const createdCustomerIds = [];
  const createdTransactionIds = [];
  const createdSessionIds = [];
  const createdVoucherIds = [];
  const createdSecurityEventIps = [];
  let testPkg1Hr;
  let testPkg3Hr;
  let server;
  let baseUrl;
  let mockRouter;
  let sentSms = [];
  let smsShouldFail = false;
  let emittedActiveEvents = [];
  let clockMs = Date.now();
  let lockoutGuard;
  let billingSvc;
  let sessionSvc;
  let voucherSvc;
  let notificationSvc;
  let authorizeProcessor;
  let dashboardSvc;

  beforeAll(async () => {
    const pkgs = await prisma.package.findMany({
      where: { isActive: true },
      orderBy: { durationMinutes: 'asc' },
    });
    testPkg1Hr = pkgs.find((p) => p.code === '1HR') || pkgs[0];
    testPkg3Hr = pkgs.find((p) => p.code === '3HR') || pkgs[1] || pkgs[0];
    if (!testPkg1Hr) {
      throw new Error('Seeded packages missing in database');
    }

    mockRouter = createMockRouter({ log: silentLogger });
    const sms = createSmsService({
      provider: 'log',
      isProd: false,
      onSend: (msg) => {
        if (smsShouldFail) {
          throw new Error('Simulated SMS provider outage');
        }
        sentSms.push(msg);
      },
      log: silentLogger,
    });

    notificationSvc = createNotificationService({
      prismaClient: prisma,
      sms,
      portalConfig: { brandName: 'StageA WiFi' },
      log: silentLogger,
    });

    lockoutGuard = createVoucherLockoutGuard({
      redisClient: null, // deterministic isolated store with controllable virtual clock
      prismaClient: prisma,
      maxFailures: 5,
      windowSeconds: 600,
      baseLockoutSeconds: 900,
      maxLockoutSeconds: 86_400,
      nowFn: () => clockMs,
      log: silentLogger,
    });

    const realtime = {
      emitPaymentUpdated() {},
      emitSessionProvisioning() {},
      emitSessionActive(txId, payload) {
        emittedActiveEvents.push({ txId, payload });
      },
      emitSessionExpired() {},
      emitSessionFailed() {},
    };

    const queues = {
      async enqueueAuthorizeSession({ transactionId }) {
        await authorizeProcessor({ data: { transactionId } });
      },
      async enqueueProvisionSession() {},
    };

    sessionSvc = createSessionService({
      prismaClient: prisma,
      router: mockRouter,
      queues,
      realtime,
      sms,
      notifications: notificationSvc,
      switchConfig: { maxPerSession: 2, cooldownSeconds: 0, otpTtlSeconds: 300, otpMaxAttempts: 5 },
      portalConfig: { brandName: 'StageA WiFi' },
      log: silentLogger,
    });

    voucherSvc = createVoucherService({
      prismaClient: prisma,
      sessions: sessionSvc,
      queues,
      notifications: notificationSvc,
      sms,
      lockout: lockoutGuard,
      voucherConfig: {
        pepper: TEST_PEPPER,
        previousPepper: OLD_PEPPER,
        minResponseMs: 0,
        revealTtlSeconds: 600,
      },
      portalConfig: { brandName: 'StageA WiFi' },
      switchConfig: { maxPerSession: 2, cooldownSeconds: 0, otpTtlSeconds: 300, otpMaxAttempts: 5 },
      log: silentLogger,
    });

    authorizeProcessor = createAuthorizeSessionProcessor({
      prismaClient: prisma,
      router: mockRouter,
      notifications: notificationSvc,
      vouchers: voucherSvc,
      realtime,
      log: silentLogger,
    });

    let stkSeq = 0;
    const stubMpesa = {
      async initiateStkPush({ amountKes }) {
        stkSeq += 1;
        return {
          merchantRequestId: `mr_sa_${Date.now()}_${stkSeq}`,
          checkoutRequestId: `ws_CO_SA_${Date.now()}_${stkSeq}_${crypto.randomBytes(3).toString('hex')}`,
          customerMessage: `Enter PIN for KES ${amountKes}`,
        };
      },
      parseStkCallback(payload) {
        const cb = payload?.Body?.stkCallback;
        if (!cb?.CheckoutRequestID) return { isValidShape: false };
        const items = cb.CallbackMetadata?.Item || [];
        const getVal = (name) => items.find((i) => i.Name === name)?.Value ?? null;
        return {
          isValidShape: true,
          merchantRequestId: cb.MerchantRequestID || null,
          checkoutRequestId: cb.CheckoutRequestID,
          resultCode: Number(cb.ResultCode),
          resultDesc: cb.ResultDesc || null,
          amount: getVal('Amount') !== null ? Number(getVal('Amount')) : null,
          mpesaReceiptNumber: getVal('MpesaReceiptNumber') ? String(getVal('MpesaReceiptNumber')) : null,
          phone: getVal('PhoneNumber') ? String(getVal('PhoneNumber')) : null,
          transactionDate: new Date(),
        };
      },
    };

    billingSvc = createBillingService({
      prismaClient: prisma,
      mpesa: stubMpesa,
      queues,
      realtime,
      portalConfig: { termsVersion: '2026-01' },
      log: silentLogger,
    });

    dashboardSvc = createDashboardService({
      prismaClient: prisma,
      router: mockRouter,
      sessions: sessionSvc,
      queues,
      realtime,
      cacheGet: async () => null,
      cacheSet: async () => false,
      invalidateCache: async () => 0,
      log: silentLogger,
    });

    const passthroughLimiter = (_req, _res, next) => next();
    const app = createApp({
      prismaClient: prisma,
      billingService: billingSvc,
      sessionService: sessionSvc,
      voucherService: voucherSvc,
      dashboardService: dashboardSvc,
      notificationService: notificationSvc,
      voucherIpRateLimiter: passthroughLimiter,
      voucherMacRateLimiter: passthroughLimiter,
      lostCodeIpLimiter: passthroughLimiter,
      lostCodeTargetLimiter: passthroughLimiter,
      deviceSwitchIpRateLimiter: passthroughLimiter,
      deviceSwitchTargetRateLimiter: passthroughLimiter,
      mpesaConfig: {
        callbackSecret: TEST_CALLBACK_SECRET,
        callbackAllowedIps: [],
        stkPendingTimeoutMs: 300_000,
      },
    });

    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    // Clean up ONLY rows created by this test suite (sessions before vouchers; vouchers before transactions)
    if (createdSecurityEventIps.length > 0) {
      await prisma.voucherSecurityEvent.deleteMany({
        where: { ipAddress: { in: createdSecurityEventIps } },
      });
    }
    if (createdSessionIds.length > 0) {
      await prisma.voucherRecoveryOtp.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await prisma.deviceSwitchOtp.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await prisma.deviceSwitchAudit.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await prisma.smsNotification.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await prisma.session.deleteMany({ where: { id: { in: createdSessionIds } } });
    }
    if (createdTransactionIds.length > 0) {
      await prisma.smsNotification.deleteMany({ where: { transactionId: { in: createdTransactionIds } } });
      await prisma.paymentCallback.deleteMany({ where: { transactionId: { in: createdTransactionIds } } });
      await prisma.session.deleteMany({ where: { transactionId: { in: createdTransactionIds } } });
      await prisma.voucher.deleteMany({ where: { transactionId: { in: createdTransactionIds } } });
    }
    if (createdVoucherIds.length > 0) {
      await prisma.voucher.deleteMany({ where: { id: { in: createdVoucherIds } } });
    }
    if (createdCustomerIds.length > 0) {
      await prisma.voucher.deleteMany({ where: { customerId: { in: createdCustomerIds } } });
    }
    if (createdTransactionIds.length > 0) {
      await prisma.transaction.deleteMany({ where: { id: { in: createdTransactionIds } } });
    }
    if (createdCustomerIds.length > 0) {
      await prisma.customer.deleteMany({ where: { id: { in: createdCustomerIds } } });
    }
  });

  it('generates 200,000 cryptographic codes with ZERO collisions, unambiguous alphabet, and even character distribution', () => {
    const COUNT = 200_000;
    const seen = new Set();
    const charCounts = Object.fromEntries([...VOUCHER_ALPHABET].map((ch) => [ch, 0]));
    const formatRe = /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/;

    for (let i = 0; i < COUNT; i += 1) {
      const code = generateSecureVoucherCode();
      expect(formatRe.test(code)).toBe(true);
      seen.add(code);
      const raw = code.replace(/-/g, '');
      for (let j = 0; j < raw.length; j += 1) {
        charCounts[raw[j]] += 1;
      }
    }

    // Zero collisions across 200,000 generated codes
    expect(seen.size).toBe(COUNT);

    // Zero ambiguous characters (0, O, 1, I, L, U)
    for (const forbidden of ['0', 'O', '1', 'I', 'L', 'U']) {
      expect(VOUCHER_ALPHABET.includes(forbidden)).toBe(false);
    }

    // Even character distribution: 200,000 * 12 = 2,400,000 total chars across 30 symbols -> expected 80,000 each
    const expectedPerChar = (COUNT * VOUCHER_CODE_LENGTH) / VOUCHER_ALPHABET.length;
    let chiSquare = 0;
    for (const ch of VOUCHER_ALPHABET) {
      const observed = charCounts[ch];
      const deviationRatio = Math.abs(observed - expectedPerChar) / expectedPerChar;
      expect(deviationRatio).toBeLessThan(0.03); // within 3% of ideal mean
      chiSquare += Math.pow(observed - expectedPerChar, 2) / expectedPerChar;
    }
    // For df = 29, chi-square critical value at p = 0.0001 is ~66.0; uniform CSPRNG stays well below
    expect(chiSquare).toBeLessThan(80);
  }, 30_000);

  it('validates VOUCHER_PEPPER at startup, supports HMAC-SHA256 rotation, and redacts plaintext codes from text', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
      }),
    ).toThrow(/VOUCHER_PEPPER/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        MPESA_CONSUMER_KEY: 'k',
        MPESA_CONSUMER_SECRET: 's',
        MPESA_PASSKEY: 'p',
        MPESA_CALLBACK_SECRET: 'long-callback-secret-1234',
        MPESA_CALLBACK_BASE_URL: 'https://api.example.com',
        JWT_SECRET: 'a-very-long-production-jwt-secret-key-32-chars',
        VOUCHER_PEPPER: 'too-short',
      }),
    ).toThrow(/VOUCHER_PEPPER/);

    // HMAC-SHA256 depends on pepper and normalizes spaces/dashes/case
    const code = 'k7m2 9qxd-4trh';
    const h1 = hashVoucherCode(code, TEST_PEPPER);
    const h2 = hashVoucherCode('K7M29QXD4TRH', TEST_PEPPER);
    const hOld = hashVoucherCode(code, OLD_PEPPER);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hOld);
    expect(extractVoucherLast4(code)).toBe('4TRH');
    expect(maskVoucherLast4('4TRH')).toBe('••••-••••-4TRH');

    const lookups = computeVoucherLookupHashes(code, {
      pepper: TEST_PEPPER,
      previousPepper: OLD_PEPPER,
    });
    expect(lookups).toEqual([h1, hOld]);

    // Redaction scrubs formatted and explicit codes completely
    const redacted = redactVoucherCodes('Error with code K7M2-9QXD-4TRH failed', 'K7M2-9QXD-4TRH');
    expect(redacted).not.toContain('K7M2');
    expect(redacted).toContain('••••-••••-4TRH');
  });

  it('issues exactly ONE PAYMENT voucher on payment, survives duplicate callbacks & retries, reveals ONCE, redacts SMS storage, and ignores SMS failures', async () => {
    const uniquePhone = `25479${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    const mac = `AA:BB:CC:10:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const receipt = `QSA${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    sentSms = [];
    emittedActiveEvents = [];
    smsShouldFail = false;

    const init = await billingSvc.initiatePayment({
      packageId: testPkg1Hr.id,
      phone: uniquePhone,
      mac,
      ipAddress: '10.5.50.81',
    });
    createdTransactionIds.push(init.transactionId);

    const txRecord = await prisma.transaction.findUnique({ where: { id: init.transactionId } });
    createdCustomerIds.push(txRecord.customerId);

    // 1. Send realistic Daraja callback #1
    const cbPayload = {
      Body: {
        stkCallback: {
          MerchantRequestID: txRecord.merchantRequestId,
          CheckoutRequestID: init.checkoutRequestId,
          ResultCode: 0,
          ResultDesc: 'Success',
          CallbackMetadata: {
            Item: [
              { Name: 'Amount', Value: testPkg1Hr.priceKes },
              { Name: 'MpesaReceiptNumber', Value: receipt },
              { Name: 'PhoneNumber', Value: Number(uniquePhone) },
            ],
          },
        },
      },
    };
    const cb1 = await fetch(`${baseUrl}/api/mpesa/callback/${TEST_CALLBACK_SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(cbPayload),
    });
    expect(cb1.status).toBe(200);

    // 2. Send DUPLICATE callback #2 and manual job retry -> MUST NOT create a second session or second voucher!
    const cb2 = await fetch(`${baseUrl}/api/mpesa/callback/${TEST_CALLBACK_SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(cbPayload),
    });
    expect(cb2.status).toBe(200);
    await authorizeProcessor({ data: { transactionId: init.transactionId } });

    const vouchers = await prisma.voucher.findMany({ where: { transactionId: init.transactionId } });
    expect(vouchers).toHaveLength(1);
    const v = vouchers[0];
    createdVoucherIds.push(v.id);
    if (v.boundSessionId) createdSessionIds.push(v.boundSessionId);

    expect(v.source).toBe('PAYMENT');
    expect(v.status).toBe('ACTIVE');
    expect(v.boundMacAddress).toBe(mac);
    expect(v.boundPhone).toBe(uniquePhone);
    expect(v.codeLast4).toHaveLength(4);
    expect(v.codePrefix).toBe(`••••-••••-${v.codeLast4}`);

    // Socket.IO emitted the plain code ONCE on session:active
    const activeEvent = emittedActiveEvents.find((e) => e.txId === init.transactionId);
    expect(activeEvent?.payload?.voucher?.code).toMatch(
      /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/,
    );
    const plainCode = activeEvent.payload.voucher.code;

    // DB stores ONLY HMAC-SHA256 hash, NEVER plaintext code
    expect(v.codeHash).toBe(hashVoucherCode(plainCode, TEST_PEPPER));
    expect(v.codeHash).not.toContain(normalizeVoucherCode(plainCode));

    // SMS received the plain code, while sms_notifications DB table stores REDACTED version!
    const receiptSms = sentSms.find((s) => s.to === uniquePhone);
    expect(receiptSms?.message).toContain(plainCode);
    const dbSmsRows = await prisma.smsNotification.findMany({
      where: { transactionId: init.transactionId },
    });
    expect(dbSmsRows.length).toBeGreaterThanOrEqual(1);
    for (const row of dbSmsRows) {
      expect(row.message).not.toContain(plainCode);
      expect(row.message).toContain(`••••-••••-${v.codeLast4}`);
    }

    // Unauthenticated reveal request without wifi_portal_access cookie is rejected with 401
    const unauthReveal = await fetch(`${baseUrl}/api/vouchers/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transactionId: init.transactionId, mac }),
    });
    expect(unauthReveal.status).toBe(401);

    // Mismatched portal cookie (wrong transactionId) is rejected with 403
    const wrongTxCookie = `wifi_portal_access=${signPortalAccessToken({
      macAddress: mac,
      transactionId: crypto.randomUUID(),
    })}`;
    const wrongTxReveal = await fetch(`${baseUrl}/api/vouchers/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: wrongTxCookie },
      body: JSON.stringify({ transactionId: init.transactionId, mac }),
    });
    expect(wrongTxReveal.status).toBe(403);

    // One-time reveal endpoint with valid bound wifi_portal_access cookie returns code ONCE, then null
    const validRevealCookie = `wifi_portal_access=${signPortalAccessToken({
      macAddress: mac,
      transactionId: init.transactionId,
    })}`;
    const reveal1 = await fetch(`${baseUrl}/api/vouchers/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: validRevealCookie },
      body: JSON.stringify({ transactionId: init.transactionId, mac }),
    });
    expect(reveal1.status).toBe(200);
    const rev1Body = (await reveal1.json()).data;
    expect(rev1Body.code).toBe(plainCode);
    expect(rev1Body.alreadyShown).toBe(false);

    const reveal2 = await fetch(`${baseUrl}/api/vouchers/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: validRevealCookie },
      body: JSON.stringify({ transactionId: init.transactionId, mac }),
    });
    expect(reveal2.status).toBe(200);
    const rev2Body = (await reveal2.json()).data;
    expect(rev2Body.code).toBeNull();
    expect(rev2Body.alreadyShown).toBe(true);
    expect(rev2Body.maskedCode).toBe(`••••-••••-${v.codeLast4}`);

    // Query-string voucher codes are strictly rejected (POST body only)
    const qsRes = await fetch(`${baseUrl}/api/vouchers/redeem?code=${encodeURIComponent(plainCode)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: plainCode, mac }),
    });
    expect(qsRes.status).toBe(400);

    // Same device entering its PAYMENT code reconnects cleanly
    const sameMacRes = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: plainCode.toLowerCase().replace(/-/g, ' '), mac }),
    });
    expect(sameMacRes.status).toBe(200);
    const sameBody = (await sameMacRes.json()).data;
    expect(sameBody.reconnected).toBe(true);
    expect(sameBody.sessionId).toBe(v.boundSessionId);

    // Wrong device MAC is refused with 409 SESSION_BOUND_TO_OTHER_DEVICE (existing SMS OTP switch rules)
    const otherMac = `AA:BB:CC:20:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const wrongDevRes = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: plainCode, mac: otherMac }),
    });
    expect(wrongDevRes.status).toBe(409);
    const wrongDevBody = await wrongDevRes.json();
    expect(wrongDevBody.error.code).toBe('SESSION_BOUND_TO_OTHER_DEVICE');
    expect(wrongDevBody.error.details.sessionId).toBe(v.boundSessionId);
    expect(wrongDevBody.error.details.canSwitchDevice).toBe(true);

    // SMS failure during provisioning NEVER blocks session activation or voucher issuance
    smsShouldFail = true;
    const mac2 = `AA:BB:CC:30:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const init2 = await billingSvc.initiatePayment({
      packageId: testPkg1Hr.id,
      phone: uniquePhone,
      mac: mac2,
    });
    createdTransactionIds.push(init2.transactionId);
    const tx2 = await prisma.transaction.findUnique({ where: { id: init2.transactionId } });
    await billingSvc.settleTransaction({
      checkoutRequestId: tx2.checkoutRequestId,
      resultCode: 0,
      resultDesc: 'Success',
      mpesaReceiptNumber: `QSA${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      paidAmount: testPkg1Hr.priceKes,
      paidPhone: uniquePhone,
      source: 'callback',
    });
    const v2 = await prisma.voucher.findUnique({ where: { transactionId: init2.transactionId } });
    expect(v2).toBeTruthy();
    createdVoucherIds.push(v2.id);
    if (v2.boundSessionId) createdSessionIds.push(v2.boundSessionId);
    const s2 = await prisma.session.findUnique({ where: { id: v2.boundSessionId } });
    expect(s2.status).toBe('ACTIVE');
    smsShouldFail = false;
  });

  it('supports "Add time" extending the SAME session with its own voucher, and "Lost your code?" SMS OTP replacement invalidating the old code', async () => {
    const uniquePhone = `25478${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    const mac = `AA:BB:CC:40:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    sentSms = [];
    emittedActiveEvents = [];

    // 1. Initial 1-hour purchase
    const init1 = await billingSvc.initiatePayment({
      packageId: testPkg1Hr.id,
      phone: uniquePhone,
      mac,
    });
    createdTransactionIds.push(init1.transactionId);
    const tx1 = await prisma.transaction.findUnique({ where: { id: init1.transactionId } });
    createdCustomerIds.push(tx1.customerId);
    await billingSvc.settleTransaction({
      checkoutRequestId: tx1.checkoutRequestId,
      resultCode: 0,
      mpesaReceiptNumber: `QAD1${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      paidAmount: testPkg1Hr.priceKes,
      paidPhone: uniquePhone,
      source: 'callback',
    });

    const v1 = await prisma.voucher.findUnique({ where: { transactionId: init1.transactionId } });
    createdVoucherIds.push(v1.id);
    createdSessionIds.push(v1.boundSessionId);
    const origCode = emittedActiveEvents.find((e) => e.txId === init1.transactionId).payload.voucher.code;
    const sessBefore = await prisma.session.findUnique({ where: { id: v1.boundSessionId } });

    // 2. "Add time" purchase (addTime: true) -> extends the SAME session and issues its own voucher
    const initAdd = await billingSvc.initiatePayment({
      packageId: testPkg3Hr.id,
      phone: uniquePhone,
      mac,
      addTime: true,
    });
    createdTransactionIds.push(initAdd.transactionId);
    const txAdd = await prisma.transaction.findUnique({ where: { id: initAdd.transactionId } });
    await billingSvc.settleTransaction({
      checkoutRequestId: txAdd.checkoutRequestId,
      resultCode: 0,
      mpesaReceiptNumber: `QAD2${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      paidAmount: testPkg3Hr.priceKes,
      paidPhone: uniquePhone,
      source: 'callback',
    });

    const vAdd = await prisma.voucher.findUnique({ where: { transactionId: initAdd.transactionId } });
    createdVoucherIds.push(vAdd.id);
    expect(vAdd.boundSessionId).toBe(sessBefore.id); // Same session extended!
    expect(vAdd.id).not.toBe(v1.id);

    const sessAfter = await prisma.session.findUnique({ where: { id: sessBefore.id } });
    expect(new Date(sessAfter.expiresAt).getTime()).toBeGreaterThan(
      new Date(sessBefore.expiresAt).getTime() + (testPkg3Hr.durationMinutes - 1) * 60_000,
    );
    expect(sessAfter.durationMinutes).toBe(testPkg1Hr.durationMinutes + testPkg3Hr.durationMinutes);

    // Stage B polling fallback: GET /api/payments/:id/status resolves boundSession on "Add time"
    const addStatusRes = await fetch(`${baseUrl}/api/payments/${initAdd.transactionId}/status`);
    expect(addStatusRes.status).toBe(200);
    const addStatusBody = await addStatusRes.json();
    expect(addStatusBody.data.status).toBe('PAID');
    expect(addStatusBody.data.session?.id).toBe(sessBefore.id);
    expect(addStatusBody.data.session?.status).toBe('ACTIVE');

    // Stage B portal status returns safe maskedVoucherCode only (never plaintext)
    const portalStatusRes = await fetch(`${baseUrl}/api/portal/status?mac=${encodeURIComponent(mac)}`);
    expect(portalStatusRes.status).toBe(200);
    const portalStatusBody = await portalStatusRes.json();
    expect(portalStatusBody.data.state).toBe('ACTIVE');
    expect(portalStatusBody.data.session.maskedVoucherCode).toBe(`••••-••••-${vAdd.codeLast4}`);
    expect(JSON.stringify(portalStatusBody)).not.toContain(origCode);

    // 3. "Lost your code?" via phone + SMS OTP -> issues replacement code & invalidates old code(s)
    sentSms = [];
    const reqRes = await fetch(`${baseUrl}/api/vouchers/lost-code/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: uniquePhone, mac }),
    });
    expect(reqRes.status).toBe(200);
    const { challengeId } = (await reqRes.json()).data;

    const otpSms = sentSms.find((s) => s.to === uniquePhone);
    const otpMatch = otpSms?.message.match(/\b(\d{6})\b/);
    expect(otpMatch).toBeTruthy();

    const verRes = await fetch(`${baseUrl}/api/vouchers/lost-code/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId, code: otpMatch[1], mac }),
    });
    expect(verRes.status).toBe(200);
    const replaced = (await verRes.json()).data;
    expect(replaced.code).toMatch(
      /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/,
    );
    expect(replaced.code).not.toBe(origCode);
    expect(replaced.replacedCount).toBeGreaterThanOrEqual(2);

    // Old code IMMEDIATELY stops working with generic 400 "Invalid or expired code"
    const oldAttempt = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: origCode, mac }),
    });
    expect(oldAttempt.status).toBe(400);
    expect((await oldAttempt.json()).error.message).toBe('Invalid or expired code');

    // Replacement code WORKS cleanly on the bound device
    const newAttempt = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: replaced.code, mac }),
    });
    expect(newAttempt.status).toBe(200);
    expect((await newAttempt.json()).data.sessionId).toBe(sessBefore.id);
  });

  it('enforces escalating lockouts (5 fails -> 15m, next burst -> 30m), logs security events WITHOUT codes, and surfaces bursts in Needs Attention', async () => {
    const testIp = `198.51.100.${Math.floor(10 + Math.random() * 200)}`;
    const testMac = `AA:BB:CC:99:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const testPhone = `25477${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    createdSecurityEventIps.push(testIp);

    // Level 1 burst: 4 failures -> 400 generic; 5th failure triggers 15-min (900s) lockout -> 429
    for (let i = 1; i <= 4; i += 1) {
      await expect(
        voucherSvc.redeemVoucher({
          code: `K7M2-9QXD-4TR${i + 2}`,
          macAddress: testMac,
          phone: testPhone,
          requestIp: testIp,
        }),
      ).rejects.toMatchObject({ statusCode: 400, message: 'Invalid or expired code' });
    }

    await expect(
      voucherSvc.redeemVoucher({
        code: 'K7M2-9QXD-4TR9',
        macAddress: testMac,
        phone: testPhone,
        requestIp: testIp,
      }),
    ).rejects.toMatchObject({
      statusCode: 429,
      code: 'VOUCHER_LOCKED_OUT',
      details: { retryAfterSeconds: 900, lockoutLevel: 1 },
    });

    // Attempt during active lockout is blocked immediately with 429
    await expect(
      voucherSvc.redeemVoucher({
        code: 'K7M2-9QXD-4TR8',
        macAddress: testMac,
        phone: testPhone,
        requestIp: testIp,
      }),
    ).rejects.toMatchObject({ statusCode: 429, code: 'VOUCHER_LOCKED_OUT' });

    // Advance virtual clock past 15 minutes (901s) -> Level 2 burst doubles lockout to 30 minutes (1800s)!
    clockMs += 901_000;
    for (let i = 1; i <= 4; i += 1) {
      await expect(
        voucherSvc.redeemVoucher({
          code: `N8P3-5VWF-2HG${i + 2}`,
          macAddress: testMac,
          phone: testPhone,
          requestIp: testIp,
        }),
      ).rejects.toMatchObject({ statusCode: 400, message: 'Invalid or expired code' });
    }

    await expect(
      voucherSvc.redeemVoucher({
        code: 'N8P3-5VWF-2HG9',
        macAddress: testMac,
        phone: testPhone,
        requestIp: testIp,
      }),
    ).rejects.toMatchObject({
      statusCode: 429,
      code: 'VOUCHER_LOCKED_OUT',
      details: { retryAfterSeconds: 1800, lockoutLevel: 2 },
    });

    // Security events recorded in PostgreSQL WITHOUT any plaintext voucher codes
    const events = await prisma.voucherSecurityEvent.findMany({
      where: { ipAddress: testIp },
      orderBy: { createdAt: 'desc' },
    });
    expect(events.some((e) => e.eventType === 'LOCKOUT_TRIGGERED' && e.lockoutLevel === 1)).toBe(true);
    expect(events.some((e) => e.eventType === 'LOCKOUT_TRIGGERED' && e.lockoutLevel === 2)).toBe(true);
    const serializedEvents = JSON.stringify(events);
    expect(serializedEvents).not.toContain('K7M2');
    expect(serializedEvents).not.toContain('N8P3');

    // Lockout bursts surface directly in Admin Needs Attention queue
    const needsAttention = await dashboardSvc.getNeedsAttention();
    expect(needsAttention.summary.voucherLockouts24h).toBeGreaterThanOrEqual(2);
    expect(needsAttention.voucherLockoutBursts.some((b) => b.ipAddress === testIp)).toBe(true);
  });

  it('refuses expired, revoked, and replayed ADMIN_BATCH codes with the same generic message and supports VOUCHER_PEPPER_PREVIOUS rotation', async () => {
    // Voucher hashed with OLD_PEPPER still redeems cleanly during rotation!
    const rotatedCode = generateSecureVoucherCode();
    const expiredCode = generateSecureVoucherCode();
    const revokedCode = generateSecureVoucherCode();

    const vRotated = await prisma.voucher.create({
      data: {
        source: 'ADMIN_BATCH',
        codeHash: hashVoucherCode(rotatedCode, OLD_PEPPER),
        codePrefix: maskVoucherLast4(extractVoucherLast4(rotatedCode)),
        codeLast4: extractVoucherLast4(rotatedCode),
        packageId: testPkg1Hr.id,
        status: 'UNUSED',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const vExpired = await prisma.voucher.create({
      data: {
        source: 'ADMIN_BATCH',
        codeHash: hashVoucherCode(expiredCode, TEST_PEPPER),
        codePrefix: maskVoucherLast4(extractVoucherLast4(expiredCode)),
        codeLast4: extractVoucherLast4(expiredCode),
        packageId: testPkg1Hr.id,
        status: 'UNUSED',
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    const vRevoked = await prisma.voucher.create({
      data: {
        source: 'ADMIN_BATCH',
        codeHash: hashVoucherCode(revokedCode, TEST_PEPPER),
        codePrefix: maskVoucherLast4(extractVoucherLast4(revokedCode)),
        codeLast4: extractVoucherLast4(revokedCode),
        packageId: testPkg1Hr.id,
        status: 'REVOKED',
        revokedReason: 'Test revoke',
      },
    });
    createdVoucherIds.push(vRotated.id, vExpired.id, vRevoked.id);

    const mac = `AA:BB:CC:60:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const redeemed = await voucherSvc.redeemVoucher({ code: rotatedCode, macAddress: mac, requestIp: '198.51.100.2' });
    expect(redeemed.status).toBe('ACTIVE');
    createdSessionIds.push(redeemed.sessionId);

    // Replayed, expired, and revoked ALL return identical 400 "Invalid or expired code"
    for (const [badCode, ip] of [
      [rotatedCode, '198.51.100.3'],
      [expiredCode, '198.51.100.4'],
      [revokedCode, '198.51.100.5'],
    ]) {
      createdSecurityEventIps.push(ip);
      await expect(
        voucherSvc.redeemVoucher({
          code: badCode,
          macAddress: `AA:BB:CC:70:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`,
          requestIp: ip,
        }),
      ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_VOUCHER_CODE', message: 'Invalid or expired code' });
    }
  });
});
