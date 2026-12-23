import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import {
  AppError,
  asyncHandler,
  ForbiddenError,
  ServiceUnavailableError,
  UnauthorizedError,
} from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';

const JWT_ISSUER = 'wifi-billing';
const JWT_ALGORITHM = 'HS256';
const DEFAULT_SEED_FALLBACK_PASSWORD = 'ChangeMe123!';

export const ADMIN_SESSION_COOKIE = 'wifi_admin_session';
export const ADMIN_CSRF_COOKIE = 'wifi_admin_csrf';
export const OWNER_ROLES = ['OWNER', 'SUPER_ADMIN'];
export const STAFF_WRITE_ROLES = ['OWNER', 'STAFF', 'SUPER_ADMIN', 'OPERATOR'];

export function normalizeEffectiveRole(role) {
  if (role === 'OWNER' || role === 'SUPER_ADMIN') return 'OWNER';
  if (role === 'STAFF' || role === 'OPERATOR') return 'STAFF';
  return 'VIEWER';
}

const defaultPasswordHashCache = new Map();
const MAX_DEFAULT_HASH_CACHE_SIZE = 500;

export function getDefaultPasswordCandidates() {
  const candidates = new Set([DEFAULT_SEED_FALLBACK_PASSWORD]);
  const envSeedPassword = process.env.SEED_ADMIN_PASSWORD?.trim();
  if (envSeedPassword) {
    candidates.add(envSeedPassword);
  }
  return [...candidates];
}

export async function isUsingDefaultPasswordHash(passwordHash) {
  if (!passwordHash) return false;
  const candidates = getDefaultPasswordCandidates();
  const candidatesFingerprint = crypto
    .createHash('sha256')
    .update(candidates.join('\0'))
    .digest('hex')
    .slice(0, 16);
  const cacheKey = `${candidatesFingerprint}:${passwordHash}`;

  if (defaultPasswordHashCache.has(cacheKey)) {
    return defaultPasswordHashCache.get(cacheKey);
  }

  let matched = false;
  for (const candidate of candidates) {
    if (await bcrypt.compare(candidate, passwordHash)) {
      matched = true;
      break;
    }
  }

  if (defaultPasswordHashCache.size >= MAX_DEFAULT_HASH_CACHE_SIZE) {
    const oldestKey = defaultPasswordHashCache.keys().next().value;
    defaultPasswordHashCache.delete(oldestKey);
  }
  defaultPasswordHashCache.set(cacheKey, matched);
  return matched;
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function generateCsrfToken() {
  return crypto.randomBytes(32).toString('hex');
}

function getSessionMaxAgeSeconds(authConfig) {
  const mins = Number(authConfig?.sessionTimeoutMinutes || config.auth.sessionTimeoutMinutes || 60);
  return Math.max(300, Math.floor(mins * 60));
}

function isCookieSecure(req, authConfig) {
  if (typeof authConfig?.cookieSecure === 'boolean') return authConfig.cookieSecure;
  if (config.isProd) return true;
  return Boolean(req?.secure);
}

export function setAdminAuthCookies(req, res, { accessToken, csrfToken, authConfig = config.auth }) {
  const maxAgeMs = getSessionMaxAgeSeconds(authConfig) * 1000;
  const secure = isCookieSecure(req, authConfig);

  res.cookie(ADMIN_SESSION_COOKIE, accessToken, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeMs,
  });

  res.cookie(ADMIN_CSRF_COOKIE, csrfToken, {
    httpOnly: false,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeMs,
  });
}

export function clearAdminAuthCookies(req, res, { authConfig = config.auth } = {}) {
  const secure = isCookieSecure(req, authConfig);
  const opts = { secure, sameSite: 'lax', path: '/' };
  res.clearCookie(ADMIN_SESSION_COOKIE, { ...opts, httpOnly: true });
  res.clearCookie(ADMIN_CSRF_COOKIE, { ...opts, httpOnly: false });
}

function assertJwtSecret(authConfig) {
  if (!authConfig?.jwtSecret) {
    throw new ServiceUnavailableError(
      'Admin authentication is not configured. Set JWT_SECRET (min 32 chars) in .env.',
    );
  }
}

