import crypto from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import { io as ioClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://billing:test@localhost:5432/wifi_billing_test';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { createRouterSyncProcessor } = await import('../src/jobs/workers/router-sync.worker.js');
const { decryptSecret, encryptSecret, isEncryptedSecret } = await import('../src/lib/crypto.js');
const { createAdminService } = await import('../src/services/admin.service.js');
const { createDashboardService } = await import('../src/services/dashboard.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createSessionService } = await import('../src/services/session.service.js');
const { createRealtimeEmitter, initSocketServer } = await import('../src/sockets/index.js');

const TEST_JWT_SECRET = 'stageC-super-secure-jwt-secret-key-2026-abcdef012345';
const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';
const PKG_1HR_ID = '33333333-3333-4333-8333-333333333333';
const PKG_1DAY_ID = '44444444-4444-4444-8444-444444444444';
const ROUTER_MOCK_ID = '55555555-5555-4555-8555-555555555555';
const ROUTER_OFFLINE_ID = '66666666-6666-4666-8666-666666666666';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function matchText(val, cond) {
  if (val === null || val === undefined) return false;
  if (typeof cond === 'string') return val === cond;
  if (cond?.contains) {
    return String(val).toLowerCase().includes(String(cond.contains).toLowerCase());
  }
  return true;
}

function matchDate(val, cond) {
  if (!cond) return true;
  if (val === null || val === undefined) return false;
  const t = new Date(val).getTime();
  if (cond.gte && t < new Date(cond.gte).getTime()) return false;
  if (cond.gt && t <= new Date(cond.gt).getTime()) return false;
  if (cond.lte && t > new Date(cond.lte).getTime()) return false;
  if (cond.lt && t >= new Date(cond.lt).getTime()) return false;
  return true;
}

function createStageCTestPrisma({ admins, packages, routers }) {
  const state = {
    admins: new Map(admins.map((a) => [a.id, { ...a }])),
    packages: new Map(packages.map((p) => [p.id, { ...p }])),
    routers: new Map(routers.map((r) => [r.id, { ...r }])),
    customers: new Map(),
    transactions: new Map(),
    sessions: new Map(),
    vouchers: new Map(),
    auditLogs: [],
    deviceSwitches: [],
    callbacks: [],
  };

  function hydrateSession(s) {
    if (!s) return null;
    return {
      ...s,
      customer: s.customerId ? state.customers.get(s.customerId) || null : null,
      package: s.packageId ? state.packages.get(s.packageId) || null : null,
      router: s.routerId ? state.routers.get(s.routerId) || null : null,
      transaction: s.transactionId ? state.transactions.get(s.transactionId) || null : null,
    };
  }

  function hydrateTx(tx) {
    if (!tx) return null;
    const sess = [...state.sessions.values()].find((s) => s.transactionId === tx.id) || null;
    return {
      ...tx,
      customer: tx.customerId ? state.customers.get(tx.customerId) || null : null,
      package: tx.packageId ? state.packages.get(tx.packageId) || null : null,
      router: tx.routerId ? state.routers.get(tx.routerId) || null : null,
      session: sess ? { ...sess } : null,
      callbacks: state.callbacks.filter((cb) => cb.transactionId === tx.id),
    };
  }

  function matchSessionWhere(s, where = {}) {
    if (!where) return true;
    const full = hydrateSession(s);
    if (where.id && full.id !== where.id) return false;
    if (where.status && (typeof where.status === 'string' ? full.status !== where.status : where.status.in && !where.status.in.includes(full.status))) {
      return false;
    }
    if (where.isOnline !== undefined && Boolean(full.isOnline) !== where.isOnline) return false;
    if (where.routerId && full.routerId !== where.routerId) return false;
    if (where.macAddress && !matchText(full.macAddress, where.macAddress)) return false;
    if (where.ipAddress && !matchText(full.ipAddress, where.ipAddress)) return false;
    if (where.routerUsername && !matchText(full.routerUsername, where.routerUsername)) return false;
    if (where.lastSeenAt && !matchDate(full.lastSeenAt, where.lastSeenAt)) return false;
    if (where.createdAt && !matchDate(full.createdAt, where.createdAt)) return false;
    if (where.expiresAt === null && full.expiresAt !== null) return false;
    if (where.expiresAt && typeof where.expiresAt === 'object' && !matchDate(full.expiresAt, where.expiresAt)) {
      return false;
    }
    if (where.customer?.phone && !matchText(full.customer?.phone, where.customer.phone)) return false;
    if (where.transaction?.mpesaReceiptNumber && !matchText(full.transaction?.mpesaReceiptNumber, where.transaction.mpesaReceiptNumber)) {
      return false;
    }
    if (where.OR && !where.OR.some((sub) => matchSessionWhere(s, sub))) return false;
    if (where.AND && !where.AND.every((sub) => matchSessionWhere(s, sub))) return false;
    return true;
  }

  function matchTxWhere(tx, where = {}) {
    if (!where) return true;
    const full = hydrateTx(tx);
    if (where.status && full.status !== where.status) return false;
    if (where.packageId && full.packageId !== where.packageId) return false;
    if (where.routerId && full.routerId !== where.routerId) return false;
    if (where.phone && !matchText(full.phone, where.phone)) return false;
    if (where.macAddress && !matchText(full.macAddress, where.macAddress)) return false;
    if (where.mpesaReceiptNumber && !matchText(full.mpesaReceiptNumber, where.mpesaReceiptNumber)) return false;
    if (where.id && !matchText(full.id, where.id)) return false;
    if (where.checkoutRequestId && !matchText(full.checkoutRequestId, where.checkoutRequestId)) return false;
    if (where.createdAt && !matchDate(full.createdAt, where.createdAt)) return false;
    if (where.session === null && full.session !== null) return false;
    if (where.session && typeof where.session === 'object') {
      if (!full.session || (where.session.status && full.session.status !== where.session.status)) return false;
    }
    if (where.OR && !where.OR.some((sub) => matchTxWhere(tx, sub))) return false;
    return true;
  }

  function matchCustomerWhere(c, where = {}) {
    if (!where) return true;
    const txs = [...state.transactions.values()].filter((t) => t.customerId === c.id);
    const sess = [...state.sessions.values()].filter((s) => s.customerId === c.id);
    if (where.phone && !matchText(c.phone, where.phone)) return false;
    if (where.lastMacAddress && !matchText(c.lastMacAddress, where.lastMacAddress)) return false;
    if (where.transactions?.some) {
      if (!txs.some((t) => matchTxWhere(t, where.transactions.some))) return false;
    }
    if (where.sessions?.some) {
      if (!sess.some((s) => matchSessionWhere(s, where.sessions.some))) return false;
    }
    if (where.OR && !where.OR.some((sub) => matchCustomerWhere(c, sub))) return false;
    return true;
  }

  return {
    _state: state,
    adminUser: {
      async findUnique({ where }) {
        if (where.id) return state.admins.get(where.id) ? { ...state.admins.get(where.id) } : null;
        if (where.email) {
          const found = [...state.admins.values()].find((a) => a.email === where.email);
          return found ? { ...found } : null;
        }
        return null;
      },
      async findMany() {
        return [...state.admins.values()]
          .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
          .map((a) => ({ ...a }));
      },
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          isActive: true,
          mustChangePassword: false,
          lastLoginAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.admins.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const a = state.admins.get(where.id);
        Object.assign(a, data, { updatedAt: new Date() });
        return { ...a };
      },
    },
    package: {
      async findMany() {
        return [...state.packages.values()].map((p) => ({ ...p }));
      },
      async findUnique({ where }) {
        return state.packages.get(where.id) ? { ...state.packages.get(where.id) } : null;
      },
      async create({ data }) {
        const created = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.packages.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const p = state.packages.get(where.id);
        Object.assign(p, data, { updatedAt: new Date() });
        return { ...p };
      },
    },
    router: {
      async findFirst({ where = {} }) {
        return [...state.routers.values()].find((r) => (!where.driver || r.driver === where.driver)) || null;
      },
      async findUnique({ where }) {
        if (where.id) return state.routers.get(where.id) ? { ...state.routers.get(where.id) } : null;
        if (where.name) return [...state.routers.values()].find((r) => r.name === where.name) || null;
        return null;
      },
      async findMany({ where = {} } = {}) {
        return [...state.routers.values()]
          .filter((r) => {
            if (where.isActive !== undefined && r.isActive !== where.isActive) return false;
            if (where.lastStatus && r.lastStatus !== where.lastStatus) return false;
            return true;
          })
          .map((r) => ({ ...r }));
      },
      async create({ data }) {
        const created = { id: crypto.randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.routers.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const r = state.routers.get(where.id);
        Object.assign(r, data, { updatedAt: new Date() });
        return { ...r };
      },
    },
    customer: {
      async count() {
        return state.customers.size;
      },
      async findMany({ where = {} } = {}) {
        return [...state.customers.values()]
          .filter((c) => matchCustomerWhere(c, where))
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .map((c) => ({
            ...c,
            transactions: [...state.transactions.values()]
              .filter((t) => t.customerId === c.id)
              .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
              .map(hydrateTx),
            sessions: [...state.sessions.values()]
              .filter((s) => s.customerId === c.id)
              .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
              .map(hydrateSession),
          }));
      },
      async findUnique({ where }) {
        const c = state.customers.get(where.id);
        if (!c) return null;
        return {
          ...c,
          transactions: [...state.transactions.values()]
            .filter((t) => t.customerId === c.id)
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .map(hydrateTx),
          sessions: [...state.sessions.values()]
            .filter((s) => s.customerId === c.id)
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .map(hydrateSession),
        };
      },
    },
    transaction: {
      async findMany({ where = {}, skip = 0, take = 1000 } = {}) {
        return [...state.transactions.values()]
          .filter((t) => matchTxWhere(t, where))
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .slice(skip, skip + take)
          .map(hydrateTx);
      },
      async count({ where = {} } = {}) {
        return [...state.transactions.values()].filter((t) => matchTxWhere(t, where)).length;
      },
      async findUnique({ where }) {
        const tx = state.transactions.get(where.id);
        return tx ? hydrateTx(tx) : null;
      },
      async update({ where, data }) {
        const tx = state.transactions.get(where.id);
        Object.assign(tx, data, { updatedAt: new Date() });
        return hydrateTx(tx);
      },
    },
    session: {
      async findMany({ where = {}, skip = 0, take = 1000 } = {}) {
        return [...state.sessions.values()]
          .filter((s) => matchSessionWhere(s, where))
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .slice(skip, skip + take)
          .map(hydrateSession);
      },
      async count({ where = {} } = {}) {
        return [...state.sessions.values()].filter((s) => matchSessionWhere(s, where)).length;
      },
      async findUnique({ where }) {
        const s = state.sessions.get(where.id);
        return s ? hydrateSession(s) : null;
      },
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          isOnline: false,
          lastSeenAt: null,
          revokeReason: null,
          provisionAttempts: 0,
          provisionError: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.sessions.set(created.id, created);
        return hydrateSession(created);
      },
      async update({ where, data }) {
        const s = state.sessions.get(where.id);
        const next = { ...data };
        if (next.provisionAttempts?.increment) {
          next.provisionAttempts = (s.provisionAttempts || 0) + next.provisionAttempts.increment;
        }
        Object.assign(s, next, { updatedAt: new Date() });
        return hydrateSession(s);
      },
      async updateMany({ where = {}, data }) {
        let count = 0;
        for (const s of state.sessions.values()) {
          if (where.id?.in && !where.id.in.includes(s.id)) continue;
          if (typeof where.id === 'string' && s.id !== where.id) continue;
          if (where.status && typeof where.status === 'string' && s.status !== where.status) continue;
          if (where.status?.notIn && where.status.notIn.includes(s.status)) continue;
          Object.assign(s, data, { updatedAt: new Date() });
          count += 1;
        }
        return { count };
      },
    },
    voucher: {
      async createMany({ data }) {
        for (const item of data) {
          const created = {
            id: crypto.randomUUID(),
            redeemedAt: null,
            redeemedByMac: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...item,
          };
          state.vouchers.set(created.id, created);
        }
        return { count: data.length };
      },
      async findMany({ where = {}, skip = 0, take = 100 } = {}) {
        return [...state.vouchers.values()]
          .filter((v) => {
            if (where.status && v.status !== where.status) return false;
            if (where.packageId && v.packageId !== where.packageId) return false;
            if (where.batchId && v.batchId !== where.batchId) return false;
            if (where.OR) {
              const ok = where.OR.some(
                (c) =>
                  (c.codePrefix && matchText(v.codePrefix, c.codePrefix)) ||
                  (c.batchId && matchText(v.batchId, c.batchId)) ||
                  (c.redeemedByMac && matchText(v.redeemedByMac, c.redeemedByMac)),
              );
              if (!ok) return false;
            }
            return true;
          })
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
          .slice(skip, skip + take)
          .map((v) => ({ ...v, package: state.packages.get(v.packageId) || null }));
      },
      async count({ where = {} } = {}) {
        return (await this.findMany({ where, skip: 0, take: 10000 })).length;
      },
      async findUnique({ where }) {
        return state.vouchers.get(where.id) ? { ...state.vouchers.get(where.id) } : null;
      },
      async update({ where, data }) {
        const v = state.vouchers.get(where.id);
        Object.assign(v, data, { updatedAt: new Date() });
        return { ...v };
      },
    },
    adminAuditLog: {
      async create({ data }) {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        state.auditLogs.unshift(row);
        return { ...row };
      },
      async findMany({ where = {}, skip = 0, take = 100 } = {}) {
        return state.auditLogs
          .filter((r) => {
            if (where.action && r.action !== where.action) return false;
            if (where.OR) {
              return where.OR.some(
                (c) =>
                  (c.adminEmail && matchText(r.adminEmail, c.adminEmail)) ||
                  (c.action && matchText(r.action, c.action)) ||
                  (c.targetType && matchText(r.targetType, c.targetType)) ||
                  (c.targetId && matchText(r.targetId, c.targetId)),
              );
            }
            return true;
          })
          .slice(skip, skip + take);
      },
      async count({ where = {} } = {}) {
        return (await this.findMany({ where, skip: 0, take: 10000 })).length;
      },
    },
    deviceSwitchAudit: {
      async findMany({ skip = 0, take = 100 } = {}) {
        return state.deviceSwitches.slice(skip, skip + take);
      },
      async count() {
        return state.deviceSwitches.length;
      },
    },
  };
}

describe('Stage C: Live Admin Dashboard, Presence Sync, Queues, Vouchers, Encrypted Routers, Audit & Staff', () => {
  let server;
  let io;
  let baseUrl;
  let fakePrisma;
  let mockRouter;
  let realtime;
  let ownerToken;
  let ownerCookie;
  let staffToken;
  let mikrotikProbePasswords;
  let cacheStore;
  let seededIds;

  beforeAll(async () => {
    mikrotikProbePasswords = [];
    cacheStore = new Map();
    const [ownerHash, staffHash] = await Promise.all([
      bcrypt.hash('OwnerStageC#2026!', 6),
      bcrypt.hash('StaffStageC#2026!', 6),
    ]);

    fakePrisma = createStageCTestPrisma({
      admins: [
        {
          id: OWNER_ID,
          email: 'owner@wifibilling.local',
          passwordHash: ownerHash,
          name: 'System Owner',
          role: 'OWNER',
          isActive: true,
          mustChangePassword: false,
          lastLoginAt: null,
          createdAt: new Date(),
        },
        {
          id: STAFF_ID,
          email: 'staff@wifibilling.local',
          passwordHash: staffHash,
          name: 'Desk Staff',
          role: 'STAFF',
          isActive: true,
          mustChangePassword: false,
          lastLoginAt: null,
          createdAt: new Date(),
        },
      ],
      packages: [
        {
          id: PKG_1HR_ID,
          code: '1HR',
          name: '1 Hour Express',
          priceKes: 10,
          pricingMode: 'FIXED',
          discountPercent: 0,
          durationMinutes: 60,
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
          priceKes: 50,
          pricingMode: 'FIXED',
          discountPercent: 0,
          durationMinutes: 1440,
          downloadSpeedKbps: 10240,
          uploadSpeedKbps: 5120,
          maxDevices: 1,
          routerProfileName: 'pkg-1day-10m',
          isActive: true,
          sortOrder: 2,
        },
      ],
      routers: [
        {
          id: ROUTER_MOCK_ID,
          name: 'Local Mock Router',
          driver: 'mock',
          host: '127.0.0.1',
          port: 8728,
          username: null,
          password: null,
          useTls: false,
          hotspotServer: 'all',
          location: 'HQ',
          isActive: true,
          lastStatus: 'ONLINE',
          lastLatencyMs: 0,
          lastCheckedAt: new Date(),
          lastError: null,
        },
        {
          id: ROUTER_OFFLINE_ID,
          name: 'Branch B Router',
          driver: 'mikrotik',
          host: '10.10.10.1',
          port: 8729,
          username: 'api',
          password: null,
          useTls: true,
          hotspotServer: 'hotspot1',
          location: 'Branch B',
          isActive: true,
          lastStatus: 'OFFLINE',
          lastLatencyMs: null,
          lastCheckedAt: new Date(),
          lastError: 'ETIMEDOUT',
        },
      ],
    });

    // Seed realistic data covering EVERY Stage C metric definition:
    const now = Date.now();
    const custOnlineId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const custOfflineId = 'aaaaaaaa-2222-4222-8222-222222222222';
    const custNotConnId = 'aaaaaaaa-3333-4333-8333-333333333333';
    const custExpiredId = 'aaaaaaaa-4444-4444-8444-444444444444';
    const custNeverPaidId = 'aaaaaaaa-5555-4555-8555-555555555555';

    const txOnlineId = 'bbbbbbbb-1111-4111-8111-111111111111';
    const txOfflineOldId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const txOfflineNewId = 'bbbbbbbb-2222-4222-8222-222222222223';
    const txPaidNotConnId = 'bbbbbbbb-3333-4333-8333-333333333333';
    const txStuckPendingId = 'bbbbbbbb-4444-4444-8444-444444444444';
    const txFailedId = 'bbbbbbbb-5555-4555-8555-555555555555';

    const sessOnlineId = 'cccccccc-1111-4111-8111-111111111111';
    const sessPaidOfflineId = 'cccccccc-2222-4222-8222-222222222222';
    const sessExpiredId = 'cccccccc-4444-4444-8444-444444444444';

    seededIds = {
      custOnlineId,
      custOfflineId,
      custNotConnId,
      custExpiredId,
      custNeverPaidId,
      txPaidNotConnId,
      sessOnlineId,
      sessPaidOfflineId,
    };

    for (const c of [
      { id: custOnlineId, phone: '254701000001', lastMacAddress: 'AA:BB:CC:00:00:01', isBlocked: false, createdAt: new Date(now - 3600_000) },
      { id: custOfflineId, phone: '254701000002', lastMacAddress: 'AA:BB:CC:00:00:02', isBlocked: false, createdAt: new Date(now - 20 * 86_400_000) },
      { id: custNotConnId, phone: '254701000003', lastMacAddress: 'AA:BB:CC:00:00:03', isBlocked: false, createdAt: new Date(now - 10 * 60_000) },
      { id: custExpiredId, phone: '254701000004', lastMacAddress: 'AA:BB:CC:00:00:04', isBlocked: false, createdAt: new Date(now - 2 * 86_400_000) },
      { id: custNeverPaidId, phone: '254701000005', lastMacAddress: 'AA:BB:CC:00:00:05', isBlocked: false, createdAt: new Date(now - 300_000) },
    ]) {
      fakePrisma._state.customers.set(c.id, c);
    }

    for (const t of [
      // Online customer: new customer (first PAID today)
      { id: txOnlineId, customerId: custOnlineId, packageId: PKG_1DAY_ID, routerId: ROUTER_MOCK_ID, phone: '254701000001', macAddress: 'AA:BB:CC:00:00:01', ipAddress: '10.5.50.1', amountKes: 50, status: 'PAID', mpesaReceiptNumber: 'QONLINE01', paidAt: new Date(now - 600_000), createdAt: new Date(now - 600_000) },
      // Returning customer: first PAID 15 days ago (outside 7d!), second PAID today
      { id: txOfflineOldId, customerId: custOfflineId, packageId: PKG_1HR_ID, routerId: ROUTER_MOCK_ID, phone: '254701000002', macAddress: 'AA:BB:CC:00:00:02', ipAddress: '10.5.50.2', amountKes: 10, status: 'PAID', mpesaReceiptNumber: 'QRETURNING0', paidAt: new Date(now - 15 * 86_400_000), createdAt: new Date(now - 15 * 86_400_000) },
      { id: txOfflineNewId, customerId: custOfflineId, packageId: PKG_1DAY_ID, routerId: ROUTER_MOCK_ID, phone: '254701000002', macAddress: 'AA:BB:CC:00:00:02', ipAddress: '10.5.50.2', amountKes: 50, status: 'PAID', mpesaReceiptNumber: 'QRETURNING1', paidAt: new Date(now - 300_000), createdAt: new Date(now - 300_000) },
      // Paid but NOT connected (> 2 min waiting: 5 minutes ago, no session yet!)
      { id: txPaidNotConnId, customerId: custNotConnId, packageId: PKG_1HR_ID, routerId: ROUTER_MOCK_ID, phone: '254701000003', macAddress: 'AA:BB:CC:00:00:03', ipAddress: '10.5.50.3', amountKes: 10, status: 'PAID', mpesaReceiptNumber: 'QWAIT5MIN', paidAt: new Date(now - 300_000), createdAt: new Date(now - 300_000) },
      // Stuck pending > 2 min (4 min ago)
      { id: txStuckPendingId, customerId: custNeverPaidId, packageId: PKG_1HR_ID, routerId: ROUTER_MOCK_ID, phone: '254701000005', macAddress: 'AA:BB:CC:00:00:05', amountKes: 10, status: 'PENDING', checkoutRequestId: 'ws_STUCK_1', createdAt: new Date(now - 240_000) },
      // Failed payment today
      { id: txFailedId, customerId: custNeverPaidId, packageId: PKG_1HR_ID, routerId: ROUTER_MOCK_ID, phone: '254701000005', macAddress: 'AA:BB:CC:00:00:05', amountKes: 10, status: 'FAILED', resultCode: 1032, resultDesc: 'Cancelled', createdAt: new Date(now - 180_000) },
    ]) {
      fakePrisma._state.transactions.set(t.id, t);
    }

    for (const s of [
      // Seen 20 seconds ago -> ONLINE NOW!
      { id: sessOnlineId, transactionId: txOnlineId, customerId: custOnlineId, packageId: PKG_1DAY_ID, routerId: ROUTER_MOCK_ID, macAddress: 'AA:BB:CC:00:00:01', ipAddress: '10.5.50.1', routerUsername: 'wf_on_1', routerPassword: 'pw1', routerProfileName: 'pkg-1day-10m', durationMinutes: 1440, status: 'ACTIVE', isOnline: true, lastSeenAt: new Date(now - 20_000), startsAt: new Date(now - 600_000), expiresAt: new Date(now + 3_600_000), createdAt: new Date(now - 600_000) },
      // Past completed session from 15 days ago for returning customer
      { id: 'cccccccc-2222-4222-8222-222222222221', transactionId: txOfflineOldId, customerId: custOfflineId, packageId: PKG_1HR_ID, routerId: ROUTER_MOCK_ID, macAddress: 'AA:BB:CC:00:00:02', routerUsername: 'wf_old_2', routerPassword: 'pw0', routerProfileName: 'pkg-1hr-5m', durationMinutes: 60, status: 'EXPIRED', isOnline: false, lastSeenAt: new Date(now - 15 * 86_400_000), startsAt: new Date(now - 15 * 86_400_000), expiresAt: new Date(now - 15 * 86_400_000 + 3_600_000), endedAt: new Date(now - 15 * 86_400_000 + 3_600_000), createdAt: new Date(now - 15 * 86_400_000) },
      // Seen 180 seconds ago (> 90s!) -> PAID BUT OFFLINE!
      { id: sessPaidOfflineId, transactionId: txOfflineNewId, customerId: custOfflineId, packageId: PKG_1DAY_ID, routerId: ROUTER_MOCK_ID, macAddress: 'AA:BB:CC:00:00:02', ipAddress: '10.5.50.2', routerUsername: 'wf_off_2', routerPassword: 'pw2', routerProfileName: 'pkg-1day-10m', durationMinutes: 1440, status: 'ACTIVE', isOnline: true, lastSeenAt: new Date(now - 180_000), startsAt: new Date(now - 300_000), expiresAt: new Date(now + 3_600_000), createdAt: new Date(now - 300_000) },
      // Expired session
      { id: sessExpiredId, transactionId: null, customerId: custExpiredId, packageId: PKG_1HR_ID, routerId: ROUTER_MOCK_ID, macAddress: 'AA:BB:CC:00:00:04', routerUsername: 'wf_exp_4', routerPassword: 'pw4', routerProfileName: 'pkg-1hr-5m', durationMinutes: 60, status: 'EXPIRED', isOnline: false, lastSeenAt: new Date(now - 86_400_000), startsAt: new Date(now - 90_000_000), expiresAt: new Date(now - 86_400_000), endedAt: new Date(now - 86_400_000), createdAt: new Date(now - 90_000_000) },
    ]) {
      fakePrisma._state.sessions.set(s.id, s);
    }

    fakePrisma._state.deviceSwitches.push({
      id: crypto.randomUUID(),
      sessionId: sessOnlineId,
      transactionId: txOnlineId,
      phone: '254701000001',
      fromMacAddress: 'AA:BB:CC:99:99:99',
      toMacAddress: 'AA:BB:CC:00:00:01',
      ipAddress: '10.5.50.1',
      verificationMethod: 'sms_otp',
      reason: 'device_switch',
      createdAt: new Date(),
    });

    mockRouter = createMockRouter({ log: silentLogger });
    await mockRouter.grantAccess({
      username: 'wf_on_1',
      password: 'pw1',
      macAddress: 'AA:BB:CC:00:00:01',
      ipAddress: '10.5.50.1',
      profileName: 'pkg-1day-10m',
      durationMinutes: 1440,
    });

    const authConfig = {
      jwtSecret: TEST_JWT_SECRET,
      jwtExpiresIn: '60m',
      sessionTimeoutMinutes: 60,
      cookieSecure: false,
    };

    let ioRef = null;
    realtime = createRealtimeEmitter(() => ioRef);

    const sessionService = createSessionService({
      prismaClient: fakePrisma,
      router: mockRouter,
      realtime,
      queues: { async enqueueProvisionSession() {} },
      log: silentLogger,
    });

    const dashboardService = createDashboardService({
      prismaClient: fakePrisma,
      router: mockRouter,
      sessions: sessionService,
      queues: { async enqueueAuthorizeSession() {} },
      realtime,
      cacheGet: async (k) => cacheStore.get(k) ?? null,
      cacheSet: async (k, v) => {
        cacheStore.set(k, v);
        return true;
      },
      invalidateCache: async () => {
        cacheStore.clear();
        return 1;
      },
      onlineWindowSeconds: 90,
      cacheTtlSeconds: 8,
      log: silentLogger,
    });

    const adminService = createAdminService({
      prismaClient: fakePrisma,
      sessions: sessionService,
      router: mockRouter,
      authConfig,
      probeMikrotik: async (cfg) => {
        mikrotikProbePasswords.push(cfg.password);
        return { connected: true, identity: 'Lab-MikroTik', latencyMs: 12, activeUsersCount: 2, profilesCount: 4 };
      },
      log: silentLogger,
    });

    const app = createApp({
      prismaClient: fakePrisma,
      sessionService,
      adminService,
      dashboardService,
      authConfig,
    });

    server = http.createServer(app);
    io = initSocketServer(server, {
      corsOrigins: '*',
      prismaClient: fakePrisma,
      authConfig,
      log: silentLogger,
    });
    ioRef = io;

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
        body: JSON.stringify({ email: 'owner@wifibilling.local', password: 'OwnerStageC#2026!' }),
      }),
      fetch(`${baseUrl}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'staff@wifibilling.local', password: 'StaffStageC#2026!' }),
      }),
    ]);

    const oCookies = oRes.headers.getSetCookie ? oRes.headers.getSetCookie() : [];
    ownerCookie = oCookies.map((c) => c.split(';')[0]).join('; ');
    ownerToken = (await oRes.json()).data.accessToken;
    staffToken = (await sRes.json()).data.accessToken;
  });

  afterAll(async () => {
    await new Promise((resolve) => io.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('computes exact Stage C overview metric definitions, charts, funnel, and short cache hits', async () => {
    const res1 = await fetch(`${baseUrl}/api/admin/dashboard/overview?range=7d`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(res1.status).toBe(200);
    const { data } = await res1.json();

    expect(data.cached).toBe(false);
    expect(data.kpis.totalUsers).toBe(5);
    // Only custOnline & custNotConn had their FIRST PAID tx in the last 7d (custOffline first paid 15d ago!)
    expect(data.kpis.newUsers.current).toBe(2);
    // Strict 90s presence window: sessOnline (20s ago) = online, sessPaidOffline (180s ago) = paidButOffline!
    expect(data.kpis.onlineNow).toBe(1);
    expect(data.kpis.paidButOffline).toBe(1);
    expect(data.kpis.paidButNotConnected).toBe(1);
    expect(data.kpis.paidButNotConnectedOver2m).toBe(1);
    expect(data.kpis.pendingPayments).toBe(1);
    expect(data.kpis.failedPayments.current).toBe(1);
    expect(data.kpis.expiredSessions).toBe(2);
    expect(data.kpis.routersOnline).toEqual({ online: 1, offline: 1, total: 2 });
    // Revenue in 7d: 50 + 50 + 10 = 110 KES across 3 paid transactions
    expect(data.kpis.periodRevenue.current).toBe(110);
    expect(data.kpis.successfulPayments.current).toBe(3);
    // Funnel: 5 started in 7d (3 paid + 1 pending + 1 failed), 3 paid, 2 connected (ACTIVE sessions)
    expect(data.charts.paymentFunnel.stkStarted).toBe(5);
    expect(data.charts.paymentFunnel.paid).toBe(3);
    expect(data.charts.paymentFunnel.connected).toBe(2);
    // New vs returning customers in 7d: 2 new (60 KES) vs 1 returning (50 KES)
    expect(data.charts.newVsReturning).toEqual({
      newCustomers: 2,
      returningCustomers: 1,
      newRevenueKes: 60,
      returningRevenueKes: 50,
    });
    expect(data.charts.peakHoursHeatmap.rows).toHaveLength(7);
    expect(data.charts.salesByPackage.length).toBeGreaterThanOrEqual(2);

    // Second immediate request hits short-TTL aggregate cache
    const res2 = await fetch(`${baseUrl}/api/admin/dashboard/overview?range=7d`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect((await res2.json()).data.cached).toBe(true);
  });

  it('reconciles active router presence in router-sync worker and updates isOnline + Redis snapshot', async () => {
    let savedSnapshot = null;
    const emitted = [];
    const syncJob = createRouterSyncProcessor({
      prismaClient: fakePrisma,
      router: mockRouter,
      presenceStore: async (snap) => {
        savedSnapshot = snap;
      },
      invalidateCache: async () => {
        cacheStore.clear();
      },
      realtime: {
        emitAdminUpdate(p) {
          emitted.push(p);
        },
      },
      onlineWindowSeconds: 90,
      log: silentLogger,
    });

    const summary = await syncJob();
    expect(summary.routerReachable).toBe(true);
    expect(summary.onlineCount).toBe(1);
    expect(summary.markedOfflineCount).toBe(1); // sessPaidOffline was >90s stale & absent on router!
    expect(fakePrisma._state.sessions.get(seededIds.sessOnlineId).isOnline).toBe(true);
    expect(fakePrisma._state.sessions.get(seededIds.sessPaidOfflineId).isOnline).toBe(false);
    expect(savedSnapshot.onlineCount).toBe(1);
    expect(emitted[0].reason).toBe('router-sync');
  });

  it('searches and filters Users by exact status definitions and returns full customer detail', async () => {
    const onlineOnly = await (
      await fetch(`${baseUrl}/api/admin/users?status=online`, {
        headers: { authorization: `Bearer ${staffToken}` },
      })
    ).json();
    expect(onlineOnly.data).toHaveLength(1);
    expect(onlineOnly.data[0].phone).toBe('254701000001');

    const neverPaid = await (
      await fetch(`${baseUrl}/api/admin/users?status=never_paid`, {
        headers: { authorization: `Bearer ${staffToken}` },
      })
    ).json();
    expect(neverPaid.data).toHaveLength(1);
    expect(neverPaid.data[0].phone).toBe('254701000005');

    // Search by M-Pesa receipt code
    const byReceipt = await (
      await fetch(`${baseUrl}/api/admin/users?search=QRETURNING1`, {
        headers: { authorization: `Bearer ${staffToken}` },
      })
    ).json();
    expect(byReceipt.data).toHaveLength(1);
    expect(byReceipt.data[0].computedStatus).toBe('paid_offline');
    expect(byReceipt.data[0].totalSpentKes).toBe(60);

    // Detail drawer
    const detailRes = await fetch(`${baseUrl}/api/admin/users/${seededIds.custOfflineId}`, {
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()).data;
    expect(detail.transactions).toHaveLength(2);
    expect(detail.sessions).toHaveLength(2);
  });

  it('requires a reason to disconnect Online Now devices and connects Needs Attention idempotently', async () => {
    // Needs Attention shows paid-not-connected >2m, offline router, and stuck pending
    const att = (
      await (
        await fetch(`${baseUrl}/api/admin/needs-attention`, {
          headers: { authorization: `Bearer ${staffToken}` },
        })
      ).json()
    ).data;
    expect(att.summary.paidNotConnected).toBe(1);
    expect(att.summary.overTwoMinutes).toBe(1);
    expect(att.summary.offlineRouters).toBe(1);
    expect(att.summary.stuckPending).toBe(1);

    // Connect Now activates the paid transaction & saves note
    const conn1 = await fetch(
      `${baseUrl}/api/admin/needs-attention/${seededIds.txPaidNotConnId}/connect`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${staffToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'Verified M-Pesa SMS with customer' }),
      },
    );
    expect(conn1.status).toBe(200);
    const conn1Body = (await conn1.json()).data;
    expect(conn1Body.connected).toBe(true);
    expect(conn1Body.alreadyActive).toBe(false);
    expect(fakePrisma._state.transactions.get(seededIds.txPaidNotConnId).attentionNote).toBe(
      'Verified M-Pesa SMS with customer',
    );

    // Second Connect Now is safely idempotent (creates zero duplicate sessions)
    const sessionCountBefore = fakePrisma._state.sessions.size;
    const conn2 = await (
      await fetch(`${baseUrl}/api/admin/needs-attention/${seededIds.txPaidNotConnId}/connect`, {
        method: 'POST',
        headers: { authorization: `Bearer ${staffToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    expect(conn2.data.alreadyActive).toBe(true);
    expect(fakePrisma._state.sessions.size).toBe(sessionCountBefore);

    // Online Now disconnect requires a reason (>= 3 chars)
    const badDisc = await fetch(`${baseUrl}/api/admin/online/${seededIds.sessOnlineId}/disconnect`, {
      method: 'POST',
      headers: { authorization: `Bearer ${staffToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'no' }),
    });
    expect(badDisc.status).toBe(400);

    const okDisc = await fetch(`${baseUrl}/api/admin/online/${seededIds.sessOnlineId}/disconnect`, {
      method: 'POST',
      headers: { authorization: `Bearer ${staffToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Customer requested early disconnect' }),
    });
    expect(okDisc.status).toBe(200);
    expect(fakePrisma._state.sessions.get(seededIds.sessOnlineId).status).toBe('REVOKED');
    expect(fakePrisma._state.sessions.get(seededIds.sessOnlineId).revokeReason).toBe(
      'Customer requested early disconnect',
    );
    expect(fakePrisma._state.auditLogs.some((a) => a.action === 'SESSION_DISCONNECTED')).toBe(true);
  });

  it('generates hashed voucher batches (plain codes returned once), cancels unused, encrypts router passwords, and exports reports', async () => {
    // Crypto unit sanity
    const cipher = encryptSecret('RouterSecret!99', TEST_ENCRYPTION_KEY);
    expect(isEncryptedSecret(cipher)).toBe(true);
    expect(cipher).not.toContain('RouterSecret!99');
    expect(decryptSecret(cipher, TEST_ENCRYPTION_KEY)).toBe('RouterSecret!99');

    // Create voucher batch
    const batchRes = await fetch(`${baseUrl}/api/admin/vouchers/batch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${staffToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ packageId: PKG_1HR_ID, quantity: 3 }),
    });
    expect(batchRes.status).toBe(201);
    const batch = (await batchRes.json()).data;
    expect(batch.codes).toHaveLength(3);
    expect(batch.codes[0]).toMatch(/^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/);
    expect(batch.codes[0]).not.toMatch(/[0O1ILU]/);

    // Stored DB records contain ONLY hashes, never plaintext codes
    const storedVouchers = [...fakePrisma._state.vouchers.values()];
    expect(storedVouchers).toHaveLength(3);
    for (const v of storedVouchers) {
      expect(batch.codes).not.toContain(v.codeHash);
      expect(v.codeHash).toHaveLength(64);
    }

    // List vouchers never returns codeHash or full code
    const listRes = await (
      await fetch(`${baseUrl}/api/admin/vouchers`, {
        headers: { authorization: `Bearer ${staffToken}` },
      })
    ).json();
    expect(listRes.data).toHaveLength(3);
    expect(listRes.data[0].codeHash).toBeUndefined();

    // Cancel unused voucher
    const cancelRes = await fetch(`${baseUrl}/api/admin/vouchers/${storedVouchers[0].id}/cancel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json()).data.status).toBe('CANCELLED');

    // Create router -> password stored AES-256-GCM encrypted in DB, masked in API, decrypted during test
    const createRouterRes = await fetch(`${baseUrl}/api/admin/routers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${staffToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Encrypted Site C',
        driver: 'mikrotik',
        host: '10.20.30.1',
        port: 8729,
        username: 'billing-api',
        password: 'SuperMikroTikPassword#1',
        useTls: true,
      }),
    });
    expect(createRouterRes.status).toBe(201);
    const createdRouter = (await createRouterRes.json()).data;
    expect(createdRouter.password).toBeUndefined();
    expect(createdRouter.hasPassword).toBe(true);
    const dbRouter = fakePrisma._state.routers.get(createdRouter.id);
    expect(isEncryptedSecret(dbRouter.password)).toBe(true);
    expect(dbRouter.password).not.toContain('SuperMikroTikPassword#1');

    const testRouterRes = await fetch(`${baseUrl}/api/admin/routers/${createdRouter.id}/test`, {
      method: 'POST',
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(testRouterRes.status).toBe(200);
    expect(mikrotikProbePasswords.at(-1)).toBe('SuperMikroTikPassword#1');

    // Reports & CSV export
    const repRes = await fetch(`${baseUrl}/api/admin/reports`, {
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(repRes.status).toBe(200);
    const rep = (await repRes.json()).data;
    expect(rep.summary.totalRevenueKes).toBeGreaterThanOrEqual(110);
    expect(rep.byPackage.length).toBeGreaterThanOrEqual(2);

    const csvRes = await fetch(`${baseUrl}/api/admin/reports/export?groupBy=package`, {
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    const csvText = await csvRes.text();
    expect(csvText).toContain('Package Code,Package Name');
  });

  it('enforces OWNER-only access on Audit Log and Staff management, including forced password reset rotation', async () => {
    // STAFF forbidden on audit logs and staff endpoints
    const staffAudit = await fetch(`${baseUrl}/api/admin/audit-logs`, {
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(staffAudit.status).toBe(403);

    const staffList = await fetch(`${baseUrl}/api/admin/staff`, {
      headers: { authorization: `Bearer ${staffToken}` },
    });
    expect(staffList.status).toBe(403);

    // OWNER reads admin & device switch audit logs
    const ownerAudit = await (
      await fetch(`${baseUrl}/api/admin/audit-logs?type=admin`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json();
    expect(ownerAudit.data.length).toBeGreaterThan(0);

    const ownerSwitches = await (
      await fetch(`${baseUrl}/api/admin/audit-logs?type=device_switches`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json();
    expect(ownerSwitches.data).toHaveLength(1);

    // OWNER cannot deactivate themselves
    const selfDisable = await fetch(`${baseUrl}/api/admin/staff/${OWNER_ID}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ isActive: false }),
    });
    expect(selfDisable.status).toBe(403);

    // OWNER creates new STAFF account -> mustChangePassword blocks operational endpoints until rotated
    const createRes = await fetch(`${baseUrl}/api/admin/staff`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Night Operator',
        email: 'night@wifibilling.local',
        role: 'STAFF',
        password: 'TempPassword#2026!',
        mustChangePassword: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const createdStaff = (await createRes.json()).data;

    const loginNew = await (
      await fetch(`${baseUrl}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'night@wifibilling.local', password: 'TempPassword#2026!' }),
      })
    ).json();
    expect(loginNew.data.admin.mustChangePassword).toBe(true);

    const blockedOp = await fetch(`${baseUrl}/api/admin/dashboard/overview`, {
      headers: { authorization: `Bearer ${loginNew.data.accessToken}` },
    });
    expect(blockedOp.status).toBe(403);
    expect((await blockedOp.json()).error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    // OWNER resets password on existing staff
    const resetRes = await fetch(`${baseUrl}/api/admin/staff/${createdStaff.id}/reset-password`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ newPassword: 'ResetTemp#2026!!' }),
    });
    expect(resetRes.status).toBe(200);
    expect(fakePrisma._state.admins.get(createdStaff.id).mustChangePassword).toBe(true);
  });

  it('authenticates Socket.IO admin:subscribe via httpOnly cookie and broadcasts admin:metrics:updated', async () => {
    // 1. Unauthenticated socket is rejected
    const anonSocket = ioClient(baseUrl, { transports: ['websocket'] });
    const anonAck = await new Promise((resolve) => {
      anonSocket.on('connect', () => {
        anonSocket.emit('admin:subscribe', {}, resolve);
      });
    });
    expect(anonAck.ok).toBe(false);
    anonSocket.disconnect();

    // 2. Cookie-authenticated admin socket joins admin:live and receives live metrics event
    const adminSocket = ioClient(baseUrl, {
      transports: ['websocket'],
      extraHeaders: { Cookie: ownerCookie },
    });

    const authAck = await new Promise((resolve) => {
      adminSocket.on('connect', () => {
        adminSocket.emit('admin:subscribe', {}, resolve);
      });
    });
    expect(authAck.ok).toBe(true);
    expect(authAck.room).toBe('admin:live');

    const receivedEvent = new Promise((resolve) => {
      adminSocket.once('admin:metrics:updated', resolve);
    });
    realtime.emitAdminUpdate({ reason: 'test-broadcast' });
    const payload = await receivedEvent;
    expect(payload.reason).toBe('test-broadcast');

    adminSocket.disconnect();
  });
});
