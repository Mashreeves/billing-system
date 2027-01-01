export type EffectiveRole = 'OWNER' | 'STAFF' | 'VIEWER';

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: string;
  effectiveRole: EffectiveRole;
  isActive?: boolean;
  lastLoginAt: string | null;
  createdAt?: string;
  usingDefaultPassword: boolean;
  mustChangePassword: boolean;
  csrfToken?: string | null;
  sessionExpiresAt?: string | null;
}

export interface LoginResponseData {
  accessToken: string;
  tokenType: string;
  expiresIn: string;
  sessionExpiresAt: string;
  csrfToken: string;
  admin: AdminUser;
}

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  count?: number;
  type?: string;
}

export interface ApiEnvelope<T> {
  data: T;
  meta?: PaginationMeta;
}

export interface ChangeMetric {
  current: number;
  previous: number;
  delta: number;
  changePercent: number | null;
}

export interface DayRevenuePoint {
  date: string;
  label: string;
  revenueKes: number;
  successfulPayments: number;
}

export interface RevenueSeriesPoint {
  key: string;
  label: string;
  revenueKes: number;
  paidCount: number;
  failedCount: number;
}

export interface PackageSalesItem {
  packageId: string;
  code: string;
  name: string;
  revenueKes: number;
  count: number;
  sharePercent: number;
}

export interface PeakHoursRow {
  dayIndex: number;
  dayLabel: string;
  hours: number[];
}

export interface TopCustomerItem {
  customerId: string;
  phone: string;
  totalSpentKes: number;
  paidCount: number;
  lastPaidAt: string | null;
}

export interface OnlinePreviewItem {
  sessionId: string;
  phone: string | null;
  macAddress: string;
  ipAddress: string | null;
  packageName: string | null;
  packageCode: string | null;
  routerName: string;
  expiresAt: string | null;
  remainingSeconds: number | null;
  lastSeenAt: string | null;
}

export interface PaidNotConnectedItem {
  transactionId: string;
  sessionId: string | null;
  sessionStatus: string | null;
  phone: string;
  macAddress: string;
  ipAddress?: string | null;
  amountKes: number;
  mpesaReceiptNumber: string | null;
  packageName?: string | null;
  package?: { id: string; code: string; name: string; durationMinutes?: number } | null;
  router?: { id: string; name: string } | null;
  waitingSeconds: number;
  overTwoMinutes: boolean;
  provisionAttempts: number;
  provisionError: string | null;
  attentionNote: string | null;
  paidAt: string;
  createdAt?: string;
}

export interface DashboardOverview {
  generatedAt: string;
  cached: boolean;
  onlineWindowSeconds: number;
  range: {
    preset: 'today' | '7d' | '30d' | 'custom';
    from: string;
    to: string;
    routerId: string | null;
  };
  kpis: {
    revenueToday: ChangeMetric;
    revenueWeek: ChangeMetric;
    revenueMonth: ChangeMetric;
    periodRevenue: ChangeMetric;
    successfulPayments: ChangeMetric;
    failedPayments: ChangeMetric;
    paymentSuccessRate: ChangeMetric;
    totalUsers: number;
    newUsers: ChangeMetric;
    onlineNow: number;
    paidButOffline: number;
    paidButNotConnected: number;
    paidButNotConnectedOver2m: number;
    pendingPayments: number;
    pendingInPeriod: ChangeMetric;
    expiredSessions: number;
    revokedSessions: number;
    flaggedForReview?: number;
    suspendedForTether?: number;
    routersOnline: {
      online: number;
      offline: number;
      total: number;
    };
    arpuKes: ChangeMetric;
    avgSessionMinutes: ChangeMetric;
    vouchers?: {
      issuedToday: number;
      paymentIssuedToday: number;
      batchIssuedToday: number;
      activeCodes: number;
      unusedBatchCodes: number;
      expiredToday: number;
      failedRedemptionsToday: number;
      failedRedemptions24h: number;
      lockoutsToday: number;
      lockouts24h: number;
    };
  };
  charts: {
    revenueSeries: {
      granularity: 'hour' | 'day' | 'week';
      points: RevenueSeriesPoint[];
    };
    salesByPackage: PackageSalesItem[];
    peakHoursHeatmap: {
      maxCount: number;
      rows: PeakHoursRow[];
    };
    newVsReturning: {
      newCustomers: number;
      returningCustomers: number;
      newRevenueKes: number;
      returningRevenueKes: number;
    };
    paymentFunnel: {
      stkStarted: number;
      paid: number;
      connected: number;
      paidRatePercent: number;
      connectedRatePercent: number;
    };
  };
  topPackages: PackageSalesItem[];
  topCustomers: TopCustomerItem[];
  onlineNowPreview: OnlinePreviewItem[];
  needsAttentionPreview: {
    paidNotConnectedCount: number;
    overTwoMinutesCount: number;
    failedProvisioningCount: number;
    offlineRoutersCount: number;
    stuckPendingCount: number;
    flaggedForReviewCount?: number;
    voucherLockouts24h?: number;
    items: PaidNotConnectedItem[];
  };
  routers: Array<{ id: string; name: string; status: string; driver: string }>;
}

