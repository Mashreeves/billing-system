import crypto from 'node:crypto';
import http from 'node:http';
import { io as createSocketClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { createAuthorizeSessionProcessor } = await import('../src/jobs/authorize-session.js');
const { createRouterSyncProcessor } = await import('../src/jobs/workers/router-sync.worker.js');
const { parseStkCallback } = await import('../src/lib/normalizers.js');
const { signPortalAccessToken } = await import('../src/lib/portalToken.js');
const { prisma } = await import('../src/lib/prisma.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { createMikrotikRouter, formatRouterOsDuration } = await import(
  '../src/services/drivers/mikrotik.router.js'
);
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createNotificationService } = await import('../src/services/notification.service.js');
const { createPricingService } = await import('../src/services/pricing.service.js');
const { createSessionService } = await import('../src/services/session.service.js');
const { createVoucherService } = await import('../src/services/voucher.service.js');
const { createRealtimeEmitter, initSocketServer } = await import('../src/sockets/index.js');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const TEST_PEPPER = 'stage-c-expiry-test-pepper-secret-at-least-32-chars';

describe('Stage C: Automatic Disconnect on Expiry, Safety Nets, Grace Period, Expired Codes & Optional Expiry SMS', () => {
  const runId = crypto.randomBytes(3).toString('hex');
  const createdSessionIds = [];
  const createdVoucherIds = [];
  const createdTransactionIds = [];
  const createdCustomerIds = [];
  const createdPackageIds = [];

  let originalNotifSettings = null;
  let testPkgTimed = null;
  let testPkgDataCap = null;
  let mockRouter = null;
  let sentSms = [];
  let smsShouldFail = false;
  let cacheInvalidations = 0;
  let adminUpdates = [];
  let server = null;
  let ioServer = null;
  let baseUrl = '';
  let sessionSvc = null;
  let billingSvc = null;
  let voucherSvc = null;
  let notifSvc = null;
  let authorizeProcessor = null;

  beforeAll(async () => {
    originalNotifSettings = await prisma.notificationSettings.findUnique({ where: { id: 'default' } });

    testPkgTimed = await prisma.package.create({
      data: {
        code: `STGC1_${runId}`.toUpperCase(),
        name: 'Stage C 1Hr Test',
        priceKes: 10,
        durationMinutes: 60,
        downloadSpeedKbps: 5120,
        uploadSpeedKbps: 2048,
        maxDevices: 1,
        routerProfileName: 'pkg-1hr-5m',
        isActive: true,
        sortOrder: 95,
      },
    });
    testPkgDataCap = await prisma.package.create({
      data: {
        code: `STGC2_${runId}`.toUpperCase(),
        name: 'Stage C 10MB Test',
        priceKes: 15,
        durationMinutes: 60,
        dataLimitMb: 10,
        downloadSpeedKbps: 5120,
        uploadSpeedKbps: 2048,
        maxDevices: 1,
        routerProfileName: 'pkg-1hr-5m',
        isActive: true,
        sortOrder: 96,
      },
    });
    createdPackageIds.push(testPkgTimed.id, testPkgDataCap.id);

    mockRouter = createMockRouter({ log: silentLogger });
    const smsDouble = {
      driverName: 'test-double',
      getProviderDiagnostics: () => ({ provider: 'test-double', configured: true, sandbox: true, missing: [] }),
      async sendSms(payload) {
        sentSms.push(payload);
        if (smsShouldFail) throw new Error('Simulated SMS outage during expiry');
        return { delivered: true, provider: 'test-double', messageId: `stgc_${Date.now()}` };
      },
    };

    const pricingSvc = createPricingService({ prismaClient: prisma, log: silentLogger });
    notifSvc = createNotificationService({
      prismaClient: prisma,
      sms: smsDouble,
      portalConfig: { brandName: 'WiFi Hub', publicUrl: 'https://wifi.test.local/portal' },
      log: silentLogger,
    });

    const baseRealtime = createRealtimeEmitter(() => ioServer);
    const realtime = {
      ...baseRealtime,
      emitAdminUpdate(payload) {
        adminUpdates.push(payload);
        baseRealtime.emitAdminUpdate(payload);
      },
      emitSessionExpired(txId, payload) {
        adminUpdates.push({ reason: 'session-expired', txId, ...payload });
        baseRealtime.emitSessionExpired(txId, payload);
      },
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
      sms: smsDouble,
      notifications: notifSvc,
      pricing: pricingSvc,
      invalidateCache: async () => {
        cacheInvalidations += 1;
      },
      expiryConfig: { graceSeconds: 30 },
      portalConfig: { brandName: 'WiFi Hub', publicUrl: 'https://wifi.test.local/portal' },
      log: silentLogger,
    });

    voucherSvc = createVoucherService({
      prismaClient: prisma,
      sessions: sessionSvc,
      queues: inlineQueues,
      pricing: pricingSvc,
      notifications: notifSvc,
      sms: smsDouble,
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
            merchantRequestId: `mr_stgc_${crypto.randomBytes(3).toString('hex')}`,
            checkoutRequestId: `ws_CO_STGC_${crypto.randomBytes(4).toString('hex')}`,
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

    const app = createApp({
      prismaClient: prisma,
      billingService: billingSvc,
      sessionService: sessionSvc,
      voucherService: voucherSvc,
      pricingService: pricingSvc,
      notificationService: notifSvc,
      mpesaConfig: { callbackSecret: 'stagec-callback-secret-token-1234', callbackAllowedIps: [] },
    });

    server = http.createServer(app);
    ioServer = initSocketServer(server, { corsOrigins: '*', prismaClient: prisma, log: silentLogger });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    if (ioServer) await new Promise((resolve) => ioServer.close(resolve));
    if (server) await new Promise((resolve) => server.close(resolve));

    if (originalNotifSettings) {
      await prisma.notificationSettings.upsert({
        where: { id: 'default' },
        update: {
          smsEnabled: originalNotifSettings.smsEnabled,
          defaultLanguage: originalNotifSettings.defaultLanguage,
          receiptsEnabled: originalNotifSettings.receiptsEnabled,
          expiryRemindersEnabled: originalNotifSettings.expiryRemindersEnabled,
          expiryReminderMinutes: originalNotifSettings.expiryReminderMinutes,
          expirySmsEnabled: originalNotifSettings.expirySmsEnabled,
          otpEnabled: originalNotifSettings.otpEnabled,
          tetherWarningsEnabled: originalNotifSettings.tetherWarningsEnabled,
        },
        create: originalNotifSettings,
      });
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
  });

  it('MikroTik driver supports grace seconds in limit-uptime, drops /ip/firewall/connection on revokeAccess, and lists hotspot users', async () => {
    expect(formatRouterOsDuration(60, 0)).toBe('1h');
    expect(formatRouterOsDuration(60, 30)).toBe('1h30s');
    expect(formatRouterOsDuration(1, 90)).toBe('2m30s');

    const commands = [];
    const conns = new Map([
      ['*C1', { '.id': '*C1', 'src-address': '10.5.50.77:51234', 'reply-dst-address': '10.5.50.77:51234' }],
      ['*C2', { '.id': '*C2', 'src-address': '10.5.50.99:443', 'reply-dst-address': '10.5.50.99:443' }],
    ]);

    const fakeApi = () => ({
      async connect() {},
      async close() {},
      async write(cmd, params = []) {
        commands.push({ cmd, params });
        if (cmd === '/ip/hotspot/active/print') {
          return [{ '.id': '*A1', user: 'wf_drop1', address: '10.5.50.77', 'mac-address': 'AA:BB:CC:DD:77:01' }];
        }
        if (cmd === '/ip/hotspot/user/print') {
          return [
            {
              '.id': '*U1',
              name: 'wf_drop1',
              'mac-address': 'AA:BB:CC:DD:77:01',
              profile: 'pkg-1hr-5m',
              'limit-uptime': '1h30s',
              'bytes-in': '1024',
              'bytes-out': '2048',
              disabled: 'false',
              comment: 'session:abc',
            },
          ];
        }
        if (cmd === '/ip/firewall/connection/print') {
          return [...conns.values()];
        }
        if (cmd === '/ip/firewall/connection/remove') {
          const id = params.find((p) => p.startsWith('=.id=')).slice(5);
          conns.delete(id);
          return [];
        }
        return [];
      },
    });

    const mt = createMikrotikRouter({
      routerConfig: { host: '192.168.88.1', port: 8728, user: 'api', password: 'pw', reuseConnections: false },
      createApiClient: fakeApi,
      log: silentLogger,
    });

    const users = await mt.listHotspotUsers();
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ name: 'wf_drop1', bytesIn: 1024, bytesOut: 2048 });

    const res = await mt.revokeAccess({
      routerUserId: '*U1',
      username: 'wf_drop1',
      macAddress: 'AA:BB:CC:DD:77:01',
      ipAddress: '10.5.50.77',
    });

    expect(res.disconnectedActiveCount).toBe(1);
    expect(res.removedUser).toBe(true);
    expect(res.droppedConnectionsCount).toBe(1);
    // Only the device's own connection (*C1) was dropped; other client's connection (*C2) stayed intact
    expect(conns.has('*C1')).toBe(false);
    expect(conns.has('*C2')).toBe(true);
    expect(commands.some((c) => c.cmd === '/ip/firewall/connection/remove')).toBe(true);
  });

  it('respects EXPIRY_GRACE_SECONDS, disconnects router + connections, expires Session & Voucher, pushes Socket.IO to device room, sends optional EN/SW expiry SMS once, and shows expired-code prompt', async () => {
    const phone = `25474${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    const mac = `AA:BB:CC:C1:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const ip = '10.5.50.141';
    sentSms = [];
    smsShouldFail = false;
    cacheInvalidations = 0;

    // Enable optional expiry SMS in English first
    await prisma.notificationSettings.upsert({
      where: { id: 'default' },
      update: { smsEnabled: true, expirySmsEnabled: true, defaultLanguage: 'EN' },
      create: { id: 'default', smsEnabled: true, expirySmsEnabled: true, defaultLanguage: 'EN' },
    });

    const init = await billingSvc.initiatePayment({
      packageId: testPkgTimed.id,
      phone,
      mac,
      ipAddress: ip,
    });
    createdTransactionIds.push(init.transactionId);
    const txRow = await prisma.transaction.findUnique({ where: { id: init.transactionId } });
    createdCustomerIds.push(txRow.customerId);

    await billingSvc.settleTransaction({
      checkoutRequestId: txRow.checkoutRequestId,
      resultCode: 0,
      mpesaReceiptNumber: `QSC${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      paidAmount: testPkgTimed.priceKes,
      paidPhone: phone,
      source: 'callback',
    });

    const voucher = await prisma.voucher.findUnique({ where: { transactionId: init.transactionId } });
    expect(voucher).toBeTruthy();
    createdVoucherIds.push(voucher.id);
    createdSessionIds.push(voucher.boundSessionId);

    // Claim the one-time plain code via POST /api/vouchers/reveal with bound portal cookie
    const revealCookie = `wifi_portal_access=${signPortalAccessToken({
      macAddress: mac,
      transactionId: init.transactionId,
    })}`;
    const revealRes = await fetch(`${baseUrl}/api/vouchers/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: revealCookie },
      body: JSON.stringify({ transactionId: init.transactionId, mac }),
    });
    expect(revealRes.status).toBe(200);
    const revealed = (await revealRes.json()).data;
    expect(revealed.code).toBeTruthy();

    // Open a real Socket.IO client subscribed ONLY to the device MAC room (simulating open portal tab)
    const sock = createSocketClient(baseUrl, { transports: ['websocket'] });
    await new Promise((resolve) => sock.on('connect', resolve));
    const subAck = await new Promise((resolve) => sock.emit('device:subscribe', { mac }, resolve));
    expect(subAck.ok).toBe(true);
    const receivedExpiredPromise = new Promise((resolve) => {
      sock.once('session:expired', resolve);
    });

    // Set session expiresAt to 10s ago -> STILL inside 30s EXPIRY_GRACE_SECONDS!
    const now = new Date();
    const tenSecAgo = new Date(now.getTime() - 10_000);
    await prisma.session.update({
      where: { id: voucher.boundSessionId },
      data: { expiresAt: tenSecAgo },
    });
    const inGraceSummary = await sessionSvc.reconcileSessions({ now });
    expect(inGraceSummary.expiredCount).toBe(0);
    const stillActive = await prisma.session.findUnique({ where: { id: voucher.boundSessionId } });
    expect(stillActive.status).toBe('ACTIVE');

    // Advance 35s past expiresAt (beyond 30s grace) -> MUST disconnect automatically!
    sentSms = [];
    const pastGraceNow = new Date(tenSecAgo.getTime() + 35_000);
    const expiredSummary = await sessionSvc.reconcileSessions({ now: pastGraceNow });
    expect(expiredSummary.expiredCount).toBe(1);

    // 1. Router user, active session, AND tracked connections dropped
    expect(mockRouter._inspect().users.has(stillActive.routerUsername)).toBe(false);
    expect(mockRouter._inspect().active.has(stillActive.routerUsername)).toBe(false);
    expect(mockRouter._inspect().connections.has(ip)).toBe(false);

    // 2. Session & linked Voucher both EXPIRED with endedReason
    const dbSessAfter = await prisma.session.findUnique({ where: { id: voucher.boundSessionId } });
    const dbVoucherAfter = await prisma.voucher.findUnique({ where: { id: voucher.id } });
    expect(dbSessAfter.status).toBe('EXPIRED');
    expect(dbSessAfter.isOnline).toBe(false);
    expect(dbSessAfter.endedReason).toBe('TIME_EXPIRED');
    expect(dbSessAfter.expirySmsSentAt).toBeTruthy();
    expect(dbVoucherAfter.status).toBe('EXPIRED');

    // 3. Dashboard cache invalidated & open portal received live Socket.IO session:expired
    expect(cacheInvalidations).toBeGreaterThanOrEqual(1);
    const pushedEvent = await receivedExpiredPromise;
    expect(pushedEvent).toMatchObject({
      sessionId: voucher.boundSessionId,
      macAddress: mac,
      status: 'EXPIRED',
      reason: 'TIME_EXPIRED',
    });
    sock.disconnect();

    // 4. Optional expiry SMS sent ONCE in EN with portal link; idempotent retry does NOT double-send
    const expSms = sentSms.filter((m) => m.to === phone && m.category === 'session_expired');
    expect(expSms).toHaveLength(1);
    expect(expSms[0].message).toContain('Your WiFi time has ended. Buy a new package: https://wifi.test.local/portal');

    const replay = await sessionSvc.expireSession(voucher.boundSessionId, { now: pastGraceNow });
    expect(replay.alreadyEnded).toBe(true);
    expect(sentSms.filter((m) => m.category === 'session_expired')).toHaveLength(1);

    // 5. Portal status for this MAC now reports state: 'EXPIRED' for the buy-again screen
    const portalStatusRes = await fetch(`${baseUrl}/api/portal/status?mac=${encodeURIComponent(mac)}`);
    const portalStatusBody = await portalStatusRes.json();
    expect(portalStatusRes.status).toBe(200);
    expect(portalStatusBody.data.state).toBe('EXPIRED');
    expect(portalStatusBody.data.expiredSession.reason).toBe('TIME_EXPIRED');

    // 6. Entering the expired code on the customer's device shows exact buy-again prompt
    const expCodeOwnRes = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: revealed.code, mac }),
    });
    expect(expCodeOwnRes.status).toBe(400);
    const expCodeOwnBody = await expCodeOwnRes.json();
    expect(expCodeOwnBody.error.code).toBe('VOUCHER_EXPIRED');
    expect(expCodeOwnBody.error.message).toBe('This code has expired. Buy a new package.');

    // Anti-enumeration preserved when an unrelated MAC tries the same expired code
    const expCodeOtherRes = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: revealed.code, mac: 'AA:BB:CC:FF:99:88' }),
    });
    expect(expCodeOtherRes.status).toBe(400);
    expect((await expCodeOtherRes.json()).error.message).toBe('Invalid or expired code');
  });

  it('router-sync expires data-capped sessions on data exhaustion, sweeps orphaned billing users (leaving manual users untouched), and sends Swahili expiry SMS when configured', async () => {
    const phone = `25473${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    const mac = `AA:BB:CC:C2:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const ip = '10.5.50.142';
    mockRouter._reset();
    sentSms = [];
    smsShouldFail = false;

    // Switch default language to Swahili (SW) with expirySmsEnabled ON
    await prisma.notificationSettings.upsert({
      where: { id: 'default' },
      update: { smsEnabled: true, expirySmsEnabled: true, defaultLanguage: 'SW' },
      create: { id: 'default', smsEnabled: true, expirySmsEnabled: true, defaultLanguage: 'SW' },
    });

    const init = await billingSvc.initiatePayment({
      packageId: testPkgDataCap.id,
      phone,
      mac,
      ipAddress: ip,
    });
    createdTransactionIds.push(init.transactionId);
    const txRow = await prisma.transaction.findUnique({ where: { id: init.transactionId } });
    createdCustomerIds.push(txRow.customerId);

    await billingSvc.settleTransaction({
      checkoutRequestId: txRow.checkoutRequestId,
      resultCode: 0,
      mpesaReceiptNumber: `QSD${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      paidAmount: testPkgDataCap.priceKes,
      paidPhone: phone,
      source: 'callback',
    });

    const voucher = await prisma.voucher.findUnique({ where: { transactionId: init.transactionId } });
    createdVoucherIds.push(voucher.id);
    createdSessionIds.push(voucher.boundSessionId);
    const activeSession = await prisma.session.findUnique({ where: { id: voucher.boundSessionId } });

    // Plant one orphaned billing-managed user (no ACTIVE DB session) AND one manual operator user
    await mockRouter.grantAccess({
      username: `wf_orphan_${runId}`,
      password: 'pw',
      macAddress: 'AA:BB:CC:C2:00:99',
      ipAddress: '10.5.50.199',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
      comment: 'session:stale-orphan',
    });
    await mockRouter.grantAccess({
      username: `staff_manual_${runId}`,
      password: 'pw',
      macAddress: 'AA:BB:CC:C2:00:88',
      ipAddress: '10.5.50.198',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
      comment: 'office-staff',
    });

    // Test-only mock simulation: consume full 10 MB data allowance
    sentSms = [];
    mockRouter._simulateDataExhausted(activeSession.routerUsername, 11 * 1024 * 1024);

    const routerSync = createRouterSyncProcessor({
      prismaClient: prisma,
      router: mockRouter,
      sessions: sessionSvc,
      presenceStore: null,
      invalidateCache: async () => {
        cacheInvalidations += 1;
      },
      expiryConfig: { graceSeconds: 0 },
      log: silentLogger,
    });

    const syncRes = await routerSync();
    expect(syncRes.expiredDataCount).toBe(1);
    expect(syncRes.sweptOrphanUsersCount).toBe(1);

    // Data-exhausted session & voucher expired; router user & connections dropped
    const dbAfter = await prisma.session.findUnique({ where: { id: activeSession.id } });
    const vAfter = await prisma.voucher.findUnique({ where: { id: voucher.id } });
    expect(dbAfter.status).toBe('EXPIRED');
    expect(dbAfter.endedReason).toBe('DATA_EXHAUSTED');
    expect(vAfter.status).toBe('EXPIRED');
    expect(mockRouter._inspect().users.has(activeSession.routerUsername)).toBe(false);
    expect(mockRouter._inspect().connections.has(ip)).toBe(false);

    // Orphan billing user swept, manual non-billing user untouched!
    expect(mockRouter._inspect().users.has(`wf_orphan_${runId}`)).toBe(false);
    expect(mockRouter._inspect().users.has(`staff_manual_${runId}`)).toBe(true);

    // Swahili expiry SMS sent
    const swSms = sentSms.find((m) => m.to === phone && m.category === 'session_expired');
    expect(swSms).toBeTruthy();
    expect(swSms.message).toContain('Muda wako wa WiFi umeisha. Nunua kifurushi kipya: https://wifi.test.local/portal');
  });

  it('disconnects cleanly even when optional expiry SMS is OFF or SMS provider throws', async () => {
    const phone = `25472${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    const mac = `AA:BB:CC:C3:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const ip = '10.5.50.143';

    await prisma.notificationSettings.upsert({
      where: { id: 'default' },
      update: { smsEnabled: true, expirySmsEnabled: true, defaultLanguage: 'EN' },
      create: { id: 'default', smsEnabled: true, expirySmsEnabled: true, defaultLanguage: 'EN' },
    });

    const init = await billingSvc.initiatePayment({
      packageId: testPkgTimed.id,
      phone,
      mac,
      ipAddress: ip,
    });
    createdTransactionIds.push(init.transactionId);
    const txRow = await prisma.transaction.findUnique({ where: { id: init.transactionId } });
    createdCustomerIds.push(txRow.customerId);

    smsShouldFail = false;
    await billingSvc.settleTransaction({
      checkoutRequestId: txRow.checkoutRequestId,
      resultCode: 0,
      mpesaReceiptNumber: `QSF${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      paidAmount: testPkgTimed.priceKes,
      paidPhone: phone,
      source: 'callback',
    });

    const voucher = await prisma.voucher.findUnique({ where: { transactionId: init.transactionId } });
    createdVoucherIds.push(voucher.id);
    createdSessionIds.push(voucher.boundSessionId);

    // Simulate SMS provider failure during expiry -> disconnect MUST STILL SUCCEED!
    smsShouldFail = true;
    const outcome = await sessionSvc.expireSession(voucher.boundSessionId, { reason: 'TIME_EXPIRED' });
    smsShouldFail = false;

    expect(outcome.expired).toBe(true);
    const dbSess = await prisma.session.findUnique({ where: { id: voucher.boundSessionId } });
    expect(dbSess.status).toBe('EXPIRED');
    expect(mockRouter._inspect().connections.has(ip)).toBe(false);

    const failedSmsLog = await prisma.smsNotification.findFirst({
      where: { sessionId: voucher.boundSessionId, category: 'SESSION_EXPIRED', status: 'FAILED' },
    });
    expect(failedSmsLog).toBeTruthy();
  });
});
