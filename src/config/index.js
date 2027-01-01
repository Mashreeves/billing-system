import fs from 'node:fs';
import net from 'node:net';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional(),
);

const optionalCallbackSecret = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(16, 'MPESA_CALLBACK_SECRET must be at least 16 characters long').optional(),
);

const optionalJwtSecret = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().min(32, 'JWT_SECRET must be at least 32 characters long').optional(),
);

const optionalEncryptionKey = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().min(32, 'ENCRYPTION_KEY must be at least 32 characters long').optional(),
);

const optionalVoucherPepper = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().min(32, 'VOUCHER_PEPPER must be at least 32 characters long').optional(),
);

const optionalUrlString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().url().optional(),
);

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    HOST: z.string().min(1).default('0.0.0.0'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .optional(),
    CORS_ORIGIN: z.string().min(1).default('http://localhost:5173'),
    TRUST_PROXY: z.coerce.number().int().min(0).optional(),
    ENABLE_WORKERS: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),

    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(60),
    CATALOG_READ_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    CATALOG_READ_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(600),
    PACKAGES_CACHE_TTL_MS: z.coerce.number().int().min(0).max(300_000).default(20_000),
    HEALTH_CACHE_TTL_MS: z.coerce.number().int().min(0).max(30_000).default(2_500),
    PAYMENT_IP_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    PAYMENT_IP_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(20),
    PAYMENT_PHONE_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    PAYMENT_PHONE_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(5),
    AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900_000),
    AUTH_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(10),
    VOUCHER_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900_000),
    VOUCHER_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(5),
    RECOVERY_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(300_000),
    RECOVERY_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(10),
    DEVICE_SWITCH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900_000),
    DEVICE_SWITCH_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(5),
    CALLBACK_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    CALLBACK_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(120),

    // Voucher security (HMAC-SHA256 pepper, rotation support, escalating Redis lockouts)
    VOUCHER_PEPPER: optionalVoucherPepper,
    VOUCHER_PEPPER_PREVIOUS: optionalVoucherPepper,
    VOUCHER_LOCKOUT_MAX_FAILURES: z.coerce.number().int().min(1).max(50).default(5),
    VOUCHER_LOCKOUT_WINDOW_SECONDS: z.coerce.number().int().min(30).max(86_400).default(600),
    VOUCHER_LOCKOUT_BASE_SECONDS: z.coerce.number().int().min(10).max(86_400).default(900),
    VOUCHER_LOCKOUT_MAX_SECONDS: z.coerce.number().int().min(60).max(604_800).default(86_400),
    VOUCHER_MIN_RESPONSE_MS: z.coerce.number().int().min(0).max(2_000).default(120),
    VOUCHER_REVEAL_TTL_SECONDS: z.coerce.number().int().min(60).max(3_600).default(600),
    EXPIRY_GRACE_SECONDS: z.coerce.number().int().min(0).max(3_600).default(0),

    // Single-device binding & SMS-verified switch-device policy (R1 / R2)
    DEVICE_SWITCH_MAX_PER_SESSION: z.coerce.number().int().min(0).max(10).default(1),
    DEVICE_SWITCH_COOLDOWN_SECONDS: z.coerce.number().int().min(0).max(86400).default(300),
    DEVICE_SWITCH_OTP_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
    DEVICE_SWITCH_OTP_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),

    // SMS provider interface (used by device-switch OTPs, tether alerts, expiry reminders)
    SMS_PROVIDER: z.enum(['log', 'africastalking', 'webhook']).default('log'),
    SMS_SENDER_ID: optionalNonEmptyString,
    AFRICASTALKING_USERNAME: optionalNonEmptyString,
    AFRICASTALKING_API_KEY: optionalNonEmptyString,
    AFRICASTALKING_SANDBOX: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    SMS_WEBHOOK_URL: optionalUrlString,
    SMS_WEBHOOK_TOKEN: optionalNonEmptyString,
    SMS_HTTP_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
    SMS_DEFAULT_LANGUAGE: z.enum(['EN', 'SW']).default('EN'),
    EXPIRY_REMINDER_INTERVAL_MS: z.coerce.number().int().min(10_000).max(600_000).default(60_000),
    EXPIRY_REMINDER_MINUTES: z.coerce.number().int().min(1).max(60).default(10),

    // Captive portal operator branding (configurable per deployment, never hard-coded)
    PORTAL_BRAND_NAME: z.string().trim().min(1).max(80).default('WiFi Hotspot'),
    PORTAL_LOGO_PATH: z
      .string()
      .trim()
      .regex(/^\/[A-Za-z0-9/_.-]+$/, 'PORTAL_LOGO_PATH must be a safe local path starting with /')
      .default('/portal/logo.svg'),
    PORTAL_ACCENT_COLOR: z
      .string()
      .trim()
      .regex(/^#[0-9A-Fa-f]{6}$/, 'PORTAL_ACCENT_COLOR must be a 6-digit hex color like #2563eb')
      .default('#2563eb'),
    PORTAL_SUPPORT_PHONE: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z.string().trim().max(40).optional(),
    ),
    PORTAL_PUBLIC_URL: optionalUrlString,
    PORTAL_TERMS_VERSION: z.string().trim().min(1).max(32).default('2026-01'),
    PORTAL_TERMS_TEXT: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .optional(),
    PORTAL_TERMS_TEXT_EN: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .default(
        'WiFi access is prepaid via M-Pesa or voucher and is non-refundable once activated. Each payment covers one device unless a multi-device plan is selected. Hotspot sharing or reselling is not permitted and may temporarily suspend access. Session time runs continuously from activation.',
      ),

    // M-Pesa Daraja configuration (sandbox first, live-ready via MPESA_ENV=production)
    MPESA_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
    MPESA_CONSUMER_KEY: optionalNonEmptyString,
    MPESA_CONSUMER_SECRET: optionalNonEmptyString,
    MPESA_TRANSACTION_TYPE: z
      .enum(['CustomerPayBillOnline', 'CustomerBuyGoodsOnline'])
      .default('CustomerPayBillOnline'),
    MPESA_SHORTCODE: z.string().trim().min(1).default('174379'),  
    MPESA_PARTY_B: optionalNonEmptyString,
    MPESA_PASSKEY: optionalNonEmptyString,
    MPESA_CALLBACK_BASE_URL: optionalUrlString,
    // Backwards-compatible fallback if an older .env defines MPESA_CALLBACK_URL directly
    MPESA_CALLBACK_URL: optionalUrlString,
    MPESA_CALLBACK_SECRET: optionalCallbackSecret,
    MPESA_CALLBACK_ALLOWED_IPS: z.string().optional().default(''),
    MPESA_HTTP_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
    STK_RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
    STK_PENDING_STALE_MS: z.coerce.number().int().positive().default(120_000),
    STK_PENDING_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),

    // Router integration ("mock" for dev, "mikrotik" for RouterOS API, "radius" for FreeRADIUS + RFC 5176 CoA/PoD)
    ROUTER_DRIVER: z.enum(['mock', 'mikrotik', 'radius']).default('mock'),
    RADIUS_DEFAULT_NAS_IP: optionalNonEmptyString,
    RADIUS_DEFAULT_SECRET: optionalNonEmptyString,
    RADIUS_COA_PORT: z.coerce.number().int().min(1).max(65535).default(3799),
    RADIUS_COA_TIMEOUT_MS: z.coerce.number().int().min(200).max(30_000).default(4000),
    RADIUS_COA_RETRIES: z.coerce.number().int().min(0).max(4).default(2),
    RADIUS_INTERIM_INTERVAL_SECONDS: z.coerce.number().int().min(30).max(3600).default(180),
    MIKROTIK_HOST: optionalNonEmptyString,
    MIKROTIK_PORT: z.coerce.number().int().min(1).max(65535).default(8728),
    MIKROTIK_USER: optionalNonEmptyString,
    MIKROTIK_PASSWORD: optionalNonEmptyString,
    MIKROTIK_TLS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    MIKROTIK_TLS_REJECT_UNAUTHORIZED: z
      .enum(['true', 'false'])
      .optional()
      .transform((value) => (value === undefined ? undefined : value === 'true')),
    MIKROTIK_TLS_CA_PATH: optionalNonEmptyString,
    MIKROTIK_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(10),
    MIKROTIK_REUSE_CONNECTIONS: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    MIKROTIK_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
    MIKROTIK_RETRY_DELAY_MS: z.coerce.number().int().min(50).max(10_000).default(500),
    MIKROTIK_POOL_IDLE_MS: z.coerce.number().int().min(5_000).max(600_000).default(60_000),
    MIKROTIK_HOTSPOT_SERVER: z.string().trim().min(1).default('all'),
    MIKROTIK_DROP_TRACKED_CONNECTIONS: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(120_000),
    ROUTER_SYNC_INTERVAL_MS: z.coerce.number().int().min(5000).max(300_000).default(30_000),
    DASHBOARD_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).max(60).default(8),
    ONLINE_PRESENCE_WINDOW_SECONDS: z.coerce.number().int().min(15).max(600).default(90),

    // Hotspot (tethering) detection & automatic suspend/restore policy (Stage E)
    TETHER_POLICY: z.enum(['off', 'warn', 'suspend', 'block']).default('suspend'),
    TETHER_MONITOR_INTERVAL_MS: z.coerce.number().int().min(5000).max(300_000).default(15_000),
    TETHER_ADDRESS_LIST: z.string().trim().min(1).max(64).default('tether-suspect'),
    TETHER_TTL_VALUES: z.string().trim().default('63,127'),
    TETHER_SUSPEND_COOLDOWN_SECONDS: z.coerce.number().int().min(5).max(3600).default(45),
    TETHER_STRIKES_BEFORE_REVIEW: z.coerce.number().int().min(1).max(50).default(5),
    TETHER_COUNT_SUSPENDED_TIME: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    TETHER_NOTIFY_SMS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),

    // Admin JWT auth, encryption & httpOnly cookie session
    ENCRYPTION_KEY: optionalEncryptionKey,
    JWT_SECRET: optionalJwtSecret,
    JWT_EXPIRES_IN: z.string().trim().min(1).default('8h'),
    ADMIN_SESSION_TIMEOUT_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
    ADMIN_COOKIE_SECURE: z
      .enum(['true', 'false'])
      .optional()
      .transform((value) => (value === undefined ? undefined : value === 'true')),
  })
  .superRefine((env, ctx) => {
    // In production, refuse to start without complete M-Pesa, JWT, encryption key, and voucher pepper secrets.
    if (env.NODE_ENV === 'production') {
      const requiredInProd = [
        'MPESA_CONSUMER_KEY',
        'MPESA_CONSUMER_SECRET',
        'MPESA_PASSKEY',
        'MPESA_CALLBACK_SECRET',
        'JWT_SECRET',
        'ENCRYPTION_KEY',
        'VOUCHER_PEPPER',
      ];
      for (const key of requiredInProd) {
        if (!env[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required in production`,
          });
        }
      }
      if (!env.MPESA_CALLBACK_BASE_URL && !env.MPESA_CALLBACK_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['MPESA_CALLBACK_BASE_URL'],
          message: 'MPESA_CALLBACK_BASE_URL is required in production',
        });
      }
      if (env.CORS_ORIGIN.trim() === '*') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CORS_ORIGIN'],
          message: 'CORS_ORIGIN cannot be "*" in production when credentials are enabled',
        });
      }
      if (env.ROUTER_DRIVER === 'mock') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ROUTER_DRIVER'],
          message:
            'ROUTER_DRIVER cannot be "mock" in production; configure ROUTER_DRIVER=mikrotik or ROUTER_DRIVER=radius',
        });
      }
      if ((env.TRUST_PROXY ?? 0) < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TRUST_PROXY'],
          message:
            'TRUST_PROXY must be >= 1 in production (set TRUST_PROXY=1 behind Nginx so req.ip, rate limiters, and Secure cookies work)',
        });
      }
    }

    if (env.MPESA_ENV === 'production' && env.MPESA_SHORTCODE === '174379') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MPESA_SHORTCODE'],
        message:
          'MPESA_SHORTCODE cannot use the Daraja sandbox default (174379) when MPESA_ENV=production',
      });
    }

    if (env.NODE_ENV === 'development' && !env.VOUCHER_PEPPER) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['VOUCHER_PEPPER'],
        message: 'VOUCHER_PEPPER (>= 32 chars) must be set in .env (generate with npm run secrets:generate)',
      });
    }

    if (env.MIKROTIK_TLS_CA_PATH && !fs.existsSync(env.MIKROTIK_TLS_CA_PATH)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MIKROTIK_TLS_CA_PATH'],
        message: `MIKROTIK_TLS_CA_PATH file does not exist: ${env.MIKROTIK_TLS_CA_PATH}`,
      });
    }

    // Fail fast if real MikroTik driver is enabled without connection credentials.
    if (env.ROUTER_DRIVER === 'mikrotik') {
      const requiredForMikrotik = ['MIKROTIK_HOST', 'MIKROTIK_USER', 'MIKROTIK_PASSWORD'];
      for (const key of requiredForMikrotik) {
        if (!env[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when ROUTER_DRIVER=mikrotik`,
          });
        }
      }
    }

    // Fail fast if FreeRADIUS + RFC 5176 CoA/PoD driver is enabled without NAS/secret settings.
    if (env.ROUTER_DRIVER === 'radius') {
      if (!env.RADIUS_DEFAULT_NAS_IP) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['RADIUS_DEFAULT_NAS_IP'],
          message: 'RADIUS_DEFAULT_NAS_IP is required when ROUTER_DRIVER=radius (e.g. WireGuard NAS IP 10.10.0.2)',
        });
      } else if (!net.isIP(env.RADIUS_DEFAULT_NAS_IP)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['RADIUS_DEFAULT_NAS_IP'],
          message: 'RADIUS_DEFAULT_NAS_IP must be a valid IPv4 or IPv6 address',
        });
      }
      if (!env.RADIUS_DEFAULT_SECRET) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['RADIUS_DEFAULT_SECRET'],
          message: 'RADIUS_DEFAULT_SECRET is required when ROUTER_DRIVER=radius',
        });
      } else if (env.NODE_ENV === 'production' && env.RADIUS_DEFAULT_SECRET.length < 16) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['RADIUS_DEFAULT_SECRET'],
          message: 'RADIUS_DEFAULT_SECRET must be at least 16 characters long in production',
        });
      }
    }

    // Fail fast when a real SMS provider is selected without its credentials.
    if (env.SMS_PROVIDER === 'africastalking') {
      for (const key of ['AFRICASTALKING_USERNAME', 'AFRICASTALKING_API_KEY']) {
        if (!env[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when SMS_PROVIDER=africastalking`,
          });
        }
      }
    }
    if (env.SMS_PROVIDER === 'webhook' && !env.SMS_WEBHOOK_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SMS_WEBHOOK_URL'],
        message: 'SMS_WEBHOOK_URL is required when SMS_PROVIDER=webhook',
      });
    }
  });

/**
 * Parse and freeze environment configuration. Fails fast on boot if any
 * required variable is missing or malformed without printing secret values.
 */
export function loadConfig(rawEnv = process.env) {
  const result = envSchema.safeParse(rawEnv);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'ENV'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  const env = result.data;
  const defaultLogLevel =
    env.NODE_ENV === 'test' ? 'silent' : env.NODE_ENV === 'production' ? 'info' : 'debug';

  const corsOrigins =
    env.CORS_ORIGIN.trim() === '*'
      ? '*'
      : env.CORS_ORIGIN.split(',')
          .map((origin) => origin.trim())
          .filter(Boolean);

  const callbackAllowedIps = env.MPESA_CALLBACK_ALLOWED_IPS.split(',')
    .map((ip) => ip.trim())
    .filter(Boolean);

  const mpesaBaseUrl =
    env.MPESA_ENV === 'production'
      ? 'https://api.safaricom.co.ke'
      : 'https://sandbox.safaricom.co.ke';

  const callbackBaseUrl = env.MPESA_CALLBACK_BASE_URL
    ? env.MPESA_CALLBACK_BASE_URL.replace(/\/+$/, '')
    : '';

  const tetherTtlValues = env.TETHER_TTL_VALUES.split(',')
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((ttl) => Number.isInteger(ttl) && ttl >= 1 && ttl <= 255);

  const mikrotikTlsCa = env.MIKROTIK_TLS_CA_PATH
    ? fs.readFileSync(env.MIKROTIK_TLS_CA_PATH, 'utf8')
    : '';

  return Object.freeze({
    nodeEnv: env.NODE_ENV,
    isDev: env.NODE_ENV === 'development',
    isProd: env.NODE_ENV === 'production',
    isTest: env.NODE_ENV === 'test',
    port: env.PORT,
    host: env.HOST,
    logLevel: env.LOG_LEVEL ?? defaultLogLevel,
    corsOrigins,
    trustProxy: env.TRUST_PROXY ?? 0,
    enableWorkers: env.ENABLE_WORKERS,
    databaseUrl: env.DATABASE_URL,
    redisUrl: env.REDIS_URL,
    packagesCacheTtlMs: env.PACKAGES_CACHE_TTL_MS,
    healthCacheTtlMs: env.HEALTH_CACHE_TTL_MS,
    rateLimit: Object.freeze({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      maxRequests: env.RATE_LIMIT_MAX_REQUESTS,
      catalogReadWindowMs: env.CATALOG_READ_RATE_LIMIT_WINDOW_MS,
      catalogReadMaxRequests: env.CATALOG_READ_RATE_LIMIT_MAX_REQUESTS,
      paymentIpWindowMs: env.PAYMENT_IP_RATE_LIMIT_WINDOW_MS,
      paymentIpMaxRequests: env.PAYMENT_IP_RATE_LIMIT_MAX_REQUESTS,
      paymentPhoneWindowMs: env.PAYMENT_PHONE_RATE_LIMIT_WINDOW_MS,
      paymentPhoneMaxRequests: env.PAYMENT_PHONE_RATE_LIMIT_MAX_REQUESTS,
      authWindowMs: env.AUTH_RATE_LIMIT_WINDOW_MS,
      authMaxRequests: env.AUTH_RATE_LIMIT_MAX_REQUESTS,
      voucherWindowMs: env.VOUCHER_RATE_LIMIT_WINDOW_MS,
      voucherMaxRequests: env.VOUCHER_RATE_LIMIT_MAX_REQUESTS,
      recoveryWindowMs: env.RECOVERY_RATE_LIMIT_WINDOW_MS,
      recoveryMaxRequests: env.RECOVERY_RATE_LIMIT_MAX_REQUESTS,
      deviceSwitchWindowMs: env.DEVICE_SWITCH_RATE_LIMIT_WINDOW_MS,
      deviceSwitchMaxRequests: env.DEVICE_SWITCH_RATE_LIMIT_MAX_REQUESTS,
      callbackWindowMs: env.CALLBACK_RATE_LIMIT_WINDOW_MS,
      callbackMaxRequests: env.CALLBACK_RATE_LIMIT_MAX_REQUESTS,
    }),
    deviceSwitch: Object.freeze({
      maxPerSession: env.DEVICE_SWITCH_MAX_PER_SESSION,
      cooldownSeconds: env.DEVICE_SWITCH_COOLDOWN_SECONDS,
      otpTtlSeconds: env.DEVICE_SWITCH_OTP_TTL_SECONDS,
      otpMaxAttempts: env.DEVICE_SWITCH_OTP_MAX_ATTEMPTS,
    }),
    sms: Object.freeze({
      provider: env.SMS_PROVIDER,
      senderId: env.SMS_SENDER_ID ?? '',
      africasTalkingUsername: env.AFRICASTALKING_USERNAME ?? '',
      africasTalkingApiKey: env.AFRICASTALKING_API_KEY ?? '',
      africasTalkingSandbox: env.AFRICASTALKING_SANDBOX,
      webhookUrl: env.SMS_WEBHOOK_URL ?? '',
      webhookToken: env.SMS_WEBHOOK_TOKEN ?? '',
      httpTimeoutMs: env.SMS_HTTP_TIMEOUT_MS,
      defaultLanguage: env.SMS_DEFAULT_LANGUAGE,
      expiryReminderIntervalMs: env.EXPIRY_REMINDER_INTERVAL_MS,
      expiryReminderMinutes: env.EXPIRY_REMINDER_MINUTES,
    }),
    portal: Object.freeze({
      brandName: env.PORTAL_BRAND_NAME,
      logoPath: env.PORTAL_LOGO_PATH,
      accentColor: env.PORTAL_ACCENT_COLOR,
      supportPhone: env.PORTAL_SUPPORT_PHONE ?? '',
      publicUrl:
        (env.PORTAL_PUBLIC_URL ? env.PORTAL_PUBLIC_URL.replace(/\/+$/, '') : '') ||
        (callbackBaseUrl ? `${callbackBaseUrl}/portal` : `http://localhost:${env.PORT}/portal`),
      termsVersion: env.PORTAL_TERMS_VERSION,
      termsText: env.PORTAL_TERMS_TEXT || env.PORTAL_TERMS_TEXT_EN,
    }),
    mpesa: Object.freeze({
      env: env.MPESA_ENV,
      baseUrl: mpesaBaseUrl,
      consumerKey: env.MPESA_CONSUMER_KEY ?? '',
      consumerSecret: env.MPESA_CONSUMER_SECRET ?? '',
      transactionType: env.MPESA_TRANSACTION_TYPE,
      shortcode: env.MPESA_SHORTCODE,
      partyB: env.MPESA_PARTY_B ?? env.MPESA_SHORTCODE,
      passkey: env.MPESA_PASSKEY ?? '',
      callbackBaseUrl,
      callbackUrl: env.MPESA_CALLBACK_URL ?? '',
      callbackSecret: env.MPESA_CALLBACK_SECRET ?? '',
      callbackAllowedIps: Object.freeze(callbackAllowedIps),
      httpTimeoutMs: env.MPESA_HTTP_TIMEOUT_MS,
      stkReconcileIntervalMs: env.STK_RECONCILE_INTERVAL_MS,
      stkPendingStaleMs: env.STK_PENDING_STALE_MS,
      stkPendingTimeoutMs: env.STK_PENDING_TIMEOUT_MS,
    }),
    routerDriver: env.ROUTER_DRIVER,
    router: Object.freeze({
      driver: env.ROUTER_DRIVER,
      host: env.MIKROTIK_HOST ?? '',
      port: env.MIKROTIK_PORT,
      user: env.MIKROTIK_USER ?? '',
      password: env.MIKROTIK_PASSWORD ?? '',
      tls: env.MIKROTIK_TLS,
      tlsRejectUnauthorized:
        env.MIKROTIK_TLS_REJECT_UNAUTHORIZED ?? (env.NODE_ENV === 'production'),
      tlsCaPath: env.MIKROTIK_TLS_CA_PATH ?? '',
      tlsCa: mikrotikTlsCa,
      timeoutSeconds: env.MIKROTIK_TIMEOUT_SECONDS,
      reuseConnections: env.MIKROTIK_REUSE_CONNECTIONS,
      maxRetries: env.MIKROTIK_MAX_RETRIES,
      retryDelayMs: env.MIKROTIK_RETRY_DELAY_MS,
      poolIdleMs: env.MIKROTIK_POOL_IDLE_MS,
      hotspotServer: env.MIKROTIK_HOTSPOT_SERVER,
      dropTrackedConnections: env.MIKROTIK_DROP_TRACKED_CONNECTIONS,
      reconcileIntervalMs: env.RECONCILE_INTERVAL_MS,
      syncIntervalMs: env.ROUTER_SYNC_INTERVAL_MS,
    }),
    radius: Object.freeze({
      defaultNasIp: env.RADIUS_DEFAULT_NAS_IP ?? '',
      defaultSecret: env.RADIUS_DEFAULT_SECRET ?? '',
      coaPort: env.RADIUS_COA_PORT,
      coaTimeoutMs: env.RADIUS_COA_TIMEOUT_MS,
      coaRetries: env.RADIUS_COA_RETRIES,
      interimIntervalSeconds: env.RADIUS_INTERIM_INTERVAL_SECONDS,
    }),
    tether: Object.freeze({
      policy: env.TETHER_POLICY,
      monitorIntervalMs: env.TETHER_MONITOR_INTERVAL_MS,
      addressListName: env.TETHER_ADDRESS_LIST,
      ttlValues: Object.freeze(tetherTtlValues.length > 0 ? tetherTtlValues : [63, 127]),
      suspendCooldownSeconds: env.TETHER_SUSPEND_COOLDOWN_SECONDS,
      strikesBeforeReview: env.TETHER_STRIKES_BEFORE_REVIEW,
      countSuspendedTime: env.TETHER_COUNT_SUSPENDED_TIME,
      notifySms: env.TETHER_NOTIFY_SMS,
    }),
    dashboard: Object.freeze({
      cacheTtlSeconds: env.DASHBOARD_CACHE_TTL_SECONDS,
      onlinePresenceWindowSeconds: env.ONLINE_PRESENCE_WINDOW_SECONDS,
    }),
    security: Object.freeze({
      encryptionKey: env.ENCRYPTION_KEY ?? '',
    }),
    vouchers: Object.freeze({
      pepper:
        env.VOUCHER_PEPPER ||
        (env.NODE_ENV === 'test' ? 'test-only-voucher-pepper-secret-32-chars-minimum' : ''),
      previousPepper: env.VOUCHER_PEPPER_PREVIOUS ?? '',
      lockoutMaxFailures: env.VOUCHER_LOCKOUT_MAX_FAILURES,
      lockoutWindowSeconds: env.VOUCHER_LOCKOUT_WINDOW_SECONDS,
      lockoutBaseSeconds: env.VOUCHER_LOCKOUT_BASE_SECONDS,
      lockoutMaxSeconds: env.VOUCHER_LOCKOUT_MAX_SECONDS,
      minResponseMs: env.NODE_ENV === 'test' ? 0 : env.VOUCHER_MIN_RESPONSE_MS,
      revealTtlSeconds: env.VOUCHER_REVEAL_TTL_SECONDS,
    }),
    expiry: Object.freeze({
      graceSeconds: env.EXPIRY_GRACE_SECONDS,
    }),
    auth: Object.freeze({
      jwtSecret: env.JWT_SECRET ?? '',
      jwtExpiresIn: env.JWT_EXPIRES_IN,
      sessionTimeoutMinutes: env.ADMIN_SESSION_TIMEOUT_MINUTES,
      cookieSecure: env.ADMIN_COOKIE_SECURE ?? env.NODE_ENV === 'production',
    }),
  });
}

let cachedConfig;
try {
  cachedConfig = loadConfig();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

export const config = cachedConfig;
export default config;
