import fs from 'node:fs';
import routeros from 'node-routeros';
import { config } from '../../config/index.js';
import { ServiceUnavailableError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { normalizeMacAddress } from '../../lib/normalizers.js';

const { RouterOSAPI } = routeros;

const TRANSIENT_ERROR_PATTERNS = [
  /econnreset/i,
  /econnrefused/i,
  /etimedout/i,
  /epipe/i,
  /ehostunreach/i,
  /enetunreach/i,
  /enotfound/i,
  /timeout/i,
  /timed out/i,
  /socket/i,
  /stream closed/i,
  /connection closed/i,
  /cantconnect/i,
  /not connected/i,
  /write after end/i,
  /broken pipe/i,
];

const PERMANENT_ERROR_PATTERNS = [
  /invalid user name or password/i,
  /cannot log in/i,
  /not enough permissions/i,
  /no such command/i,
];

function isRetryableRouterError(error) {
  const msg = String(error?.message || error || '');
  const code = String(error?.errno || error?.code || '');
  if (PERMANENT_ERROR_PATTERNS.some((rx) => rx.test(msg))) {
    return false;
  }
  return TRANSIENT_ERROR_PATTERNS.some((rx) => rx.test(msg) || rx.test(code));
}

function isAlreadyExistsError(error) {
  const msg = String(error?.message || error || '');
  return /already have user|already exists/i.test(msg);
}

function isNoSuchItemError(error) {
  const msg = String(error?.message || error || '');
  return /no such item/i.test(msg);
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function withTimeout(promise, timeoutMs, label = 'RouterOS API operation') {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Convert minutes (plus optional extraSeconds grace) to native MikroTik RouterOS
 * duration syntax (e.g. 60 -> "1h", 90 -> "1h30m", 1440 -> "1d", 60 + 30s -> "1h30s")
 * so RouterOS enforces limit-uptime directly.
 */
export function formatRouterOsDuration(durationMinutes, extraSeconds = 0) {
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1) {
    throw new Error('durationMinutes must be a positive integer');
  }

  const totalSeconds = durationMinutes * 60 + Math.max(0, Math.floor(Number(extraSeconds) || 0));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  let out = '';
  if (days > 0) out += `${days}d`;
  if (hours > 0) out += `${hours}h`;
  if (minutes > 0) out += `${minutes}m`;
  if (seconds > 0) out += `${seconds}s`;
  return out;
}

/**
 * Build RouterOSAPI client options, including API-SSL (port 8729) TLS settings.
 * Supports custom CA bundles via tlsCa or tlsCaPath (MIKROTIK_TLS_CA_PATH) and
 * defaults rejectUnauthorized to true in production.
 * Exported for unit tests and multi-router diagnostics.
 */
export function buildMikrotikClientOptions(routerConfig = config.router) {
  const useTls = Boolean(routerConfig.tls);
  const port = Number(routerConfig.port) || (useTls ? 8729 : 8728);
  const timeout = Math.max(1, Number(routerConfig.timeoutSeconds) || 10);
  const rejectUnauthorized =
    routerConfig.tlsRejectUnauthorized !== undefined
      ? Boolean(routerConfig.tlsRejectUnauthorized)
      : Boolean(config.isProd || process.env.NODE_ENV === 'production');
  const tlsCa =
    routerConfig.tlsCa ||
    (routerConfig.tlsCaPath ? fs.readFileSync(routerConfig.tlsCaPath, 'utf8') : '');

  return {
    host: routerConfig.host,
    port,
    user: routerConfig.user,
    password: routerConfig.password,
    timeout,
    ...(useTls
      ? {
          tls: {
            rejectUnauthorized,
            ...(tlsCa ? { ca: tlsCa } : {}),
          },
        }
      : {}),
  };
}

/**
 * Production MikroTik Hotspot driver backed by node-routeros.
 *
 * Capabilities:
 *   - Plain API (8728) and API-SSL (8729, tls: true) with configurable TLS validation
 *   - Serialized connection reuse with automatic idle close and transparent reconnect on drops
 *   - Bounded retries with exponential backoff for transient socket/timeout errors
 *   - Strictly idempotent grantAccess / revokeAccess / suspendUser / resumeUser
 *   - Tethering firewall address-list reader & IP-to-MAC lookup (hotspot active + ARP fallback)
 */
export function createMikrotikRouter({
  routerConfig = config.router,
  createApiClient = null,
  log = logger,
} = {}) {
  // Default to connection reuse in production; preserve per-call open/close when a legacy
  // unit test injects createApiClient without explicitly enabling reuseConnections.
  const reuseConnections =
    routerConfig.reuseConnections !== undefined
      ? Boolean(routerConfig.reuseConnections)
      : !createApiClient;
  const maxRetries = Math.max(0, Math.min(5, Number(routerConfig.maxRetries ?? 2)));
  const retryDelayMs = Math.max(25, Number(routerConfig.retryDelayMs ?? 500));
  const poolIdleMs = Math.max(1000, Number(routerConfig.poolIdleMs ?? 60_000));
  const opTimeoutMs = Math.max(2000, (Number(routerConfig.timeoutSeconds) || 10) * 1000 + 2000);
  const hotspotServer = routerConfig.hotspotServer || 'all';

  let pooledClient = null;
  let idleTimer = null;
  let opQueue = Promise.resolve();

  function defaultCreateClient() {
    return new RouterOSAPI(buildMikrotikClientOptions(routerConfig));
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  async function safeCloseClient(client) {
    if (!client) return;
    try {
      await client.close();
    } catch {
      // Ignore close errors on already-dropped sockets.
    }
  }

  async function closePooledConnection() {
    clearIdleTimer();
    const client = pooledClient;
    pooledClient = null;
    await safeCloseClient(client);
  }

  function scheduleIdleClose() {
    clearIdleTimer();
    if (!reuseConnections || !pooledClient) return;
    idleTimer = setTimeout(() => {
      closePooledConnection().catch(() => {});
    }, poolIdleMs);
    idleTimer.unref?.();
  }

  function enqueueSerialized(task) {
    const run = opQueue.then(task, task);
    opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function withConnection(fn, { label = 'MikroTik RouterOS API call' } = {}) {
    return enqueueSerialized(async () => {
      let lastError = null;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        let client = null;
        let createdFresh = false;

        try {
          clearIdleTimer();

          if (reuseConnections && pooledClient) {
            client = pooledClient;
          } else {
            client = (createApiClient || defaultCreateClient)();
            createdFresh = true;
            await withTimeout(client.connect(), opTimeoutMs, 'MikroTik connect');
            if (reuseConnections) {
              pooledClient = client;
            }
          }

          const result = await withTimeout(fn(client), opTimeoutMs, label);

          if (reuseConnections) {
            scheduleIdleClose();
          } else {
            await safeCloseClient(client);
          }

          return result;
        } catch (error) {
          lastError = error;

          if (reuseConnections) {
            // Drop any broken pooled socket so the next retry or call opens a clean connection.
            if (pooledClient === client) {
              pooledClient = null;
            }
            await safeCloseClient(client);
          } else if (client) {
            await safeCloseClient(client);
          }

          const canRetry =
            attempt < maxRetries &&
            (isRetryableRouterError(error) || (!createdFresh && reuseConnections));

          if (canRetry) {
            const backoffMs = Math.min(5000, retryDelayMs * 2 ** attempt);
            log.warn(
              {
                attempt: attempt + 1,
                maxRetries,
                backoffMs,
                host: routerConfig.host,
                port: routerConfig.port,
                tls: Boolean(routerConfig.tls),
                reason: error.message,
              },
              'Transient MikroTik API error; retrying operation',
            );
            await sleep(backoffMs);
            continue;
          }

          log.error(
            {
              err: error,
              host: routerConfig.host,
              port: routerConfig.port,
              tls: Boolean(routerConfig.tls),
              attempts: attempt + 1,
            },
            'MikroTik RouterOS API call failed',
          );
          throw new ServiceUnavailableError(
            `MikroTik router operation failed: ${error.message || 'Router unreachable'}`,
          );
        }
      }

      throw new ServiceUnavailableError(
        `MikroTik router operation failed: ${lastError?.message || 'Router unreachable'}`,
      );
    });
  }

  async function findUserByNameOrId(conn, { routerUserId, username, macAddress } = {}) {
    if (routerUserId) {
      const byId = await conn.write('/ip/hotspot/user/print', [`?.id=${routerUserId}`]);
      if (Array.isArray(byId) && byId[0]) return byId[0];
    }
    if (username) {
      const byName = await conn.write('/ip/hotspot/user/print', [`?name=${username}`]);
      if (Array.isArray(byName) && byName[0]) return byName[0];
    }
    if (macAddress) {
      const byMac = await conn.write('/ip/hotspot/user/print', [`?mac-address=${macAddress}`]);
      if (Array.isArray(byMac) && byMac[0]) return byMac[0];
    }
    return null;
  }

  async function tryActiveLogin(conn, { username, password, ipAddress }) {
    if (!ipAddress || !username || !password) return false;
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
    const discoveredIps = new Set();

    if (username) {
      const byUser = await conn.write('/ip/hotspot/active/print', [`?user=${username}`]);
      for (const entry of byUser || []) {
        if (entry['.id']) activeById.set(entry['.id'], entry);
        if (entry.address) discoveredIps.add(String(entry.address).trim());
      }
    }

    if (macAddress) {
      const byMac = await conn.write('/ip/hotspot/active/print', [`?mac-address=${macAddress}`]);
      for (const entry of byMac || []) {
        if (entry['.id']) activeById.set(entry['.id'], entry);
        if (entry.address) discoveredIps.add(String(entry.address).trim());
      }
    }

    let removedCount = 0;
    for (const activeId of activeById.keys()) {
      try {
        await conn.write('/ip/hotspot/active/remove', [`=.id=${activeId}`]);
        removedCount += 1;
      } catch (error) {
        if (!isNoSuchItemError(error)) {
          throw error;
        }
      }
    }

    return { removedCount, discoveredIps: [...discoveredIps] };
  }

  /**
   * Drop established conntrack TCP/UDP streams for the device's IP(s) so ongoing
   * video/audio/streaming sessions terminate immediately on expiry or revocation.
   * Best-effort: never breaks revokeAccess if the API user lacks firewall read/write rights.
   */
  async function dropTrackedConnections(conn, ipAddresses = []) {
    const uniqueIps = [...new Set(ipAddresses.filter(Boolean).map((ip) => String(ip).trim()))];
    if (uniqueIps.length === 0) return 0;

    try {
      const allConns = (await conn.write('/ip/firewall/connection/print')) || [];
      let droppedCount = 0;
      for (const row of allConns) {
        if (!row?.['.id']) continue;
        const src = String(row['src-address'] || '');
        const replyDst = String(row['reply-dst-address'] || '');
        const matchesDevice = uniqueIps.some(
          (ip) => src === ip || src.startsWith(`${ip}:`) || replyDst === ip || replyDst.startsWith(`${ip}:`),
        );
        if (!matchesDevice) continue;
        try {
          await conn.write('/ip/firewall/connection/remove', [`=.id=${row['.id']}`]);
          droppedCount += 1;
        } catch (err) {
          if (!isNoSuchItemError(err)) {
            log.debug({ err: err.message, ip: uniqueIps[0] }, 'Ignored error removing tracked firewall connection');
          }
        }
      }
      return droppedCount;
    } catch (error) {
      log.debug(
        { err: error.message, ipCount: uniqueIps.length },
        'Could not flush /ip/firewall/connection entries (continuing after hotspot revoke)',
      );
      return 0;
    }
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
      graceSeconds = 0,
      dataLimitMb = null,
      maxDevices = 1,
      comment = '',
    }) {
      return withConnection(
        async (conn) => {
          const sharedUsers = Math.max(1, Number(maxDevices) || 1);
          const limitUptime = formatRouterOsDuration(durationMinutes, graceSeconds);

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
            try {
              const added = await conn.write('/ip/hotspot/user/add', [
                `=server=${hotspotServer}`,
                `=name=${username}`,
                ...commonAttrs,
              ]);
              routerUserId = added?.[0]?.ret || null;
            } catch (error) {
              // Handle retry race where an earlier timed-out attempt actually added the user.
              if (!isAlreadyExistsError(error)) {
                throw error;
              }
              const raced = await findUserByNameOrId(conn, { username });
              if (!raced?.['.id']) throw error;
              routerUserId = raced['.id'];
              await conn.write('/ip/hotspot/user/set', [`=.id=${routerUserId}`, ...commonAttrs]);
            }

            if (!routerUserId) {
              const created = await findUserByNameOrId(conn, { username });
              routerUserId = created?.['.id'] || null;
            }
          }

          const loggedInImmediately = await tryActiveLogin(conn, { username, password, ipAddress });

          log.info(
            {
              username,
              macAddress,
              profileName,
              limitUptime,
              sharedUsers,
              routerUserId,
              loggedInImmediately,
              tls: Boolean(routerConfig.tls),
            },
            'Granted MikroTik hotspot access',
          );

          return {
            routerUserId,
            sharedUsers,
            loggedInImmediately,
          };
        },
        { label: 'grantAccess' },
      );
    },

    async updateDeviceBinding({
      routerUserId = null,
      username,
      password,
      oldMacAddress = null,
      newMacAddress,
      ipAddress = null,
    }) {
      return withConnection(
        async (conn) => {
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
        },
        { label: 'updateDeviceBinding' },
      );
    },

    async revokeAccess({ routerUserId = null, username, macAddress = null, ipAddress = null }) {
      return withConnection(
        async (conn) => {
          const { removedCount: disconnectedActiveCount, discoveredIps } =
            await disconnectActiveEntries(conn, {
              username,
              macAddress,
            });

          const existing = await findUserByNameOrId(conn, { routerUserId, username });
          let removedUser = false;

          if (existing?.['.id']) {
            try {
              await conn.write('/ip/hotspot/user/remove', [`=.id=${existing['.id']}`]);
              removedUser = true;
            } catch (error) {
              if (!isNoSuchItemError(error)) {
                throw error;
              }
            }
          }

          const targetIps = [...discoveredIps, ...(ipAddress ? [ipAddress] : [])];
          const droppedConnectionsCount =
            targetIps.length > 0 ? await dropTrackedConnections(conn, targetIps) : 0;

          // Best-effort: remove matching hotspot MAC cookies so expired/revoked devices do not re-auth via stale cookies.
          if (username || macAddress) {
            try {
              const cookieRows = (await conn.write('/ip/hotspot/cookie/print')) || [];
              for (const c of cookieRows) {
                if (!c?.['.id']) continue;
                const matchesUser = Boolean(username && c.user === username);
                const matchesMac = Boolean(
                  macAddress &&
                    c['mac-address'] &&
                    normalizeMacAddress(c['mac-address']) === normalizeMacAddress(macAddress),
                );
                if (!matchesUser && !matchesMac) continue;
                await conn.write('/ip/hotspot/cookie/remove', [`=.id=${c['.id']}`]).catch(() => {});
              }
            } catch {
              // Ignore if RouterOS API user lacks cookie read/write or cookie table is empty.
            }
          }

          log.info(
            {
              username,
              macAddress,
              disconnectedActiveCount,
              removedUser,
              droppedConnectionsCount,
            },
            'Revoked MikroTik hotspot access',
          );

          return {
            disconnectedActiveCount,
            removedUser,
            droppedConnectionsCount,
          };
        },
        { label: 'revokeAccess' },
      );
    },

    /**
     * Read IPs currently flagged by MikroTik TTL mangle rules in the configured address-list.
     */
    async listSuspectAddresses(addressListName = config.tether.addressListName) {
      return withConnection(
        async (conn) => {
          const rows = await conn.write('/ip/firewall/address-list/print', [
            `?list=${addressListName}`,
          ]);
          return (rows || [])
            .filter((row) => row?.address && row.disabled !== 'true' && row.disabled !== true)
            .map((row) => ({
              id: row['.id'] || null,
              list: row.list || addressListName,
              address: String(row.address).trim(),
              timeout: row.timeout ?? null,
              creationTime: row['creation-time'] ?? null,
              comment: row.comment ?? null,
            }));
        },
        { label: 'listSuspectAddresses' },
      );
    },

    /**
     * Resolve a suspect IPv4 address to its device MAC via Hotspot active table first,
     * falling back to the router ARP table if the client has briefly disconnected.
     */
    async lookupMacByIp(ipAddress) {
      if (!ipAddress) return null;
      return withConnection(
        async (conn) => {
          const activeRows = await conn.write('/ip/hotspot/active/print', [
            `?address=${ipAddress}`,
          ]);
          const activeMatch = Array.isArray(activeRows) ? activeRows[0] : null;
          if (activeMatch?.['mac-address']) {
            const mac = normalizeMacAddress(activeMatch['mac-address']);
            if (mac) {
              return {
                ipAddress,
                macAddress: mac,
                user: activeMatch.user || null,
                source: 'hotspot-active',
              };
            }
          }

          const arpRows = await conn.write('/ip/arp/print', [`?address=${ipAddress}`]);
          const arpMatch = Array.isArray(arpRows) ? arpRows[0] : null;
          if (arpMatch?.['mac-address']) {
            const mac = normalizeMacAddress(arpMatch['mac-address']);
            if (mac) {
              return {
                ipAddress,
                macAddress: mac,
                user: null,
                source: 'arp',
              };
            }
          }

          return null;
        },
        { label: 'lookupMacByIp' },
      );
    },

    /**
     * Suspend a hotspot user (disabled=yes + kick active session) without removing the user
     * or losing remaining limit-uptime, so resumeUser can restore access automatically.
     */
    async suspendUser({ routerUserId = null, username = null, macAddress = null }) {
      return withConnection(
        async (conn) => {
          const existing = await findUserByNameOrId(conn, { routerUserId, username, macAddress });
          const resolvedUsername = existing?.name || username;

          if (existing?.['.id']) {
            await conn.write('/ip/hotspot/user/set', [
              `=.id=${existing['.id']}`,
              '=disabled=yes',
            ]);
          }

          const { removedCount: disconnectedActiveCount } = await disconnectActiveEntries(conn, {
            username: resolvedUsername,
            macAddress,
          });

          log.info(
            {
              username: resolvedUsername,
              macAddress,
              routerUserId: existing?.['.id'] || routerUserId,
              disconnectedActiveCount,
            },
            'Suspended MikroTik hotspot user (tethering policy)',
          );

          return {
            suspended: Boolean(existing?.['.id'] || disconnectedActiveCount > 0),
            routerUserId: existing?.['.id'] || routerUserId,
            username: resolvedUsername,
            disconnectedActiveCount,
          };
        },
        { label: 'suspendUser' },
      );
    },

    /**
     * Re-enable a previously suspended hotspot user (disabled=no) so MAC-based login
     * reconnects automatically once hotspot sharing stops.
     */
    async resumeUser({
      routerUserId = null,
      username = null,
      password = null,
      macAddress = null,
      ipAddress = null,
    }) {
      return withConnection(
        async (conn) => {
          const existing = await findUserByNameOrId(conn, { routerUserId, username, macAddress });
          if (!existing?.['.id']) {
            return {
              resumed: false,
              notFound: true,
              routerUserId,
              username,
              loggedInImmediately: false,
            };
          }

          await conn.write('/ip/hotspot/user/set', [
            `=.id=${existing['.id']}`,
            '=disabled=no',
          ]);

          const loggedInImmediately = await tryActiveLogin(conn, {
            username: existing.name || username,
            password,
            ipAddress,
          });

          log.info(
            {
              username: existing.name || username,
              macAddress,
              routerUserId: existing['.id'],
              loggedInImmediately,
            },
            'Resumed MikroTik hotspot user after tether cool-down',
          );

          return {
            resumed: true,
            notFound: false,
            routerUserId: existing['.id'],
            username: existing.name || username,
            loggedInImmediately,
          };
        },
        { label: 'resumeUser' },
      );
    },

    async listHotspotUsers() {
      return withConnection(
        async (conn) => {
          const rows = await conn.write('/ip/hotspot/user/print');
          return (rows || []).map((row) => ({
            id: row['.id'] || null,
            name: row.name || null,
            macAddress: row['mac-address'] ? normalizeMacAddress(row['mac-address']) : null,
            profile: row.profile ?? null,
            limitUptime: row['limit-uptime'] ?? null,
            limitBytesTotal: row['limit-bytes-total'] ? Number(row['limit-bytes-total']) : null,
            bytesIn: Number(row['bytes-in'] ?? 0),
            bytesOut: Number(row['bytes-out'] ?? 0),
            disabled: row.disabled === 'true' || row.disabled === true,
            comment: row.comment ?? '',
          }));
        },
        { label: 'listHotspotUsers' },
      );
    },

    async listActiveSessions() {
      return withConnection(
        async (conn) => {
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
        },
        { label: 'listActiveSessions' },
      );
    },

    async listProfiles() {
      return withConnection(
        async (conn) => {
          const rows = await conn.write('/ip/hotspot/user/profile/print');
          return (rows || []).map((row) => ({
            id: row['.id'],
            name: row.name,
            rateLimit: row['rate-limit'] ?? null,
            sharedUsers: Number(row['shared-users'] ?? 1),
            sessionTimeout: row['session-timeout'] ?? null,
            idleTimeout: row['idle-timeout'] ?? null,
          }));
        },
        { label: 'listProfiles' },
      );
    },

    async getStatus() {
      const startedAt = performance.now();
      return withConnection(
        async (conn) => {
          const [identityRows, activeRows, profileRows] = await Promise.all([
            conn.write('/system/identity/print'),
            conn.write('/ip/hotspot/active/print'),
            conn.write('/ip/hotspot/user/profile/print'),
          ]);

          return {
            driver: 'mikrotik',
            connected: true,
            tls: Boolean(routerConfig.tls),
            identity: identityRows?.[0]?.name || 'MikroTik',
            activeUsersCount: Array.isArray(activeRows) ? activeRows.length : 0,
            profilesCount: Array.isArray(profileRows) ? profileRows.length : 0,
            latencyMs: Math.round(performance.now() - startedAt),
          };
        },
        { label: 'getStatus' },
      );
    },

    async close() {
      await closePooledConnection();
    },
  };
}
