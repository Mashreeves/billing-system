import { logger } from '../../lib/logger.js';

const DEFAULT_MOCK_PROFILES = [
  { id: '*1', name: 'pkg-1hr-5m', rateLimit: '2M/5M', sharedUsers: 1, sessionTimeout: '1h', idleTimeout: '15m' },
  { id: '*2', name: 'pkg-3hr-5m', rateLimit: '2M/5M', sharedUsers: 1, sessionTimeout: '3h', idleTimeout: '15m' },
  { id: '*3', name: 'pkg-1day-10m', rateLimit: '5M/10M', sharedUsers: 1, sessionTimeout: '1d', idleTimeout: '30m' },
  { id: '*4', name: 'pkg-1wk-10m', rateLimit: '5M/10M', sharedUsers: 2, sessionTimeout: '7d', idleTimeout: '30m' },
];

/**
 * Hardware-free in-memory MikroTik hotspot simulator selected via ROUTER_DRIVER=mock.
 * Implements the exact same interface as mikrotik.router.js, including profile lookup,
 * MAC binding updates, idempotent provisioning, and automatic uptime expiry on read.
 */
export function createMockRouter({ log = logger } = {}) {
  let idSeq = 100;
  const usersByName = new Map();
  const activeByUser = new Map();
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
        profileName,
        durationMinutes,
        dataLimitMb,
        sharedUsers,
        maxDevices: sharedUsers,
        comment,
        expiresAtMs,
        createdAt: existing?.createdAt || new Date(),
      };
      usersByName.set(username, userRecord);

      let loggedInImmediately = false;
      if (ipAddress) {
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
        { driver: 'mock', username, macAddress, profileName, durationMinutes, sharedUsers, routerUserId, loggedInImmediately },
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

      let userRecord = usersByName.get(username);
      if (!userRecord && routerUserId) {
        for (const candidate of usersByName.values()) {
          if (candidate.id === routerUserId) {
            userRecord = candidate;
            break;
          }
        }
      }

      if (!userRecord) {
        throw new Error(`[mock-router] Hotspot user ${username} not found`);
      }

      // Preserve existing expiresAtMs just like RouterOS preserves limit-uptime consumption.
      userRecord.macAddress = newMacAddress;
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
        { driver: 'mock', username: userRecord.username, oldMacAddress, newMacAddress, loggedInImmediately },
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

    // Helper hooks for deterministic unit/integration testing
    _inspect() {
      pruneExpiredActiveSessions();
      return {
        users: new Map(usersByName),
        active: new Map(activeByUser),
      };
    },
    _failNextGrant(error) {
      nextGrantError = error;
    },
    _reset() {
      usersByName.clear();
      activeByUser.clear();
      nextGrantError = null;
    },
  };
}
