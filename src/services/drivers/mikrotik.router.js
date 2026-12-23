import routeros from 'node-routeros';
import { config } from '../../config/index.js';
import { ServiceUnavailableError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';

const { RouterOSAPI } = routeros;

/**
 * Convert minutes to native MikroTik RouterOS duration syntax (e.g. 60 -> "1h",
 * 90 -> "1h30m", 1440 -> "1d", 10080 -> "7d") so RouterOS enforces limit-uptime directly.
 */
export function formatRouterOsDuration(durationMinutes) {
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1) {
    throw new Error('durationMinutes must be a positive integer');
  }

  const days = Math.floor(durationMinutes / 1440);
  const hours = Math.floor((durationMinutes % 1440) / 60);
  const minutes = durationMinutes % 60;

  let out = '';
  if (days > 0) out += `${days}d`;
  if (hours > 0) out += `${hours}h`;
  if (minutes > 0) out += `${minutes}m`;
  return out;
}

/**
 * Production MikroTik Hotspot driver backed by node-routeros.
 * Uses short-lived connections per operation so router reboots or idle TCP drops
 * never leave stale half-open API sockets hanging in the Node process.
 */
export function createMikrotikRouter({
  routerConfig = config.router,
  createApiClient = null,
  log = logger,
} = {}) {
  function defaultCreateClient() {
    return new RouterOSAPI({
      host: routerConfig.host,
      port: routerConfig.port,
      user: routerConfig.user,
      password: routerConfig.password,
      timeout: routerConfig.timeoutSeconds,
      ...(routerConfig.tls ? { tls: {} } : {}),
    });
  }

  async function withConnection(fn) {
    const client = (createApiClient || defaultCreateClient)();
    try {
      await client.connect();
      return await fn(client);
    } catch (error) {
      log.error(
        { err: error, host: routerConfig.host, port: routerConfig.port },
        'MikroTik RouterOS API call failed',
      );
      throw new ServiceUnavailableError(
        `MikroTik router operation failed: ${error.message || 'Router unreachable'}`,
      );
    } finally {
      try {
        await client.close();
      } catch {
        // Ignore close errors on already-dropped sockets.
      }
    }
  }

  async function findUserByNameOrId(conn, { routerUserId, username }) {
    if (routerUserId) {
      const byId = await conn.write('/ip/hotspot/user/print', [`?.id=${routerUserId}`]);
      if (Array.isArray(byId) && byId[0]) return byId[0];
    }
    if (username) {
      const byName = await conn.write('/ip/hotspot/user/print', [`?name=${username}`]);
      if (Array.isArray(byName) && byName[0]) return byName[0];
    }
    return null;
  }

  async function tryActiveLogin(conn, { username, password, ipAddress }) {
    if (!ipAddress) return false;
    try {
      await conn.write('/ip/hotspot/active/login', [
        `=user=${username}`,
        `=password=${password}`,
        `=ip=${ipAddress}`,
      ]);
      return true;
    } catch (error) {
      // Non-fatal: the /ip/hotspot/user entry is active, so the captive portal can still
      // complete login via link-login-only or MAC auth if the host IP has not settled yet.
      log.debug(
        { username, ipAddress, reason: error.message },
        'Immediate MikroTik active login skipped; client portal can complete hotspot login',
      );
      return false;
    }
  }

  async function disconnectActiveEntries(conn, { username, macAddress }) {
    const activeById = new Map();

    if (username) {
      const byUser = await conn.write('/ip/hotspot/active/print', [`?user=${username}`]);
      for (const entry of byUser || []) {
        if (entry['.id']) activeById.set(entry['.id'], entry);
      }
    }

    if (macAddress) {
      const byMac = await conn.write('/ip/hotspot/active/print', [`?mac-address=${macAddress}`]);
      for (const entry of byMac || []) {
        if (entry['.id']) activeById.set(entry['.id'], entry);
      }
    }

    for (const activeId of activeById.keys()) {
      await conn.write('/ip/hotspot/active/remove', [`=.id=${activeId}`]);
    }

    return activeById.size;
  }

  return {
    driverName: 'mikrotik',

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
      return withConnection(async (conn) => {
        const sharedUsers = Math.max(1, Number(maxDevices) || 1);
        const limitUptime = formatRouterOsDuration(durationMinutes);

        // Enforce package maxDevices (default shared-users=1) on the RouterOS user profile.
        if (profileName) {
          const profileRows = await conn.write('/ip/hotspot/user/profile/print', [
            `?name=${profileName}`,
          ]);
          const profile = Array.isArray(profileRows) ? profileRows[0] : null;
          if (profile?.['.id'] && Number(profile['shared-users'] ?? 0) !== sharedUsers) {
            await conn.write('/ip/hotspot/user/profile/set', [
              `=.id=${profile['.id']}`,
              `=shared-users=${sharedUsers}`,
            ]);
          }
        }

        const existing = await findUserByNameOrId(conn, { username });

        const commonAttrs = [
          `=password=${password}`,
          `=profile=${profileName}`,
          `=mac-address=${macAddress}`,
          `=limit-uptime=${limitUptime}`,
          '=disabled=no',
          ...(dataLimitMb ? [`=limit-bytes-total=${dataLimitMb * 1024 * 1024}`] : []),
          ...(comment ? [`=comment=${comment}`] : []),
        ];

        let routerUserId;

        if (existing) {
          // Idempotent retry path: update existing user instead of failing with "already have user".
          routerUserId = existing['.id'];
          await conn.write('/ip/hotspot/user/set', [`=.id=${routerUserId}`, ...commonAttrs]);
        } else {
          const added = await conn.write('/ip/hotspot/user/add', [
            `=server=${routerConfig.hotspotServer}`,
            `=name=${username}`,
            ...commonAttrs,
          ]);
          routerUserId = added?.[0]?.ret || null;

          if (!routerUserId) {
            const created = await findUserByNameOrId(conn, { username });
            routerUserId = created?.['.id'] || null;
          }
        }

        const loggedInImmediately = await tryActiveLogin(conn, { username, password, ipAddress });

        log.info(
          { username, macAddress, profileName, limitUptime, sharedUsers, routerUserId, loggedInImmediately },
          'Granted MikroTik hotspot access',
        );

        return {
          routerUserId,
          sharedUsers,
          loggedInImmediately,
        };
      });
    },

    async updateDeviceBinding({
      routerUserId = null,
      username,
      password,
      oldMacAddress = null,
      newMacAddress,
      ipAddress = null,
    }) {
      return withConnection(async (conn) => {
        const existing = await findUserByNameOrId(conn, { routerUserId, username });
        if (!existing) {
          throw new Error(`Hotspot user ${username} not found on router`);
        }

        // Kick stale active session first so shared-users=1 does not block the reconnecting device.
        await disconnectActiveEntries(conn, { username, macAddress: oldMacAddress });

        // Update only mac-address so RouterOS preserves elapsed uptime and remaining limit-uptime.
        await conn.write('/ip/hotspot/user/set', [
          `=.id=${existing['.id']}`,
          `=mac-address=${newMacAddress}`,
          '=disabled=no',
        ]);

        const loggedInImmediately = await tryActiveLogin(conn, { username, password, ipAddress });

        log.info(
          { username, oldMacAddress, newMacAddress, loggedInImmediately },
          'Updated MikroTik hotspot device MAC binding',
        );

        return {
          routerUserId: existing['.id'],
          loggedInImmediately,
        };
      });
    },

    async revokeAccess({ routerUserId = null, username, macAddress = null }) {
      return withConnection(async (conn) => {
        const disconnectedActiveCount = await disconnectActiveEntries(conn, { username, macAddress });

        const existing = await findUserByNameOrId(conn, { routerUserId, username });
        let removedUser = false;

        if (existing?.['.id']) {
          await conn.write('/ip/hotspot/user/remove', [`=.id=${existing['.id']}`]);
          removedUser = true;
        }

        log.info(
          { username, macAddress, disconnectedActiveCount, removedUser },
          'Revoked MikroTik hotspot access',
        );

        return {
          disconnectedActiveCount,
          removedUser,
        };
      });
    },

    async listActiveSessions() {
      return withConnection(async (conn) => {
        const rows = await conn.write('/ip/hotspot/active/print');
        return (rows || []).map((row) => ({
          id: row['.id'],
          user: row.user,
          address: row.address ?? null,
          macAddress: row['mac-address'] ?? null,
          uptime: row.uptime ?? null,
          sessionTimeLeft: row['session-time-left'] ?? null,
          bytesIn: Number(row['bytes-in'] ?? 0),
          bytesOut: Number(row['bytes-out'] ?? 0),
        }));
      });
    },

    async listProfiles() {
      return withConnection(async (conn) => {
        const rows = await conn.write('/ip/hotspot/user/profile/print');
        return (rows || []).map((row) => ({
          id: row['.id'],
          name: row.name,
          rateLimit: row['rate-limit'] ?? null,
          sharedUsers: Number(row['shared-users'] ?? 1),
          sessionTimeout: row['session-timeout'] ?? null,
          idleTimeout: row['idle-timeout'] ?? null,
        }));
      });
    },

    async getStatus() {
      const startedAt = performance.now();
      return withConnection(async (conn) => {
        const [identityRows, activeRows, profileRows] = await Promise.all([
          conn.write('/system/identity/print'),
          conn.write('/ip/hotspot/active/print'),
          conn.write('/ip/hotspot/user/profile/print'),
        ]);

        return {
          driver: 'mikrotik',
          connected: true,
          identity: identityRows?.[0]?.name || 'MikroTik',
          activeUsersCount: Array.isArray(activeRows) ? activeRows.length : 0,
          profilesCount: Array.isArray(profileRows) ? profileRows.length : 0,
          latencyMs: Math.round(performance.now() - startedAt),
        };
      });
    },
  };
}
