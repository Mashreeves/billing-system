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
const { createAuthorizeSessionProcessor } = await import('../src/jobs/authorize-session.js');
const { parseStkCallback } = await import('../src/lib/normalizers.js');
const {
  calculateCustomHoursPriceKes,
  calculateHourlyPriceKes,
  calculatePackagePriceKes,
  DEFAULT_PRICING_SETTINGS,
} = await import('../src/lib/pricing.js');
const { createAdminService } = await import('../src/services/admin.service.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createPackagesService } = await import('../src/services/packages.service.js');
const { createPricingService } = await import('../src/services/pricing.service.js');
const { createSessionService } = await import('../src/services/session.service.js');

const TEST_JWT_SECRET = 'stage1-pricing-super-secure-jwt-secret-2026-abcdef123';
const TEST_CALLBACK_SECRET = 'stage1-pricing-callback-secret-2026-999999';
const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';
const PKG_1HR_ID = '33333333-3333-4333-8333-333333333333';
const PKG_1DAY_ID = '44444444-4444-4444-8444-444444444444';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function createPricingTestPrisma({ admins, packages }) {
  const state = {
    admins: new Map(admins.map((a) => [a.id, { ...a }])),
    packages: new Map(packages.map((p) => [p.id, { ...p }])),
    pricingSettings: { ...DEFAULT_PRICING_SETTINGS, updatedAt: new Date() },
    priceHistory: [],
    auditLogs: [],
    customers: new Map(),
    transactions: new Map(),
    callbacks: new Map(),
    sessions: new Map(),
  };

  function pick(obj, select) {
    if (!obj || !select) return obj ? { ...obj } : null;
    const out = {};
    for (const [k, v] of Object.entries(select)) {
      if (v === true && k in obj) out[k] = obj[k];
    }
    return out;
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
        const a = state.admins.get(where.id);
        Object.assign(a, data, { updatedAt: new Date() });
        return { ...a };
      },
    },
    pricingSettings: {
      async findUnique({ where }) {
        return where.id === 'default' ? { ...state.pricingSettings } : null;
      },
      async upsert({ update, create }) {
        Object.assign(state.pricingSettings, state.pricingSettings ? update : create, {
          updatedAt: new Date(),
        });
        return { ...state.pricingSettings };
      },
    },
    priceHistory: {
      async create({ data }) {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        state.priceHistory.unshift(row);
        return { ...row };
      },
      async findMany({ skip = 0, take = 30 } = {}) {
        return state.priceHistory.slice(skip, skip + take).map((r) => ({ ...r }));
      },
      async count() {
        return state.priceHistory.length;
      },
    },
    adminAuditLog: {
      async create({ data }) {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        state.auditLogs.unshift(row);
        return { ...row };
      },
    },
    package: {
      async findMany({ where = {}, select } = {}) {
        return [...state.packages.values()]
          .filter((p) => {
            if (where.isActive !== undefined && p.isActive !== where.isActive) return false;
            if (where.code && p.code !== where.code) return false;
            return true;
          })
          .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
          .map((p) => (select ? pick(p, select) : { ...p }));
      },
      async findFirst({ where = {} } = {}) {
        for (const p of state.packages.values()) {
          if (where.id && p.id !== where.id) continue;
          if (where.code && p.code !== where.code) continue;
          if (where.isActive !== undefined && p.isActive !== where.isActive) continue;
          return { ...p };
        }
        return null;
      },
      async findUnique({ where }) {
        if (where.id) return state.packages.get(where.id) ? { ...state.packages.get(where.id) } : null;
        if (where.code) {
          const found = [...state.packages.values()].find((p) => p.code === where.code);
          return found ? { ...found } : null;
        }
        return null;
      },
      async update({ where, data }) {
        const p = state.packages.get(where.id);
        if (!p) throw new Error('Package not found');
        Object.assign(p, data, { updatedAt: new Date() });
        return { ...p };
      },
      async upsert({ where, update, create }) {
        const found = [...state.packages.values()].find((p) => p.code === where.code);
        if (found) {
          Object.assign(found, update, { updatedAt: new Date() });
          return { ...found };
        }
        const created = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...create };
        state.packages.set(created.id, created);
        return { ...created };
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
        const created = { id: crypto.randomUUID(), isBlocked: false, createdAt: new Date(), updatedAt: new Date(), ...create };
        state.customers.set(created.id, created);
        return { ...created };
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
          requestedDurationMinutes: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.transactions.set(created.id, created);
        return { ...created };
      },
      async findFirst({ where = {} }) {
        for (const tx of state.transactions.values()) {
          if (where.macAddress && tx.macAddress !== where.macAddress) continue;
          if (where.packageId && tx.packageId !== where.packageId) continue;
          if (where.status && tx.status !== where.status) continue;
          if (where.createdAt?.gte && new Date(tx.createdAt) < where.createdAt.gte) continue;
          if (where.session === null) {
            const hasSess = [...state.sessions.values()].some((s) => s.transactionId === tx.id);
            if (hasSess) continue;
          }
          return { ...tx, package: state.packages.get(tx.packageId) || null };
        }
        return null;
      },
      async findUnique({ where, include }) {
        const tx = state.transactions.get(where.id);
        if (!tx) return null;
        const out = { ...tx };
        if (include?.package) out.package = state.packages.get(tx.packageId) || null;
        if (include?.session) {
          out.session = [...state.sessions.values()].find((s) => s.transactionId === tx.id) || null;
        }
        return out;
      },
      async update({ where, data }) {
        const tx = state.transactions.get(where.id);
        Object.assign(tx, data, { updatedAt: new Date() });
        return { ...tx };
      },
    },
    paymentCallback: {
      async create({ data }) {
        const cb = { id: crypto.randomUUID(), isDuplicate: false, receivedAt: new Date(), ...data };
        state.callbacks.set(cb.id, cb);
        return { ...cb };
      },
      async update({ where, data }) {
        const cb = state.callbacks.get(where.id);
        if (cb) Object.assign(cb, data);
        return cb;
      },
    },
    session: {
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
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
      async findFirst({ where = {} }) {
        for (const s of state.sessions.values()) {
          if (where.macAddress && s.macAddress !== where.macAddress) continue;
          if (where.status?.in && !where.status.in.includes(s.status)) continue;
          if (where.OR) {
            const ok = where.OR.some((c) => {
              if (c.status && s.status !== c.status) return false;
              if (c.expiresAt?.gt && !(s.expiresAt && new Date(s.expiresAt) > c.expiresAt.gt)) return false;
              if (c.expiresAt === null && s.expiresAt !== null) return false;
              return true;
            });
            if (!ok) continue;
          }
          return { ...s, package: state.packages.get(s.packageId) || null };
        }
        return null;
      },
      async update({ where, data }) {
        const s = state.sessions.get(where.id);
        const next = { ...data };
        if (next.provisionAttempts?.increment) {
          next.provisionAttempts = s.provisionAttempts + next.provisionAttempts.increment;
        }
        Object.assign(s, next, { updatedAt: new Date() });
        return { ...s };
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

describe('Stage 1A & 1B: Portal Speed Toggle, Hourly Pricing, Price History & Custom Hourly Checkout', () => {
  let server;
  let baseUrl;
  let fakePrisma;
  let mockRouter;
  let ownerToken;
  let staffToken;
  let stkCalls;
  let authorizeProcessor;

  beforeAll(async () => {
    stkCalls = [];
    const [ownerHash, staffHash] = await Promise.all([
      bcrypt.hash('OwnerPass#2026!', 6),
      bcrypt.hash('StaffPass#2026!', 6),
    ]);

    fakePrisma = createPricingTestPrisma({
      admins: [
        {
          id: OWNER_ID,
          email: 'owner@wifibilling.local',
          passwordHash: ownerHash,
          name: 'Portal Owner',
          role: 'OWNER',
          isActive: true,
          lastLoginAt: null,
          createdAt: new Date(),
        },
        {
          id: STAFF_ID,
          email: 'staff@wifibilling.local',
          passwordHash: staffHash,
          name: 'Support Staff',
          role: 'STAFF',
          isActive: true,
          lastLoginAt: null,
          createdAt: new Date(),
        },
      ],
      packages: [
        {
          id: PKG_1HR_ID,
          code: '1HR',
          name: '1 Hour Express',
          description: 'Quick browsing',
          priceKes: 10,
          pricingMode: 'FIXED',
          discountPercent: 0,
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
          id: PKG_1DAY_ID,
          code: '1DAY',
          name: '24 Hour Pass',
          description: 'Full day unlimited',
          priceKes: 50,
          pricingMode: 'FIXED',
          discountPercent: 0,
          durationMinutes: 1440,
          dataLimitMb: null,
          downloadSpeedKbps: 10240,
          uploadSpeedKbps: 5120,
          maxDevices: 1,
          routerProfileName: 'pkg-1day-10m',
          isActive: true,
          sortOrder: 2,
        },
      ],
    });

    mockRouter = createMockRouter({ log: silentLogger });
    const pricingService = createPricingService({ prismaClient: fakePrisma, log: silentLogger });
    const packagesService = createPackagesService({ prismaClient: fakePrisma, pricing: pricingService });
    const sessionService = createSessionService({
      prismaClient: fakePrisma,
      router: mockRouter,
      pricing: pricingService,
      realtime: { emitSessionActive() {}, emitSessionExpired() {} },
      log: silentLogger,
    });
    authorizeProcessor = createAuthorizeSessionProcessor({
      prismaClient: fakePrisma,
      router: mockRouter,
      realtime: { emitSessionActive() {} },
      log: silentLogger,
    });

    let seq = 0;
    const fakeMpesa = {
      isConfigured: () => true,
      parseStkCallback,
      async initiateStkPush(args) {
        stkCalls.push(args);
        seq += 1;
        return {
          merchantRequestId: `mr_hr_${seq}`,
          checkoutRequestId: `ws_CO_HR_${seq}`,
          customerMessage: 'Enter M-Pesa PIN',
        };
      },
    };

    const billingService = createBillingService({
      prismaClient: fakePrisma,
      mpesa: fakeMpesa,
      pricing: pricingService,
      queues: {
        async enqueueAuthorizeSession({ transactionId }) {
          await authorizeProcessor({ data: { transactionId } });
        },
      },
      realtime: { emitPaymentUpdated() {}, emitSessionProvisioning() {} },
      log: silentLogger,
    });

    const authConfig = {
      jwtSecret: TEST_JWT_SECRET,
      jwtExpiresIn: '60m',
      sessionTimeoutMinutes: 60,
      cookieSecure: false,
    };

    const adminService = createAdminService({
      prismaClient: fakePrisma,
      mpesa: fakeMpesa,
      billing: billingService,
      sessions: sessionService,
      router: mockRouter,
      authConfig,
      log: silentLogger,
    });

    const app = createApp({
      prismaClient: fakePrisma,
      pricingService,
      packagesService,
      billingService,
      sessionService,
      adminService,
      mpesaService: fakeMpesa,
      mpesaConfig: { callbackSecret: TEST_CALLBACK_SECRET, callbackAllowedIps: [] },
      authConfig,
    });

    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    const [oRes, sRes] = await Promise.all([
      fetch(`${baseUrl}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'owner@wifibilling.local', password: 'OwnerPass#2026!' }),
      }),
      fetch(`${baseUrl}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'staff@wifibilling.local', password: 'StaffPass#2026!' }),
      }),
    ]);
    ownerToken = (await oRes.json()).data.accessToken;
    staffToken = (await sRes.json()).data.accessToken;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('computes hourly pricing accurately across rounding steps (1, 5, 10), discounts, and minimum charge', () => {
    // 24-hour package at 10 KES/hr with 40% discount = 144 raw
    expect(
      calculateHourlyPriceKes({ durationMinutes: 1440, baseHourlyRateKes: 10, discountPercent: 40, roundingStepKes: 1, minimumChargeKes: 5 }),
    ).toBe(144);
    expect(
      calculateHourlyPriceKes({ durationMinutes: 1440, baseHourlyRateKes: 10, discountPercent: 40, roundingStepKes: 5, minimumChargeKes: 5 }),
    ).toBe(145);
    expect(
      calculateHourlyPriceKes({ durationMinutes: 1440, baseHourlyRateKes: 10, discountPercent: 40, roundingStepKes: 10, minimumChargeKes: 5 }),
    ).toBe(140);

    // Minimum charge floor applies when raw rounded falls below minimumChargeKes
    expect(
      calculateHourlyPriceKes({ durationMinutes: 30, baseHourlyRateKes: 10, discountPercent: 50, roundingStepKes: 1, minimumChargeKes: 5 }),
    ).toBe(5);

    // Never returns less than 1 KES even with 99% discount and 10 KES rounding
    expect(
      calculateHourlyPriceKes({ durationMinutes: 15, baseHourlyRateKes: 10, discountPercent: 99, roundingStepKes: 10, minimumChargeKes: 1 }),
    ).toBe(1);

    // FIXED mode ignores base hourly rate
    expect(
      calculatePackagePriceKes(
        { durationMinutes: 1440, pricingMode: 'FIXED', discountPercent: 50, priceKes: 75 },
        { baseHourlyRateKes: 20, roundingStepKes: 5, minimumChargeKes: 10 },
      ),
    ).toBe(75);

    // Custom hours calculation
    expect(
      calculateCustomHoursPriceKes(3, { baseHourlyRateKes: 12, roundingStepKes: 5, minimumChargeKes: 10 }),
    ).toBe(35);
  });

  it('omits speed fields from public portal endpoints by default while keeping them in admin APIs, and respects showSpeedOnPortal toggle', async () => {
    // Seed an active session to also test /api/portal/status & /api/portal/session
    await fakePrisma.session.create({
      data: {
        packageId: PKG_1HR_ID,
        macAddress: 'AA:BB:CC:DD:88:01',
        routerUsername: 'wf_spd_1',
        routerPassword: 'pw',
        routerProfileName: 'pkg-1hr-5m',
        durationMinutes: 60,
        status: 'ACTIVE',
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });

    // Default showSpeedOnPortal=false -> public APIs omit speed fields
    const [pkgRes, cfgRes, stRes, sessRes, adminPkgRes] = await Promise.all([
      fetch(`${baseUrl}/api/packages`),
      fetch(`${baseUrl}/api/portal/config`),
      fetch(`${baseUrl}/api/portal/status?mac=AA:BB:CC:DD:88:01`),
      fetch(`${baseUrl}/api/portal/session?mac=AA:BB:CC:DD:88:01`),
      fetch(`${baseUrl}/api/admin/packages`, { headers: { authorization: `Bearer ${staffToken}` } }),
    ]);

    const pkgBody = await pkgRes.json();
    const cfgBody = await cfgRes.json();
    const stBody = await stRes.json();
    const sessBody = await sessRes.json();
    const adminPkgBody = await adminPkgRes.json();

    expect(cfgBody.data.showSpeedOnPortal).toBe(false);
    expect(pkgBody.data[0].downloadSpeedKbps).toBeUndefined();
    expect(pkgBody.data[0].uploadSpeedKbps).toBeUndefined();
    expect(pkgBody.data[0].durationMinutes).toBe(60);
    expect(pkgBody.data[0].maxDevices).toBe(1);

    expect(stBody.data.session.package.downloadSpeedKbps).toBeUndefined();
    expect(sessBody.data.package.downloadSpeedKbps).toBeUndefined();

    // Admin still sees speed fields
    expect(adminPkgBody.data[0].downloadSpeedKbps).toBe(5120);
    expect(adminPkgBody.data[0].uploadSpeedKbps).toBe(2048);

    // Turn showSpeedOnPortal ON -> public endpoints expose speed fields
    const toggleOnRes = await fetch(`${baseUrl}/api/admin/pricing`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { showSpeedOnPortal: true } }),
    });
    expect(toggleOnRes.status).toBe(200);

    const pkgOnBody = await (await fetch(`${baseUrl}/api/packages`)).json();
    expect(pkgOnBody.data[0].downloadSpeedKbps).toBe(5120);
    expect(pkgOnBody.data[0].uploadSpeedKbps).toBe(2048);

    // Toggle back OFF for subsequent tests
    await fetch(`${baseUrl}/api/admin/pricing`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { showSpeedOnPortal: false } }),
    });
  });

  it('enforces OWNER-only write RBAC on pricing, computes live preview, saves history & audit logs, and validates inputs', async () => {
    // STAFF can read pricing & preview, but cannot save (403)
    const staffGet = await fetch(`${baseUrl}/api/admin/pricing`, {
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(staffGet.status).toBe(200);

    const staffPut = await fetch(`${baseUrl}/api/admin/pricing`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${staffToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { baseHourlyRateKes: 20 } }),
    });
    expect(staffPut.status).toBe(403);

    // Invalid rounding step (3) & invalid hours range rejected (400)
    const badStep = await fetch(`${baseUrl}/api/admin/pricing`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { roundingStepKes: 3 } }),
    });
    expect(badStep.status).toBe(400);

    const badRange = await fetch(`${baseUrl}/api/admin/pricing`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { buyByHourMinHours: 10, buyByHourMaxHours: 5 } }),
    });
    expect(badRange.status).toBe(400);

    // Live preview computes without writing to DB
    const previewRes = await fetch(`${baseUrl}/api/admin/pricing/preview`, {
      method: 'POST',
      headers: { authorization: `Bearer ${staffToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: { baseHourlyRateKes: 10, roundingStepKes: 5, minimumChargeKes: 5 },
        packages: [{ id: PKG_1DAY_ID, pricingMode: 'HOURLY', discountPercent: 40 }],
      }),
    });
    const previewBody = await previewRes.json();
    expect(previewRes.status).toBe(200);
    const dayPreview = previewBody.data.packages.find((p) => p.id === PKG_1DAY_ID);
    expect(dayPreview.currentPriceKes).toBe(50);
    expect(dayPreview.previewPriceKes).toBe(145);
    expect(dayPreview.deltaKes).toBe(95);
    // DB still untouched
    expect(fakePrisma._state.packages.get(PKG_1DAY_ID).priceKes).toBe(50);

    // OWNER saves pricing -> updates package price, writes PriceHistory + AdminAuditLog
    const saveRes = await fetch(`${baseUrl}/api/admin/pricing`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          baseHourlyRateKes: 10,
          roundingStepKes: 5,
          minimumChargeKes: 5,
          buyByHourEnabled: true,
          buyByHourMinHours: 2,
          buyByHourMaxHours: 12,
        },
        packages: [{ id: PKG_1DAY_ID, pricingMode: 'HOURLY', discountPercent: 40 }],
      }),
    });
    const saveBody = await saveRes.json();
    expect(saveRes.status).toBe(200);
    expect(fakePrisma._state.packages.get(PKG_1DAY_ID).priceKes).toBe(145);
    expect(fakePrisma._state.packages.get(PKG_1DAY_ID).pricingMode).toBe('HOURLY');
    expect(saveBody.data.history.length).toBeGreaterThanOrEqual(2);
    expect(saveBody.data.history[0].adminEmail).toBe('owner@wifibilling.local');
    expect(fakePrisma._state.auditLogs.some((a) => a.action === 'PRICING_UPDATED')).toBe(true);
  });

  it('validates custom hourly checkout bounds, computes price server-side, and verifies callback against stored transaction amount after later price changes', async () => {
    // Ensure buyByHourEnabled=true with min=2, max=12, rate=10, step=5 (set above)
    // Out-of-range below min (1) & above max (13) & non-integer (2.5) rejected with 400
    for (const badHours of [1, 13, 2.5]) {
      const r = await fetch(`${baseUrl}/api/payments/hourly-stk-push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hours: badHours, phone: '0712345678', mac: 'AA:BB:CC:DD:77:01', acceptedTerms: true }),
      });
      expect(r.status).toBe(400);
    }

    // Valid 4-hour purchase (server ignores any client-sent "amount": 1 -> computes 4 * 10 = 40 KES)
    const initRes = await fetch(`${baseUrl}/api/payments/hourly-stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hours: 4,
        amount: 1,
        phone: '0712345678',
        mac: 'AA:BB:CC:DD:77:02',
        ipAddress: '10.5.50.72',
        acceptedTerms: true,
      }),
    });
    const initBody = await initRes.json();
    expect(initRes.status).toBe(202);
    expect(initBody.data.amountKes).toBe(40);
    expect(initBody.data.durationMinutes).toBe(240);
    expect(stkCalls.at(-1).amountKes).toBe(40);

    // Internal CUSTOM_HOURLY template never leaks into public /api/packages
    const pubPkgs = await (await fetch(`${baseUrl}/api/packages`)).json();
    expect(pubPkgs.data.some((p) => p.code === 'CUSTOM_HOURLY')).toBe(false);

    // Admin immediately triples baseHourlyRateKes to 30 while transaction is still PENDING
    await fetch(`${baseUrl}/api/admin/pricing`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { baseHourlyRateKes: 30 } }),
    });

    // M-Pesa callback arrives with the original stored amount (40 KES) -> settles PAID & provisions 240 minutes!
    const cbRes = await fetch(`${baseUrl}/api/mpesa/callback/${TEST_CALLBACK_SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            MerchantRequestID: 'mr_hr_1',
            CheckoutRequestID: initBody.data.checkoutRequestId,
            ResultCode: 0,
            ResultDesc: 'Success',
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: 40 },
                { Name: 'MpesaReceiptNumber', Value: 'QGRHOURLY40' },
                { Name: 'PhoneNumber', Value: 254712345678 },
              ],
            },
          },
        },
      }),
    });
    expect(cbRes.status).toBe(200);

    const tx = fakePrisma._state.transactions.get(initBody.data.transactionId);
    expect(tx.status).toBe('PAID');
    expect(tx.amountKes).toBe(40);
    const session = [...fakePrisma._state.sessions.values()].find((s) => s.transactionId === tx.id);
    expect(session.status).toBe('ACTIVE');
    expect(session.durationMinutes).toBe(240);

    // Disabling buyByHourEnabled blocks new hourly checkouts with 403
    await fetch(`${baseUrl}/api/admin/pricing`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { buyByHourEnabled: false } }),
    });
    const disabledRes = await fetch(`${baseUrl}/api/payments/hourly-stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hours: 4, phone: '0712345678', mac: 'AA:BB:CC:DD:77:09', acceptedTerms: true }),
    });
    expect(disabledRes.status).toBe(403);
  });
});
