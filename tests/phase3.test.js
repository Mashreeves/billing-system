import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { io as createSocketClient } from 'socket.io-client';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://billing:test@localhost:5432/wifi_billing_test';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { loadConfig } = await import('../src/config/index.js');
const { formatRouterOsDuration, createMikrotikRouter } = await import(
  '../src/services/drivers/mikrotik.router.js'
);
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createRouterService } = await import('../src/services/router.js');
const { createSessionService } = await import('../src/services/session.service.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { createAuthorizeSessionProcessor } = await import('../src/jobs/authorize-session.js');
const { createProvisionProcessor } = await import('../src/jobs/workers/provision.worker.js');
const { createReconcileProcessor } = await import('../src/jobs/workers/reconcile.worker.js');
const { parseStkCallback } = await import('../src/lib/normalizers.js');
const { createApp } = await import('../src/app.js');
const { createRealtimeEmitter, initSocketServer } = await import('../src/sockets/index.js');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/**
 * In-memory Prisma double supporting both Phase 2 billing and Phase 3 session operations.
 */
function createFakePrisma({ packages = [] } = {}) {
  const state = {
    packages: new Map(packages.map((p) => [p.id, { ...p }])),
    customers: new Map(),
    transactions: new Map(),
    callbacks: new Map(),
    sessions: new Map(),
  };

  function hydrateSession(session, include) {
    if (!session) return null;
    const out = { ...session };
    if (include?.package) {
      const pkg = state.packages.get(session.packageId);
      out.package = pkg ? { ...pkg } : null;
    }
    return out;
  }

  const client = {
    _state: state,
    package: {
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
    },
    customer: {
      async upsert({ where, update, create }) {
        for (const customer of state.customers.values()) {
          if (customer.phone === where.phone) {
            Object.assign(customer, update, { updatedAt: new Date() });
            return { ...customer };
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
      async update({ where, data }) {
        const customer = state.customers.get(where.id);
        if (!customer) throw new Error('Customer not found');
        Object.assign(customer, data, { updatedAt: new Date() });
        return { ...customer };
      },
    },
    transaction: {
      async findFirst({ where }) {
        for (const tx of state.transactions.values()) {
          if (where.macAddress && tx.macAddress !== where.macAddress) continue;
          if (where.packageId && tx.packageId !== where.packageId) continue;
          if (where.status && tx.status !== where.status) continue;
          if (where.createdAt?.gte && tx.createdAt < where.createdAt.gte) continue;
          return { ...tx };
        }
        return null;
      },
      async findUnique({ where }) {
        let tx = null;
        if (where.id) {
          tx = state.transactions.get(where.id) || null;
        } else if (where.mpesaReceiptNumber) {
          for (const candidate of state.transactions.values()) {
            if (candidate.mpesaReceiptNumber === where.mpesaReceiptNumber) {
              tx = candidate;
              break;
            }
          }
        }
        if (!tx) return null;
        const pkg = state.packages.get(tx.packageId) || null;
        let session = null;
        for (const s of state.sessions.values()) {
          if (s.transactionId === tx.id) {
            session = { ...s };
            break;
          }
        }
        return { ...tx, package: pkg ? { ...pkg } : null, session };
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
          createdAt: new Date(),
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
        const created = {
          id: crypto.randomUUID(),
          transactionId: null,
          isDuplicate: false,
          receivedAt: new Date(),
          ...data,
        };
        state.callbacks.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const cb = state.callbacks.get(where.id);
        if (!cb) throw new Error('Callback not found');
        Object.assign(cb, data);
        return { ...cb };
      },
    },
    session: {
      async findUnique({ where, include }) {
        const s = state.sessions.get(where.id);
        return hydrateSession(s, include);
      },
      async findFirst({ where, include }) {
        const matches = [...state.sessions.values()]
          .filter((s) => {
            if (where.macAddress && s.macAddress !== where.macAddress) return false;
            if (where.status?.in && !where.status.in.includes(s.status)) return false;
            if (typeof where.status === 'string' && s.status !== where.status) return false;
            if (where.OR) {
              const matchedOr = where.OR.some((cond) => {
                if (cond.status && s.status !== cond.status) return false;
                if (cond.expiresAt?.gt && !(s.expiresAt && s.expiresAt > cond.expiresAt.gt)) return false;
                if (cond.expiresAt === null && s.expiresAt !== null) return false;
                return true;
              });
              if (!matchedOr) return false;
            }
            return true;
          })
          .sort((a, b) => b.createdAt - a.createdAt);

        return hydrateSession(matches[0] || null, include);
      },
      async findMany({ where, take }) {
        let rows = [...state.sessions.values()].filter((s) => {
          if (where.status && s.status !== where.status) return false;
          if (where.expiresAt?.lte && !(s.expiresAt && s.expiresAt <= where.expiresAt.lte)) return false;
          if (where.createdAt?.lte && !(s.createdAt <= where.createdAt.lte)) return false;
          if (where.provisionAttempts?.lt !== undefined && !(s.provisionAttempts < where.provisionAttempts.lt)) {
            return false;
          }
          return true;
        });
        if (take) rows = rows.slice(0, take);
        return rows.map((s) => ({ ...s }));
      },
      async create({ data }) {
        for (const existing of state.sessions.values()) {
          if (existing.transactionId === data.transactionId) {
            throw new Error('Unique constraint failed on sessions.transaction_id');
          }
        }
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
        const next = { ...data };
        if (next.provisionAttempts?.increment) {
          next.provisionAttempts = s.provisionAttempts + next.provisionAttempts.increment;
        }
        Object.assign(s, next, { updatedAt: new Date() });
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

describe('Phase 3: Router config, factory & drivers (MikroTik + Mock)', () => {
  it('fails fast when ROUTER_DRIVER=mikrotik without MikroTik credentials', () => {
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: 'development',
          DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
          REDIS_URL: 'redis://localhost:6379',
          ROUTER_DRIVER: 'mikrotik',
        }),
      /MIKROTIK_HOST/,
    );
  });

  it('formats RouterOS duration strings accurately', () => {
    assert.equal(formatRouterOsDuration(45), '45m');
    assert.equal(formatRouterOsDuration(60), '1h');
    assert.equal(formatRouterOsDuration(90), '1h30m');
    assert.equal(formatRouterOsDuration(1440), '1d');
    assert.equal(formatRouterOsDuration(10080), '7d');
    assert.equal(formatRouterOsDuration(1505), '1d1h5m');
  });

  it('selects mock or mikrotik driver via factory and rejects unknown drivers', () => {
    assert.equal(createRouterService({ driver: 'mock', log: silentLogger }).driverName, 'mock');
    assert.equal(createRouterService({ driver: 'mikrotik', log: silentLogger }).driverName, 'mikrotik');
    assert.throws(() => createRouterService({ driver: 'cisco', log: silentLogger }), /Unsupported ROUTER_DRIVER/);
  });

  it('mock router supports grant, idempotent re-grant, MAC binding update, and revoke', async () => {
    const mock = createMockRouter({ log: silentLogger });

    const granted = await mock.grantAccess({
      username: 'wf_user01',
      password: 'secret',
      macAddress: 'AA:BB:CC:DD:EE:01',
      ipAddress: '10.5.50.11',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
    });
    assert.ok(granted.routerUserId);
    assert.equal(granted.loggedInImmediately, true);
    assert.equal((await mock.listActiveSessions()).length, 1);

    const status = await mock.getStatus();
    assert.equal(status.driver, 'mock');
    assert.equal(status.activeUsersCount, 1);
    assert.equal(status.profilesCount, 4);

    // Update MAC binding (e.g. phone MAC randomization)
    const updated = await mock.updateDeviceBinding({
      routerUserId: granted.routerUserId,
      username: 'wf_user01',
      oldMacAddress: 'AA:BB:CC:DD:EE:01',
      newMacAddress: 'AA:BB:CC:DD:EE:99',
      ipAddress: '10.5.50.99',
    });
    assert.equal(updated.loggedInImmediately, true);
    const active = await mock.listActiveSessions();
    assert.equal(active[0].macAddress, 'AA:BB:CC:DD:EE:99');
    assert.equal(active[0].address, '10.5.50.99');

    // Revoke disconnects active and deletes user
    const revoked = await mock.revokeAccess({
      routerUserId: granted.routerUserId,
      username: 'wf_user01',
      macAddress: 'AA:BB:CC:DD:EE:99',
    });
    assert.equal(revoked.disconnectedActiveCount, 1);
    assert.equal(revoked.removedUser, true);
    assert.equal((await mock.listActiveSessions()).length, 0);
  });

  it('MikroTik driver issues exact RouterOS commands, handles idempotent retries, and always closes connections', async () => {
    const commands = [];
    const users = new Map();
    const actives = new Map();
    let connectCount = 0;
    let closeCount = 0;
    let failActiveLogin = false;

    const fakeApiFactory = () => ({
      async connect() {
        connectCount += 1;
      },
      async close() {
        closeCount += 1;
      },
      async write(cmd, params = []) {
        commands.push({ cmd, params });

        if (cmd === '/ip/hotspot/user/print') {
          const nameFilter = params.find((p) => p.startsWith('?name='))?.slice(6);
          const idFilter = params.find((p) => p.startsWith('?.id='))?.slice(5);
          return [...users.values()].filter(
            (u) => (!nameFilter || u.name === nameFilter) && (!idFilter || u['.id'] === idFilter),
          );
        }
        if (cmd === '/ip/hotspot/user/add') {
          const name = params.find((p) => p.startsWith('=name=')).slice(6);
          const id = `*U${users.size + 1}`;
          users.set(id, { '.id': id, name, params });
          return [{ ret: id }];
        }
        if (cmd === '/ip/hotspot/user/set') {
          const id = params.find((p) => p.startsWith('=.id=')).slice(5);
          const existing = users.get(id);
          if (existing) existing.params = params;
          return [];
        }
        if (cmd === '/ip/hotspot/user/remove') {
          const id = params.find((p) => p.startsWith('=.id=')).slice(5);
          users.delete(id);
          return [];
        }
        if (cmd === '/ip/hotspot/active/login') {
          if (failActiveLogin) throw new Error('host not found');
          const user = params.find((p) => p.startsWith('=user=')).slice(6);
          const id = `*A${actives.size + 1}`;
          actives.set(id, { '.id': id, user });
          return [];
        }
        if (cmd === '/ip/hotspot/active/print') {
          const userFilter = params.find((p) => p.startsWith('?user='))?.slice(6);
          return [...actives.values()].filter((a) => !userFilter || a.user === userFilter);
        }
        if (cmd === '/ip/hotspot/active/remove') {
          const id = params.find((p) => p.startsWith('=.id=')).slice(5);
          actives.delete(id);
          return [];
        }
        return [];
      },
    });

    const mikrotik = createMikrotikRouter({
      routerConfig: {
        host: '192.168.88.1',
        port: 8728,
        user: 'billing-api',
        password: 'secret',
        tls: false,
        timeoutSeconds: 10,
        hotspotServer: 'hotspot1',
      },
      createApiClient: fakeApiFactory,
      log: silentLogger,
    });

    // 1. Initial grant creates user with profile, limit-uptime, and data cap
    const first = await mikrotik.grantAccess({
      username: 'wf_mt01',
      password: 'pw1',
      macAddress: 'AA:BB:CC:DD:EE:10',
      ipAddress: '10.5.50.10',
      profileName: 'pkg-1day-10m',
      durationMinutes: 1440,
      dataLimitMb: 500,
      comment: 'session:s1|tx:t1',
    });

    assert.equal(first.routerUserId, '*U1');
    assert.equal(first.loggedInImmediately, true);

    const addCall = commands.find((c) => c.cmd === '/ip/hotspot/user/add');
    assert.ok(addCall.params.includes('=server=hotspot1'));
    assert.ok(addCall.params.includes('=profile=pkg-1day-10m'));
    assert.ok(addCall.params.includes('=limit-uptime=1d'));
    assert.ok(addCall.params.includes(`=limit-bytes-total=${500 * 1024 * 1024}`));

    // 2. Retry grant updates existing user idempotently even if active login fails
    failActiveLogin = true;
    const retry = await mikrotik.grantAccess({
      username: 'wf_mt01',
      password: 'pw1',
      macAddress: 'AA:BB:CC:DD:EE:10',
      ipAddress: '10.5.50.10',
      profileName: 'pkg-1day-10m',
      durationMinutes: 1440,
    });
    assert.equal(retry.routerUserId, '*U1');
    assert.equal(retry.loggedInImmediately, false);
    assert.ok(commands.some((c) => c.cmd === '/ip/hotspot/user/set'));

    // 3. Reconnect updates ONLY mac-address (preserves RouterOS uptime)
    failActiveLogin = false;
    await mikrotik.updateDeviceBinding({
      routerUserId: '*U1',
      username: 'wf_mt01',
      password: 'pw1',
      oldMacAddress: 'AA:BB:CC:DD:EE:10',
      newMacAddress: 'AA:BB:CC:DD:EE:20',
      ipAddress: '10.5.50.20',
    });
    const lastSet = commands.filter((c) => c.cmd === '/ip/hotspot/user/set').at(-1);
    assert.ok(lastSet.params.includes('=mac-address=AA:BB:CC:DD:EE:20'));
    assert.equal(lastSet.params.some((p) => p.startsWith('=limit-uptime=')), false);

    // 4. Revoke disconnects active and deletes user
    const revoked = await mikrotik.revokeAccess({ routerUserId: '*U1', username: 'wf_mt01' });
    assert.equal(revoked.disconnectedActiveCount, 1);
    assert.equal(revoked.removedUser, true);
    assert.equal(connectCount, closeCount);
  });
});

describe('Phase 3: Session service, retry resilience & reconciliation', () => {
  const pkgId = '11111111-1111-4111-8111-111111111111';
  const samplePkg = {
    id: pkgId,
    code: '1HR',
    name: '1 Hour Express',
    priceKes: 10,
    durationMinutes: 60,
    dataLimitMb: null,
    downloadSpeedKbps: 5120,
    uploadSpeedKbps: 2048,
    routerProfileName: 'pkg-1hr-5m',
    isActive: true,
  };

  it('recovers from transient router failure without touching PAID Transaction state', async () => {
    const fakePrisma = createFakePrisma({ packages: [samplePkg] });
    const mockRouter = createMockRouter({ log: silentLogger });
    const events = [];
    const realtime = {
      emitPaymentUpdated() {},
      emitSessionProvisioning() {},
      emitSessionActive(txId, payload) {
        events.push({ event: 'session:active', txId, payload });
      },
      emitSessionExpired(txId, payload) {
        events.push({ event: 'session:expired', txId, payload });
      },
    };

    const billing = createBillingService({
      prismaClient: fakePrisma,
      mpesa: {
        parseStkCallback,
        async initiateStkPush() {
          return {
            merchantRequestId: 'mr-1',
            checkoutRequestId: 'ws_CO_RETRY_1',
            responseCode: '0',
            responseDescription: 'Accepted',
            customerMessage: 'Enter PIN',
          };
        },
      },
      queues: { async enqueueAuthorizeSession() {} },
      realtime,
      log: silentLogger,
    });

    const authorizeProcessor = createAuthorizeSessionProcessor({
      prismaClient: fakePrisma,
      router: mockRouter,
      realtime,
      log: silentLogger,
    });

    const sessions = createSessionService({
      prismaClient: fakePrisma,
      router: mockRouter,
      queues: { async enqueueProvisionSession() {} },
      realtime,
      log: silentLogger,
    });

    const init = await billing.initiatePayment({
      packageId: pkgId,
      phone: '254712345678',
      mac: 'AA:BB:CC:DD:EE:11',
      ipAddress: '10.5.50.11',
    });

    await billing.handleMpesaCallback({
      rawPayload: {
        Body: {
          stkCallback: {
            MerchantRequestID: 'mr-1',
            CheckoutRequestID: init.checkoutRequestId,
            ResultCode: 0,
            ResultDesc: 'Success',
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: 10 },
                { Name: 'MpesaReceiptNumber', Value: 'RETRYRCPT1' },
                { Name: 'PhoneNumber', Value: 254712345678 },
              ],
            },
          },
        },
      },
    });

    // Simulate router outage on attempt 1
    mockRouter._failNextGrant(new Error('Router link unreachable'));
    await assert.rejects(
      () => authorizeProcessor({ data: { transactionId: init.transactionId } }),
      /Router link unreachable/,
    );

    const createdSession = [...fakePrisma._state.sessions.values()][0];

    // Transaction MUST remain PAID; Session stays PROVISIONING with error recorded
    const txAfterFail = fakePrisma._state.transactions.get(init.transactionId);
    const sessionAfterFail = fakePrisma._state.sessions.get(createdSession.id);
    assert.equal(txAfterFail.status, 'PAID');
    assert.equal(sessionAfterFail.status, 'PROVISIONING');
    assert.equal(sessionAfterFail.provisionAttempts, 1);
    assert.match(sessionAfterFail.provisionError, /Router link unreachable/);

    // Attempt 2 succeeds cleanly
    const provisionWorkerFn = createProvisionProcessor({ sessions, log: silentLogger });
    const res = await provisionWorkerFn({
      id: 'job-1',
      data: { sessionId: createdSession.id, transactionId: init.transactionId },
    });
    assert.equal(res.provisioned, true);

    const sessionActive = fakePrisma._state.sessions.get(createdSession.id);
    assert.equal(sessionActive.status, 'ACTIVE');
    assert.equal(sessionActive.provisionError, null);
    assert.equal(sessionActive.provisionAttempts, 2);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'session:active');

    // Duplicate provision run is idempotent
    const replay = await sessions.provisionSession(createdSession.id);
    assert.equal(replay.skipped, true);
    assert.equal(replay.reason, 'already_active');
  });

  it('reconciliation expires elapsed sessions, cleans router, and self-heals stuck PROVISIONING sessions', async () => {
    const fakePrisma = createFakePrisma({ packages: [samplePkg] });
    const mockRouter = createMockRouter({ log: silentLogger });
    const recoveredJobs = [];
    const expiredEvents = [];

    const sessions = createSessionService({
      prismaClient: fakePrisma,
      router: mockRouter,
      queues: {
        async enqueueProvisionSession(payload) {
          recoveredJobs.push(payload);
        },
      },
      realtime: {
        emitSessionActive() {},
        emitSessionExpired(txId, payload) {
          expiredEvents.push({ txId, payload });
        },
      },
      log: silentLogger,
    });

    // Seed an ACTIVE session whose expiresAt is already in the past
    const expiredSession = await fakePrisma.session.create({
      data: {
        transactionId: 'tx-expired-1',
        customerId: 'cust-1',
        packageId: pkgId,
        macAddress: 'AA:BB:CC:DD:EE:55',
        routerUsername: 'wf_expired1',
        routerPassword: 'pw',
        routerProfileName: 'pkg-1hr-5m',
        durationMinutes: 60,
        status: 'ACTIVE',
        startsAt: new Date(Date.now() - 120 * 60_000),
        expiresAt: new Date(Date.now() - 5 * 60_000),
      },
    });
    await mockRouter.grantAccess({
      username: 'wf_expired1',
      password: 'pw',
      macAddress: 'AA:BB:CC:DD:EE:55',
      ipAddress: '10.5.50.55',
      profileName: 'pkg-1hr-5m',
      durationMinutes: 60,
    });

    // Seed an orphaned PROVISIONING session older than 60s
    const stuckSession = await fakePrisma.session.create({
      data: {
        transactionId: 'tx-stuck-1',
        customerId: 'cust-2',
        packageId: pkgId,
        macAddress: 'AA:BB:CC:DD:EE:66',
        routerUsername: 'wf_stuck1',
        routerPassword: 'pw',
        routerProfileName: 'pkg-1hr-5m',
        durationMinutes: 60,
        status: 'PROVISIONING',
        createdAt: new Date(Date.now() - 120_000),
      },
    });

    const reconcileWorkerFn = createReconcileProcessor({ sessions, log: silentLogger });
    const summary = await reconcileWorkerFn();

    assert.equal(summary.expiredCount, 1);
    assert.equal(summary.recoveredCount, 1);
    assert.equal(fakePrisma._state.sessions.get(expiredSession.id).status, 'EXPIRED');
    assert.equal(mockRouter._inspect().users.has('wf_expired1'), false);
    assert.equal(expiredEvents.length, 1);
    assert.deepEqual(recoveredJobs[0], { sessionId: stuckSession.id, transactionId: 'tx-stuck-1' });
  });
});

describe('Phase 3: Session HTTP endpoints & full payment-to-access end-to-end flow', () => {
  const pkgId = '11111111-1111-4111-8111-111111111111';
  const callbackSecret = 'phase3-webhook-secret';

  let server;
  let ioServer;
  let baseUrl;
  let mockRouter;

  before(async () => {
    const fakePrisma = createFakePrisma({
      packages: [
        {
          id: pkgId,
          code: '1DAY',
          name: '24 Hour Pass',
          priceKes: 50,
          durationMinutes: 1440,
          dataLimitMb: null,
          downloadSpeedKbps: 10240,
          uploadSpeedKbps: 5120,
          routerProfileName: 'pkg-1day-10m',
          isActive: true,
        },
      ],
    });

    mockRouter = createMockRouter({ log: silentLogger });
    const realtime = createRealtimeEmitter(() => ioServer);

    const authorizeProcessor = createAuthorizeSessionProcessor({
      prismaClient: fakePrisma,
      router: mockRouter,
      realtime,
      log: silentLogger,
    });

    let sessionService;
    const inlineQueues = {
      async enqueueAuthorizeSession({ transactionId }) {
        setImmediate(() => {
          authorizeProcessor({ data: { transactionId } }).catch(() => {});
        });
      },
      async enqueueProvisionSession({ sessionId }) {
        setImmediate(() => {
          sessionService.provisionSession(sessionId).catch(() => {});
        });
      },
    };

    sessionService = createSessionService({
      prismaClient: fakePrisma,
      router: mockRouter,
      queues: inlineQueues,
      realtime,
      log: silentLogger,
    });

    const billingService = createBillingService({
      prismaClient: fakePrisma,
      mpesa: {
        parseStkCallback,
        async initiateStkPush() {
          return {
            merchantRequestId: 'mr-e2e-3',
            checkoutRequestId: 'ws_CO_E2E_3',
            responseCode: '0',
            responseDescription: 'Accepted',
            customerMessage: 'Enter PIN',
          };
        },
      },
      queues: inlineQueues,
      realtime,
      mpesaConfig: { stkQueryDelayMs: 45_000, stkPendingTimeoutMs: 180_000 },
      log: silentLogger,
    });

    const app = createApp({
      billingService,
      sessionService,
      mpesaConfig: { callbackSecret, callbackAllowedIps: [] },
    });

    server = http.createServer(app);
    ioServer = initSocketServer(server, { corsOrigins: '*', log: silentLogger });

    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => ioServer.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('validates MAC on GET /api/sessions/current and returns null when no session exists', async () => {
    const badRes = await fetch(`${baseUrl}/api/sessions/current?mac=00:00:00:00:00:00`);
    assert.equal(badRes.status, 400);

    const emptyRes = await fetch(`${baseUrl}/api/sessions/current?mac=aa-bb-cc-dd-ee-01`);
    const emptyBody = await emptyRes.json();
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyBody.data, null);
  });

  it('runs complete payment -> provision -> Socket.IO session:active -> current check -> MAC-change reconnect', async () => {
    // 1. Start STK Push
    const initRes = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: pkgId,
        phone: '0712345678',
        macAddress: 'AA:BB:CC:DD:EE:21',
        ipAddress: '10.5.50.21',
      }),
    });
    const initBody = await initRes.json();
    assert.equal(initRes.status, 202);
    const { transactionId, checkoutRequestId, socketToken } = initBody.data;
    assert.ok(socketToken);

    // 2. Subscribe via Socket.IO with signed socketToken and wait for full PAID -> PROVISIONING -> ACTIVE progression
    const socket = createSocketClient(baseUrl, { transports: ['websocket'] });
    const liveEvents = [];

    try {
      await new Promise((resolve, reject) => {
        socket.on('connect', resolve);
        socket.on('connect_error', reject);
      });

      const subAck = await new Promise((resolve) => {
        socket.emit('transaction:subscribe', { transactionId, socketToken }, resolve);
      });
      assert.equal(subAck.ok, true);

      const activePromise = new Promise((resolve) => {
        socket.on('payment:updated', (data) => liveEvents.push({ event: 'payment:updated', data }));
        socket.on('session:provisioning', (data) =>
          liveEvents.push({ event: 'session:provisioning', data }),
        );
        socket.on('session:active', (data) => {
          liveEvents.push({ event: 'session:active', data });
          resolve(data);
        });
      });

      // 3. Deliver M-Pesa PAID callback
      const cbRes = await fetch(
        `${baseUrl}/api/mpesa/callback/${encodeURIComponent(callbackSecret)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            Body: {
              stkCallback: {
                MerchantRequestID: 'mr-e2e-3',
                CheckoutRequestID: checkoutRequestId,
                ResultCode: 0,
                ResultDesc: 'Success',
                CallbackMetadata: {
                  Item: [
                    { Name: 'Amount', Value: 50 },
                    { Name: 'MpesaReceiptNumber', Value: 'QGRPHASE3OK' },
                    { Name: 'PhoneNumber', Value: 254712345678 },
                  ],
                },
              },
            },
          }),
        },
      );
      assert.equal(cbRes.status, 200);

      const activeEvent = await activePromise;
      assert.equal(activeEvent.status, 'ACTIVE');
      assert.equal(activeEvent.loggedInImmediately, true);
      assert.ok(activeEvent.routerLogin.username);
      assert.ok(activeEvent.routerLogin.password);

      // 4. Current session lookup by original MAC returns ACTIVE session (without routerPassword)
      const currentRes = await fetch(`${baseUrl}/api/sessions/current?mac=aa:bb:cc:dd:ee:21`);
      const currentBody = await currentRes.json();
      assert.equal(currentRes.status, 200);
      assert.equal(currentBody.data.status, 'ACTIVE');
      assert.ok(currentBody.data.remainingSeconds > 0);
      assert.equal(currentBody.data.routerPassword, undefined);

      // 5. Legacy /api/sessions/reconnect enforces R1: rejects mismatched phone (403), blocks cross-MAC bypass (409 -> SMS OTP required), and allows verified same-MAC recovery (200)
      const wrongPhoneRes = await fetch(`${baseUrl}/api/sessions/reconnect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mpesaReceiptNumber: 'qgrphase3ok',
          phone: '0799999999',
          macAddress: 'AA:BB:CC:DD:EE:99',
        }),
      });
      assert.equal(wrongPhoneRes.status, 403);

      const crossMacRes = await fetch(`${baseUrl}/api/sessions/reconnect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mpesaReceiptNumber: 'qgrphase3ok',
          phone: '0712345678',
          macAddress: 'AA:BB:CC:DD:EE:99',
          ipAddress: '10.5.50.99',
        }),
      });
      const crossMacBody = await crossMacRes.json();
      assert.equal(crossMacRes.status, 409);
      assert.equal(crossMacBody.error.code, 'SESSION_BOUND_TO_OTHER_DEVICE');
      assert.equal(crossMacBody.data, undefined);

      // Same-MAC verified receipt reconnect still returns CONNECTED + routerLogin
      const sameMacRes = await fetch(`${baseUrl}/api/sessions/reconnect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mpesaReceiptNumber: 'qgrphase3ok',
          phone: '0712345678',
          macAddress: 'AA:BB:CC:DD:EE:21',
          ipAddress: '10.5.50.21',
        }),
      });
      const sameMacBody = await sameMacRes.json();
      assert.equal(sameMacRes.status, 200);
      assert.equal(sameMacBody.data.macAddress, 'AA:BB:CC:DD:EE:21');
      assert.equal(sameMacBody.data.status, 'ACTIVE');
      assert.equal(sameMacBody.data.expiresAt, currentBody.data.expiresAt);
      assert.ok(sameMacBody.data.routerLogin.username);

      // Confirm mock router still binds the original MAC (no unauthorized cross-MAC hijack)
      const routerActive = await mockRouter.listActiveSessions();
      assert.equal(routerActive.length, 1);
      assert.equal(routerActive[0].macAddress, 'AA:BB:CC:DD:EE:21');
    } finally {
      socket.disconnect();
    }
  });
});
