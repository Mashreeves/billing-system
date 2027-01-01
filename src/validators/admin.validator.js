import { z } from 'zod';
import { normalizeKenyanPhone, normalizeMacAddress } from '../lib/normalizers.js';

const optionalPhone = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeKenyanPhone(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid Kenyan phone number',
      });
      return z.NEVER;
    }
    return normalized;
  })
  .optional();

const optionalMac = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeMacAddress(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid MAC address',
      });
      return z.NEVER;
    }
    return normalized;
  })
  .optional();

const optionalIsoDate = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'Must be a valid ISO date string')
  .transform((value) => new Date(value))
  .optional();

const routerProfileSchema = z
  .string()
  .trim()
  .min(1, 'routerProfileName is required')
  .max(64, 'routerProfileName is too long')
  .regex(/^[A-Za-z0-9._-]+$/, 'routerProfileName must contain only letters, numbers, ., _, or -');

export const adminLoginBodySchema = z
  .object({
    email: z.string({ required_error: 'email is required' }).trim().email('Enter a valid email'),
    password: z.string({ required_error: 'password is required' }).min(1, 'password is required'),
  })
  .strict();

export const changePasswordBodySchema = z
  .object({
    currentPassword: z
      .string({ required_error: 'currentPassword is required' })
      .min(1, 'Current password is required'),
    newPassword: z
      .string({ required_error: 'newPassword is required' })
      .min(10, 'New password must be at least 10 characters long')
      .max(128, 'New password is too long')
      .refine((v) => /[A-Z]/.test(v), 'New password must include at least one uppercase letter')
      .refine((v) => /[a-z]/.test(v), 'New password must include at least one lowercase letter')
      .refine((v) => /\d/.test(v), 'New password must include at least one number')
      .refine(
        (v) => /[^A-Za-z0-9]/.test(v),
        'New password must include at least one special character',
      ),
  })
  .strict()
  .refine((data) => data.currentPassword !== data.newPassword, {
    message: 'New password must be different from your current password',
    path: ['newPassword'],
  });

export const uuidIdParamsSchema = z
  .object({
    id: z.string().uuid('id must be a valid UUID'),
  })
  .strict();

export const createPackageBodySchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(2)
      .max(32)
      .regex(/^[A-Za-z0-9_-]+$/, 'code must be alphanumeric with optional _ or -')
      .transform((value) => value.toUpperCase()),
    name: z.string().trim().min(2).max(100),
    description: z.string().trim().max(500).nullable().optional(),
    priceKes: z.number().int().min(1, 'priceKes must be a positive whole number in KES'),
    pricingMode: z.enum(['FIXED', 'HOURLY']).default('FIXED'),
    discountPercent: z.number().min(0).max(99).default(0),
    durationMinutes: z.number().int().min(1, 'durationMinutes must be at least 1'),
    dataLimitMb: z.number().int().min(1).nullable().optional(),
    downloadSpeedKbps: z.number().int().min(64),
    uploadSpeedKbps: z.number().int().min(64),
    maxDevices: z.number().int().min(1).max(20).default(1),
    routerProfileName: routerProfileSchema,
    isPopular: z.boolean().default(false),
    isActive: z.boolean().default(true),
    sortOrder: z.number().int().min(0).default(0),
  })
  .strict();

export const updatePackageBodySchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    priceKes: z.number().int().min(1).optional(),
    pricingMode: z.enum(['FIXED', 'HOURLY']).optional(),
    discountPercent: z.number().min(0).max(99).optional(),
    durationMinutes: z.number().int().min(1).optional(),
    dataLimitMb: z.number().int().min(1).nullable().optional(),
    downloadSpeedKbps: z.number().int().min(64).optional(),
    uploadSpeedKbps: z.number().int().min(64).optional(),
    maxDevices: z.number().int().min(1).max(20).optional(),
    routerProfileName: routerProfileSchema.optional(),
    isPopular: z.boolean().optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().min(0).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one package field must be provided for update',
  });

export const listTransactionsQuerySchema = z
  .object({
    status: z.enum(['PENDING', 'PAID', 'FAILED']).optional(),
    phone: optionalPhone,
    macAddress: optionalMac,
    mpesaReceiptNumber: z
      .string()
      .trim()
      .min(1)
      .max(20)
      .regex(/^[A-Za-z0-9]+$/)
      .transform((value) => value.toUpperCase())
      .optional(),
    packageId: z.string().uuid('packageId must be a valid UUID').optional(),
    routerId: z.string().uuid('routerId must be a valid UUID').optional(),
    search: z.string().trim().min(1).max(64).optional(),
    from: optionalIsoDate,
    to: optionalIsoDate,
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict()
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: 'from date must be earlier than or equal to to date',
    path: ['from'],
  });

