import crypto from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://billing:test@localhost:5432/wifi_billing_test';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { createAdminService } = await import('../src/services/admin.service.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { parseStkCallback } = await import('../src/lib/normalizers.js');

const TEST_JWT_SECRET = 'ui-suite-super-secure-jwt-secret-key-2026-123456';
const TEST_CALLBACK_SECRET = 'ui-suite-callback-secret-token-2026-999999';
const PKG_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const DEFAULT_ADMIN_ID = '55555555-5555-4555-8555-555555555555';
const VIEWER_ID = '44444444-4444-4444-8444-444444444444';

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function createTestPrisma({ admins, packages }) {
  const state = {
    admins: new Map(admins.map((a) => [a.id, { ...a }])),
    packages: new Map(packages.map((p) => [p.id, { ...p }])),
    customers: new Map(),
    transactions: new Map(),
    callbacks: new Map(),
    sessions: new Map(),
    routers: new Map(),
  };

  function pick(obj, select) {
    if (!obj || !select) return obj ? { ...obj } : null;
    const out = {};
    for (const [k, v] of Object.entries(select)) {
      if (v === true && k in obj) out[k] = obj[k];
    }
    return out;
  }

  function matchesContains(fieldVal, cond) {
    if (!cond || fieldVal === null || fieldVal === undefined) return false;
    return String(fieldVal).toLowerCase().includes(String(cond.contains).toLowerCase());
  }

  function filterTransactions(where = {}) {
    return [...state.transactions.values()].filter((tx) => {
      if (where.status && tx.status !== where.status) return false;
      if (where.phone && tx.phone !== where.phone) return false;
      if (where.macAddress && tx.macAddress !== where.macAddress) return false;
      if (where.mpesaReceiptNumber && tx.mpesaReceiptNumber !== where.mpesaReceiptNumber) return false;
      if (where.createdAt?.gte && new Date(tx.createdAt) < where.createdAt.gte) return false;
      if (where.createdAt?.lte && new Date(tx.createdAt) > where.createdAt.lte) return false;
      if (where.OR) {
        const hit = where.OR.some((clause) => {
          if (clause.phone) return matchesContains(tx.phone, clause.phone);
          if (clause.mpesaReceiptNumber) return matchesContains(tx.mpesaReceiptNumber, clause.mpesaReceiptNumber);
          if (clause.macAddress) return matchesContains(tx.macAddress, clause.macAddress);
          if (clause.checkoutRequestId) return matchesContains(tx.checkoutRequestId, clause.checkoutRequestId);
          return false;
        });
        if (!hit) return false;
      }
      return true;
    });
  }

  const client = {
    _state: state,
    adminUser: {
      async findUnique({ where, select }) {
        let found = null;
        if (where.id) found = state.admins.get(where.id) || null;
        else if (where.email) {
          found = [...state.admins.values()].find((a) => a.email === where.email) || null;
        }
        return select ? pick(found, select) : found ? { ...found } : null;
      },
      async update({ where, data }) {
        const admin = state.admins.get(where.id);
        if (!admin) throw new Error('Admin not found');
        Object.assign(admin, data, { updatedAt: new Date() });
        return { ...admin };
      },
    },
    package: {
      async findFirst({ where }) {
        for (const p of state.packages.values()) {
          if (where.id && p.id !== where.id) continue;
          if (where.isActive !== undefined && p.isActive !== where.isActive) continue;
          return { ...p };
        }
        return null;
      },
      async findMany() {
        return [...state.packages.values()].map((p) => ({ ...p }));
      },
    },
    customer: {
      async upsert({ where, update, create }) {
        for (const c of state.customers.values()) {
          if (c.phone === where.phone) {
            Object.assign(c, update, { updatedAt: new Date() });
            return { ...c };
          }
        }
        const created = {
          id: crypto.randomUUID(),
          isBlocked: false,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...create,
        };
        state.customers.set(created.id, created);
        return { ...created };
      },
    },
    transaction: {
      async findFirst({ where }) {
        for (const tx of state.transactions.values()) {
          if (where.macAddress && tx.macAddress !== where.macAddress) continue;
          if (where.packageId && tx.packageId !== where.packageId) continue;
          if (where.status && tx.status !== where.status) continue;
          if (where.createdAt?.gte && new Date(tx.createdAt) < where.createdAt.gte) continue;
          return { ...tx };
        }
        return null;
      },
      async findUnique({ where, select }) {
        const tx = state.transactions.get(where.id);
        if (!tx) return null;
        return select ? pick(tx, select) : { ...tx };
      },
      async findMany({ where, skip = 0, take = 50 }) {
        const rows = filterTransactions(where).sort((a, b) => b.createdAt - a.createdAt);
        return rows.slice(skip, skip + take).map((tx) => {
          const pkg = state.packages.get(tx.packageId) || null;
          const sess = [...state.sessions.values()].find((s) => s.transactionId === tx.id) || null;
          return {
            ...tx,
            package: pkg ? { id: pkg.id, code: pkg.code, name: pkg.name, durationMinutes: pkg.durationMinutes } : null,
            session: sess ? { id: sess.id, status: sess.status, startsAt: sess.startsAt, expiresAt: sess.expiresAt } : null,
          };
        });
      },
      async count({ where }) {
        return filterTransactions(where).length;
      },
      async aggregate({ where }) {
        const rows = filterTransactions(where);
        const sum = rows.reduce((acc, tx) => acc + tx.amountKes, 0);
        return { _sum: { amountKes: rows.length ? sum : null }, _count: { _all: rows.length } };
      },
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          merchantRequestId: null,
          checkoutRequestId: null,
          mpesaReceiptNumber: null,
          resultCode: null,
          resultDesc: null,
          paidAt: null,
          createdAt: data.createdAt || new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.transactions.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const tx = state.transactions.get(where.id);
        if (!tx) throw new Error('Transaction not found');
        Object.assign(tx, data, { updatedAt: new Date() });
        return { ...tx };
      },
    },
    paymentCallback: {
      async create({ data }) {
        const created = { id: crypto.randomUUID(), isDuplicate: false, receivedAt: new Date(), ...data };
        state.callbacks.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const cb = state.callbacks.get(where.id);
        if (cb) Object.assign(cb, data);
        return cb;
      },
    },
    session: {
      async findFirst({ where }) {
        for (const s of state.sessions.values()) {
          if (where.macAddress && s.macAddress !== where.macAddress) continue;
          if (where.OR) {
            const matched = where.OR.some((c) => {
              if (c.status && s.status !== c.status) return false;
              if (c.expiresAt?.gt && !(s.expiresAt && s.expiresAt > c.expiresAt.gt)) return false;
              if (c.expiresAt === null && s.expiresAt !== null) return false;
              return true;
            });
            if (!matched) continue;
          }
          return { ...s };
        }
        return null;
      },
      async count({ where = {} }) {
        return [...state.sessions.values()].filter((s) => {
          if (where.status && s.status !== where.status) return false;
          return true;
        }).length;
      },
    },
    router: {
      async findFirst({ where = {} }) {
        for (const r of state.routers.values()) {
          if (where.driver && r.driver !== where.driver) continue;
          return { ...r };
        }
        return null;
      },
      async findUnique({ where }) {
        if (where.id) return state.routers.get(where.id) ? { ...state.routers.get(where.id) } : null;
        if (where.name) {
          const found = [...state.routers.values()].find((r) => r.name === where.name);
          return found ? { ...found } : null;
        }
        return null;
      },
      async findMany() {
        return [...state.routers.values()]
          .sort((a, b) => a.createdAt - b.createdAt)
          .map((r) => ({ ...r }));
      },
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          username: null,
          password: null,
          useTls: false,
          hotspotServer: 'all',
          location: null,
          isActive: true,
          lastStatus: null,
          lastLatencyMs: null,
          lastCheckedAt: null,
          lastError: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.routers.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const r = state.routers.get(where.id);
        if (!r) throw new Error('Router not found');
        Object.assign(r, data, { updatedAt: new Date() });
        return { ...r };
      },
    },
    async $transaction(fn) {
      const txProxy = {
        ...client,
        async $queryRaw(_strings, checkoutRequestId) {
          for (const tx of state.transactions.values()) {
            if (tx.checkoutRequestId === checkoutRequestId) {
              return [
                {
                  id: tx.id,
                  status: tx.status,
                  amount_kes: tx.amountKes,
                  phone: tx.phone,
                  package_id: tx.packageId,
                  customer_id: tx.customerId,
                  mac_address: tx.macAddress,
                  ip_address: tx.ipAddress,
                  mpesa_receipt_number: tx.mpesaReceiptNumber,
                },
              ];
            }
          }
          return [];
        },
      };
      return fn(txProxy);
    },
  };

  return client;
}

