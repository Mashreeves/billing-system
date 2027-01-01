import pino from 'pino';
import { config } from '../config/index.js';

const transport = config.isDev
  ? {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:standard',
        ignore: 'pid,hostname',
      },
    }
  : undefined;

export const logger = pino({
  level: config.logLevel,
  // Redact credentials, cookies, OTPs, and API keys globally so logs can never leak secrets.
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-csrf-token"]',
      'req.headers["x-mpesa-callback-secret"]',
      'req.headers["x-portal-token"]',
      'req.headers.apikey',
      'req.headers["apiKey"]',
      'res.headers["set-cookie"]',
      'req.query.token',
      '*.password',
      '*.passwordHash',
      '*.currentPassword',
      '*.newPassword',
      '*.routerPassword',
      '*.radiusSecret',
      '*.socketToken',
      '*.portalToken',
      '*.passkey',
      '*.secret',
      '*.consumerSecret',
      '*.callbackSecret',
      '*.jwtSecret',
      '*.encryptionKey',
      '*.apiKey',
      '*.africasTalkingApiKey',
      '*.webhookToken',
      '*.accessToken',
      '*.otpCode',
      '*.voucherCode',
      '*.plainCode',
      '*.replacementCode',
      '*.voucherPepper',
      '*.pepper',
      'req.body.code',
      'err.config.headers.Authorization',
      'err.config.headers.apiKey',
    ],
    censor: '[REDACTED]',
  },
  base: {
    service: 'wifi-billing',
    env: config.nodeEnv,
  },
  transport,
});

export default logger;
