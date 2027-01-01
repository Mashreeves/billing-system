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
const { signTransactionSocketToken } = await import('../src/lib/portalToken.js');
const { classifyDarajaHttpError, classifyDarajaResult, inspectCallbackConfig } = await import(
  '../src/lib/mpesaErrors.js'
);
const { createAdminService } = await import('../src/services/admin.service.js');
const { createBillingService } = await import('../src/services/billing.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createMpesaService } = await import('../src/services/mpesa.js');
const { createRealtimeEmitter, initSocketServer } = await import('../src/sockets/index.js');

const TEST_JWT_SECRET = 'stageD-mpesa-super-secure-jwt-secret-key-2026-abcdef';
const TEST_CALLBACK_SECRET = 'stageD-callback-secret-token-2026-123456';
const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-222222222222';
const PKG_ID = '33333333-3333-4333-8333-333333333333';
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

describe('Stage D: Daraja Sandbox Diagnostics, Config Validation & Clear Failure Classification', () => {
  it('classifies all 6 customer/operator Daraja failure modes with clear actionable messages', () => {
    // 1. User cancelled (1032)
    const cancelled = classifyDarajaResult(1032, 'Request cancelled by user');
    expect(cancelled.category).toBe('USER_CANCELLED');
    expect(cancelled.title).toMatch(/cancelled/i);
    expect(cancelled.customerMessage).toMatch(/cancelled/i);
    expect(cancelled.retryable).toBe(true);

    // 2. Wrong PIN (2001)
    const wrongPin = classifyDarajaResult(2001, 'The initiator information is invalid.');
    expect(wrongPin.category).toBe('WRONG_PIN');
    expect(wrongPin.title).toMatch(/wrong.*pin/i);
    expect(wrongPin.customerMessage).toMatch(/PIN/i);
    expect(wrongPin.retryable).toBe(true);

    // 3. Insufficient funds (1)
    const noFunds = classifyDarajaResult(1, 'The balance is insufficient for the transaction.');
    expect(noFunds.category).toBe('INSUFFICIENT_FUNDS');
    expect(noFunds.title).toMatch(/insufficient/i);
    expect(noFunds.customerMessage).toMatch(/balance/i);
    expect(noFunds.retryable).toBe(true);

    // 4. Customer prompt timeout (1037)
    const promptTimeout = classifyDarajaResult(1037, 'DS timeout user cannot be reached');
    expect(promptTimeout.category).toBe('TIMEOUT');
    expect(promptTimeout.title).toMatch(/timed out/i);
    expect(promptTimeout.customerMessage).toMatch(/expired|reached/i);

    // 5. Wrong OAuth credentials (HTTP 400/401)
    const badCreds = classifyDarajaHttpError(
      { response: { status: 400, data: { errorMessage: 'Bad Request - Invalid Credentials' } } },
      { stage: 'oauth', env: 'sandbox' },
    );
    expect(badCreds.statusCode).toBe(503);
    expect(badCreds.code).toBe('MPESA_INVALID_CREDENTIALS');
    expect(badCreds.message).toMatch(/MPESA_CONSUMER_KEY/);

    // 6. Unreachable / rejected CallBackURL
    const badCb = classifyDarajaHttpError(
      { response: { status: 400, data: { errorCode: '400.002.02', errorMessage: 'Bad Request - Invalid CallBackURL' } } },
      { stage: 'stk_push', env: 'sandbox' },
    );
    expect(badCb.statusCode).toBe(503);
    expect(badCb.code).toBe('MPESA_CALLBACK_UNREACHABLE');
    expect(badCb.message).toMatch(/ngrok|MPESA_CALLBACK_BASE_URL/i);

    // 7. Outbound Daraja HTTP timeout
    const httpTimeout = classifyDarajaHttpError(
      { code: 'ECONNABORTED', message: 'timeout of 15000ms exceeded' },
      { stage: 'stk_push', env: 'sandbox' },
    );
    expect(httpTimeout.statusCode).toBe(503);
    expect(httpTimeout.code).toBe('MPESA_GATEWAY_TIMEOUT');
  });

  it('rejects missing, placeholder, HTTP, and localhost callback URLs clearly before calling Daraja', () => {
    expect(inspectCallbackConfig({ callbackBaseUrl: '', callbackSecret: TEST_CALLBACK_SECRET }).status).toBe('missing');
    expect(
      inspectCallbackConfig({
        callbackBaseUrl: 'https://example.ngrok-free.app',
        callbackSecret: TEST_CALLBACK_SECRET,
      }).status,
    ).toBe('placeholder');
    expect(
      inspectCallbackConfig({
        callbackBaseUrl: 'http://my-tunnel.ngrok-free.app',
        callbackSecret: TEST_CALLBACK_SECRET,
      }).status,
    ).toBe('not_https');
    expect(
      inspectCallbackConfig({
        callbackBaseUrl: 'https://localhost:3000',
        callbackSecret: TEST_CALLBACK_SECRET,
      }).status,
    ).toBe('localhost');
    expect(
      inspectCallbackConfig({
        callbackBaseUrl: 'https://live-1234.ngrok-free.app',
        callbackSecret: TEST_CALLBACK_SECRET,
      }).ok,
    ).toBe(true);
  });

  it('runs Daraja diagnostics without exposing secrets or OAuth token and handles wrong credentials / unreachable tunnel', async () => {
    const secretKey = 'SECRET_CONSUMER_KEY_VALUE_123456';
    const secretVal = 'SECRET_CONSUMER_SECRET_VALUE_987654';
    const secretPasskey = 'SECRET_PASSKEY_VALUE_555555';
    const fakeAccessToken = 'SUPER_SECRET_DARAJA_BEARER_TOKEN_XYZ';

    // Case A: Complete config + valid OAuth + reachable callback tunnel
    const goodMpesa = createMpesaService({
      mpesaConfig: {
        env: 'sandbox',
        baseUrl: 'https://sandbox.safaricom.co.ke',
        consumerKey: secretKey,
        consumerSecret: secretVal,
        transactionType: 'CustomerPayBillOnline',
        shortcode: '174379',
        partyB: '174379',
        passkey: secretPasskey,
        callbackBaseUrl: 'https://good-tunnel.ngrok-free.app',
        callbackUrl: '',
        callbackSecret: TEST_CALLBACK_SECRET,
        httpTimeoutMs: 5000,
      },
      httpClient: {
        async get(url) {
          expect(url).toBe('/oauth/v1/generate');
          return { data: { access_token: fakeAccessToken, expires_in: '3599' } };
        },
        async post() {
          throw new Error('Unexpected POST');
        },
      },
      fetchFn: async (url) => {
        expect(url).toBe('https://good-tunnel.ngrok-free.app/health');
        return { ok: true, status: 200 };
      },
      cache: null,
      log: silentLogger,
    });

    const okDiag = await goodMpesa.runDiagnostics({ checkCallbackReachability: true });
    const serialized = JSON.stringify(okDiag);

    expect(okDiag.overallReady).toBe(true);
    expect(okDiag.oauth.ok).toBe(true);
    expect(okDiag.oauth.tokenObtained).toBe(true);
    expect(okDiag.callbackReachability.ok).toBe(true);

    // CRITICAL: NEVER expose ANY secret or the OAuth token in diagnostics output!
    expect(serialized).not.toContain(secretKey);
    expect(serialized).not.toContain(secretVal);
    expect(serialized).not.toContain(secretPasskey);
    expect(serialized).not.toContain(TEST_CALLBACK_SECRET);
    expect(serialized).not.toContain(fakeAccessToken);

    // Case B: Missing passkey + wrong OAuth credentials + unreachable ngrok tunnel
    const badMpesa = createMpesaService({
      mpesaConfig: {
        env: 'sandbox',
        baseUrl: 'https://sandbox.safaricom.co.ke',
        consumerKey: secretKey,
        consumerSecret: 'wrong-secret',
        transactionType: 'CustomerPayBillOnline',
        shortcode: '174379',
        partyB: '174379',
        passkey: '',
        callbackBaseUrl: 'https://dead-tunnel.ngrok-free.app',
        callbackUrl: '',
        callbackSecret: TEST_CALLBACK_SECRET,
        httpTimeoutMs: 5000,
      },
      httpClient: {
        async get() {
          const err = new Error('Request failed with status code 401');
          err.response = { status: 401, data: { errorMessage: 'Invalid Credentials' } };
          throw err;
        },
      },
      fetchFn: async () => {
        throw new Error('ECONNREFUSED');
      },
      cache: null,
      log: silentLogger,
    });

    const badDiag = await badMpesa.runDiagnostics({ checkCallbackReachability: true });
    expect(badDiag.overallReady).toBe(false);
    expect(badDiag.config.readyForStkPush).toBe(false);
    expect(badDiag.config.missingOrInvalid.map((m) => m.key)).toContain('MPESA_PASSKEY');
    expect(badDiag.oauth.ok).toBe(false);
    expect(badDiag.oauth.code).toBe('MPESA_INVALID_CREDENTIALS');
    expect(badDiag.callbackReachability.ok).toBe(false);
    expect(badDiag.callbackReachability.code).toBe('MPESA_CALLBACK_UNREACHABLE');
  });

  describe('HTTP & Socket.IO integration: OWNER diagnostics endpoint + failure status enrichment', () => {
    let server;
    let io;
    let baseUrl;
    let ownerToken;
    let staffToken;
    let transactions;
    let callbacks;

    beforeAll(async () => {
      transactions = new Map();
      callbacks = [];
      const [ownerHash, staffHash] = await Promise.all([
        bcrypt.hash('OwnerStageD#2026!', 6),
        bcrypt.hash('StaffStageD#2026!', 6),
      ]);

      const admins = new Map([
        [
          OWNER_ID,
          {
            id: OWNER_ID,
            email: 'owner@wifibilling.local',
            passwordHash: ownerHash,
            name: 'Owner',
            role: 'OWNER',
            isActive: true,
            mustChangePassword: false,
            lastLoginAt: null,
            createdAt: new Date(),
          },
        ],
        [
          STAFF_ID,
          {
            id: STAFF_ID,
            email: 'staff@wifibilling.local',
            passwordHash: staffHash,
            name: 'Staff',
            role: 'STAFF',
            isActive: true,
            mustChangePassword: false,
            lastLoginAt: null,
            createdAt: new Date(),
          },
        ],
      ]);

      const pkg = {
        id: PKG_ID,
        code: '1HR',
        name: '1 Hour Express',
        priceKes: 10,
        durationMinutes: 60,
        routerProfileName: 'pkg-1hr-5m',
        isActive: true,
      };

      const fakePrisma = {
        adminUser: {
          async findUnique({ where }) {
            if (where.id) return admins.get(where.id) || null;
            return [...admins.values()].find((a) => a.email === where.email) || null;
          },
          async update({ where, data }) {
            const a = admins.get(where.id);
            Object.assign(a, data);
            return a;
          },
        },
        paymentCallback: {
          async create({ data }) {
            const cb = { id: crypto.randomUUID(), isDuplicate: false, receivedAt: new Date(), ...data };
            callbacks.push(cb);
            return cb;
          },
          async update({ where, data }) {
            const cb = callbacks.find((c) => c.id === where.id);
            if (cb) Object.assign(cb, data);
            return cb;
          },
        },
        transaction: {
          async findUnique({ where }) {
            const tx = transactions.get(where.id);
            if (!tx) return null;
            return { ...tx, package: pkg, session: null };
          },
          async update({ where, data }) {
            const tx = transactions.get(where.id);
            Object.assign(tx, data);
            return tx;
          },
        },
        async $transaction(fn) {
          const txProxy = {
            ...fakePrisma,
            async $queryRaw(_strings, checkoutRequestId) {
              for (const tx of transactions.values()) {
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

      const mpesaStub = createMpesaService({
        mpesaConfig: {
          env: 'sandbox',
          baseUrl: 'https://sandbox.safaricom.co.ke',
          consumerKey: 'diag-consumer-key-secret',
          consumerSecret: 'diag-consumer-secret-value',
          transactionType: 'CustomerPayBillOnline',
          shortcode: '174379',
          partyB: '174379',
          passkey: 'diag-passkey-value',
          callbackBaseUrl: 'https://diag-live.ngrok-free.app',
          callbackUrl: '',
          callbackSecret: TEST_CALLBACK_SECRET,
          httpTimeoutMs: 5000,
        },
        httpClient: {
          async get() {
            return { data: { access_token: 'HIDDEN_OAUTH_TOKEN_12345', expires_in: '3599' } };
          },
        },
        cache: null,
        log: silentLogger,
      });

      const authConfig = {
        jwtSecret: TEST_JWT_SECRET,
        jwtExpiresIn: '60m',
        sessionTimeoutMinutes: 60,
        cookieSecure: false,
      };

      let ioRef = null;
      const realtime = createRealtimeEmitter(() => ioRef);
      const mockRouter = createMockRouter({ log: silentLogger });
      const billingService = createBillingService({
        prismaClient: fakePrisma,
        mpesa: mpesaStub,
        queues: { async enqueueAuthorizeSession() {} },
        realtime,
        log: silentLogger,
      });
      const adminService = createAdminService({
        prismaClient: fakePrisma,
        mpesa: mpesaStub,
        billing: billingService,
        router: mockRouter,
        authConfig,
        log: silentLogger,
      });

      const app = createApp({
        prismaClient: fakePrisma,
        billingService,
        adminService,
        mpesaConfig: { callbackSecret: TEST_CALLBACK_SECRET, callbackAllowedIps: [] },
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
          body: JSON.stringify({ email: 'owner@wifibilling.local', password: 'OwnerStageD#2026!' }),
        }),
        fetch(`${baseUrl}/api/admin/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'staff@wifibilling.local', password: 'StaffStageD#2026!' }),
        }),
      ]);
      ownerToken = (await oRes.json()).data.accessToken;
      staffToken = (await sRes.json()).data.accessToken;
    });

    afterAll(async () => {
      await new Promise((resolve) => io.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
    });

    it('restricts GET /api/admin/mpesa/diagnostics to OWNER and exposes zero secrets', async () => {
      const staffRes = await fetch(`${baseUrl}/api/admin/mpesa/diagnostics`, {
        headers: { authorization: `Bearer ${staffToken}` },
      });
      expect(staffRes.status).toBe(403);

      const ownerRes = await fetch(`${baseUrl}/api/admin/mpesa/diagnostics`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(ownerRes.status).toBe(200);
      const bodyText = await ownerRes.text();
      const parsed = JSON.parse(bodyText);
      expect(parsed.data.oauth.ok).toBe(true);
      expect(parsed.data.config.readyForStkPush).toBe(true);
      expect(bodyText).not.toContain('HIDDEN_OAUTH_TOKEN_12345');
      expect(bodyText).not.toContain('diag-consumer-secret-value');
      expect(bodyText).not.toContain('diag-passkey-value');
      expect(bodyText).not.toContain(TEST_CALLBACK_SECRET);
    });

    it('emits and returns clear failureCategory, failureTitle, and userMessage for wrong PIN, insufficient funds, cancelled, and timeout callbacks', async () => {
      const cases = [
        { code: 1032, desc: 'Request cancelled by user', expectedCategory: 'USER_CANCELLED' },
        { code: 2001, desc: 'The initiator information is invalid.', expectedCategory: 'WRONG_PIN' },
        { code: 1, desc: 'The balance is insufficient for the transaction.', expectedCategory: 'INSUFFICIENT_FUNDS' },
        { code: 1037, desc: 'DS timeout user cannot be reached', expectedCategory: 'TIMEOUT' },
      ];

      for (const c of cases) {
        const txId = crypto.randomUUID();
        const checkoutId = `ws_CO_FAIL_${c.code}`;
        transactions.set(txId, {
          id: txId,
          customerId: crypto.randomUUID(),
          packageId: PKG_ID,
          phone: '254712345678',
          macAddress: 'AA:BB:CC:DD:EE:11',
          ipAddress: '10.5.50.11',
          amountKes: 10,
          status: 'PENDING',
          checkoutRequestId: checkoutId,
          mpesaReceiptNumber: null,
          resultCode: null,
          resultDesc: null,
          paidAt: null,
          createdAt: new Date(),
        });

        const socketToken = signTransactionSocketToken({
          transactionId: txId,
          secret: TEST_JWT_SECRET,
        });
        const socket = ioClient(baseUrl, { transports: ['websocket'] });
        await new Promise((resolve) => {
          socket.on('connect', () =>
            socket.emit('transaction:subscribe', { transactionId: txId, socketToken }, resolve),
          );
        });
        const socketEventPromise = new Promise((resolve) => socket.once('payment:updated', resolve));

        const cbRes = await fetch(`${baseUrl}/api/mpesa/callback/${TEST_CALLBACK_SECRET}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            Body: {
              stkCallback: {
                MerchantRequestID: `mr_${c.code}`,
                CheckoutRequestID: checkoutId,
                ResultCode: c.code,
                ResultDesc: c.desc,
              },
            },
          }),
        });
        expect(cbRes.status).toBe(200);

        const liveEvent = await socketEventPromise;
        socket.disconnect();
        expect(liveEvent.status).toBe('FAILED');
        expect(liveEvent.failureCategory).toBe(c.expectedCategory);
        expect(liveEvent.failureTitle).toBeTruthy();
        expect(liveEvent.userMessage).toBeTruthy();

        const pollRes = await fetch(`${baseUrl}/api/payments/${txId}/status`);
        expect(pollRes.status).toBe(200);
        const pollBody = (await pollRes.json()).data;
        expect(pollBody.status).toBe('FAILED');
        expect(pollBody.failureCategory).toBe(c.expectedCategory);
        expect(pollBody.failureTitle).toBe(liveEvent.failureTitle);
        expect(pollBody.userMessage).toBe(liveEvent.userMessage);
      }
    });
  });
});