const optionalNasIdentifierField = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .min(1, 'NAS identifier cannot be empty')
    .max(64, 'NAS identifier cannot exceed 64 characters')
    .regex(/^[A-Za-z0-9._-]+$/, 'NAS identifier may contain only letters, numbers, dots, underscores, and hyphens')
    .nullable()
    .optional(),
);

const optionalSiteIdField = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/, 'Site ID may contain only letters, numbers, dots, underscores, and hyphens')
    .nullable()
    .optional(),
);

export const createRouterBodySchema = z
  .object({
    name: z.string().trim().min(2, 'Router name must be at least 2 characters').max(80),
    nasIdentifier: optionalNasIdentifierField,
    siteId: optionalSiteIdField,
    driver: z.enum(['mock', 'mikrotik', 'radius']).default('mikrotik'),
    host: z
      .string()
      .trim()
      .min(1, 'Host or IP address is required')
      .max(255)
      .regex(/^[A-Za-z0-9._:-]+$/, 'Host contains invalid characters'),
    port: z.coerce.number().int().min(1).max(65535).default(8728),
    username: z.string().trim().max(64).nullable().optional(),
    password: z.string().max(128).nullable().optional(),
    radiusSecret: z.string().max(128).nullable().optional(),
    useTls: z.boolean().default(false),
    hotspotServer: z.string().trim().min(1).max(64).default('all'),
    location: z.string().trim().max(120).nullable().optional(),
    isActive: z.boolean().default(true),
  })
  .strict();

export const updateRouterBodySchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    nasIdentifier: optionalNasIdentifierField,
    siteId: optionalSiteIdField,
    driver: z.enum(['mock', 'mikrotik', 'radius']).optional(),
    host: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^[A-Za-z0-9._:-]+$/, 'Host contains invalid characters')
      .optional(),
    port: z.coerce.number().int().min(1).max(65535).optional(),
    username: z.string().trim().max(64).nullable().optional(),
    password: z.string().max(128).nullable().optional(),
    radiusSecret: z.string().max(128).nullable().optional(),
    useTls: z.boolean().optional(),
    hotspotServer: z.string().trim().min(1).max(64).optional(),
    location: z.string().trim().max(120).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one router field must be provided for update',
  });

export const listSessionsQuerySchema = z
  .object({
    status: z.enum(['PROVISIONING', 'ACTIVE', 'EXPIRED', 'REVOKED']).optional(),
    macAddress: optionalMac,
    phone: optionalPhone,
    routerId: z.string().uuid('routerId must be a valid UUID').optional(),
    search: z.string().trim().min(1).max(64).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const revokeSessionBodySchema = z
  .object({
    reason: z.string().trim().max(300, 'Reason must be at most 300 characters').optional(),
  })
  .strict();

export const statsSummaryQuerySchema = z
  .object({
    from: optionalIsoDate,
    to: optionalIsoDate,
  })
  .strict()
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: 'from date must be earlier than or equal to to date',
    path: ['from'],
  });

const pricingSettingsPatchSchema = z
  .object({
    showSpeedOnPortal: z.boolean().optional(),
    baseHourlyRateKes: z.number().int().min(1, 'Base hourly rate must be at least 1 KES').max(10000).optional(),
    roundingStepKes: z
      .union([z.literal(1), z.literal(5), z.literal(10)], {
        errorMap: () => ({ message: 'Rounding step must be 1, 5, or 10 KES' }),
      })
      .optional(),
    minimumChargeKes: z.number().int().min(1, 'Minimum charge must be at least 1 KES').max(10000).optional(),
    buyByHourEnabled: z.boolean().optional(),
    buyByHourMinHours: z.number().int().min(1).max(168).optional(),
    buyByHourMaxHours: z.number().int().min(1).max(168).optional(),
    buyByHourRouterProfile: routerProfileSchema.optional(),
    buyByHourDownloadSpeedKbps: z.number().int().min(64).max(1000000).optional(),
    buyByHourUploadSpeedKbps: z.number().int().min(64).max(1000000).optional(),
    buyByHourMaxDevices: z.number().int().min(1).max(20).optional(),
  })
  .strict()
  .refine(
    (s) =>
      s.buyByHourMinHours === undefined ||
      s.buyByHourMaxHours === undefined ||
      s.buyByHourMinHours <= s.buyByHourMaxHours,
    {
      message: 'Minimum hours must be less than or equal to maximum hours',
      path: ['buyByHourMinHours'],
    },
  );