export type UserComputedStatus =
  | 'online'
  | 'paid_offline'
  | 'paid_not_connected'
  | 'expired'
  | 'never_paid';

export interface AdminUserCustomerRow {
  id: string;
  phone: string;
  lastMacAddress: string | null;
  isBlocked: boolean;
  createdAt: string;
  computedStatus: UserComputedStatus;
  totalSpentKes: number;
  paidCount: number;
  totalTransactions: number;
  lastSeenAt: string | null;
  lastReceipt: string | null;
  activeSession: {
    id: string;
    status: string;
    isOnline: boolean;
    macAddress: string;
    expiresAt: string | null;
    packageName: string | null;
  } | null;
}

export interface AdminUserCustomerDetail {
  id: string;
  phone: string;
  lastMacAddress: string | null;
  isBlocked: boolean;
  createdAt: string;
  computedStatus: UserComputedStatus;
  totalSpentKes: number;
  paidCount: number;
  lastSeenAt: string | null;
  transactions: TransactionSummary[];
  sessions: Array<AdminSessionRow & { onlineNow?: boolean }>;
}

export interface OnlineDeviceRow {
  sessionId: string;
  transactionId: string | null;
  phone: string | null;
  customerId: string | null;
  macAddress: string;
  ipAddress: string | null;
  routerUsername: string;
  package: { id: string; code: string; name: string } | null;
  router: { id: string | null; name: string; host?: string };
  startsAt: string | null;
  expiresAt: string | null;
  lastSeenAt: string | null;
  remainingSeconds: number | null;
}

export interface NeedsAttentionData {
  summary: {
    paidNotConnected: number;
    overTwoMinutes: number;
    failedProvisioning: number;
    offlineRouters: number;
    stuckPending: number;
    flaggedForReview?: number;
    voucherLockouts24h?: number;
  };
  paidNotConnected: PaidNotConnectedItem[];
  failedProvisioning: PaidNotConnectedItem[];
  voucherLockoutBursts?: Array<{
    id: string;
    eventType: string;
    scope: string | null;
    ipAddress: string | null;
    macAddress: string | null;
    phone: string | null;
    failureCount: number;
    lockoutSeconds: number;
    lockoutLevel: number;
    reason: string | null;
    createdAt: string;
  }>;
  offlineRouters: Array<{
    id: string;
    name: string;
    driver: string;
    host: string;
    port: number;
    location: string | null;
    lastStatus: string | null;
    lastError: string | null;
    lastCheckedAt: string | null;
  }>;
  stuckPending: Array<{
    transactionId: string;
    phone: string;
    macAddress: string;
    amountKes: number;
    checkoutRequestId: string | null;
    createdAt: string;
    waitingSeconds: number;
    package: { id: string; code: string; name: string } | null;
  }>;
}

