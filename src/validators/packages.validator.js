import { z } from 'zod';

export const listPackagesQuerySchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(1, 'code cannot be empty')
      .max(32, 'code is too long')
      .regex(/^[A-Za-z0-9_-]+$/, 'code must contain only letters, numbers, hyphens, or underscores')
      .transform((value) => value.toUpperCase())
      .optional(),
  })
  .strict();