const packagePricingPatchSchema = z
  .object({
    id: z.string().uuid('Package id must be a valid UUID'),
    pricingMode: z.enum(['FIXED', 'HOURLY']),
    discountPercent: z.number().min(0, 'Discount cannot be negative').max(99, 'Discount cannot exceed 99%').optional(),
    priceKes: z.number().int().min(1, 'Fixed price must be at least 1 KES').max(1000000).optional(),
  })
  .strict();

export const previewPricingBodySchema = z
  .object({
    settings: pricingSettingsPatchSchema.optional(),
    packages: z.array(packagePricingPatchSchema).max(200).optional(),
  })
  .strict();

export const updatePricingBodySchema = z
  .object({
    settings: pricingSettingsPatchSchema.optional(),
    packages: z.array(packagePricingPatchSchema).max(200).optional(),
  })
  .strict()
  .refine(
    (data) =>
      (data.settings && Object.keys(data.settings).length > 0) ||
      (Array.isArray(data.packages) && data.packages.length > 0),
    {
      message: 'Provide pricing settings or package pricing updates to save',
    },
  );

export const priceHistoryQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(30),
  })
  .strict();

const strongPasswordSchema = z
  .string()
  .min(10, 'Password must be at least 10 characters long')
  .max(128, 'Password is too long')
  .refine((v) => /[A-Z]/.test(v), 'Password must include at least one uppercase letter')
  .refine((v) => /[a-z]/.test(v), 'Password must include at least one lowercase letter')
  .refine((v) => /\d/.test(v), 'Password must include at least one number')
  .refine((v) => /[^A-Za-z0-9]/.test(v), 'Password must include at least one special character');

export const dashboardOverviewQuerySchema = z
  .object({
    range: z.enum(['today', '7d', '30d', 'custom']).default('7d'),
    from: optionalIsoDate,
    to: optionalIsoDate,
    routerId: z.string().uuid('routerId must be a valid UUID').optional(),
  })
  .strict()
  .refine((q) => q.range !== 'custom' || (Boolean(q.from) && Boolean(q.to)), {
    message: 'Both from and to dates are required when range=custom',
    path: ['from'],
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: 'from date must be earlier than or equal to to date',
    path: ['from'],
  });

