import { z } from 'zod';
import { normalizeKenyanPhone, normalizeMacAddress } from '../lib/normalizers.js';

const normalizedPhoneField = z
  .string({ required_error: 'phone is required' })
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeKenyanPhone(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Enter a valid Kenyan M-Pesa phone number (e.g. 0712345678 or 254712345678)',
      });
      return z.NEVER;
    }
    return normalized;
  });

const optionalNormalizedMacField = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeMacAddress(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Enter a valid device MAC address (e.g. AA:BB:CC:DD:EE:FF)',
      });
      return z.NEVER;
    }
    return normalized;
  })
  .optional();

const optionalNasIdField = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .min(1, 'nas_id cannot be empty')
    .max(64, 'nas_id cannot exceed 64 characters')
    .regex(/^[A-Za-z0-9._-]+$/, 'nas_id contains invalid characters')
    .optional(),
);

const optionalRouterIdField = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().uuid('routerId must be a valid UUID').optional(),
);

/**
 * Validates POST /api/payments/stk-push body: { packageId, phone, mac, nas_id?, routerId? }
 * (also accepts macAddress/ipAddress/nasId aliases for captive-portal compatibility).
 * Unknown fields such as a client-supplied "amount" are intentionally stripped
 * so checkout pricing ALWAYS comes from the Package row in PostgreSQL.
 */
export const stkPushBodySchema = z
  .object({
    packageId: z.string().uuid('packageId must be a valid UUID'),
    phone: normalizedPhoneField,
    mac: optionalNormalizedMacField,
    macAddress: optionalNormalizedMacField,
    ip: z.string().trim().ip({ message: 'ip must be a valid IPv4 or IPv6 address' }).optional(),
    ipAddress: z
      .string()
      .trim()
      .ip({ message: 'ipAddress must be a valid IPv4 or IPv6 address' })
      .optional(),
    nas_id: optionalNasIdField,
    nasId: optionalNasIdField,
    routerId: optionalRouterIdField,
    addTime: z.boolean().optional().default(false),
  })
  .superRefine((data, ctx) => {
    if (!data.mac && !data.macAddress) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mac'],
        message: 'mac is required',
      });
    }
  })
  .transform((data) => ({
    packageId: data.packageId,
    phone: data.phone,
    mac: data.mac || data.macAddress,
    macAddress: data.mac || data.macAddress,
    ipAddress: data.ip || data.ipAddress,
    nasId: data.nasId || data.nas_id || null,
    routerId: data.routerId || null,
    addTime: Boolean(data.addTime),
  }));

export const hourlyStkPushBodySchema = z
  .object({
    hours: z
      .number({ required_error: 'hours is required', invalid_type_error: 'hours must be a whole number' })
      .int('hours must be a whole number')
      .min(1, 'hours must be at least 1')
      .max(168, 'hours cannot exceed 168'),
    phone: normalizedPhoneField,
    mac: optionalNormalizedMacField,
    macAddress: optionalNormalizedMacField,
    ip: z.string().trim().ip({ message: 'ip must be a valid IPv4 or IPv6 address' }).optional(),
    ipAddress: z
      .string()
      .trim()
      .ip({ message: 'ipAddress must be a valid IPv4 or IPv6 address' })
      .optional(),
    nas_id: optionalNasIdField,
    nasId: optionalNasIdField,
    routerId: optionalRouterIdField,
    addTime: z.boolean().optional().default(false),
  })
  .superRefine((data, ctx) => {
    if (!data.mac && !data.macAddress) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mac'],
        message: 'mac is required',
      });
    }
  })
  .transform((data) => ({
    hours: data.hours,
    phone: data.phone,
    mac: data.mac || data.macAddress,
    macAddress: data.mac || data.macAddress,
    ipAddress: data.ip || data.ipAddress,
    nasId: data.nasId || data.nas_id || null,
    routerId: data.routerId || null,
    addTime: Boolean(data.addTime),
  }));

export const transactionStatusParamsSchema = z
  .object({
    transactionId: z.string().uuid('transactionId must be a valid UUID'),
  })
  .strict();
