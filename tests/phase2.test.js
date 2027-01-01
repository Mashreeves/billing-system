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

const {
  formatDarajaTimestamp,
  normalizeKenyanPhone,
  normalizeMacAddress,
  parseStkCallback,
} = await import('../src/lib/normalizers.js');
const { createMpesaService } = await import('../src/services/mpesa.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { createAuthorizeSessionProcessor } = await import('../src/jobs/authorize-session.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createStkQueryProcessor } = await import('../src/jobs/workers/stkQuery.worker.js');
const { createApp } = await import('../src/app.js');
const { createRealtimeEmitter, initSocketServer } = await import('../src/sockets/index.js');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function createFakePrisma({ packages = [] } = {}) {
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
        const tx = state.transactions.get(where.id);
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

function buildDarajaSuccessCallback({ checkoutRequestId, amount = 50, receipt = 'QGR7X8Y9Z0', phone = 254712345678 }) {
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: '29115-34620561-1',
        CheckoutRequestID: checkoutRequestId,
        ResultCode: 0,
        ResultDesc: 'The service request is processed successfully.',
        CallbackMetadata: {
          Item: [
            { Name: 'Amount', Value: amount },
            { Name: 'MpesaReceiptNumber', Value: receipt },
            { Name: 'TransactionDate', Value: 20261129164500 },
            { Name: 'PhoneNumber', Value: phone },
          ],
        },
      },
    },
  };
}

