import { z } from 'zod';
import { normalizeKenyanPhone, normalizeMacAddress } from '../lib/normalizers.js';

const normalizedMacField = z
  .string({ required_error: 'Device MAC address is required' })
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

const normalizedPhoneField = z
  .string({ required_error: 'phone is required' })
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeKenyanPhone(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Enter a valid Kenyan phone number (e.g. 0712345678 or 254712345678)',
      });
      return z.NEVER;
    }
    return normalized;
  });

export const currentSessionQuerySchema = z
  .object({
    mac: normalizedMacField,
  })
  .strict();

export const reconnectSessionBodySchema = z
  .object({
    // Require the private M-Pesa receipt code so nobody can hijack a session using a phone number alone.
    mpesaReceiptNumber: z
      .string({ required_error: 'mpesaReceiptNumber is required' })
      .trim()
      .min(6, 'mpesaReceiptNumber is too short')
      .max(20, 'mpesaReceiptNumber is too long')
      .regex(/^[A-Za-z0-9]+$/, 'mpesaReceiptNumber must be alphanumeric')
      .transform((value) => value.toUpperCase()),
    phone: normalizedPhoneField.optional(),
    macAddress: normalizedMacField,
    ipAddress: z
      .string()
      .trim()
      .ip({ message: 'ipAddress must be a valid IPv4 or IPv6 address' })
      .optional(),
  })
  .strict();

export const requestDeviceSwitchBodySchema = z
  .object({
    sessionId: z.string().uuid('sessionId must be a valid UUID'),
    phone: normalizedPhoneField,
    mac: optionalNormalizedMacField,
    macAddress: optionalNormalizedMacField,
    newMacAddress: optionalNormalizedMacField,
    ip: z.string().trim().ip({ message: 'ip must be a valid IPv4 or IPv6 address' }).optional(),
    ipAddress: z
      .string()
      .trim()
      .ip({ message: 'ipAddress must be a valid IPv4 or IPv6 address' })
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.newMacAddress && !data.macAddress && !data.mac) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['newMacAddress'],
        message: 'Device MAC address is required',
      });
    }
  })
  .transform((data) => ({
    sessionId: data.sessionId,
    phone: data.phone,
    newMacAddress: data.newMacAddress || data.macAddress || data.mac,
    ipAddress: data.ipAddress || data.ip || null,
  }));

export const verifyDeviceSwitchBodySchema = z
  .object({
    challengeId: z.string().uuid('challengeId must be a valid UUID'),
    code: z
      .string({ required_error: 'Verification code is required' })
      .trim()
      .regex(/^\d{6}$/, 'Enter the 6-digit verification code sent via SMS'),
    mac: optionalNormalizedMacField,
    macAddress: optionalNormalizedMacField,
    ip: z.string().trim().ip({ message: 'ip must be a valid IPv4 or IPv6 address' }).optional(),
    ipAddress: z
      .string()
      .trim()
      .ip({ message: 'ipAddress must be a valid IPv4 or IPv6 address' })
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.macAddress && !data.mac) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['macAddress'],
        message: 'Device MAC address is required',
      });
    }
  })
  .transform((data) => ({
    challengeId: data.challengeId,
    code: data.code,
    macAddress: data.macAddress || data.mac,
    ipAddress: data.ipAddress || data.ip || null,
  }));
