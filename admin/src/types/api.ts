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

export interface DayRevenuePoint {
  date: string;
  label: string;
  revenueKes: number;
  successfulPayments: number;
}

export interface StatsSummary {
  range: {
    from: string | null;
    to: string | null;
  };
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
  routers: {
    total: number;
    online: number;
    offline: number;
  };
  revenue: {
    totalKes: number;
    paidTransactions: number;
  };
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

export interface TransactionSummary {
  id: string;
  phone: string;
  macAddress: string;
  amountKes: number;
  status: 'PENDING' | 'PAID' | 'FAILED';
  mpesaReceiptNumber: string | null;
  resultDesc: string | null;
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
  computedHourlyPriceKes: number;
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
  historyPagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  changesCount?: number;
}

export interface ApiEnvelope<T> {
  data: T;
  meta?: {
    page?: number;
    limit?: number;
    total?: number;
    totalPages?: number;
    count?: number;
  };
}