describe('Phase 2: Normalizers & Daraja parsers', () => {
  it('normalizes valid Kenyan phone numbers (07xx and 01xx) and rejects invalid numbers', () => {
    assert.equal(normalizeKenyanPhone('0712345678'), '254712345678');
    assert.equal(normalizeKenyanPhone('+254 712-345-678'), '254712345678');
    assert.equal(normalizeKenyanPhone('0112345678'), '254112345678');
    assert.equal(normalizeKenyanPhone('712345678'), '254712345678');
    assert.equal(normalizeKenyanPhone('0612345678'), null);
    assert.equal(normalizeKenyanPhone('12345'), null);
  });

  it('normalizes valid MAC addresses and rejects broadcast or zero MACs', () => {
    assert.equal(normalizeMacAddress('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
    assert.equal(normalizeMacAddress('aabb.ccdd.eeff'), 'AA:BB:CC:DD:EE:FF');
    assert.equal(normalizeMacAddress('00:00:00:00:00:00'), null);
    assert.equal(normalizeMacAddress('FF:FF:FF:FF:FF:FF'), null);
    assert.equal(normalizeMacAddress('not-a-mac'), null);
  });

  it('formats Daraja timestamp strictly in East Africa Time (UTC+3)', () => {
    const utcDate = new Date('2026-11-29T10:05:09.000Z');
    assert.equal(formatDarajaTimestamp(utcDate), '20261129130509');
  });

  it('parses success, cancelled, and malformed Daraja callbacks defensively', () => {
    const ok = parseStkCallback(buildDarajaSuccessCallback({ checkoutRequestId: 'ws_CO_123', amount: 50, receipt: 'qgr123' }));
    assert.equal(ok.isValidShape, true);
    assert.equal(ok.resultCode, 0);
    assert.equal(ok.amount, 50);
    assert.equal(ok.mpesaReceiptNumber, 'QGR123');
    assert.equal(ok.phone, '254712345678');

    const cancelled = parseStkCallback({
      Body: {
        stkCallback: {
          MerchantRequestID: 'm-1',
          CheckoutRequestID: 'ws_CO_456',
          ResultCode: 1032,
          ResultDesc: 'Request cancelled by user',
        },
      },
    });
    assert.equal(cancelled.isValidShape, true);
    assert.equal(cancelled.resultCode, 1032);
    assert.equal(cancelled.mpesaReceiptNumber, null);

    const broken = parseStkCallback({ unexpected: true });
    assert.equal(broken.isValidShape, false);
    assert.equal(broken.checkoutRequestId, null);
  });
});

describe('Phase 2: M-Pesa Daraja service (services/mpesa.js)', () => {
  const mpesaConfig = {
    env: 'sandbox',
    baseUrl: 'https://sandbox.safaricom.co.ke',
    consumerKey: 'test-key',
    consumerSecret: 'test-secret',
    transactionType: 'CustomerPayBillOnline',
    shortcode: '174379',
    partyB: '174379',
    passkey: 'test-passkey',
    callbackBaseUrl: 'https://example.ngrok.io',
    callbackSecret: 'super-secret-token-1234',
    httpTimeoutMs: 5000,
  };

  it('caches OAuth tokens with single-flight deduplication and builds /api/mpesa/callback/:secret URL', async () => {
    let oauthCalls = 0;
    let lastStkBody = null;
    const redisStore = new Map();

    const fakeCache = {
      status: 'ready',
      async get(key) {
        return redisStore.get(key) ?? null;
      },
      async set(key, value) {
        redisStore.set(key, value);
      },
      async del(key) {
        redisStore.delete(key);
      },
    };

    const fakeHttp = {
      async get(url) {
        assert.equal(url, '/oauth/v1/generate');
        oauthCalls += 1;
        return { data: { access_token: 'tok-abc', expires_in: '3599' } };
      },
      async post(url, body, opts) {
        assert.equal(url, '/mpesa/stkpush/v1/processrequest');
        assert.equal(opts.headers.Authorization, 'Bearer tok-abc');
        lastStkBody = body;
        return {
          data: {
            MerchantRequestID: 'mr-1',
            CheckoutRequestID: 'ws_CO_999',
            ResponseCode: '0',
            ResponseDescription: 'Success. Request accepted for processing',
            CustomerMessage: 'Enter PIN',
          },
        };
      },
    };

    const mpesa = createMpesaService({
      mpesaConfig,
      httpClient: fakeHttp,
      cache: fakeCache,
      log: silentLogger,
    });

    const [t1, t2] = await Promise.all([mpesa.getAccessToken(), mpesa.getAccessToken()]);
    assert.equal(t1, 'tok-abc');
    assert.equal(t2, 'tok-abc');
    assert.equal(oauthCalls, 1);

    const res = await mpesa.initiateStkPush({
      phone: '254712345678',
      amountKes: 50,
      accountReference: 'SUPERLONGPACKAGE123',
      transactionDesc: 'Very Long Description Here',
    });

    assert.equal(res.checkoutRequestId, 'ws_CO_999');
    assert.equal(
      lastStkBody.CallBackURL,
      'https://example.ngrok.io/api/mpesa/callback/super-secret-token-1234',
    );
    assert.equal(lastStkBody.AccountReference.length, 12);
    assert.equal(lastStkBody.TransactionDesc.length, 13);
    assert.equal(lastStkBody.Amount, 50);
  });

  it('interprets Daraja 500.001.1001 on STK Query as PENDING and settled ResultCode as SETTLED', async () => {
    let queryCall = 0;
    const fakeHttp = {
      async get() {
        return { data: { access_token: 'tok-1', expires_in: '3599' } };
      },
      async post() {
        queryCall += 1;
        if (queryCall === 1) {
          const err = new Error('Request failed with status code 500');
          err.response = {
            status: 500,
            data: { errorCode: '500.001.1001', errorMessage: 'The transaction is being processed' },
          };
          throw err;
        }
        return { data: { ResultCode: '0', ResultDesc: 'The service request is processed successfully.' } };
      },
    };

    const mpesa = createMpesaService({ mpesaConfig, httpClient: fakeHttp, cache: null, log: silentLogger });

    const pending = await mpesa.queryStkStatus({ checkoutRequestId: 'ws_CO_1' });
    assert.equal(pending.state, 'PENDING');

    const settled = await mpesa.queryStkStatus({ checkoutRequestId: 'ws_CO_1' });
    assert.equal(settled.state, 'SETTLED');
    assert.equal(settled.resultCode, 0);
  });
});

describe('Phase 2: Billing service idempotency, state isolation & fallback worker', () => {
  const pkgId = '11111111-1111-4111-8111-111111111111';
  const samplePkg = {
    id: pkgId,
    code: '1DAY',
    name: '24 Hour Pass',
    priceKes: 50,
    durationMinutes: 1440,
    routerProfileName: 'pkg-1day-10m',
    isActive: true,
  };

  function setupHarness() {
    const fakePrisma = createFakePrisma({ packages: [samplePkg] });
    const mockRouter = createMockRouter({ log: silentLogger });
    const enqueuedAuthorizations = [];
    const emittedEvents = [];

    let checkoutCounter = 0;
    const fakeMpesa = {
      parseStkCallback,
      async initiateStkPush() {
        checkoutCounter += 1;
        return {
          merchantRequestId: `mr-${checkoutCounter}`,
          checkoutRequestId: `ws_CO_TEST_${checkoutCounter}`,
          responseCode: '0',
          responseDescription: 'Accepted',
          customerMessage: 'Enter your M-Pesa PIN',
        };
      },
      async queryStkStatus() {
        return { state: 'PENDING', resultCode: null, resultDesc: 'Processing' };
      },
    };

    const fakeRealtime = {
      emitPaymentUpdated(txId, payload) {
        emittedEvents.push({ event: 'payment:updated', txId, payload });
      },
      emitSessionProvisioning(txId, payload) {
        emittedEvents.push({ event: 'session:provisioning', txId, payload });
      },
      emitSessionActive(txId, payload) {
        emittedEvents.push({ event: 'session:active', txId, payload });
      },
    };

    const authorizeProcessor = createAuthorizeSessionProcessor({
      prismaClient: fakePrisma,
      router: mockRouter,
      realtime: fakeRealtime,
      log: silentLogger,
    });

    const fakeQueues = {
      async enqueueAuthorizeSession(payload) {
        enqueuedAuthorizations.push(payload);
        await authorizeProcessor({ data: payload });
      },
    };

    const billing = createBillingService({
      prismaClient: fakePrisma,
      mpesa: fakeMpesa,
      queues: fakeQueues,
      realtime: fakeRealtime,
      log: silentLogger,
    });

    return { fakePrisma, fakeMpesa, billing, enqueuedAuthorizations, emittedEvents };
  }

  it('settles PAID callback atomically and guarantees duplicate CheckoutRequestID never grants access twice', async () => {
    const { fakePrisma, billing, enqueuedAuthorizations, emittedEvents } = setupHarness();

    const initiated = await billing.initiatePayment({
      packageId: pkgId,
      phone: '254712345678',
      mac: 'AA:BB:CC:DD:EE:01',
      ipAddress: '10.5.50.10',
    });

    assert.equal(initiated.status, 'PENDING');

    const payload = buildDarajaSuccessCallback({
      checkoutRequestId: initiated.checkoutRequestId,
      amount: 50,
      receipt: 'QGR001XYZ',
    });

    const first = await billing.handleMpesaCallback({ rawPayload: payload, sourceIp: '196.201.214.200' });
    assert.equal(first.outcome, 'paid');
    assert.equal(fakePrisma._state.sessions.size, 1);
    assert.equal(enqueuedAuthorizations.length, 1);
    assert.equal(emittedEvents[0].event, 'payment:updated');

    // Duplicate callback replay with exact same CheckoutRequestID
    const second = await billing.handleMpesaCallback({ rawPayload: payload, sourceIp: '196.201.214.200' });
    assert.equal(second.outcome, 'duplicate');

    assert.equal(fakePrisma._state.callbacks.size, 2);
    const callbacks = [...fakePrisma._state.callbacks.values()];
    assert.equal(callbacks[0].isDuplicate, false);
    assert.equal(callbacks[1].isDuplicate, true);
    assert.equal(fakePrisma._state.sessions.size, 1);
    assert.equal(enqueuedAuthorizations.length, 1);

    const status = await billing.getTransactionStatus(initiated.transactionId);
    assert.equal(status.status, 'PAID');
    assert.equal(status.mpesaReceiptNumber, 'QGR001XYZ');
    assert.equal(status.session.status, 'ACTIVE');
  });

  it('rejects duplicate checkout if device already has an ACTIVE session', async () => {
    const { billing } = setupHarness();

    const initiated = await billing.initiatePayment({
      packageId: pkgId,
      phone: '254712345678',
      mac: 'AA:BB:CC:DD:EE:02',
    });

    await billing.handleMpesaCallback({
      rawPayload: buildDarajaSuccessCallback({ checkoutRequestId: initiated.checkoutRequestId, amount: 50 }),
    });

    await assert.rejects(
      () =>
        billing.initiatePayment({
          packageId: pkgId,
          phone: '254712345678',
          mac: 'AA:BB:CC:DD:EE:02',
        }),
      (err) => err.statusCode === 409 && err.code === 'CONFLICT',
    );
  });

  it('marks Transaction FAILED without creating a Session on cancellation or amount mismatch', async () => {
    const { fakePrisma, billing, enqueuedAuthorizations } = setupHarness();

    const tx1 = await billing.initiatePayment({
      packageId: pkgId,
      phone: '254712345678',
      mac: 'AA:BB:CC:DD:EE:03',
    });

    const cancelled = await billing.handleMpesaCallback({
      rawPayload: {
        Body: {
          stkCallback: {
            MerchantRequestID: 'mr-c',
            CheckoutRequestID: tx1.checkoutRequestId,
            ResultCode: 1032,
            ResultDesc: 'Request cancelled by user',
          },
        },
      },
    });
    assert.equal(cancelled.outcome, 'failed');
    assert.equal(fakePrisma._state.sessions.size, 0);
    assert.equal(enqueuedAuthorizations.length, 0);

    const tx2 = await billing.initiatePayment({
      packageId: pkgId,
      phone: '254712345679',
      mac: 'AA:BB:CC:DD:EE:04',
    });

    const underpaid = await billing.handleMpesaCallback({
      rawPayload: buildDarajaSuccessCallback({
        checkoutRequestId: tx2.checkoutRequestId,
        amount: 10,
        receipt: 'UNDERPAY1',
      }),
    });
    assert.equal(underpaid.outcome, 'failed');
    assert.equal(underpaid.amountMismatch, true);
    assert.equal(fakePrisma._state.sessions.size, 0);
  });

  it('archives unmatched or malformed callbacks without throwing', async () => {
    const { fakePrisma, billing } = setupHarness();

    const malformed = await billing.handleMpesaCallback({ rawPayload: { hello: 'world' }, sourceIp: '1.2.3.4' });
    assert.equal(malformed.outcome, 'malformed');

    const unmatched = await billing.handleMpesaCallback({
      rawPayload: buildDarajaSuccessCallback({ checkoutRequestId: 'ws_CO_UNKNOWN' }),
      sourceIp: '1.2.3.4',
    });
    assert.equal(unmatched.outcome, 'unmatched');
    assert.equal(fakePrisma._state.callbacks.size, 2);
  });

  it('STK Query worker settles PENDING transactions and late webhook backfills receipt without double-provisioning', async () => {
    const { fakePrisma, billing, enqueuedAuthorizations } = setupHarness();

    const tx = await billing.initiatePayment({
      packageId: pkgId,
      phone: '254712345678',
      mac: 'AA:BB:CC:DD:EE:05',
    });

    const processor = createStkQueryProcessor({
      prismaClient: fakePrisma,
      mpesa: {
        async queryStkStatus() {
          return { state: 'SETTLED', resultCode: 0, resultDesc: 'Success via query' };
        },
      },
      billing,
      mpesaConfig: { stkPendingTimeoutMs: 180_000 },
      log: silentLogger,
    });

    const result = await processor({ data: { transactionId: tx.transactionId } });
    assert.equal(result.settled, true);
    assert.equal(result.outcome, 'paid');
    assert.equal(fakePrisma._state.sessions.size, 1);
    assert.equal(enqueuedAuthorizations.length, 1);

    const lateWebhook = await billing.handleMpesaCallback({
      rawPayload: buildDarajaSuccessCallback({
        checkoutRequestId: tx.checkoutRequestId,
        amount: 50,
        receipt: 'LATE_RECEIPT_99',
      }),
    });

    assert.equal(lateWebhook.outcome, 'duplicate');
    assert.equal(fakePrisma._state.sessions.size, 1);
    assert.equal(enqueuedAuthorizations.length, 1);

    const status = await billing.getTransactionStatus(tx.transactionId);
    assert.equal(status.mpesaReceiptNumber, 'LATE_RECEIPT_99');

    const skipped = await processor({ data: { transactionId: tx.transactionId } });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'already_settled');
  });
});

describe('Phase 2: Payment HTTP routes, callback guard & live Socket.IO events', () => {
  const pkgId = '11111111-1111-4111-8111-111111111111';
  const callbackSecret = 'phase2-webhook-secret-token-2026';

  let server;
  let ioServer;
  let baseUrl;
  let billing;

  before(async () => {
    const fakePrisma = createFakePrisma({
      packages: [
        {
          id: pkgId,
          code: '1HR',
          name: '1 Hour Express',
          priceKes: 10,
          durationMinutes: 60,
          routerProfileName: 'pkg-1hr-5m',
          isActive: true,
        },
      ],
    });

    const realtime = createRealtimeEmitter(() => ioServer);
    const authorizeProcessor = createAuthorizeSessionProcessor({
      prismaClient: fakePrisma,
      router: createMockRouter({ log: silentLogger }),
      realtime,
      log: silentLogger,
    });

    billing = createBillingService({
      prismaClient: fakePrisma,
      mpesa: {
        parseStkCallback,
        async initiateStkPush() {
          return {
            merchantRequestId: 'mr-http-1',
            checkoutRequestId: 'ws_CO_HTTP_1',
            responseCode: '0',
            responseDescription: 'Accepted',
            customerMessage: 'Enter PIN',
          };
        },
      },
      queues: {
        async enqueueAuthorizeSession({ transactionId }) {
          await authorizeProcessor({ data: { transactionId } });
        },
      },
      realtime,
      log: silentLogger,
    });

    const app = createApp({
      billingService: billing,
      mpesaConfig: {
        callbackSecret,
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

  after(async () => {
    await new Promise((resolve) => ioServer.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('rejects invalid STK Push payloads with 400 VALIDATION_ERROR', async () => {
    const res = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: 'not-a-uuid',
        phone: '0600000000',
        mac: '00:00:00:00:00:00',
      }),
    });
    const body = await res.json();

    assert.equal(res.status, 400);
    assert.equal(body.error.code, 'VALIDATION_ERROR');
    assert.equal(body.error.details.length, 3);
  });

  it('rejects forged M-Pesa callbacks with wrong secret (401)', async () => {
    const res = await fetch(`${baseUrl}/api/mpesa/callback/wrong-secret-token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const body = await res.json();

    assert.equal(res.status, 401);
    assert.equal(body.error.code, 'UNAUTHORIZED');
  });

  it('runs end-to-end STK Push -> Socket.IO subscribe -> /api/mpesa/callback/:secret -> live events -> status poll', async () => {
    const initRes = await fetch(`${baseUrl}/api/payments/stk-push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: pkgId,
        phone: '0712345678',
        mac: 'aa-bb-cc-dd-ee-11',
        ipAddress: '10.5.50.25',
      }),
    });
    const initBody = await initRes.json();

    assert.equal(initRes.status, 202);
    assert.equal(initBody.transactionId, initBody.data.transactionId);
    assert.equal(initBody.data.status, 'PENDING');
    const { transactionId, checkoutRequestId, socketToken } = initBody.data;
    assert.ok(socketToken);

    const socket = createSocketClient(baseUrl, { transports: ['websocket'] });
    const received = [];

    try {
      await new Promise((resolve, reject) => {
        socket.on('connect', resolve);
        socket.on('connect_error', reject);
      });

      const subAck = await new Promise((resolve) => {
        socket.emit('transaction:subscribe', { transactionId, socketToken }, resolve);
      });
      assert.equal(subAck.ok, true);
      assert.equal(subAck.room, transactionId);

      const eventsPromise = new Promise((resolve) => {
        socket.on('payment:updated', (data) => received.push({ event: 'payment:updated', data }));
        socket.on('session:active', (data) => {
          received.push({ event: 'session:active', data });
          resolve();
        });
      });

      const cbRes = await fetch(
        `${baseUrl}/api/mpesa/callback/${encodeURIComponent(callbackSecret)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            buildDarajaSuccessCallback({ checkoutRequestId, amount: 10, receipt: 'LIVE_E2E_01' }),
          ),
        },
      );
      const cbBody = await cbRes.json();

      assert.equal(cbRes.status, 200);
      assert.deepEqual(cbBody, { ResultCode: 0, ResultDesc: 'Accepted' });

      await eventsPromise;
      assert.equal(received[0].event, 'payment:updated');
      assert.equal(received[0].data.status, 'PAID');
      assert.equal(received[0].data.mpesaReceiptNumber, 'LIVE_E2E_01');
      assert.equal(received.at(-1).event, 'session:active');
      assert.equal(received.at(-1).data.status, 'ACTIVE');

      const statusRes = await fetch(`${baseUrl}/api/payments/${transactionId}/status`);
      const statusBody = await statusRes.json();

      assert.equal(statusRes.status, 200);
      assert.equal(statusBody.status, 'PAID');
      assert.equal(statusBody.mpesaReceiptNumber, 'LIVE_E2E_01');
      assert.equal(statusBody.session.status, 'ACTIVE');
    } finally {
      socket.disconnect();
    }
  });
});