export interface TransactionSummary {
  id: string;
  phone: string;
  macAddress: string;
  amountKes: number;
  status: 'PENDING' | 'PAID' | 'FAILED';
  mpesaReceiptNumber: string | null;
  checkoutRequestId?: string | null;
  resultCode?: number | null;
  resultDesc: string | null;
  paidAt?: string | null;
  createdAt: string;
  package: {
    id: string;
    code: string;
    name: string;
    durationMinutes: number;
  } | null;
  session: {
    id: string;
    status: 'PROVISIONING' | 'ACTIVE' | 'EXPIRED' | 'REVOKED';
    startsAt: string | null;
    expiresAt: string | null;
  } | null;
}

export interface TransactionDetail extends TransactionSummary {
  ipAddress: string | null;
  merchantRequestId: string | null;
  attentionNote: string | null;
  customer: {
    id: string;
    phone: string;
    lastMacAddress: string | null;
    isBlocked: boolean;
  } | null;
  callbacks: Array<{
    id: string;
    checkoutRequestId: string | null;
    merchantRequestId: string | null;
    resultCode: number | null;
    rawPayload: unknown;
    sourceIp: string | null;
    isDuplicate: boolean;
    receivedAt: string;
  }>;
}

export interface AdminSessionRow {
  id: string;
  transactionId: string | null;
  macAddress: string;
  ipAddress: string | null;
  routerUsername: string;
  routerProfileName: string;
  routerUserId: string | null;
  durationMinutes: number;
  status: 'PROVISIONING' | 'ACTIVE' | 'EXPIRED' | 'REVOKED';
  isOnline?: boolean;
  lastSeenAt?: string | null;
  startsAt: string | null;
  expiresAt: string | null;
  endedAt: string | null;
  revokeReason?: string | null;
  provisionAttempts: number;
  provisionError: string | null;
  createdAt: string;
  customer?: { id: string; phone: string } | null;
  package?: { id: string; code: string; name: string } | null;
  router?: { id: string; name: string } | null;
  transaction?: {
    id: string;
    status: string;
    amountKes: number;
    mpesaReceiptNumber: string | null;
  } | null;
}

