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
  // Redact credentials and tokens globally so accidental object logging cannot leak secrets.
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-mpesa-callback-secret"]',
      'req.query.token',
      '*.password',
      '*.passwordHash',
      '*.passkey',
      '*.secret',
      '*.consumerSecret',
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
