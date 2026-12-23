import { z } from 'zod';
import { normalizeKenyanPhone, normalizeMacAddress } from '../lib/normalizers.js';
import { normalizeVoucherCode } from '../lib/voucherCrypto.js';

export { normalizeVoucherCode };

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

const optionalPhoneField = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeKenyanPhone(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Enter a valid Kenyan phone number (07XX, 01XX, or 2547XX)',
      });
      return z.NEVER;
    }
    return normalized;
  })
  .optional();

const requiredPhoneField = z
  .string({ required_error: 'Phone number is required' })
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeKenyanPhone(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Enter a valid Kenyan phone number (07XX, 01XX, or 2547XX)',
      });
      return z.NEVER;
    }
    return normalized;
  });

export const redeemVoucherBodySchema = z
  .object({
    code: z
      .string({ required_error: 'Voucher code is required' })
      .trim()
      .transform((value) => normalizeVoucherCode(value))
      .refine(
        (val) => /^[A-Z0-9]{6,32}$/.test(val),
        'Invalid or expired code',
      ),
    mac: optionalNormalizedMacField,
    macAddress: optionalNormalizedMacField,
    phone: optionalPhoneField,
    ip: z.string().trim().ip({ message: 'ip must be a valid IPv4 or IPv6 address' }).optional(),
    ipAddress: z
      .string()
      .trim()
      .ip({ message: 'ipAddress must be a valid IPv4 or IPv6 address' })
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.mac && !data.macAddress) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mac'],
        message: 'Device MAC address is required to redeem a voucher',
      });
    }
  })
  .transform((data) => ({
    code: data.code,
    macAddress: data.mac || data.macAddress,
    phone: data.phone || null,
    ipAddress: data.ip || data.ipAddress || null,
  }));

export const revealVoucherBodySchema = z
  .object({
    transactionId: z.string({ required_error: 'transactionId is required' }).uuid('transactionId must be a valid UUID'),
    mac: optionalNormalizedMacField,
    macAddress: optionalNormalizedMacField,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.mac && !data.macAddress) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mac'],
        message: 'Device MAC address is required',
      });
    }
  })
  .transform((data) => ({
    transactionId: data.transactionId,
    macAddress: data.mac || data.macAddress,
  }));

export const lostCodeRequestBodySchema = z
  .object({
    phone: requiredPhoneField,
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
    if (!data.mac && !data.macAddress) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mac'],
        message: 'Device MAC address is required',
      });
    }
  })
  .transform((data) => ({
    phone: data.phone,
    macAddress: data.mac || data.macAddress,
    ipAddress: data.ip || data.ipAddress || null,
  }));

export const lostCodeVerifyBodySchema = z
  .object({
    challengeId: z.string({ required_error: 'challengeId is required' }).uuid('challengeId must be a valid UUID'),
    code: z
      .string({ required_error: 'SMS verification code is required' })
      .trim()
      .regex(/^\d{6}$/, 'Enter the 6-digit SMS verification code'),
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
    if (!data.mac && !data.macAddress) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mac'],
        message: 'Device MAC address is required',
      });
    }
  })
  .transform((data) => ({
    challengeId: data.challengeId,
    code: data.code,
    macAddress: data.mac || data.macAddress,
    ipAddress: data.ip || data.ipAddress || null,
  }));
