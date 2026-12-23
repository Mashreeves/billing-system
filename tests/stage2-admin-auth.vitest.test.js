import crypto from 'node:crypto';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://billing:test@localhost:5432/wifi_billing_test';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { createAdminService } = await import('../src/services/admin.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { ADMIN_CSRF_COOKIE, ADMIN_SESSION_COOKIE } = await import('../src/middleware/auth.js');

const TEST_JWT_SECRET = 'stage2-super-secure-jwt-secret-key-2026-abcdef123456';
const OWNER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STAFF_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SEED_OWNER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function parseSetCookieHeaders(res) {
  const rawList =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')]
        : [];

  const cookies = {};
  for (const raw of rawList) {
    const [pair, ...attrs] = raw.split(';').map((p) => p.trim());
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    cookies[name] = {
      value,
      raw,
      attrs: attrs.map((a) => a.toLowerCase()),
    };
  }
  return cookies;
}

function cookieHeaderFrom(cookies) {
  return Object.entries(cookies)
    .filter(([, entry]) => entry && entry.value !== undefined)
    .map(([name, entry]) => `${name}=${entry.value}`)
    .join('; ');
}

function createStage2Prisma({ admins }) {
  const state = {
    admins: new Map(admins.map((a) => [a.id, { ...a }])),
    transactions: new Map(),
    sessions: new Map(),
    routers: new Map(),
    packages: new Map(),
  };

  function pick(obj, select) {
    if (!obj || !select) return obj ? { ...obj } : null;
    const out = {};
    for (const [k, v] of Object.entries(select)) {
      if (v === true && k in obj) out[k] = obj[k];
    }
    return out;
  }

  function filterTransactions(where = {}) {
    return [...state.transactions.values()].filter((tx) => {
      if (where.status && tx.status !== where.status) return false;
      if (where.createdAt?.gte && new Date(tx.createdAt) < where.createdAt.gte) return false;
      if (where.createdAt?.lte && new Date(tx.createdAt) > where.createdAt.lte) return false;
      return true;
    });
  }

  return {
    _state: state,
    adminUser: {
      async findUnique({ where, select }) {
        let found = null;
        if (where.id) found = state.admins.get(where.id) || null;
        else if (where.email) {
          found = [...state.admins.values()].find((a) => a.email === where.email) || null;
        }
        return select ? pick(found, select) : found ? { ...found } : null;
      },
      async findMany({ select } = {}) {
        return [...state.admins.values()].map((a) => (select ? pick(a, select) : { ...a }));
      },
      async update({ where, data }) {
        const admin = state.admins.get(where.id);
        if (!admin) throw new Error('Admin not found');
        Object.assign(admin, data, { updatedAt: new Date() });
        return { ...admin };
      },
    },
    transaction: {
      async aggregate({ where }) {
        const rows = filterTransactions(where);
        const sum = rows.reduce((acc, tx) => acc + tx.amountKes, 0);
        return { _sum: { amountKes: rows.length ? sum : null }, _count: { _all: rows.length } };
      },
      async count({ where }) {
        return filterTransactions(where).length;
      },
      async findMany({ where, skip = 0, take = 50 }) {
        return filterTransactions(where)
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(skip, skip + take)
          .map((tx) => ({ ...tx, package: null, session: null }));
      },
    },
    session: {
      async count({ where = {} }) {
        return [...state.sessions.values()].filter((s) => {
          if (where.status && s.status !== where.status) return false;
          return true;
        }).length;
      },
    },
    router: {
      async findFirst({ where = {} }) {
        for (const r of state.routers.values()) {
          if (where.driver && r.driver !== where.driver) continue;
          return { ...r };
        }
        return null;
      },
      async findUnique({ where }) {
        if (where.id) return state.routers.get(where.id) ? { ...state.routers.get(where.id) } : null;
        if (where.name) {
          const found = [...state.routers.values()].find((r) => r.name === where.name);
          return found ? { ...found } : null;
        }
        return null;
      },
      async findMany() {
        return [...state.routers.values()]
          .sort((a, b) => a.createdAt - b.createdAt)
          .map((r) => ({ ...r }));
      },
      async create({ data }) {
        const created = {
          id: crypto.randomUUID(),
          username: null,
          password: null,
          useTls: false,
          hotspotServer: 'all',
          location: null,
          isActive: true,
          lastStatus: null,
          lastLatencyMs: null,
          lastCheckedAt: null,
          lastError: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        state.routers.set(created.id, created);
        return { ...created };
      },
    },
  };
}

describe('Stage 2: Admin Dashboard Auth Cookies, CSRF, Forced Rotation, RBAC & SPA Hosting', () => {
  let server;
  let baseUrl;
  let fakePrisma;
  const authConfig = {
    jwtSecret: TEST_JWT_SECRET,
    jwtExpiresIn: '60m',
    sessionTimeoutMinutes: 60,
    cookieSecure: false,
  };

  beforeAll(async () => {
    const [ownerHash, staffHash, seedDefaultHash] = await Promise.all([
      bcrypt.hash('OwnerStrong#2026!', 6),
      bcrypt.hash('StaffStrong#2026!', 6),
      bcrypt.hash('ChangeMe123!', 6),
    ]);

    fakePrisma = createStage2Prisma({
      admins: [
        {
          id: OWNER_ID,
          email: 'owner@wifibilling.local',
          passwordHash: ownerHash,
          name: 'Workspace Owner',
          role: 'OWNER',
          isActive: true,
          lastLoginAt: null,
          createdAt: new Date(),
        },
        {
          id: STAFF_ID,
          email: 'staff@wifibilling.local',
          passwordHash: staffHash,
          name: 'Frontdesk Staff',
          role: 'STAFF',
          isActive: true,
          lastLoginAt: null,
          createdAt: new Date(),
        },
        {
          id: SEED_OWNER_ID,
          email: 'first-login@wifibilling.local',
          passwordHash: seedDefaultHash,
          name: 'Initial Bootstrap Admin',
          role: 'OWNER',
          isActive: true,
          lastLoginAt: null,
          createdAt: new Date(),
        },
      ],
    });

    const mockRouter = createMockRouter({ log: silentLogger });
    const fakeMpesa = { isConfigured: () => false };

    const adminService = createAdminService({
      prismaClient: fakePrisma,
      mpesa: fakeMpesa,
      router: mockRouter,
      authConfig,
      log: silentLogger,
    });

    const app = createApp({
      prismaClient: fakePrisma,
      adminService,
      mpesaService: fakeMpesa,
      authConfig,
      appConfig: { nodeEnv: 'development', routerDriver: 'mock' },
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

  it('sets httpOnly session cookie and CSRF cookie on login, and authenticates /me and /stats/summary via cookie only', async () => {
    const loginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@wifibilling.local', password: 'OwnerStrong#2026!' }),
    });

    expect(loginRes.status).toBe(200);
    const loginBody = await loginRes.json();
    expect(loginBody.data.admin.effectiveRole).toBe('OWNER');
    expect(loginBody.data.admin.mustChangePassword).toBe(false);
    expect(loginBody.data.csrfToken).toBeTruthy();
    expect(loginBody.data.sessionExpiresAt).toBeTruthy();

    const setCookies = parseSetCookieHeaders(loginRes);
    expect(setCookies[ADMIN_SESSION_COOKIE]).toBeDefined();
    expect(setCookies[ADMIN_SESSION_COOKIE].attrs).toContain('httponly');
    expect(setCookies[ADMIN_SESSION_COOKIE].attrs).toContain('samesite=lax');
    expect(setCookies[ADMIN_CSRF_COOKIE]).toBeDefined();
    expect(setCookies[ADMIN_CSRF_COOKIE].value).toBe(loginBody.data.csrfToken);

    const cookieHeader = cookieHeaderFrom(setCookies);

    // Cookie-only GET /auth/me works with zero Authorization header
    const meRes = await fetch(`${baseUrl}/api/admin/auth/me`, {
      headers: { cookie: cookieHeader },
    });
    const meBody = await meRes.json();
    expect(meRes.status).toBe(200);
    expect(meBody.data.email).toBe('owner@wifibilling.local');
    expect(meBody.data.effectiveRole).toBe('OWNER');
    expect(meBody.data.csrfToken).toBe(loginBody.data.csrfToken);
    expect(meBody.data.sessionExpiresAt).toBeTruthy();

    // Brand-new system overview stats return clean zero values + thisWeek + routers
    const statsRes = await fetch(`${baseUrl}/api/admin/stats/summary`, {
      headers: { cookie: cookieHeader },
    });
    const statsBody = await statsRes.json();
    expect(statsRes.status).toBe(200);
    expect(statsBody.data.today.revenueKes).toBe(0);
    expect(statsBody.data.thisWeek).toEqual({
      revenueKes: 0,
      successfulPayments: 0,
      failedPayments: 0,
      pendingPayments: 0,
    });
    expect(statsBody.data.last7Days).toHaveLength(7);
    expect(statsBody.data.routers.total).toBeGreaterThanOrEqual(1);
    expect(statsBody.data.routers.online).toBeGreaterThanOrEqual(1);
  });

  it('enforces double-submit CSRF token on cookie-authenticated mutations and logout', async () => {
    const loginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@wifibilling.local', password: 'OwnerStrong#2026!' }),
    });
    const loginBody = await loginRes.json();
    const cookies = parseSetCookieHeaders(loginRes);
    const cookieHeader = cookieHeaderFrom(cookies);
    const csrfToken = loginBody.data.csrfToken;

    // Missing X-CSRF-Token on POST -> 403
    const missingCsrfRes = await fetch(`${baseUrl}/api/admin/routers`, {
      method: 'POST',
      headers: {
        cookie: cookieHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'NoCsrfRouter', driver: 'mikrotik', host: '10.0.0.1', port: 8728 }),
    });
    expect(missingCsrfRes.status).toBe(403);

    // Wrong X-CSRF-Token on POST -> 403
    const wrongCsrfRes = await fetch(`${baseUrl}/api/admin/routers`, {
      method: 'POST',
      headers: {
        cookie: cookieHeader,
        'x-csrf-token': '0'.repeat(64),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'BadCsrfRouter', driver: 'mikrotik', host: '10.0.0.2', port: 8728 }),
    });
    expect(wrongCsrfRes.status).toBe(403);

    // Matching X-CSRF-Token succeeds -> 201
    const okCsrfRes = await fetch(`${baseUrl}/api/admin/routers`, {
      method: 'POST',
      headers: {
        cookie: cookieHeader,
        'x-csrf-token': csrfToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'ValidCsrfRouter', driver: 'mikrotik', host: '10.0.0.3', port: 8728 }),
    });
    expect(okCsrfRes.status).toBe(201);

    // Logout without CSRF fails -> 403
    const badLogoutRes = await fetch(`${baseUrl}/api/admin/auth/logout`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    expect(badLogoutRes.status).toBe(403);

    // Logout with valid CSRF succeeds and clears both cookies
    const okLogoutRes = await fetch(`${baseUrl}/api/admin/auth/logout`, {
      method: 'POST',
      headers: {
        cookie: cookieHeader,
        'x-csrf-token': csrfToken,
      },
    });
    expect(okLogoutRes.status).toBe(200);
    const clearedCookies = parseSetCookieHeaders(okLogoutRes);
    expect(clearedCookies[ADMIN_SESSION_COOKIE].value).toBe('');
    expect(clearedCookies[ADMIN_CSRF_COOKIE].value).toBe('');
  });

  it('forces first-login password rotation when using default seed password and validates password strength', async () => {
    const loginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'first-login@wifibilling.local', password: 'ChangeMe123!' }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = await loginRes.json();
    expect(loginBody.data.admin.mustChangePassword).toBe(true);
    expect(loginBody.data.admin.usingDefaultPassword).toBe(true);

    const cookies = parseSetCookieHeaders(loginRes);
    const cookieHeader = cookieHeaderFrom(cookies);
    const csrfToken = loginBody.data.csrfToken;

    // Operational endpoints are blocked until password is rotated
    const blockedStatsRes = await fetch(`${baseUrl}/api/admin/stats/summary`, {
      headers: { cookie: cookieHeader },
    });
    const blockedBody = await blockedStatsRes.json();
    expect(blockedStatsRes.status).toBe(403);
    expect(blockedBody.error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    // /auth/me remains accessible so the UI can route to /admin/change-password
    const meRes = await fetch(`${baseUrl}/api/admin/auth/me`, {
      headers: { cookie: cookieHeader },
    });
    expect(meRes.status).toBe(200);

    // Weak passwords fail Zod strength policy (400)
    const weakCandidates = [
      'short1!A', // < 10 chars
      'alllowercase123!', // no uppercase
      'ALLUPPERCASE123!', // no lowercase
      'NoDigitsHere!!', // no digit
      'NoSymbolsHere123', // no special character
      'ChangeMe123!', // identical to current
    ];
    for (const weak of weakCandidates) {
      const weakRes = await fetch(`${baseUrl}/api/admin/auth/change-password`, {
        method: 'POST',
        headers: {
          cookie: cookieHeader,
          'x-csrf-token': csrfToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ currentPassword: 'ChangeMe123!', newPassword: weak }),
      });
      expect(weakRes.status).toBe(400);
    }

    // Strong password change succeeds and unlocks operational endpoints immediately
    const changeRes = await fetch(`${baseUrl}/api/admin/auth/change-password`, {
      method: 'POST',
      headers: {
        cookie: cookieHeader,
        'x-csrf-token': csrfToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        currentPassword: 'ChangeMe123!',
        newPassword: 'RotatedStrong#2026!',
      }),
    });
    const changeBody = await changeRes.json();
    expect(changeRes.status).toBe(200);
    expect(changeBody.data.changed).toBe(true);
    expect(changeBody.data.mustChangePassword).toBe(false);

    const unlockedStatsRes = await fetch(`${baseUrl}/api/admin/stats/summary`, {
      headers: { cookie: cookieHeader },
    });
    expect(unlockedStatsRes.status).toBe(200);
  });

  it('enforces OWNER vs STAFF role access control on GET /api/admin/system/info', async () => {
    const [ownerLogin, staffLogin] = await Promise.all([
      fetch(`${baseUrl}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'owner@wifibilling.local', password: 'OwnerStrong#2026!' }),
      }),
      fetch(`${baseUrl}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'staff@wifibilling.local', password: 'StaffStrong#2026!' }),
      }),
    ]);

    const ownerCookie = cookieHeaderFrom(parseSetCookieHeaders(ownerLogin));
    const staffCookie = cookieHeaderFrom(parseSetCookieHeaders(staffLogin));
    const staffLoginBody = await staffLogin.json();
    expect(staffLoginBody.data.admin.effectiveRole).toBe('STAFF');

    // STAFF can view Overview stats
    const staffStatsRes = await fetch(`${baseUrl}/api/admin/stats/summary`, {
      headers: { cookie: staffCookie },
    });
    expect(staffStatsRes.status).toBe(200);

    // STAFF is forbidden from OWNER-only system info
    const staffSystemRes = await fetch(`${baseUrl}/api/admin/system/info`, {
      headers: { cookie: staffCookie },
    });
    expect(staffSystemRes.status).toBe(403);

    // OWNER can access system info, and response contains zero secrets
    const ownerSystemRes = await fetch(`${baseUrl}/api/admin/system/info`, {
      headers: { cookie: ownerCookie },
    });
    const ownerSystemBody = await ownerSystemRes.json();
    expect(ownerSystemRes.status).toBe(200);
    expect(ownerSystemBody.data.routerDriver).toBe('mock');
    expect(ownerSystemBody.data.sessionTimeoutMinutes).toBe(60);
    expect(ownerSystemBody.data.adminCounts.owners).toBeGreaterThanOrEqual(1);
    expect(ownerSystemBody.data.adminCounts.staff).toBe(1);
    expect(JSON.stringify(ownerSystemBody)).not.toContain(TEST_JWT_SECRET);
  });

  it('rejects expired admin session cookies with 401', async () => {
    const expiredJwt = jwt.sign(
      { sub: OWNER_ID, email: 'owner@wifibilling.local', role: 'OWNER' },
      TEST_JWT_SECRET,
      { algorithm: 'HS256', expiresIn: -10, issuer: 'wifi-billing' },
    );

    const res = await fetch(`${baseUrl}/api/admin/auth/me`, {
      headers: { cookie: `${ADMIN_SESSION_COOKIE}=${expiredJwt}` },
    });
    expect(res.status).toBe(401);
  });

  it('serves React SPA routes under /admin/* with strict CSP and returns 404 for missing /admin/assets/*', async () => {
    for (const route of ['/admin/', '/admin/login', '/admin/security', '/admin/unknown-page']) {
      const res = await fetch(`${baseUrl}${route}`);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(html).toContain('<div id="root"></div>');

      const csp = res.headers.get('content-security-policy') || '';
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).not.toContain('unsafe-inline');
    }

    const missingAssetRes = await fetch(`${baseUrl}/admin/assets/does-not-exist-12345.js`);
    expect(missingAssetRes.status).toBe(404);
  });
});