export function signAdminToken(admin, authConfig = config.auth) {
  assertJwtSecret(authConfig);
  const expiresIn = authConfig.sessionTimeoutMinutes
    ? `${authConfig.sessionTimeoutMinutes}m`
    : authConfig.jwtExpiresIn || '8h';

  return jwt.sign(
    {
      sub: admin.id,
      email: admin.email,
      role: admin.role,
    },
    authConfig.jwtSecret,
    {
      algorithm: JWT_ALGORITHM,
      expiresIn,
      issuer: JWT_ISSUER,
    },
  );
}

export function verifyAdminToken(token, authConfig = config.auth) {
  assertJwtSecret(authConfig);
  try {
    return jwt.verify(token, authConfig.jwtSecret, {
      algorithms: [JWT_ALGORITHM],
      issuer: JWT_ISSUER,
    });
  } catch {
    throw new UnauthorizedError('Invalid or expired access token');
  }
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies either Authorization Bearer JWT or the httpOnly wifi_admin_session cookie,
 * re-checks AdminUser.isActive and current role in PostgreSQL, and attaches req.admin.
 */
export function createAuthenticateAdmin({ prismaClient = prisma, authConfig = config.auth } = {}) {
  return asyncHandler(async (req, _res, next) => {
    let token = '';
    let authMethod = null;

    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
      authMethod = 'bearer';
    } else {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies[ADMIN_SESSION_COOKIE]) {
        token = cookies[ADMIN_SESSION_COOKIE];
        authMethod = 'cookie';
      }
    }

    if (!token) {
      throw new UnauthorizedError('Authentication required');
    }

    const payload = verifyAdminToken(token, authConfig);
    if (!payload?.sub || typeof payload.sub !== 'string') {
      throw new UnauthorizedError('Invalid token payload');
    }

    const admin = await prismaClient.adminUser.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
        passwordHash: true,
      },
    });

    if (!admin || !admin.isActive) {
      throw new UnauthorizedError('Admin account is inactive or no longer exists');
    }

    const mustChangePassword =
      Boolean(admin.mustChangePassword) || (await isUsingDefaultPasswordHash(admin.passwordHash));

    req.authMethod = authMethod;
    req.sessionExpiresAt = payload.exp ? new Date(payload.exp * 1000).toISOString() : null;
    req.admin = {
      id: admin.id,
      email: admin.email,
      name: admin.name,
      role: admin.role,
      effectiveRole: normalizeEffectiveRole(admin.role),
      mustChangePassword,
    };

    next();
  });
}

/**
 * Double-submit cookie CSRF guard enforced on all state-changing requests authenticated via cookie.
 */
export function verifyCsrfForCookieAuth(req, _res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  if (req.authMethod !== 'cookie') {
    return next();
  }

  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[ADMIN_CSRF_COOKIE];
  const headerToken = req.headers['x-csrf-token'];

  if (
    !cookieToken ||
    typeof headerToken !== 'string' ||
    !safeEqualStrings(cookieToken, headerToken.trim())
  ) {
    return next(new ForbiddenError('Invalid or missing CSRF token'));
  }

  return next();
}

/**
 * Enforces mandatory password rotation before accessing operational admin endpoints
 * whenever the account is still using the default seed password.
 */
export function requirePasswordRotated(req, _res, next) {
  if (req.admin?.mustChangePassword) {
    return next(
      new AppError(
        'You must change the default admin password before accessing the dashboard.',
        { statusCode: 403, code: 'PASSWORD_CHANGE_REQUIRED' },
      ),
    );
  }
  return next();
}

export function requireRole(...allowedRoles) {
  return function roleGuard(req, _res, next) {
    if (!req.admin) {
      return next(new ForbiddenError('Insufficient permissions for this action'));
    }
    const matchesRaw = allowedRoles.includes(req.admin.role);
    const matchesEffective = allowedRoles.includes(req.admin.effectiveRole);
    if (!matchesRaw && !matchesEffective) {
      return next(new ForbiddenError('Insufficient permissions for this action'));
    }
    return next();
  };
}

export const requireOwner = requireRole(...OWNER_ROLES);
