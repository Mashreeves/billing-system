import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');
const { loadConfig } = await import('../src/config/index.js');
const { signPortalAccessToken } = await import('../src/lib/portalToken.js');
const { prisma } = await import('../src/lib/prisma.js');
const { createAdminService } = await import('../src/services/admin.service.js');
const { createMockRouter } = await import('../src/services/drivers/mock.router.js');
const { createSessionService } = await import('../src/services/session.service.js');
const { createVoucherService } = await import('../src/services/voucher.service.js');
const { evaluateProductionReadiness } = await import('../scripts/check-prod-readiness.js');
const { generateSecrets } = await import('../scripts/generate-secrets.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const TEST_AUTH_SECRET = 'prelaunch-test-jwt-secret-must-be-at-least-32-chars-long';
const TEST_PEPPER = 'prelaunch-test-voucher-pepper-secret-at-least-32-chars';

describe('Pre-Launch Fixes (Tasks 1-5): Security, Docker, Fail-Fast Config, Scripts & RADIUS NAS Sync', () => {
  const runId = crypto.randomBytes(3).toString('hex');
  const createdRouterIds = [];
  const createdNasNames = [];
  const createdAdminIds = [];
  const createdTransactionIds = [];
  const createdSessionIds = [];
  const createdCustomerIds = [];
  const createdPackageIds = [];
  const createdVoucherIds = [];

  let server;
  let baseUrl;
  let ownerCookies = '';
  let ownerCsrf = '';
  let staffCookies = '';
  let staffCsrf = '';
  let testPkg;
  let voucherSvc;
  let adminSvc;

  beforeAll(async () => {
    const ownerPass = 'PreLaunchOwner#99';
    const staffPass = 'PreLaunchStaff#99';

    const owner = await prisma.adminUser.create({
      data: {
        email: `prelaunch-owner-${runId}@example.com`,
        name: 'PreLaunch Owner',
        role: 'OWNER',
        passwordHash: await bcrypt.hash(ownerPass, 10),
        isActive: true,
        mustChangePassword: false,
      },
    });
    createdAdminIds.push(owner.id);

    const staff = await prisma.adminUser.create({
      data: {
        email: `prelaunch-staff-${runId}@example.com`,
        name: 'PreLaunch Staff',
        role: 'STAFF',
        passwordHash: await bcrypt.hash(staffPass, 10),
        isActive: true,
        mustChangePassword: false,
      },
    });
    createdAdminIds.push(staff.id);

    testPkg = await prisma.package.create({
      data: {
        code: `PL${runId.toUpperCase()}`,
        name: 'PreLaunch Test Pass',
        priceKes: 25,
        durationMinutes: 60,
        downloadSpeedKbps: 5120,
        uploadSpeedKbps: 2048,
        maxDevices: 1,
        routerProfileName: 'pkg-1hr-5m',
        isActive: true,
      },
    });
    createdPackageIds.push(testPkg.id);

    const mockRouter = createMockRouter({ log: silentLogger });
    const testAuthConfig = {
      jwtSecret: TEST_AUTH_SECRET,
      jwtExpiresIn: '1h',
      sessionTimeoutMinutes: 60,
      cookieSecure: false,
    };

    const sessionSvc = createSessionService({
      prismaClient: prisma,
      router: mockRouter,
      queues: {
        async enqueueAuthorizeSession() {},
        async enqueueProvisionSession() {},
      },
      invalidateCache: async () => {},
      log: silentLogger,
    });

    voucherSvc = createVoucherService({
      prismaClient: prisma,
      sessions: sessionSvc,
      voucherConfig: {
        pepper: TEST_PEPPER,
        previousPepper: '',
        minResponseMs: 0,
        revealTtlSeconds: 600,
      },
      log: silentLogger,
    });

    adminSvc = createAdminService({
      prismaClient: prisma,
      sessions: sessionSvc,
      router: mockRouter,
      authConfig: testAuthConfig,
      log: silentLogger,
    });

    const app = createApp({
      prismaClient: prisma,
      sessionService: sessionSvc,
      voucherService: voucherSvc,
      adminService: adminSvc,
      authConfig: testAuthConfig,
    });

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    async function loginAs(email, password) {
      const res = await fetch(`${baseUrl}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const setCookies = res.headers.getSetCookie?.() || [];
      const cookies = setCookies.map((c) => c.split(';')[0]).join('; ');
      const body = await res.json();
      return { cookies, csrf: body.data.csrfToken };
    }

    const ownerAuth = await loginAs(owner.email, ownerPass);
    ownerCookies = ownerAuth.cookies;
    ownerCsrf = ownerAuth.csrf;

    const staffAuth = await loginAs(staff.email, staffPass);
    staffCookies = staffAuth.cookies;
    staffCsrf = staffAuth.csrf;
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (createdVoucherIds.length > 0) {
      await prisma.voucher.deleteMany({ where: { id: { in: createdVoucherIds } } }).catch(() => {});
    }
    if (createdSessionIds.length > 0) {
      await prisma.session.deleteMany({ where: { id: { in: createdSessionIds } } }).catch(() => {});
    }
    if (createdTransactionIds.length > 0) {
      await prisma.transaction
        .deleteMany({ where: { id: { in: createdTransactionIds } } })
        .catch(() => {});
    }
    if (createdCustomerIds.length > 0) {
      await prisma.customer.deleteMany({ where: { id: { in: createdCustomerIds } } }).catch(() => {});
    }
    if (createdPackageIds.length > 0) {
      await prisma.package.deleteMany({ where: { id: { in: createdPackageIds } } }).catch(() => {});
    }
    if (createdRouterIds.length > 0) {
      await prisma.router.deleteMany({ where: { id: { in: createdRouterIds } } }).catch(() => {});
    }
    if (createdNasNames.length > 0) {
      await prisma.radNas
        .deleteMany({ where: { nasname: { in: createdNasNames } } })
        .catch(() => {});
    }
    if (createdAdminIds.length > 0) {
      await prisma.adminAuditLog
        .deleteMany({ where: { adminId: { in: createdAdminIds } } })
        .catch(() => {});
      await prisma.adminUser.deleteMany({ where: { id: { in: createdAdminIds } } }).catch(() => {});
    }
  });

  it('Task 1: enforces signed portal cookie on /api/vouchers/reveal, blocks bare phone routerLogin on /api/portal/recover, and closes /api/sessions/reconnect cross-MAC bypass', async () => {
    const mac = `AA:BB:CC:E1:${runId.slice(0, 2).toUpperCase()}:${runId.slice(2, 4).toUpperCase()}`;
    const otherMac = `AA:BB:CC:E2:${runId.slice(0, 2).toUpperCase()}:${runId.slice(2, 4).toUpperCase()}`;
    const phone = `25478${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    const receipt = `QPL${runId.toUpperCase()}99`;

    const customer = await prisma.customer.create({
      data: { phone, lastMacAddress: mac },
    });
    createdCustomerIds.push(customer.id);

    const tx = await prisma.transaction.create({
      data: {
        customerId: customer.id,
        packageId: testPkg.id,
        phone,
        macAddress: mac,
        amountKes: testPkg.priceKes,
        status: 'PAID',
        mpesaReceiptNumber: receipt,
        paidAt: new Date(),
      },
    });
    createdTransactionIds.push(tx.id);

    const session = await prisma.session.create({
      data: {
        transactionId: tx.id,
        customerId: customer.id,
        packageId: testPkg.id,
        macAddress: mac,
        routerUsername: `wf_pl_${runId}`,
        routerPassword: `pw_pl_${runId}`,
        routerProfileName: 'pkg-1hr-5m',
        durationMinutes: 60,
        status: 'ACTIVE',
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    createdSessionIds.push(session.id);

    const issued = await voucherSvc.issuePaymentVoucherForTransaction({ transaction: tx, session });
    createdVoucherIds.push(issued.voucher.id);

    // 1A. POST /api/vouchers/reveal: missing cookie -> 401
    const noCookieRes = await fetch(`${baseUrl}/api/vouchers/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transactionId: tx.id, mac }),
    });
    expect(noCookieRes.status).toBe(401);

    // 1B. POST /api/vouchers/reveal: wrong MAC / wrong tx cookie -> 403
    const badMacCookie = `wifi_portal_access=${signPortalAccessToken({
      macAddress: otherMac,
      transactionId: tx.id,
      secret: TEST_AUTH_SECRET,
    })}`;
    const badMacRes = await fetch(`${baseUrl}/api/vouchers/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: badMacCookie },
      body: JSON.stringify({ transactionId: tx.id, mac }),
    });
    expect(badMacRes.status).toBe(403);

    const sessionOnlyCookie = `wifi_portal_access=${signPortalAccessToken({
      macAddress: mac,
      sessionId: session.id,
      secret: TEST_AUTH_SECRET,
    })}`;
    const noTidRes = await fetch(`${baseUrl}/api/vouchers/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessionOnlyCookie },
      body: JSON.stringify({ transactionId: tx.id, mac }),
    });
    expect(noTidRes.status).toBe(403);

    // 1C. POST /api/vouchers/reveal: valid bound cookie -> 200 ONCE
    const validCookie = `wifi_portal_access=${signPortalAccessToken({
      macAddress: mac,
      transactionId: tx.id,
      secret: TEST_AUTH_SECRET,
    })}`;
    const okRevealRes = await fetch(`${baseUrl}/api/vouchers/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: validCookie },
      body: JSON.stringify({ transactionId: tx.id, mac }),
    });
    expect(okRevealRes.status).toBe(200);
    expect((await okRevealRes.json()).data.code).toBe(issued.plainCode);

    // 2A. POST /api/portal/recover: bare phone + MAC never returns routerLogin or portal cookie
    const barePhoneRes = await fetch(`${baseUrl}/api/portal/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: phone, mac }),
    });
    const barePhoneBody = await barePhoneRes.json();
    expect(barePhoneRes.status).toBe(200);
    expect(barePhoneBody.data.outcome).toBe('CONNECTED');
    expect(barePhoneBody.data.routerLogin).toBeUndefined();
    expect(barePhoneBody.data.verificationRequiredForRouterLogin).toBe(true);
    expect(
      (barePhoneRes.headers.getSetCookie?.() || []).some((c) =>
        c.startsWith('wifi_portal_access='),
      ),
    ).toBe(false);

    // 2B. POST /api/portal/recover: verified M-Pesa receipt + same MAC returns routerLogin + cookie
    const verifiedReceiptRes = await fetch(`${baseUrl}/api/portal/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: receipt, mac }),
    });
    const verifiedReceiptBody = await verifiedReceiptRes.json();
    expect(verifiedReceiptRes.status).toBe(200);
    expect(verifiedReceiptBody.data.routerLogin).toEqual({
      username: `wf_pl_${runId}`,
      password: `pw_pl_${runId}`,
    });
    expect(
      (verifiedReceiptRes.headers.getSetCookie?.() || []).some((c) =>
        c.startsWith('wifi_portal_access='),
      ),
    ).toBe(true);

    // 3. POST /api/sessions/reconnect: cross-MAC attempt is blocked with 409 (no R1 OTP bypass)
    const crossMacReconnect = await fetch(`${baseUrl}/api/sessions/reconnect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mpesaReceiptNumber: receipt,
        phone,
        macAddress: otherMac,
      }),
    });
    const crossMacBody = await crossMacReconnect.json();
    expect(crossMacReconnect.status).toBe(409);
    expect(crossMacBody.error.code).toBe('SESSION_BOUND_TO_OTHER_DEVICE');
    expect(JSON.stringify(crossMacBody)).not.toContain(`pw_pl_${runId}`);
  });

  it('Task 2 & 4: hardens Dockerfile, backup-db.sh, healthcheck-alert.sh, alogin.html, and prisma/seed.js', () => {
    const dockerfile = fs.readFileSync(path.join(PROJECT_ROOT, 'deploy/Dockerfile'), 'utf8');
    const dockerfileCommands = dockerfile
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(dockerfileCommands).not.toMatch(/npx\s+prisma/);
    expect(dockerfileCommands).toContain('./node_modules/.bin/prisma generate');
    expect(dockerfileCommands).toContain('COPY --from=backend-builder /app/node_modules/.prisma');
    expect(dockerfileCommands).toContain('/opt/prisma-cli');

    const backupSh = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts/backup-db.sh'), 'utf8');
    expect(backupSh).toContain('umask 077');
    expect(backupSh).not.toMatch(/pg_dump\s+"\$\{DATABASE_URL\}"/);
    expect(backupSh).toContain('PGPASSFILE');
    expect(backupSh).toContain('/var/log/wifi-billing/backup.log');

    const alertSh = fs.readFileSync(path.join(PROJECT_ROOT, 'deploy/healthcheck-alert.sh'), 'utf8');
    expect(alertSh).toContain('umask 077');
    expect(alertSh).toContain('mktemp');
    expect(alertSh).toContain('trap ');
    expect(alertSh).not.toContain('/tmp/wifi_health.json');
    expect(alertSh).toContain('jq -n');

    const alogin = fs.readFileSync(
      path.join(PROJECT_ROOT, 'mikrotik/hotspot-html/alogin.html'),
      'utf8',
    );
    expect(alogin).not.toContain("window.location.replace('$(link-redirect)')");
    expect(alogin).not.toContain('url=$(link-redirect)');
    expect(alogin).toContain('data-redirect-esc="$(link-redirect-esc)"');
    expect(alogin).toContain('decodeURIComponent');
    expect(alogin).toContain('/^https?:\\/\\/');

    const seedJs = fs.readFileSync(path.join(PROJECT_ROOT, 'prisma/seed.js'), 'utf8');
    expect(seedJs).toContain('mustChangePassword: true');
  });

  it('Task 3: enforces strict production fail-fast defaults and ROUTER_DRIVER=radius validation in loadConfig and prod:check', () => {
    const secrets = generateSecrets();
    const validMikrotikProd = {
      NODE_ENV: 'production',
      TRUST_PROXY: '1',
      CORS_ORIGIN: 'https://wifi.isp.co.ke',
      DATABASE_URL: 'postgresql://billing:StrongUniquePgPass99@127.0.0.1:5432/wifi_billing',
      REDIS_URL: 'redis://:StrongRedisPass99@127.0.0.1:6379',
      JWT_SECRET: secrets.JWT_SECRET,
      ENCRYPTION_KEY: secrets.ENCRYPTION_KEY,
      VOUCHER_PEPPER: secrets.VOUCHER_PEPPER,
      MPESA_CALLBACK_SECRET: secrets.MPESA_CALLBACK_SECRET,
      MPESA_ENV: 'production',
      MPESA_CONSUMER_KEY: 'live_consumer_key_1234567890',
      MPESA_CONSUMER_SECRET: 'live_consumer_secret_1234567890',
      MPESA_PASSKEY: 'live_passkey_1234567890abcdef',
      MPESA_SHORTCODE: '4123456',
      MPESA_CALLBACK_BASE_URL: 'https://wifi.isp.co.ke',
      ROUTER_DRIVER: 'mikrotik',
      MIKROTIK_HOST: '10.10.0.2',
      MIKROTIK_PORT: '8729',
      MIKROTIK_USER: 'billing-api',
      MIKROTIK_PASSWORD: 'StrongRouterApiPassword!',
      MIKROTIK_TLS: 'true',
      SMS_PROVIDER: 'africastalking',
      AFRICASTALKING_USERNAME: 'isp_prod',
      AFRICASTALKING_API_KEY: 'atsk_live_key_1234567890',
    };

    // Refuses ROUTER_DRIVER=mock in production
    expect(() => loadConfig({ ...validMikrotikProd, ROUTER_DRIVER: 'mock' })).toThrow(
      /ROUTER_DRIVER cannot be "mock" in production/,
    );
    const mockReport = evaluateProductionReadiness(
      { ...validMikrotikProd, ROUTER_DRIVER: 'mock' },
      { adminDistExists: true },
    );
    expect(mockReport.ready).toBe(false);
    expect(mockReport.blockers.map((b) => b.key)).toContain('ROUTER_DRIVER');

    // Refuses sandbox default shortcode 174379 when MPESA_ENV=production
    expect(() => loadConfig({ ...validMikrotikProd, MPESA_SHORTCODE: '174379' })).toThrow(
      /174379/,
    );

    // Enforces TRUST_PROXY >= 1 in production
    expect(() => loadConfig({ ...validMikrotikProd, TRUST_PROXY: '0' })).toThrow(/TRUST_PROXY/);
    const noProxyReport = evaluateProductionReadiness(
      { ...validMikrotikProd, TRUST_PROXY: '0' },
      { adminDistExists: true },
    );
    expect(noProxyReport.ready).toBe(false);
    expect(noProxyReport.blockers.map((b) => b.key)).toContain('TRUST_PROXY');

    // Validates ROUTER_DRIVER=radius requirements in both loadConfig and prod:check
    const radiusMissingEnv = { ...validMikrotikProd, ROUTER_DRIVER: 'radius' };
    expect(() => loadConfig(radiusMissingEnv)).toThrow(/RADIUS_DEFAULT_NAS_IP/);
    expect(() => loadConfig(radiusMissingEnv)).toThrow(/RADIUS_DEFAULT_SECRET/);

    const radFailReport = evaluateProductionReadiness(radiusMissingEnv, { adminDistExists: true });
    expect(radFailReport.ready).toBe(false);
    expect(radFailReport.blockers.map((b) => b.key)).toContain('RADIUS_DEFAULT_NAS_IP');
    expect(radFailReport.blockers.map((b) => b.key)).toContain('RADIUS_DEFAULT_SECRET');

    const validRadiusProd = {
      ...validMikrotikProd,
      ROUTER_DRIVER: 'radius',
      RADIUS_DEFAULT_NAS_IP: '10.10.0.2',
      RADIUS_DEFAULT_SECRET: 'StrongRadiusSharedSecret2027!',
      RADIUS_COA_PORT: '3799',
    };
    const radCfg = loadConfig(validRadiusProd);
    expect(radCfg.routerDriver).toBe('radius');
    expect(radCfg.radius.defaultNasIp).toBe('10.10.0.2');

    const radOkReport = evaluateProductionReadiness(validRadiusProd, { adminDistExists: true });
    expect(radOkReport.ready).toBe(true);
    expect(radOkReport.blockers).toHaveLength(0);
    expect(radOkReport.warnings).toHaveLength(0);
  });

  it('Task 5: syncs and cleans up FreeRADIUS nas table on router create, host change, deactivate, reactivate, and OWNER-only delete', async () => {
    const ip1 = `10.99.${parseInt(runId.slice(0, 2), 16) % 250}.${(parseInt(runId.slice(2, 4), 16) % 250) + 1}`;
    const ip2 = `10.98.${parseInt(runId.slice(0, 2), 16) % 250}.${(parseInt(runId.slice(2, 4), 16) % 250) + 1}`;
    createdNasNames.push(ip1, ip2);

    // 1. Create active RADIUS router -> inserts radNas row and NEVER returns plaintext radiusSecret
    const createRes = await fetch(`${baseUrl}/api/admin/routers`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: ownerCookies,
        'x-csrf-token': ownerCsrf,
      },
      body: JSON.stringify({
        name: `NAS Sync Router ${runId}`,
        nasIdentifier: `nas-sync-${runId}`,
        siteId: `site-sync-${runId}`,
        driver: 'radius',
        host: ip1,
        port: 3799,
        radiusSecret: 'SuperSecretRadKey99!',
        isActive: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const createdRouter = (await createRes.json()).data;
    createdRouterIds.push(createdRouter.id);
    expect(createdRouter.nasIdentifier).toBe(`nas-sync-${runId}`);
    expect(createdRouter.siteId).toBe(`site-sync-${runId}`);
    expect(createdRouter.hasRadiusSecret).toBe(true);
    expect(createdRouter.radiusSecret).toBeUndefined();

    const nasAfterCreate = await prisma.radNas.findUnique({ where: { nasname: ip1 } });
    expect(nasAfterCreate).toBeTruthy();
    expect(nasAfterCreate.shortname).toBe(`nas-sync-${runId}`);
    expect(nasAfterCreate.secret).toBe('SuperSecretRadKey99!');

    // 2. Update host IP ip1 -> ip2: old ip1 row is deleted, new ip2 row is synced with preserved secret
    const moveRes = await fetch(`${baseUrl}/api/admin/routers/${createdRouter.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: ownerCookies,
        'x-csrf-token': ownerCsrf,
      },
      body: JSON.stringify({ host: ip2 }),
    });
    expect(moveRes.status).toBe(200);
    expect(await prisma.radNas.findUnique({ where: { nasname: ip1 } })).toBeNull();
    const nasAfterMove = await prisma.radNas.findUnique({ where: { nasname: ip2 } });
    expect(nasAfterMove).toBeTruthy();
    expect(nasAfterMove.secret).toBe('SuperSecretRadKey99!');

    // 3. Deactivate router -> removes ip2 row from radNas
    const deactivateRes = await fetch(`${baseUrl}/api/admin/routers/${createdRouter.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: ownerCookies,
        'x-csrf-token': ownerCsrf,
      },
      body: JSON.stringify({ isActive: false }),
    });
    expect(deactivateRes.status).toBe(200);
    expect(await prisma.radNas.findUnique({ where: { nasname: ip2 } })).toBeNull();

    // 4. Reactivate router -> restores ip2 row in radNas automatically
    const reactivateRes = await fetch(`${baseUrl}/api/admin/routers/${createdRouter.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: ownerCookies,
        'x-csrf-token': ownerCsrf,
      },
      body: JSON.stringify({ isActive: true }),
    });
    expect(reactivateRes.status).toBe(200);
    expect(await prisma.radNas.findUnique({ where: { nasname: ip2 } })).toBeTruthy();

    // 5. STAFF cannot delete routers (403); OWNER deletes router and removes ip2 from radNas
    const staffDelRes = await fetch(`${baseUrl}/api/admin/routers/${createdRouter.id}`, {
      method: 'DELETE',
      headers: {
        cookie: staffCookies,
        'x-csrf-token': staffCsrf,
      },
    });
    expect(staffDelRes.status).toBe(403);

    const ownerDelRes = await fetch(`${baseUrl}/api/admin/routers/${createdRouter.id}`, {
      method: 'DELETE',
      headers: {
        cookie: ownerCookies,
        'x-csrf-token': ownerCsrf,
      },
    });
    expect(ownerDelRes.status).toBe(200);
    expect(await prisma.radNas.findUnique({ where: { nasname: ip2 } })).toBeNull();
  });
});