describe('WiFi Hub Portal, Admin Dashboard, Routers & Dev Simulator API', () => {
  let server;
  let baseUrl;
  let prodServer;
  let prodBaseUrl;
  let fakePrisma;
  let enqueuedJobs;
  let adminToken;
  let defaultAdminToken;
  let viewerToken;

  beforeAll(async () => {
    const rotatedHash = await bcrypt.hash('OwnerRotated#2026!', 6);
    const defaultHash = await bcrypt.hash('ChangeMe123!', 6);
    const viewerHash = await bcrypt.hash('ViewerPass1234!', 6);

    fakePrisma = createTestPrisma({
      admins: [
        {
          id: ADMIN_ID,
          email: 'admin@wifibilling.local',
          passwordHash: rotatedHash,
          name: 'System Administrator',
          role: 'OWNER',
          isActive: true,
          lastLoginAt: null,
          createdAt: new Date(),
        },
        {
          id: DEFAULT_ADMIN_ID,
          email: 'seed-admin@wifibilling.local',
          passwordHash: defaultHash,
          name: 'Default Seed Admin',
          role: 'SUPER_ADMIN',
          isActive: true,
          lastLoginAt: null,
          createdAt: new Date(),
        },
        {
          id: VIEWER_ID,
          email: 'viewer@wifibilling.local',
          passwordHash: viewerHash,
          name: 'Audit Viewer',
          role: 'VIEWER',
          isActive: true,
          lastLoginAt: null,
          createdAt: new Date(),
        },
      ],
      packages: [
        {
          id: PKG_ID,
          code: '1HR',
          name: '1 Hour Express',
          description: 'Fast browsing',
          priceKes: 10,
          durationMinutes: 60,
          dataLimitMb: null,
          downloadSpeedKbps: 5120,
          uploadSpeedKbps: 2048,
          maxDevices: 1,
          routerProfileName: 'pkg-1hr-5m',
          isActive: true,
          sortOrder: 1,
        },
      ],
    });

    // Seed transactions across multiple days (including formula-like desc for CSV safety test)
    const now = Date.now();
    const cust = await fakePrisma.customer.upsert({
      where: { phone: '254712345678' },
      update: {},
      create: { phone: '254712345678', lastMacAddress: 'AA:BB:CC:DD:EE:11' },
    });
    await fakePrisma.transaction.create({
      data: {
        customerId: cust.id,
        packageId: PKG_ID,
        phone: '254712345678',
        macAddress: 'AA:BB:CC:DD:EE:11',
        amountKes: 50,
        status: 'PAID',
        mpesaReceiptNumber: 'RCPT100AAA',
        resultDesc: '=CMD|calc!A0',
        paidAt: new Date(now - 2 * 60 * 60 * 1000),
        createdAt: new Date(now - 2 * 60 * 60 * 1000),
      },
    });
    await fakePrisma.transaction.create({
      data: {
        customerId: cust.id,
        packageId: PKG_ID,
        phone: '254712345678',
        macAddress: 'AA:BB:CC:DD:EE:11',
        amountKes: 25,
        status: 'PAID',
        mpesaReceiptNumber: 'RCPT200BBB',
        paidAt: new Date(now - 2 * 24 * 60 * 60 * 1000),
        createdAt: new Date(now - 2 * 24 * 60 * 60 * 1000),
      },
    });

    enqueuedJobs = [];
    const mockRouter = createMockRouter({ log: silentLogger });
    const fakeMpesa = {
      isConfigured: () => false,
      parseStkCallback,
    };

    const billingService = createBillingService({
      prismaClient: fakePrisma,
      mpesa: fakeMpesa,
      queues: {
        async enqueueAuthorizeSession(payload) {
          enqueuedJobs.push(payload);
        },
      },
      realtime: {
        emitPaymentUpdated() {},
        emitSessionProvisioning() {},
      },
      log: silentLogger,
    });

    const authConfig = { jwtSecret: TEST_JWT_SECRET, jwtExpiresIn: '2h' };
    const mpesaConfig = { callbackSecret: TEST_CALLBACK_SECRET, callbackAllowedIps: [] };

    const adminService = createAdminService({
      prismaClient: fakePrisma,
      mpesa: fakeMpesa,
      billing: billingService,
      router: mockRouter,
      authConfig,
      probeMikrotik: async (cfg) => {
        if (cfg.host === '192.168.88.1') {
          return { connected: true, identity: 'HQ-MikroTik', latencyMs: 12, activeUsersCount: 2, profilesCount: 4 };
        }
        throw new Error('Connection timed out');
      },
      log: silentLogger,
    });

    const devApp = createApp({
      prismaClient: fakePrisma,
      billingService,
      adminService,
      mpesaService: fakeMpesa,
      mpesaConfig,
      authConfig,
      appConfig: { nodeEnv: 'development', routerDriver: 'mock' },
    });

    server = http.createServer(devApp);
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    const prodApp = createApp({
      prismaClient: fakePrisma,
      billingService,
      adminService,
      mpesaService: fakeMpesa,
      mpesaConfig,
      authConfig,
      appConfig: { nodeEnv: 'production', routerDriver: 'mock' },
    });

    prodServer = http.createServer(prodApp);
    await new Promise((resolve) => {
      prodServer.listen(0, '127.0.0.1', () => {
        prodBaseUrl = `http://127.0.0.1:${prodServer.address().port}`;
        resolve();
      });
    });

    // Authenticate admin, default-password admin & viewer for protected endpoint tests
    const loginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@wifibilling.local', password: 'OwnerRotated#2026!' }),
    });
    const loginBody = await loginRes.json();
    adminToken = loginBody.data.accessToken;

    const defaultLoginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'seed-admin@wifibilling.local', password: 'ChangeMe123!' }),
    });
    defaultAdminToken = (await defaultLoginRes.json()).data.accessToken;

    const viewerLogin = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'viewer@wifibilling.local', password: 'ViewerPass1234!' }),
    });
    viewerToken = (await viewerLogin.json()).data.accessToken;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(() => resolve()));
    await new Promise((resolve) => prodServer.close(() => resolve()));
  });

  it('serves portal and admin assets with strict CSP and no inline scripts or styles', async () => {
    const [portalCssRes, portalJsRes, portalRes, adminRes] = await Promise.all([
      fetch(`${baseUrl}/portal/portal.css`),
      fetch(`${baseUrl}/portal/portal.js`),
      fetch(`${baseUrl}/portal/`),
      fetch(`${baseUrl}/admin/`),
    ]);

    expect(portalCssRes.status).toBe(200);
    expect(portalJsRes.status).toBe(200);
    expect(portalRes.status).toBe(200);
    expect(adminRes.status).toBe(200);

    const portalHtml = await portalRes.text();
    const adminHtml = await adminRes.text();
    expect(portalHtml).toContain('href="/portal/portal.css"');
    expect(adminHtml).toMatch(/src="\/admin\/assets\/[^"]+\.js"/);
    expect(adminHtml).toMatch(/href="\/admin\/assets\/[^"]+\.css"/);

    for (const res of [portalRes, adminRes]) {
      const csp = res.headers.get('content-security-policy') || '';
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).not.toContain('unsafe-inline');
    }
  });

  it('does not mount removed /api/dev simulator routes in any environment', async () => {
    const devRes = await fetch(`${baseUrl}/api/dev/payments/initiate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ packageId: PKG_ID, phone: '0712345678', mac: '02:11:22:33:44:55' }),
    });
    expect(devRes.status).toBe(404);

    const prodRes = await fetch(`${prodBaseUrl}/api/dev/payments/initiate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ packageId: PKG_ID, phone: '0712345678', mac: '02:11:22:33:44:55' }),
    });
    expect(prodRes.status).toBe(404);
  });

  it('returns today KPIs and 7-day revenue buckets in GET /api/admin/stats/summary', async () => {
    const res = await fetch(`${baseUrl}/api/admin/stats/summary`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.today).toBeDefined();
    expect(body.data.today.revenueKes).toBeGreaterThanOrEqual(50);
    expect(body.data.today.successfulPayments).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(body.data.last7Days)).toBe(true);
    expect(body.data.last7Days).toHaveLength(7);
    const weekTotal = body.data.last7Days.reduce((sum, d) => sum + d.revenueKes, 0);
    expect(weekTotal).toBeGreaterThanOrEqual(75);
  });

  it('supports transaction partial search and formula-safe CSV export', async () => {
    const searchRes = await fetch(`${baseUrl}/api/admin/transactions?search=rcpt100`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const searchBody = await searchRes.json();
    expect(searchRes.status).toBe(200);
    expect(searchBody.data.length).toBe(1);
    expect(searchBody.data[0].mpesaReceiptNumber).toBe('RCPT100AAA');

    const unauthExport = await fetch(`${baseUrl}/api/admin/transactions/export`);
    expect(unauthExport.status).toBe(401);

    const exportRes = await fetch(`${baseUrl}/api/admin/transactions/export?status=PAID`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const csv = await exportRes.text();
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get('content-type')).toContain('text/csv');
    expect(csv).toContain('Time (ISO),Phone,MAC Address');
    expect(csv).toContain('RCPT100AAA');
    // Formula-injection prefix neutralized with leading single quote
    expect(csv).toContain("'=CMD|calc!A0");
  });

  it('manages routers CRUD, shows mock router ONLINE, masks passwords, and tests connections', async () => {
    const listRes = await fetch(`${baseUrl}/api/admin/routers`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const listBody = await listRes.json();
    expect(listRes.status).toBe(200);
    expect(listBody.data.length).toBeGreaterThanOrEqual(1);
    const mockEntry = listBody.data.find((r) => r.driver === 'mock');
    expect(mockEntry.status).toBe('ONLINE');

    // Viewer cannot create routers
    const forbiddenRes = await fetch(`${baseUrl}/api/admin/routers`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${viewerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Viewer Test', driver: 'mikrotik', host: '192.168.88.1', port: 8728 }),
    });
    expect(forbiddenRes.status).toBe(403);

    // Create MikroTik router with password (never returned in response)
    const createRes = await fetch(`${baseUrl}/api/admin/routers`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Lobby MikroTik',
        driver: 'mikrotik',
        host: '192.168.88.1',
        port: 8728,
        username: 'billing-api',
        password: 'super-secret-router-pass',
        location: 'Main Lobby',
      }),
    });
    const created = await createRes.json();
    expect(createRes.status).toBe(201);
    expect(created.data.hasPassword).toBe(true);
    expect(created.data.password).toBeUndefined();

    // Test connection on reachable router -> ONLINE
    const testOkRes = await fetch(`${baseUrl}/api/admin/routers/${created.data.id}/test`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const testOk = await testOkRes.json();
    expect(testOkRes.status).toBe(200);
    expect(testOk.data.test.connected).toBe(true);
    expect(testOk.data.test.status).toBe('ONLINE');

    // Edit host to unreachable IP and test connection -> OFFLINE cleanly (200, no 500)
    const patchRes = await fetch(`${baseUrl}/api/admin/routers/${created.data.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ host: '192.168.88.99' }),
    });
    expect(patchRes.status).toBe(200);

    const testFailRes = await fetch(`${baseUrl}/api/admin/routers/${created.data.id}/test`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const testFail = await testFailRes.json();
    expect(testFailRes.status).toBe(200);
    expect(testFail.data.test.connected).toBe(false);
    expect(testFail.data.test.status).toBe('OFFLINE');
    expect(testFail.data.test.error).toContain('timed out');
  });

  it('flags default seed password and validates POST /api/admin/auth/change-password', async () => {
    const meBeforeRes = await fetch(`${baseUrl}/api/admin/auth/me`, {
      headers: { authorization: `Bearer ${defaultAdminToken}` },
    });
    const meBefore = await meBeforeRes.json();
    expect(meBeforeRes.status).toBe(200);
    expect(meBefore.data.usingDefaultPassword).toBe(true);
    expect(meBefore.data.mustChangePassword).toBe(true);
    expect(meBefore.data.passwordHash).toBeUndefined();

    // Short password rejected
    const shortRes = await fetch(`${baseUrl}/api/admin/auth/change-password`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${defaultAdminToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ currentPassword: 'ChangeMe123!', newPassword: 'short' }),
    });
    expect(shortRes.status).toBe(400);

    // Wrong current password rejected
    const wrongCurRes = await fetch(`${baseUrl}/api/admin/auth/change-password`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${defaultAdminToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ currentPassword: 'WrongPassword!', newPassword: 'StrongNewPassword2026!' }),
    });
    expect(wrongCurRes.status).toBe(401);

    // Valid password change clears usingDefaultPassword flag
    const changeRes = await fetch(`${baseUrl}/api/admin/auth/change-password`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${defaultAdminToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        currentPassword: 'ChangeMe123!',
        newPassword: 'StrongNewPassword2026!',
      }),
    });
    const changeBody = await changeRes.json();
    expect(changeRes.status).toBe(200);
    expect(changeBody.data.changed).toBe(true);
    expect(changeBody.data.usingDefaultPassword).toBe(false);

    const meAfterRes = await fetch(`${baseUrl}/api/admin/auth/me`, {
      headers: { authorization: `Bearer ${defaultAdminToken}` },
    });
    const meAfter = await meAfterRes.json();
    expect(meAfter.data.usingDefaultPassword).toBe(false);
    expect(meAfter.data.mustChangePassword).toBe(false);
  });
});
