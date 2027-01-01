import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { io as createSocketClient } from 'socket.io-client';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://billing:test@localhost:5432/wifi_billing_test';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const {
  normalizeKenyanPhone,
  parseDarajaTransactionDate,
  parseStkCallback,
} = await import('../src/lib/normalizers.js');
const { createMpesaService } = await import('../src/services/mpesa.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createAuthorizeSessionProcessor } = await import('../src/jobs/authorize-session.js');
const { createReconcilePendingProcessor } = await import('../src/jobs/reconcile-pending.js');
const { createApp } = await import('../src/app.js');
const { createRealtimeEmitter, initSocketServer } = await import('../src/sockets/index.js');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const CALLBACK_SECRET = 'very-long-random-callback-secret-token-2026';
const PKG_ID = '11111111-1111-4111-8111-111111111111';

function createInMemoryPrisma(packages) {
  const state = {
    packages: new Map(packages.map((p) => [p.id, { ...p }])),
    customers: new Map(),
    transactions: new Map(),
    callbacks: new Map(),
    sessions: new Map(),
  };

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
          if (where.createdAt?.gte && tx.createdAt < where.createdAt.gte) continue;
          return { ...tx };
        }
        return null;
      },
      async findMany({ where, take }) {
        let rows = [...state.transactions.values()].filter((tx) => {
          if (where.status && tx.status !== where.status) return false;
          if (where.checkoutRequestId?.not === null && tx.checkoutRequestId === null) return false;
          if (where.createdAt?.lte && !(tx.createdAt <= where.createdAt.lte)) return false;
          return true;
        });
        rows.sort((a, b) => a.createdAt - b.createdAt);
        if (take) rows = rows.slice(0, take);
        return rows.map((tx) => ({ ...tx }));
      },
      async findUnique({ where }) {
        const tx = state.transactions.get(where.id);
        if (!tx) return null;
        const pkg = state.packages.get(tx.packageId) || null;
        const session = [...state.sessions.values()].find((s) => s.transactionId === tx.id) || null;
        return { ...tx, package: pkg ? { ...pkg } : null, session: session ? { ...session } : null };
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
      async findFirst({ where }) {
        for (const s of state.sessions.values()) {
          if (where.macAddress && s.macAddress !== where.macAddress) continue;
          if (where.OR) {
            const matched = where.OR.some((cond) => {
              if (cond.status && s.status !== cond.status) return false;
              if (cond.expiresAt?.gt && !(s.expiresAt && s.expiresAt > cond.expiresAt.gt)) return false;
              if (cond.expiresAt === null && s.expiresAt !== null) return false;
              return true;
            });
            if (!matched) continue;
          }
          return { ...s };
        }
        return null;
      },
      async create({ data }) {
        for (const existing of state.sessions.values()) {
          if (existing.transactionId === data.transactionId) {
            const err = new Error('Unique constraint failed on sessions.transaction_id');
            err.code = 'P2002';
            throw err;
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

function makeDarajaCallback({
  checkoutRequestId,
  resultCode = 0,
  resultDesc = 'The service request is processed successfully.',
  amount = 50,
  receipt = 'QGR7X8Y9Z0',
  phone = 254712345678,
  transactionDate = 20261129164500,
}) {
  const stkCallback = {
    MerchantRequestID: '29115-34620561-1',
    CheckoutRequestID: checkoutRequestId,
    ResultCode: resultCode,
    ResultDesc: resultDesc,
  };

  if (resultCode === 0) {
    stkCallback.CallbackMetadata = {
      Item: [
        { Name: 'Amount', Value: amount },
        { Name: 'MpesaReceiptNumber', Value: receipt },
        { Name: 'TransactionDate', Value: transactionDate },
        { Name: 'PhoneNumber', Value: phone },
      ],
    };
  }

  return { Body: { stkCallback } };
}

describe('Phone normalization & Daraja date parsing', () => {
  it('normalizes Kenyan 07xx and 01xx formats to 254XXXXXXXXX and rejects invalid numbers', () => {
    expect(normalizeKenyanPhone('0712345678')).toBe('254712345678');
    expect(normalizeKenyanPhone('+254 712 345 678')).toBe('254712345678');
    expect(normalizeKenyanPhone('254712345678')).toBe('254712345678');
    expect(normalizeKenyanPhone('712345678')).toBe('254712345678');
    expect(normalizeKenyanPhone('0112345678')).toBe('254112345678');
    expect(normalizeKenyanPhone('+254112345678')).toBe('254112345678');

    expect(normalizeKenyanPhone('0612345678')).toBeNull();
    expect(normalizeKenyanPhone('25471234')).toBeNull();
    expect(normalizeKenyanPhone('abc')).toBeNull();
    expect(normalizeKenyanPhone('')).toBeNull();
  });

  it('parses Daraja EAT TransactionDate into exact UTC Date', () => {
    const parsed = parseDarajaTransactionDate(20261129164500);
    expect(parsed).toBeInstanceOf(Date);
    expect(parsed.toISOString()).toBe('2026-11-29T13:45:00.000Z');
    expect(parseDarajaTransactionDate('bad')).toBeNull();
  });
});

describe('M-Pesa Daraja service (services/mpesa.js)', () => {
  it('caches OAuth token in memory and sends CallBackURL using MPESA_CALLBACK_BASE_URL + secret', async () => {
    let oauthCalls = 0;
    let capturedStkBody = null;

    const fakeHttp = {
      async get() {
        oauthCalls += 1;
        return { data: { access_token: 'secret-token-xyz', expires_in: '3599' } };
      },
      async post(_url, body) {
        capturedStkBody = body;
        return {
          data: {
            MerchantRequestID: 'mr-1',
            CheckoutRequestID: 'ws_CO_001',
            ResponseCode: '0',
            ResponseDescription: 'Success',
            CustomerMessage: 'Enter M-Pesa PIN',
          },
        };
      },
    };

    const mpesa = createMpesaService({
      mpesaConfig: {
        env: 'sandbox',
        baseUrl: 'https://sandbox.safaricom.co.ke',
        consumerKey: 'ck',
        consumerSecret: 'cs',
        transactionType: 'CustomerPayBillOnline',
        shortcode: '174379',
        partyB: '174379',
        passkey: 'pk',
        callbackBaseUrl: 'https://demo.ngrok-free.app',
        callbackSecret: CALLBACK_SECRET,
        httpTimeoutMs: 5000,
      },
      httpClient: fakeHttp,
      cache: null,
      log: silentLogger,
    });

    await mpesa.initiateStkPush({
      phone: '254712345678',
      amountKes: 50,
      accountReference: '1DAY',
      transactionDesc: '24 Hour Pass',
    });
    await mpesa.getAccessToken();

    expect(oauthCalls).toBe(1);
    expect(capturedStkBody.CallBackURL).toBe(
      `https://demo.ngrok-free.app/api/mpesa/callback/${CALLBACK_SECRET}`,
    );
    expect(capturedStkBody.Amount).toBe(50);
  });
});

describe('M-Pesa STK Push, Callbacks, Idempotency, Jobs & Live Socket.IO', () => {
  let server;
  let ioServer;
  let baseUrl;
  let fakePrisma;
  let mockRouter;
  let billing;
  let authorizeProcessor;
  let authorizeJobsEnqueued;
  let stkCounter;

  beforeAll(async () => {
    fakePrisma = createInMemoryPrisma([
      {
        id: PKG_ID,
        code: '1DAY',
        name: '24 Hour Pass',
        priceKes: 50,
        durationMinutes: 1440,
        dataLimitMb: null,
        routerProfileName: 'pkg-1day-10m',
        isActive: true,
      },
    ]);

    mockRouter = createMockRouter({ log: silentLogger });
    authorizeJobsEnqueued = [];
    stkCounter = 0;

    const realtime = createRealtimeEmitter(() => ioServer);
    authorizeProcessor = createAuthorizeSessionProcessor({
      prismaClient: fakePrisma,
      router: mockRouter,
      realtime,
      log: silentLogger,
    });

    const inlineQueues = {
      async enqueueAuthorizeSession({ transactionId }) {
        authorizeJobsEnqueued.push(transactionId);
        // Simulate BullMQ running jobs/authorize-session.js right after DB commit
        setImmediate(() => {
          authorizeProcessor({ data: { transactionId } }).catch(() => {});
        });
      },
    };

    billing = createBillingService({
      prismaClient: fakePrisma,
      mpesa: {
        parseStkCallback,
        async initiateStkPush({ amountKes }) {
          stkCounter += 1;
          // Verify Transaction row was ALREADY persisted as PENDING before calling Daraja
          expect(fakePrisma._state.transactions.size).toBeGreaterThanOrEqual(1);
          expect(amountKes).toBe(50);
          return {
            merchantRequestId: `mr-${stkCounter}`,
            checkoutRequestId: `ws_CO_VITEST_${stkCounter}`,
            responseCode: '0',
            responseDescription: 'Accepted',
            customerMessage: 'Enter PIN',
          };
        },
      },
      queues: inlineQueues,
      realtime,
      log: silentLogger,
    });

    const app = createApp({
      billingService: billing,
      mpesaConfig: {
        callbackSecret: CALLBACK_SECRET,
        callbackAllowedIps: [],
      },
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

  beforeEach(() => {
    fakePrisma._state.transactions.clear();
    fakePrisma._state.callbacks.clear();
    fakePrisma._state.sessions.clear();
    fakePrisma._state.customers.clear();
    mockRouter._reset();
    authorizeJobsEnqueued.length = 0;
  });

  afterAll(async () => {
    await new Promise((resolve) => ioServer.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('ignores client-sent amount on /stk-push, uses DB package price, and returns { transactionId }', async () => {
    const res = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: PKG_ID,
        phone: '0712345678',
        mac: 'aa-bb-cc-dd-ee-01',
        amount: 1, // Attempted price tampering — MUST be ignored
      }),
    });

    const body = await res.json();
    expect(res.status).toBe(202);
    expect(body.transactionId).toBeTruthy();

    const stored = fakePrisma._state.transactions.get(body.transactionId);
    expect(stored.amountKes).toBe(50);
    expect(stored.phone).toBe('254712345678');
    expect(stored.macAddress).toBe('AA:BB:CC:DD:EE:01');
    expect(stored.status).toBe('PENDING');
    expect(stored.checkoutRequestId).toMatch(/^ws_CO_VITEST_/);
  });

  it('rejects callbacks with an invalid secret (401)', async () => {
    const res = await fetch(`${baseUrl}/api/mpesa/callback/invalid-forged-secret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Body: { stkCallback: { ResultCode: 0 } } }),
    });

    expect(res.status).toBe(401);
    expect(fakePrisma._state.callbacks.size).toBe(0);
  });

  it('processes successful callback, creates ACTIVE session via mock router, emits Socket.IO to transactionId room, and returns session on status poll', async () => {
    const initRes = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: PKG_ID,
        phone: '0711223344',
        mac: 'AA:BB:CC:DD:EE:02',
      }),
    });
    const { transactionId, socketToken, data: initData } = await initRes.json();
    expect(socketToken).toBeTruthy();

    const socket = createSocketClient(baseUrl, { transports: ['websocket'] });
    const received = [];

    try {
      await new Promise((resolve, reject) => {
        socket.on('connect', resolve);
        socket.on('connect_error', reject);
      });

      // Unauthenticated subscribe must be rejected
      const badAck = await new Promise((resolve) => {
        socket.emit('transaction:subscribe', { transactionId }, resolve);
      });
      expect(badAck.ok).toBe(false);

      const ack = await new Promise((resolve) => {
        socket.emit('transaction:subscribe', { transactionId, socketToken }, resolve);
      });
      expect(ack).toEqual({ ok: true, room: transactionId });

      const activePromise = new Promise((resolve) => {
        socket.on('payment:updated', (d) => received.push({ event: 'payment:updated', d }));
        socket.on('session:active', (d) => {
          received.push({ event: 'session:active', d });
          resolve(d);
        });
      });

      const cbRes = await fetch(`${baseUrl}/api/mpesa/callback/${CALLBACK_SECRET}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          makeDarajaCallback({
            checkoutRequestId: initData.checkoutRequestId,
            resultCode: 0,
            amount: 50,
            receipt: 'QGRSUCCESS1',
            phone: 254711223344,
            transactionDate: 20261129164500,
          }),
        ),
      });

      expect(cbRes.status).toBe(200);
      expect(await cbRes.json()).toEqual({ ResultCode: 0, ResultDesc: 'Accepted' });

      const activeData = await activePromise;
      expect(activeData.status).toBe('ACTIVE');
      expect(received[0].event).toBe('payment:updated');
      expect(received[0].d.status).toBe('PAID');

      // Raw callback stored
      expect(fakePrisma._state.callbacks.size).toBe(1);

      // Transaction saved receipt, phone, verified amount, and parsed TransactionDate
      const tx = fakePrisma._state.transactions.get(transactionId);
      expect(tx.status).toBe('PAID');
      expect(tx.mpesaReceiptNumber).toBe('QGRSUCCESS1');
      expect(tx.paidAt.toISOString()).toBe('2026-11-29T13:45:00.000Z');

      // Exactly 1 ACTIVE Session created and granted on mock router
      expect(fakePrisma._state.sessions.size).toBe(1);
      expect(mockRouter._inspect().users.size).toBe(1);

      // Polling endpoint returns PAID + session details
      const statusRes = await fetch(`${baseUrl}/api/payments/${transactionId}/status`);
      const statusBody = await statusRes.json();
      expect(statusRes.status).toBe(200);
      expect(statusBody.status).toBe('PAID');
      expect(statusBody.session.status).toBe('ACTIVE');
      expect(statusBody.session.startsAt).toBeTruthy();
      expect(statusBody.session.expiresAt).toBeTruthy();
    } finally {
      socket.disconnect();
    }
  });

  it('marks Transaction FAILED on non-zero ResultCode without creating a Session', async () => {
    const initRes = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: PKG_ID,
        phone: '0722334455',
        mac: 'AA:BB:CC:DD:EE:03',
      }),
    });
    const { transactionId, data: initData } = await initRes.json();

    const cbRes = await fetch(`${baseUrl}/api/mpesa/callback/${CALLBACK_SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        makeDarajaCallback({
          checkoutRequestId: initData.checkoutRequestId,
          resultCode: 1032,
          resultDesc: 'Request cancelled by user',
        }),
      ),
    });

    expect(cbRes.status).toBe(200);
    expect(await cbRes.json()).toEqual({ ResultCode: 0, ResultDesc: 'Accepted' });

    const tx = fakePrisma._state.transactions.get(transactionId);
    expect(tx.status).toBe('FAILED');
    expect(tx.resultCode).toBe(1032);
    expect(tx.resultDesc).toBe('Request cancelled by user');
    expect(fakePrisma._state.callbacks.size).toBe(1);
    expect(fakePrisma._state.sessions.size).toBe(0);
    expect(authorizeJobsEnqueued.length).toBe(0);
  });

  it('handles duplicate callbacks idempotently: stores both raw payloads and NEVER creates two sessions', async () => {
    const initRes = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: PKG_ID,
        phone: '0733445566',
        mac: 'AA:BB:CC:DD:EE:04',
      }),
    });
    const { transactionId, data: initData } = await initRes.json();

    const payload = makeDarajaCallback({
      checkoutRequestId: initData.checkoutRequestId,
      resultCode: 0,
      amount: 50,
      receipt: 'QGRDUP01',
    });

    const first = await fetch(`${baseUrl}/api/mpesa/callback/${CALLBACK_SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(200);

    // Wait briefly for inline authorize-session job to complete
    await new Promise((r) => setTimeout(r, 40));

    // Replay exact same callback
    const second = await fetch(`${baseUrl}/api/mpesa/callback/${CALLBACK_SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ResultCode: 0, ResultDesc: 'Accepted' });

    // Both raw callbacks archived; second flagged duplicate; still 1 authorize job & 1 session!
    const callbacks = [...fakePrisma._state.callbacks.values()];
    expect(callbacks.length).toBe(2);
    expect(callbacks[0].isDuplicate).toBe(false);
    expect(callbacks[1].isDuplicate).toBe(true);
    expect(authorizeJobsEnqueued.length).toBe(1);
    expect(fakePrisma._state.sessions.size).toBe(1);

    // Even re-running authorize-session directly is strictly idempotent
    const secondRun = await authorizeProcessor({ data: { transactionId } });
    expect(secondRun.skipped).toBe(true);
    expect(fakePrisma._state.sessions.size).toBe(1);
  });

  it('rejects amount mismatch (both underpayment and overpayment) without granting access', async () => {
    // Underpayment: paid 10 KES for 50 KES package
    const res1 = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: PKG_ID,
        phone: '0744556677',
        mac: 'AA:BB:CC:DD:EE:05',
      }),
    });
    const tx1 = await res1.json();

    const cb1 = await fetch(`${baseUrl}/api/mpesa/callback/${CALLBACK_SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        makeDarajaCallback({
          checkoutRequestId: tx1.data.checkoutRequestId,
          resultCode: 0,
          amount: 10,
          receipt: 'QGRUNDER1',
        }),
      ),
    });
    expect(cb1.status).toBe(200);
    expect(fakePrisma._state.transactions.get(tx1.transactionId).status).toBe('FAILED');
    expect(fakePrisma._state.sessions.size).toBe(0);
    expect(authorizeJobsEnqueued.length).toBe(0);

    // Overpayment mismatch: paid 100 KES for 50 KES package
    const res2 = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: PKG_ID,
        phone: '0755667788',
        mac: 'AA:BB:CC:DD:EE:06',
      }),
    });
    const tx2 = await res2.json();

    const cb2 = await fetch(`${baseUrl}/api/mpesa/callback/${CALLBACK_SECRET}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        makeDarajaCallback({
          checkoutRequestId: tx2.data.checkoutRequestId,
          resultCode: 0,
          amount: 100,
          receipt: 'QGROVER1',
        }),
      ),
    });
    expect(cb2.status).toBe(200);
    expect(fakePrisma._state.transactions.get(tx2.transactionId).status).toBe('FAILED');
    expect(fakePrisma._state.sessions.size).toBe(0);
    expect(authorizeJobsEnqueued.length).toBe(0);
  });

  it('reconcile-pending job settles PENDING transactions older than 2 minutes via STK Query', async () => {
    // Seed 1 fresh PENDING tx (30s old) and 1 stale PENDING tx (3 min old)
    const freshTx = await fakePrisma.transaction.create({
      data: {
        customerId: 'c1',
        packageId: PKG_ID,
        phone: '254712000001',
        macAddress: 'AA:BB:CC:DD:EE:10',
        amountKes: 50,
        status: 'PENDING',
        checkoutRequestId: 'ws_CO_FRESH',
        createdAt: new Date(Date.now() - 30_000),
      },
    });
    const staleTx = await fakePrisma.transaction.create({
      data: {
        customerId: 'c1',
        packageId: PKG_ID,
        phone: '254712000002',
        macAddress: 'AA:BB:CC:DD:EE:11',
        amountKes: 50,
        status: 'PENDING',
        checkoutRequestId: 'ws_CO_STALE',
        createdAt: new Date(Date.now() - 180_000),
      },
    });

    const queried = [];
    const reconcilePending = createReconcilePendingProcessor({
      prismaClient: fakePrisma,
      mpesa: {
        async queryStkStatus({ checkoutRequestId }) {
          queried.push(checkoutRequestId);
          return { state: 'SETTLED', resultCode: 0, resultDesc: 'Success via STK Query' };
        },
      },
      billing,
      mpesaConfig: { stkPendingStaleMs: 120_000, stkPendingTimeoutMs: 300_000 },
      log: silentLogger,
    });

    const summary = await reconcilePending();
    expect(summary.checkedCount).toBe(1);
    expect(summary.settledCount).toBe(1);
    expect(queried).toEqual(['ws_CO_STALE']);
    expect(fakePrisma._state.transactions.get(freshTx.id).status).toBe('PENDING');
    expect(fakePrisma._state.transactions.get(staleTx.id).status).toBe('PAID');
    expect(authorizeJobsEnqueued).toContain(staleTx.id);
  });

  it('enforces per-phone rate limit on POST /api/payments/stk-push', async () => {
    const spamPhone = '0799887766';
    const statuses = [];

    // Default PAYMENT_PHONE_RATE_LIMIT_MAX_REQUESTS is 5 per minute
    for (let i = 0; i < 6; i += 1) {
      const r = await fetch(`${baseUrl}/api/payments/stk-push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          packageId: PKG_ID,
          phone: spamPhone,
          mac: `AA:BB:CC:DD:EE:5${i}`,
        }),
      });
      statuses.push(r.status);
    }

    expect(statuses.slice(0, 5)).toEqual([202, 202, 202, 202, 202]);
    expect(statuses[5]).toBe(429);
  });
});
