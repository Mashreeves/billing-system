import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { config } from '../config/index.js';
import { AppError, NotFoundError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { redactVoucherCodes } from '../lib/voucherCrypto.js';

export function notFoundHandler(req, _res, next) {
  const safePath = redactVoucherCodes((req.originalUrl || '').split('?')[0]);
  next(new NotFoundError(`Route ${req.method} ${safePath} not found`));
}

/**
 * Single central Express error handler. Normalizes AppError, Zod, JSON syntax,
 * and Prisma errors into one predictable JSON envelope without leaking internals.
 */
export function errorHandler(err, req, res, _next) {
  const reqLogger = req.log || logger;

  // 1. Operational application errors
  if (err instanceof AppError) {
    const safeMessage = redactVoucherCodes(err.message);
    if (err.statusCode >= 500) {
      reqLogger.error({ code: err.code, statusCode: err.statusCode }, safeMessage);
    } else {
      reqLogger.warn({ code: err.code, statusCode: err.statusCode, details: err.details }, safeMessage);
    }

    return res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: safeMessage,
        ...(err.details ? { details: err.details } : {}),
        requestId: req.id,
      },
    });
  }

  // 2. Direct ZodError thrown outside validate() middleware
  if (err instanceof ZodError) {
    const details = err.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));

    return res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details,
        requestId: req.id,
      },
    });
  }

  // 3. Malformed JSON request payload
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body',
        requestId: req.id,
      },
    });
  }

  // 4. Prisma database errors
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      return res.status(409).json({
        error: {
          code: 'CONFLICT',
          message: 'A record with the given unique value already exists',
          requestId: req.id,
        },
      });
    }

    if (err.code === 'P2025') {
      return res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: 'Requested record was not found',
          requestId: req.id,
        },
      });
    }
  }

  if (err instanceof Prisma.PrismaClientInitializationError) {
    reqLogger.error({ err }, 'Database connection error');
    return res.status(503).json({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Database is currently unavailable',
        requestId: req.id,
      },
    });
  }

  // 5. Unexpected programmer or infrastructure errors (never expose stack traces or DSNs to clients)
  reqLogger.error({ err }, 'Unhandled application error');

  const rawMsg = typeof err?.message === 'string' ? err.message : '';
  const sanitizedDevMsg =
    rawMsg && !/(postgres(ql)?:\/\/|rediss?:\/\/|password=|apiKey)/i.test(rawMsg)
      ? rawMsg.split(/\r?\n/)[0].slice(0, 200)
      : 'Internal server error';

  return res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: config.isProd ? 'An unexpected internal error occurred' : sanitizedDevMsg,
      requestId: req.id,
    },
  });
}
