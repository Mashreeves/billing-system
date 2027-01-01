import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { loadConfig } = await import('../src/config/index.js');
const { encryptSecret } = await import('../src/lib/crypto.js');
const { prisma } = await import('../src/lib/prisma.js');
const {
  RADIUS_CODES,
  sendCoaRequest,
  sendDisconnectRequest,
} = await import('../src/lib/radiusCoa.js');
const {
  buildRadiusAttributes,
  createRadiusRouter,
  formatRadiusExpiration,
} = await import('../src/services/drivers/radius.router.js');
const { createRouterManager, createRouterService } = await import('../src/services/router.js');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

/**
 * Minimal real RFC 5176 UDP responder that verifies the MD5 Request Authenticator
 * against the shared secret and sends a cryptographically signed ACK or NAK reply.
 */
async function startMockRadiusNasServer({ secret, respondWithNak = false, errorCause = 503 }) {
  const receivedPackets = [];
  const sock = dgram.createSocket('udp4');

  sock.on('message', (msg, rinfo) => {
    if (msg.length < 20) return;
    const code = msg[0];
    const id = msg[1];
    const len = msg.readUInt16BE(2);
    const reqAuth = Buffer.from(msg.subarray(4, 20));
    const attrs = msg.subarray(20, len);

    // Verify RFC 5176 §3.2 Request Authenticator
    const checkHeader = Buffer.alloc(20);
    checkHeader[0] = code;
    checkHeader[1] = id;
    checkHeader.writeUInt16BE(len, 2);
    const expectedReqAuth = crypto
      .createHash('md5')
      .update(checkHeader)
      .update(attrs)
      .update(Buffer.from(secret, 'utf8'))
      .digest();
    const authValid = crypto.timingSafeEqual(reqAuth, expectedReqAuth);

    receivedPackets.push({ code, id, len, authValid, rawAttrs: Buffer.from(attrs) });
    if (!authValid) return;

    const respCode =
      code === RADIUS_CODES.DISCONNECT_REQUEST
        ? respondWithNak
          ? RADIUS_CODES.DISCONNECT_NAK
          : RADIUS_CODES.DISCONNECT_ACK
        : respondWithNak
          ? RADIUS_CODES.COA_NAK
          : RADIUS_CODES.COA_ACK;

    const respAttrs = respondWithNak
      ? Buffer.from([101, 6, (errorCause >>> 24) & 0xff, (errorCause >>> 16) & 0xff, (errorCause >>> 8) & 0xff, errorCause & 0xff])
      : Buffer.alloc(0);

    const respLen = 20 + respAttrs.length;
    const respHeader = Buffer.alloc(20);
    respHeader[0] = respCode;
    respHeader[1] = id;
    respHeader.writeUInt16BE(respLen, 2);
    reqAuth.copy(respHeader, 4);

    const respAuth = crypto
      .createHash('md5')
      .update(respHeader)
      .update(respAttrs)
      .update(Buffer.from(secret, 'utf8'))
      .digest();
    respAuth.copy(respHeader, 4);

    const replyBuf = Buffer.concat([respHeader, respAttrs]);
    sock.send(replyBuf, 0, replyBuf.length, rinfo.port, rinfo.address);
  });

  await new Promise((resolve) => sock.bind(0, '127.0.0.1', resolve));
  const { port } = sock.address();

  return {
    port,
    receivedPackets,
    close: () => new Promise((resolve) => sock.close(resolve)),
  };
}

