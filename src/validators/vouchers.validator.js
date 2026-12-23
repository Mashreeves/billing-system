import { z } from 'zod';
import { normalizeMacAddress } from '../lib/normalizers.js';

export function normalizeVoucherCode(input) {
  if (typeof input !== 'string') return '';
  return input.trim().replace(/[\s-]+/g, '').toUpperCase();
}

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

export const redeemVoucherBodySchema = z
  .object({
    code: z
      .string({ required_error: 'Voucher code is required' })
      .trim()
      .transform((value) => normalizeVoucherCode(value))
      .refine(
        (val) => /^[A-Z0-9]{6,32}$/.test(val),
        'Enter a valid voucher code (6–32 letters and numbers)',
      ),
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
        message: 'Device MAC address is required to redeem a voucher',
      });
    }
  })
  .transform((data) => ({
    code: data.code,
    macAddress: data.mac || data.macAddress,
    ipAddress: data.ip || data.ipAddress || null,
  }));
