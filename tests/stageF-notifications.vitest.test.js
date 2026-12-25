import crypto from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ENABLE_WORKERS = 'false';
process.env.ROUTER_DRIVER = 'mock';
process.env.JWT_SECRET =
  process.env.JWT_SECRET || 'stageF-test-jwt-secret-must-be-at-least-32-chars-long';
process.env.MPESA_CALLBACK_SECRET =
  process.env.MPESA_CALLBACK_SECRET || 'stageF-callback-secret-123456';

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/lib/prisma.js');
const {
  getSmsTemplateCatalog,
  redactOtpInMessage,
  renderSmsTemplate,
} = await import('../src/lib/smsTemplates.js');
const { createAuthorizeSessionProcessor } = await import('../src/jobs/authorize-session.js');
const { createExpiryReminderProcessor } = await import(
  '../src/jobs/workers/expiry-reminder.worker.js'
);
const { createTetherMonitorProcessor } = await import(
  '../src/jobs/workers/tether-monitor.worker.js'
);
const { createAdminService } = await import('../src/services/admin.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createNotificationService } = await import('../src/services/notification.service.js');
const { createSmsService } = await import('../src/services/sms.js');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

describe('Stage F: SMS Templates (EN & SW) & Africa\'s Talking Provider', () => {
  it('renders concise English and Swahili templates for all categories and redacts OTP codes', () => {
    const expiry = new Date('2026-12-23T15:30:00Z');
    const enReceipt = renderSmsTemplate('RECEIPT', 'EN', {
      brand: 'FastNet',
      amountKes: 50,
      receipt: 'QGR1234567',
      packageName: '24 Hour Pass',
      expiresAt: expiry,
    });
    const swReceipt = renderSmsTemplate('RECEIPT', 'SW', {
      brand: 'FastNet',
      amountKes: 50,
      receipt: 'QGR1234567',
      packageName: '24 Hour Pass',
      expiresAt: expiry,
    });
    expect(enReceipt).toContain('Payment of KES 50 received');
    expect(enReceipt).toContain('QGR1234567');
    expect(swReceipt).toContain('Malipo ya KES 50 yamepokelewa');
    expect(swReceipt).toContain('QGR1234567');

    const swReminder = renderSmsTemplate('EXPIRY_REMINDER', 'SW', {
      brand: 'FastNet',
      packageName: '1 Hour Express',
      minutesRemaining: 10,
      expiresAt: expiry,
    });
    expect(swReminder).toContain('dakika 10');

    const enOtp = renderSmsTemplate('DEVICE_SWITCH_OTP', 'EN', {
      brand: 'FastNet',
      code: '739104',
      ttlMinutes: 5,
    });
    expect(enOtp).toContain('739104');
    const redacted = redactOtpInMessage(enOtp, '739104');
    expect(redacted).not.toContain('739104');
    expect(redacted).toContain('******');

    const swTether = renderSmsTemplate('TETHER_WARNING', 'SW', {
      brand: 'FastNet',
      action: 'SUSPENDED',
      cooldownSeconds: 45,
    });
    expect(swTether).toContain('hotspot');
    expect(swTether).toContain('45');

    const catalog = getSmsTemplateCatalog('FastNet');
    expect(catalog).toHaveLength(5);
    expect(catalog.some((c) => c.category === 'SESSION_EXPIRED')).toBe(true);
    expect(catalog.every((c) => c.en.length > 10 && c.sw.length > 10)).toBe(true);
  });

  it('sends via Africa\'s Talking API (sandbox/live), parses status & cost, and handles rejections cleanly', async () => {
    const calls = [];
    const atSms = createSmsService({
      provider: 'africastalking',
      smsConfig: {
        provider: 'africastalking',
        senderId: 'WIFINET',
        africasTalkingUsername: 'sandbox',
        africasTalkingApiKey: 'at_secret_test_key_never_leaked',
        africasTalkingSandbox: true,
        httpTimeoutMs: 5000,
      },
      fetchFn: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 201,
          async json() {
            return {
              SMSMessageData: {
                Message: 'Sent to 1/1 Total Cost: KES 0.8000',
                Recipients: [
                  {
                    statusCode: 101,
                    number: '+254712345678',
                    status: 'Success',
                    cost: 'KES 0.8000',
                    messageId: 'ATXid_abc123',
                  },
                ],
              },
            };
          },
        };
      },
      log: silentLogger,
    });

    const diag = atSms.getProviderDiagnostics();
    expect(diag).toEqual({
      provider: 'africastalking',
      configured: true,
      sandbox: true,
      senderId: 'WIFINET',
      missing: [],
    });

    const res = await atSms.sendSms({
      to: '254712345678',
      message: 'Hello WiFi',
      category: 'receipt',
    });
    expect(calls[0].url).toBe('https://api.sandbox.africastalking.com/version1/messaging');
    expect(calls[0].init.headers.apiKey).toBe('at_secret_test_key_never_leaked');
    expect(calls[0].init.body).toContain('to=%2B254712345678');
    expect(calls[0].init.body).toContain('from=WIFINET');
    expect(res).toMatchObject({
      delivered: true,
      provider: 'africastalking',
      messageId: 'ATXid_abc123',
      statusCode: 101,
      statusText: 'Success',
      cost: 'KES 0.8000',
    });

    // Recipient delivery failure (statusCode 403 / InvalidPhoneNumber) throws without exposing apiKey
    const failingAt = createSmsService({
      provider: 'africastalking',
      smsConfig: {
        provider: 'africastalking',
        africasTalkingUsername: 'produser',
        africasTalkingApiKey: 'super_secret_key_xyz',
        africasTalkingSandbox: false,
        httpTimeoutMs: 5000,
      },
      fetchFn: async () => ({
        ok: true,
        status: 201,
        async json() {
          return {
            SMSMessageData: {
              Recipients: [
                {
                  statusCode: 403,
                  status: 'InvalidPhoneNumber',
                  messageId: 'None',
                },
              ],
            },
          };
        },
      }),
      log: silentLogger,
    });

    await expect(
      failingAt.sendSms({ to: '254700000000', message: 'Test', category: 'test' }),
    ).rejects.toThrow(/InvalidPhoneNumber/);
  });
});

