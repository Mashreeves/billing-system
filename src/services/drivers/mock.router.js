import { config } from '../../config/index.js';
import { logger } from '../../lib/logger.js';
import { normalizeMacAddress } from '../../lib/normalizers.js';

const DEFAULT_MOCK_PROFILES = [
  { id: '*1', name: 'pkg-1hr-5m', rateLimit: '2M/5M', sharedUsers: 1, sessionTimeout: '1h', idleTimeout: '15m' },
  { id: '*2', name: 'pkg-3hr-5m', rateLimit: '2M/5M', sharedUsers: 1, sessionTimeout: '3h', idleTimeout: '15m' },
  { id: '*3', name: 'pkg-1day-10m', rateLimit: '5M/10M', sharedUsers: 1, sessionTimeout: '1d', idleTimeout: '30m' },
  { id: '*4', name: 'pkg-1wk-10m', rateLimit: '5M/10M', sharedUsers: 2, sessionTimeout: '7d', idleTimeout: '30m' },
];

/**
 * Hardware-free in-memory MikroTik hotspot simulator selected via ROUTER_DRIVER=mock.
 * Implements the exact same interface as mikrotik.router.js, including profile lookup,
 * MAC binding updates, idempotent provisioning, suspend/resume, ARP/suspect lookup,
 * and automatic uptime expiry on read.
 *
 * NOTE: Simulated tether helpers (_addTetherSuspect / _removeTetherSuspect / _clearTetherSuspects)
 * are intended for automated tests ONLY and are never exposed as production UI/API features.
 */
