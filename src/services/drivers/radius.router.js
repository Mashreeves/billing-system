import { config } from '../../config/index.js';
import { logger } from '../../lib/logger.js';
import { normalizeMacAddress } from '../../lib/normalizers.js';
import { prisma } from '../../lib/prisma.js';
import { sendCoaRequest, sendDisconnectRequest } from '../../lib/radiusCoa.js';
import { formatRouterOsRateLimit } from './mikrotik.router.js';

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FOUR_GIB = 4 * 1024 * 1024 * 1024;

/**
 * Format an absolute UTC expiry timestamp in FreeRADIUS rlm_expiration format:
 *   e.g. "01 Jan 2027 14:30:00 UTC"
 */
export function formatRadiusExpiration(date) {
  const d = date instanceof Date ? date : new Date(date);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mon = MONTHS_SHORT[d.getUTCMonth()];
  const yyyy = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${dd} ${mon} ${yyyy} ${hh}:${mm}:${ss} UTC`;
}

/**
 * Derive vendor-agnostic + MikroTik/WISPr/ChilliSpot RADIUS check & reply attributes
 * directly from Package parameters. Pure function exported for unit testing.
 */
export function buildRadiusAttributes({
  username,
  password = null,
  macAddress = null,
  durationMinutes,
  graceSeconds = 0,
  dataLimitMb = null,
  downloadSpeedKbps = null,
  uploadSpeedKbps = null,
  maxDevices = 1,
  interimIntervalSeconds = 180,
  now = new Date(),
  macAuthMode = false,
} = {}) {
  const sharedUsers = Math.max(1, Number(maxDevices) || 1);
  const remainingSeconds = Math.max(
    60,
    Math.floor(Number(durationMinutes || 60) * 60) + Math.max(0, Math.floor(Number(graceSeconds) || 0)),
  );
  const expiresAt = new Date(now.getTime() + remainingSeconds * 1000);
  const normMac = macAddress ? normalizeMacAddress(macAddress) : null;

  const check = [];
  if (macAuthMode) {
    // Zero-portal MAC authentication (MikroTik radius-mac-authentication=yes / CoovaChilli macauth):
    // NAS sends MAC as User-Name; FreeRADIUS accepts automatically until Expiration elapses.
    check.push({ username, attribute: 'Auth-Type', op: ':=', value: 'Accept' });
  } else if (password) {
    check.push({ username, attribute: 'Cleartext-Password', op: ':=', value: String(password) });
  }

  check.push({ username, attribute: 'Simultaneous-Use', op: ':=', value: String(sharedUsers) });
  check.push({ username, attribute: 'Expiration', op: ':=', value: formatRadiusExpiration(expiresAt) });

  if (normMac && sharedUsers === 1 && !macAuthMode) {
    check.push({ username, attribute: 'Calling-Station-Id', op: '==', value: normMac });
  }

  const reply = [];
  const rateLimit = formatRouterOsRateLimit(uploadSpeedKbps, downloadSpeedKbps);
  if (rateLimit) {
    reply.push({ username, attribute: 'Mikrotik-Rate-Limit', op: '=', value: rateLimit });
    reply.push({
      username,
      attribute: 'WISPr-Bandwidth-Max-Up',
      op: '=',
      value: String(Math.floor(Number(uploadSpeedKbps)) * 1000),
    });
    reply.push({
      username,
      attribute: 'WISPr-Bandwidth-Max-Down',
      op: '=',
      value: String(Math.floor(Number(downloadSpeedKbps)) * 1000),
    });
  }

  reply.push({ username, attribute: 'Session-Timeout', op: '=', value: String(remainingSeconds) });
  reply.push({
    username,
    attribute: 'Acct-Interim-Interval',
    op: '=',
    value: String(Math.max(30, Math.floor(Number(interimIntervalSeconds) || 180))),
  });

  if (dataLimitMb && Number(dataLimitMb) > 0) {
    const totalBytes = Math.floor(Number(dataLimitMb) * 1024 * 1024);
    const low32 = totalBytes % FOUR_GIB;
    const gigawords = Math.floor(totalBytes / FOUR_GIB);

    reply.push({ username, attribute: 'Mikrotik-Total-Limit', op: '=', value: String(low32) });
    if (gigawords > 0) {
      reply.push({
        username,
        attribute: 'Mikrotik-Total-Limit-Gigawords',
        op: '=',
        value: String(gigawords),
      });
    }
    reply.push({
      username,
      attribute: 'ChilliSpot-Max-Total-Octets',
      op: '=',
      value: String(totalBytes),
    });
  }

  return {
    check,
    reply,
    rateLimit,
    remainingSeconds,
    expiresAt,
    sharedUsers,
  };
}

/**
 * Multi-vendor FreeRADIUS + RFC 5176 CoA/PoD router driver (`ROUTER_DRIVER=radius`).
 *
 * Works identically across MikroTik RouterOS (`use-radius=yes`), CoovaChilli,
 * OpenWrt, and UniFi NAS devices connected over WireGuard:
 *   - Provisions dynamic radcheck/radreply rows in PostgreSQL (read by FreeRADIUS rlm_sql).
 *   - Reads active sessions & byte/uptime counters directly from radacct (zero NAS polling).
 *   - Disconnects/suspends live sessions via native RFC 5176 UDP Disconnect-Request (port 3799).
 *   - Updates live extended sessions via RFC 5176 CoA-Request (port 3799).
 */
export function createRadiusRouter({
  prismaClient = prisma,
  radiusConfig = config.radius || {},
  nasIp = null,
  coaPort = null,
  radiusSecret = null,
  nasIdentifier = null,
  sendDisconnect = sendDisconnectRequest,
  sendCoa = sendCoaRequest,
  log = logger,
} = {}) {
  const effectiveNasIp = nasIp || radiusConfig.defaultNasIp || null;
  const effectiveCoaPort = Number(coaPort || radiusConfig.coaPort || 3799);
  const effectiveSecret = radiusSecret || radiusConfig.defaultSecret || '';
  const coaTimeoutMs = Math.max(500, Number(radiusConfig.coaTimeoutMs ?? 4000));
  const coaRetries = Math.max(0, Math.min(4, Number(radiusConfig.coaRetries ?? 2)));
  const interimIntervalSeconds = Math.max(30, Number(radiusConfig.interimIntervalSeconds ?? 180));

  async function resolveSecretForNasIp(targetIp) {
    if (effectiveSecret && (!targetIp || targetIp === effectiveNasIp)) {
      return effectiveSecret;
    }
    if (targetIp && prismaClient?.radNas?.findUnique) {
      const nasRow = await prismaClient.radNas
        .findUnique({ where: { nasname: targetIp }, select: { secret: true } })
        .catch(() => null);
      if (nasRow?.secret) return nasRow.secret;
    }
    return effectiveSecret || '';
  }

  function buildIdentityList(username, macAddress) {
    const ids = [];
    if (username) ids.push(String(username));
    const normMac = macAddress ? normalizeMacAddress(macAddress) : null;
    if (normMac && !ids.includes(normMac)) ids.push(normMac);
    return ids;
  }

  async function listOpenRadAcct({ username = null, macAddress = null } = {}) {
    if (!prismaClient?.radAcct?.findMany) return [];
    const normMac = macAddress ? normalizeMacAddress(macAddress) : null;
    const orClauses = [];
    if (username) orClauses.push({ username });
    if (normMac) {
      orClauses.push({ username: normMac });
      orClauses.push({ callingstationid: normMac });
    }
    if (orClauses.length === 0) return [];

    return prismaClient.radAcct.findMany({
      where: {
        acctstoptime: null,
        ...(effectiveNasIp ? { nasipaddress: effectiveNasIp } : {}),
        OR: orClauses,
      },
      orderBy: { acctstarttime: 'desc' },
    });
  }

  async function sendPodForOpenSessions(openRows, { username = null, macAddress = null, ipAddress = null } = {}) {
    const normMac = macAddress ? normalizeMacAddress(macAddress) : null;
    const targets = [];

    if (openRows.length > 0) {
      for (const row of openRows) {
        targets.push({
          host: row.nasipaddress || effectiveNasIp,
          username: row.username || username || normMac,
          acctSessionId: row.acctsessionid,
          callingStationId: row.callingstationid || normMac,
          framedIpAddress: row.framedipaddress || ipAddress,
        });
      }
    } else if (effectiveNasIp && (username || normMac)) {
      // Fallback PoD when radacct Accounting-Start hasn't arrived yet
      targets.push({
        host: effectiveNasIp,
        username: username || normMac,
        acctSessionId: null,
        callingStationId: normMac,
        framedIpAddress: ipAddress,
      });
    }

    const podResults = [];
    for (const t of targets) {
      if (!t.host) continue;
      const secret = await resolveSecretForNasIp(t.host);
      if (!secret) {
        log.warn({ host: t.host, username: t.username }, 'Skipping RFC 5176 PoD: no RADIUS secret for NAS');
        continue;
      }
      const res = await sendDisconnect({
        host: t.host,
        port: effectiveCoaPort,
        secret,
        username: t.username,
        acctSessionId: t.acctSessionId,
        callingStationId: t.callingStationId,
        framedIpAddress: t.framedIpAddress,
        nasIpAddress: t.host,
        nasIdentifier,
        timeoutMs: coaTimeoutMs,
        retries: coaRetries,
      });
      podResults.push({ host: t.host, ...res });
    }
    return podResults;
  }

  async function getOnlineSessions() {
    if (!prismaClient?.radAcct?.findMany) return [];
    const rows = await prismaClient.radAcct.findMany({
      where: {
        acctstoptime: null,
        ...(effectiveNasIp ? { nasipaddress: effectiveNasIp } : {}),
      },
      orderBy: { acctupdatetime: 'desc' },
    });

    return rows.map((row) => ({
      id: String(row.radacctid),
      acctSessionId: row.acctsessionid,
      user: row.username || null,
      address: row.framedipaddress || null,
      macAddress: row.callingstationid ? normalizeMacAddress(row.callingstationid) || row.callingstationid : null,
      nasIpAddress: row.nasipaddress,
      uptime: row.acctsessiontime != null ? Number(row.acctsessiontime) : null,
      sessionTimeLeft: null,
      bytesIn: row.acctinputoctets != null ? Number(row.acctinputoctets) : 0,
      bytesOut: row.acctoutputoctets != null ? Number(row.acctoutputoctets) : 0,
    }));
  }

  return {
    driverName: 'radius',

    async grantAccess({
      username,
      password,
      macAddress,
      ipAddress = null,
      profileName = null,
      durationMinutes,
      graceSeconds = 0,
      dataLimitMb = null,
      downloadSpeedKbps = null,
      uploadSpeedKbps = null,
      maxDevices = 1,
      comment = '',
    }) {
      const now = new Date();
      const normMac = macAddress ? normalizeMacAddress(macAddress) : null;

      const userAttrs = buildRadiusAttributes({
        username,
        password,
        macAddress: normMac,
        durationMinutes,
        graceSeconds,
        dataLimitMb,
        downloadSpeedKbps,
        uploadSpeedKbps,
        maxDevices,
        interimIntervalSeconds,
        now,
        macAuthMode: false,
      });

      // Also provision a zero-portal MAC-auth identity (User-Name = normalized MAC) so
      // NAS devices with radius-mac-authentication=yes authorize the device transparently
      // without requiring a browser-to-router HTTP form POST (eliminating HTTPS->HTTP CNA warnings).
      const macAttrs = normMac
        ? buildRadiusAttributes({
            username: normMac,
            macAddress: normMac,
            durationMinutes,
            graceSeconds,
            dataLimitMb,
            downloadSpeedKbps,
            uploadSpeedKbps,
            maxDevices,
            interimIntervalSeconds,
            now,
            macAuthMode: true,
          })
        : null;

      const identities = buildIdentityList(username, normMac);
      const checkRows = [...userAttrs.check, ...(macAttrs ? macAttrs.check : [])];
      const replyRows = [...userAttrs.reply, ...(macAttrs ? macAttrs.reply : [])];

      await prismaClient.$transaction(async (tx) => {
        await tx.radCheck.deleteMany({ where: { username: { in: identities } } });
        await tx.radReply.deleteMany({ where: { username: { in: identities } } });
        if (checkRows.length > 0) {
          await tx.radCheck.createMany({ data: checkRows });
        }
        if (replyRows.length > 0) {
          await tx.radReply.createMany({ data: replyRows });
        }
      });

      // Best-effort CoA-Request if the device already has an open radacct session (e.g. "Add time")
      let coaUpdated = false;
      const openRows = await listOpenRadAcct({ username, macAddress: normMac });
      for (const open of openRows) {
        const host = open.nasipaddress || effectiveNasIp;
        const secret = await resolveSecretForNasIp(host);
        if (!host || !secret) continue;
        const coaRes = await sendCoa({
          host,
          port: effectiveCoaPort,
          secret,
          username: open.username || username,
          acctSessionId: open.acctsessionid,
          callingStationId: open.callingstationid || normMac,
          framedIpAddress: open.framedipaddress || ipAddress,
          nasIpAddress: host,
          nasIdentifier,
          sessionTimeout: userAttrs.remainingSeconds,
          mikrotikRateLimit: userAttrs.rateLimit,
          wisprBandwidthMaxUp: uploadSpeedKbps ? Math.floor(Number(uploadSpeedKbps)) * 1000 : null,
          wisprBandwidthMaxDown: downloadSpeedKbps ? Math.floor(Number(downloadSpeedKbps)) * 1000 : null,
          timeoutMs: coaTimeoutMs,
          retries: coaRetries,
        });
        if (coaRes.acked) coaUpdated = true;
      }

      log.info(
        {
          driver: 'radius',
          username,
          macAddress: normMac,
          rateLimit: userAttrs.rateLimit,
          sessionTimeout: userAttrs.remainingSeconds,
          sharedUsers: userAttrs.sharedUsers,
          coaUpdated,
          comment,
        },
        'Provisioned FreeRADIUS radcheck/radreply access',
      );

      return {
        routerUserId: username,
        profileName: profileName || 'radius-dynamic',
        rateLimit: userAttrs.rateLimit,
        sharedUsers: userAttrs.sharedUsers,
        // Pure RADIUS MAC-auth lets the NAS authenticate transparently without browser HTTP form POST
        loggedInImmediately: true,
        radiusProvisioned: true,
        coaUpdated,
      };
    },

    async updateDeviceBinding({
      username,
      oldMacAddress = null,
      newMacAddress,
      ipAddress = null,
    }) {
      const oldNorm = oldMacAddress ? normalizeMacAddress(oldMacAddress) : null;
      const newNorm = normalizeMacAddress(newMacAddress);
      if (!newNorm) {
        throw new Error('Valid newMacAddress is required for RADIUS device switch');
      }

      const existingReplies = await prismaClient.radReply.findMany({ where: { username } });
      const existingChecks = await prismaClient.radCheck.findMany({ where: { username } });

      // Send Disconnect-Request for old MAC before mutating credentials
      const oldOpen = await listOpenRadAcct({ username, macAddress: oldNorm });
      await sendPodForOpenSessions(oldOpen, { username, macAddress: oldNorm });

      await prismaClient.$transaction(async (tx) => {
        if (oldNorm) {
          await tx.radCheck.deleteMany({ where: { username: oldNorm } });
          await tx.radReply.deleteMany({ where: { username: oldNorm } });
        }
        await tx.radCheck.deleteMany({
          where: { username, attribute: 'Calling-Station-Id' },
        });
        await tx.radCheck.create({
          data: { username, attribute: 'Calling-Station-Id', op: '==', value: newNorm },
        });

        // Mirror MAC-auth identity onto newNorm preserving remaining attributes & Expiration
        await tx.radCheck.deleteMany({ where: { username: newNorm } });
        await tx.radReply.deleteMany({ where: { username: newNorm } });

        const mirroredChecks = [
          { username: newNorm, attribute: 'Auth-Type', op: ':=', value: 'Accept' },
          ...existingChecks
            .filter((c) => c.attribute === 'Simultaneous-Use' || c.attribute === 'Expiration')
            .map((c) => ({ username: newNorm, attribute: c.attribute, op: c.op, value: c.value })),
        ];
        const mirroredReplies = existingReplies.map((r) => ({
          username: newNorm,
          attribute: r.attribute,
          op: r.op,
          value: r.value,
        }));

        if (mirroredChecks.length > 0) await tx.radCheck.createMany({ data: mirroredChecks });
        if (mirroredReplies.length > 0) await tx.radReply.createMany({ data: mirroredReplies });
      });

      log.info(
        { driver: 'radius', username, oldMacAddress: oldNorm, newMacAddress: newNorm, ipAddress },
        'Updated FreeRADIUS device MAC binding & disconnected old device via PoD',
      );

      return {
        routerUserId: username,
        loggedInImmediately: true,
        radiusProvisioned: true,
      };
    },

    async revokeAccess({ username, macAddress = null, ipAddress = null }) {
      const normMac = macAddress ? normalizeMacAddress(macAddress) : null;
      const openRows = await listOpenRadAcct({ username, macAddress: normMac });

      let bytesIn = 0;
      let bytesOut = 0;
      let acctSessionTime = null;
      for (const row of openRows) {
        bytesIn = Math.max(bytesIn, Number(row.acctinputoctets ?? 0) || 0);
        bytesOut = Math.max(bytesOut, Number(row.acctoutputoctets ?? 0) || 0);
        if (row.acctsessiontime != null) {
          const secs = Number(row.acctsessiontime);
          acctSessionTime = acctSessionTime === null ? secs : Math.max(acctSessionTime, secs);
        }
      }

      const identities = buildIdentityList(username, normMac);
      let removedUser = false;
      if (identities.length > 0) {
        const deleted = await prismaClient.$transaction(async (tx) => {
          const c = await tx.radCheck.deleteMany({ where: { username: { in: identities } } });
          const r = await tx.radReply.deleteMany({ where: { username: { in: identities } } });
          return c.count + r.count;
        });
        removedUser = deleted > 0;
      }

      const podResults = await sendPodForOpenSessions(openRows, {
        username,
        macAddress: normMac,
        ipAddress,
      });
      const podAckedCount = podResults.filter((p) => p.acked).length;

      log.info(
        {
          driver: 'radius',
          username,
          macAddress: normMac,
          removedUser,
          openSessions: openRows.length,
          podSent: podResults.length,
          podAckedCount,
          bytesIn,
          bytesOut,
        },
        'Revoked FreeRADIUS access and issued RFC 5176 Disconnect-Request (PoD)',
      );

      return {
        disconnectedActiveCount: podAckedCount || openRows.length,
        removedUser,
        droppedConnectionsCount: podAckedCount,
        podResults,
        accounting: {
          bytesIn,
          bytesOut,
          acctSessionTime,
        },
      };
    },

    async suspendUser({ username = null, macAddress = null }) {
      const normMac = macAddress ? normalizeMacAddress(macAddress) : null;
      const identities = buildIdentityList(username, normMac);
      const openRows = await listOpenRadAcct({ username, macAddress: normMac });

      if (identities.length > 0) {
        await prismaClient.$transaction(async (tx) => {
          await tx.radCheck.deleteMany({
            where: { username: { in: identities }, attribute: 'Auth-Type' },
          });
          await tx.radCheck.createMany({
            data: identities.map((id) => ({
              username: id,
              attribute: 'Auth-Type',
              op: ':=',
              value: 'Reject',
            })),
          });
        });
      }

      const podResults = await sendPodForOpenSessions(openRows, { username, macAddress: normMac });
      return {
        suspended: identities.length > 0,
        routerUserId: username,
        username,
        disconnectedActiveCount: podResults.filter((p) => p.acked).length || openRows.length,
        podResults,
      };
    },

    async resumeUser({ username = null, macAddress = null }) {
      const normMac = macAddress ? normalizeMacAddress(macAddress) : null;
      const identities = buildIdentityList(username, normMac);
      if (identities.length === 0) {
        return { resumed: false, notFound: true, routerUserId: null, username, loggedInImmediately: false };
      }

      await prismaClient.$transaction(async (tx) => {
        await tx.radCheck.deleteMany({
          where: { username: { in: identities }, attribute: 'Auth-Type', value: 'Reject' },
        });
        if (normMac) {
          const exists = await tx.radCheck.findFirst({
            where: { username: normMac, attribute: 'Auth-Type', value: 'Accept' },
          });
          if (!exists) {
            await tx.radCheck.create({
              data: { username: normMac, attribute: 'Auth-Type', op: ':=', value: 'Accept' },
            });
          }
        }
      });

      return {
        resumed: true,
        notFound: false,
        routerUserId: username,
        username,
        loggedInImmediately: true,
      };
    },

    async listSuspectAddresses() {
      // TTL mangle suspect lists are MikroTik-firewall-specific; RADIUS NAS devices
      // require no RouterOS address-list polling (returns empty unless paired with MikroTik API).
      return [];
    },

    async lookupMacByIp(ipAddress) {
      if (!ipAddress || !prismaClient?.radAcct?.findFirst) return null;
      const row = await prismaClient.radAcct.findFirst({
        where: {
          framedipaddress: ipAddress,
          acctstoptime: null,
          ...(effectiveNasIp ? { nasipaddress: effectiveNasIp } : {}),
        },
        orderBy: { acctupdatetime: 'desc' },
      });
      if (!row?.callingstationid) return null;
      return {
        ipAddress,
        macAddress: normalizeMacAddress(row.callingstationid) || row.callingstationid,
        user: row.username || null,
        source: 'radacct',
      };
    },

    async listHotspotUsers() {
      if (!prismaClient?.radCheck?.findMany) return [];
      const rows = await prismaClient.radCheck.findMany({
        where: {
          OR: [{ username: { startsWith: 'wf_' } }, { username: { startsWith: 'wv_' } }],
        },
        distinct: ['username'],
        select: { username: true },
      });
      return rows.map((r) => ({
        id: r.username,
        name: r.username,
        macAddress: null,
        profile: 'radius-dynamic',
        limitUptime: null,
        limitBytesTotal: null,
        bytesIn: 0,
        bytesOut: 0,
        disabled: false,
        comment: `session:${r.username}`,
      }));
    },

    getOnlineSessions,
    listActiveSessions: getOnlineSessions,

    async listProfiles() {
      if (!prismaClient?.radGroupReply?.findMany) return [];
      const rows = await prismaClient.radGroupReply.findMany({
        distinct: ['groupname'],
        select: { groupname: true },
      });
      return rows.map((r) => ({
        id: r.groupname,
        name: r.groupname,
        rateLimit: null,
        sharedUsers: 1,
        sessionTimeout: null,
        idleTimeout: null,
      }));
    },

    async getStatus() {
      const startedAt = performance.now();
      const [nasCount, activeCount] = await Promise.all([
        prismaClient?.radNas?.count ? prismaClient.radNas.count().catch(() => 0) : 0,
        prismaClient?.radAcct?.count
          ? prismaClient.radAcct
              .count({
                where: {
                  acctstoptime: null,
                  ...(effectiveNasIp ? { nasipaddress: effectiveNasIp } : {}),
                },
              })
              .catch(() => 0)
          : 0,
      ]);

      return {
        driver: 'radius',
        connected: true,
        identity: nasIdentifier || effectiveNasIp || 'FreeRADIUS-SQL',
        nasCount,
        activeUsersCount: activeCount,
        profilesCount: 0,
        coaPort: effectiveCoaPort,
        latencyMs: Math.round(performance.now() - startedAt),
      };
    },

    async close() {},
  };
}

export default createRadiusRouter;
