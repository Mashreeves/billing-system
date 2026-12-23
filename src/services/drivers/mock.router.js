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
  const tetherSuspects = new Map(); // key: `${list}::${address}`
  const profiles = DEFAULT_MOCK_PROFILES.map((p) => ({ ...p }));
  let nextGrantError = null;

  function pruneExpiredActiveSessions() {
    const now = Date.now();
    for (const [username, session] of activeByUser.entries()) {
      if (session.expiresAtMs && now >= session.expiresAtMs) {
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
      dataLimitMb = null,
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
      const expiresAtMs = Date.now() + durationMinutes * 60_000;

      const userRecord = {
        id: routerUserId,
        username,
        password,
        macAddress,
        ipAddress: ipAddress || existing?.ipAddress || null,
        profileName,
        durationMinutes,
        dataLimitMb,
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
        activeByUser.set(username, {
          id: `*A${++idSeq}`,
          user: username,
          address: ipAddress,
          macAddress,
          sharedUsers,
          startedAtMs: Date.now(),
          expiresAtMs,
          bytesIn: 0,
          bytesOut: 0,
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

    async revokeAccess({ routerUserId = null, username, macAddress = null }) {
      pruneExpiredActiveSessions();

      let disconnectedActiveCount = 0;
      if (username && activeByUser.delete(username)) {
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

      let removedUser = false;
      if (username && usersByName.delete(username)) {
        removedUser = true;
      } else if (routerUserId) {
        for (const [key, user] of usersByName.entries()) {
          if (user.id === routerUserId) {
            usersByName.delete(key);
            removedUser = true;
            break;
          }
        }
      }

      log.info(
        { driver: 'mock', username, macAddress, disconnectedActiveCount, removedUser },
        '[mock-router] Revoked hotspot access',
      );

      return {
        disconnectedActiveCount,
        removedUser,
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
        tetherSuspects: new Map(tetherSuspects),
      };
    },
    _failNextGrant(error) {
      nextGrantError = error;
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
      tetherSuspects.clear();
      nextGrantError = null;
    },
  };
}