export interface AdminRouterRow {
  id: string;
  name: string;
  nasIdentifier: string | null;
  siteId: string | null;
  driver: 'mock' | 'mikrotik' | 'radius';
  host: string;
  port: number;
  username: string | null;
  hasPassword: boolean;
  hasRadiusSecret?: boolean;
  useTls: boolean;
  hotspotServer: string;
  location: string | null;
  isActive: boolean;
  status: string;
  identity: string | null;
  latencyMs: number | null;
  activeUsersCount: number | null;
  profilesCount: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type VoucherSource = 'ADMIN_BATCH' | 'PAYMENT';
export type VoucherStatus =
  | 'UNUSED'
  | 'ACTIVE'
  | 'REDEEMED'
  | 'EXPIRED'
  | 'REVOKED'
  | 'REPLACED'
  | 'CANCELLED';

export interface AdminVoucherRow {
  id: string;
  source: VoucherSource;
  batchId: string | null;
  codePrefix: string;
  codeLast4?: string;
  maskedCode: string;
  status: VoucherStatus;
  issuedAt: string;
  expiresAt: string | null;
  redeemedAt: string | null;
  redeemedByMac: string | null;
  boundSessionId?: string | null;
  boundMacAddress?: string | null;
  boundPhone?: string | null;
  transactionId?: string | null;
  revokedAt?: string | null;
  revokedReason?: string | null;
  createdById: string | null;
  createdAt: string;
  package: {
    id: string;
    code: string;
    name: string;
    priceKes: number;
    durationMinutes: number;
  } | null;
  transaction?: {
    id: string;
    mpesaReceiptNumber: string | null;
    amountKes: number;
    phone: string;
  } | null;
  boundSession?: {
    id: string;
    status: string;
    macAddress: string;
    expiresAt: string | null;
  } | null;
}

export interface VoucherBatchCreated {
  batchId: string;
  package: { id: string; code: string; name: string; priceKes: number; durationMinutes: number };
  quantity: number;
  expiresAt: string | null;
  createdAt: string;
  codes: string[];
}

export interface ReportsData {
  range: { from: string; to: string; routerId: string | null };
  summary: {
    totalRevenueKes: number;
    paidCount: number;
    failedCount: number;
    pendingCount: number;
    successRatePercent: number;
    avgTransactionKes: number;
  };
  byDay: Array<{
    date: string;
    label: string;
    revenueKes: number;
    paidCount: number;
    failedCount: number;
    pendingCount: number;
  }>;
  byPackage: Array<{
    packageId: string;
    code: string;
    name: string;
    revenueKes: number;
    paidCount: number;
    failedCount: number;
  }>;
  byRouter: Array<{
    routerId: string | null;
    routerName: string;
    revenueKes: number;
    paidCount: number;
    failedCount: number;
  }>;
}

export interface AdminAuditLogRow {
  id: string;
  adminId: string | null;
  adminEmail: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  metadata: Record<string, unknown> | null;
  ipAddress: string | null;
  createdAt: string;
}

export interface DeviceSwitchAuditRow {
  id: string;
  sessionId: string;
  transactionId: string | null;
  phone: string | null;
  fromMacAddress: string;
  toMacAddress: string;
  ipAddress: string | null;
  verificationMethod: string;
  reason: string | null;
  createdAt: string;
}

export interface StaffAccountRow {
  id: string;
  email: string;
  name: string;
  role: string;
  effectiveRole: EffectiveRole;
  isActive: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface SystemInfo {
  environment: string;
  routerDriver: string;
  mpesaEnv: string;
  mpesaConfigured: boolean;
  workersEnabled: boolean;
  sessionTimeoutMinutes: number;
  portalBrandName: string;
  adminCounts: {
    total: number;
    active: number;
    owners: number;
    staff: number;
  };
}

export type PricingMode = 'FIXED' | 'HOURLY';

export interface PricingSettings {
  id: string;
  showSpeedOnPortal: boolean;
  baseHourlyRateKes: number;
  roundingStepKes: 1 | 5 | 10;
  minimumChargeKes: number;
  buyByHourEnabled: boolean;
  buyByHourMinHours: number;
  buyByHourMaxHours: number;
  buyByHourRouterProfile: string;
  buyByHourDownloadSpeedKbps: number;
  buyByHourUploadSpeedKbps: number;
  buyByHourMaxDevices: number;
  updatedByAdminId: string | null;
  updatedAt: string | null;
}

export interface AdminPackagePricing {
  id: string;
  code: string;
  name: string;
  description: string | null;
  priceKes: number;
  pricingMode: PricingMode;
  discountPercent: number;
  durationMinutes: number;
  dataLimitMb: number | null;
  downloadSpeedKbps: number;
  uploadSpeedKbps: number;
  maxDevices: number;
  routerProfileName: string;
  isActive: boolean;
  sortOrder: number;
  computedHourlyPriceKes?: number;
}

export interface PriceHistoryEntry {
  id: string;
  adminId: string | null;
  adminEmail: string | null;
  adminName: string | null;
  entityType: 'SETTINGS' | 'PACKAGE' | string;
  packageId: string | null;
  packageCode: string | null;
  packageName: string | null;
  summary: string;
  oldValues: Record<string, unknown>;
  newValues: Record<string, unknown>;
  createdAt: string;
}

export interface AdminPricingOverview {
  settings: PricingSettings;
  packages: AdminPackagePricing[];
  history: PriceHistoryEntry[];
  historyPagination?: PaginationMeta;
  changesCount?: number;
}

export interface StatsSummary {
  range: { from: string | null; to: string | null };
  today: {
    date: string;
    revenueKes: number;
    successfulPayments: number;
    pendingPayments: number;
    failedPayments: number;
  };
  thisWeek: {
    revenueKes: number;
    successfulPayments: number;
    failedPayments: number;
    pendingPayments: number;
  };
  last7Days: DayRevenuePoint[];
  routers: { total: number; online: number; offline: number };
  revenue: { totalKes: number; paidTransactions: number };
  transactions: {
    total: number;
    pending: number;
    paid: number;
    failed: number;
    conversionRatePercent: number;
  };
  sessions: {
    liveActive: number;
    provisioning: number;
    active: number;
    expired: number;
    revoked: number;
  };
}

export type TetherAction =
  | 'WARNED'
  | 'SUSPENDED'
  | 'BLOCKED'
  | 'RESTORED'
  | 'FLAGGED_REVIEW'
  | 'FLAG_CLEARED';

export interface TetherPolicySummary {
  mode: 'off' | 'warn' | 'suspend' | 'block';
  monitorIntervalMs: number;
  addressListName: string;
  ttlValues: number[];
  suspendCooldownSeconds: number;
  strikesBeforeReview: number;
  countSuspendedTime: boolean;
  notifySms: boolean;
}

export interface TetherEventRow {
  id: string;
  sessionId: string;
  routerId: string | null;
  macAddress: string;
  ipAddress: string | null;
  policy: string;
  action: TetherAction;
  strikeNumber: number;
  detectedAt: string;
  restoredAt: string | null;
  details: Record<string, unknown> | null;
  router?: { id: string; name: string } | null;
  session?: {
    id: string;
    status: string;
    macAddress: string;
    tetherStrikes: number;
    isSuspendedForTether: boolean;
    flaggedForReview: boolean;
    customer?: { id: string; phone: string } | null;
    package?: { id: string; code: string; name: string } | null;
  } | null;
}

export interface FlaggedSessionRow {
  id: string;
  transactionId: string | null;
  macAddress: string;
  ipAddress: string | null;
  routerUsername: string;
  status: 'PROVISIONING' | 'ACTIVE' | 'EXPIRED' | 'REVOKED';
  isOnline: boolean;
  startsAt: string | null;
  expiresAt: string | null;
  tetherStrikes: number;
  isSuspendedForTether: boolean;
  tetherSuspendedAt: string | null;
  tetherSuspendedUntil: string | null;
  flaggedForReview: boolean;
  flaggedReason: string | null;
  flaggedAt: string | null;
  customer?: { id: string; phone: string } | null;
  package?: { id: string; code: string; name: string } | null;
  router?: { id: string; name: string } | null;
}

export type SmsCategory =
  | 'RECEIPT'
  | 'VOUCHER_CODE'
  | 'EXPIRY_REMINDER'
  | 'SESSION_EXPIRED'
  | 'DEVICE_SWITCH_OTP'
  | 'TETHER_WARNING'
  | 'TEST';

export type SmsDeliveryStatus = 'SENT' | 'FAILED' | 'SKIPPED';

export type NotificationLanguage = 'EN' | 'SW';

export interface NotificationSettings {
  id: string;
  smsEnabled: boolean;
  defaultLanguage: NotificationLanguage;
  receiptsEnabled: boolean;
  expiryRemindersEnabled: boolean;
  expiryReminderMinutes: number;
  expirySmsEnabled: boolean;
  otpEnabled: boolean;
  tetherWarningsEnabled: boolean;
  updatedByAdminId: string | null;
  updatedAt: string | null;
}

export interface SmsProviderDiagnostics {
  provider: 'log' | 'africastalking' | 'webhook' | string;
  configured: boolean;
  sandbox: boolean;
  senderId: string | null;
  missing: string[];
}

export interface SmsTemplatePreview {
  category: SmsCategory;
  label: string;
  en: string;
  sw: string;
}

export interface NotificationSettingsOverview {
  settings: NotificationSettings;
  provider: SmsProviderDiagnostics;
  stats: {
    sent24h: number;
    failed24h: number;
    skipped24h: number;
    total: number;
  };
  templates: SmsTemplatePreview[];
}

export interface SmsNotificationLogRow {
  id: string;
  category: SmsCategory;
  language: NotificationLanguage;
  phone: string;
  message: string;
  provider: string;
  status: SmsDeliveryStatus;
  providerMessageId: string | null;
  providerStatusCode: number | null;
  providerStatusText: string | null;
  cost: string | null;
  errorMessage: string | null;
  transactionId: string | null;
  sessionId: string | null;
  sentAt: string | null;
  createdAt: string;
  transaction?: { id: string; mpesaReceiptNumber: string | null; amountKes: number } | null;
  session?: { id: string; macAddress: string; status: string } | null;
}
