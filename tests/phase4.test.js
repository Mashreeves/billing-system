import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://billing:test@localhost:5432/wifi_billing_test';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const TEST_JWT_SECRET = 'phase4-super-secure-test-jwt-secret-key-123456';

const { loadConfig } = await import('../src/config/index.js');
const { createAdminService } = await import('../src/services/admin.service.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { createSessionService } = await import('../src/services/session.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { parseStkCallback } = await import('../src/lib/normalizers.js');
const { createApp } = await import('../src/app.js');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/**
 * Full in-memory Prisma double covering all 6 models for Phase 4 admin API tests.
 */
function createFullFakePrisma({ admins = [], packages = [] } = {}) {
  const state = {
    admins: new Map(admins.map((a) => [a.id, { ...a }])),
    packages: new Map(packages.map((p) => [p.id, { ...p }])),
    customers: new Map(),
    transactions: new Map(),
    callbacks: new Map(),
    sessions: new Map(),
  };

  function pickFields(obj, select) {
    if (!obj || !select) return obj ? { ...obj } : null;
    const out = {};
    for (const [key, val] of Object.entries(select)) {
      if (val === true && key in obj) {
        out[key] = obj[key];
      }
    }
    return out;
  }

  function matchesDateFilter(dateVal, filter) {
    if (!filter) return true;
    const d = new Date(dateVal);
    if (filter.gte && d < filter.gte) return false;
    if (filter.lte && d > filter.lte) return false;
    if (filter.gt && !(d > filter.gt)) return false;
    return true;
  }

  function filterTransactions(where = {}) {
    return [...state.transactions.values()].filter((tx) => {
      if (where.status && tx.status !== where.status) return false;
      if (where.phone && tx.phone !== where.phone) return false;
      if (where.macAddress && tx.macAddress !== where.macAddress) return false;
      if (where.mpesaReceiptNumber && tx.mpesaReceiptNumber !== where.mpesaReceiptNumber) return false;
      if (where.createdAt && !matchesDateFilter(tx.createdAt, where.createdAt)) return false;
      return true;
    });
  }

  function filterSessions(where = {}) {
    return [...state.sessions.values()].filter((s) => {
      if (where.status && s.status !== where.status) return false;
      if (where.macAddress && s.macAddress !== where.macAddress) return false;
      if (where.customer?.phone) {
        const cust = state.customers.get(s.customerId);
        if (!cust || cust.phone !== where.customer.phone) return false;
      }
      if (where.OR) {
        const matched = where.OR.some((cond) => {
          if (cond.expiresAt?.gt && !(s.expiresAt && new Date(s.expiresAt) > cond.expiresAt.gt)) {
            return false;
          }
          if (cond.expiresAt === null && s.expiresAt !== null) return false;
          return true;
        });
        if (!matched) return false;
      }
      return true;
    });
  }

  const client = {
    _state: state,
    adminUser: {
      async findUnique({ where, select }) {
        let found = null;
        if (where.id) {
          found = state.admins.get(where.id) || null;
        } else if (where.email) {
          for (const admin of state.admins.values()) {
            if (admin.email === where.email) {
              found = admin;
              break;
            }
          }
        }
        return select ? pickFields(found, select) : found ? { ...found } : null;
      },
      async update({ where, data }) {
        const admin = state.admins.get(where.id);
        if (!admin) throw new Error('Admin not found');
        Object.assign(admin, data, { updatedAt: new Date() });
        return { ...admin };
      },
    },
    package: {
      async findMany() {
        return [...state.packages.values()]
          .sort((a, b) => a.sortOrder - b.sortOrder || a.priceKes - b.priceKes)
          .map((p) => ({ ...p }));
      },
      async findFirst({ where }) {
        for (const pkg of state.packages.values()) {
          if (where.id && pkg.id !== where.id) continue;
          if (where.isActive !== undefined && pkg.isActive !== where.isActive) continue;
          return { ...pkg };
        }
        return null;
      },
      async findUnique({ where }) {
        const pkg = state.packages.get(where.id);
        return pkg ? { ...pkg } : null;
      },
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          description: null,
          dataLimitMb: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.packages.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const pkg = state.packages.get(where.id);
        if (!pkg) throw new Error('Package not found');
        Object.assign(pkg, data, { updatedAt: new Date() });
        return { ...pkg };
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
      async findMany({ where, skip = 0, take = 20 }) {
        const rows = filterTransactions(where).sort((a, b) => b.createdAt - a.createdAt);
        return rows.slice(skip, skip + take).map((tx) => {
          const pkg = state.packages.get(tx.packageId);
          const session = [...state.sessions.values()].find((s) => s.transactionId === tx.id) || null;
          return {
            ...tx,
            package: pkg ? { id: pkg.id, code: pkg.code, name: pkg.name, durationMinutes: pkg.durationMinutes } : null,
            session: session
              ? { id: session.id, status: session.status, startsAt: session.startsAt, expiresAt: session.expiresAt }
              : null,
          };
        });
      },
      async count({ where }) {
        return filterTransactions(where).length;
      },
      async aggregate({ where }) {
        const rows = filterTransactions(where);
        const totalKes = rows.reduce((sum, tx) => sum + tx.amountKes, 0);
        return {
          _sum: { amountKes: rows.length > 0 ? totalKes : null },
          _count: { _all: rows.length },
        };
      },
      async findUnique({ where, include, select }) {
        const tx = state.transactions.get(where.id);
        if (!tx) return null;
        if (select) return pickFields(tx, select);
        const out = { ...tx };
        if (include?.customer) {
          const cust = state.customers.get(tx.customerId);
          out.customer = cust ? pickFields(cust, include.customer.select) : null;
        }
        if (include?.package) {
          const pkg = state.packages.get(tx.packageId);
          out.package = pkg ? pickFields(pkg, include.package.select) : null;
        }
        if (include?.session) {
          const s = [...state.sessions.values()].find((item) => item.transactionId === tx.id) || null;
          out.session = s ? pickFields(s, include.session.select) : null;
        }
        if (include?.callbacks) {
          out.callbacks = [...state.callbacks.values()]
            .filter((cb) => cb.transactionId === tx.id)
            .sort((a, b) => a.receivedAt - b.receivedAt)
            .map((cb) => ({ ...cb }));
        }
        return out;
      },
      async update({ where, data }) {
        const tx = state.transactions.get(where.id);
        if (!tx) throw new Error('Transaction not found');
        Object.assign(tx, data, { updatedAt: new Date() });
        return { ...tx };
      },
    },
    paymentCallback: {
      async update({ where, data }) {
        const cb = state.callbacks.get(where.id);
        if (cb) Object.assign(cb, data);
        return cb;
      },
    },
    session: {
      async findMany({ where, skip = 0, take = 20, select }) {
        const rows = filterSessions(where).sort((a, b) => b.createdAt - a.createdAt);
        return rows.slice(skip, skip + take).map((s) => {
          const out = select ? pickFields(s, select) : { ...s };
          if (select?.customer) {
            const cust = state.customers.get(s.customerId);
            out.customer = cust ? pickFields(cust, select.customer.select) : null;
          }
          if (select?.package) {
            const pkg = state.packages.get(s.packageId);
            out.package = pkg ? pickFields(pkg, select.package.select) : null;
          }
          if (select?.transaction) {
            const tx = state.transactions.get(s.transactionId);
            out.transaction = tx ? pickFields(tx, select.transaction.select) : null;
          }
          return out;
        });
      },
      async count({ where }) {
        return filterSessions(where).length;
      },
      async findUnique({ where, include }) {
        const s = state.sessions.get(where.id);
        if (!s) return null;
        const out = { ...s };
        if (include?.transaction) {
          const tx = state.transactions.get(s.transactionId);
          out.transaction = tx ? pickFields(tx, include.transaction.select) : null;
        }
        return out;
      },
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          routerUserId: null,
          startsAt: null,
          expiresAt: null,
          endedAt: null,
          provisionAttempts: 0,
          provisionError: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.sessions.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const s = state.sessions.get(where.id);
        if (!s) throw new Error('Session not found');
        Object.assign(s, data, { updatedAt: new Date() });
        return { ...s };
      },
    },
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
    async $transaction(fn) {
      return fn(client);
    },
  };

  return client;
}

