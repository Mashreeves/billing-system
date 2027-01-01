import crypto from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { createRouterSyncProcessor } = await import('../src/jobs/workers/router-sync.worker.js');
const { prisma } = await import('../src/lib/prisma.js');
const { createRateLimiter } = await import('../src/middleware/rateLimit.js');
const { createAdminService } = await import('../src/services/admin.service.js');
const { createDashboardService } = await import('../src/services/dashboard.service.js');
const {
  buildIsolatedProfileName,
  createMikrotikRouter,
  formatRouterOsRateLimit,
  parseRouterOsUptimeSeconds,
} = await import('../src/services/drivers/mikrotik.router.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createSessionService } = await import('../src/services/session.service.js');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

describe('Audit Phase 2: Scale, Reliability, Accounting, Speed Isolation & Redis Rate Limiting', () => {
  const runId = crypto.randomBytes(3).toString('hex');
  const createdSessionIds = [];
  const createdVoucherIds = [];
  const createdTxIds = [];
  const createdCustomerIds = [];
  const createdPackageIds = [];
  const createdAuditIds = [];
  let testAdmin = null;
  let testPkg = null;

  beforeAll(async () => {
    testPkg = await prisma.package.create({
      data: {
        code: `PH2_${runId}`.toUpperCase(),
        name: 'Phase 2 Scale 1Hr',
        priceKes: 20,
        durationMinutes: 60,
        downloadSpeedKbps: 10240,
        uploadSpeedKbps: 4096,
        maxDevices: 1,
        routerProfileName: 'pkg-1hr-5m',
        isActive: true,
        sortOrder: 95,
      },
    });
    createdPackageIds.push(testPkg.id);

    testAdmin = await prisma.adminUser.create({
      data: {
        email: `ph2-admin-${runId}@test.local`,
        passwordHash: await bcrypt.hash('Phase2Admin!2027', 10),
        name: 'Phase 2 Admin',
        role: 'OWNER',
        isActive: true,
        mustChangePassword: false,
      },
    });
  });

  afterAll(async () => {
    if (createdSessionIds.length > 0) {
      await prisma.smsNotification.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await prisma.session.deleteMany({ where: { id: { in: createdSessionIds } } });
    }
    if (createdVoucherIds.length > 0) {
      await prisma.voucher.deleteMany({ where: { id: { in: createdVoucherIds } } });
    }
    if (createdTxIds.length > 0) {
      await prisma.transaction.deleteMany({ where: { id: { in: createdTxIds } } });
    }
    if (createdCustomerIds.length > 0) {
      await prisma.customer.deleteMany({ where: { id: { in: createdCustomerIds } } });
    }
    if (createdPackageIds.length > 0) {
      await prisma.package.deleteMany({ where: { id: { in: createdPackageIds } } });
    }
    if (createdAuditIds.length > 0) {
      await prisma.adminAuditLog.deleteMany({ where: { id: { in: createdAuditIds } } });
    }
    if (testAdmin?.id) {
      await prisma.adminAuditLog.deleteMany({ where: { adminId: testAdmin.id } });
      await prisma.adminAuditLog.deleteMany({ where: { adminEmail: `ghost-${runId}@test.local` } });
      await prisma.adminUser.deleteMany({ where: { id: testAdmin.id } });
    }
  });

  it('Task 1 & 4: filters /ip/firewall/connection and /ip/hotspot/cookie server-side, honors dropTrackedConnections=false, and isolates per-package dynamic speeds without mutating shared profiles', async () => {
    expect(formatRouterOsRateLimit(4096, 10240)).toBe('4096k/10240k');
    expect(parseRouterOsUptimeSeconds('1h2m3s')).toBe(3723);
    expect(parseRouterOsUptimeSeconds('00:15:30')).toBe(930);
    expect(
      buildIsolatedProfileName('pkg-1hr-5m', {
        uploadSpeedKbps: 4096,
        downloadSpeedKbps: 10240,
        maxDevices: 2,
      }),
    ).toBe('wf-pkg-1hr-5m-4096k-10240k-d2');

    const commands = [];
    const profiles = new Map([
      ['pkg-1hr-5m', { '.id': '*PBASE', name: 'pkg-1hr-5m', 'shared-users': '1', 'rate-limit': '2M/5M', 'idle-timeout': '15m', 'mac-cookie-timeout': '1h' }],
    ]);
    const users = new Map();

    const fakeApi = () => ({
      async connect() {},
      async close() {},
      async write(cmd, params = []) {
        commands.push({ cmd, params });
        if (cmd === '/ip/hotspot/user/profile/print') {
          const nameParam = params.find((p) => p.startsWith('?name='));
          if (nameParam) {
            const target = profiles.get(nameParam.slice(6));
            return target ? [target] : [];
          }
          return [...profiles.values()];
        }
        if (cmd === '/ip/hotspot/user/profile/add') {
          const name = params.find((p) => p.startsWith('=name=')).slice(6);
          const rateLimit = params.find((p) => p.startsWith('=rate-limit='))?.slice(12);
          const sharedUsers = params.find((p) => p.startsWith('=shared-users='))?.slice(14);
          const row = { '.id': `*P${profiles.size + 1}`, name, 'rate-limit': rateLimit, 'shared-users': sharedUsers };
          profiles.set(name, row);
          return [{ ret: row['.id'] }];
        }
        if (cmd === '/ip/hotspot/user/print') {
          const nameParam = params.find((p) => p.startsWith('?name='));
          const found = nameParam ? users.get(nameParam.slice(6)) : null;
          return found ? [found] : [];
        }
        if (cmd === '/ip/hotspot/user/add') {
          const name = params.find((p) => p.startsWith('=name=')).slice(6);
          const profile = params.find((p) => p.startsWith('=profile=')).slice(9);
          const row = { '.id': `*U${users.size + 1}`, name, profile, 'bytes-in': '50000', 'bytes-out': '150000', uptime: '10m5s' };
          users.set(name, row);
          return [{ ret: row['.id'] }];
        }
        if (cmd === '/ip/hotspot/active/print') {
          return [{ '.id': '*A1', user: 'wf_dyn1', address: '10.5.50.55', 'mac-address': 'AA:BB:CC:DD:55:01', 'bytes-in': '50000', 'bytes-out': '150000', uptime: '10m5s' }];
        }
        if (cmd === '/ip/firewall/connection/print') {
          return [{ '.id': '*C55', 'src-address': '10.5.50.55:44321', 'dst-address': '1.1.1.1:443' }];
        }
        if (cmd === '/ip/hotspot/cookie/print') {
          return [{ '.id': '*CK1', user: 'wf_dyn1', 'mac-address': 'AA:BB:CC:DD:55:01' }];
        }
        return [];
      },
    });

    const mt = createMikrotikRouter({
      routerConfig: {
        host: '192.168.88.1',
        port: 8728,
        user: 'api',
        password: 'pw',
        reuseConnections: false,
        dropTrackedConnections: true,
      },
      createApiClient: fakeApi,
      log: silentLogger,
    });

    // Two concurrent packages sharing routerProfileName='pkg-1hr-5m' with DIFFERENT speeds & maxDevices
    const g1 = await mt.grantAccess({
      username: 'wf_dyn1',
      password: 'pw1',
      macAddress: 'AA:BB:CC:DD:55:01',
      ipAddress: '10.5.50.55',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
      uploadSpeedKbps: 2048,
      downloadSpeedKbps: 5120,
      maxDevices: 1,
    });
    const g2 = await mt.grantAccess({
      username: 'wf_dyn2',
      password: 'pw2',
      macAddress: 'AA:BB:CC:DD:55:02',
      ipAddress: '10.5.50.56',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
      uploadSpeedKbps: 5120,
      downloadSpeedKbps: 20480,
      maxDevices: 3,
    });

    // Shared base profile MUST NEVER be mutated!
    expect(commands.some((c) => c.cmd === '/ip/hotspot/user/profile/set')).toBe(false);
    expect(profiles.get('pkg-1hr-5m')['shared-users']).toBe('1');
    expect(g1.profileName).toBe('wf-pkg-1hr-5m-2048k-5120k-d1');
    expect(g2.profileName).toBe('wf-pkg-1hr-5m-5120k-20480k-d3');
    expect(profiles.get(g1.profileName)['rate-limit']).toBe('2048k/5120k');
    expect(profiles.get(g2.profileName)['rate-limit']).toBe('5120k/20480k');
    expect(profiles.get(g2.profileName)['shared-users']).toBe('3');

    // Revoke filters BOTH conntrack and cookies server-side (ZERO unfiltered prints) and captures final accounting
    const rev = await mt.revokeAccess({
      username: 'wf_dyn1',
      macAddress: 'AA:BB:CC:DD:55:01',
      ipAddress: '10.5.50.55',
    });
    expect(rev.droppedConnectionsCount).toBe(1);
    expect(rev.accounting).toEqual({ bytesIn: 50000, bytesOut: 150000, acctSessionTime: 605 });

    const connPrints = commands.filter((c) => c.cmd === '/ip/firewall/connection/print');
    expect(connPrints.length).toBeGreaterThan(0);
    for (const cp of connPrints) {
      expect(cp.params.some((p) => p.startsWith('?src-address=') || p.startsWith('?dst-address='))).toBe(true);
    }

    const cookiePrints = commands.filter((c) => c.cmd === '/ip/hotspot/cookie/print');
    expect(cookiePrints.length).toBeGreaterThan(0);
    for (const ck of cookiePrints) {
      expect(ck.params.some((p) => p.startsWith('?user=') || p.startsWith('?mac-address='))).toBe(true);
    }

    // With dropTrackedConnections=false, ZERO /ip/firewall/connection/print commands are issued
    commands.length = 0;
    const mtNoDrop = createMikrotikRouter({
      routerConfig: {
        host: '192.168.88.1',
        port: 8728,
        user: 'api',
        password: 'pw',
        reuseConnections: false,
        dropTrackedConnections: false,
      },
      createApiClient: fakeApi,
      log: silentLogger,
    });
    const revNoDrop = await mtNoDrop.revokeAccess({
      username: 'wf_dyn1',
      macAddress: 'AA:BB:CC:DD:55:01',
      ipAddress: '10.5.50.55',
    });
    expect(revNoDrop.droppedConnectionsCount).toBe(0);
    expect(commands.some((c) => c.cmd === '/ip/firewall/connection/print')).toBe(false);
  });

  it('Task 2 & 3: batches router-sync DB updates (zero N+1 session.update), persists bytesIn/bytesOut/acctSessionTime, serves /api/admin/online from Redis presence snapshot, and delegates portal expiry to expireSession', async () => {
    const mockRouter = createMockRouter({ log: silentLogger });
    const cust = await prisma.customer.create({
      data: {
        phone: `25474${String(Math.floor(1000000 + Math.random() * 8999999))}`,
        lastMacAddress: 'AA:BB:CC:F2:00:01',
      },
    });
    createdCustomerIds.push(cust.id);

    const now = new Date();
    const future = new Date(now.getTime() + 3_600_000);
    const past = new Date(now.getTime() - 60_000);

    // Create 3 ACTIVE sessions: 2 online on router (with byte usage), 1 stale online transitioning offline
    const s1 = await prisma.session.create({
      data: {
        customerId: cust.id,
        packageId: testPkg.id,
        macAddress: `AA:BB:CC:F2:01:${crypto.randomBytes(1).toString('hex').toUpperCase()}`,
        ipAddress: '10.5.50.201',
        routerUsername: `wf_b1_${runId}`,
        routerPassword: 'pw1',
        routerProfileName: 'pkg-1hr-5m',
        durationMinutes: 60,
        status: 'ACTIVE',
        isOnline: false,
        startsAt: new Date(now.getTime() - 300_000),
        expiresAt: future,
      },
    });
    const s2 = await prisma.session.create({
      data: {
        customerId: cust.id,
        packageId: testPkg.id,
        macAddress: `AA:BB:CC:F2:02:${crypto.randomBytes(1).toString('hex').toUpperCase()}`,
        ipAddress: '10.5.50.202',
        routerUsername: `wf_b2_${runId}`,
        routerPassword: 'pw2',
        routerProfileName: 'pkg-1hr-5m',
        durationMinutes: 60,
        status: 'ACTIVE',
        isOnline: false,
        startsAt: new Date(now.getTime() - 600_000),
        expiresAt: future,
      },
    });
    const sOffline = await prisma.session.create({
      data: {
        customerId: cust.id,
        packageId: testPkg.id,
        macAddress: `AA:BB:CC:F2:03:${crypto.randomBytes(1).toString('hex').toUpperCase()}`,
        ipAddress: '10.5.50.203',
        routerUsername: `wf_b3_${runId}`,
        routerPassword: 'pw3',
        routerProfileName: 'pkg-1hr-5m',
        durationMinutes: 60,
        status: 'ACTIVE',
        isOnline: true,
        lastSeenAt: new Date(now.getTime() - 300_000),
        startsAt: new Date(now.getTime() - 400_000),
        expiresAt: future,
      },
    });
    createdSessionIds.push(s1.id, s2.id, sOffline.id);

    await mockRouter.grantAccess({
      username: s1.routerUsername,
      password: 'pw1',
      macAddress: s1.macAddress,
      ipAddress: '10.5.50.201',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
    });
    await mockRouter.grantAccess({
      username: s2.routerUsername,
      password: 'pw2',
      macAddress: s2.macAddress,
      ipAddress: '10.5.50.202',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
    });
    mockRouter._simulateDataExhausted(s1.routerUsername, 4_000_000);
    mockRouter._simulateDataExhausted(s2.routerUsername, 8_000_000);

    // Spy on prisma.session.update to prove router-sync performs ZERO per-row session.update() calls
    let perRowUpdateCalls = 0;
    const proxiedPrisma = new Proxy(prisma, {
      get(target, prop) {
        if (prop === 'session') {
          return new Proxy(target.session, {
            get(sTarget, sProp) {
              if (sProp === 'update') {
                return (...args) => {
                  perRowUpdateCalls += 1;
                  return sTarget.update(...args);
                };
              }
              return typeof sTarget[sProp] === 'function' ? sTarget[sProp].bind(sTarget) : sTarget[sProp];
            },
          });
        }
        return typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop];
      },
    });

    let storedSnapshot = null;
    const syncProc = createRouterSyncProcessor({
      prismaClient: proxiedPrisma,
      router: mockRouter,
      presenceStore: async (snap) => {
        storedSnapshot = snap;
      },
      invalidateCache: async () => {},
      log: silentLogger,
    });

    const summary = await syncProc();
    expect(summary.markedOnlineCount).toBe(2);
    expect(summary.markedOfflineCount).toBe(1);
    expect(perRowUpdateCalls).toBe(0);

    // Verify batched SQL persisted isOnline, bytesIn, bytesOut, acctSessionTime
    const [s1Db, s2Db, sOffDb] = await Promise.all([
      prisma.session.findUnique({ where: { id: s1.id } }),
      prisma.session.findUnique({ where: { id: s2.id } }),
      prisma.session.findUnique({ where: { id: sOffline.id } }),
    ]);
    expect(s1Db.isOnline).toBe(true);
    expect(Number(s1Db.bytesIn) + Number(s1Db.bytesOut)).toBeGreaterThanOrEqual(4_000_000);
    expect(s1Db.acctSessionTime).toBeGreaterThanOrEqual(290);
    expect(s2Db.isOnline).toBe(true);
    expect(Number(s2Db.bytesIn) + Number(s2Db.bytesOut)).toBeGreaterThanOrEqual(8_000_000);
    expect(sOffDb.isOnline).toBe(false);

    // Verify dashboardService.listOnlineNow reads Redis presence snapshot with ZERO DB session queries
    let dbFindManyCalls = 0;
    const dashNoDbPrisma = {
      ...prisma,
      session: {
        ...prisma.session,
        findMany: async () => {
          dbFindManyCalls += 1;
          return [];
        },
        count: async () => 0,
      },
    };
    const dashSvc = createDashboardService({
      prismaClient: dashNoDbPrisma,
      router: mockRouter,
      presenceGet: async () => storedSnapshot,
      presenceRemove: async () => {},
      cacheGet: null,
      cacheSet: null,
      invalidateCache: async () => {},
      log: silentLogger,
    });

    const onlineRes = await dashSvc.listOnlineNow({ search: s1.macAddress });
    expect(onlineRes.source).toBe('redis');
    expect(dbFindManyCalls).toBe(0);
    expect(onlineRes.items).toHaveLength(1);
    expect(onlineRes.items[0].sessionId).toBe(s1.id);
    expect(onlineRes.items[0].bytesIn + onlineRes.items[0].bytesOut).toBeGreaterThanOrEqual(4_000_000);

    // Verify GET /api/portal/session delegates expired sessions to sessionService.expireSession (revoking router + persisting bytes)
    const expMac = `AA:BB:CC:F2:09:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const sExp = await prisma.session.create({
      data: {
        customerId: cust.id,
        packageId: testPkg.id,
        macAddress: expMac,
        ipAddress: '10.5.50.209',
        routerUsername: `wf_pexp_${runId}`,
        routerPassword: 'pw9',
        routerProfileName: 'pkg-1hr-5m',
        durationMinutes: 60,
        status: 'ACTIVE',
        isOnline: true,
        startsAt: new Date(now.getTime() - 3_660_000),
        expiresAt: past,
      },
    });
    createdSessionIds.push(sExp.id);
    await mockRouter.grantAccess({
      username: sExp.routerUsername,
      password: 'pw9',
      macAddress: expMac,
      ipAddress: '10.5.50.209',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
    });
    mockRouter._simulateDataExhausted(sExp.routerUsername, 2_000_000);

    const expiredEvents = [];
    const sessSvc = createSessionService({
      prismaClient: prisma,
      router: mockRouter,
      realtime: {
        emitPaymentUpdated() {},
        emitSessionProvisioning() {},
        emitSessionActive() {},
        emitSessionFailed() {},
        emitSessionExpired(_txId, payload) {
          expiredEvents.push(payload);
        },
        emitSessionTether() {},
        emitAdminUpdate() {},
      },
      invalidateCache: async () => {},
      log: silentLogger,
    });

    const portalApp = createApp({ prismaClient: prisma, sessionService: sessSvc });
    const portalServer = http.createServer(portalApp);
    await new Promise((r) => portalServer.listen(0, '127.0.0.1', r));
    const portalUrl = `http://127.0.0.1:${portalServer.address().port}`;
    try {
      const res = await fetch(`${portalUrl}/api/portal/session?mac=${encodeURIComponent(expMac)}`);
      expect(res.status).toBe(200);
      expect((await res.json()).data).toBeNull();
    } finally {
      await new Promise((r) => portalServer.close(r));
    }

    // Router was actually revoked, event was emitted, and final accounting persisted!
    expect(mockRouter._inspect().users.has(sExp.routerUsername)).toBe(false);
    expect(expiredEvents.some((e) => e.sessionId === sExp.id)).toBe(true);
    const sExpAfter = await prisma.session.findUnique({ where: { id: sExp.id } });
    expect(sExpAfter.status).toBe('EXPIRED');
    expect(sExpAfter.endedReason).toBe('TIME_EXPIRED');
    expect(Number(sExpAfter.bytesIn) + Number(sExpAfter.bytesOut)).toBeGreaterThanOrEqual(2_000_000);
    expect(sExpAfter.acctSessionTime).toBeGreaterThanOrEqual(3600);
  });

  it('Task 5: uses RedisStore when Redis is ready (persisting counters across instances) and audits ADMIN_LOGIN_FAILED without passwords', async () => {
    // 1. Verify rate-limit-redis shares counters across two independent Express instances via Redis stub
    const redisKv = new Map();
    const fakeRedisClient = {
      status: 'ready',
      async call(cmd, ...args) {
        const op = String(cmd).toUpperCase();
        if (op === 'SCRIPT' && String(args[0]).toUpperCase() === 'LOAD') {
          return 'fake_sha_1';
        }
        if (op === 'EVALSHA' || op === 'EVAL') {
          // rate-limit-redis Lua script: keys[1] = key, argv[1] = resetExpiryOnChange, argv[2] = windowMs
          const key = args[2];
          const windowMs = Number(args[4] || 60000);
          const next = (redisKv.get(key) || 0) + 1;
          redisKv.set(key, next);
          return [next, windowMs];
        }
        if (op === 'DECR') {
          const key = args[0];
          const next = Math.max(0, (redisKv.get(key) || 1) - 1);
          redisKv.set(key, next);
          return next;
        }
        if (op === 'DEL') {
          redisKv.delete(args[0]);
          return 1;
        }
        return null;
      },
    };

    const makeRlServer = async () => {
      const a = express();
      a.use(
        createRateLimiter({
          prefix: `rl:test:${runId}:`,
          windowMs: 60_000,
          max: 2,
          redisClient: fakeRedisClient,
          forceRedis: true,
        }),
      );
      a.get('/ping', (_req, res) => res.status(200).json({ ok: true }));
      const srv = http.createServer(a);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      return { srv, url: `http://127.0.0.1:${srv.address().port}` };
    };

    const inst1 = await makeRlServer();
    const inst2 = await makeRlServer();
    try {
      expect((await fetch(`${inst1.url}/ping`)).status).toBe(200);
      expect((await fetch(`${inst2.url}/ping`)).status).toBe(200);
      // 3rd request against inst1 hits 429 because inst1 and inst2 share the Redis counter!
      expect((await fetch(`${inst1.url}/ping`)).status).toBe(429);
    } finally {
      await new Promise((r) => inst1.srv.close(r));
      await new Promise((r) => inst2.srv.close(r));
    }

    // 2. Verify ADMIN_LOGIN_FAILED is audited in PostgreSQL without storing plaintext password
    const adminSvc = createAdminService({ prismaClient: prisma, log: silentLogger });
    const app = createApp({ prismaClient: prisma, adminService: adminSvc });
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${srv.address().port}`;
    const secretAttempt = 'WrongPasswordShouldNeverBeLogged!99';

    try {
      const r1 = await fetch(`${url}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: testAdmin.email, password: secretAttempt }),
      });
      expect(r1.status).toBe(401);

      const r2 = await fetch(`${url}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: `ghost-${runId}@test.local`, password: secretAttempt }),
      });
      expect(r2.status).toBe(401);
    } finally {
      await new Promise((r) => srv.close(r));
    }

    const failLogs = await prisma.adminAuditLog.findMany({
      where: {
        action: 'ADMIN_LOGIN_FAILED',
        adminEmail: { in: [testAdmin.email, `ghost-${runId}@test.local`] },
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(failLogs).toHaveLength(2);
    createdAuditIds.push(...failLogs.map((l) => l.id));

    const badPwLog = failLogs.find((l) => l.adminEmail === testAdmin.email);
    const ghostLog = failLogs.find((l) => l.adminEmail === `ghost-${runId}@test.local`);
    expect(badPwLog.adminId).toBe(testAdmin.id);
    expect(badPwLog.metadata).toEqual({ email: testAdmin.email, reason: 'invalid_password' });
    expect(badPwLog.ipAddress).toBeTruthy();
    expect(ghostLog.adminId).toBeNull();
    expect(ghostLog.metadata).toEqual({ email: `ghost-${runId}@test.local`, reason: 'unknown_email' });
    expect(JSON.stringify(failLogs)).not.toContain(secretAttempt);
  });
});
