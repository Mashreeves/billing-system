import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://billing:test@localhost:5432/wifi_billing_test';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/config/index.js');
const { createRateLimiter } = await import('../src/middleware/rateLimit.js');
const { createMikrotikRouter } = await import('../src/services/drivers/mikrotik.router.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createSessionService } = await import('../src/services/session.service.js');
const { createSmsService } = await import('../src/services/sms.js');

const PKG_1DEV_ID = '11111111-1111-4111-8111-111111111111';
const PKG_2DEV_ID = '22222222-2222-4222-8222-222222222222';
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function createStageAPrisma(packages) {
  const state = {
    packages: new Map(packages.map((p) => [p.id, { ...p }])),
    customers: new Map(),
    transactions: new Map(),
    sessions: new Map(),
    otps: new Map(),
    audits: [],
  };

  function hydrateSession(s, include) {
    if (!s) return null;
    const out = { ...s };
    if (include?.package) {
      const p = state.packages.get(s.packageId);
      out.package = p ? { ...p } : null;
    }
    if (include?.transaction) {
      const t = s.transactionId ? state.transactions.get(s.transactionId) : null;
      out.transaction = t ? { ...t } : null;
    }
    if (include?.customer) {
      const c = s.customerId ? state.customers.get(s.customerId) : null;
      out.customer = c ? { ...c } : null;
    }
    return out;
  }

  function hydrateTx(tx, include) {
    if (!tx) return null;
    const out = { ...tx };
    if (include?.package) {
      const p = state.packages.get(tx.packageId);
      out.package = p ? { ...p } : null;
    }
    if (include?.session) {
      const s = [...state.sessions.values()].find((item) => item.transactionId === tx.id) || null;
      out.session = s ? { ...s } : null;
    }
    return out;
  }

  return {
    _state: state,
    customer: {
      async create({ data }) {
        const created = { id: crypto.randomUUID(), isBlocked: false, createdAt: new Date(), updatedAt: new Date(), ...data };
        state.customers.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const c = state.customers.get(where.id);
        if (!c) throw new Error('Customer not found');
        Object.assign(c, data, { updatedAt: new Date() });
        return { ...c };
      },
    },
    transaction: {
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          merchantRequestId: null,
          checkoutRequestId: null,
          mpesaReceiptNumber: null,
          resultCode: null,
          resultDesc: null,
          paidAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.transactions.set(created.id, created);
        return { ...created };
      },
      async findUnique({ where, include }) {
        let found = null;
        if (where.id) found = state.transactions.get(where.id) || null;
        else if (where.mpesaReceiptNumber) {
          found = [...state.transactions.values()].find((t) => t.mpesaReceiptNumber === where.mpesaReceiptNumber) || null;
        }
        return hydrateTx(found, include);
      },
      async findFirst({ where, include }) {
        const rows = [...state.transactions.values()]
          .filter((t) => {
            if (where.macAddress && t.macAddress !== where.macAddress) return false;
            if (where.status && t.status !== where.status) return false;
            if (where.createdAt?.gte && new Date(t.createdAt) < where.createdAt.gte) return false;
            if (where.session === null) {
              const hasSession = [...state.sessions.values()].some((s) => s.transactionId === t.id);
              if (hasSession) return false;
            }
            return true;
          })
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        return hydrateTx(rows[0] || null, include);
      },
      async findMany({ where, take = 20, include }) {
        return [...state.transactions.values()]
          .filter((t) => {
            if (where.phone && t.phone !== where.phone) return false;
            if (where.status && t.status !== where.status) return false;
            return true;
          })
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .slice(0, take)
          .map((t) => hydrateTx(t, include));
      },
    },
    session: {
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          transactionId: null,
          voucherId: null,
          customerId: null,
          ipAddress: null,
          routerUserId: null,
          startsAt: null,
          expiresAt: null,
          endedAt: null,
          provisionAttempts: 0,
          provisionError: null,
          switchCount: 0,
          lastSwitchedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.sessions.set(created.id, created);
        return { ...created };
      },
      async findUnique({ where, include }) {
        return hydrateSession(state.sessions.get(where.id) || null, include);
      },
      async findFirst({ where, include }) {
        const rows = [...state.sessions.values()]
          .filter((s) => {
            if (where.macAddress && s.macAddress !== where.macAddress) return false;
            if (where.status?.in && !where.status.in.includes(s.status)) return false;
            if (where.OR) {
              const matched = where.OR.some((c) => {
                if (c.status && s.status !== c.status) return false;
                if (c.expiresAt?.gt && !(s.expiresAt && new Date(s.expiresAt) > c.expiresAt.gt)) return false;
                if (c.expiresAt === null && s.expiresAt !== null) return false;
                return true;
              });
              if (!matched) return false;
            }
            return true;
          })
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        return hydrateSession(rows[0] || null, include);
      },
      async update({ where, data }) {
        const s = state.sessions.get(where.id);
        if (!s) throw new Error('Session not found');
        const next = { ...data };
        if (next.provisionAttempts?.increment) {
          next.provisionAttempts = s.provisionAttempts + next.provisionAttempts.increment;
        }
        Object.assign(s, next, { updatedAt: new Date() });
        return { ...s };
      },
    },
    deviceSwitchOtp: {
      async create({ data }) {
        const created = {
          attempts: 0,
          consumedAt: null,
          createdAt: new Date(),
          ...data,
        };
        state.otps.set(created.id, created);
        return { ...created };
      },
      async findUnique({ where, include }) {
        const otp = state.otps.get(where.id);
        if (!otp) return null;
        const out = { ...otp };
        if (include?.session) {
          const s = state.sessions.get(otp.sessionId);
          out.session = hydrateSession(s, include.session.include || {});
        }
        return out;
      },
      async update({ where, data }) {
        const otp = state.otps.get(where.id);
        if (!otp) throw new Error('OTP not found');
        Object.assign(otp, data);
        return { ...otp };
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const otp of state.otps.values()) {
          if (where.id && otp.id !== where.id) continue;
          if (where.sessionId && otp.sessionId !== where.sessionId) continue;
          if (where.consumedAt === null && otp.consumedAt !== null) continue;
          Object.assign(otp, data);
          count += 1;
        }
        return { count };
      },
    },
    deviceSwitchAudit: {
      async create({ data }) {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        state.audits.push(row);
        return { ...row };
      },
    },
  };
}

