import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';

// Provide hermetic test env vars before importing config/app modules.
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://billing:test@localhost:5432/wifi_billing_test';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.ROUTER_DRIVER = 'mock';

const { loadConfig } = await import('../src/config/index.js');
const { createApp } = await import('../src/app.js');

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function stopTestServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe('Phase 1: Config loader', () => {
  it('parses valid environment variables and freezes config', () => {
    const parsed = loadConfig({
      NODE_ENV: 'production',
      PORT: '8080',
      TRUST_PROXY: '1',
      CORS_ORIGIN: 'https://portal.example.com, https://admin.example.com',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
      REDIS_URL: 'redis://localhost:6379',
      ROUTER_DRIVER: 'mikrotik',
      MIKROTIK_HOST: '192.168.88.1',
      MIKROTIK_USER: 'billing-api',
      MIKROTIK_PASSWORD: 'router-secret',
      MPESA_ENV: 'production',
      MPESA_CONSUMER_KEY: 'key',
      MPESA_CONSUMER_SECRET: 'secret',
      MPESA_SHORTCODE: '123456',
      MPESA_PASSKEY: 'passkey',
      MPESA_CALLBACK_BASE_URL: 'https://api.example.com',
      MPESA_CALLBACK_SECRET: 'production-callback-secret-1234',
      JWT_SECRET: 'a-very-long-production-jwt-secret-key-32-chars',
      ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      VOUCHER_PEPPER: 'a-very-long-production-voucher-pepper-32-chars',
    });

    assert.equal(parsed.port, 8080);
    assert.equal(parsed.isProd, true);
    assert.deepEqual(parsed.corsOrigins, ['https://portal.example.com', 'https://admin.example.com']);
    assert.equal(parsed.routerDriver, 'mikrotik');
    assert.equal(parsed.router.tlsRejectUnauthorized, true);
    assert.equal(parsed.mpesa.baseUrl, 'https://api.safaricom.co.ke');
    assert.equal(Object.isFrozen(parsed), true);
  });

  it('fails fast in production when M-Pesa credentials are missing', () => {
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
          REDIS_URL: 'redis://localhost:6379',
        }),
      /MPESA_CONSUMER_KEY/,
    );
  });

  it('fails fast when required env vars are missing', () => {
    assert.throws(
      () => loadConfig({ NODE_ENV: 'test', REDIS_URL: 'redis://localhost:6379' }),
      /DATABASE_URL/,
    );
  });
});

describe('Phase 1: HTTP API endpoints & middleware', () => {
  const samplePackages = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      code: '1HR',
      name: '1 Hour Express',
      description: 'Fast browsing for 1 hour',
      priceKes: 10,
      durationMinutes: 60,
      dataLimitMb: null,
      downloadSpeedKbps: 5120,
      uploadSpeedKbps: 2048,
      maxDevices: 1,
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      code: '1DAY',
      name: '24 Hour Pass',
      description: 'Full-day access',
      priceKes: 50,
      durationMinutes: 1440,
      dataLimitMb: null,
      downloadSpeedKbps: 10240,
      uploadSpeedKbps: 5120,
      maxDevices: 1,
    },
  ];

  let healthy = true;
  let lastQueryArgs = null;
  let server;
  let baseUrl;

  before(async () => {
    const app = createApp({
      healthChecks: {
        checkDatabase: async () => (healthy ? { status: 'up', latencyMs: 2 } : { status: 'down', latencyMs: 10, error: 'offline' }),
        checkRedis: async () => ({ status: 'up', latencyMs: 1 }),
      },
      packagesService: {
        listActivePackages: async ({ code } = {}) => {
          lastQueryArgs = { code };
          return code ? samplePackages.filter((pkg) => pkg.code === code) : samplePackages;
        },
      },
    });

    ({ server, baseUrl } = await startTestServer(app));
  });

  after(async () => {
    await stopTestServer(server);
  });

  it('GET /health returns 200 with ok status and security headers when dependencies are up', async () => {
    healthy = true;
    const res = await fetch(`${baseUrl}/health`);
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.status, 'ok');
    assert.equal(body.routerDriver, 'mock');
    assert.equal(body.dependencies.postgres.status, 'up');
    assert.equal(body.dependencies.redis.status, 'up');
    assert.ok(res.headers.get('x-request-id'));
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-powered-by'), null);
  });

  it('GET /health returns 503 degraded when a dependency is down', async () => {
    healthy = false;
    const res = await fetch(`${baseUrl}/health`);
    const body = await res.json();

    assert.equal(res.status, 503);
    assert.equal(body.status, 'degraded');
    assert.equal(body.dependencies.postgres.status, 'down');
    assert.equal(body.dependencies.redis.status, 'up');
  });

  it('GET /api/packages returns active packages and rate-limit headers', async () => {
    const res = await fetch(`${baseUrl}/api/packages`);
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.meta.count, 2);
    assert.equal(body.data[0].code, '1HR');
    assert.equal(body.data[0].routerProfileName, undefined);
    assert.ok(res.headers.get('ratelimit'));
  });

  it('GET /api/packages?code=1day normalizes code to uppercase and filters', async () => {
    const res = await fetch(`${baseUrl}/api/packages?code=1day`);
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(lastQueryArgs, { code: '1DAY' });
    assert.equal(body.meta.count, 1);
    assert.equal(body.data[0].code, '1DAY');
  });

  it('GET /api/packages rejects unknown query parameters via Zod validation', async () => {
    const res = await fetch(`${baseUrl}/api/packages?unexpected=true`);
    const body = await res.json();

    assert.equal(res.status, 400);
    assert.equal(body.error.code, 'VALIDATION_ERROR');
    assert.ok(Array.isArray(body.error.details));
    assert.ok(body.error.requestId);
  });

  it('returns consistent 404 envelope for unknown routes', async () => {
    const res = await fetch(`${baseUrl}/api/non-existent`);
    const body = await res.json();

    assert.equal(res.status, 404);
    assert.equal(body.error.code, 'NOT_FOUND');
    assert.ok(body.error.requestId);
  });

  it('returns 400 INVALID_JSON on malformed JSON payloads', async () => {
    const res = await fetch(`${baseUrl}/api/packages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"broken": ',
    });
    const body = await res.json();

    assert.equal(res.status, 400);
    assert.equal(body.error.code, 'INVALID_JSON');
  });
});
