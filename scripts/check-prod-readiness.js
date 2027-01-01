import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function looksPlaceholder(val) {
  if (!val || typeof val !== 'string') return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  return /^(change_me|your_|example|test_secret|billing_dev_password|ChangeMe123!)/i.test(trimmed);
}

/**
 * Secret-free production pre-flight audit.
 * Evaluates environment variables and build artifacts without ever exposing secret values.
 */
export function evaluateProductionReadiness(
  env = process.env,
  { adminDistExists = fs.existsSync(path.join(PROJECT_ROOT, 'admin/dist/index.html')) } = {},
) {
  const blockers = [];
  const warnings = [];
  const passed = [];

  function pass(key, note) {
    passed.push({ key, note });
  }
  function block(key, message) {
    blockers.push({ key, message });
  }
  function warn(key, message) {
    warnings.push({ key, message });
  }

  // 1. Runtime & Proxy posture
  if (env.NODE_ENV === 'production') {
    pass('NODE_ENV', 'Set to production');
  } else {
    block('NODE_ENV', `Currently "${env.NODE_ENV || 'unset'}"; must be "production" on VPS`);
  }

  const trustProxy = Number(env.TRUST_PROXY ?? 0);
  if (Number.isInteger(trustProxy) && trustProxy >= 1) {
    pass('TRUST_PROXY', `Set to ${trustProxy} (ready behind Nginx reverse proxy)`);
  } else {
    block(
      'TRUST_PROXY',
      'Must be >= 1 in production (set TRUST_PROXY=1 behind Nginx so req.ip, rate limiters, and Secure cookies work)',
    );
  }

  const corsOrigin = (env.CORS_ORIGIN || '').trim();
  if (!corsOrigin || corsOrigin === '*') {
    block('CORS_ORIGIN', 'Must be explicit HTTPS domain(s) in production (cannot be "*")');
  } else if (/localhost|127\.0\.0\.1/i.test(corsOrigin)) {
    warn('CORS_ORIGIN', 'Contains localhost/127.0.0.1; replace with your production HTTPS domain');
  } else {
    pass('CORS_ORIGIN', `Restricted to ${corsOrigin}`);
  }

  // 2. Admin production bundle
  if (adminDistExists) {
    pass('admin/dist', 'Production Admin UI bundle built (npm run build)');
  } else {
    block('admin/dist', 'Missing admin/dist/index.html — run "npm run build" before starting');
  }

  // 3. Database & Redis URLs
  const dbUrl = (env.DATABASE_URL || '').trim();
  if (!dbUrl) {
    block('DATABASE_URL', 'Missing PostgreSQL connection string');
  } else if (/billing_dev_password/i.test(dbUrl)) {
    block('DATABASE_URL', 'Still using default dev password; rotate PostgreSQL credentials');
  } else {
    pass('DATABASE_URL', 'Configured (non-default credentials)');
  }

  const redisUrl = (env.REDIS_URL || '').trim();
  if (!redisUrl) {
    block('REDIS_URL', 'Missing Redis connection string (require Redis >= 6.2 with noeviction)');
  } else {
    pass('REDIS_URL', 'Configured');
  }

  // 4. Core application secrets (never printed!)
  const jwt = (env.JWT_SECRET || '').trim();
  if (jwt.length < 32 || looksPlaceholder(jwt)) {
    block('JWT_SECRET', 'Must be a freshly generated random secret (>= 32 chars; run npm run secrets:generate)');
  } else {
    pass('JWT_SECRET', `Set (${jwt.length} chars)`);
  }

  const encKey = (env.ENCRYPTION_KEY || '').trim();
  if (encKey.length < 32 || looksPlaceholder(encKey)) {
    block('ENCRYPTION_KEY', 'Must be a freshly generated 64-hex AES-256 key (run npm run secrets:generate)');
  } else {
    pass('ENCRYPTION_KEY', `Set (${encKey.length} chars)`);
  }

  const voucherPepper = (env.VOUCHER_PEPPER || '').trim();
  if (voucherPepper.length < 32 || looksPlaceholder(voucherPepper)) {
    block('VOUCHER_PEPPER', 'Must be a freshly generated 64-hex HMAC pepper (run npm run secrets:generate)');
  } else {
    pass('VOUCHER_PEPPER', `Set (${voucherPepper.length} chars)`);
  }

  const cbSecret = (env.MPESA_CALLBACK_SECRET || '').trim();
  if (cbSecret.length < 24 || looksPlaceholder(cbSecret)) {
    block('MPESA_CALLBACK_SECRET', 'Must be a freshly generated random token (>= 24 chars)');
  } else {
    pass('MPESA_CALLBACK_SECRET', `Set (${cbSecret.length} chars)`);
  }

  if (env.SEED_ADMIN_PASSWORD && env.SEED_ADMIN_PASSWORD.trim() === 'ChangeMe123!') {
    block('SEED_ADMIN_PASSWORD', 'Still set to default ChangeMe123!; rotate admin password and remove from .env');
  } else if (env.SEED_ADMIN_PASSWORD) {
    warn('SEED_ADMIN_PASSWORD', 'Present in .env; remove after initial seeding & password rotation');
  } else {
    pass('SEED_ADMIN_PASSWORD', 'Not left in production .env');
  }

  // 5. M-Pesa Daraja production readiness
  if (env.MPESA_ENV === 'production') {
    pass('MPESA_ENV', 'Set to production (https://api.safaricom.co.ke)');
  } else {
    warn('MPESA_ENV', `Currently "${env.MPESA_ENV || 'sandbox'}"; switch to "production" for live payments`);
  }

  for (const key of ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_PASSKEY']) {
    const val = (env[key] || '').trim();
    if (!val || looksPlaceholder(val)) {
      block(key, `Missing or placeholder value for ${key}`);
    } else {
      pass(key, `Set (${val.length} chars)`);
    }
  }

  const shortcode = (env.MPESA_SHORTCODE || '').trim();
  if (!shortcode) {
    block('MPESA_SHORTCODE', 'Missing Business ShortCode (PayBill or Till)');
  } else if (env.MPESA_ENV === 'production' && shortcode === '174379') {
    block('MPESA_SHORTCODE', 'Still set to sandbox shortcode 174379 while MPESA_ENV=production');
  } else {
    pass('MPESA_SHORTCODE', `Set (${shortcode})`);
  }

  const cbBase = (env.MPESA_CALLBACK_BASE_URL || env.MPESA_CALLBACK_URL || '').trim();
  if (!cbBase || looksPlaceholder(cbBase)) {
    block('MPESA_CALLBACK_BASE_URL', 'Missing public HTTPS domain for Daraja callbacks');
  } else if (!/^https:\/\//i.test(cbBase)) {
    block('MPESA_CALLBACK_BASE_URL', 'Must use HTTPS in production');
  } else if (/ngrok|localhost|127\.0\.0\.1/i.test(cbBase)) {
    block('MPESA_CALLBACK_BASE_URL', 'Must point to your permanent production HTTPS domain (not ngrok/localhost)');
  } else {
    pass('MPESA_CALLBACK_BASE_URL', `Configured (${cbBase})`);
  }

  // 6. Router & SMS readiness
  const routerDriver = (env.ROUTER_DRIVER || 'mock').trim();
  if (routerDriver === 'mikrotik') {
    if (!env.MIKROTIK_HOST || !env.MIKROTIK_USER || looksPlaceholder(env.MIKROTIK_PASSWORD)) {
      block('MIKROTIK_*', 'MIKROTIK_HOST, MIKROTIK_USER, and non-placeholder MIKROTIK_PASSWORD are required');
    } else {
      pass('ROUTER_DRIVER', `mikrotik (${env.MIKROTIK_HOST}:${env.MIKROTIK_PORT || 8728})`);
    }
    if (env.MIKROTIK_TLS !== 'true') {
      warn('MIKROTIK_TLS', 'Plain API (8728) active; enable MIKROTIK_TLS=true (API-SSL 8729) over WireGuard');
    } else {
      pass('MIKROTIK_TLS', 'API-SSL (TLS) enabled');
    }
  } else if (routerDriver === 'radius') {
    const nasIp = (env.RADIUS_DEFAULT_NAS_IP || '').trim();
    const radSecret = (env.RADIUS_DEFAULT_SECRET || '').trim();
    const coaPort = Number(env.RADIUS_COA_PORT || 3799);

    if (!nasIp || !net.isIP(nasIp)) {
      block(
        'RADIUS_DEFAULT_NAS_IP',
        'Valid IPv4/IPv6 RADIUS_DEFAULT_NAS_IP (e.g. WireGuard NAS IP 10.10.0.2) is required when ROUTER_DRIVER=radius',
      );
    } else {
      pass('RADIUS_DEFAULT_NAS_IP', `Configured (${nasIp})`);
    }

    if (!radSecret || looksPlaceholder(radSecret) || radSecret.length < 16) {
      block(
        'RADIUS_DEFAULT_SECRET',
        'Non-placeholder RADIUS_DEFAULT_SECRET (>= 16 chars) is required when ROUTER_DRIVER=radius',
      );
    } else {
      pass('RADIUS_DEFAULT_SECRET', `Set (${radSecret.length} chars)`);
    }

    if (!Number.isInteger(coaPort) || coaPort < 1 || coaPort > 65535) {
      block('RADIUS_COA_PORT', 'RADIUS_COA_PORT must be a valid UDP port (1-65535, default 3799)');
    } else {
      pass('ROUTER_DRIVER', `radius (FreeRADIUS SQL + RFC 5176 CoA/PoD UDP ${coaPort})`);
    }
  } else {
    block(
      'ROUTER_DRIVER',
      `Cannot use "${routerDriver}" in production; set ROUTER_DRIVER=mikrotik or ROUTER_DRIVER=radius`,
    );
  }

  if ((env.SMS_PROVIDER || 'log') === 'log') {
    warn('SMS_PROVIDER', 'Currently "log" (no real SMS sent in production); configure "africastalking" or "webhook"');
  } else {
    pass('SMS_PROVIDER', `Configured (${env.SMS_PROVIDER})`);
  }

  return {
    ready: blockers.length === 0,
    blockers,
    warnings,
    passed,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });
  const report = evaluateProductionReadiness(process.env);

  console.log('\n=== Production Pre-Flight Checklist (Secret-Free) ===');
  for (const item of report.passed) {
    console.log(`  [PASS]  ${item.key}: ${item.note}`);
  }
  for (const item of report.warnings) {
    console.log(`  [WARN]  ${item.key}: ${item.message}`);
  }
  for (const item of report.blockers) {
    console.log(`  [BLOCK] ${item.key}: ${item.message}`);
  }

  console.log(
    `\nSummary: ${report.passed.length} passed, ${report.warnings.length} warning(s), ${report.blockers.length} blocker(s).`,
  );
  if (!report.ready) {
    console.log('Status: NOT READY FOR PRODUCTION GO-LIVE — resolve all [BLOCK] items above.');
    process.exit(1);
  }
  console.log('Status: READY FOR PRODUCTION (review any [WARN] items before go-live).');
}
