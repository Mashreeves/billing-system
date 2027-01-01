import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { normalizeMacAddress } from './normalizers.js';
import { parseCookies } from '../middleware/auth.js';

export const PORTAL_ACCESS_COOKIE = 'wifi_portal_access';

const PORTAL_JWT_ISSUER = 'wifi-billing-portal';
const PORTAL_JWT_ALGORITHM = 'HS256';
const DEFAULT_SOCKET_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
const DEFAULT_PORTAL_ACCESS_TTL_SECONDS = 60 * 60; // 1 hour

/**
 * Derive a domain-separated HMAC signing key for portal tokens so portal tokens
 * can never be confused with or verified as Admin JWTs.
 */
function derivePortalSigningKey(secretOverride = null) {
  const isProd = process.env.NODE_ENV === 'production' || config.isProd;
  const base = (
    secretOverride ||
    config.auth?.jwtSecret ||
    config.security?.encryptionKey ||
    (isProd ? '' : 'dev-test-portal-token-fallback-secret-32-chars')
  ).trim();

  if (!base) {
    throw new Error('JWT_SECRET or ENCRYPTION_KEY is required to sign portal tokens');
  }

  return crypto
    .createHmac('sha256', base)
    .update('wifi-billing:portal-token:v1', 'utf8')
    .digest('hex');
}

/**
 * Issue a short-lived signed token scoped strictly to subscribing to a single
 * Socket.IO transactionId room (transaction:subscribe).
 */
export function signTransactionSocketToken({
  transactionId,
  macAddress = null,
  ttlSeconds = DEFAULT_SOCKET_TOKEN_TTL_SECONDS,
  secret = null,
} = {}) {
  if (!transactionId || typeof transactionId !== 'string') {
    throw new Error('transactionId is required to sign a socketToken');
  }
  const normalizedMac = macAddress ? normalizeMacAddress(macAddress) : null;
  const key = derivePortalSigningKey(secret);

  return jwt.sign(
    {
      scope: 'tx-socket',
      sub: transactionId,
      ...(normalizedMac ? { mac: normalizedMac } : {}),
    },
    key,
    {
      algorithm: PORTAL_JWT_ALGORITHM,
      issuer: PORTAL_JWT_ISSUER,
      expiresIn: Math.max(60, Math.floor(Number(ttlSeconds) || DEFAULT_SOCKET_TOKEN_TTL_SECONDS)),
    },
  );
}

/**
 * Verify a transaction socketToken matches the requested transactionId room.
 * Returns the verified claims or null on any mismatch/expiry/tampering.
 */
export function verifyTransactionSocketToken(token, { transactionId, secret = null } = {}) {
  if (typeof token !== 'string' || !token.trim() || !transactionId) {
    return null;
  }
  try {
    const key = derivePortalSigningKey(secret);
    const claims = jwt.verify(token.trim(), key, {
      algorithms: [PORTAL_JWT_ALGORITHM],
      issuer: PORTAL_JWT_ISSUER,
    });
    if (!claims || claims.scope !== 'tx-socket' || claims.sub !== transactionId) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

/**
 * Issue a short-lived signed portal access token (stored in an HTTP-only cookie or
 * passed via X-Portal-Token) proving this client initiated checkout, redeemed a voucher,
 * or completed recovery/SMS OTP for the bound device MAC & session/transaction.
 */
export function signPortalAccessToken({
  macAddress,
  sessionId = null,
  transactionId = null,
  ttlSeconds = DEFAULT_PORTAL_ACCESS_TTL_SECONDS,
  secret = null,
} = {}) {
  const normalizedMac = normalizeMacAddress(macAddress);
  if (!normalizedMac) {
    throw new Error('Valid macAddress is required to sign a portal access token');
  }
  const key = derivePortalSigningKey(secret);

  return jwt.sign(
    {
      scope: 'portal-access',
      mac: normalizedMac,
      ...(sessionId ? { sid: sessionId } : {}),
      ...(transactionId ? { tid: transactionId } : {}),
    },
    key,
    {
      algorithm: PORTAL_JWT_ALGORITHM,
      issuer: PORTAL_JWT_ISSUER,
      expiresIn: Math.max(60, Math.floor(Number(ttlSeconds) || DEFAULT_PORTAL_ACCESS_TTL_SECONDS)),
    },
  );
}

/**
 * Verify a portal access token authorizes credential access for the requested MAC
 * and optional sessionId / transactionId.
 */
export function verifyPortalAccessToken(
  token,
  { macAddress, sessionId = null, transactionId = null, secret = null } = {},
) {
  if (typeof token !== 'string' || !token.trim()) {
    return null;
  }
  const normalizedMac = normalizeMacAddress(macAddress);
  if (!normalizedMac) {
    return null;
  }

  try {
    const key = derivePortalSigningKey(secret);
    const claims = jwt.verify(token.trim(), key, {
      algorithms: [PORTAL_JWT_ALGORITHM],
      issuer: PORTAL_JWT_ISSUER,
    });
    if (!claims || claims.scope !== 'portal-access') {
      return null;
    }
    if (claims.mac !== normalizedMac) {
      return null;
    }

    // If caller binds validation to a specific session or transaction, verify the token covers it.
    if (sessionId || transactionId) {
      const hasSessionMatch = Boolean(sessionId && claims.sid && claims.sid === sessionId);
      const hasTxMatch = Boolean(transactionId && claims.tid && claims.tid === transactionId);
      // If token carries neither sid nor tid (MAC-only grant) it still matches MAC above.
      const hasScopedTarget = Boolean(claims.sid || claims.tid);
      if (hasScopedTarget && !hasSessionMatch && !hasTxMatch) {
        return null;
      }
    }

    return claims;
  } catch {
    return null;
  }
}

/**
 * Extract a portal access token from X-Portal-Token header or HTTP-only wifi_portal_access cookie.
 */
export function extractPortalAccessToken(req) {
  if (!req) return '';
  const headerToken = req.headers?.['x-portal-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const cookies = parseCookies(req.headers?.cookie);
  return cookies[PORTAL_ACCESS_COOKIE] || '';
}

/**
 * Issue and attach the HTTP-only wifi_portal_access cookie on checkout, voucher redemption,
 * recovery, or SMS OTP device-switch verification. Returns the signed token string.
 */
export function setPortalAccessCookie(
  req,
  res,
  {
    macAddress,
    sessionId = null,
    transactionId = null,
    ttlSeconds = DEFAULT_PORTAL_ACCESS_TTL_SECONDS,
    authConfig = config.auth,
  } = {},
) {
  const normalizedMac = normalizeMacAddress(macAddress);
  if (!normalizedMac || !res || typeof res.cookie !== 'function') {
    return null;
  }

  const token = signPortalAccessToken({
    macAddress: normalizedMac,
    sessionId,
    transactionId,
    ttlSeconds,
    secret: authConfig?.jwtSecret || null,
  });

  const secure =
    typeof authConfig?.cookieSecure === 'boolean'
      ? authConfig.cookieSecure
      : config.isProd || Boolean(req?.secure);

  res.cookie(PORTAL_ACCESS_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: Math.max(60, Math.floor(Number(ttlSeconds) || DEFAULT_PORTAL_ACCESS_TTL_SECONDS)) * 1000,
  });

  return token;
}