export function createMockRouter({ log = logger } = {}) {
  let idSeq = 100;
  const usersByName = new Map();
  const activeByUser = new Map();
  const arpByIp = new Map();
  const connectionsByIp = new Map(); // Simulated active TCP/UDP conntrack flows per IP
  const tetherSuspects = new Map(); // key: `${list}::${address}`
  const profiles = DEFAULT_MOCK_PROFILES.map((p) => ({ ...p }));
  let nextGrantError = null;

  function pruneExpiredActiveSessions() {
    const now = Date.now();
    for (const [username, session] of activeByUser.entries()) {
      const timeEnded = Boolean(session.expiresAtMs && now >= session.expiresAtMs);
      const dataEnded = Boolean(
        session.limitBytesTotal &&
          session.bytesIn + session.bytesOut >= session.limitBytesTotal,
      );
      if (timeEnded || dataEnded) {
        activeByUser.delete(username);
      }
    }
  }

  function findUser({ routerUserId = null, username = null, macAddress = null }) {
    if (username && usersByName.has(username)) {
      return usersByName.get(username);
    }
    if (routerUserId) {
      for (const candidate of usersByName.values()) {
        if (candidate.id === routerUserId) return candidate;
      }
    }
    if (macAddress) {
      const norm = normalizeMacAddress(macAddress) || macAddress;
      for (const candidate of usersByName.values()) {
        if (candidate.macAddress === norm) return candidate;
      }
    }
    return null;
  }

  return {
    driverName: 'mock',

    async grantAccess({
      username,
      password,
      macAddress,
      ipAddress = null,
      profileName,
      durationMinutes,
      graceSeconds = 0,
      dataLimitMb = null,
      downloadSpeedKbps = null,
      uploadSpeedKbps = null,
      maxDevices = 1,
      comment = '',
    }) {
      if (nextGrantError) {
        const err = nextGrantError;
        nextGrantError = null;
        throw err;
      }

      const sharedUsers = Math.max(1, Number(maxDevices) || 1);
      const existing = usersByName.get(username);
      const routerUserId = existing?.id || `*M${++idSeq}`;
      const expiresAtMs =
        Date.now() + durationMinutes * 60_000 + Math.max(0, Number(graceSeconds) || 0) * 1000;
      const limitBytesTotal = dataLimitMb ? Number(dataLimitMb) * 1024 * 1024 : null;

      const userRecord = {
        id: routerUserId,
        username,
        password,
        macAddress,
        ipAddress: ipAddress || existing?.ipAddress || null,
        profileName,
        durationMinutes,
        dataLimitMb,
        downloadSpeedKbps,
        uploadSpeedKbps,
        rateLimit:
          uploadSpeedKbps && downloadSpeedKbps ? `${uploadSpeedKbps}k/${downloadSpeedKbps}k` : null,
        limitBytesTotal,
        bytesIn: existing?.bytesIn || 0,
        bytesOut: existing?.bytesOut || 0,
        sharedUsers,
        maxDevices: sharedUsers,
        disabled: false,
        comment,
        expiresAtMs,
        createdAt: existing?.createdAt || new Date(),
      };
      usersByName.set(username, userRecord);

      let loggedInImmediately = false;
      if (ipAddress) {
        arpByIp.set(ipAddress, macAddress);
        connectionsByIp.set(ipAddress, (connectionsByIp.get(ipAddress) || 0) + 1);
        activeByUser.set(username, {
          id: `*A${++idSeq}`,
          user: username,
          address: ipAddress,
          macAddress,
          sharedUsers,
          startedAtMs: Date.now(),
          expiresAtMs,
          limitBytesTotal,
          bytesIn: userRecord.bytesIn,
          bytesOut: userRecord.bytesOut,
        });
        loggedInImmediately = true;
      }

      log.info(
        {
          driver: 'mock',
          username,
          macAddress,
          profileName,
          durationMinutes,
          sharedUsers,
          routerUserId,
          loggedInImmediately,
        },
        '[mock-router] Granted hotspot access',
      );

      return {
        routerUserId,
        sharedUsers,
        loggedInImmediately,
      };
    },

    async updateDeviceBinding({
      routerUserId = null,
      username,
      oldMacAddress = null,
      newMacAddress,
      ipAddress = null,
    }) {
      pruneExpiredActiveSessions();

      const userRecord = findUser({ routerUserId, username });
      if (!userRecord) {
        throw new Error(`[mock-router] Hotspot user ${username} not found`);
      }

      // Preserve existing expiresAtMs just like RouterOS preserves limit-uptime consumption.
      userRecord.macAddress = newMacAddress;
      userRecord.disabled = false;
      if (ipAddress) {
        userRecord.ipAddress = ipAddress;
        arpByIp.set(ipAddress, newMacAddress);
      }
      activeByUser.delete(userRecord.username);

      let loggedInImmediately = false;
      if (ipAddress) {
        activeByUser.set(userRecord.username, {
          id: `*A${++idSeq}`,
          user: userRecord.username,
          address: ipAddress,
          macAddress: newMacAddress,
          startedAtMs: Date.now(),
          expiresAtMs: userRecord.expiresAtMs,
          bytesIn: 0,
          bytesOut: 0,
        });
        loggedInImmediately = true;
      }

      log.info(
        {
          driver: 'mock',
          username: userRecord.username,
          oldMacAddress,
          newMacAddress,
          loggedInImmediately,
        },
        '[mock-router] Updated device MAC binding',
      );

      return {
        routerUserId: userRecord.id,
        loggedInImmediately,
      };
    },

    async revokeAccess({ routerUserId = null, username, macAddress = null, ipAddress = null }) {
      pruneExpiredActiveSessions();

      const ipsToDrop = new Set();
      if (ipAddress) ipsToDrop.add(ipAddress);

      let disconnectedActiveCount = 0;
      let bytesIn = 0;
      let bytesOut = 0;
      let acctSessionTime = null;
      if (username && activeByUser.has(username)) {
        const active = activeByUser.get(username);
        if (active?.address) ipsToDrop.add(active.address);
        bytesIn = Math.max(bytesIn, Number(active?.bytesIn || 0));
        bytesOut = Math.max(bytesOut, Number(active?.bytesOut || 0));
        if (active?.startedAtMs) {
          acctSessionTime = Math.max(0, Math.floor((Date.now() - active.startedAtMs) / 1000));
        }
        activeByUser.delete(username);
        disconnectedActiveCount += 1;
      }
      if (macAddress) {
        for (const [key, active] of activeByUser.entries()) {
          if (active.macAddress === macAddress) {
            if (active.address) ipsToDrop.add(active.address);
            bytesIn = Math.max(bytesIn, Number(active?.bytesIn || 0));
            bytesOut = Math.max(bytesOut, Number(active?.bytesOut || 0));
            activeByUser.delete(key);
            disconnectedActiveCount += 1;
          }
        }
      }

      let removedUser = false;
      if (username && usersByName.has(username)) {
        const user = usersByName.get(username);
        if (user?.ipAddress) ipsToDrop.add(user.ipAddress);
        bytesIn = Math.max(bytesIn, Number(user?.bytesIn || 0));
        bytesOut = Math.max(bytesOut, Number(user?.bytesOut || 0));
        usersByName.delete(username);
        removedUser = true;
      } else if (routerUserId) {
        for (const [key, user] of usersByName.entries()) {
          if (user.id === routerUserId) {
            if (user?.ipAddress) ipsToDrop.add(user.ipAddress);
            bytesIn = Math.max(bytesIn, Number(user?.bytesIn || 0));
            bytesOut = Math.max(bytesOut, Number(user?.bytesOut || 0));
            usersByName.delete(key);
            removedUser = true;
            break;
          }
        }
      }

      let droppedConnectionsCount = 0;
      for (const ip of ipsToDrop) {
        const count = connectionsByIp.get(ip) || 0;
        if (count > 0) {
          droppedConnectionsCount += count;
          connectionsByIp.delete(ip);
        }
      }

      log.info(
        {
          driver: 'mock',
          username,
          macAddress,
          disconnectedActiveCount,
          removedUser,
          droppedConnectionsCount,
        },
        '[mock-router] Revoked hotspot access',
      );

      return {
        disconnectedActiveCount,
        removedUser,
        droppedConnectionsCount,
        accounting: {
          bytesIn,
          bytesOut,
          acctSessionTime,
        },
      };
    },

    async listSuspectAddresses(addressListName = config.tether.addressListName) {
      const results = [];
      for (const entry of tetherSuspects.values()) {
        if (entry.list === addressListName) {
          results.push({ ...entry });
        }
      }
      return results;
    },

    async lookupMacByIp(ipAddress) {
      if (!ipAddress) return null;
      pruneExpiredActiveSessions();

      for (const active of activeByUser.values()) {
        if (active.address === ipAddress && active.macAddress) {
          return {
            ipAddress,
            macAddress: active.macAddress,
            user: active.user,
            source: 'hotspot-active',
          };
        }
      }

      const arpMac = arpByIp.get(ipAddress);
      if (arpMac) {
        return {
          ipAddress,
          macAddress: arpMac,
          user: null,
          source: 'arp',
        };
      }

      for (const user of usersByName.values()) {
        if (user.ipAddress === ipAddress && user.macAddress) {
          return {
            ipAddress,
            macAddress: user.macAddress,
            user: user.username,
            source: 'arp',
          };
        }
      }

      return null;
    },

    async suspendUser({ routerUserId = null, username = null, macAddress = null }) {
      pruneExpiredActiveSessions();
      const userRecord = findUser({ routerUserId, username, macAddress });

      if (userRecord) {
        userRecord.disabled = true;
      }

      let disconnectedActiveCount = 0;
      const targetUser = userRecord?.username || username;
      if (targetUser && activeByUser.delete(targetUser)) {
        disconnectedActiveCount += 1;
      }
      if (macAddress) {
        for (const [key, active] of activeByUser.entries()) {
          if (active.macAddress === macAddress) {
            activeByUser.delete(key);
            disconnectedActiveCount += 1;
          }
        }
      }

      log.info(
        {
          driver: 'mock',
          username: targetUser,
          macAddress,
          disconnectedActiveCount,
        },
        '[mock-router] Suspended hotspot user',
      );

      return {
        suspended: Boolean(userRecord || disconnectedActiveCount > 0),
        routerUserId: userRecord?.id || routerUserId,
        username: targetUser,
        disconnectedActiveCount,
      };
    },

    async resumeUser({
      routerUserId = null,
      username = null,
      macAddress = null,
      ipAddress = null,
    }) {
      pruneExpiredActiveSessions();
      const userRecord = findUser({ routerUserId, username, macAddress });
      if (!userRecord) {
        return {
          resumed: false,
          notFound: true,
          routerUserId,
          username,
          loggedInImmediately: false,
        };
      }

      userRecord.disabled = false;
      const targetIp = ipAddress || userRecord.ipAddress;
      let loggedInImmediately = false;

      if (targetIp && (!userRecord.expiresAtMs || userRecord.expiresAtMs > Date.now())) {
        activeByUser.set(userRecord.username, {
          id: `*A${++idSeq}`,
          user: userRecord.username,
          address: targetIp,
          macAddress: userRecord.macAddress,
          sharedUsers: userRecord.sharedUsers,
          startedAtMs: Date.now(),
          expiresAtMs: userRecord.expiresAtMs,
          bytesIn: 0,
          bytesOut: 0,
        });
        loggedInImmediately = true;
      }

      log.info(
        {
          driver: 'mock',
          username: userRecord.username,
          macAddress: userRecord.macAddress,
          loggedInImmediately,
        },
        '[mock-router] Resumed hotspot user',
      );

      return {
        resumed: true,
        notFound: false,
        routerUserId: userRecord.id,
        username: userRecord.username,
        loggedInImmediately,
      };
    },

    async listHotspotUsers() {
      return [...usersByName.values()].map((user) => ({
        id: user.id,
        name: user.username,
        macAddress: user.macAddress,
        profile: user.profileName,
        limitUptime: `${user.durationMinutes}m`,
        limitBytesTotal: user.limitBytesTotal ?? null,
        bytesIn: user.bytesIn ?? 0,
        bytesOut: user.bytesOut ?? 0,
        disabled: Boolean(user.disabled),
        comment: user.comment || '',
      }));
    },

    async listActiveSessions() {
      pruneExpiredActiveSessions();
      const now = Date.now();
      return [...activeByUser.values()].map((entry) => ({
        id: entry.id,
        user: entry.user,
        address: entry.address,
        macAddress: entry.macAddress,
        uptime: `${Math.max(0, Math.floor((now - entry.startedAtMs) / 1000))}s`,
        sessionTimeLeft: `${Math.max(0, Math.floor((entry.expiresAtMs - now) / 1000))}s`,
        bytesIn: entry.bytesIn,
        bytesOut: entry.bytesOut,
      }));
    },

    async listProfiles() {
      return profiles.map((p) => ({ ...p }));
    },

    async getStatus() {
      pruneExpiredActiveSessions();
      return {
        driver: 'mock',
        connected: true,
        identity: 'Mock-MikroTik-Dev',
        activeUsersCount: activeByUser.size,
        profilesCount: profiles.length,
        latencyMs: 0,
      };
    },

    async close() {},

    // Helper hooks for deterministic unit/integration testing ONLY (never exposed to UI)
    _inspect() {
      pruneExpiredActiveSessions();
      return {
        users: new Map(usersByName),
        active: new Map(activeByUser),
        connections: new Map(connectionsByIp),
        tetherSuspects: new Map(tetherSuspects),
      };
    },
    _failNextGrant(error) {
      nextGrantError = error;
    },
    // Test-only expiry simulation helpers (automated tests ONLY; never exposed to production UI/API)
    _simulateTimeExpiry(username) {
      const user = usersByName.get(username);
      if (user) {
        user.expiresAtMs = Date.now() - 1000;
      }
      const active = activeByUser.get(username);
      if (active) {
        active.expiresAtMs = Date.now() - 1000;
      }
      pruneExpiredActiveSessions();
    },
    _simulateDataExhausted(username, totalBytesUsed = null) {
      const user = usersByName.get(username);
      const active = activeByUser.get(username);
      const targetBytes =
        totalBytesUsed ??
        (user?.limitBytesTotal ? user.limitBytesTotal + 1024 : 10 * 1024 * 1024);
      if (user) {
        user.bytesIn = Math.floor(targetBytes * 0.8);
        user.bytesOut = targetBytes - user.bytesIn;
      }
      if (active) {
        active.bytesIn = Math.floor(targetBytes * 0.8);
        active.bytesOut = targetBytes - active.bytesIn;
      }
    },
    _addTetherSuspect(
      ipAddress,
      {
        list = config.tether.addressListName,
        macAddress = null,
        timeout = '30s',
        comment = 'ttl-tether-test',
      } = {},
    ) {
      const key = `${list}::${ipAddress}`;
      const normMac = macAddress ? normalizeMacAddress(macAddress) || macAddress : null;
      if (normMac) {
        arpByIp.set(ipAddress, normMac);
      }
      tetherSuspects.set(key, {
        id: `*T${++idSeq}`,
        list,
        address: ipAddress,
        timeout,
        creationTime: new Date().toISOString(),
        comment,
      });
    },
    _removeTetherSuspect(ipAddress, list = config.tether.addressListName) {
      tetherSuspects.delete(`${list}::${ipAddress}`);
    },
    _clearTetherSuspects() {
      tetherSuspects.clear();
    },
    _reset() {
      usersByName.clear();
      activeByUser.clear();
      arpByIp.clear();
      connectionsByIp.clear();
      tetherSuspects.clear();
      nextGrantError = null;
    },
  };
}
