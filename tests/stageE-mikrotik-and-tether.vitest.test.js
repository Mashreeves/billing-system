import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ENABLE_WORKERS = 'false';
process.env.ROUTER_DRIVER = 'mock';
process.env.JWT_SECRET =
  process.env.JWT_SECRET || 'stageE-test-jwt-secret-must-be-at-least-32-chars-long';
process.env.ENCRYPTION_KEY =
  process.env.ENCRYPTION_KEY || 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
process.env.MPESA_CALLBACK_SECRET =
  process.env.MPESA_CALLBACK_SECRET || 'stageE-callback-secret-123456';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const { createApp } = await import('../src/app.js');
const { encryptSecret } = await import('../src/lib/crypto.js');
const { prisma } = await import('../src/lib/prisma.js');
const { createAdminService } = await import('../src/services/admin.service.js');
const { createDashboardService } = await import('../src/services/dashboard.service.js');
const {
  buildMikrotikClientOptions,
  createMikrotikRouter,
} = await import('../src/services/drivers/mikrotik.router.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createRouterManager } = await import('../src/services/router.js');
const { createSessionService } = await import('../src/services/session.service.js');
const {
  createTetherMonitorProcessor,
  TETHER_CUSTOMER_MESSAGE,
} = await import('../src/jobs/workers/tether-monitor.worker.js');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

describe('Stage E: MikroTik Production Driver (API-SSL, Pooling, Retries, Tether Interface)', () => {
  it('builds API-SSL TLS client options on port 8729 and respects tlsRejectUnauthorized', () => {
    const selfSigned = buildMikrotikClientOptions({
      host: '192.168.88.1',
      port: 8729,
      user: 'billing-api',
      password: 'secret',
      tls: true,
      tlsRejectUnauthorized: false,
      timeoutSeconds: 8,
    });
    expect(selfSigned.port).toBe(8729);
    expect(selfSigned.tls).toEqual({ rejectUnauthorized: false });

    const strictCa = buildMikrotikClientOptions({
      host: '192.168.88.1',
      user: 'billing-api',
      password: 'secret',
      tls: true,
      tlsRejectUnauthorized: true,
      timeoutSeconds: 8,
    });
    expect(strictCa.port).toBe(8729);
    expect(strictCa.tls).toEqual({ rejectUnauthorized: true });
  });

  it('reuses a single pooled connection across operations and supports tether driver commands', async () => {
    let connectCount = 0;
    let closeCount = 0;
    const users = new Map();
    const actives = new Map();

    const fakeFactory = () => ({
      async connect() {
        connectCount += 1;
      },
      async close() {
        closeCount += 1;
      },
      async write(cmd, params = []) {
        if (cmd === '/ip/hotspot/user/print') {
          const name = params.find((p) => p.startsWith('?name='))?.slice(6);
          const id = params.find((p) => p.startsWith('?.id='))?.slice(5);
          return [...users.values()].filter(
            (u) => (!name || u.name === name) && (!id || u['.id'] === id),
          );
        }
        if (cmd === '/ip/hotspot/user/add') {
          const name = params.find((p) => p.startsWith('=name=')).slice(6);
          const id = `*U${users.size + 1}`;
          users.set(id, { '.id': id, name, disabled: 'no', params });
          return [{ ret: id }];
        }
        if (cmd === '/ip/hotspot/user/set') {
          const id = params.find((p) => p.startsWith('=.id=')).slice(5);
          const existing = users.get(id);
          if (existing) {
            const dis = params.find((p) => p.startsWith('=disabled='));
            if (dis) existing.disabled = dis.slice(10);
          }
          return [];
        }
        if (cmd === '/ip/hotspot/active/login') {
          const user = params.find((p) => p.startsWith('=user=')).slice(6);
          const ip = params.find((p) => p.startsWith('=ip=')).slice(4);
          actives.set('*A1', {
            '.id': '*A1',
            user,
            address: ip,
            'mac-address': 'AA:BB:CC:DD:EE:01',
          });
          return [];
        }
        if (cmd === '/ip/hotspot/active/print') {
          const addr = params.find((p) => p.startsWith('?address='))?.slice(9);
          const user = params.find((p) => p.startsWith('?user='))?.slice(6);
          return [...actives.values()].filter(
            (a) => (!addr || a.address === addr) && (!user || a.user === user),
          );
        }
        if (cmd === '/ip/hotspot/active/remove') {
          const id = params.find((p) => p.startsWith('=.id=')).slice(5);
          actives.delete(id);
          return [];
        }
        if (cmd === '/ip/firewall/address-list/print') {
          return [
            { '.id': '*F1', list: 'tether-suspect', address: '10.5.50.21', timeout: '28s', disabled: 'false' },
            { '.id': '*F2', list: 'tether-suspect', address: '10.5.50.99', timeout: '10s', disabled: 'true' },
          ];
        }
        if (cmd === '/ip/arp/print') {
          const addr = params.find((p) => p.startsWith('?address='))?.slice(9);
          if (addr === '10.5.50.22') {
            return [{ address: '10.5.50.22', 'mac-address': 'aa:bb:cc:dd:ee:02' }];
          }
          return [];
        }
        return [];
      },
    });

    const driver = createMikrotikRouter({
      routerConfig: {
        host: '192.168.88.1',
        port: 8729,
        user: 'billing-api',
        password: 'pw',
        tls: true,
        reuseConnections: true,
        poolIdleMs: 30_000,
        maxRetries: 2,
        retryDelayMs: 25,
        timeoutSeconds: 5,
        hotspotServer: 'hotspot1',
      },
      createApiClient: fakeFactory,
      log: silentLogger,
    });

    const grant = await driver.grantAccess({
      username: 'wf_pool01',
      password: 'secret',
      macAddress: 'AA:BB:CC:DD:EE:01',
      ipAddress: '10.5.50.21',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
    });
    expect(grant.routerUserId).toBe('*U1');
    expect(grant.loggedInImmediately).toBe(true);

    // Suspect list filters out disabled entries
    const suspects = await driver.listSuspectAddresses('tether-suspect');
    expect(suspects).toHaveLength(1);
    expect(suspects[0].address).toBe('10.5.50.21');

    // IP -> MAC lookup resolves active session first, ARP fallback second
    const activeLookup = await driver.lookupMacByIp('10.5.50.21');
    expect(activeLookup).toMatchObject({
      macAddress: 'AA:BB:CC:DD:EE:01',
      source: 'hotspot-active',
    });
    const arpLookup = await driver.lookupMacByIp('10.5.50.22');
    expect(arpLookup).toMatchObject({
      macAddress: 'AA:BB:CC:DD:EE:02',
      source: 'arp',
    });

    // Suspend disables user & kicks active session
    const suspended = await driver.suspendUser({
      routerUserId: '*U1',
      username: 'wf_pool01',
      macAddress: 'AA:BB:CC:DD:EE:01',
    });
    expect(suspended.suspended).toBe(true);
    expect(suspended.disconnectedActiveCount).toBe(1);
    expect(users.get('*U1').disabled).toBe('yes');
    expect(actives.size).toBe(0);

    // Resume re-enables user & logs back in
    const resumed = await driver.resumeUser({
      routerUserId: '*U1',
      username: 'wf_pool01',
      password: 'secret',
      macAddress: 'AA:BB:CC:DD:EE:01',
      ipAddress: '10.5.50.21',
    });
    expect(resumed.resumed).toBe(true);
    expect(resumed.loggedInImmediately).toBe(true);
    expect(users.get('*U1').disabled).toBe('no');

    // All 6 operations reused ONE single pooled connection!
    expect(connectCount).toBe(1);
    expect(closeCount).toBe(0);

    await driver.close();
    expect(closeCount).toBe(1);
  });

  it('retries transient socket drops with backoff and handles idempotent grant/revoke races', async () => {
    let connectAttempts = 0;
    let failFirstWrite = true;
    const users = new Map();

    const flakyFactory = () => ({
      async connect() {
        connectAttempts += 1;
        if (connectAttempts === 1) {
          throw new Error('ECONNRESET: socket dropped during connect');
        }
      },
      async close() {},
      async write(cmd, params = []) {
        if (cmd === '/ip/hotspot/user/add' && failFirstWrite) {
          // Simulate MikroTik adding user before socket drops
          const name = params.find((p) => p.startsWith('=name=')).slice(6);
          users.set('*U9', { '.id': '*U9', name });
          failFirstWrite = false;
          throw new Error('EPIPE: connection reset by peer');
        }
        if (cmd === '/ip/hotspot/user/print') {
          const name = params.find((p) => p.startsWith('?name='))?.slice(6);
          return [...users.values()].filter((u) => !name || u.name === name);
        }
        if (cmd === '/ip/hotspot/user/set') {
          return [];
        }
        if (cmd === '/ip/hotspot/user/remove') {
          throw new Error('no such item');
        }
        return [];
      },
    });

    const driver = createMikrotikRouter({
      routerConfig: {
        host: '192.168.88.1',
        port: 8729,
        user: 'billing-api',
        password: 'pw',
        tls: true,
        reuseConnections: true,
        maxRetries: 2,
        retryDelayMs: 25,
        timeoutSeconds: 5,
      },
      createApiClient: flakyFactory,
      log: silentLogger,
    });

    const granted = await driver.grantAccess({
      username: 'wf_retry01',
      password: 'pw',
      macAddress: 'AA:BB:CC:DD:EE:33',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
    });
    expect(granted.routerUserId).toBe('*U9');
    expect(connectAttempts).toBe(3);

    // Revoke treats "no such item" as idempotent success
    const revoked = await driver.revokeAccess({
      routerUserId: '*U9',
      username: 'wf_retry01',
    });
    expect(revoked.removedUser).toBe(false);
    await driver.close();
  });

  it('fails fast on permanent authentication errors without retrying', async () => {
    let attempts = 0;
    const authFailFactory = () => ({
      async connect() {
        attempts += 1;
        throw new Error('cannot log in: invalid user name or password');
      },
      async close() {},
      async write() {
        return [];
      },
    });

    const driver = createMikrotikRouter({
      routerConfig: {
        host: '192.168.88.1',
        port: 8729,
        user: 'bad',
        password: 'bad',
        tls: true,
        reuseConnections: true,
        maxRetries: 3,
        retryDelayMs: 25,
      },
      createApiClient: authFailFactory,
      log: silentLogger,
    });

    await expect(driver.getStatus()).rejects.toThrow(/invalid user name or password/i);
    expect(attempts).toBe(1);
  });

  it('multi-router manager decrypts AES-256-GCM credentials and caches pooled drivers per router', async () => {
    const encKey = process.env.ENCRYPTION_KEY;
    const createdConfigs = [];
    const closedDrivers = [];
    const defaultMock = createMockRouter({ log: silentLogger });

    let currentRecord = {
      id: 'router-branch-1',
      name: 'Branch 1 hAP',
      driver: 'mikrotik',
      host: '10.10.0.2',
      port: 8729,
      username: 'billing-api',
      password: encryptSecret('SuperSecretRouterPass!', encKey),
      useTls: true,
      hotspotServer: 'hotspot1',
      isActive: true,
    };

    const fakePrisma = {
      router: {
        async findUnique({ where }) {
          return where.id === currentRecord.id ? { ...currentRecord } : null;
        },
        async findMany() {
          return [{ ...currentRecord }];
        },
      },
    };

    const manager = createRouterManager({
      prismaClient: fakePrisma,
      defaultRouter: defaultMock,
      encryptionKey: encKey,
      createMikrotik: ({ routerConfig }) => {
        createdConfigs.push(routerConfig);
        const idx = createdConfigs.length;
        return {
          driverName: 'mikrotik',
          _id: idx,
          async close() {
            closedDrivers.push(idx);
          },
        };
      },
      log: silentLogger,
    });

    // Null routerId falls back cleanly to defaultRouter
    expect(await manager.getRouterById(null)).toBe(defaultMock);

    // First lookup decrypts password and caches driver
    const r1 = await manager.getRouterById('router-branch-1');
    const r2 = await manager.getRouterById('router-branch-1');
    expect(r1).toBe(r2);
    expect(createdConfigs).toHaveLength(1);
    expect(createdConfigs[0]).toMatchObject({
      host: '10.10.0.2',
      port: 8729,
      user: 'billing-api',
      password: 'SuperSecretRouterPass!',
      tls: true,
      hotspotServer: 'hotspot1',
    });

    // Updating router password invalidates cache, closes old pool, and creates fresh driver
    currentRecord = {
      ...currentRecord,
      password: encryptSecret('RotatedRouterPass99!', encKey),
    };
    const r3 = await manager.getRouterById('router-branch-1');
    expect(r3).not.toBe(r1);
    expect(closedDrivers).toContain(1);
    expect(createdConfigs[1].password).toBe('RotatedRouterPass99!');

    await manager.closeAll();
    expect(closedDrivers).toContain(2);
  });
});

describe('Stage E: Tether-Monitor Policy Engine, Portal Notice & Admin APIs (Real PostgreSQL)', () => {
  const uniqueSuffix = crypto.randomBytes(3).toString('hex');
  const testPrefix = `ste_${uniqueSuffix}`;
  let pkg;
  let customer;
  let adminUser;
  let viewerUser;
  let createdSessionIds = [];
  let createdTransactionIds = [];
  let createdRouterIds = [];
  let server;
  let baseUrl;
  let mockRouter;
  let adminCookies = '';
  let adminCsrf = '';
  let viewerCookies = '';
  let viewerCsrf = '';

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

  async function seedActiveSession({ macAddress, ipAddress, durationMinutes = 60 }) {
    const tx = await prisma.transaction.create({
      data: {
        customerId: customer.id,
        packageId: pkg.id,
        phone: customer.phone,
        macAddress,
        ipAddress,
        amountKes: pkg.priceKes,
        status: 'PAID',
        checkoutRequestId: `ws_CO_${testPrefix}_${crypto.randomBytes(4).toString('hex')}`,
        mpesaReceiptNumber: `STE${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
        paidAt: new Date(),
      },
    });
    createdTransactionIds.push(tx.id);

    const username = `wf_${testPrefix}_${crypto.randomBytes(3).toString('hex')}`;
    const grant = await mockRouter.grantAccess({
      username,
      password: 'pw_stage_e',
      macAddress,
      ipAddress,
      profileName: pkg.routerProfileName,
      durationMinutes,
      maxDevices: 1,
    });

    const startsAt = new Date();
    const expiresAt = new Date(startsAt.getTime() + durationMinutes * 60_000);
    const session = await prisma.session.create({
      data: {
        transactionId: tx.id,
        customerId: customer.id,
        packageId: pkg.id,
        macAddress,
        ipAddress,
        routerUsername: username,
        routerPassword: 'pw_stage_e',
        routerProfileName: pkg.routerProfileName,
        routerUserId: grant.routerUserId,
        durationMinutes,
        status: 'ACTIVE',
        isOnline: true,
        lastSeenAt: startsAt,
        startsAt,
        expiresAt,
      },
    });
    createdSessionIds.push(session.id);
    return { tx, session };
  }

  beforeAll(async () => {
    mockRouter = createMockRouter({ log: silentLogger });
    pkg = await prisma.package.findFirst({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } });
    if (!pkg) {
      throw new Error('No active package found in database — run prisma db seed first');
    }

    const phone = `2547${Math.floor(10000000 + Math.random() * 89999999)}`;
    customer = await prisma.customer.create({
      data: {
        phone,
        lastMacAddress: 'AA:BB:CC:EE:00:01',
      },
    });

    const ownerPass = 'StageEOwner!2026';
    const viewerPass = 'StageEViewer!2026';
    adminUser = await prisma.adminUser.create({
      data: {
        email: `${testPrefix}-owner@test.local`,
        passwordHash: await bcrypt.hash(ownerPass, 10),
        name: 'Stage E Owner',
        role: 'OWNER',
        isActive: true,
        mustChangePassword: false,
      },
    });
    viewerUser = await prisma.adminUser.create({
      data: {
        email: `${testPrefix}-viewer@test.local`,
        passwordHash: await bcrypt.hash(viewerPass, 10),
        name: 'Stage E Viewer',
        role: 'VIEWER',
        isActive: true,
        mustChangePassword: false,
      },
    });

    const sessionSvc = createSessionService({
      prismaClient: prisma,
      router: mockRouter,
      log: silentLogger,
    });
    const dashboardSvc = createDashboardService({
      prismaClient: prisma,
      router: mockRouter,
      sessions: sessionSvc,
      cacheGet: null,
      cacheSet: null,
      invalidateCache: async () => {},
      log: silentLogger,
    });
    const adminSvc = createAdminService({
      prismaClient: prisma,
      router: mockRouter,
      sessions: sessionSvc,
      log: silentLogger,
    });

    const app = createApp({
      sessionService: sessionSvc,
      dashboardService: dashboardSvc,
      adminService: adminSvc,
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
      body: JSON.stringify({ email: adminUser.email, password: ownerPass }),
    });
    const ownerExtracted = extractCookies(ownerLoginRes);
    adminCookies = ownerExtracted.cookieHeader;
    adminCsrf = ownerExtracted.csrf;

    const viewerLoginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: viewerUser.email, password: viewerPass }),
    });
    const viewerExtracted = extractCookies(viewerLoginRes);
    viewerCookies = viewerExtracted.cookieHeader;
    viewerCsrf = viewerExtracted.csrf;
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    if (createdSessionIds.length > 0) {
      await prisma.tetherEvent.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await prisma.session.deleteMany({ where: { id: { in: createdSessionIds } } });
    }
    if (createdTransactionIds.length > 0) {
      await prisma.transaction.deleteMany({ where: { id: { in: createdTransactionIds } } });
    }
    if (createdRouterIds.length > 0) {
      await prisma.router.deleteMany({ where: { id: { in: createdRouterIds } } });
    }
    if (customer?.id) {
      await prisma.customer.delete({ where: { id: customer.id } }).catch(() => {});
    }
    const adminIds = [adminUser?.id, viewerUser?.id].filter(Boolean);
    if (adminIds.length > 0) {
      await prisma.adminAuditLog.deleteMany({ where: { adminId: { in: adminIds } } });
      await prisma.adminUser.deleteMany({ where: { id: { in: adminIds } } });
    }
  });

  it('suspends tethered device, prevents double-strike while suspended, restores after cooldown, flags at strike limit, and updates portal status', async () => {
    const mac = 'AA:BB:CC:EE:10:01';
    const ip = '10.5.50.101';
    const { session } = await seedActiveSession({ macAddress: mac, ipAddress: ip, durationMinutes: 60 });

    const socketEvents = [];
    const smsMessages = [];
    let currentClock = new Date();

    const processor = createTetherMonitorProcessor({
      prismaClient: prisma,
      router: mockRouter,
      sms: {
        async sendSms(payload) {
          smsMessages.push(payload);
          return { delivered: true };
        },
      },
      realtime: {
        emitSessionTether(txId, payload) {
          socketEvents.push({ txId, payload });
        },
      },
      invalidateCache: async () => {},
      tetherConfig: {
        policy: 'suspend',
        addressListName: 'tether-suspect',
        suspendCooldownSeconds: 45,
        strikesBeforeReview: 2,
        countSuspendedTime: false, // Extend expiry when restored!
        notifySms: true,
      },
      nowFn: () => currentClock,
      log: silentLogger,
    });

    // 1. Simulate router TTL rule flagging suspect IP
    mockRouter._addTetherSuspect(ip, { macAddress: mac, timeout: '30s' });
    const tick1 = await processor();
    expect(tick1.suspendedCount).toBe(1);
    expect(tick1.flaggedCount).toBe(0);

    // Mock router disabled the user and disconnected active session
    const routerUserAfterSuspend = mockRouter._inspect().users.get(session.routerUsername);
    expect(routerUserAfterSuspend.disabled).toBe(true);
    expect(mockRouter._inspect().active.has(session.routerUsername)).toBe(false);

    // DB reflects strike 1 & suspension; SMS & Socket.IO fired
    const dbSuspended = await prisma.session.findUnique({ where: { id: session.id } });
    expect(dbSuspended.tetherStrikes).toBe(1);
    expect(dbSuspended.isSuspendedForTether).toBe(true);
    expect(dbSuspended.flaggedForReview).toBe(false);
    expect(smsMessages).toHaveLength(1);
    expect(socketEvents[0].payload.tetherSuspended).toBe(true);

    // Customer portal status exposes clear tether message
    const portalStatusRes = await fetch(`${baseUrl}/api/portal/status?mac=${encodeURIComponent(mac)}`);
    expect(portalStatusRes.status).toBe(200);
    const portalStatusBody = await portalStatusRes.json();
    expect(portalStatusBody.data.state).toBe('ACTIVE');
    expect(portalStatusBody.data.session.tetherSuspended).toBe(true);
    expect(portalStatusBody.data.session.tetherMessage).toBe(TETHER_CUSTOMER_MESSAGE);

    // 2. Idempotency: another tick 15s later while still suspended must NOT double-strike!
    currentClock = new Date(currentClock.getTime() + 15_000);
    const tick2 = await processor();
    expect(tick2.suspendedCount).toBe(0);
    expect(tick2.restoredCount).toBe(0);
    const dbStillSuspended = await prisma.session.findUnique({ where: { id: session.id } });
    expect(dbStillSuspended.tetherStrikes).toBe(1);

    // 3. Hotspot turned off & cooldown elapsed (60s total suspended) -> auto-restore & extend expiry!
    mockRouter._removeTetherSuspect(ip);
    currentClock = new Date(currentClock.getTime() + 45_000); // total 60s suspended
    const tick3 = await processor();
    expect(tick3.restoredCount).toBe(1);

    const dbRestored = await prisma.session.findUnique({ where: { id: session.id } });
    expect(dbRestored.isSuspendedForTether).toBe(false);
    expect(dbRestored.tetherSuspendedUntil).toBeNull();
    // Expiry extended by ~60s because countSuspendedTime=false
    expect(dbRestored.expiresAt.getTime()).toBeGreaterThanOrEqual(
      session.expiresAt.getTime() + 59_000,
    );
    expect(mockRouter._inspect().users.get(session.routerUsername).disabled).toBe(false);

    // Original SUSPENDED event has restoredAt populated
    const eventsAfterRestore = await prisma.tetherEvent.findMany({
      where: { sessionId: session.id },
      orderBy: { detectedAt: 'asc' },
    });
    expect(eventsAfterRestore.some((e) => e.action === 'SUSPENDED' && e.restoredAt !== null)).toBe(true);
    expect(eventsAfterRestore.some((e) => e.action === 'RESTORED')).toBe(true);

    // 4. Repeat tethering triggers strike 2 -> flagged for admin review (NOT auto-revoked!)
    mockRouter._addTetherSuspect(ip, { macAddress: mac });
    currentClock = new Date(currentClock.getTime() + 15_000);
    const tick4 = await processor();
    expect(tick4.suspendedCount).toBe(1);
    expect(tick4.flaggedCount).toBe(1);

    const dbFlagged = await prisma.session.findUnique({ where: { id: session.id } });
    expect(dbFlagged.status).toBe('ACTIVE'); // Never auto-revoked
    expect(dbFlagged.tetherStrikes).toBe(2);
    expect(dbFlagged.flaggedForReview).toBe(true);
    expect(dbFlagged.flaggedReason).toMatch(/2\/2/);
    mockRouter._clearTetherSuspects();

    // 5. Admin Tether APIs + RBAC + Audit Logs
    const unauthRes = await fetch(`${baseUrl}/api/admin/tether/events`);
    expect(unauthRes.status).toBe(401);

    const viewerResumeRes = await fetch(`${baseUrl}/api/admin/tether/sessions/${session.id}/resume`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: viewerCookies,
        'X-CSRF-Token': viewerCsrf,
      },
      body: JSON.stringify({ note: 'Should be forbidden' }),
    });
    expect(viewerResumeRes.status).toBe(403);

    const eventsRes = await fetch(`${baseUrl}/api/admin/tether/events?sessionId=${session.id}`, {
      headers: { Cookie: adminCookies },
    });
    expect(eventsRes.status).toBe(200);
    const eventsJson = await eventsRes.json();
    expect(eventsJson.data.length).toBeGreaterThanOrEqual(4);
    expect(eventsJson.meta.policy.addressListName).toBe('tether-suspect');
    expect(eventsJson.meta.counts.flaggedForReview).toBeGreaterThanOrEqual(1);

    const flaggedRes = await fetch(`${baseUrl}/api/admin/tether/flagged`, {
      headers: { Cookie: adminCookies },
    });
    expect(flaggedRes.status).toBe(200);
    const flaggedJson = await flaggedRes.json();
    expect(flaggedJson.data.some((row) => row.id === session.id)).toBe(true);

    // Overview & Needs Attention report flaggedForReview
    const overviewRes = await fetch(`${baseUrl}/api/admin/dashboard/overview`, {
      headers: { Cookie: adminCookies },
    });
    const overviewJson = await overviewRes.json();
    expect(overviewJson.data.kpis.flaggedForReview).toBeGreaterThanOrEqual(1);

    // Manual admin Resume re-enables session immediately
    const resumeRes = await fetch(`${baseUrl}/api/admin/tether/sessions/${session.id}/resume`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookies,
        'X-CSRF-Token': adminCsrf,
      },
      body: JSON.stringify({ note: 'Verified customer turned hotspot off' }),
    });
    expect(resumeRes.status).toBe(200);
    expect(mockRouter._inspect().users.get(session.routerUsername).disabled).toBe(false);

    // Manual admin Clear Flag removes review flag and audit-logs it
    const clearRes = await fetch(`${baseUrl}/api/admin/tether/sessions/${session.id}/clear-flag`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookies,
        'X-CSRF-Token': adminCsrf,
      },
      body: JSON.stringify({ note: 'Reviewed' }),
    });
    expect(clearRes.status).toBe(200);
    const afterClear = await prisma.session.findUnique({ where: { id: session.id } });
    expect(afterClear.flaggedForReview).toBe(false);

    const auditRows = await prisma.adminAuditLog.findMany({
      where: {
        adminId: adminUser.id,
        targetId: session.id,
      },
    });
    const auditActions = auditRows.map((a) => a.action);
    expect(auditActions).toContain('TETHER_SESSION_RESUMED');
    expect(auditActions).toContain('TETHER_FLAG_CLEARED');
  });

  it('respects TETHER_POLICY=off, warn (non-blocking SMS failure), and block (no auto-restore)', async () => {
    const mac = 'AA:BB:CC:EE:20:02';
    const ip = '10.5.50.102';
    const { session } = await seedActiveSession({ macAddress: mac, ipAddress: ip, durationMinutes: 60 });
    mockRouter._addTetherSuspect(ip, { macAddress: mac });

    // 1. Policy = off -> no action taken
    const offProc = createTetherMonitorProcessor({
      prismaClient: prisma,
      router: mockRouter,
      invalidateCache: async () => {},
      tetherConfig: { policy: 'off', addressListName: 'tether-suspect' },
      log: silentLogger,
    });
    const offRes = await offProc();
    expect(offRes.warnedCount).toBe(0);
    expect(offRes.suspendedCount).toBe(0);
    expect(mockRouter._inspect().users.get(session.routerUsername).disabled).toBe(false);

    // 2. Policy = warn -> records WARNED even when SMS provider fails, does not disable user
    const warnProc = createTetherMonitorProcessor({
      prismaClient: prisma,
      router: mockRouter,
      sms: {
        async sendSms() {
          throw new Error('SMS gateway offline');
        },
      },
      invalidateCache: async () => {},
      tetherConfig: {
        policy: 'warn',
        addressListName: 'tether-suspect',
        suspendCooldownSeconds: 45,
        strikesBeforeReview: 5,
        notifySms: true,
      },
      log: silentLogger,
    });
    const warnRes = await warnProc();
    expect(warnRes.warnedCount).toBe(1);
    expect(mockRouter._inspect().users.get(session.routerUsername).disabled).toBe(false);

    // 3. Policy = block -> suspends without auto-restore even after cooldown elapses
    let blockClock = new Date();
    const blockProc = createTetherMonitorProcessor({
      prismaClient: prisma,
      router: mockRouter,
      invalidateCache: async () => {},
      tetherConfig: {
        policy: 'block',
        addressListName: 'tether-suspect',
        suspendCooldownSeconds: 30,
        strikesBeforeReview: 5,
      },
      nowFn: () => blockClock,
      log: silentLogger,
    });
    const blockTick1 = await blockProc();
    expect(blockTick1.blockedCount).toBe(1);

    const blockedDb = await prisma.session.findUnique({ where: { id: session.id } });
    expect(blockedDb.isSuspendedForTether).toBe(true);
    expect(blockedDb.tetherSuspendedUntil).toBeNull();
    expect(blockedDb.flaggedForReview).toBe(true);
    expect(mockRouter._inspect().users.get(session.routerUsername).disabled).toBe(true);

    // Advance 5 minutes with suspect cleared -> still stays blocked pending admin review
    mockRouter._clearTetherSuspects();
    blockClock = new Date(blockClock.getTime() + 300_000);
    const blockTick2 = await blockProc();
    expect(blockTick2.restoredCount).toBe(0);
    expect(mockRouter._inspect().users.get(session.routerUsername).disabled).toBe(true);
  });

  it('race condition guard: never re-enables a suspended session that expired or was revoked during cooldown', async () => {
    const mac = 'AA:BB:CC:EE:30:03';
    const ip = '10.5.50.103';
    const { session } = await seedActiveSession({ macAddress: mac, ipAddress: ip, durationMinutes: 1 });

    let clock = new Date();
    const processor = createTetherMonitorProcessor({
      prismaClient: prisma,
      router: mockRouter,
      invalidateCache: async () => {},
      tetherConfig: {
        policy: 'suspend',
        addressListName: 'tether-suspect',
        suspendCooldownSeconds: 45,
        strikesBeforeReview: 5,
        countSuspendedTime: true,
      },
      nowFn: () => clock,
      log: silentLogger,
    });

    // Suspend while active
    mockRouter._addTetherSuspect(ip, { macAddress: mac });
    await processor();
    expect(mockRouter._inspect().users.get(session.routerUsername).disabled).toBe(true);

    // Advance 2 minutes -> session has now EXPIRED during suspension!
    mockRouter._clearTetherSuspects();
    clock = new Date(clock.getTime() + 120_000);
    const res = await processor();
    expect(res.restoredCount).toBe(0);
    expect(res.expiredWhileSuspendedCount).toBe(1);

    // Router user MUST remain disabled (never re-enabled!) and DB session is EXPIRED
    expect(mockRouter._inspect().users.get(session.routerUsername).disabled).toBe(true);
    const dbAfter = await prisma.session.findUnique({ where: { id: session.id } });
    expect(dbAfter.status).toBe('EXPIRED');
    expect(dbAfter.isSuspendedForTether).toBe(false);
  });

  it('renders tether banner on /portal while staying strictly under the 100 KB total page budget', async () => {
    const htmlRes = await fetch(`${baseUrl}/portal?mac=AA:BB:CC:DD:EE:01&ip=10.5.50.10`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('id="tether-banner"');
    expect(html).toContain(TETHER_CUSTOMER_MESSAGE);

    const cssRes = await fetch(`${baseUrl}/portal/portal.css`);
    const jsRes = await fetch(`${baseUrl}/portal/portal.js`);
    const logoRes = await fetch(`${baseUrl}/portal/logo.svg`);
    const sioClient = fs.readFileSync(
      path.join(PROJECT_ROOT, 'node_modules/socket.io/client-dist/socket.io.min.js'),
    );

    const totalBytes =
      Buffer.byteLength(html, 'utf8') +
      Buffer.byteLength(await cssRes.text(), 'utf8') +
      Buffer.byteLength(await jsRes.text(), 'utf8') +
      Buffer.byteLength(await logoRes.text(), 'utf8') +
      sioClient.length;

    expect(totalBytes).toBeLessThan(100 * 1024);
  });
});