describe('Stage A (R1 + R2): Single-Device Binding, Auto-Detection, Recovery, SMS Switch & Policies', () => {
  let server;
  let baseUrl;
  let fakePrisma;
  let mockRouter;
  let sentSms;
  let queuedAuthorize;
  let queuedProvision;

  beforeAll(async () => {
    sentSms = [];
    queuedAuthorize = [];
    queuedProvision = [];

    fakePrisma = createStageAPrisma([
      {
        id: PKG_1DEV_ID,
        code: '1DAY',
        name: '24 Hour Pass',
        priceKes: 50,
        durationMinutes: 1440,
        dataLimitMb: null,
        downloadSpeedKbps: 10240,
        uploadSpeedKbps: 5120,
        maxDevices: 1,
        routerProfileName: 'pkg-1day-10m',
        isActive: true,
      },
      {
        id: PKG_2DEV_ID,
        code: '1WK',
        name: '7 Day Weekly',
        priceKes: 250,
        durationMinutes: 10080,
        dataLimitMb: null,
        downloadSpeedKbps: 10240,
        uploadSpeedKbps: 5120,
        maxDevices: 2,
        routerProfileName: 'pkg-1wk-10m',
        isActive: true,
      },
    ]);

    mockRouter = createMockRouter({ log: silentLogger });
    const sms = createSmsService({
      provider: 'log',
      isProd: false,
      onSend: (msg) => sentSms.push(msg),
      log: silentLogger,
    });

    const queues = {
      async enqueueAuthorizeSession(payload, opts) {
        queuedAuthorize.push({ payload, opts });
      },
      async enqueueProvisionSession(payload, opts) {
        queuedProvision.push({ payload, opts });
      },
    };

    const sessionService = createSessionService({
      prismaClient: fakePrisma,
      router: mockRouter,
      queues,
      realtime: { emitSessionActive() {}, emitSessionExpired() {} },
      sms,
      switchConfig: {
        maxPerSession: 1,
        cooldownSeconds: 300,
        otpTtlSeconds: 300,
        otpMaxAttempts: 3,
      },
      portalConfig: { brandName: 'StageA WiFi' },
      mpesaConfig: { stkPendingTimeoutMs: 300_000 },
      log: silentLogger,
    });

    const app = createApp({
      prismaClient: fakePrisma,
      sessionService,
      portalConfig: {
        brandName: 'StageA WiFi',
        logoPath: '/portal/logo.svg',
        accentColor: '#0f9d58',
        supportPhone: '+254 700 111 222',
      },
      mpesaConfig: {
        stkPendingTimeoutMs: 300_000,
        callbackSecret: 'stage-a-callback-secret-12345678',
        callbackAllowedIps: [],
      },
      recoveryIpRateLimiter: createRateLimiter({ windowMs: 60_000, max: 50 }),
      recoveryMacRateLimiter: createRateLimiter({
        windowMs: 60_000,
        max: 4,
        keyGenerator: (req) => `test-rec-mac:${req.body?.mac || req.body?.macAddress || req.ip}`,
      }),
      deviceSwitchIpRateLimiter: createRateLimiter({ windowMs: 60_000, max: 50 }),
      deviceSwitchTargetRateLimiter: createRateLimiter({ windowMs: 60_000, max: 20 }),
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
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('respects package maxDevices (shared-users=1 default) on both mock and MikroTik router drivers', async () => {
    const mock = createMockRouter({ log: silentLogger });
    const g1 = await mock.grantAccess({
      username: 'wf_one',
      password: 'pw',
      macAddress: 'AA:BB:CC:DD:01:01',
      ipAddress: '10.5.50.10',
      profileName: 'pkg-1day-10m',
      durationMinutes: 1440,
      maxDevices: 1,
    });
    expect(g1.sharedUsers).toBe(1);
    expect(mock._inspect().users.get('wf_one').sharedUsers).toBe(1);
    expect(mock._inspect().users.get('wf_one').macAddress).toBe('AA:BB:CC:DD:01:01');

    const commands = [];
    const mikrotik = createMikrotikRouter({
      routerConfig: {
        host: '192.168.88.1',
        port: 8728,
        user: 'billing-api',
        password: 'pw',
        tls: false,
        timeoutSeconds: 5,
        hotspotServer: 'hotspot1',
      },
      createApiClient: () => ({
        async connect() {},
        async close() {},
        async write(cmd, params = []) {
          commands.push({ cmd, params });
          if (cmd === '/ip/hotspot/user/profile/print') {
            const target = params.find((p) => p.startsWith('?name='))?.slice(6);
            if (target === 'pkg-1day-10m') {
              return [{ '.id': '*P1', name: 'pkg-1day-10m', 'shared-users': '3' }];
            }
            return [];
          }
          if (cmd === '/ip/hotspot/user/profile/add') return [{ ret: '*P_ISO' }];
          if (cmd === '/ip/hotspot/user/add') return [{ ret: '*U1' }];
          return [];
        },
      }),
      log: silentLogger,
    });

    const mtRes = await mikrotik.grantAccess({
      username: 'wf_mt_1dev',
      password: 'pw',
      macAddress: 'AA:BB:CC:DD:01:02',
      profileName: 'pkg-1day-10m',
      durationMinutes: 1440,
      uploadSpeedKbps: 5120,
      downloadSpeedKbps: 10240,
      maxDevices: 1,
    });
    expect(mtRes.sharedUsers).toBe(1);

    // Must NOT mutate shared base profile globally; creates isolated profile with shared-users=1 & rate-limit
    expect(commands.some((c) => c.cmd === '/ip/hotspot/user/profile/set')).toBe(false);
    const profileAdd = commands.find((c) => c.cmd === '/ip/hotspot/user/profile/add');
    expect(profileAdd).toBeDefined();
    expect(profileAdd.params).toContain('=shared-users=1');
    expect(profileAdd.params).toContain('=rate-limit=5120k/10240k');

    const userAdd = commands.find((c) => c.cmd === '/ip/hotspot/user/add');
    expect(userAdd.params).toContain('=mac-address=AA:BB:CC:DD:01:02');
    expect(userAdd.params).toContain(`=profile=${mtRes.profileName}`);
  });

  it('auto-detects all 4 portal states on GET /api/portal/status (NONE, PENDING, PROVISIONING with retry, ACTIVE)', async () => {
    // 1. NONE
    const noneRes = await fetch(`${baseUrl}/api/portal/status?mac=AA:BB:CC:DD:10:01`);
    const noneBody = await noneRes.json();
    expect(noneRes.status).toBe(200);
    expect(noneBody.data.state).toBe('NONE');

    // 2. PENDING transaction -> resume waiting screen
    const cust = await fakePrisma.customer.create({
      data: { phone: '254711000001', lastMacAddress: 'AA:BB:CC:DD:10:02' },
    });
    const pendingTx = await fakePrisma.transaction.create({
      data: {
        customerId: cust.id,
        packageId: PKG_1DEV_ID,
        phone: '254711000001',
        macAddress: 'AA:BB:CC:DD:10:02',
        amountKes: 50,
        status: 'PENDING',
        checkoutRequestId: 'ws_CO_STAGEA_PEND',
      },
    });
    const pendRes = await fetch(`${baseUrl}/api/portal/status?mac=AA:BB:CC:DD:10:02`);
    const pendBody = await pendRes.json();
    expect(pendRes.status).toBe(200);
    expect(pendBody.data.state).toBe('PENDING');
    expect(pendBody.data.transaction.transactionId).toBe(pendingTx.id);

    // 3. PAID transaction with NO session yet -> auto-retry authorize-session & return PROVISIONING
    const paidNoSessTx = await fakePrisma.transaction.create({
      data: {
        customerId: cust.id,
        packageId: PKG_1DEV_ID,
        phone: '254711000001',
        macAddress: 'AA:BB:CC:DD:10:03',
        amountKes: 50,
        status: 'PAID',
        mpesaReceiptNumber: 'QGRNOSESS1',
        paidAt: new Date(),
      },
    });
    const provRes = await fetch(`${baseUrl}/api/portal/status?mac=AA:BB:CC:DD:10:03`);
    const provBody = await provRes.json();
    expect(provRes.status).toBe(200);
    expect(provBody.data.state).toBe('PROVISIONING');
    expect(provBody.data.retryTriggered).toBe(true);
    expect(queuedAuthorize.some((j) => j.payload.transactionId === paidNoSessTx.id && j.opts?.force)).toBe(true);

    // 4. ACTIVE session -> unauthenticated GET omits routerLogin; verified recovery cookie unlocks routerLogin
    const activeTx = await fakePrisma.transaction.create({
      data: {
        customerId: cust.id,
        packageId: PKG_1DEV_ID,
        phone: '254711000001',
        macAddress: 'AA:BB:CC:DD:10:04',
        amountKes: 50,
        status: 'PAID',
        mpesaReceiptNumber: 'QGRACTIVE1',
        paidAt: new Date(),
      },
    });
    await fakePrisma.session.create({
      data: {
        transactionId: activeTx.id,
        customerId: cust.id,
        packageId: PKG_1DEV_ID,
        macAddress: 'AA:BB:CC:DD:10:04',
        routerUsername: 'wf_auto_ok',
        routerPassword: 'secret_auto_pw',
        routerProfileName: 'pkg-1day-10m',
        durationMinutes: 1440,
        status: 'ACTIVE',
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const actRes = await fetch(`${baseUrl}/api/portal/status?mac=AA:BB:CC:DD:10:04`);
    const actBody = await actRes.json();
    expect(actRes.status).toBe(200);
    expect(actBody.data.state).toBe('ACTIVE');
    expect(actBody.data.session.remainingSeconds).toBeGreaterThan(3500);
    expect(actBody.data.session.hasRouterLogin).toBe(true);
    expect(actBody.data.session.routerLogin).toBeUndefined();

    // Recovery verifies ownership and issues HTTP-only wifi_portal_access cookie unlocking routerLogin
    const recAuthRes = await fetch(`${baseUrl}/api/portal/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'QGRACTIVE1', mac: 'AA:BB:CC:DD:10:04' }),
    });
    const portalCookie = (recAuthRes.headers.getSetCookie?.() || [])
      .map((line) => line.split(';')[0])
      .find((part) => part.startsWith('wifi_portal_access='));
    expect(portalCookie).toBeTruthy();

    const actAuthRes = await fetch(`${baseUrl}/api/portal/status?mac=AA:BB:CC:DD:10:04`, {
      headers: { cookie: portalCookie },
    });
    const actAuthBody = await actAuthRes.json();
    expect(actAuthRes.status).toBe(200);
    expect(actAuthBody.data.session.routerLogin).toEqual({
      username: 'wf_auto_ok',
      password: 'secret_auto_pw',
    });
  });

  it('recovers same MAC by phone or receipt, refuses different MAC with 409, and completes SMS OTP device switch with audit & limits', async () => {
    const cust = await fakePrisma.customer.create({
      data: { phone: '254722111222', lastMacAddress: 'AA:BB:CC:DD:20:01' },
    });
    const tx = await fakePrisma.transaction.create({
      data: {
        customerId: cust.id,
        packageId: PKG_1DEV_ID,
        phone: '254722111222',
        macAddress: 'AA:BB:CC:DD:20:01',
        amountKes: 50,
        status: 'PAID',
        mpesaReceiptNumber: 'QGRSWITCH1',
        paidAt: new Date(),
      },
    });
    const expiresAt = new Date(Date.now() + 7_200_000);
    const session = await fakePrisma.session.create({
      data: {
        transactionId: tx.id,
        customerId: cust.id,
        packageId: PKG_1DEV_ID,
        macAddress: 'AA:BB:CC:DD:20:01',
        ipAddress: '10.5.50.21',
        routerUsername: 'wf_switch_u1',
        routerPassword: 'pw_switch_1',
        routerProfileName: 'pkg-1day-10m',
        durationMinutes: 1440,
        status: 'ACTIVE',
        startsAt: new Date(),
        expiresAt,
      },
    });
    await mockRouter.grantAccess({
      username: 'wf_switch_u1',
      password: 'pw_switch_1',
      macAddress: 'AA:BB:CC:DD:20:01',
      ipAddress: '10.5.50.21',
      profileName: 'pkg-1day-10m',
      durationMinutes: 1440,
      maxDevices: 1,
    });

    // 1. Bare phone + same MAC returns CONNECTED status WITHOUT plaintext routerLogin or portal cookie
    const sameRes = await fetch(`${baseUrl}/api/portal/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: '0722111222', mac: 'AA:BB:CC:DD:20:01' }),
    });
    const sameBody = await sameRes.json();
    expect(sameRes.status).toBe(200);
    expect(sameBody.data.outcome).toBe('CONNECTED');
    expect(sameBody.data.hasRouterLogin).toBe(true);
    expect(sameBody.data.verificationRequiredForRouterLogin).toBe(true);
    expect(sameBody.data.routerLogin).toBeUndefined();
    const barePhoneCookie = (sameRes.headers.getSetCookie?.() || []).find((c) =>
      c.startsWith('wifi_portal_access='),
    );
    expect(barePhoneCookie).toBeUndefined();

    // 1b. Verified M-Pesa receipt + same MAC DOES return routerLogin and sets wifi_portal_access cookie
    const receiptSameRes = await fetch(`${baseUrl}/api/portal/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'qgrswitch1', mac: 'AA:BB:CC:DD:20:01' }),
    });
    const receiptSameBody = await receiptSameRes.json();
    expect(receiptSameRes.status).toBe(200);
    expect(receiptSameBody.data.outcome).toBe('CONNECTED');
    expect(receiptSameBody.data.routerLogin.username).toBe('wf_switch_u1');
    const receiptCookie = (receiptSameRes.headers.getSetCookie?.() || []).find((c) =>
      c.startsWith('wifi_portal_access='),
    );
    expect(receiptCookie).toBeTruthy();

    // 2. Different MAC (or randomized phone MAC) is REFUSED with 409 SESSION_BOUND_TO_OTHER_DEVICE
    const otherRes = await fetch(`${baseUrl}/api/portal/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'qgrswitch1', mac: 'AA:BB:CC:DD:20:02' }),
    });
    const otherBody = await otherRes.json();
    expect(otherRes.status).toBe(409);
    expect(otherBody.error.code).toBe('SESSION_BOUND_TO_OTHER_DEVICE');
    expect(otherBody.error.details.sessionId).toBe(session.id);
    expect(otherBody.error.details.maskedPhone).toBe('2547****222');
    expect(otherBody.error.details.maskedBoundMac).toBe('AA:BB:**:**:20:01');
    expect(otherBody.error.details.canSwitchDevice).toBe(true);
    expect(otherBody.error.details.switchesRemaining).toBe(1);
    expect(otherBody.error.details.macRandomizationHint).toBe(true);
    expect(JSON.stringify(otherBody)).not.toContain('pw_switch_1');

    // 3. Wrong phone on switch-device/request -> 403
    const wrongPhoneRes = await fetch(`${baseUrl}/api/sessions/switch-device/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        phone: '0799888777',
        newMacAddress: 'AA:BB:CC:DD:20:02',
      }),
    });
    expect(wrongPhoneRes.status).toBe(403);

    // 4. Valid phone sends SMS OTP; plaintext OTP is NOT returned in API or stored in DB
    const reqOtpRes = await fetch(`${baseUrl}/api/sessions/switch-device/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        phone: '0722111222',
        newMacAddress: 'AA:BB:CC:DD:20:02',
        ipAddress: '10.5.50.22',
      }),
    });
    const reqOtpBody = await reqOtpRes.json();
    expect(reqOtpRes.status).toBe(200);
    const challengeId = reqOtpBody.data.challengeId;
    expect(challengeId).toBeTruthy();

    const smsEntry = sentSms.at(-1);
    expect(smsEntry.to).toBe('254722111222');
    expect(smsEntry.category).toBe('device_switch_otp');
    const otpMatch = smsEntry.message.match(/\b(\d{6})\b/);
    expect(otpMatch).toBeTruthy();
    const otpCode = otpMatch[1];

    expect(JSON.stringify(reqOtpBody)).not.toContain(otpCode);
    const storedOtp = fakePrisma._state.otps.get(challengeId);
    expect(storedOtp.codeHash).not.toBe(otpCode);
    expect(storedOtp.codeHash).toHaveLength(64);

    // 5. Third MAC trying to relay the OTP -> 403
    const relayRes = await fetch(`${baseUrl}/api/sessions/switch-device/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId, code: otpCode, macAddress: 'AA:BB:CC:DD:20:99' }),
    });
    expect(relayRes.status).toBe(403);

    // 6. Wrong OTP -> 400 INVALID_OTP and increments attempts
    const badCodeRes = await fetch(`${baseUrl}/api/sessions/switch-device/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId, code: otpCode === '000000' ? '111111' : '000000', macAddress: 'AA:BB:CC:DD:20:02' }),
    });
    const badCodeBody = await badCodeRes.json();
    expect(badCodeRes.status).toBe(400);
    expect(badCodeBody.error.code).toBe('INVALID_OTP');
    expect(badCodeBody.error.details.attemptsRemaining).toBe(2);

    // 7. Correct OTP moves router MAC binding, updates session, and writes audit log
    const okVerifyRes = await fetch(`${baseUrl}/api/sessions/switch-device/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId,
        code: otpCode,
        macAddress: 'AA:BB:CC:DD:20:02',
        ipAddress: '10.5.50.22',
      }),
    });
    const okVerifyBody = await okVerifyRes.json();
    expect(okVerifyRes.status).toBe(200);
    expect(okVerifyBody.data.macAddress).toBe('AA:BB:CC:DD:20:02');
    expect(okVerifyBody.data.switchCount).toBe(1);
    expect(okVerifyBody.data.routerLogin.username).toBe('wf_switch_u1');
    expect(okVerifyBody.data.loggedInImmediately).toBe(true);

    // Mock router now binds ONLY the new MAC
    const active = await mockRouter.listActiveSessions();
    const entry = active.find((a) => a.user === 'wf_switch_u1');
    expect(entry.macAddress).toBe('AA:BB:CC:DD:20:02');

    // Audit record persisted
    expect(fakePrisma._state.audits.length).toBeGreaterThanOrEqual(1);
    const audit = fakePrisma._state.audits.at(-1);
    expect(audit.sessionId).toBe(session.id);
    expect(audit.fromMacAddress).toBe('AA:BB:CC:DD:20:01');
    expect(audit.toMacAddress).toBe('AA:BB:CC:DD:20:02');
    expect(audit.verificationMethod).toBe('sms_otp');

    // 8. Replaying consumed OTP fails with 409
    const replayRes = await fetch(`${baseUrl}/api/sessions/switch-device/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId, code: otpCode, macAddress: 'AA:BB:CC:DD:20:02' }),
    });
    expect(replayRes.status).toBe(409);

    // 9. Second switch attempt is blocked by default maxPerSession=1
    const secondReqRes = await fetch(`${baseUrl}/api/sessions/switch-device/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        phone: '0722111222',
        newMacAddress: 'AA:BB:CC:DD:20:03',
      }),
    });
    const secondReqBody = await secondReqRes.json();
    expect(secondReqRes.status).toBe(403);
    expect(secondReqBody.error.code).toBe('SWITCH_LIMIT_REACHED');
  });

  it('enforces configurable switch-device cool-down between consecutive switches', async () => {
    const cdPrisma = createStageAPrisma([
      {
        id: PKG_1DEV_ID,
        code: '1DAY',
        name: '24 Hour Pass',
        priceKes: 50,
        durationMinutes: 1440,
        maxDevices: 1,
        routerProfileName: 'pkg-1day-10m',
        isActive: true,
      },
    ]);
    const cust = await cdPrisma.customer.create({ data: { phone: '254733000111' } });
    const tx = await cdPrisma.transaction.create({
      data: {
        customerId: cust.id,
        packageId: PKG_1DEV_ID,
        phone: '254733000111',
        macAddress: 'AA:BB:CC:DD:30:01',
        amountKes: 50,
        status: 'PAID',
        mpesaReceiptNumber: 'QGRCOOLDOWN',
        paidAt: new Date(),
      },
    });
    const sess = await cdPrisma.session.create({
      data: {
        transactionId: tx.id,
        customerId: cust.id,
        packageId: PKG_1DEV_ID,
        macAddress: 'AA:BB:CC:DD:30:02',
        routerUsername: 'wf_cd_1',
        routerPassword: 'pw',
        routerProfileName: 'pkg-1day-10m',
        durationMinutes: 1440,
        status: 'ACTIVE',
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 3_600_000),
        switchCount: 1,
        lastSwitchedAt: new Date(), // just switched -> cool-down active
      },
    });

    const svc = createSessionService({
      prismaClient: cdPrisma,
      router: createMockRouter({ log: silentLogger }),
      sms: createSmsService({ provider: 'log', isProd: false, log: silentLogger }),
      switchConfig: { maxPerSession: 3, cooldownSeconds: 600, otpTtlSeconds: 300, otpMaxAttempts: 5 },
      log: silentLogger,
    });

    await expect(
      svc.requestDeviceSwitch({
        sessionId: sess.id,
        phone: '254733000111',
        newMacAddress: 'AA:BB:CC:DD:30:03',
      }),
    ).rejects.toMatchObject({ statusCode: 429, code: 'SWITCH_COOLDOWN_ACTIVE' });
  });

  it('does not block STK push without a terms checkbox, enforces recovery rate limiting, and renders R1/R2 portal controls without any checkbox', async () => {
    // Paying must never be blocked by a terms checkbox (acceptedTerms is completely removed from validator)
    const { stkPushBodySchema, hourlyStkPushBodySchema } = await import('../src/validators/payments.validator.js');
    const parsedStd = stkPushBodySchema.safeParse({
      packageId: PKG_1DEV_ID,
      phone: '0712345678',
      mac: 'AA:BB:CC:DD:40:01',
    });
    expect(parsedStd.success).toBe(true);
    const parsedEvenFalse = stkPushBodySchema.safeParse({
      packageId: PKG_1DEV_ID,
      phone: '0712345678',
      mac: 'AA:BB:CC:DD:40:01',
      acceptedTerms: false,
    });
    expect(parsedEvenFalse.success).toBe(true);
    expect(parsedEvenFalse.data).not.toHaveProperty('acceptedTerms');

    const parsedHr = hourlyStkPushBodySchema.safeParse({
      hours: 2,
      phone: '0712345678',
      mac: 'AA:BB:CC:DD:40:01',
    });
    expect(parsedHr.success).toBe(true);

    // Rate limit on POST /api/portal/recover (max 4 per MAC in this test suite)
    const mac = 'AA:BB:CC:DD:40:99';
    for (let i = 0; i < 4; i += 1) {
      const r = await fetch(`${baseUrl}/api/portal/recover`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: `NOPE0000${i}`, mac }),
      });
      expect(r.status).toBe(404);
    }
    const throttled = await fetch(`${baseUrl}/api/portal/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'NOPE00009', mac }),
    });
    expect(throttled.status).toBe(429);

    // Portal HTML has NO terms checkbox, includes Terms of use modal, sticky pay bar, quiet recovery/voucher links, switch-device forms, and randomised-MAC guidance
    const htmlRes = await fetch(`${baseUrl}/portal/?mac=AA:BB:CC:DD:40:01`);
    const html = await htmlRes.text();
    expect(htmlRes.status).toBe(200);
    expect(html).not.toContain('terms-checkbox');
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain('id="pay-bar"');
    expect(html).toContain('id="terms-modal"');
    expect(html).toContain('Terms of use');
    expect(html).toMatch(/one device per payment/i);
    expect(html).toContain('id="open-voucher-btn"');
    expect(html).toContain('id="open-recover-btn"');
    expect(html).toContain('id="recover-identifier-input"');
    expect(html).toContain('id="switch-device-box"');
    expect(html).toContain('Randomised MAC');
  });

  it('supports log, africastalking, and webhook SMS drivers and validates SMS config', async () => {
    // Config fails fast when real SMS drivers lack credentials
    expect(() =>
      loadConfig({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        SMS_PROVIDER: 'africastalking',
      }),
    ).toThrow(/AFRICASTALKING_USERNAME/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        SMS_PROVIDER: 'webhook',
      }),
    ).toThrow(/SMS_WEBHOOK_URL/);

    // Log driver redacts in production
    const prodLogSms = createSmsService({ provider: 'log', isProd: true, log: silentLogger });
    const prodRes = await prodLogSms.sendSms({ to: '254712345678', message: 'Code 123456', category: 'device_switch_otp' });
    expect(prodRes.delivered).toBe(false);

    // Africa's Talking driver posts form-encoded body with apiKey header
    const calls = [];
    const atSms = createSmsService({
      provider: 'africastalking',
      smsConfig: {
        africasTalkingUsername: 'sandbox',
        africasTalkingApiKey: 'at-secret-key',
        africasTalkingSandbox: true,
        senderId: 'WIFIHUB',
        httpTimeoutMs: 5000,
      },
      fetchFn: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 201,
          json: async () => ({
            SMSMessageData: { Recipients: [{ statusCode: 101, messageId: 'ATXid_123' }] },
          }),
        };
      },
      log: silentLogger,
    });
    const atRes = await atSms.sendSms({ to: '254712345678', message: 'Code 654321', category: 'device_switch_otp' });
    expect(atRes).toEqual({ delivered: true, provider: 'africastalking', messageId: 'ATXid_123' });
    expect(calls[0].url).toContain('sandbox.africastalking.com');
    expect(calls[0].init.headers.apiKey).toBe('at-secret-key');
    expect(calls[0].init.body).toContain('to=%2B254712345678');

    // Webhook driver posts JSON with Bearer token
    const whSms = createSmsService({
      provider: 'webhook',
      smsConfig: {
        webhookUrl: 'https://sms.example.com/send',
        webhookToken: 'wh-bearer-token',
        senderId: 'WIFIHUB',
        httpTimeoutMs: 5000,
      },
      fetchFn: async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 200,
          json: async () => ({ messageId: 'wh_999' }),
        };
      },
      log: silentLogger,
    });
    const whRes = await whSms.sendSms({ to: '254712345678', message: 'Hi', category: 'device_switch_otp' });
    expect(whRes).toEqual({ delivered: true, provider: 'webhook', messageId: 'wh_999' });
    expect(calls[1].init.headers.Authorization).toBe('Bearer wh-bearer-token');
  });
});
