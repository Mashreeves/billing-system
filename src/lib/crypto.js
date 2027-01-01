import crypto from 'node:crypto';
import { config } from '../config/index.js';

const ENCRYPTION_PREFIX = 'enc:v1:';
const IV_LENGTH_BYTES = 12;

/**
 * Derive a deterministic 32-byte AES-256 key from ENCRYPTION_KEY (64-char hex or arbitrary string).
 * In production, a dedicated ENCRYPTION_KEY is strictly required (never falls back to JWT_SECRET).
 * In non-production environments (development/test), falls back to JWT_SECRET when ENCRYPTION_KEY is unset.
 */
function deriveKeyBuffer(keyMaterial = config.security?.encryptionKey) {
  const isProd = process.env.NODE_ENV === 'production' || config.isProd;
  const fallback = isProd ? '' : config.auth?.jwtSecret || '';
  const raw = (keyMaterial || fallback).trim();
  if (!raw) {
    throw new Error(
      'ENCRYPTION_KEY is not configured. Set a dedicated ENCRYPTION_KEY (min 32 chars / 64-char hex) in .env to encrypt router credentials.',
    );
  }
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

export function isEncryptedSecret(value) {
  return typeof value === 'string' && value.startsWith(ENCRYPTION_PREFIX);
}

/**
 * Encrypt a sensitive credential (e.g. Router.password) using AES-256-GCM.
 * Returns null/empty unchanged. Never logs plaintext or ciphertext.
 */
export function encryptSecret(plaintext, keyMaterial) {
  if (plaintext === null || plaintext === undefined || plaintext === '') {
    return null;
  }
  const str = String(plaintext);
  if (isEncryptedSecret(str)) {
    return str;
  }
  const key = deriveKeyBuffer(keyMaterial);
  const iv = crypto.randomBytes(IV_LENGTH_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTION_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt an AES-256-GCM encrypted credential.
 * Gracefully returns legacy unencrypted values unchanged so pre-Stage-C rows keep working.
 */
export function decryptSecret(stored, keyMaterial) {
  if (stored === null || stored === undefined || stored === '') {
    return '';
  }
  const str = String(stored);
  if (!isEncryptedSecret(str)) {
    return str;
  }
  const payload = str.slice(ENCRYPTION_PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted credential payload');
  }

  const [ivHex, tagHex, dataHex] = parts;
  const key = deriveKeyBuffer(keyMaterial);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
