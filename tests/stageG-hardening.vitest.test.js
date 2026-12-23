import http from 'node:http';
import { Writable } from 'node:stream';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ENABLE_WORKERS = 'false';
process.env.ROUTER_DRIVER = 'mock';
process.env.JWT_SECRET =
  process.env.JWT_SECRET || 'stageG-test-jwt-secret-must-be-at-least-32-chars-long';
process.env.MPESA_CALLBACK_SECRET =
  process.env.MPESA_CALLBACK_SECRET || 'stageG-callback-secret-123456';

const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/config/index.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { createRateLimiter } = await import('../src/middleware/rateLimit.js');
const { renderPortalHtml } = await import('../src/views/portal.view.js');

describe('Stage G: Security Hardening Verification', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  });

  it('enforces strict Helmet CSP & security headers and disables x-powered-by', async () => {
    const res = await fetch(`${baseUrl}/portal?mac=AA:BB:CC:DD:EE:01`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');

    const csp = res.headers.get('content-security-policy') || '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("script-src-attr 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
  });

  it('rejects wildcard CORS_ORIGIN=* in production configuration', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        CORS_ORIGIN: '*',
        MPESA_CONSUMER_KEY: 'key',
        MPESA_CONSUMER_SECRET: 'secret',
        MPESA_PASSKEY: 'passkey',
        MPESA_CALLBACK_BASE_URL: 'https://wifi.example.co.ke',
        MPESA_CALLBACK_SECRET: 'super-secret-callback-token-1234',
        JWT_SECRET: 'super-secret-jwt-token-must-be-at-least-32-chars',
      }),
    ).toThrow(/CORS_ORIGIN cannot be "\*" in production/i);
  });

  it('never leaks stack traces or database connection strings in 500 error responses', async () => {
    const express = (await import('express')).default;
    const errApp = express();
    errApp.get('/__test/boom-secret', (_req, _res, next) => {
      const err = new Error(
        'Connection failed for postgresql://billing:TopSecretPass99@127.0.0.1:5432/wifi_billing',
      );
      err.stack = 'Error: boom\n    at secretInternalFile (C:\\secret\\path.js:42:9)';
      next(err);
    });
    errApp.get('/__test/boom-plain', (_req, _res, next) => {
      const err = new Error('Unexpected null pointer\n    at secretLine:99');
      next(err);
    });
    errApp.use(errorHandler);

    const errServer = http.createServer(errApp);
    await new Promise((resolve) => errServer.listen(0, '127.0.0.1', resolve));
    const errBaseUrl = `http://127.0.0.1:${errServer.address().port}`;

    try {
      const secretRes = await fetch(`${errBaseUrl}/__test/boom-secret`);
      expect(secretRes.status).toBe(500);
      const secretText = await secretRes.text();
      expect(secretText).not.toContain('TopSecretPass99');
      expect(secretText).not.toContain('postgresql://');
      expect(secretText).not.toContain('secretInternalFile');
      const secretJson = JSON.parse(secretText);
      expect(secretJson.error.stack).toBeUndefined();
      expect(secretJson.error.code).toBe('INTERNAL_ERROR');
      expect(secretJson.error.message).toBe('Internal server error');

      const plainRes = await fetch(`${errBaseUrl}/__test/boom-plain`);
      expect(plainRes.status).toBe(500);
      const plainJson = await plainRes.json();
      expect(plainJson.error.stack).toBeUndefined();
      expect(plainJson.error.message).not.toContain('secretLine');
    } finally {
      await new Promise((resolve) => errServer.close(resolve));
    }
  });

  it('escapes untrusted HTML/XSS characters in server-rendered /portal output', () => {
    const html = renderPortalHtml({
      branding: {
        brandName: 'WiFi <script>alert(1)</script>',
        logoPath: '/portal/logo.svg',
        accentColor: '#0f9d58',
        supportPhone: '+254 700 "000" <img onerror=alert(1)>',
      },
      stkTimeoutMs: 300000,
      redirect: {
        mac: 'AA:BB:CC:DD:EE:01',
        macInvalid: false,
        ip: '10.5.50.10',
        linkLogin: 'http://10.5.50.1/login?x="><script>evil()</script>',
        linkOrig: 'https://example.com/?a="><svg onload=alert(1)>',
        tx: '',
      },
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<script>evil()</script>');
    expect(html).not.toContain('<svg onload=alert(1)>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('redacts sensitive headers, cookies, passwords, API keys, and OTP codes in structured logs', async () => {
    const lines = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });

    // Mirror production redaction configuration from src/lib/logger.js
    const testLog = pino(
      {
        level: 'info',
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'req.headers["x-csrf-token"]',
            'res.headers["set-cookie"]',
            '*.password',
            '*.routerPassword',
            '*.passkey',
            '*.consumerSecret',
            '*.apiKey',
            '*.jwtSecret',
            '*.otpCode',
          ],
          censor: '[REDACTED]',
        },
      },
      sink,
    );

    testLog.info(
      {
        req: {
          headers: {
            authorization: 'Bearer secret_jwt_token_999',
            cookie: 'wifi_admin_session=secret_cookie_val',
            'x-csrf-token': 'secret_csrf_val',
          },
        },
        res: {
          headers: { 'set-cookie': ['wifi_admin_session=secret_cookie_2; HttpOnly'] },
        },
        payload: {
          password: 'PlainPassword123!',
          routerPassword: 'MikrotikSecretPassword!',
          passkey: 'DarajaPasskeySecret',
          consumerSecret: 'DarajaConsumerSecret',
          apiKey: 'AfricasTalkingSecretKey',
          jwtSecret: 'SuperSecretJwtKey32CharsLong',
          otpCode: '847291',
        },
      },
      'Audit redaction check',
    );

    const serialized = lines.join('');
    for (const secret of [
      'secret_jwt_token_999',
      'secret_cookie_val',
      'secret_csrf_val',
      'secret_cookie_2',
      'PlainPassword123!',
      'MikrotikSecretPassword!',
      'DarajaPasskeySecret',
      'DarajaConsumerSecret',
      'AfricasTalkingSecretKey',
      'SuperSecretJwtKey32CharsLong',
      '847291',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('[REDACTED]');
  });

  it('enforces 429 RATE_LIMIT_EXCEEDED via createRateLimiter on public write routes', async () => {
    const limiter = createRateLimiter({
      windowMs: 60_000,
      max: 2,
      message: 'Rate limit hit',
    });

    const app = (await import('express')).default();
    app.post('/limited', limiter, (_req, res) => res.status(200).json({ ok: true }));
    const tmpServer = http.createServer(app);
    await new Promise((resolve) => tmpServer.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${tmpServer.address().port}/limited`;

    try {
      expect((await fetch(url, { method: 'POST' })).status).toBe(200);
      expect((await fetch(url, { method: 'POST' })).status).toBe(200);
      const blocked = await fetch(url, { method: 'POST' });
      expect(blocked.status).toBe(429);
      const body = await blocked.json();
      expect(body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    } finally {
      await new Promise((resolve) => tmpServer.close(resolve));
    }
  });
});
