import crypto from 'node:crypto';
import { config } from '../config/index.js';
import { decryptSecret, encryptSecret } from './crypto.js';

/**
 * Unambiguous uppercase alphanumeric alphabet with ZERO 0, O, 1, I, L, or U.
 * (All 36 ASCII uppercase alphanumeric chars minus the 6 forbidden chars = 30 chars;
 * 30^12 = 5.31 × 10^17 combinations ≈ 58.9 bits of cryptographic randomness.)
 */
export const VOUCHER_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
export const VOUCHER_CODE_LENGTH = 12;
export const VOUCHER_GROUP_SIZE = 4;

// Matches formatted 12-char voucher codes (XXXX-XXXX-XXXX) for log/error redaction.
const FORMATTED_CODE_RE = /\b[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}\b/gi;

/**
 * Normalize user-supplied voucher input: strip whitespace and hyphens, uppercase.
 */
export function normalizeVoucherCode(input) {
  if (typeof input !== 'string') return '';
  return input.trim().replace(/[\s-]+/g, '').toUpperCase();
}

/**
 * Format a 12-character normalized code into groups of 4: K7M2-9QXD-4TRH.
 */
export function formatVoucherCode(rawCode) {
  const normalized = normalizeVoucherCode(rawCode);
  if (normalized.length !== VOUCHER_CODE_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}`;
}

/**
 * Cryptographically generate an unpredictable 12-char voucher code (XXXX-XXXX-XXXX)
 * using Node's crypto.randomInt (rejection-sampled, zero modulo bias).
 * Incorporates ZERO user, device, time, package, or sequence inputs.
 */
export function generateSecureVoucherCode() {
  const chars = new Array(VOUCHER_CODE_LENGTH);
  const alphabetLen = VOUCHER_ALPHABET.length;
  for (let i = 0; i < VOUCHER_CODE_LENGTH; i += 1) {
    chars[i] = VOUCHER_ALPHABET[crypto.randomInt(0, alphabetLen)];
  }
  const raw = chars.join('');
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

/**
 * Extract the last 4 normalized characters for safe masked display in admin tables.
 */
export function extractVoucherLast4(rawCode) {
  const normalized = normalizeVoucherCode(rawCode);
  return normalized.length >= 4 ? normalized.slice(-4) : normalized;
}

/**
 * Render masked display format (e.g. "••••-••••-4TRH"). Never reveals full code.
 */
export function maskVoucherLast4(last4) {
  const clean = normalizeVoucherCode(last4 || '').slice(-4);
  return clean ? `••••-••••-${clean}` : '••••-••••-••••';
}

function resolvePepper(pepperOverride) {
  const pepper =
    pepperOverride !== undefined && pepperOverride !== null
      ? String(pepperOverride)
      : config.vouchers?.pepper || '';
  if (!pepper) {
    throw new Error('VOUCHER_PEPPER is required to hash voucher codes');
  }
  return pepper;
}

/**
 * Compute HMAC-SHA256 digest of a normalized voucher code keyed with VOUCHER_PEPPER.
 * Plaintext voucher codes are NEVER stored in PostgreSQL or written to logs.
 */
export function hashVoucherCode(rawCode, pepperOverride = null) {
  const normalized = normalizeVoucherCode(rawCode);
  const pepper = resolvePepper(pepperOverride);
  return crypto.createHmac('sha256', pepper).update(normalized, 'utf8').digest('hex');
}

/**
 * Compute lookup hashes for redemption, supporting zero-downtime VOUCHER_PEPPER rotation
 * via VOUCHER_PEPPER_PREVIOUS. Lookup is always hash-indexed (no plaintext comparison).
 */
export function computeVoucherLookupHashes(
  rawCode,
  { pepper = config.vouchers?.pepper, previousPepper = config.vouchers?.previousPepper } = {},
) {
  const hashes = [hashVoucherCode(rawCode, pepper)];
  if (previousPepper && previousPepper !== pepper) {
    hashes.push(hashVoucherCode(rawCode, previousPepper));
  }
  return hashes;
}

/**
 * Redact plaintext voucher codes from logs, error messages, and stored SMS records.
 */
export function redactVoucherCodes(text, explicitCode = null) {
  let out = String(text ?? '');
  if (explicitCode) {
    const formatted = formatVoucherCode(explicitCode);
    const normalized = normalizeVoucherCode(explicitCode);
    const masked = maskVoucherLast4(extractVoucherLast4(explicitCode));
    if (formatted) out = out.split(formatted).join(masked);
    if (normalized && normalized !== formatted) out = out.split(normalized).join(masked);
    const rawTrimmed = String(explicitCode).trim();
    if (rawTrimmed && rawTrimmed !== formatted && rawTrimmed !== normalized) {
      out = out.split(rawTrimmed).join(masked);
    }
  }
  return out.replace(FORMATTED_CODE_RE, '[REDACTED_CODE]');
}

/**
 * Pad response latency to a consistent minimum duration so invalid/expired/used
 * lookups cannot be distinguished by response timing.
 */
export async function enforceMinResponseTime(startedAtMs, minMs = config.vouchers?.minResponseMs ?? 0) {
  if (!minMs || minMs <= 0) return;
  const elapsed = Date.now() - startedAtMs;
  const remaining = minMs - elapsed;
  if (remaining > 0) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, remaining);
      t.unref?.();
    });
  }
}

/**
 * Encrypt/decrypt ephemeral one-time reveal payloads stored briefly in Redis
 * (consumed via atomic GETDEL so the plain code is never returned a second time).
 */
export function encryptEphemeralCode(plainCode, secretOverride = null) {
  const key = secretOverride || config.security?.encryptionKey || config.vouchers?.pepper;
  return encryptSecret(plainCode, key);
}

export function decryptEphemeralCode(ciphertext, secretOverride = null) {
  const key = secretOverride || config.security?.encryptionKey || config.vouchers?.pepper;
  return decryptSecret(ciphertext, key);
}