describe('Phase 4: Admin JWT config validation', () => {
  it('rejects short JWT_SECRET and requires JWT_SECRET in production', () => {
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: 'development',
          DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
          REDIS_URL: 'redis://localhost:6379',
          JWT_SECRET: 'too-short',
        }),
      /at least 32 characters/,
    );

    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
          REDIS_URL: 'redis://localhost:6379',
          MPESA_CONSUMER_KEY: 'k',
          MPESA_CONSUMER_SECRET: 's',
          MPESA_PASSKEY: 'p',
          MPESA_CALLBACK_URL: 'https://api.example.com/cb',
          MPESA_CALLBACK_SECRET: 'sec',
        }),
      /JWT_SECRET/,
    );
  });
});

describe('Phase 4: Admin API (Auth, RBAC, Packages, Transactions, Sessions, Router, Stats)', () => {
  const superAdminId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const viewerId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const pkg1Id = '11111111-1111-4111-8111-111111111111';
  const pkg2Id = '22222222-2222-4222-8222-222222222222';
  const cust1Id = '33333333-3333-4333-8333-333333333333';
  const paidTxId = '44444444-4444-4444-8444-444444444444';
  const pendingTxId = '55555555-5555-4555-8555-555555555555';
  const failedTxId = '66666666-6666-4666-8666-666666666666';
  const activeSessionId = '77777777-7777-4777-8777-777777777777';
  const stuckSessionId = '88888888-8888-4888-8888-888888888888';

  let server;
  let baseUrl;
  let fakePrisma;
  let mockRouter;
  let retriedProvisions;
  let superToken;
  let viewerToken;

  before(async () => {
    const adminHash = await bcrypt.hash('SuperPass123!', 10);
    const viewerHash = await bcrypt.hash('ViewerPass123!', 10);

    fakePrisma = createFullFakePrisma({
      admins: [
        {
          id: superAdminId,
          email: 'admin@wifibilling.local',
          passwordHash: adminHash,
          name: 'Super Admin',
          role: 'SUPER_ADMIN',
          isActive: true,
          lastLoginAt: null,
          createdAt: new Date(),
        },
        {
          id: viewerId,
          email: 'viewer@wifibilling.local',
          passwordHash: viewerHash,
          name: 'Read Only Viewer',
          role: 'VIEWER',
          isActive: true,
          lastLoginAt: null,
          createdAt: new Date(),
        },
      ],
      packages: [
        {
          id: pkg1Id,
          code: '1HR',
          name: '1 Hour Express',
          description: 'Fast 1hr',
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
        {
          id: pkg2Id,
          code: 'OLD_PLAN',
          name: 'Legacy Plan',
          description: 'Deactivated',
          priceKes: 99,
          durationMinutes: 60,
          dataLimitMb: 500,
          downloadSpeedKbps: 2048,
          uploadSpeedKbps: 1024,
          maxDevices: 1,
          routerProfileName: 'pkg-legacy',
          isActive: false,
          sortOrder: 9,
        },
      ],
    });

    // Seed customer, transactions, callbacks, and sessions
    fakePrisma._state.customers.set(cust1Id, {
      id: cust1Id,
      phone: '254712345678',
      lastMacAddress: 'AA:BB:CC:DD:EE:01',
      isBlocked: false,
      createdAt: new Date(),
    });

    fakePrisma._state.transactions.set(paidTxId, {
      id: paidTxId,
      customerId: cust1Id,
      packageId: pkg1Id,
      phone: '254712345678',
      macAddress: 'AA:BB:CC:DD:EE:01',
      ipAddress: '10.5.50.10',
      amountKes: 50,
      status: 'PAID',
      checkoutRequestId: 'ws_CO_PAID_1',
      mpesaReceiptNumber: 'QGRADMIN01',
      resultCode: 0,
      resultDesc: 'Success',
      paidAt: new Date(),
      createdAt: new Date(),
    });

    fakePrisma._state.transactions.set(pendingTxId, {
      id: pendingTxId,
      customerId: cust1Id,
      packageId: pkg1Id,
      phone: '254712345678',
      macAddress: 'AA:BB:CC:DD:EE:02',
      ipAddress: '10.5.50.11',
      amountKes: 10,
      status: 'PENDING',
      checkoutRequestId: 'ws_CO_PENDING_1',
      mpesaReceiptNumber: null,
      resultCode: null,
      resultDesc: null,
      paidAt: null,
      createdAt: new Date(),
    });

    fakePrisma._state.transactions.set(failedTxId, {
      id: failedTxId,
      customerId: cust1Id,
      packageId: pkg1Id,
      phone: '254712345678',
      macAddress: 'AA:BB:CC:DD:EE:03',
      ipAddress: null,
      amountKes: 10,
      status: 'FAILED',
      checkoutRequestId: 'ws_CO_FAILED_1',
      mpesaReceiptNumber: null,
      resultCode: 1032,
      resultDesc: 'Cancelled by user',
      paidAt: null,
      createdAt: new Date(),
    });

    fakePrisma._state.callbacks.set('cb-1', {
      id: 'cb-1',
      transactionId: paidTxId,
      checkoutRequestId: 'ws_CO_PAID_1',
      resultCode: 0,
      rawPayload: { Body: { stkCallback: { ResultCode: 0 } } },
      sourceIp: '196.201.214.200',
      isDuplicate: false,
      receivedAt: new Date(),
    });

    mockRouter = createMockRouter({ log: silentLogger });
    await mockRouter.grantAccess({
      username: 'wf_active_admin',
      password: 'secret-router-password',
      macAddress: 'AA:BB:CC:DD:EE:01',
      ipAddress: '10.5.50.10',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
    });

    fakePrisma._state.sessions.set(activeSessionId, {
      id: activeSessionId,
      transactionId: paidTxId,
      customerId: cust1Id,
      packageId: pkg1Id,
      macAddress: 'AA:BB:CC:DD:EE:01',
      ipAddress: '10.5.50.10',
      routerUsername: 'wf_active_admin',
      routerPassword: 'secret-router-password',
      routerProfileName: 'pkg-1hr-5m',
      routerUserId: '*M101',
      durationMinutes: 60,
      status: 'ACTIVE',
      startsAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
      endedAt: null,
      provisionAttempts: 1,
      provisionError: null,
      createdAt: new Date(),
    });

    const stuckTxId = '99999999-9999-4999-8999-999999999999';
    fakePrisma._state.transactions.set(stuckTxId, {
      id: stuckTxId,
      customerId: cust1Id,
      packageId: pkg1Id,
      phone: '254712345678',
      macAddress: 'AA:BB:CC:DD:EE:09',
      ipAddress: '10.5.50.19',
      amountKes: 25,
      status: 'PAID',
      checkoutRequestId: 'ws_CO_STUCK_1',
      mpesaReceiptNumber: 'QGRSTUCK01',
      resultCode: 0,
      resultDesc: 'Success',
      paidAt: new Date(),
      createdAt: new Date(),
    });

    fakePrisma._state.sessions.set(stuckSessionId, {
      id: stuckSessionId,
      transactionId: stuckTxId,
      customerId: cust1Id,
      packageId: pkg1Id,
      macAddress: 'AA:BB:CC:DD:EE:09',
      ipAddress: '10.5.50.19',
      routerUsername: 'wf_stuck_admin',
      routerPassword: 'secret-stuck-password',
      routerProfileName: 'pkg-1hr-5m',
      routerUserId: null,
      durationMinutes: 60,
      status: 'PROVISIONING',
      startsAt: null,
      expiresAt: null,
      endedAt: null,
      provisionAttempts: 5,
      provisionError: 'MikroTik timeout',
      createdAt: new Date(),
    });

    retriedProvisions = [];
    const fakeQueues = {
      async enqueueAuthorizeSession(payload, opts) {
        retriedProvisions.push({ payload, opts });
      },
      async enqueueProvisionSession(payload, opts) {
        retriedProvisions.push({ payload, opts });
      },
    };

    const noopRealtime = {
      emitPaymentUpdated() {},
      emitSessionProvisioning() {},
      emitSessionActive() {},
      emitSessionFailed() {},
      emitSessionExpired() {},
    };

    const fakeMpesa = {
      parseStkCallback,
      async queryStkStatus({ checkoutRequestId }) {
        if (checkoutRequestId === 'ws_CO_PENDING_1') {
          return { state: 'SETTLED', resultCode: 0, resultDesc: 'Success via admin reconcile' };
        }
        return { state: 'PENDING', resultCode: null, resultDesc: 'Still processing' };
      },
    };

    const billing = createBillingService({
      prismaClient: fakePrisma,
      mpesa: fakeMpesa,
      queues: fakeQueues,
      realtime: noopRealtime,
      mpesaConfig: { stkQueryDelayMs: 45_000, stkPendingTimeoutMs: 180_000 },
      log: silentLogger,
    });

    const sessions = createSessionService({
      prismaClient: fakePrisma,
      router: mockRouter,
      queues: fakeQueues,
      realtime: noopRealtime,
      log: silentLogger,
    });

    const authConfig = { jwtSecret: TEST_JWT_SECRET, jwtExpiresIn: '1h' };
    const adminService = createAdminService({
      prismaClient: fakePrisma,
      mpesa: fakeMpesa,
      billing,
      sessions,
      router: mockRouter,
      queues: fakeQueues,
      authConfig,
      log: silentLogger,
    });

    const app = createApp({
      adminService,
      prismaClient: fakePrisma,
      authConfig,
    });

    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    // Log in both SUPER_ADMIN and VIEWER for subsequent tests
    const superLogin = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@wifibilling.local', password: 'SuperPass123!' }),
    });
    superToken = (await superLogin.json()).data.accessToken;

    const viewerLogin = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'viewer@wifibilling.local', password: 'ViewerPass123!' }),
    });
    viewerToken = (await viewerLogin.json()).data.accessToken;
  });

  after(async () => {
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('rejects bad credentials (401) and unauthenticated admin requests (401)', async () => {
    const badLogin = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@wifibilling.local', password: 'WrongPassword' }),
    });
    assert.equal(badLogin.status, 401);

    const noToken = await fetch(`${baseUrl}/api/admin/auth/me`);
    assert.equal(noToken.status, 401);

    const meRes = await fetch(`${baseUrl}/api/admin/auth/me`, {
      headers: { authorization: `Bearer ${superToken}` },
    });
    const meBody = await meRes.json();
    assert.equal(meRes.status, 200);
    assert.equal(meBody.data.role, 'SUPER_ADMIN');
    assert.equal(meBody.data.passwordHash, undefined);
  });

  it('enforces RBAC: VIEWER can read but gets 403 on write operations', async () => {
    const readRes = await fetch(`${baseUrl}/api/admin/packages`, {
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    const readBody = await readRes.json();
    assert.equal(readRes.status, 200);
    // Admin packages endpoint includes inactive packages AND routerProfileName
    assert.equal(readBody.meta.count, 2);
    assert.equal(readBody.data[0].routerProfileName, 'pkg-1hr-5m');

    const createRes = await fetch(`${baseUrl}/api/admin/packages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${viewerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        code: '1MO',
        name: 'Monthly',
        priceKes: 1000,
        durationMinutes: 43200,
        downloadSpeedKbps: 10240,
        uploadSpeedKbps: 5120,
        routerProfileName: 'pkg-1mo-10m',
      }),
    });
    assert.equal(createRes.status, 403);

    const revokeRes = await fetch(`${baseUrl}/api/admin/sessions/${activeSessionId}/revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    assert.equal(revokeRes.status, 403);
  });

  it('allows SUPER_ADMIN to create and update packages with strict validation', async () => {
    const createRes = await fetch(`${baseUrl}/api/admin/packages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${superToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        code: '1mo',
        name: 'Monthly Unlimited',
        priceKes: 1000,
        durationMinutes: 43200,
        downloadSpeedKbps: 15360,
        uploadSpeedKbps: 5120,
        maxDevices: 3,
        routerProfileName: 'pkg-1mo-15m',
      }),
    });
    const created = await createRes.json();
    assert.equal(createRes.status, 201);
    assert.equal(created.data.code, '1MO');

    const patchRes = await fetch(`${baseUrl}/api/admin/packages/${created.data.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${superToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ priceKes: 1200, isActive: false }),
    });
    const patched = await patchRes.json();
    assert.equal(patchRes.status, 200);
    assert.equal(patched.data.priceKes, 1200);
    assert.equal(patched.data.isActive, false);

    // Empty PATCH rejected
    const emptyPatch = await fetch(`${baseUrl}/api/admin/packages/${created.data.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${superToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(emptyPatch.status, 400);
  });

  it('lists transactions, inspects forensic callback detail without leaking routerPassword, and reconciles PENDING tx', async () => {
    const listRes = await fetch(`${baseUrl}/api/admin/transactions?status=PAID&phone=0712345678`, {
      headers: { authorization: `Bearer ${superToken}` },
    });
    const listBody = await listRes.json();
    assert.equal(listRes.status, 200);
    assert.equal(listBody.meta.total, 2);

    const detailRes = await fetch(`${baseUrl}/api/admin/transactions/${paidTxId}`, {
      headers: { authorization: `Bearer ${superToken}` },
    });
    const detailBody = await detailRes.json();
    assert.equal(detailRes.status, 200);
    assert.equal(detailBody.data.callbacks.length, 1);
    assert.equal(detailBody.data.session.routerUsername, 'wf_active_admin');
    assert.equal(detailBody.data.session.routerPassword, undefined);

    // Manually reconcile stuck PENDING transaction via Daraja query -> creates new Session
    const recRes = await fetch(`${baseUrl}/api/admin/transactions/${pendingTxId}/reconcile`, {
      method: 'POST',
      headers: { authorization: `Bearer ${superToken}` },
    });
    const recBody = await recRes.json();
    assert.equal(recRes.status, 200);
    assert.equal(recBody.data.reconciled, true);
    assert.equal(recBody.data.settlement.outcome, 'paid');

    // Reconciling an already-PAID transaction returns 409 Conflict
    const recAgain = await fetch(`${baseUrl}/api/admin/transactions/${pendingTxId}/reconcile`, {
      method: 'POST',
      headers: { authorization: `Bearer ${superToken}` },
    });
    assert.equal(recAgain.status, 409);
  });

  it('lists sessions, retries stuck PROVISIONING with force=true, and revokes ACTIVE session on router', async () => {
    const sessRes = await fetch(`${baseUrl}/api/admin/sessions?phone=0712345678`, {
      headers: { authorization: `Bearer ${superToken}` },
    });
    const sessBody = await sessRes.json();
    assert.equal(sessRes.status, 200);
    assert.ok(sessBody.data.length >= 2);
    assert.equal(sessBody.data[0].routerPassword, undefined);

    // Retry stuck PROVISIONING session
    const retryRes = await fetch(`${baseUrl}/api/admin/sessions/${stuckSessionId}/retry-provision`, {
      method: 'POST',
      headers: { authorization: `Bearer ${superToken}` },
    });
    const retryBody = await retryRes.json();
    assert.equal(retryRes.status, 202);
    assert.equal(retryBody.data.queued, true);
    const manualJob = retriedProvisions.find((j) => j.payload.sessionId === stuckSessionId);
    assert.equal(manualJob.opts.force, true);

    // Retrying an ACTIVE session returns 409 Conflict
    const retryActive = await fetch(`${baseUrl}/api/admin/sessions/${activeSessionId}/retry-provision`, {
      method: 'POST',
      headers: { authorization: `Bearer ${superToken}` },
    });
    assert.equal(retryActive.status, 409);

    // Revoke ACTIVE session disconnects router immediately and sets status REVOKED
    const revokeRes = await fetch(`${baseUrl}/api/admin/sessions/${activeSessionId}/revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${superToken}` },
    });
    const revokeBody = await revokeRes.json();
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeBody.data.revoked, true);
    assert.equal(revokeBody.data.status, 'REVOKED');
    assert.equal((await mockRouter.listActiveSessions()).length, 0);
  });

  it('returns router status/profiles and accurate revenue & session KPIs', async () => {
    const routerRes = await fetch(`${baseUrl}/api/admin/router/status`, {
      headers: { authorization: `Bearer ${superToken}` },
    });
    const routerBody = await routerRes.json();
    assert.equal(routerRes.status, 200);
    assert.equal(routerBody.data.status.driver, 'mock');
    assert.equal(routerBody.data.profiles.length, 4);

    const statsRes = await fetch(`${baseUrl}/api/admin/stats/summary`, {
      headers: { authorization: `Bearer ${superToken}` },
    });
    const statsBody = await statsRes.json();
    assert.equal(statsRes.status, 200);
    // Paid: 50 (paidTx) + 25 (stuckTx) + 10 (reconciled pendingTx) = 85 KES across 3 paid & 1 failed => 75% conversion
    assert.equal(statsBody.data.revenue.totalKes, 85);
    assert.equal(statsBody.data.transactions.paid, 3);
    assert.equal(statsBody.data.transactions.failed, 1);
    assert.equal(statsBody.data.transactions.conversionRatePercent, 75);
    assert.equal(statsBody.data.sessions.revoked, 1);
  });

  it('immediately invalidates JWT access when an AdminUser is deactivated in DB', async () => {
    fakePrisma._state.admins.get(viewerId).isActive = false;

    const res = await fetch(`${baseUrl}/api/admin/auth/me`, {
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    assert.equal(res.status, 401);
  });
});
