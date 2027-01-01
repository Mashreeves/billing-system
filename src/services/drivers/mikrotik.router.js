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
 * Format package upload/download speeds (Kbps) into MikroTik RouterOS rate-limit syntax
 * ("rx/tx" from router's perspective = "client-upload/client-download", e.g. "2048k/5120k").
 */
export function formatRouterOsRateLimit(uploadSpeedKbps, downloadSpeedKbps) {
  const up = Math.floor(Number(uploadSpeedKbps));
  const down = Math.floor(Number(downloadSpeedKbps));
  if (!Number.isFinite(up) || !Number.isFinite(down) || up <= 0 || down <= 0) {
    return null;
  }
  return `${up}k/${down}k`;
}

/**
 * Build an immutable, deterministic RouterOS profile name scoped to (baseProfile, upload, download, maxDevices)
 * so concurrent packages sharing a routerProfileName never race or overwrite each other's shared-users or speed.
 */
export function buildIsolatedProfileName(
  baseProfileName,
  { uploadSpeedKbps, downloadSpeedKbps, maxDevices = 1 } = {},
) {
  const rateLimit = formatRouterOsRateLimit(uploadSpeedKbps, downloadSpeedKbps);
  if (!rateLimit) return baseProfileName || 'default';
  const shared = Math.max(1, Number(maxDevices) || 1);
  const safeBase = String(baseProfileName || 'pkg')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .slice(0, 28);
  return `wf-${safeBase}-${Math.floor(Number(uploadSpeedKbps))}k-${Math.floor(Number(downloadSpeedKbps))}k-d${shared}`;
}

/**
 * Parse RouterOS duration / uptime strings (e.g. "1w2d3h4m5s", "45m12s", "01:23:45", or numeric seconds)
 * into whole seconds for session accounting (`acctSessionTime`).
 */
export function parseRouterOsUptimeSeconds(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  const str = String(value).trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) return Number.parseInt(str, 10);

  // HH:MM:SS format
  const colonMatch = str.match(/^(\d+):(\d{1,2}):(\d{1,2})$/);
  if (colonMatch) {
    return (
      Number.parseInt(colonMatch[1], 10) * 3600 +
      Number.parseInt(colonMatch[2], 10) * 60 +
      Number.parseInt(colonMatch[3], 10)
    );
  }

  // RouterOS compound format e.g. 1w2d3h4m5s
  const unitRe = /(\d+)([wdhms])/gi;
  const multipliers = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };
  let total = 0;
  let matched = false;
  let m;
  while ((m = unitRe.exec(str)) !== null) {
    matched = true;
    total += Number.parseInt(m[1], 10) * multipliers[m[2].toLowerCase()];
  }
  return matched ? total : null;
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
  const dropConnectionsEnabled =
    routerConfig.dropTrackedConnections !== undefined
      ? Boolean(routerConfig.dropTrackedConnections)
      : Boolean(config.router?.dropTrackedConnections ?? true);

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
    let maxBytesIn = 0;
    let maxBytesOut = 0;
    let maxUptimeSeconds = null;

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
    for (const [activeId, entry] of activeById.entries()) {
      maxBytesIn = Math.max(maxBytesIn, Number(entry['bytes-in'] ?? 0) || 0);
      maxBytesOut = Math.max(maxBytesOut, Number(entry['bytes-out'] ?? 0) || 0);
      const upSec = parseRouterOsUptimeSeconds(entry.uptime);
      if (upSec !== null) {
        maxUptimeSeconds = maxUptimeSeconds === null ? upSec : Math.max(maxUptimeSeconds, upSec);
      }
      try {
        await conn.write('/ip/hotspot/active/remove', [`=.id=${activeId}`]);
        removedCount += 1;
      } catch (error) {
        if (!isNoSuchItemError(error)) {
          throw error;
        }
      }
    }

    return {
      removedCount,
      discoveredIps: [...discoveredIps],
      bytesIn: maxBytesIn,
      bytesOut: maxBytesOut,
      acctSessionTime: maxUptimeSeconds,
    };
  }

  /**
   * Drop established conntrack TCP/UDP streams for the device's IP(s) so ongoing
   * video/audio/streaming sessions terminate immediately on expiry or revocation.
   * NEVER runs an unfiltered `/ip/firewall/connection/print`; always filters server-side
   * per client IP (`?src-address=` / `?dst-address=`) and can be disabled cleanly on
   * high-churn routers via MIKROTIK_DROP_TRACKED_CONNECTIONS=false.
   */
  async function dropTrackedConnections(conn, ipAddresses = []) {
    if (!dropConnectionsEnabled) return 0;
    const uniqueIps = [...new Set(ipAddresses.filter(Boolean).map((ip) => String(ip).trim()))];
    if (uniqueIps.length === 0) return 0;

    try {
      const matchedById = new Map();
      const proplist = '=.proplist=.id,src-address,dst-address,reply-dst-address';

      for (const ip of uniqueIps) {
        const [srcRows, dstRows] = await Promise.all([
          conn
            .write('/ip/firewall/connection/print', [proplist, `?src-address=${ip}`])
            .catch(() => []),
          conn
            .write('/ip/firewall/connection/print', [proplist, `?dst-address=${ip}`])
            .catch(() => []),
        ]);

        for (const row of [...(srcRows || []), ...(dstRows || [])]) {
          if (!row?.['.id']) continue;
          const src = String(row['src-address'] || '');
          const dst = String(row['dst-address'] || '');
          const replyDst = String(row['reply-dst-address'] || '');
          const matchesIp =
            src === ip ||
            src.startsWith(`${ip}:`) ||
            dst === ip ||
            dst.startsWith(`${ip}:`) ||
            replyDst === ip ||
            replyDst.startsWith(`${ip}:`);
          if (matchesIp) {
            matchedById.set(row['.id'], row);
          }
        }
      }

      let droppedCount = 0;
      for (const connId of matchedById.keys()) {
        try {
          await conn.write('/ip/firewall/connection/remove', [`=.id=${connId}`]);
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

  /**
   * Ensure an isolated per-spec RouterOS hotspot user profile exists for dynamic
   * package speed limits (uploadSpeedKbps/downloadSpeedKbps) and maxDevices without
   * ever mutating shared static profiles (eliminating shared-users races).
   */
  async function ensureIsolatedDynamicProfile(
    conn,
    { baseProfileName, uploadSpeedKbps, downloadSpeedKbps, maxDevices },
  ) {
    const rateLimit = formatRouterOsRateLimit(uploadSpeedKbps, downloadSpeedKbps);
    if (!rateLimit) {
      return { effectiveProfileName: baseProfileName, rateLimit: null };
    }

    const sharedUsers = Math.max(1, Number(maxDevices) || 1);
    const targetName = buildIsolatedProfileName(baseProfileName, {
      uploadSpeedKbps,
      downloadSpeedKbps,
      maxDevices: sharedUsers,
    });

    try {
      const existingRows = await conn.write('/ip/hotspot/user/profile/print', [
        `?name=${targetName}`,
      ]);
      const existing = Array.isArray(existingRows) ? existingRows[0] : null;
      if (existing?.['.id']) {
        return { effectiveProfileName: targetName, rateLimit };
      }

      // Optionally inherit idle-timeout / mac-cookie-timeout from base profile (read-only).
      let idleTimeout = '15m';
      let cookieTimeout = '1d';
      if (baseProfileName) {
        const baseRows = await conn
          .write('/ip/hotspot/user/profile/print', [`?name=${baseProfileName}`])
          .catch(() => []);
        const base = Array.isArray(baseRows) ? baseRows[0] : null;
        if (base?.['idle-timeout']) idleTimeout = base['idle-timeout'];
        if (base?.['mac-cookie-timeout']) cookieTimeout = base['mac-cookie-timeout'];
      }

      try {
        await conn.write('/ip/hotspot/user/profile/add', [
          `=name=${targetName}`,
          `=rate-limit=${rateLimit}`,
          `=shared-users=${sharedUsers}`,
          `=idle-timeout=${idleTimeout}`,
          '=keepalive-timeout=2m',
          '=add-mac-cookie=yes',
          `=mac-cookie-timeout=${cookieTimeout}`,
          `=comment=wifi-billing:auto(${baseProfileName || 'custom'})`,
        ]);
      } catch (err) {
        if (!isAlreadyExistsError(err)) {
          throw err;
        }
      }

      return { effectiveProfileName: targetName, rateLimit };
    } catch (error) {
      log.warn(
        {
          err: error.message,
          baseProfileName,
          targetName,
          rateLimit,
          sharedUsers,
        },
        'Could not create isolated RouterOS speed profile; falling back to base profile without mutating it',
      );
      return { effectiveProfileName: baseProfileName, rateLimit };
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
      downloadSpeedKbps = null,
      uploadSpeedKbps = null,
      maxDevices = 1,
      comment = '',
    }) {
      return withConnection(
        async (conn) => {
          const sharedUsers = Math.max(1, Number(maxDevices) || 1);
          const limitUptime = formatRouterOsDuration(durationMinutes, graceSeconds);

          // Enforce per-package speed limits and maxDevices via an isolated per-spec profile
          // so we NEVER mutate shared-users globally on shared RouterOS profiles.
          const { effectiveProfileName, rateLimit } = await ensureIsolatedDynamicProfile(conn, {
            baseProfileName: profileName,
            uploadSpeedKbps,
            downloadSpeedKbps,
            maxDevices: sharedUsers,
          });

          const existing = await findUserByNameOrId(conn, { username });

          const commonAttrs = [
            `=password=${password}`,
            `=profile=${effectiveProfileName}`,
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
              profileName: effectiveProfileName,
              rateLimit,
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
            profileName: effectiveProfileName,
            rateLimit,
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
          const {
            removedCount: disconnectedActiveCount,
            discoveredIps,
            bytesIn: activeBytesIn,
            bytesOut: activeBytesOut,
            acctSessionTime: activeUptimeSeconds,
          } = await disconnectActiveEntries(conn, {
            username,
            macAddress,
          });

          const existing = await findUserByNameOrId(conn, { routerUserId, username });
          const userBytesIn = Number(existing?.['bytes-in'] ?? 0) || 0;
          const userBytesOut = Number(existing?.['bytes-out'] ?? 0) || 0;
          const userUptimeSeconds = parseRouterOsUptimeSeconds(existing?.uptime);

          const finalBytesIn = Math.max(activeBytesIn || 0, userBytesIn);
          const finalBytesOut = Math.max(activeBytesOut || 0, userBytesOut);
          const finalAcctSessionTime =
            activeUptimeSeconds !== null || userUptimeSeconds !== null
              ? Math.max(activeUptimeSeconds || 0, userUptimeSeconds || 0)
              : null;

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

          // Best-effort: remove matching hotspot MAC cookies via server-side filtered queries
          // (never running an unfiltered /ip/hotspot/cookie/print).
          if (username || macAddress) {
            try {
              const cookieIds = new Set();
              if (username) {
                const byUser = await conn
                  .write('/ip/hotspot/cookie/print', [`?user=${username}`])
                  .catch(() => []);
                for (const c of byUser || []) {
                  if (c?.['.id']) cookieIds.add(c['.id']);
                }
              }
              if (macAddress) {
                const normMac = normalizeMacAddress(macAddress);
                const byMac = await conn
                  .write('/ip/hotspot/cookie/print', [`?mac-address=${normMac || macAddress}`])
                  .catch(() => []);
                for (const c of byMac || []) {
                  if (c?.['.id']) cookieIds.add(c['.id']);
                }
              }
              for (const cookieId of cookieIds) {
                await conn.write('/ip/hotspot/cookie/remove', [`=.id=${cookieId}`]).catch(() => {});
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
              bytesIn: finalBytesIn,
              bytesOut: finalBytesOut,
            },
            'Revoked MikroTik hotspot access',
          );

          return {
            disconnectedActiveCount,
            removedUser,
            droppedConnectionsCount,
            accounting: {
              bytesIn: finalBytesIn,
              bytesOut: finalBytesOut,
              acctSessionTime: finalAcctSessionTime,
            },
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
