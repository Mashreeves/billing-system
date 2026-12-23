import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

/**
 * Generates fresh high-entropy cryptographic secrets for production deployment
 * or periodic rotation. Never writes to git or logs existing secrets.
 */
export function generateSecrets() {
  return {
    JWT_SECRET: crypto.randomBytes(48).toString('hex'),
    MPESA_CALLBACK_SECRET: crypto.randomBytes(32).toString('hex'),
    ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    VOUCHER_PEPPER: crypto.randomBytes(32).toString('hex'),
    SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const secrets = generateSecrets();
  console.log('# Fresh Production Secrets (copy into your VPS .env — NEVER commit .env)');
  for (const [key, val] of Object.entries(secrets)) {
    console.log(`${key}=${val}`);
  }
  console.log('');
  console.log('# Reminder: Also rotate SEED_ADMIN_PASSWORD via /admin/change-password on first login,');
  console.log('# then remove SEED_ADMIN_PASSWORD from production .env.');
}