describe('Phase 3: Multi-Vendor FreeRADIUS Schema, Driver, RFC 5176 CoA/PoD & Configs', () => {
  const runId = crypto.randomBytes(3).toString('hex');
  const nasSecret = `radius_shared_secret_${runId}`;
  const createdUsernames = [];
  const createdAcctUniqueIds = [];
  const createdNasNames = [];
  const createdRouterIds = [];
  let mockNas = null;

  beforeAll(async () => {
    mockNas = await startMockRadiusNasServer({ secret: nasSecret });
  });

  afterAll(async () => {
    if (mockNas) await mockNas.close();
    if (createdUsernames.length > 0) {
      await prisma.radCheck.deleteMany({ where: { username: { in: createdUsernames } } });
      await prisma.radReply.deleteMany({ where: { username: { in: createdUsernames } } });
    }
    if (createdAcctUniqueIds.length > 0) {
      await prisma.radAcct.deleteMany({ where: { acctuniqueid: { in: createdAcctUniqueIds } } });
    }
    if (createdNasNames.length > 0) {
      await prisma.radNas.deleteMany({ where: { nasname: { in: createdNasNames } } });
    }
    if (createdRouterIds.length > 0) {
      await prisma.router.deleteMany({ where: { id: { in: createdRouterIds } } });
    }
  });

  it('builds exact multi-vendor RADIUS attributes (MikroTik, WISPr, ChilliSpot) and supports ROUTER_DRIVER=radius config', () => {
    const attrs = buildRadiusAttributes({
      username: 'wf_attr_1',
      password: 'secret_pw',
      macAddress: 'aa-bb-cc-dd-ee-01',
      durationMinutes: 60,
      graceSeconds: 30,
      dataLimitMb: 500,
      uploadSpeedKbps: 2048,
      downloadSpeedKbps: 5120,
      maxDevices: 1,
      interimIntervalSeconds: 180,
      now: new Date('2027-01-01T12:00:00Z'),
    });

    expect(attrs.check).toEqual([
      { username: 'wf_attr_1', attribute: 'Cleartext-Password', op: ':=', value: 'secret_pw' },
      { username: 'wf_attr_1', attribute: 'Simultaneous-Use', op: ':=', value: '1' },
      { username: 'wf_attr_1', attribute: 'Expiration', op: ':=', value: '01 Jan 2027 13:00:30 UTC' },
      { username: 'wf_attr_1', attribute: 'Calling-Station-Id', op: '==', value: 'AA:BB:CC:DD:EE:01' },
    ]);

    const replyMap = Object.fromEntries(attrs.reply.map((r) => [r.attribute, r.value]));
    expect(replyMap['Mikrotik-Rate-Limit']).toBe('2048k/5120k');
    expect(replyMap['WISPr-Bandwidth-Max-Up']).toBe('2048000');
    expect(replyMap['WISPr-Bandwidth-Max-Down']).toBe('5120000');
    expect(replyMap['Session-Timeout']).toBe('3630');
    expect(replyMap['Acct-Interim-Interval']).toBe('180');
    expect(replyMap['Mikrotik-Total-Limit']).toBe(String(500 * 1024 * 1024));
    expect(replyMap['ChilliSpot-Max-Total-Octets']).toBe(String(500 * 1024 * 1024));
    expect(formatRadiusExpiration(new Date('2027-01-01T12:00:00Z'))).toBe('01 Jan 2027 12:00:00 UTC');

    // Config accepts ROUTER_DRIVER=radius without requiring MIKROTIK_* env vars
    const cfg = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      REDIS_URL: 'redis://localhost:6379',
      ROUTER_DRIVER: 'radius',
      RADIUS_DEFAULT_NAS_IP: '10.10.0.2',
      RADIUS_DEFAULT_SECRET: 'radius_test_secret_16chars',
      RADIUS_COA_PORT: '3799',
      RADIUS_INTERIM_INTERVAL_SECONDS: '180',
    });
    expect(cfg.routerDriver).toBe('radius');
    expect(cfg.radius.coaPort).toBe(3799);
    expect(cfg.radius.interimIntervalSeconds).toBe(180);

    // Factory supports mock, mikrotik, and radius side by side
    expect(createRouterService({ driver: 'radius', log: silentLogger }).driverName).toBe('radius');
    expect(createRouterService({ driver: 'mock', log: silentLogger }).driverName).toBe('mock');
  });

  it('sends real signed RFC 5176 UDP Disconnect-Request (PoD) & CoA-Request packets and validates ACK/NAK', async () => {
    const podAck = await sendDisconnectRequest({
      host: '127.0.0.1',
      port: mockNas.port,
      secret: nasSecret,
      username: 'wf_pod_test',
      acctSessionId: 'acct-1001',
      callingStationId: 'AA:BB:CC:DD:EE:10',
      framedIpAddress: '10.5.50.10',
      nasIpAddress: '10.10.0.2',
      timeoutMs: 1000,
      retries: 1,
    });
    expect(podAck.sent).toBe(true);
    expect(podAck.acked).toBe(true);
    expect(podAck.code).toBe(RADIUS_CODES.DISCONNECT_ACK);
    expect(mockNas.receivedPackets.at(-1).authValid).toBe(true);

    const coaAck = await sendCoaRequest({
      host: '127.0.0.1',
      port: mockNas.port,
      secret: nasSecret,
      username: 'wf_pod_test',
      acctSessionId: 'acct-1001',
      sessionTimeout: 7200,
      mikrotikRateLimit: '4096k/10240k',
      wisprBandwidthMaxUp: 4096000,
      wisprBandwidthMaxDown: 10240000,
      timeoutMs: 1000,
      retries: 1,
    });
    expect(coaAck.sent).toBe(true);
    expect(coaAck.acked).toBe(true);
    expect(coaAck.code).toBe(RADIUS_CODES.COA_ACK);

    // NAK responder decodes Error-Cause 503 cleanly
    const nakNas = await startMockRadiusNasServer({
      secret: nasSecret,
      respondWithNak: true,
      errorCause: 503,
    });
    try {
      const podNak = await sendDisconnectRequest({
        host: '127.0.0.1',
        port: nakNas.port,
        secret: nasSecret,
        username: 'wf_missing',
        timeoutMs: 1000,
        retries: 0,
      });
      expect(podNak.sent).toBe(true);
      expect(podNak.acked).toBe(false);
      expect(podNak.code).toBe(RADIUS_CODES.DISCONNECT_NAK);
      expect(podNak.errorCause).toBe(503);
      expect(podNak.errorCauseName).toBe('Session Context Not Found');
    } finally {
      await nakNas.close();
    }
  });

  it('runs full FreeRADIUS DB lifecycle (grantAccess, radacct online listing, device switch, suspend/resume, revokeAccess + real UDP PoD) and mixed-fleet RouterManager', async () => {
    const username = `wf_rad_${runId}`;
    const mac1 = `AA:BB:CC:F3:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    const mac2 = `AA:BB:CC:F4:${crypto.randomBytes(1).toString('hex').toUpperCase()}:${crypto.randomBytes(1).toString('hex').toUpperCase()}`;
    createdUsernames.push(username, mac1, mac2);

    // Register a RADIUS router record in PostgreSQL with AES-256-GCM encrypted radiusSecret
    const routerRec = await prisma.router.create({
      data: {
        name: `RADIUS Site ${runId}`,
        nasIdentifier: `rad-site-${runId}`,
        siteId: `site-${runId}`,
        driver: 'radius',
        host: '127.0.0.1',
        port: mockNas.port,
        radiusSecret: encryptSecret(nasSecret, TEST_ENC_KEY),
        isActive: true,
      },
    });
    createdRouterIds.push(routerRec.id);

    const manager = createRouterManager({
      prismaClient: prisma,
      encryptionKey: TEST_ENC_KEY,
      log: silentLogger,
    });
    const radRouter = await manager.getRouterById(routerRec.id);
    expect(radRouter.driverName).toBe('radius');

    // 1. grantAccess writes both username and zero-portal MAC-auth rows into PostgreSQL radcheck/radreply
    const grantRes = await radRouter.grantAccess({
      username,
      password: 'rad_password_1',
      macAddress: mac1,
      ipAddress: '10.5.50.71',
      durationMinutes: 60,
      dataLimitMb: 250,
      uploadSpeedKbps: 3072,
      downloadSpeedKbps: 8192,
      maxDevices: 1,
    });
    expect(grantRes.radiusProvisioned).toBe(true);
    expect(grantRes.loggedInImmediately).toBe(true);
    expect(grantRes.rateLimit).toBe('3072k/8192k');

    const [checks, replies] = await Promise.all([
      prisma.radCheck.findMany({ where: { username: { in: [username, mac1] } } }),
      prisma.radReply.findMany({ where: { username: { in: [username, mac1] } } }),
    ]);
    expect(checks.some((c) => c.username === mac1 && c.attribute === 'Auth-Type' && c.value === 'Accept')).toBe(true);
    expect(replies.some((r) => r.username === username && r.attribute === 'Mikrotik-Rate-Limit' && r.value === '3072k/8192k')).toBe(true);
    expect(replies.some((r) => r.username === username && r.attribute === 'WISPr-Bandwidth-Max-Down' && r.value === '8192000')).toBe(true);
    expect(replies.some((r) => r.username === username && r.attribute === 'ChilliSpot-Max-Total-Octets' && r.value === String(250 * 1024 * 1024))).toBe(true);

    // 2. Simulate an open FreeRADIUS radacct session and verify getOnlineSessions() + lookupMacByIp()
    const acctUniqueId = `uniq_${runId}_${crypto.randomBytes(3).toString('hex')}`;
    createdAcctUniqueIds.push(acctUniqueId);
    await prisma.radAcct.create({
      data: {
        acctsessionid: `sess_${runId}`,
        acctuniqueid: acctUniqueId,
        username,
        nasipaddress: '127.0.0.1',
        callingstationid: mac1,
        framedipaddress: '10.5.50.71',
        acctstarttime: new Date(Date.now() - 180_000),
        acctupdatetime: new Date(),
        acctstoptime: null,
        acctsessiontime: BigInt(180),
        acctinputoctets: BigInt(1_500_000),
        acctoutputoctets: BigInt(6_500_000),
      },
    });

    const online = await radRouter.getOnlineSessions();
    const matched = online.find((o) => o.user === username);
    expect(matched).toBeTruthy();
    expect(matched.bytesIn).toBe(1_500_000);
    expect(matched.bytesOut).toBe(6_500_000);
    expect(matched.uptime).toBe(180);

    const lookedUp = await radRouter.lookupMacByIp('10.5.50.71');
    expect(lookedUp?.macAddress).toBe(mac1);

    // 3. updateDeviceBinding switches MAC to mac2 and sends real UDP PoD to disconnect mac1
    const podsBeforeSwitch = mockNas.receivedPackets.length;
    await radRouter.updateDeviceBinding({
      username,
      oldMacAddress: mac1,
      newMacAddress: mac2,
      ipAddress: '10.5.50.72',
    });
    expect(mockNas.receivedPackets.length).toBeGreaterThan(podsBeforeSwitch);
    const mac1Left = await prisma.radCheck.count({ where: { username: mac1 } });
    const mac2Auth = await prisma.radCheck.findFirst({
      where: { username: mac2, attribute: 'Auth-Type', value: 'Accept' },
    });
    expect(mac1Left).toBe(0);
    expect(mac2Auth).toBeTruthy();

    // 4. suspendUser adds Auth-Type := Reject + PoD; resumeUser removes Reject
    const susRes = await radRouter.suspendUser({ username, macAddress: mac2 });
    expect(susRes.suspended).toBe(true);
    const rejectRow = await prisma.radCheck.findFirst({
      where: { username: mac2, attribute: 'Auth-Type', value: 'Reject' },
    });
    expect(rejectRow).toBeTruthy();

    const resRes = await radRouter.resumeUser({ username, macAddress: mac2 });
    expect(resRes.resumed).toBe(true);
    const rejectAfter = await prisma.radCheck.findFirst({
      where: { username: mac2, attribute: 'Auth-Type', value: 'Reject' },
    });
    expect(rejectAfter).toBeNull();

    // 5. revokeAccess removes radcheck/radreply, sends real UDP PoD (ACK), and returns final accounting
    const revRes = await radRouter.revokeAccess({ username, macAddress: mac2, ipAddress: '10.5.50.72' });
    expect(revRes.removedUser).toBe(true);
    expect(revRes.podResults.some((p) => p.acked)).toBe(true);
    expect(revRes.accounting).toEqual({
      bytesIn: 1_500_000,
      bytesOut: 6_500_000,
      acctSessionTime: 180,
    });
    expect(await prisma.radCheck.count({ where: { username: { in: [username, mac2] } } })).toBe(0);
    expect(await prisma.radReply.count({ where: { username: { in: [username, mac2] } } })).toBe(0);

    // 6. Verify FreeRADIUS deployment templates & cutover/CNA docs exist with required directives
    const sqlMod = fs.readFileSync(path.resolve('deploy/freeradius/mods-available/sql'), 'utf8');
    const siteDef = fs.readFileSync(path.resolve('deploy/freeradius/sites-available/default'), 'utf8');
    const clientsConf = fs.readFileSync(path.resolve('deploy/freeradius/clients.conf'), 'utf8');
    const radiusDoc = fs.readFileSync(path.resolve('docs/radius-migration-and-cna.md'), 'utf8');
    expect(sqlMod).toContain('rlm_sql_postgresql');
    expect(sqlMod).toContain('read_clients = yes');
    expect(siteDef).toContain('10.10.0.1');
    expect(siteDef).toContain('post-auth');
    expect(clientsConf).toContain('client localhost');
    expect(radiusDoc).toContain('use-radius=yes');
    expect(radiusDoc).toContain('use-radius=no');
    expect(radiusDoc).toContain('3799');
  });
});