export const listUsersQuerySchema = z
  .object({
    search: z.string().trim().max(64).optional(),
    status: z
      .enum(['all', 'online', 'paid_offline', 'paid_not_connected', 'expired', 'never_paid'])
      .default('all'),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const listOnlineQuerySchema = z
  .object({
    routerId: z.string().uuid('routerId must be a valid UUID').optional(),
    search: z.string().trim().max(64).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const disconnectOnlineBodySchema = z
  .object({
    reason: z
      .string({ required_error: 'reason is required' })
      .trim()
      .min(3, 'Enter a disconnect reason (at least 3 characters)')
      .max(300, 'Reason must be at most 300 characters'),
  })
  .strict();

export const needsAttentionQuerySchema = z
  .object({
    routerId: z.string().uuid('routerId must be a valid UUID').optional(),
  })
  .strict();

export const connectNeedsAttentionBodySchema = z
  .object({
    note: z.string().trim().max(500, 'Note must be at most 500 characters').nullable().optional(),
  })
  .strict();

export const listVouchersQuerySchema = z
  .object({
    source: z.enum(['ADMIN_BATCH', 'PAYMENT']).optional(),
    status: z
      .enum(['UNUSED', 'ACTIVE', 'REDEEMED', 'EXPIRED', 'REVOKED', 'REPLACED', 'CANCELLED'])
      .optional(),
    packageId: z.string().uuid('packageId must be a valid UUID').optional(),
    batchId: z.string().trim().max(64).optional(),
    search: z.string().trim().max(64).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const revokeVoucherBodySchema = z
  .object({
    reason: z
      .string({ required_error: 'reason is required' })
      .trim()
      .min(3, 'Enter a revocation reason (at least 3 characters)')
      .max(300, 'Reason must be at most 300 characters'),
  })
  .strict();

export const createVoucherBatchBodySchema = z
  .object({
    packageId: z.string().uuid('packageId must be a valid UUID'),
    quantity: z.coerce.number().int().min(1, 'Quantity must be at least 1').max(500, 'Maximum 500 vouchers per batch'),
    expiresAt: z.union([optionalIsoDate, z.null()]).optional(),
  })
  .strict();

export const reportsQuerySchema = z
  .object({
    from: optionalIsoDate,
    to: optionalIsoDate,
    routerId: z.string().uuid('routerId must be a valid UUID').optional(),
  })
  .strict()
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: 'from date must be earlier than or equal to to date',
    path: ['from'],
  });

export const reportsExportQuerySchema = z
  .object({
    from: optionalIsoDate,
    to: optionalIsoDate,
    routerId: z.string().uuid('routerId must be a valid UUID').optional(),
    groupBy: z.enum(['day', 'package', 'router']).default('day'),
  })
  .strict()
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: 'from date must be earlier than or equal to to date',
    path: ['from'],
  });

export const auditLogsQuerySchema = z
  .object({
    type: z.enum(['admin', 'device_switches']).default('admin'),
    action: z.string().trim().max(80).optional(),
    search: z.string().trim().max(64).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(30),
  })
  .strict();

export const createStaffBodySchema = z
  .object({
    email: z.string().trim().email('Enter a valid email address').max(120),
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
    role: z.enum(['OWNER', 'STAFF']).default('STAFF'),
    password: strongPasswordSchema,
    mustChangePassword: z.boolean().default(true),
  })
  .strict();

export const updateStaffBodySchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    role: z.enum(['OWNER', 'STAFF']).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((d) => Object.keys(d).length > 0, {
    message: 'Provide at least one staff field to update',
  });

export const resetStaffPasswordBodySchema = z
  .object({
    newPassword: strongPasswordSchema,
  })
  .strict();

export const mpesaDiagnosticsQuerySchema = z
  .object({
    probeCallback: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v === 'true'),
  })
  .strict();

export const listTetherEventsQuerySchema = z
  .object({
    action: z
      .enum(['WARNED', 'SUSPENDED', 'BLOCKED', 'RESTORED', 'FLAGGED_REVIEW', 'FLAG_CLEARED'])
      .optional(),
    macAddress: optionalMac,
    sessionId: z.string().uuid('sessionId must be a valid UUID').optional(),
    search: z.string().trim().max(64).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();

export const listFlaggedSessionsQuerySchema = z
  .object({
    status: z.enum(['PROVISIONING', 'ACTIVE', 'EXPIRED', 'REVOKED']).optional(),
    search: z.string().trim().max(64).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();

export const tetherSessionActionBodySchema = z
  .object({
    note: z.string().trim().max(300, 'Note must be at most 300 characters').optional(),
  })
  .strict();

const requiredKenyanPhone = z
  .string({ required_error: 'phone is required' })
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeKenyanPhone(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Enter a valid Kenyan phone number (07XX, 01XX, or 2547XX/2541XX)',
      });
      return z.NEVER;
    }
    return normalized;
  });

export const updateNotificationSettingsBodySchema = z
  .object({
    smsEnabled: z.boolean().optional(),
    defaultLanguage: z.enum(['EN', 'SW']).optional(),
    receiptsEnabled: z.boolean().optional(),
    expiryRemindersEnabled: z.boolean().optional(),
    expiryReminderMinutes: z.coerce
      .number()
      .int()
      .min(1, 'Reminder lead time must be at least 1 minute')
      .max(60, 'Reminder lead time must be at most 60 minutes')
      .optional(),
    expirySmsEnabled: z.boolean().optional(),
    otpEnabled: z.boolean().optional(),
    tetherWarningsEnabled: z.boolean().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'Provide at least one notification setting to update',
  });

export const listNotificationLogsQuerySchema = z
  .object({
    category: z
      .enum([
        'RECEIPT',
        'VOUCHER_CODE',
        'EXPIRY_REMINDER',
        'SESSION_EXPIRED',
        'DEVICE_SWITCH_OTP',
        'TETHER_WARNING',
        'TEST',
      ])
      .optional(),
    status: z.enum(['SENT', 'FAILED', 'SKIPPED']).optional(),
    language: z.enum(['EN', 'SW']).optional(),
    search: z.string().trim().max(64).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();

export const sendTestSmsBodySchema = z
  .object({
    phone: requiredKenyanPhone,
    language: z.enum(['EN', 'SW']).optional(),
  })
  .strict();
