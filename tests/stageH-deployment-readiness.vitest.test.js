import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluateProductionReadiness } from '../scripts/check-prod-readiness.js';
import { generateSecrets } from '../scripts/generate-secrets.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

describe('Stage H: Production Deployment Artifacts, Secrets Rotation & Pre-Flight Checker', () => {
  it('generates distinct high-entropy hex secrets for production rotation', () => {
    const first = generateSecrets();
    const second = generateSecrets();

    expect(first.JWT_SECRET).toMatch(/^[0-9a-f]{96}$/);
    expect(first.MPESA_CALLBACK_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(first.ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(first.VOUCHER_PEPPER).toMatch(/^[0-9a-f]{64}$/);
    expect(first.SESSION_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(first.JWT_SECRET).not.toBe(second.JWT_SECRET);
    expect(first.ENCRYPTION_KEY).not.toBe(second.ENCRYPTION_KEY);
    expect(first.MPESA_CALLBACK_SECRET).not.toBe(second.MPESA_CALLBACK_SECRET);
  });

  it('flags all production blockers when given a dev/placeholder environment', () => {
    const report = evaluateProductionReadiness(
      {
        NODE_ENV: 'development',
        CORS_ORIGIN: '*',
        TRUST_PROXY: '0',
        DATABASE_URL: 'postgresql://billing:billing_dev_password@localhost:5432/wifi_billing',
        REDIS_URL: 'redis://localhost:6379',
        JWT_SECRET: 'change_me_short',
        ENCRYPTION_KEY: 'change_me_key',
        VOUCHER_PEPPER: 'change_me_pepper',
        MPESA_CALLBACK_SECRET: 'short',
        SEED_ADMIN_PASSWORD: 'ChangeMe123!',
        MPESA_ENV: 'production',
        MPESA_CONSUMER_KEY: 'change_me_daraja_consumer_key',
        MPESA_CONSUMER_SECRET: '',
        MPESA_PASSKEY: '',
        MPESA_SHORTCODE: '174379',
        MPESA_CALLBACK_BASE_URL: 'https://demo.ngrok-free.app',
        ROUTER_DRIVER: 'mock',
        SMS_PROVIDER: 'log',
      },
      { adminDistExists: false },
    );

    expect(report.ready).toBe(false);
    const blockerKeys = report.blockers.map((b) => b.key);
    expect(blockerKeys).toContain('NODE_ENV');
    expect(blockerKeys).toContain('CORS_ORIGIN');
    expect(blockerKeys).toContain('admin/dist');
    expect(blockerKeys).toContain('DATABASE_URL');
    expect(blockerKeys).toContain('JWT_SECRET');
    expect(blockerKeys).toContain('ENCRYPTION_KEY');
    expect(blockerKeys).toContain('VOUCHER_PEPPER');
    expect(blockerKeys).toContain('MPESA_CALLBACK_SECRET');
    expect(blockerKeys).toContain('SEED_ADMIN_PASSWORD');
    expect(blockerKeys).toContain('MPESA_SHORTCODE');
    expect(blockerKeys).toContain('MPESA_CALLBACK_BASE_URL');

    const warningKeys = report.warnings.map((w) => w.key);
    expect(warningKeys).toContain('TRUST_PROXY');
    expect(warningKeys).toContain('ROUTER_DRIVER');
    expect(warningKeys).toContain('SMS_PROVIDER');
  });

  it('reports ready=true with zero blockers and zero warnings on a complete production config', () => {
    const secrets = generateSecrets();
    const report = evaluateProductionReadiness(
      {
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://wifi.isp.co.ke',
        TRUST_PROXY: '1',
        DATABASE_URL: 'postgresql://billing:StrongUniquePgPass99@127.0.0.1:5432/wifi_billing',
        REDIS_URL: 'redis://:StrongRedisPass99@127.0.0.1:6379',
        JWT_SECRET: secrets.JWT_SECRET,
        ENCRYPTION_KEY: secrets.ENCRYPTION_KEY,
        VOUCHER_PEPPER: secrets.VOUCHER_PEPPER,
        MPESA_CALLBACK_SECRET: secrets.MPESA_CALLBACK_SECRET,
        MPESA_ENV: 'production',
        MPESA_CONSUMER_KEY: 'live_consumer_key_1234567890',
        MPESA_CONSUMER_SECRET: 'live_consumer_secret_1234567890',
        MPESA_PASSKEY: 'live_passkey_1234567890abcdef',
        MPESA_SHORTCODE: '4123456',
        MPESA_CALLBACK_BASE_URL: 'https://wifi.isp.co.ke',
        ROUTER_DRIVER: 'mikrotik',
        MIKROTIK_HOST: '10.10.0.2',
        MIKROTIK_PORT: '8729',
        MIKROTIK_USER: 'billing-api',
        MIKROTIK_PASSWORD: 'StrongRouterApiPassword!',
        MIKROTIK_TLS: 'true',
        SMS_PROVIDER: 'africastalking',
      },
      { adminDistExists: true },
    );

    expect(report.ready).toBe(true);
    expect(report.blockers).toHaveLength(0);
    expect(report.warnings).toHaveLength(0);
  });

  it('ships complete Ubuntu VPS deployment templates and go-live documentation', () => {
    const requiredFiles = [
      'deploy/nginx-wifi-billing.conf',
      'deploy/ecosystem.config.cjs',
      'deploy/Dockerfile',
      'deploy/docker-compose.prod.yml',
      'deploy/logrotate-wifi-billing',
      'deploy/wireguard-wg0.conf.example',
      'deploy/healthcheck-alert.sh',
      '.dockerignore',
      'docs/production-deployment-and-golive.md',
    ];

    for (const relPath of requiredFiles) {
      const fullPath = path.join(PROJECT_ROOT, relPath);
      expect(fs.existsSync(fullPath), `Expected ${relPath} to exist`).toBe(true);
      const content = fs.readFileSync(fullPath, 'utf8');
      expect(content.length).toBeGreaterThan(80);
    }

    const nginx = fs.readFileSync(path.join(PROJECT_ROOT, 'deploy/nginx-wifi-billing.conf'), 'utf8');
    expect(nginx).toContain('ssl_protocols');
    expect(nginx).toContain('location /socket.io/');
    expect(nginx).toContain('proxy_set_header Upgrade $http_upgrade');

    const compose = fs.readFileSync(path.join(PROJECT_ROOT, 'deploy/docker-compose.prod.yml'), 'utf8');
    expect(compose).toContain('redis:7-alpine');
    expect(compose).toContain('noeviction');
    expect(compose).toContain('127.0.0.1:3000:3000');

    const guide = fs.readFileSync(
      path.join(PROJECT_ROOT, 'docs/production-deployment-and-golive.md'),
      'utf8',
    );
    expect(guide).toContain('WireGuard');
    expect(guide).toContain('Let\'s Encrypt');
    expect(guide).toContain('Secrets Rotation');
    expect(guide).toContain('Daily Revenue Reconciliation');
  });
});
