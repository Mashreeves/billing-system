import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://billing:test@localhost:5432/wifi_billing_test';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { createRateLimiter } = await import('../src/middleware/rateLimit.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createSessionService } = await import('../src/services/session.service.js');
const { createVoucherService, hashVoucherCode } = await import('../src/services/voucher.service.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const PKG_ID = '55555555-5555-4555-8555-555555555555';
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function createPortalTestPrisma(packages) {
  const state = {
    packages: new Map(packages.map((p) => [p.id, { ...p }])),
    vouchers: new Map(),
    sessions: new Map(),
  };

  const client = {
    _state: state,
    package: {
      async findFirst({ where }) {
        for (const p of state.packages.values()) {
          if (where.id && p.id !== where.id) continue;
          if (where.isActive !== undefined && p.isActive !== where.isActive) continue;
          return { ...p };
        }
        return null;
      },
      async findMany({ where = {} } = {}) {
        return [...state.packages.values()]
          .filter((p) => (where.isActive !== undefined ? p.isActive === where.isActive : true))
          .map((p) => ({ ...p }));
      },
    },
    voucher: {
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          batchId: null,
          status: 'UNUSED',
          expiresAt: null,
          redeemedAt: null,
          redeemedByMac: null,
          createdById: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.vouchers.set(created.id, created);
        return { ...created };
      },
      async update({ where, data }) {
        const v = state.vouchers.get(where.id);
        if (!v) throw new Error('Voucher not found');
        Object.assign(v, data, { updatedAt: new Date() });
        return { ...v };
      },
    },
    session: {
      async findFirst({ where }) {
        const rows = [...state.sessions.values()]
          .filter((s) => {
            if (where.macAddress && s.macAddress !== where.macAddress) return false;
            if (where.status?.in && !where.status.in.includes(s.status)) return false;
            if (where.OR) {
              const matched = where.OR.some((c) => {
                if (c.status && s.status !== c.status) return false;
                if (c.expiresAt?.gt && !(s.expiresAt && new Date(s.expiresAt) > c.expiresAt.gt)) {
                  return false;
                }
                if (c.expiresAt === null && s.expiresAt !== null) return false;
                return true;
              });
              if (!matched) return false;
            }
            return true;
          })
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        if (!rows[0]) return null;
        const s = rows[0];
        const pkg = state.packages.get(s.packageId) || null;
        return { ...s, package: pkg ? { ...pkg } : null };
      },
      async findUnique({ where }) {
        const s = state.sessions.get(where.id);
        if (!s) return null;
        const pkg = state.packages.get(s.packageId) || null;
        return { ...s, package: pkg ? { ...pkg } : null };
      },
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          transactionId: null,
          voucherId: null,
          customerId: null,
          ipAddress: null,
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
        if (data.provisionAttempts?.increment) {
          s.provisionAttempts += data.provisionAttempts.increment;
          const rest = { ...data };
          delete rest.provisionAttempts;
          Object.assign(s, rest, { updatedAt: new Date() });
        } else {
          Object.assign(s, data, { updatedAt: new Date() });
        }
        return { ...s };
      },
    },
    async $transaction(fn) {
      const txProxy = {
        ...client,
        async $queryRaw(_strings, codeHash) {
          for (const v of state.vouchers.values()) {
            if (v.codeHash === codeHash) {
              return [
                {
                  id: v.id,
                  status: v.status,
                  package_id: v.packageId,
                  expires_at: v.expiresAt,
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

describe('Stage 1: Production Captive Portal, Returning Session, Branding, i18n & Vouchers', () => {
  let server;
  let baseUrl;
  let fakePrisma;
  let mockRouter;

  beforeAll(async () => {
    fakePrisma = createPortalTestPrisma([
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
        maxDevices: 2,
        routerProfileName: 'pkg-1hr-5m',
        isActive: true,
        sortOrder: 1,
      },
    ]);

    mockRouter = createMockRouter({ log: silentLogger });
    const sessionService = createSessionService({
      prismaClient: fakePrisma,
      router: mockRouter,
      queues: { async enqueueProvisionSession() {} },
      realtime: {
        emitSessionActive() {},
        emitSessionExpired() {},
      },
      log: silentLogger,
    });

    const voucherService = createVoucherService({
      prismaClient: fakePrisma,
      sessions: sessionService,
      queues: { async enqueueProvisionSession() {} },
      log: silentLogger,
    });

    // Dedicated low-threshold rate limiters to prove 429 protection in tests
    const voucherIpLimiter = createRateLimiter({ windowMs: 60_000, max: 12 });
    const voucherMacLimiter = createRateLimiter({
      windowMs: 60_000,
      max: 3,
      keyGenerator: (req) => `test-mac:${req.body?.mac || req.ip}`,
    });

    const app = createApp({
      prismaClient: fakePrisma,
      sessionService,
      voucherService,
      voucherIpRateLimiter: voucherIpLimiter,
      voucherMacRateLimiter: voucherMacLimiter,
      portalConfig: {
        brandName: 'Savannah Net',
        logoPath: '/portal/logo.svg',
        accentColor: '#2563eb',
        supportPhone: '+254 711 222 333',
      },
      mpesaConfig: {
        stkPendingTimeoutMs: 240_000,
        callbackSecret: 'stage1-test-callback-secret-123456',
        callbackAllowedIps: [],
      },
    });

    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('server-renders branding from config, sanitizes router params, and stays strictly under 100 KB', async () => {
    const validRes = await fetch(
      `${baseUrl}/portal/?mac=aa-bb-cc-dd-ee-10&ip=10.5.50.10&link-login-only=http%3A%2F%2F10.5.50.1%2Flogin&link-orig=https%3A%2F%2Fexample.com`,
    );
    const html = await validRes.text();
    const csp = validRes.headers.get('content-security-policy') || '';

    expect(validRes.status).toBe(200);
    expect(html).toContain('Savannah Net');
    expect(html).toContain('+254 711 222 333');
    expect(html).toContain('tel:+254711222333');
    expect(html).toContain('data-mac="AA:BB:CC:DD:EE:10"');
    expect(html).toContain('data-ip="10.5.50.10"');
    expect(html).toContain('data-link-login="http://10.5.50.1/login"');
    expect(html).toContain('data-stk-timeout-ms="240000"');
    expect(html).not.toMatch(/simulate/i);

    // Strict CSP compliance: zero inline scripts, styles, or event handlers
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);

    // Operator accent color & Stage 2 design tokens/animations in /portal/portal.css
    const cssRes = await fetch(`${baseUrl}/portal/portal.css`);
    const css = await cssRes.text();
    expect(cssRes.status).toBe(200);
    expect(css).toContain('--accent:#2563eb');
    expect(css).toContain('prefers-reduced-motion');
    expect(css).toContain('@keyframes shm');
    expect(css).toContain('@keyframes chkDraw');

    // Stage 2 & Stage B UI elements: skeleton cards, waiting progress bar, connected voucher code + Copy, Add time, Enter code, Lost code OTP, Randomised MAC guidance
    expect(html).toContain('sk-card');
    expect(html).toContain('id="status-progress"');
    expect(html).toContain('Check your phone and enter your M-Pesa PIN.');
    expect(html).toContain('You are connected');
    expect(html).toContain('id="add-time-btn"');
    expect(html).toContain('id="add-time-banner"');
    expect(html).toContain('id="active-voucher-box"');
    expect(html).toContain('id="active-voucher-code"');
    expect(html).toContain('id="copy-voucher-btn"');
    expect(html).toContain('Keep this code to reconnect');
    expect(html).toContain('id="active-lost-code-btn"');
    expect(html).toContain('id="status-voucher-box"');
    expect(html).toContain('id="open-voucher-btn"');
    expect(html).toContain('Enter your voucher code');
    expect(html).toContain('id="open-lost-code-btn"');
    expect(html).toContain('id="panel-lost-code"');
    expect(html).toContain('id="lost-req-form"');
    expect(html).toContain('id="lost-ver-form"');
    expect(html).toContain('id="lost-result-box"');
    expect(html).toContain('Randomised MAC');
    expect(html).toContain('Private Wi-Fi Address');
    expect(html).toContain('id="expired-banner"');
    expect(html).toContain('Your time has ended');
    expect(html).toContain('id="buy-again-btn"');
    expect(html).toContain('Buy another package');

    // Measure total uncompressed portal page weight (HTML + CSS + JS + SVG + socket.io.min.js)
    const [jsRes, logoRes, sioMinBuf] = await Promise.all([
      fetch(`${baseUrl}/portal/portal.js`),
      fetch(`${baseUrl}/portal/logo.svg`),
      fs.readFile(path.join(ROOT_DIR, 'node_modules/socket.io/client-dist/socket.io.min.js')),
    ]);
    const totalBytes =
      Buffer.byteLength(html, 'utf8') +
      Buffer.byteLength(css, 'utf8') +
      Buffer.byteLength(await jsRes.text(), 'utf8') +
      Buffer.byteLength(await logoRes.text(), 'utf8') +
      sioMinBuf.length;

    expect(totalBytes).toBeLessThan(100 * 1024);
  });

  it('rejects XSS/unsafe redirect params, shows missing-MAC banner, serves English-only portal without Swahili, and has zero accept checkbox', async () => {
    const unsafeRes = await fetch(
      `${baseUrl}/portal/?mac=%3Cscript%3Ealert(1)%3C%2Fscript%3E&link-login-only=javascript%3Aalert(1)&link-orig=data%3Atext%2Fhtml,boom&lang=sw`,
    );
    const html = await unsafeRes.text();
    expect(unsafeRes.status).toBe(200);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('Choose a plan');
    expect(html).not.toContain('lang-sw');
    expect(html).not.toContain('lang-en');
    expect(html).not.toContain('Chagua kifurushi');
    expect(html).not.toContain('terms-checkbox');
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain('id="terms-modal"');
    expect(html).toContain('id="pay-bar"');
    expect(html).toContain('data-mac=""');
    expect(html).toContain('data-mac-invalid="true"');
    expect(html).toContain('data-link-login=""');
    expect(html).toContain('data-link-orig=""');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('javascript:alert');

    // Public portal config exposes terms version & English terms text (no Swahili)
    const cfgRes = await fetch(`${baseUrl}/api/portal/config`);
    const cfgBody = await cfgRes.json();
    expect(cfgRes.status).toBe(200);
    expect(cfgBody.data.termsVersion).toBeTruthy();
    expect(cfgBody.data.termsText).toBeTruthy();
    expect(cfgBody.data.termsTextSw).toBeUndefined();
  });

  it('redeems a real hashed voucher, exposes returning session via GET /api/portal/session, and prevents reuse', async () => {
    const plainCode = 'WIFI-9988-ABCD';
    const expiredCode = 'WIFI-EXP1-0000';
    const cancelledCode = 'WIFI-CAN1-0000';

    await fakePrisma.voucher.create({
      data: {
        codeHash: hashVoucherCode(plainCode),
        codePrefix: 'WIFI',
        packageId: PKG_ID,
        status: 'UNUSED',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    await fakePrisma.voucher.create({
      data: {
        codeHash: hashVoucherCode(expiredCode),
        codePrefix: 'WIFI',
        packageId: PKG_ID,
        status: 'UNUSED',
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    await fakePrisma.voucher.create({
      data: {
        codeHash: hashVoucherCode(cancelledCode),
        codePrefix: 'WIFI',
        packageId: PKG_ID,
        status: 'CANCELLED',
      },
    });

    // Missing MAC rejected with 400
    const badMacRes = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: plainCode }),
    });
    expect(badMacRes.status).toBe(400);

    // Expired & cancelled rejected uniformly with 400 "Invalid or expired code" (anti-enumeration)
    const expRes = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: expiredCode, mac: 'AA:BB:CC:DD:EE:21' }),
    });
    expect(expRes.status).toBe(400);
    expect((await expRes.json()).error.message).toBe('Invalid or expired code');

    const canRes = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: cancelledCode, mac: 'AA:BB:CC:DD:EE:22' }),
    });
    expect(canRes.status).toBe(400);
    expect((await canRes.json()).error.message).toBe('Invalid or expired code');

    // Valid redemption succeeds, sets HTTP-only wifi_portal_access cookie, and activates session on mock router
    const okRes = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'wifi 9988 abcd', mac: 'aa:bb:cc:dd:ee:23', ipAddress: '10.5.50.23' }),
    });
    const okBody = await okRes.json();
    const portalCookie = (okRes.headers.getSetCookie?.() || [])
      .map((line) => line.split(';')[0])
      .find((part) => part.startsWith('wifi_portal_access='));
    expect(okRes.status).toBe(200);
    expect(portalCookie).toBeTruthy();
    expect(okBody.data.status).toBe('ACTIVE');
    expect(okBody.data.expiresAt).toBeTruthy();
    expect(okBody.data.routerLogin.username).toMatch(/^wv_/);
    expect(okBody.data.routerLogin.password).toBeTruthy();

    // Replay of the same voucher on a different device fails uniformly with 400 "Invalid or expired code"
    const replayRes = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: plainCode, mac: 'AA:BB:CC:DD:EE:24' }),
    });
    expect(replayRes.status).toBe(400);
    expect((await replayRes.json()).error.message).toBe('Invalid or expired code');

    // Unauthenticated MAC lookup returns ACTIVE status WITHOUT plaintext routerLogin credentials
    const anonRetRes = await fetch(`${baseUrl}/api/portal/session?mac=aa-bb-cc-dd-ee-23`);
    const anonRetBody = await anonRetRes.json();
    expect(anonRetRes.status).toBe(200);
    expect(anonRetBody.data.status).toBe('ACTIVE');
    expect(anonRetBody.data.remainingSeconds).toBeGreaterThan(3500);
    expect(anonRetBody.data.routerLogin).toBeUndefined();

    // Authenticated returning-customer check with HTTP-only cookie returns routerLogin
    const retRes = await fetch(`${baseUrl}/api/portal/session?mac=aa-bb-cc-dd-ee-23`, {
      headers: { cookie: portalCookie },
    });
    const retBody = await retRes.json();
    expect(retRes.status).toBe(200);
    expect(retBody.data.status).toBe('ACTIVE');
    expect(retBody.data.remainingSeconds).toBeGreaterThan(3500);
    expect(retBody.data.routerLogin.username).toBe(okBody.data.routerLogin.username);

    // Invalid MAC on /api/portal/session returns 400
    const badSessRes = await fetch(`${baseUrl}/api/portal/session?mac=not-a-mac`);
    expect(badSessRes.status).toBe(400);
  });

  it('enforces strict rate limiting on POST /api/vouchers/redeem', async () => {
    const mac = 'AA:BB:CC:DD:EE:99';
    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(`${baseUrl}/api/vouchers/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: `K7M2-9QXD-4TR${i + 2}`, mac }),
      });
      expect([400, 429]).toContain(r.status);
    }

    const throttled = await fetch(`${baseUrl}/api/vouchers/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'K7M2-9QXD-4TR9', mac }),
    });
    expect(throttled.status).toBe(429);
  });
});