describe('Stage F: Notification Flows, Non-Blocking Provisioning, Expiry Reminders & Admin APIs (Real PostgreSQL)', () => {
  const suffix = crypto.randomBytes(3).toString('hex');
  const testPrefix = `stf_${suffix}`;

  let savedOriginalSettings = null;
  let pkg;
  let customer;
  let ownerUser;
  let staffUser;
  let server;
  let baseUrl;
  let mockRouter;
  let ownerCookies = '';
  let ownerCsrf = '';
  let staffCookies = '';
  let staffCsrf = '';
  const createdSessionIds = [];
  const createdTransactionIds = [];
  const createdNotificationIds = [];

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
    savedOriginalSettings = await prisma.notificationSettings.findUnique({
      where: { id: 'default' },
    });

    await prisma.notificationSettings.upsert({
      where: { id: 'default' },
      update: {
        smsEnabled: true,
        defaultLanguage: 'EN',
        receiptsEnabled: true,
        expiryRemindersEnabled: true,
        expiryReminderMinutes: 10,
        otpEnabled: true,
        tetherWarningsEnabled: false,
      },
      create: {
        id: 'default',
        smsEnabled: true,
        defaultLanguage: 'EN',
        receiptsEnabled: true,
        expiryRemindersEnabled: true,
        expiryReminderMinutes: 10,
        otpEnabled: true,
        tetherWarningsEnabled: false,
      },
    });

    mockRouter = createMockRouter({ log: silentLogger });
    pkg = await prisma.package.findFirst({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } });
    if (!pkg) {
      throw new Error('No active package found in database — run prisma db seed first');
    }

    const phone = `2547${Math.floor(10000000 + Math.random() * 89999999)}`;
    customer = await prisma.customer.create({
      data: { phone, lastMacAddress: 'AA:BB:CC:FF:00:01' },
    });

    const ownerPass = 'StageFOwner!2026';
    const staffPass = 'StageFStaff!2026';
    ownerUser = await prisma.adminUser.create({
      data: {
        email: `${testPrefix}-owner@test.local`,
        passwordHash: await bcrypt.hash(ownerPass, 10),
        name: 'Stage F Owner',
        role: 'OWNER',
        isActive: true,
        mustChangePassword: false,
      },
    });
    staffUser = await prisma.adminUser.create({
      data: {
        email: `${testPrefix}-staff@test.local`,
        passwordHash: await bcrypt.hash(staffPass, 10),
        name: 'Stage F Staff',
        role: 'STAFF',
        isActive: true,
        mustChangePassword: false,
      },
    });

    const capturedLogSms = createSmsService({
      provider: 'log',
      isProd: false,
      log: silentLogger,
    });
    const notifSvc = createNotificationService({
      prismaClient: prisma,
      sms: capturedLogSms,
      log: silentLogger,
    });
    const adminSvc = createAdminService({
      prismaClient: prisma,
      router: mockRouter,
      log: silentLogger,
    });

    const app = createApp({
      adminService: adminSvc,
      notificationService: notifSvc,
    });

    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    const ownerLoginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ownerUser.email, password: ownerPass }),
    });
    ({ cookieHeader: ownerCookies, csrf: ownerCsrf } = extractCookies(ownerLoginRes));

    const staffLoginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: staffUser.email, password: staffPass }),
    });
    ({ cookieHeader: staffCookies, csrf: staffCsrf } = extractCookies(staffLoginRes));
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    if (createdNotificationIds.length > 0) {
      await prisma.smsNotification.deleteMany({ where: { id: { in: createdNotificationIds } } });
    }
    if (createdSessionIds.length > 0) {
      await prisma.smsNotification.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await prisma.tetherEvent.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await prisma.session.deleteMany({ where: { id: { in: createdSessionIds } } });
    }
    if (createdTransactionIds.length > 0) {
      await prisma.smsNotification.deleteMany({
        where: { transactionId: { in: createdTransactionIds } },
      });
      await prisma.voucher.deleteMany({
        where: { transactionId: { in: createdTransactionIds } },
      });
      await prisma.transaction.deleteMany({ where: { id: { in: createdTransactionIds } } });
    }
    if (customer?.id) {
      await prisma.smsNotification.deleteMany({ where: { phone: customer.phone } });
      await prisma.customer.delete({ where: { id: customer.id } }).catch(() => {});
    }
    const adminIds = [ownerUser?.id, staffUser?.id].filter(Boolean);
    if (adminIds.length > 0) {
      await prisma.adminAuditLog.deleteMany({ where: { adminId: { in: adminIds } } });
      await prisma.adminUser.deleteMany({ where: { id: { in: adminIds } } });
    }
    // Restore original notification settings so dev DB stays clean
    if (savedOriginalSettings) {
      await prisma.notificationSettings.update({
        where: { id: 'default' },
        data: {
          smsEnabled: savedOriginalSettings.smsEnabled,
          defaultLanguage: savedOriginalSettings.defaultLanguage,
          receiptsEnabled: savedOriginalSettings.receiptsEnabled,
          expiryRemindersEnabled: savedOriginalSettings.expiryRemindersEnabled,
          expiryReminderMinutes: savedOriginalSettings.expiryReminderMinutes,
          otpEnabled: savedOriginalSettings.otpEnabled,
          tetherWarningsEnabled: savedOriginalSettings.tetherWarningsEnabled,
          updatedByAdminId: savedOriginalSettings.updatedByAdminId,
        },
      });
    } else {
      await prisma.notificationSettings.deleteMany({ where: { id: 'default' } });
    }
  });

  it('SMS failures NEVER block router provisioning, stores FAILED status, and idempotent receipt sends once in SW', async () => {
    const tx = await prisma.transaction.create({
      data: {
        customerId: customer.id,
        packageId: pkg.id,
        phone: customer.phone,
        macAddress: 'AA:BB:CC:FF:10:01',
        ipAddress: '10.5.50.111',
        amountKes: pkg.priceKes,
        status: 'PAID',
        checkoutRequestId: `ws_CO_${testPrefix}_fail_sms`,
        mpesaReceiptNumber: `STF${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
        paidAt: new Date(),
      },
    });
    createdTransactionIds.push(tx.id);

    // 1. Failing SMS provider must NEVER break authorize-session provisioning!
    const failingNotif = createNotificationService({
      prismaClient: prisma,
      sms: {
        driverName: 'africastalking',
        async sendSms() {
          throw new Error('Africa\'s Talking upstream timeout');
        },
      },
      log: silentLogger,
    });

    const authorizeProc = createAuthorizeSessionProcessor({
      prismaClient: prisma,
      router: mockRouter,
      notifications: failingNotif,
      realtime: { emitSessionActive() {} },
      log: silentLogger,
    });

    const authResult = await authorizeProc({ data: { transactionId: tx.id } });
    expect(authResult.authorized).toBe(true);
    expect(authResult.session.status).toBe('ACTIVE');
    createdSessionIds.push(authResult.session.id);

    // Router access IS granted even though SMS failed!
    expect(mockRouter._inspect().users.has(authResult.session.routerUsername)).toBe(true);

    // Failed receipt delivery is stored in sms_notifications
    const failedRows = await prisma.smsNotification.findMany({
      where: { transactionId: tx.id, category: 'RECEIPT' },
    });
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0].status).toBe('FAILED');
    expect(failedRows[0].errorMessage).toMatch(/timeout/i);

    // 2. Sending receipt in Swahili succeeds and stores SENT; duplicate call is skipped idempotently
    const sentMessages = [];
    const workingNotif = createNotificationService({
      prismaClient: prisma,
      sms: createSmsService({
        provider: 'log',
        isProd: false,
        onSend(m) {
          sentMessages.push(m);
        },
        log: silentLogger,
      }),
      log: silentLogger,
    });

    const fullTx = await prisma.transaction.findUnique({
      where: { id: tx.id },
      include: { package: true },
    });
    const firstSend = await workingNotif.sendPaymentReceipt({
      transaction: fullTx,
      session: authResult.session,
      language: 'SW',
    });
    expect(firstSend.sent).toBe(true);
    expect(sentMessages[0].message).toContain('Malipo ya KES');

    const dupSend = await workingNotif.sendPaymentReceipt({
      transaction: fullTx,
      session: authResult.session,
      language: 'SW',
    });
    expect(dupSend.skipped).toBe(true);
    expect(dupSend.reason).toBe('already_sent');
    expect(sentMessages).toHaveLength(1);
  });

  it('sends 10-minute expiry reminders exactly once for eligible sessions and skips when disabled', async () => {
    const now = new Date();

    // Eligible: 60-min session expiring in 8 minutes
    const eligibleSession = await prisma.session.create({
      data: {
        customerId: customer.id,
        packageId: pkg.id,
        macAddress: 'AA:BB:CC:FF:20:01',
        routerUsername: `wf_${testPrefix}_exp_ok`,
        routerPassword: 'pw',
        routerProfileName: pkg.routerProfileName,
        durationMinutes: 60,
        status: 'ACTIVE',
        startsAt: new Date(now.getTime() - 52 * 60_000),
        expiresAt: new Date(now.getTime() + 8 * 60_000),
      },
    });
    // Not yet due: expiring in 45 minutes
    const farSession = await prisma.session.create({
      data: {
        customerId: customer.id,
        packageId: pkg.id,
        macAddress: 'AA:BB:CC:FF:20:02',
        routerUsername: `wf_${testPrefix}_exp_far`,
        routerPassword: 'pw',
        routerProfileName: pkg.routerProfileName,
        durationMinutes: 60,
        status: 'ACTIVE',
        startsAt: new Date(now.getTime() - 15 * 60_000),
        expiresAt: new Date(now.getTime() + 45 * 60_000),
      },
    });
    // Too short: 5-minute package expiring in 3 minutes (durationMinutes <= 10)
    const shortSession = await prisma.session.create({
      data: {
        customerId: customer.id,
        packageId: pkg.id,
        macAddress: 'AA:BB:CC:FF:20:03',
        routerUsername: `wf_${testPrefix}_exp_short`,
        routerPassword: 'pw',
        routerProfileName: pkg.routerProfileName,
        durationMinutes: 5,
        status: 'ACTIVE',
        startsAt: new Date(now.getTime() - 2 * 60_000),
        expiresAt: new Date(now.getTime() + 3 * 60_000),
      },
    });
    createdSessionIds.push(eligibleSession.id, farSession.id, shortSession.id);

    const sentReminders = [];
    const notifSvc = createNotificationService({
      prismaClient: prisma,
      sms: createSmsService({
        provider: 'log',
        isProd: false,
        onSend(m) {
          sentReminders.push(m);
        },
        log: silentLogger,
      }),
      log: silentLogger,
    });

    const reminderProc = createExpiryReminderProcessor({
      prismaClient: prisma,
      notifications: notifSvc,
      nowFn: () => now,
      log: silentLogger,
    });

    const run1 = await reminderProc();
    expect(run1.skipped).toBe(false);
    expect(run1.sentCount).toBeGreaterThanOrEqual(1);
    expect(sentReminders.some((m) => m.metadata?.sessionId === eligibleSession.id)).toBe(true);
    expect(sentReminders.some((m) => m.metadata?.sessionId === farSession.id)).toBe(false);
    expect(sentReminders.some((m) => m.metadata?.sessionId === shortSession.id)).toBe(false);

    const dbEligible = await prisma.session.findUnique({ where: { id: eligibleSession.id } });
    expect(dbEligible.expiryReminderSentAt).not.toBeNull();

    // Second run must NOT send duplicate reminder
    const beforeCount = sentReminders.length;
    const run2 = await reminderProc();
    expect(sentReminders.length).toBe(beforeCount);
    expect(run2.sentCount).toBe(0);

    // Disable expiryRemindersEnabled in settings -> worker skips immediately
    await prisma.notificationSettings.update({
      where: { id: 'default' },
      data: { expiryRemindersEnabled: false },
    });
    const runDisabled = await reminderProc();
    expect(runDisabled.skipped).toBe(true);
    expect(runDisabled.reason).toBe('disabled');

    // Re-enable for subsequent tests
    await prisma.notificationSettings.update({
      where: { id: 'default' },
      data: { expiryRemindersEnabled: true },
    });
  });

  it('redacts OTP codes in sms_notifications storage and respects tetherWarningsEnabled toggle', async () => {
    const delivered = [];
    const notifSvc = createNotificationService({
      prismaClient: prisma,
      sms: createSmsService({
        provider: 'log',
        isProd: false,
        onSend(m) {
          delivered.push(m);
        },
        log: silentLogger,
      }),
      log: silentLogger,
    });

    // 1. OTP sent with real code to provider, stored with ****** in PostgreSQL
    const otpRes = await notifSvc.sendDeviceSwitchOtp({
      sessionId: null,
      challengeId: crypto.randomUUID(),
      phone: customer.phone,
      otpCode: '591824',
      ttlMinutes: 5,
    });
    expect(otpRes.sent).toBe(true);
    if (otpRes.notificationId) createdNotificationIds.push(otpRes.notificationId);

    expect(delivered[0].message).toContain('591824');
    const storedOtp = await prisma.smsNotification.findUnique({
      where: { id: otpRes.notificationId },
    });
    expect(storedOtp.status).toBe('SENT');
    expect(storedOtp.message).not.toContain('591824');
    expect(storedOtp.message).toContain('******');

    // 2. Tether warning via tether-monitor respects DB tetherWarningsEnabled switch!
    const mac = 'AA:BB:CC:FF:30:01';
    const ip = '10.5.50.131';
    const username = `wf_${testPrefix}_tether`;
    await mockRouter.grantAccess({
      username,
      password: 'pw',
      macAddress: mac,
      ipAddress: ip,
      profileName: pkg.routerProfileName,
      durationMinutes: 60,
    });
    const tetherSess = await prisma.session.create({
      data: {
        customerId: customer.id,
        packageId: pkg.id,
        macAddress: mac,
        ipAddress: ip,
        routerUsername: username,
        routerPassword: 'pw',
        routerProfileName: pkg.routerProfileName,
        durationMinutes: 60,
        status: 'ACTIVE',
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
    });
    createdSessionIds.push(tetherSess.id);

    await prisma.notificationSettings.update({
      where: { id: 'default' },
      data: { tetherWarningsEnabled: true, defaultLanguage: 'SW' },
    });

    const tetherProc = createTetherMonitorProcessor({
      prismaClient: prisma,
      router: mockRouter,
      notifications: notifSvc,
      invalidateCache: async () => {},
      tetherConfig: {
        policy: 'suspend',
        addressListName: 'tether-suspect',
        suspendCooldownSeconds: 45,
        strikesBeforeReview: 5,
        notifySms: false, // DB toggle alone turns it ON!
      },
      log: silentLogger,
    });

    mockRouter._addTetherSuspect(ip, { macAddress: mac });
    const tetherRun = await tetherProc();
    mockRouter._clearTetherSuspects();
    expect(tetherRun.suspendedCount).toBe(1);

    const tetherSmsRows = await prisma.smsNotification.findMany({
      where: { sessionId: tetherSess.id, category: 'TETHER_WARNING' },
    });
    expect(tetherSmsRows).toHaveLength(1);
    expect(tetherSmsRows[0].status).toBe('SENT');
    expect(tetherSmsRows[0].language).toBe('SW');
    expect(tetherSmsRows[0].message).toContain('hotspot');
  });

  it('enforces OWNER-only settings updates, STAFF read + test SMS, delivery logs filtering, and audit trail', async () => {
    // Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/admin/notifications/settings`);
    expect(unauth.status).toBe(401);

    // STAFF can read settings
    const staffGet = await fetch(`${baseUrl}/api/admin/notifications/settings`, {
      headers: { Cookie: staffCookies },
    });
    expect(staffGet.status).toBe(200);
    const staffJson = await staffGet.json();
    expect(staffJson.data.templates).toHaveLength(5);
    expect(staffJson.data.provider.provider).toBe('log');

    // STAFF cannot mutate notification settings -> 403
    const staffPut = await fetch(`${baseUrl}/api/admin/notifications/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: staffCookies,
        'X-CSRF-Token': staffCsrf,
      },
      body: JSON.stringify({ smsEnabled: false }),
    });
    expect(staffPut.status).toBe(403);

    // OWNER updates settings & writes audit log
    const ownerPut = await fetch(`${baseUrl}/api/admin/notifications/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: ownerCookies,
        'X-CSRF-Token': ownerCsrf,
      },
      body: JSON.stringify({
        defaultLanguage: 'SW',
        expiryReminderMinutes: 15,
        receiptsEnabled: true,
        tetherWarningsEnabled: false,
      }),
    });
    expect(ownerPut.status).toBe(200);
    const updatedJson = await ownerPut.json();
    expect(updatedJson.data.settings.defaultLanguage).toBe('SW');
    expect(updatedJson.data.settings.expiryReminderMinutes).toBe(15);

    // Test SMS endpoint sends & logs a TEST notification in Swahili
    const testRes = await fetch(`${baseUrl}/api/admin/notifications/test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: ownerCookies,
        'X-CSRF-Token': ownerCsrf,
      },
      body: JSON.stringify({ phone: customer.phone, language: 'SW' }),
    });
    expect(testRes.status).toBe(200);
    const testJson = await testRes.json();
    expect(testJson.data.sent).toBe(true);
    expect(testJson.data.status).toBe('SENT');
    if (testJson.data.notificationId) createdNotificationIds.push(testJson.data.notificationId);

    // Delivery logs endpoint filters by category=TEST and language=SW
    const logsRes = await fetch(
      `${baseUrl}/api/admin/notifications/logs?category=TEST&language=SW&search=${encodeURIComponent(customer.phone)}`,
      { headers: { Cookie: ownerCookies } },
    );
    expect(logsRes.status).toBe(200);
    const logsJson = await logsRes.json();
    expect(logsJson.data.length).toBeGreaterThanOrEqual(1);
    expect(logsJson.data[0].category).toBe('TEST');
    expect(logsJson.data[0].language).toBe('SW');

    const audits = await prisma.adminAuditLog.findMany({
      where: { adminId: ownerUser.id },
    });
    const actions = audits.map((a) => a.action);
    expect(actions).toContain('NOTIFICATION_SETTINGS_UPDATED');
    expect(actions).toContain('NOTIFICATION_TEST_SMS');
  });
});
