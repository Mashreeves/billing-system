import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { config } from '../config/index.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { normalizeKenyanPhone } from '../lib/normalizers.js';
import { prisma } from '../lib/prisma.js';
import {
  cacheGetJson,
  cacheSetJson,
  getSessionPresenceSnapshot,
  invalidateDashboardCache,
  removeSessionFromPresenceSnapshot,
} from '../lib/redis.js';
import { createAuthorizeSessionProcessor } from '../jobs/authorize-session.js';
import { jobQueues } from '../jobs/queues.js';
import { normalizeEffectiveRole } from '../middleware/auth.js';
import { realtimeEvents } from '../sockets/index.js';
import { routerManager, routerService } from './router.js';
import { sessionService } from './session.service.js';
import {
  extractVoucherLast4,
  generateSecureVoucherCode,
  hashVoucherCode,
  maskVoucherLast4,
} from '../lib/voucherCrypto.js';

const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HEATMAP_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function toEatDate(date) {
  return new Date(new Date(date).getTime() + EAT_OFFSET_MS);
}

function toEatDateKey(date) {
  return toEatDate(date).toISOString().slice(0, 10);
}

function eatDayStartUtc(eatDateKey) {
  const [y, m, d] = eatDateKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - EAT_OFFSET_MS);
}

function formatDayLabel(eatDateKey) {
  const [y, m, d] = eatDateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function getEatWeekStartKey(date) {
  const eat = toEatDate(date);
  const dow = eat.getUTCDay(); // 0=Sun..6=Sat
  const diffToMonday = dow === 0 ? 6 : dow - 1;
  const monday = new Date(eat.getTime() - diffToMonday * DAY_MS);
  return monday.toISOString().slice(0, 10);
}

function escapeCsvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function calcChangeMetric(current, previous) {
  const curr = Number(current) || 0;
  const prev = Number(previous) || 0;
  const delta = Number((curr - prev).toFixed(2));
  let changePercent = null;
  if (prev === 0) {
    changePercent = curr === 0 ? 0 : 100;
  } else {
    changePercent = Number((((curr - prev) / prev) * 100).toFixed(1));
  }
  return { current: curr, previous: prev, delta, changePercent };
}

function resolveDateRange({ range = '7d', from = null, to = null, now = new Date() } = {}) {
  const todayKey = toEatDateKey(now);
  const todayStart = eatDayStartUtc(todayKey);

  if (range === 'custom' && from && to) {
    const start = new Date(from);
    const end = new Date(to);
    const spanMs = Math.max(HOUR_MS, end.getTime() - start.getTime());
    const prevEnd = new Date(start.getTime());
    const prevStart = new Date(start.getTime() - spanMs);
    return { range: 'custom', start, end, prevStart, prevEnd };
  }

  if (range === 'today') {
    const start = todayStart;
    const end = now;
    const prevStart = new Date(todayStart.getTime() - DAY_MS);
    const prevEnd = new Date(now.getTime() - DAY_MS);
    return { range: 'today', start, end, prevStart, prevEnd };
  }

  if (range === '30d') {
    const startKey = toEatDateKey(new Date(now.getTime() - 29 * DAY_MS));
    const start = eatDayStartUtc(startKey);
    const end = now;
    const spanMs = end.getTime() - start.getTime();
    const prevEnd = new Date(start.getTime());
    const prevStart = new Date(start.getTime() - spanMs);
    return { range: '30d', start, end, prevStart, prevEnd };
  }

  // Default: 7d
  const startKey = toEatDateKey(new Date(now.getTime() - 6 * DAY_MS));
  const start = eatDayStartUtc(startKey);
  const end = now;
  const spanMs = end.getTime() - start.getTime();
  const prevEnd = new Date(start.getTime());
  const prevStart = new Date(start.getTime() - spanMs);
  return { range: '7d', start, end, prevStart, prevEnd };
}

function isSessionOnlineNow(session, nowMs, windowMs) {
  if (!session || session.status !== 'ACTIVE') return false;
  if (session.expiresAt && new Date(session.expiresAt).getTime() <= nowMs) return false;
  if (!session.isOnline || !session.lastSeenAt) return false;
  return nowMs - new Date(session.lastSeenAt).getTime() <= windowMs;
}

function isSessionActiveUnexpired(session, nowMs) {
  if (!session || session.status !== 'ACTIVE') return false;
  if (session.expiresAt && new Date(session.expiresAt).getTime() <= nowMs) return false;
  return true;
}

export function createDashboardService({
  prismaClient = prisma,
  router = routerService,
  manager = null,
  sessions = sessionService,
  queues = jobQueues,
  realtime = realtimeEvents,
  cacheGet = cacheGetJson,
  cacheSet = cacheSetJson,
  presenceGet = getSessionPresenceSnapshot,
  presenceRemove = removeSessionFromPresenceSnapshot,
  invalidateCache = invalidateDashboardCache,
  onlineWindowSeconds = config.dashboard?.onlinePresenceWindowSeconds ?? 90,
  cacheTtlSeconds = config.dashboard?.cacheTtlSeconds ?? 8,
  tetherConfig = config.tether,
  log = logger,
} = {}) {
  const effectiveManager = manager || (router === routerService ? routerManager : null);
  const onlineWindowMs = Math.max(10, Number(onlineWindowSeconds) || 90) * 1000;
  const authorizeProcessor = createAuthorizeSessionProcessor({
    prismaClient,
    router,
    manager: effectiveManager,
    realtime,
    log,
  });

  async function resolveSessionRouter(routerId) {
    if (routerId && effectiveManager?.getRouterById) {
      return effectiveManager.getRouterById(routerId);
    }
    return router;
  }

  async function writeAuditLog({ admin = null, action, targetType, targetId = null, metadata = null, ipAddress = null }) {
    if (!prismaClient.adminAuditLog?.create) return null;
    try {
      return await prismaClient.adminAuditLog.create({
        data: {
          adminId: admin?.id || null,
          adminEmail: admin?.email || null,
          action,
          targetType,
          targetId,
          metadata,
          ipAddress,
        },
      });
    } catch (error) {
      log.warn({ err: error.message, action }, 'Failed to write AdminAuditLog');
      return null;
    }
  }

  async function safeInvalidateCache(reason = 'admin-mutation') {
    if (typeof invalidateCache === 'function') {
      await invalidateCache().catch(() => {});
    }
    if (realtime?.emitAdminUpdate) {
      realtime.emitAdminUpdate({ reason, at: new Date().toISOString() });
    }
  }

  /**
   * Live Overview analytics with exact metric definitions, period-over-period comparisons,
   * charts (revenue series, package sales, peak hours heatmap, new vs returning, funnel),
   * leaderboards, live Online Now preview, and Needs Attention preview.
   * Cached for 5-10 seconds in Redis when available.
   */
  async function getOverview({ range = '7d', from = null, to = null, routerId = null, now = new Date() } = {}) {
    const resolved = resolveDateRange({ range, from, to, now });
    const cacheKey = `admin:dashboard:overview:${resolved.range}:${resolved.range === 'custom' ? resolved.start.toISOString() : ''}:${resolved.range === 'custom' ? resolved.end.toISOString() : ''}:${routerId || 'all'}`;

    if (typeof cacheGet === 'function' && cacheTtlSeconds > 0) {
      const cached = await cacheGet(cacheKey);
      if (cached) {
        return { ...cached, cached: true };
      }
    }

    const nowMs = now.getTime();
    const onlineCutoff = new Date(nowMs - onlineWindowMs);
    const stuckPendingCutoff = new Date(nowMs - 120_000);

    // Standard KPI reference windows (Today, This Week 7d, This Month 30d + their previous windows)
    const todayStart = eatDayStartUtc(toEatDateKey(now));
    const yesterdayStart = new Date(todayStart.getTime() - DAY_MS);
    const yesterdayEnd = new Date(nowMs - DAY_MS);
    const weekStart = eatDayStartUtc(toEatDateKey(new Date(nowMs - 6 * DAY_MS)));
    const prevWeekStart = new Date(weekStart.getTime() - 7 * DAY_MS);
    const monthStart = eatDayStartUtc(toEatDateKey(new Date(nowMs - 29 * DAY_MS)));
    const prevMonthStart = new Date(monthStart.getTime() - 30 * DAY_MS);

    const earliestTxFetch = new Date(
      Math.min(prevMonthStart.getTime(), resolved.prevStart.getTime()),
    );

    const txRouterFilter = routerId ? { routerId } : {};
    const sessRouterFilter = routerId ? { routerId } : {};

    const last24h = new Date(nowMs - DAY_MS);
    const hasVoucherCount = Boolean(prismaClient.voucher?.count);
    const hasSecurityEventCount = Boolean(prismaClient.voucherSecurityEvent?.count);

    const [
      totalUsers,
      allPaidFirstTxRows,
      windowTransactions,
      activeSessions,
      expiredSessionsCount,
      revokedSessionsCount,
      paidNotConnectedRows,
      stuckPendingCount,
      totalPendingCount,
      routersRows,
      periodSessions,
      prevPeriodSessions,
      flaggedForReviewCount,
      suspendedForTetherCount,
      codesIssuedToday,
      paymentIssuedToday,
      batchIssuedToday,
      activeCodesCount,
      unusedBatchCodesCount,
      expiredCodesToday,
      failedRedemptionsToday,
      failedRedemptions24h,
      lockoutsToday,
      lockouts24h,
    ] = await Promise.all([
      prismaClient.customer.count(),
      prismaClient.transaction.findMany({
        where: { status: 'PAID' },
        select: { customerId: true, paidAt: true, createdAt: true },
      }),
      prismaClient.transaction.findMany({
        where: {
          ...txRouterFilter,
          createdAt: { gte: earliestTxFetch, lte: resolved.end },
        },
        select: {
          id: true,
          customerId: true,
          packageId: true,
          routerId: true,
          phone: true,
          macAddress: true,
          amountKes: true,
          status: true,
          paidAt: true,
          createdAt: true,
          package: { select: { id: true, code: true, name: true } },
          session: { select: { id: true, status: true, startsAt: true, expiresAt: true, endedAt: true } },
        },
      }),
      prismaClient.session.findMany({
        where: {
          ...sessRouterFilter,
          status: 'ACTIVE',
          OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
        },
        orderBy: [{ lastSeenAt: 'desc' }, { startsAt: 'desc' }],
        select: {
          id: true,
          transactionId: true,
          customerId: true,
          macAddress: true,
          ipAddress: true,
          routerUsername: true,
          routerId: true,
          status: true,
          isOnline: true,
          lastSeenAt: true,
          startsAt: true,
          expiresAt: true,
          durationMinutes: true,
          customer: { select: { id: true, phone: true } },
          package: { select: { id: true, code: true, name: true } },
          router: { select: { id: true, name: true } },
        },
      }),
      prismaClient.session.count({ where: { ...sessRouterFilter, status: 'EXPIRED' } }),
      prismaClient.session.count({ where: { ...sessRouterFilter, status: 'REVOKED' } }),
      prismaClient.transaction.findMany({
        where: {
          ...txRouterFilter,
          status: 'PAID',
          OR: [{ session: null }, { session: { status: 'PROVISIONING' } }],
        },
        orderBy: { createdAt: 'asc' },
        take: 200,
        select: {
          id: true,
          phone: true,
          macAddress: true,
          amountKes: true,
          mpesaReceiptNumber: true,
          paidAt: true,
          createdAt: true,
          attentionNote: true,
          package: { select: { id: true, code: true, name: true } },
          session: {
            select: {
              id: true,
              status: true,
              provisionAttempts: true,
              provisionError: true,
            },
          },
        },
      }),
      prismaClient.transaction.count({
        where: {
          ...txRouterFilter,
          status: 'PENDING',
          createdAt: { lte: stuckPendingCutoff },
        },
      }),
      prismaClient.transaction.count({
        where: { ...txRouterFilter, status: 'PENDING' },
      }),
      prismaClient.router
        ? prismaClient.router.findMany({
            orderBy: { createdAt: 'asc' },
            select: { id: true, name: true, driver: true, isActive: true, lastStatus: true, lastError: true, lastCheckedAt: true },
          })
        : Promise.resolve([]),
      prismaClient.session.findMany({
        where: {
          ...sessRouterFilter,
          createdAt: { gte: resolved.start, lte: resolved.end },
        },
        select: { id: true, durationMinutes: true, startsAt: true, endedAt: true },
      }),
      prismaClient.session.findMany({
        where: {
          ...sessRouterFilter,
          createdAt: { gte: resolved.prevStart, lt: resolved.prevEnd },
        },
        select: { id: true, durationMinutes: true, startsAt: true, endedAt: true },
      }),
      prismaClient.session.count({
        where: { ...sessRouterFilter, flaggedForReview: true },
      }),
      prismaClient.session.count({
        where: { ...sessRouterFilter, status: 'ACTIVE', isSuspendedForTether: true },
      }),
      hasVoucherCount
        ? prismaClient.voucher.count({ where: { issuedAt: { gte: todayStart } } }).catch(() => 0)
        : Promise.resolve(0),
      hasVoucherCount
        ? prismaClient.voucher
            .count({ where: { source: 'PAYMENT', issuedAt: { gte: todayStart } } })
            .catch(() => 0)
        : Promise.resolve(0),
      hasVoucherCount
        ? prismaClient.voucher
            .count({ where: { source: 'ADMIN_BATCH', issuedAt: { gte: todayStart } } })
            .catch(() => 0)
        : Promise.resolve(0),
      hasVoucherCount
        ? prismaClient.voucher
            .count({
              where: {
                status: 'ACTIVE',
                OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      hasVoucherCount
        ? prismaClient.voucher
            .count({
              where: {
                source: 'ADMIN_BATCH',
                status: 'UNUSED',
                OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      hasVoucherCount
        ? prismaClient.voucher
            .count({
              where: {
                status: 'EXPIRED',
                updatedAt: { gte: todayStart },
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      hasSecurityEventCount
        ? prismaClient.voucherSecurityEvent
            .count({ where: { eventType: 'FAILED_REDEEM', createdAt: { gte: todayStart } } })
            .catch(() => 0)
        : Promise.resolve(0),
      hasSecurityEventCount
        ? prismaClient.voucherSecurityEvent
            .count({ where: { eventType: 'FAILED_REDEEM', createdAt: { gte: last24h } } })
            .catch(() => 0)
        : Promise.resolve(0),
      hasSecurityEventCount
        ? prismaClient.voucherSecurityEvent
            .count({ where: { eventType: 'LOCKOUT_TRIGGERED', createdAt: { gte: todayStart } } })
            .catch(() => 0)
        : Promise.resolve(0),
      hasSecurityEventCount
        ? prismaClient.voucherSecurityEvent
            .count({ where: { eventType: 'LOCKOUT_TRIGGERED', createdAt: { gte: last24h } } })
            .catch(() => 0)
        : Promise.resolve(0),
    ]);

    // First PAID timestamp per customer across all history (for New Users & New vs Returning)
    const firstPaidMsByCustomer = new Map();
    for (const row of allPaidFirstTxRows) {
      if (!row.customerId) continue;
      const ts = new Date(row.paidAt || row.createdAt).getTime();
      const existing = firstPaidMsByCustomer.get(row.customerId);
      if (existing === undefined || ts < existing) {
        firstPaidMsByCustomer.set(row.customerId, ts);
      }
    }

    const startMs = resolved.start.getTime();
    const endMs = resolved.end.getTime();
    const prevStartMs = resolved.prevStart.getTime();
    const prevEndMs = resolved.prevEnd.getTime();

    let newUsersCurrent = 0;
    let newUsersPrev = 0;
    for (const firstTs of firstPaidMsByCustomer.values()) {
      if (firstTs >= startMs && firstTs <= endMs) newUsersCurrent += 1;
      else if (firstTs >= prevStartMs && firstTs < prevEndMs) newUsersPrev += 1;
    }

    // Standard revenue windows
    let revToday = 0;
    let revYesterday = 0;
    let revWeek = 0;
    let revPrevWeek = 0;
    let revMonth = 0;
    let revPrevMonth = 0;

    // Selected range & previous range metrics
    let periodRev = 0;
    let prevPeriodRev = 0;
    let paidCurrent = 0;
    let paidPrev = 0;
    let failedCurrent = 0;
    let failedPrev = 0;
    let pendingCurrent = 0;
    let pendingPrev = 0;
    let stkStartedCurrent = 0;
    let connectedCurrent = 0;

    const payingCustomersCurrent = new Set();
    const payingCustomersPrev = new Set();
    const newCustomerSet = new Set();
    const returningCustomerSet = new Set();
    let newRevenueKes = 0;
    let returningRevenueKes = 0;

    const pkgSalesMap = new Map();
    const customerSpendMap = new Map();

    // Peak hours heatmap: 7 days (Mon=0..Sun=6) x 24 hours (EAT)
    const heatmapMatrix = HEATMAP_DAYS.map((dayLabel, dayIndex) => ({
      dayIndex,
      dayLabel,
      hours: Array.from({ length: 24 }, () => 0),
    }));

    // Time series buckets for revenue over time
    const spanDays = Math.ceil((endMs - startMs) / DAY_MS);
    const granularity = resolved.range === 'today' || spanDays <= 2 ? 'hour' : spanDays > 45 ? 'week' : 'day';
    const seriesBuckets = new Map();

    if (granularity === 'hour') {
      const baseDayKey = toEatDateKey(resolved.start);
      const baseStart = eatDayStartUtc(baseDayKey);
      for (let h = 0; h < 24; h += 1) {
        const key = `${baseDayKey}T${String(h).padStart(2, '0')}`;
        const label = `${String(h).padStart(2, '0')}:00`;
        const ts = baseStart.getTime() + h * HOUR_MS;
        if (ts <= endMs + HOUR_MS) {
          seriesBuckets.set(key, { key, label, revenueKes: 0, paidCount: 0, failedCount: 0 });
        }
      }
    } else if (granularity === 'day') {
      let cursor = eatDayStartUtc(toEatDateKey(resolved.start)).getTime();
      const endDayMs = eatDayStartUtc(toEatDateKey(resolved.end)).getTime();
      while (cursor <= endDayMs) {
        const key = toEatDateKey(new Date(cursor));
        seriesBuckets.set(key, { key, label: formatDayLabel(key), revenueKes: 0, paidCount: 0, failedCount: 0 });
        cursor += DAY_MS;
      }
    } else {
      let cursor = eatDayStartUtc(getEatWeekStartKey(resolved.start)).getTime();
      const endWeekMs = eatDayStartUtc(getEatWeekStartKey(resolved.end)).getTime();
      while (cursor <= endWeekMs) {
        const key = toEatDateKey(new Date(cursor));
        seriesBuckets.set(key, { key, label: `Wk ${formatDayLabel(key)}`, revenueKes: 0, paidCount: 0, failedCount: 0 });
        cursor += 7 * DAY_MS;
      }
    }

    for (const tx of windowTransactions) {
      const createdMs = new Date(tx.createdAt).getTime();
      const effectiveMs = tx.status === 'PAID' && tx.paidAt ? new Date(tx.paidAt).getTime() : createdMs;
      const amt = Number(tx.amountKes) || 0;

      if (tx.status === 'PAID') {
        if (effectiveMs >= todayStart.getTime() && effectiveMs <= nowMs) revToday += amt;
        else if (effectiveMs >= yesterdayStart.getTime() && effectiveMs <= yesterdayEnd.getTime()) revYesterday += amt;

        if (effectiveMs >= weekStart.getTime() && effectiveMs <= nowMs) revWeek += amt;
        else if (effectiveMs >= prevWeekStart.getTime() && effectiveMs < weekStart.getTime()) revPrevWeek += amt;

        if (effectiveMs >= monthStart.getTime() && effectiveMs <= nowMs) revMonth += amt;
        else if (effectiveMs >= prevMonthStart.getTime() && effectiveMs < monthStart.getTime()) revPrevMonth += amt;
      }

      // Selected period
      if (createdMs >= startMs && createdMs <= endMs) {
        stkStartedCurrent += 1;

        const bucketKey =
          granularity === 'hour'
            ? `${toEatDateKey(tx.createdAt)}T${String(toEatDate(tx.createdAt).getUTCHours()).padStart(2, '0')}`
            : granularity === 'week'
              ? getEatWeekStartKey(tx.createdAt)
              : toEatDateKey(tx.createdAt);
        const bucket = seriesBuckets.get(bucketKey);

        if (tx.status === 'PAID') {
          periodRev += amt;
          paidCurrent += 1;
          if (tx.customerId) payingCustomersCurrent.add(tx.customerId);
          if (bucket) {
            bucket.revenueKes += amt;
            bucket.paidCount += 1;
          }

          if (tx.session && ['ACTIVE', 'EXPIRED', 'REVOKED'].includes(tx.session.status)) {
            connectedCurrent += 1;
          }

          // Peak hours heatmap (Mon=0..Sun=6 in EAT)
          const eatDt = toEatDate(tx.paidAt || tx.createdAt);
          const jsDow = eatDt.getUTCDay();
          const monIndex = jsDow === 0 ? 6 : jsDow - 1;
          const hr = eatDt.getUTCHours();
          heatmapMatrix[monIndex].hours[hr] += 1;

          // New vs Returning customer breakdown
          const firstTs = firstPaidMsByCustomer.get(tx.customerId);
          if (firstTs !== undefined && firstTs >= startMs && firstTs <= endMs) {
            if (tx.customerId) newCustomerSet.add(tx.customerId);
            newRevenueKes += amt;
          } else {
            if (tx.customerId) returningCustomerSet.add(tx.customerId);
            returningRevenueKes += amt;
          }

          // Sales by package
          const pkgId = tx.package?.id || tx.packageId || 'unknown';
          const pkgEntry = pkgSalesMap.get(pkgId) || {
            packageId: pkgId,
            code: tx.package?.code || 'PKG',
            name: tx.package?.name || 'Package',
            revenueKes: 0,
            count: 0,
          };
          pkgEntry.revenueKes += amt;
          pkgEntry.count += 1;
          pkgSalesMap.set(pkgId, pkgEntry);

          // Top customers by spend
          if (tx.customerId) {
            const custEntry = customerSpendMap.get(tx.customerId) || {
              customerId: tx.customerId,
              phone: tx.phone,
              totalSpentKes: 0,
              paidCount: 0,
              lastPaidAt: null,
            };
            custEntry.totalSpentKes += amt;
            custEntry.paidCount += 1;
            const paidIso = new Date(tx.paidAt || tx.createdAt).toISOString();
            if (!custEntry.lastPaidAt || paidIso > custEntry.lastPaidAt) {
              custEntry.lastPaidAt = paidIso;
            }
            customerSpendMap.set(tx.customerId, custEntry);
          }
        } else if (tx.status === 'FAILED') {
          failedCurrent += 1;
          if (bucket) bucket.failedCount += 1;
        } else if (tx.status === 'PENDING') {
          pendingCurrent += 1;
        }
      } else if (createdMs >= prevStartMs && createdMs < prevEndMs) {
        if (tx.status === 'PAID') {
          prevPeriodRev += amt;
          paidPrev += 1;
          if (tx.customerId) payingCustomersPrev.add(tx.customerId);
        } else if (tx.status === 'FAILED') {
          failedPrev += 1;
        } else if (tx.status === 'PENDING') {
          pendingPrev += 1;
        }
      }
    }

    const settledCurrent = paidCurrent + failedCurrent;
    const settledPrev = paidPrev + failedPrev;
    const successRateCurrent =
      settledCurrent > 0 ? Number(((paidCurrent / settledCurrent) * 100).toFixed(1)) : 0;
    const successRatePrev =
      settledPrev > 0 ? Number(((paidPrev / settledPrev) * 100).toFixed(1)) : 0;

    const arpuCurrent =
      payingCustomersCurrent.size > 0
        ? Math.round(periodRev / payingCustomersCurrent.size)
        : 0;
    const arpuPrev =
      payingCustomersPrev.size > 0 ? Math.round(prevPeriodRev / payingCustomersPrev.size) : 0;

    const avgMinutes = (rows) => {
      if (!rows.length) return 0;
      const totalMins = rows.reduce((sum, s) => sum + (Number(s.durationMinutes) || 0), 0);
      return Math.round(totalMins / rows.length);
    };
    const avgSessCurrent = avgMinutes(periodSessions);
    const avgSessPrev = avgMinutes(prevPeriodSessions);

    // Exact presence partition: Online Now (ACTIVE & seen within 90s) vs Paid But Offline (ACTIVE & not seen within 90s)
    const onlineSessions = [];
    let paidButOfflineCount = 0;
    for (const sess of activeSessions) {
      if (isSessionOnlineNow(sess, nowMs, onlineWindowMs)) {
        const remainingSeconds = sess.expiresAt
          ? Math.max(0, Math.floor((new Date(sess.expiresAt).getTime() - nowMs) / 1000))
          : null;
        onlineSessions.push({
          sessionId: sess.id,
          phone: sess.customer?.phone || null,
          macAddress: sess.macAddress,
          ipAddress: sess.ipAddress || null,
          packageName: sess.package?.name || null,
          packageCode: sess.package?.code || null,
          routerName: sess.router?.name || (router.driverName === 'mock' ? 'Local Mock Router' : 'Default Router'),
          expiresAt: sess.expiresAt,
          remainingSeconds,
          lastSeenAt: sess.lastSeenAt,
        });
      } else {
        paidButOfflineCount += 1;
      }
    }

    // Paid but not connected queue
    const paidNotConnectedItems = paidNotConnectedRows.map((tx) => {
      const refTime = new Date(tx.paidAt || tx.createdAt).getTime();
      const waitingSeconds = Math.max(0, Math.floor((nowMs - refTime) / 1000));
      return {
        transactionId: tx.id,
        sessionId: tx.session?.id || null,
        sessionStatus: tx.session?.status || null,
        phone: tx.phone,
        macAddress: tx.macAddress,
        amountKes: tx.amountKes,
        mpesaReceiptNumber: tx.mpesaReceiptNumber,
        packageName: tx.package?.name || null,
        waitingSeconds,
        overTwoMinutes: waitingSeconds > 120,
        provisionAttempts: tx.session?.provisionAttempts ?? 0,
        provisionError: tx.session?.provisionError || null,
        attentionNote: tx.attentionNote || null,
        paidAt: tx.paidAt || tx.createdAt,
      };
    });
    const overTwoMinutesCount = paidNotConnectedItems.filter((i) => i.overTwoMinutes).length;
    const failedProvisioningCount = paidNotConnectedItems.filter(
      (i) => Boolean(i.provisionError) || i.provisionAttempts > 0,
    ).length;

    // Router online/offline summary
    let routersOnline = 0;
    let routersOffline = 0;
    let routersTotal = routersRows.length;
    const routerFilterOptions = [];
    if (routersRows.length > 0) {
      for (const r of routersRows) {
        const status = r.lastStatus || (r.driver === 'mock' ? 'ONLINE' : 'UNKNOWN');
        if (status === 'ONLINE') routersOnline += 1;
        else if (status === 'OFFLINE') routersOffline += 1;
        routerFilterOptions.push({ id: r.id, name: r.name, status, driver: r.driver });
      }
    } else {
      const live = await router.getStatus().catch(() => null);
      if (live) {
        routersTotal = 1;
        routersOnline = live.connected ? 1 : 0;
        routersOffline = live.connected ? 0 : 1;
      }
    }

    const salesByPackage = [...pkgSalesMap.values()]
      .sort((a, b) => b.revenueKes - a.revenueKes)
      .map((item) => ({
        ...item,
        sharePercent:
          periodRev > 0 ? Number(((item.revenueKes / periodRev) * 100).toFixed(1)) : 0,
      }));

    const topCustomers = [...customerSpendMap.values()]
      .sort((a, b) => b.totalSpentKes - a.totalSpentKes)
      .slice(0, 10);

    let heatmapMax = 0;
    for (const row of heatmapMatrix) {
      for (const c of row.hours) {
        if (c > heatmapMax) heatmapMax = c;
      }
    }

    const result = {
      generatedAt: now.toISOString(),
      cached: false,
      onlineWindowSeconds: Math.round(onlineWindowMs / 1000),
      range: {
        preset: resolved.range,
        from: resolved.start.toISOString(),
        to: resolved.end.toISOString(),
        routerId: routerId || null,
      },
      kpis: {
        revenueToday: calcChangeMetric(revToday, revYesterday),
        revenueWeek: calcChangeMetric(revWeek, revPrevWeek),
        revenueMonth: calcChangeMetric(revMonth, revPrevMonth),
        periodRevenue: calcChangeMetric(periodRev, prevPeriodRev),
        successfulPayments: calcChangeMetric(paidCurrent, paidPrev),
        failedPayments: calcChangeMetric(failedCurrent, failedPrev),
        paymentSuccessRate: calcChangeMetric(successRateCurrent, successRatePrev),
        totalUsers,
        newUsers: calcChangeMetric(newUsersCurrent, newUsersPrev),
        onlineNow: onlineSessions.length,
        paidButOffline: paidButOfflineCount,
        paidButNotConnected: paidNotConnectedItems.length,
        paidButNotConnectedOver2m: overTwoMinutesCount,
        pendingPayments: totalPendingCount,
        pendingInPeriod: calcChangeMetric(pendingCurrent, pendingPrev),
        expiredSessions: expiredSessionsCount,
        revokedSessions: revokedSessionsCount,
        flaggedForReview: flaggedForReviewCount,
        suspendedForTether: suspendedForTetherCount,
        routersOnline: {
          online: routersOnline,
          offline: routersOffline,
          total: routersTotal,
        },
        arpuKes: calcChangeMetric(arpuCurrent, arpuPrev),
        avgSessionMinutes: calcChangeMetric(avgSessCurrent, avgSessPrev),
        vouchers: {
          issuedToday: codesIssuedToday,
          paymentIssuedToday,
          batchIssuedToday,
          activeCodes: activeCodesCount,
          unusedBatchCodes: unusedBatchCodesCount,
          expiredToday: expiredCodesToday,
          failedRedemptionsToday,
          failedRedemptions24h,
          lockoutsToday,
          lockouts24h,
        },
      },
      charts: {
        revenueSeries: {
          granularity,
          points: [...seriesBuckets.values()],
        },
        salesByPackage,
        peakHoursHeatmap: {
          maxCount: heatmapMax,
          rows: heatmapMatrix,
        },
        newVsReturning: {
          newCustomers: newCustomerSet.size,
          returningCustomers: returningCustomerSet.size,
          newRevenueKes,
          returningRevenueKes,
        },
        paymentFunnel: {
          stkStarted: stkStartedCurrent,
          paid: paidCurrent,
          connected: connectedCurrent,
          paidRatePercent:
            stkStartedCurrent > 0
              ? Number(((paidCurrent / stkStartedCurrent) * 100).toFixed(1))
              : 0,
          connectedRatePercent:
            paidCurrent > 0 ? Number(((connectedCurrent / paidCurrent) * 100).toFixed(1)) : 0,
        },
      },
      topPackages: salesByPackage.slice(0, 5),
      topCustomers,
      onlineNowPreview: onlineSessions.slice(0, 8),
      needsAttentionPreview: {
        paidNotConnectedCount: paidNotConnectedItems.length,
        overTwoMinutesCount,
        failedProvisioningCount,
        offlineRoutersCount: routersOffline,
        stuckPendingCount,
        flaggedForReviewCount,
        voucherLockouts24h: lockouts24h,
        items: paidNotConnectedItems.slice(0, 8),
      },
      routers: routerFilterOptions,
      onlineCutoffIso: onlineCutoff.toISOString(),
    };

    if (typeof cacheSet === 'function' && cacheTtlSeconds > 0) {
      await cacheSet(cacheKey, result, cacheTtlSeconds);
    }

    return result;
  }

  /**
   * Searchable Users list with exact status classification:
   *   online | paid_offline | paid_not_connected | expired | never_paid
   */
  async function listUsers({ search = '', status = 'all', page = 1, limit = 20, now = new Date() } = {}) {
    const nowMs = now.getTime();
    const trimmed = String(search || '').trim();
    const normalizedPhone = trimmed ? normalizeKenyanPhone(trimmed) : null;

    const where = {};
    if (trimmed) {
      const orClauses = [
        { phone: { contains: trimmed, mode: 'insensitive' } },
        { lastMacAddress: { contains: trimmed, mode: 'insensitive' } },
        { transactions: { some: { mpesaReceiptNumber: { contains: trimmed, mode: 'insensitive' } } } },
        { sessions: { some: { macAddress: { contains: trimmed, mode: 'insensitive' } } } },
      ];
      if (normalizedPhone && normalizedPhone !== trimmed) {
        orClauses.push({ phone: { contains: normalizedPhone, mode: 'insensitive' } });
      }
      where.OR = orClauses;
    }

    const customers = await prismaClient.customer.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        transactions: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            amountKes: true,
            status: true,
            mpesaReceiptNumber: true,
            paidAt: true,
            createdAt: true,
            session: { select: { id: true, status: true } },
          },
        },
        sessions: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            status: true,
            macAddress: true,
            isOnline: true,
            lastSeenAt: true,
            startsAt: true,
            expiresAt: true,
            endedAt: true,
            package: { select: { id: true, code: true, name: true } },
          },
        },
      },
    });

    const classified = [];
    for (const c of customers) {
      const paidTxs = c.transactions.filter((t) => t.status === 'PAID');
      const totalSpentKes = paidTxs.reduce((sum, t) => sum + (Number(t.amountKes) || 0), 0);

      const onlineSess = c.sessions.find((s) => isSessionOnlineNow(s, nowMs, onlineWindowMs)) || null;
      const activeSess = c.sessions.find((s) => isSessionActiveUnexpired(s, nowMs)) || null;
      const hasPaidNotConnected = paidTxs.some(
        (t) => !t.session || t.session.status === 'PROVISIONING',
      );

      let computedStatus = 'never_paid';
      if (onlineSess) {
        computedStatus = 'online';
      } else if (hasPaidNotConnected) {
        computedStatus = 'paid_not_connected';
      } else if (activeSess) {
        computedStatus = 'paid_offline';
      } else if (paidTxs.length > 0 || c.sessions.length > 0) {
        computedStatus = 'expired';
      }

      if (status && status !== 'all' && computedStatus !== status) {
        continue;
      }

      let lastSeenAt = null;
      for (const s of c.sessions) {
        const candidate = s.lastSeenAt || s.startsAt || s.endedAt;
        if (candidate && (!lastSeenAt || new Date(candidate) > new Date(lastSeenAt))) {
          lastSeenAt = candidate;
        }
      }

      classified.push({
        id: c.id,
        phone: c.phone,
        lastMacAddress: c.lastMacAddress,
        isBlocked: Boolean(c.isBlocked),
        createdAt: c.createdAt,
        computedStatus,
        totalSpentKes,
        paidCount: paidTxs.length,
        totalTransactions: c.transactions.length,
        lastSeenAt,
        lastReceipt: paidTxs[0]?.mpesaReceiptNumber || null,
        activeSession: activeSess
          ? {
              id: activeSess.id,
              status: activeSess.status,
              isOnline: Boolean(onlineSess),
              macAddress: activeSess.macAddress,
              expiresAt: activeSess.expiresAt,
              packageName: activeSess.package?.name || null,
            }
          : null,
      });
    }

    const total = classified.length;
    const skip = (page - 1) * limit;
    const items = classified.slice(skip, skip + limit);

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async function getUserDetail(customerId, { now = new Date() } = {}) {
    const customer = await prismaClient.customer.findUnique({
      where: { id: customerId },
      include: {
        transactions: {
          orderBy: { createdAt: 'desc' },
          take: 50,
          include: {
            package: { select: { id: true, code: true, name: true, durationMinutes: true } },
            session: { select: { id: true, status: true, startsAt: true, expiresAt: true } },
          },
        },
        sessions: {
          orderBy: { createdAt: 'desc' },
          take: 50,
          include: {
            package: { select: { id: true, code: true, name: true } },
            router: { select: { id: true, name: true } },
          },
        },
      },
    });

    if (!customer) {
      throw new NotFoundError('Customer not found');
    }

    const nowMs = now.getTime();
    const paidTxs = customer.transactions.filter((t) => t.status === 'PAID');
    const totalSpentKes = paidTxs.reduce((sum, t) => sum + (Number(t.amountKes) || 0), 0);
    const onlineSess = customer.sessions.find((s) => isSessionOnlineNow(s, nowMs, onlineWindowMs)) || null;
    const activeSess = customer.sessions.find((s) => isSessionActiveUnexpired(s, nowMs)) || null;
    const hasPaidNotConnected = paidTxs.some((t) => !t.session || t.session.status === 'PROVISIONING');

    let computedStatus = 'never_paid';
    if (onlineSess) computedStatus = 'online';
    else if (hasPaidNotConnected) computedStatus = 'paid_not_connected';
    else if (activeSess) computedStatus = 'paid_offline';
    else if (paidTxs.length > 0 || customer.sessions.length > 0) computedStatus = 'expired';

    let lastSeenAt = null;
    for (const s of customer.sessions) {
      const candidate = s.lastSeenAt || s.startsAt || s.endedAt;
      if (candidate && (!lastSeenAt || new Date(candidate) > new Date(lastSeenAt))) {
        lastSeenAt = candidate;
      }
    }

    return {
      id: customer.id,
      phone: customer.phone,
      lastMacAddress: customer.lastMacAddress,
      isBlocked: Boolean(customer.isBlocked),
      createdAt: customer.createdAt,
      computedStatus,
      totalSpentKes,
      paidCount: paidTxs.length,
      lastSeenAt,
      transactions: customer.transactions,
      sessions: customer.sessions.map((s) => ({
        ...s,
        onlineNow: isSessionOnlineNow(s, nowMs, onlineWindowMs),
      })),
    };
  }

  /**
   * Live Online Now table: ACTIVE unexpired sessions seen on router within last 90 seconds.
   * Reads the Redis `presence:sessions` snapshot written by router-sync first (O(1) memory filter,
   * zero DB load on hit) and falls back cleanly to PostgreSQL on cache miss or stale snapshot.
   */
  async function listOnlineNow({ routerId = null, search = '', page = 1, limit = 20, now = new Date() } = {}) {
    const nowMs = now.getTime();
    const onlineCutoffMs = nowMs - onlineWindowMs;
    const onlineCutoff = new Date(onlineCutoffMs);
    const trimmed = String(search || '').trim();
    const normalizedPhone = trimmed ? normalizeKenyanPhone(trimmed) : null;
    const defaultRouterLabel = {
      id: null,
      name: router.driverName === 'mock' ? 'Local Mock Router' : 'Default Router',
    };

    // Fast path: read fresh Redis presence snapshot written by router-sync
    if (typeof presenceGet === 'function') {
      const snap = await presenceGet().catch(() => null);
      const snapUpdatedMs = snap?.updatedAt ? new Date(snap.updatedAt).getTime() : 0;
      const isFreshSnapshot =
        Boolean(snap && Array.isArray(snap.sessions)) &&
        Number.isFinite(snapUpdatedMs) &&
        nowMs - snapUpdatedMs <= onlineWindowMs &&
        (snap.sessions.length === 0 || Object.prototype.hasOwnProperty.call(snap.sessions[0], 'router'));

      if (isFreshSnapshot) {
        const needle = trimmed.toLowerCase();
        const phoneNeedle = normalizedPhone ? normalizedPhone.toLowerCase() : '';
        const filtered = snap.sessions
          .filter((s) => {
            if (!s) return false;
            if (routerId && s.routerId !== routerId) return false;
            const lastSeenMs = s.lastSeenAt ? new Date(s.lastSeenAt).getTime() : 0;
            if (!lastSeenMs || lastSeenMs < onlineCutoffMs) return false;
            if (s.expiresAt && new Date(s.expiresAt).getTime() <= nowMs) return false;
            if (needle) {
              const fields = [s.macAddress, s.ipAddress, s.routerUsername, s.phone]
                .filter(Boolean)
                .map((v) => String(v).toLowerCase());
              const matches = fields.some(
                (v) => v.includes(needle) || (phoneNeedle && v.includes(phoneNeedle)),
              );
              if (!matches) return false;
            }
            return true;
          })
          .sort((a, b) => {
            const diff = new Date(b.lastSeenAt || 0).getTime() - new Date(a.lastSeenAt || 0).getTime();
            if (diff !== 0) return diff;
            return new Date(b.startsAt || 0).getTime() - new Date(a.startsAt || 0).getTime();
          });

        const total = filtered.length;
        const skip = (page - 1) * limit;
        const slice = filtered.slice(skip, skip + limit);
        const items = slice.map((s) => ({
          sessionId: s.sessionId,
          transactionId: s.transactionId || null,
          phone: s.phone || null,
          customerId: s.customerId || null,
          macAddress: s.macAddress,
          ipAddress: s.ipAddress || null,
          routerUsername: s.routerUsername,
          package: s.package || null,
          router: s.router || defaultRouterLabel,
          startsAt: s.startsAt || null,
          expiresAt: s.expiresAt || null,
          lastSeenAt: s.lastSeenAt || null,
          bytesIn: s.bytesIn != null ? Number(s.bytesIn) : null,
          bytesOut: s.bytesOut != null ? Number(s.bytesOut) : null,
          acctSessionTime: s.acctSessionTime != null ? Number(s.acctSessionTime) : null,
          remainingSeconds: s.expiresAt
            ? Math.max(0, Math.floor((new Date(s.expiresAt).getTime() - nowMs) / 1000))
            : null,
        }));

        return {
          items,
          source: 'redis',
          pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
          },
        };
      }
    }

    const where = {
      status: 'ACTIVE',
      isOnline: true,
      lastSeenAt: { gte: onlineCutoff },
      OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
      ...(routerId ? { routerId } : {}),
    };

    if (trimmed) {
      const searchOr = [
        { macAddress: { contains: trimmed, mode: 'insensitive' } },
        { ipAddress: { contains: trimmed, mode: 'insensitive' } },
        { routerUsername: { contains: trimmed, mode: 'insensitive' } },
        { customer: { phone: { contains: trimmed, mode: 'insensitive' } } },
      ];
      if (normalizedPhone && normalizedPhone !== trimmed) {
        searchOr.push({ customer: { phone: { contains: normalizedPhone, mode: 'insensitive' } } });
      }
      where.AND = [{ OR: searchOr }];
    }

    const skip = (page - 1) * limit;
    const [rows, total] = await Promise.all([
      prismaClient.session.findMany({
        where,
        orderBy: [{ lastSeenAt: 'desc' }, { startsAt: 'desc' }],
        skip,
        take: limit,
        select: {
          id: true,
          transactionId: true,
          macAddress: true,
          ipAddress: true,
          routerUsername: true,
          status: true,
          isOnline: true,
          lastSeenAt: true,
          bytesIn: true,
          bytesOut: true,
          acctSessionTime: true,
          startsAt: true,
          expiresAt: true,
          durationMinutes: true,
          customer: { select: { id: true, phone: true } },
          package: { select: { id: true, code: true, name: true } },
          router: { select: { id: true, name: true, host: true } },
        },
      }),
      prismaClient.session.count({ where }),
    ]);

    const items = rows.map((s) => ({
      sessionId: s.id,
      transactionId: s.transactionId,
      phone: s.customer?.phone || null,
      customerId: s.customer?.id || null,
      macAddress: s.macAddress,
      ipAddress: s.ipAddress || null,
      routerUsername: s.routerUsername,
      package: s.package,
      router: s.router || defaultRouterLabel,
      startsAt: s.startsAt,
      expiresAt: s.expiresAt,
      lastSeenAt: s.lastSeenAt,
      bytesIn: s.bytesIn != null ? Number(s.bytesIn) : null,
      bytesOut: s.bytesOut != null ? Number(s.bytesOut) : null,
      acctSessionTime: s.acctSessionTime != null ? Number(s.acctSessionTime) : null,
      remainingSeconds: s.expiresAt
        ? Math.max(0, Math.floor((new Date(s.expiresAt).getTime() - nowMs) / 1000))
        : null,
    }));

    return {
      items,
      source: 'postgres',
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Disconnect an online device with mandatory reason + audit log.
   */
  async function disconnectOnlineSession(sessionId, { reason, admin = null, ipAddress = null } = {}) {
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
      throw new BadRequestError('A reason (at least 3 characters) is required to disconnect a device');
    }

    const result = await sessions.revokeSession(sessionId, { reason: cleanReason });

    await prismaClient.session
      .update({
        where: { id: sessionId },
        data: { isOnline: false, revokeReason: cleanReason },
      })
      .catch(() => {});

    if (typeof presenceRemove === 'function') {
      await presenceRemove(sessionId).catch(() => {});
    }

    await writeAuditLog({
      admin,
      action: 'SESSION_DISCONNECTED',
      targetType: 'SESSION',
      targetId: sessionId,
      ipAddress,
      metadata: { reason: cleanReason, revoked: result.revoked, alreadyEnded: result.alreadyEnded },
    });

    await safeInvalidateCache('session-disconnected');
    return { ...result, reason: cleanReason };
  }

  /**
   * Needs Attention operational queues:
   *   - paidNotConnected: PAID tx without ACTIVE session (or PROVISIONING/failed), highlighted > 2 min
   *   - failedProvisioning: PROVISIONING sessions with provisionError or failed attempts
   *   - offlineRouters: active routers marked OFFLINE
   *   - stuckPending: PENDING transactions older than 2 minutes
   */
  async function getNeedsAttention({ routerId = null, now = new Date() } = {}) {
    const nowMs = now.getTime();
    const stuckCutoff = new Date(nowMs - 120_000);
    const txFilter = routerId ? { routerId } : {};

    const [paidRows, stuckPendingRows, offlineRouterRows, flaggedForReviewCount, lockoutEvents] =
      await Promise.all([
      prismaClient.transaction.findMany({
        where: {
          ...txFilter,
          status: 'PAID',
          OR: [{ session: null }, { session: { status: 'PROVISIONING' } }],
        },
        orderBy: { createdAt: 'asc' },
        take: 200,
        select: {
          id: true,
          phone: true,
          macAddress: true,
          ipAddress: true,
          amountKes: true,
          mpesaReceiptNumber: true,
          paidAt: true,
          createdAt: true,
          attentionNote: true,
          package: { select: { id: true, code: true, name: true, durationMinutes: true } },
          router: { select: { id: true, name: true } },
          session: {
            select: {
              id: true,
              status: true,
              provisionAttempts: true,
              provisionError: true,
              updatedAt: true,
            },
          },
        },
      }),
      prismaClient.transaction.findMany({
        where: {
          ...txFilter,
          status: 'PENDING',
          createdAt: { lte: stuckCutoff },
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
        select: {
          id: true,
          phone: true,
          macAddress: true,
          amountKes: true,
          checkoutRequestId: true,
          createdAt: true,
          package: { select: { id: true, code: true, name: true } },
        },
      }),
      prismaClient.router
        ? prismaClient.router.findMany({
            where: { isActive: true, lastStatus: 'OFFLINE' },
            orderBy: { lastCheckedAt: 'desc' },
            select: {
              id: true,
              name: true,
              driver: true,
              host: true,
              port: true,
              location: true,
              lastStatus: true,
              lastError: true,
              lastCheckedAt: true,
            },
          })
        : Promise.resolve([]),
      prismaClient.session.count({
        where: {
          ...(routerId ? { routerId } : {}),
          flaggedForReview: true,
        },
      }),
      prismaClient.voucherSecurityEvent?.findMany
        ? prismaClient.voucherSecurityEvent.findMany({
            where: {
              eventType: 'LOCKOUT_TRIGGERED',
              createdAt: { gte: new Date(nowMs - DAY_MS) },
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
            select: {
              id: true,
              eventType: true,
              scope: true,
              ipAddress: true,
              macAddress: true,
              phone: true,
              failureCount: true,
              lockoutSeconds: true,
              lockoutLevel: true,
              reason: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
    ]);

    const paidNotConnected = paidRows.map((tx) => {
      const refMs = new Date(tx.paidAt || tx.createdAt).getTime();
      const waitingSeconds = Math.max(0, Math.floor((nowMs - refMs) / 1000));
      return {
        transactionId: tx.id,
        sessionId: tx.session?.id || null,
        sessionStatus: tx.session?.status || 'NO_SESSION',
        phone: tx.phone,
        macAddress: tx.macAddress,
        ipAddress: tx.ipAddress || null,
        amountKes: tx.amountKes,
        mpesaReceiptNumber: tx.mpesaReceiptNumber,
        paidAt: tx.paidAt || tx.createdAt,
        createdAt: tx.createdAt,
        waitingSeconds,
        overTwoMinutes: waitingSeconds > 120,
        provisionAttempts: tx.session?.provisionAttempts ?? 0,
        provisionError: tx.session?.provisionError || null,
        attentionNote: tx.attentionNote || null,
        package: tx.package,
        router: tx.router || null,
      };
    });

    const failedProvisioning = paidNotConnected.filter(
      (item) => Boolean(item.provisionError) || item.provisionAttempts > 0,
    );

    const stuckPending = stuckPendingRows.map((tx) => {
      const waitingSeconds = Math.max(0, Math.floor((nowMs - new Date(tx.createdAt).getTime()) / 1000));
      return {
        transactionId: tx.id,
        phone: tx.phone,
        macAddress: tx.macAddress,
        amountKes: tx.amountKes,
        checkoutRequestId: tx.checkoutRequestId,
        createdAt: tx.createdAt,
        waitingSeconds,
        package: tx.package,
      };
    });

    return {
      summary: {
        paidNotConnected: paidNotConnected.length,
        overTwoMinutes: paidNotConnected.filter((i) => i.overTwoMinutes).length,
        failedProvisioning: failedProvisioning.length,
        offlineRouters: offlineRouterRows.length,
        stuckPending: stuckPending.length,
        flaggedForReview: flaggedForReviewCount,
        voucherLockouts24h: lockoutEvents.length,
      },
      paidNotConnected,
      failedProvisioning,
      offlineRouters: offlineRouterRows,
      stuckPending,
      voucherLockoutBursts: lockoutEvents,
    };
  }

  /**
   * Safely & idempotently re-run provisioning for a PAID transaction from the Needs Attention queue.
   * Saves optional operator note and records an AdminAuditLog entry.
   */
  async function connectPaidTransaction(transactionId, { note = null, admin = null, ipAddress = null } = {}) {
    const tx = await prismaClient.transaction.findUnique({
      where: { id: transactionId },
      include: { session: true },
    });

    if (!tx) {
      throw new NotFoundError('Transaction not found');
    }
    if (tx.status !== 'PAID') {
      throw new ConflictError(`Cannot connect transaction with status ${tx.status}; only PAID transactions can be provisioned`);
    }

    const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : null;
    if (cleanNote !== null) {
      await prismaClient.transaction.update({
        where: { id: tx.id },
        data: { attentionNote: cleanNote },
      });
    }

    let outcome;
    let queuedFallback = false;
    let routerError = null;

    try {
      outcome = await authorizeProcessor({ data: { transactionId: tx.id } });
      // Mark immediate presence when the router logged the device in right away.
      if (outcome?.authorized && outcome?.session?.id && outcome?.loggedInImmediately) {
        await prismaClient.session
          .update({
            where: { id: outcome.session.id },
            data: { isOnline: true, lastSeenAt: new Date() },
          })
          .catch(() => {});
      }
    } catch (error) {
      routerError = error.message || 'Router authorization failed';
      try {
        await queues.enqueueAuthorizeSession({ transactionId: tx.id }, { force: true });
        queuedFallback = true;
      } catch (qErr) {
        log.warn({ err: qErr.message, transactionId: tx.id }, 'Failed to enqueue fallback authorize-session');
      }
    }

    await writeAuditLog({
      admin,
      action: 'NEEDS_ATTENTION_CONNECT',
      targetType: 'TRANSACTION',
      targetId: tx.id,
      ipAddress,
      metadata: {
        note: cleanNote,
        authorized: Boolean(outcome?.authorized),
        skipped: Boolean(outcome?.skipped),
        reason: outcome?.reason || null,
        sessionId: outcome?.session?.id || tx.session?.id || null,
        queuedFallback,
        routerError,
      },
    });

    await safeInvalidateCache('needs-attention-connect');

    if (routerError) {
      return {
        connected: false,
        alreadyActive: false,
        queued: queuedFallback,
        transactionId: tx.id,
        sessionId: tx.session?.id || null,
        note: cleanNote,
        error: routerError,
      };
    }

    return {
      connected: Boolean(outcome?.authorized || outcome?.session?.status === 'ACTIVE'),
      alreadyActive: Boolean(outcome?.skipped && outcome?.reason === 'already_authorized'),
      queued: false,
      transactionId: tx.id,
      sessionId: outcome?.session?.id || null,
      status: outcome?.session?.status || 'ACTIVE',
      expiresAt: outcome?.session?.expiresAt || null,
      note: cleanNote,
    };
  }

  /**
   * Vouchers admin management — supports BOTH PAYMENT and ADMIN_BATCH sources.
   * Strictly HMAC-SHA256 hashes at rest; returns ONLY masked codes (••••-••••-XXXX).
   * Plain PAYMENT codes can NEVER be viewed after issuance; batch codes are shown once on creation.
   */
  async function listVouchers({
    source,
    status,
    packageId,
    batchId,
    search,
    page = 1,
    limit = 20,
  } = {}) {
    const where = {
      ...(source ? { source } : {}),
      ...(status ? { status } : {}),
      ...(packageId ? { packageId } : {}),
      ...(batchId ? { batchId } : {}),
    };

    if (search) {
      const trimmed = search.trim();
      const upper = trimmed.toUpperCase();
      where.OR = [
        { codeLast4: { contains: upper, mode: 'insensitive' } },
        { codePrefix: { contains: trimmed, mode: 'insensitive' } },
        { batchId: { contains: trimmed, mode: 'insensitive' } },
        { boundMacAddress: { contains: upper, mode: 'insensitive' } },
        { redeemedByMac: { contains: upper, mode: 'insensitive' } },
        { boundPhone: { contains: trimmed, mode: 'insensitive' } },
        { transaction: { mpesaReceiptNumber: { contains: upper, mode: 'insensitive' } } },
      ];
    }

    const skip = (page - 1) * limit;
    const [items, total, paymentCount, adminBatchCount, activeCount] = await Promise.all([
      prismaClient.voucher.findMany({
        where,
        orderBy: [{ issuedAt: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
        select: {
          id: true,
          source: true,
          batchId: true,
          codePrefix: true,
          codeLast4: true,
          status: true,
          issuedAt: true,
          expiresAt: true,
          redeemedAt: true,
          redeemedByMac: true,
          boundSessionId: true,
          boundMacAddress: true,
          boundPhone: true,
          transactionId: true,
          revokedAt: true,
          revokedReason: true,
          revokedByAdminId: true,
          createdById: true,
          createdAt: true,
          package: {
            select: { id: true, code: true, name: true, priceKes: true, durationMinutes: true },
          },
          transaction: {
            select: { id: true, mpesaReceiptNumber: true, amountKes: true, phone: true },
          },
          boundSession: {
            select: { id: true, status: true, macAddress: true, expiresAt: true },
          },
        },
      }),
      prismaClient.voucher.count({ where }),
      prismaClient.voucher.count({ where: { source: 'PAYMENT' } }).catch(() => 0),
      prismaClient.voucher.count({ where: { source: 'ADMIN_BATCH' } }).catch(() => 0),
      prismaClient.voucher.count({ where: { status: 'ACTIVE' } }).catch(() => 0),
    ]);

    const safeItems = items.map((v) => {
      const last4 = v.codeLast4 || extractVoucherLast4(v.codePrefix);
      const maskedCode = last4 ? maskVoucherLast4(last4) : `${v.codePrefix || '••••'}-****`;
      return {
        id: v.id,
        source: v.source || 'ADMIN_BATCH',
        batchId: v.batchId ?? null,
        codePrefix: v.codePrefix,
        codeLast4: last4,
        maskedCode,
        status: v.status,
        issuedAt: v.issuedAt || v.createdAt,
        expiresAt: v.expiresAt ?? null,
        redeemedAt: v.redeemedAt ?? null,
        redeemedByMac: v.redeemedByMac ?? null,
        boundSessionId: v.boundSessionId ?? null,
        boundMacAddress: v.boundMacAddress ?? v.boundSession?.macAddress ?? v.redeemedByMac ?? null,
        boundPhone: v.boundPhone ?? v.transaction?.phone ?? null,
        transactionId: v.transactionId ?? null,
        revokedAt: v.revokedAt ?? null,
        revokedReason: v.revokedReason ?? null,
        createdById: v.createdById ?? null,
        createdAt: v.createdAt,
        package: v.package ?? null,
        transaction: v.transaction ?? null,
        boundSession: v.boundSession ?? null,
      };
    });

    return {
      items: safeItems,
      summary: {
        total,
        paymentCount,
        adminBatchCount,
        activeCount,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async function createVoucherBatch(
    { packageId, quantity, expiresAt = null },
    { admin = null, ipAddress = null } = {},
  ) {
    const pkg = await prismaClient.package.findUnique({
      where: { id: packageId },
      select: { id: true, code: true, name: true, priceKes: true, durationMinutes: true, isActive: true },
    });
    if (!pkg) {
      throw new NotFoundError('Selected package not found');
    }

    const now = new Date();
    if (expiresAt && new Date(expiresAt) <= now) {
      throw new BadRequestError('Voucher expiry date must be in the future');
    }

    const dateStamp = toEatDateKey(now).replace(/-/g, '');
    const batchId = `BATCH-${dateStamp}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    const plainCodes = [];
    const seenHashes = new Set();
    const recordsToCreate = [];

    const maxAttempts = quantity * 10;
    let attempts = 0;
    while (recordsToCreate.length < quantity && attempts < maxAttempts) {
      attempts += 1;
      const code = generateSecureVoucherCode();
      const codeHash = hashVoucherCode(code);
      if (seenHashes.has(codeHash)) continue;
      seenHashes.add(codeHash);
      const last4 = extractVoucherLast4(code);
      plainCodes.push(code);
      recordsToCreate.push({
        source: 'ADMIN_BATCH',
        batchId,
        codeHash,
        codePrefix: maskVoucherLast4(last4),
        codeLast4: last4,
        packageId: pkg.id,
        status: 'UNUSED',
        issuedAt: now,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        createdById: admin?.id || null,
      });
    }

    if (prismaClient.voucher.createMany) {
      await prismaClient.voucher.createMany({ data: recordsToCreate, skipDuplicates: false });
    } else {
      for (const rec of recordsToCreate) {
        await prismaClient.voucher.create({ data: rec });
      }
    }

    await writeAuditLog({
      admin,
      action: 'VOUCHER_BATCH_CREATED',
      targetType: 'VOUCHER_BATCH',
      targetId: batchId,
      ipAddress,
      metadata: {
        batchId,
        packageId: pkg.id,
        packageCode: pkg.code,
        quantity,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      },
    });

    log.info({ adminId: admin?.id, batchId, packageCode: pkg.code, quantity }, 'Admin generated voucher batch');

    return {
      batchId,
      package: pkg,
      quantity,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      createdAt: now.toISOString(),
      // Returned ONCE at creation; only SHA-256 hashes are persisted.
      codes: plainCodes,
    };
  }

  async function cancelVoucher(voucherId, { admin = null, ipAddress = null } = {}) {
    const existing = await prismaClient.voucher.findUnique({
      where: { id: voucherId },
      select: { id: true, status: true, codePrefix: true, batchId: true },
    });
    if (!existing) {
      throw new NotFoundError('Voucher not found');
    }
    if (existing.status !== 'UNUSED') {
      throw new ConflictError(`Cannot cancel voucher because its status is ${existing.status}`);
    }

    const updated = await prismaClient.voucher.update({
      where: { id: voucherId },
      data: { status: 'CANCELLED' },
      select: {
        id: true,
        batchId: true,
        codePrefix: true,
        status: true,
        expiresAt: true,
        createdAt: true,
      },
    });

    await writeAuditLog({
      admin,
      action: 'VOUCHER_CANCELLED',
      targetType: 'VOUCHER',
      targetId: voucherId,
      ipAddress,
      metadata: { batchId: existing.batchId, codePrefix: existing.codePrefix },
    });

    await invalidateCache?.().catch(() => {});
    return updated;
  }

  /**
   * Revoke any ACTIVE or UNUSED voucher (PAYMENT or ADMIN_BATCH) with a mandatory reason.
   * If linked to an ACTIVE/PROVISIONING session, disconnects and revokes the session on the router.
   * Audit-logged without ever recording a plaintext code.
   */
  async function revokeVoucher(voucherId, { reason, admin = null, ipAddress = null } = {}) {
    const cleanReason = String(reason || '').trim().slice(0, 300);
    if (cleanReason.length < 3) {
      throw new BadRequestError('Revocation reason is required (at least 3 characters)');
    }

    const existing = await prismaClient.voucher.findUnique({
      where: { id: voucherId },
      select: {
        id: true,
        source: true,
        status: true,
        codePrefix: true,
        codeLast4: true,
        batchId: true,
        boundSessionId: true,
        boundMacAddress: true,
        transactionId: true,
      },
    });
    if (!existing) {
      throw new NotFoundError('Voucher not found');
    }

    if (['EXPIRED', 'REVOKED', 'CANCELLED', 'REPLACED'].includes(existing.status)) {
      throw new ConflictError(`Cannot revoke voucher because its status is ${existing.status}`);
    }

    const now = new Date();
    const last4 = existing.codeLast4 || extractVoucherLast4(existing.codePrefix);
    const maskedCode = last4 ? maskVoucherLast4(last4) : existing.codePrefix;

    let sessionRevoked = false;
    if (existing.boundSessionId && sessions?.revokeSession) {
      try {
        const sessRes = await sessions.revokeSession(existing.boundSessionId, {
          reason: `Voucher revoked: ${cleanReason}`,
        });
        sessionRevoked = Boolean(sessRes?.revoked);
      } catch (err) {
        log.warn(
          { err: err.message, voucherId, sessionId: existing.boundSessionId },
          'Session revoke during voucher revocation skipped or already ended',
        );
      }
    }

    const updated = await prismaClient.voucher.update({
      where: { id: voucherId },
      data: {
        status: 'REVOKED',
        revokedAt: now,
        revokedReason: cleanReason,
        revokedByAdminId: admin?.id || null,
      },
      select: {
        id: true,
        source: true,
        batchId: true,
        codePrefix: true,
        codeLast4: true,
        status: true,
        issuedAt: true,
        expiresAt: true,
        revokedAt: true,
        revokedReason: true,
        boundSessionId: true,
        boundMacAddress: true,
      },
    });

    await writeAuditLog({
      admin,
      action: 'VOUCHER_REVOKED',
      targetType: 'VOUCHER',
      targetId: voucherId,
      ipAddress,
      metadata: {
        source: existing.source || 'ADMIN_BATCH',
        maskedCode,
        batchId: existing.batchId || null,
        boundSessionId: existing.boundSessionId || null,
        boundMacAddress: existing.boundMacAddress || null,
        sessionRevoked,
        reason: cleanReason,
      },
    });

    await invalidateCache?.().catch(() => {});
    if (realtime?.emitAdminUpdate) {
      realtime.emitAdminUpdate({
        reason: 'voucher-revoked',
        voucherId,
        sessionId: existing.boundSessionId || null,
      });
    }

    log.info(
      { adminId: admin?.id, voucherId, source: existing.source, maskedCode, sessionRevoked },
      'Admin revoked voucher',
    );

    return {
      ...updated,
      maskedCode,
      sessionRevoked,
    };
  }

  /**
   * Revenue Reports grouped by day, package, and router + formula-safe CSV export.
   */
  async function getReports({ from = null, to = null, routerId = null, now = new Date() } = {}) {
    const start = from ? new Date(from) : eatDayStartUtc(toEatDateKey(new Date(now.getTime() - 29 * DAY_MS)));
    const end = to ? new Date(to) : now;

    const where = {
      createdAt: { gte: start, lte: end },
      ...(routerId ? { routerId } : {}),
    };

    const transactions = await prismaClient.transaction.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        amountKes: true,
        status: true,
        paidAt: true,
        createdAt: true,
        packageId: true,
        routerId: true,
        package: { select: { id: true, code: true, name: true } },
        router: { select: { id: true, name: true } },
      },
    });

    const byDayMap = new Map();
    const byPackageMap = new Map();
    const byRouterMap = new Map();

    let totalRevenueKes = 0;
    let paidCount = 0;
    let failedCount = 0;
    let pendingCount = 0;

    for (const tx of transactions) {
      const amt = Number(tx.amountKes) || 0;
      const dayKey = toEatDateKey(tx.status === 'PAID' && tx.paidAt ? tx.paidAt : tx.createdAt);

      const dayRow = byDayMap.get(dayKey) || {
        date: dayKey,
        label: formatDayLabel(dayKey),
        revenueKes: 0,
        paidCount: 0,
        failedCount: 0,
        pendingCount: 0,
      };

      const pkgKey = tx.package?.id || tx.packageId || 'unknown';
      const pkgRow = byPackageMap.get(pkgKey) || {
        packageId: pkgKey,
        code: tx.package?.code || 'PKG',
        name: tx.package?.name || 'Package',
        revenueKes: 0,
        paidCount: 0,
        failedCount: 0,
      };

      const rtrKey = tx.router?.id || tx.routerId || 'default';
      const rtrRow = byRouterMap.get(rtrKey) || {
        routerId: tx.router?.id || tx.routerId || null,
        routerName: tx.router?.name || (router.driverName === 'mock' ? 'Local Mock Router' : 'Unassigned / Default Router'),
        revenueKes: 0,
        paidCount: 0,
        failedCount: 0,
      };

      if (tx.status === 'PAID') {
        totalRevenueKes += amt;
        paidCount += 1;
        dayRow.revenueKes += amt;
        dayRow.paidCount += 1;
        pkgRow.revenueKes += amt;
        pkgRow.paidCount += 1;
        rtrRow.revenueKes += amt;
        rtrRow.paidCount += 1;
      } else if (tx.status === 'FAILED') {
        failedCount += 1;
        dayRow.failedCount += 1;
        pkgRow.failedCount += 1;
        rtrRow.failedCount += 1;
      } else {
        pendingCount += 1;
        dayRow.pendingCount += 1;
      }

      byDayMap.set(dayKey, dayRow);
      byPackageMap.set(pkgKey, pkgRow);
      byRouterMap.set(rtrKey, rtrRow);
    }

    const byDay = [...byDayMap.values()].sort((a, b) => a.date.localeCompare(b.date));
    const byPackage = [...byPackageMap.values()].sort((a, b) => b.revenueKes - a.revenueKes);
    const byRouter = [...byRouterMap.values()].sort((a, b) => b.revenueKes - a.revenueKes);
    const settled = paidCount + failedCount;

    return {
      range: {
        from: start.toISOString(),
        to: end.toISOString(),
        routerId: routerId || null,
      },
      summary: {
        totalRevenueKes,
        paidCount,
        failedCount,
        pendingCount,
        successRatePercent: settled > 0 ? Number(((paidCount / settled) * 100).toFixed(1)) : 0,
        avgTransactionKes: paidCount > 0 ? Math.round(totalRevenueKes / paidCount) : 0,
      },
      byDay,
      byPackage,
      byRouter,
    };
  }

  async function exportReportsCsv({ from = null, to = null, routerId = null, groupBy = 'day' } = {}) {
    const report = await getReports({ from, to, routerId });
    let header;
    let rows;

    if (groupBy === 'package') {
      header = ['Package Code', 'Package Name', 'Paid Transactions', 'Failed Transactions', 'Revenue (KES)'];
      rows = report.byPackage.map((r) => [r.code, r.name, r.paidCount, r.failedCount, r.revenueKes]);
    } else if (groupBy === 'router') {
      header = ['Router Name', 'Paid Transactions', 'Failed Transactions', 'Revenue (KES)'];
      rows = report.byRouter.map((r) => [r.routerName, r.paidCount, r.failedCount, r.revenueKes]);
    } else {
      header = ['Date (EAT)', 'Paid Transactions', 'Failed Transactions', 'Pending Transactions', 'Revenue (KES)'];
      rows = report.byDay.map((r) => [r.date, r.paidCount, r.failedCount, r.pendingCount, r.revenueKes]);
    }

    const lines = [header.map(escapeCsvCell).join(',')];
    for (const row of rows) {
      lines.push(row.map(escapeCsvCell).join(','));
    }
    return `${lines.join('\r\n')}\r\n`;
  }

  /**
   * OWNER-only Audit Log viewer (AdminAuditLog + DeviceSwitchAudit).
   */
  async function listAuditLogs({ type = 'admin', action = null, search = '', page = 1, limit = 30 } = {}) {
    const skip = (page - 1) * limit;
    const trimmed = String(search || '').trim();

    if (type === 'device_switches') {
      const where = trimmed
        ? {
            OR: [
              { phone: { contains: trimmed, mode: 'insensitive' } },
              { fromMacAddress: { contains: trimmed, mode: 'insensitive' } },
              { toMacAddress: { contains: trimmed, mode: 'insensitive' } },
            ],
          }
        : {};

      const [items, total] = await Promise.all([
        prismaClient.deviceSwitchAudit.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prismaClient.deviceSwitchAudit.count({ where }),
      ]);

      return {
        type: 'device_switches',
        items,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      };
    }

    const where = {
      ...(action ? { action } : {}),
      ...(trimmed
        ? {
            OR: [
              { adminEmail: { contains: trimmed, mode: 'insensitive' } },
              { action: { contains: trimmed, mode: 'insensitive' } },
              { targetType: { contains: trimmed, mode: 'insensitive' } },
              { targetId: { contains: trimmed, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prismaClient.adminAuditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prismaClient.adminAuditLog.count({ where }),
    ]);

    return {
      type: 'admin',
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * OWNER-only Staff account management.
   */
  async function listStaff() {
    const rows = await prismaClient.adminUser.findMany({
      orderBy: [{ createdAt: 'asc' }],
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
        lastLoginAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return rows.map((row) => ({
      ...row,
      effectiveRole: normalizeEffectiveRole(row.role),
    }));
  }

  async function createStaff(
    { email, name, role = 'STAFF', password, mustChangePassword = true },
    { admin = null, ipAddress = null } = {},
  ) {
    const normalizedEmail = email.trim().toLowerCase();
    const existing = await prismaClient.adminUser.findUnique({
      where: { email: normalizedEmail },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictError(`An admin account with email "${normalizedEmail}" already exists`);
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const created = await prismaClient.adminUser.create({
      data: {
        email: normalizedEmail,
        name: name.trim(),
        role,
        passwordHash,
        isActive: true,
        mustChangePassword: Boolean(mustChangePassword),
      },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });

    await writeAuditLog({
      admin,
      action: 'STAFF_CREATED',
      targetType: 'ADMIN_USER',
      targetId: created.id,
      ipAddress,
      metadata: { email: created.email, role: created.role },
    });

    return {
      ...created,
      effectiveRole: normalizeEffectiveRole(created.role),
    };
  }

  async function updateStaff(staffId, patch, { admin = null, ipAddress = null } = {}) {
    const target = await prismaClient.adminUser.findUnique({
      where: { id: staffId },
      select: { id: true, email: true, name: true, role: true, isActive: true },
    });
    if (!target) {
      throw new NotFoundError('Staff account not found');
    }

    if (admin?.id && target.id === admin.id) {
      if (patch.isActive === false) {
        throw new ForbiddenError('You cannot deactivate your own active owner account');
      }
      if (patch.role && normalizeEffectiveRole(patch.role) !== 'OWNER') {
        throw new ForbiddenError('You cannot demote your own owner account');
      }
    }

    const updated = await prismaClient.adminUser.update({
      where: { id: staffId },
      data: {
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.role !== undefined ? { role: patch.role } : {}),
        ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
      },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
        lastLoginAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    await writeAuditLog({
      admin,
      action: 'STAFF_UPDATED',
      targetType: 'ADMIN_USER',
      targetId: updated.id,
      ipAddress,
      metadata: {
        email: updated.email,
        changes: patch,
      },
    });

    return {
      ...updated,
      effectiveRole: normalizeEffectiveRole(updated.role),
    };
  }

  async function resetStaffPassword(staffId, { newPassword }, { admin = null, ipAddress = null } = {}) {
    const target = await prismaClient.adminUser.findUnique({
      where: { id: staffId },
      select: { id: true, email: true, name: true },
    });
    if (!target) {
      throw new NotFoundError('Staff account not found');
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await prismaClient.adminUser.update({
      where: { id: staffId },
      data: {
        passwordHash,
        mustChangePassword: true,
      },
    });

    await writeAuditLog({
      admin,
      action: 'STAFF_PASSWORD_RESET',
      targetType: 'ADMIN_USER',
      targetId: target.id,
      ipAddress,
      metadata: { email: target.email, mustChangePassword: true },
    });

    return {
      reset: true,
      staffId: target.id,
      email: target.email,
      mustChangePassword: true,
    };
  }

  /**
   * Hotspot (tethering) events feed + active policy configuration summary.
   */
  async function listTetherEvents({
    action,
    macAddress,
    sessionId,
    search,
    page = 1,
    limit = 25,
  } = {}) {
    const where = {
      ...(action ? { action } : {}),
      ...(macAddress ? { macAddress } : {}),
      ...(sessionId ? { sessionId } : {}),
    };

    if (search) {
      const trimmed = search.trim();
      const normalizedPhone = normalizeKenyanPhone(trimmed);
      where.OR = [
        { macAddress: { contains: trimmed, mode: 'insensitive' } },
        { ipAddress: { contains: trimmed, mode: 'insensitive' } },
        { session: { customer: { phone: { contains: trimmed, mode: 'insensitive' } } } },
        ...(normalizedPhone && normalizedPhone !== trimmed
          ? [{ session: { customer: { phone: { contains: normalizedPhone, mode: 'insensitive' } } } }]
          : []),
      ];
    }

    const skip = (page - 1) * limit;
    const [items, total, flaggedCount, suspendedCount] = await Promise.all([
      prismaClient.tetherEvent.findMany({
        where,
        orderBy: { detectedAt: 'desc' },
        skip,
        take: limit,
        include: {
          router: { select: { id: true, name: true } },
          session: {
            select: {
              id: true,
              status: true,
              macAddress: true,
              tetherStrikes: true,
              isSuspendedForTether: true,
              flaggedForReview: true,
              customer: { select: { id: true, phone: true } },
              package: { select: { id: true, code: true, name: true } },
            },
          },
        },
      }),
      prismaClient.tetherEvent.count({ where }),
      prismaClient.session.count({ where: { flaggedForReview: true } }),
      prismaClient.session.count({ where: { status: 'ACTIVE', isSuspendedForTether: true } }),
    ]);

    return {
      items,
      policy: {
        mode: tetherConfig?.policy || 'suspend',
        monitorIntervalMs: tetherConfig?.monitorIntervalMs ?? 15_000,
        addressListName: tetherConfig?.addressListName || 'tether-suspect',
        ttlValues: [...(tetherConfig?.ttlValues || [63, 127])],
        suspendCooldownSeconds: tetherConfig?.suspendCooldownSeconds ?? 45,
        strikesBeforeReview: tetherConfig?.strikesBeforeReview ?? 5,
        countSuspendedTime: tetherConfig?.countSuspendedTime !== false,
        notifySms: Boolean(tetherConfig?.notifySms),
      },
      counts: {
        flaggedForReview: flaggedCount,
        suspendedNow: suspendedCount,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Sessions flagged for admin review (reached tether strike limit or blocked by tether policy).
   */
  async function listFlaggedSessions({ status, search, page = 1, limit = 25 } = {}) {
    const where = {
      flaggedForReview: true,
      ...(status ? { status } : {}),
    };

    if (search) {
      const trimmed = search.trim();
      const normalizedPhone = normalizeKenyanPhone(trimmed);
      where.OR = [
        { macAddress: { contains: trimmed, mode: 'insensitive' } },
        { ipAddress: { contains: trimmed, mode: 'insensitive' } },
        { routerUsername: { contains: trimmed, mode: 'insensitive' } },
        { customer: { phone: { contains: trimmed, mode: 'insensitive' } } },
        ...(normalizedPhone && normalizedPhone !== trimmed
          ? [{ customer: { phone: { contains: normalizedPhone, mode: 'insensitive' } } }]
          : []),
      ];
    }

    const skip = (page - 1) * limit;
    const [items, total] = await Promise.all([
      prismaClient.session.findMany({
        where,
        orderBy: [{ flaggedAt: 'desc' }, { updatedAt: 'desc' }],
        skip,
        take: limit,
        select: {
          id: true,
          transactionId: true,
          macAddress: true,
          ipAddress: true,
          routerUsername: true,
          status: true,
          isOnline: true,
          startsAt: true,
          expiresAt: true,
          tetherStrikes: true,
          isSuspendedForTether: true,
          tetherSuspendedAt: true,
          tetherSuspendedUntil: true,
          flaggedForReview: true,
          flaggedReason: true,
          flaggedAt: true,
          customer: { select: { id: true, phone: true } },
          package: { select: { id: true, code: true, name: true } },
          router: { select: { id: true, name: true } },
        },
      }),
      prismaClient.session.count({ where }),
    ]);

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Clear a session's review flag after operator investigation (audit-logged).
   */
  async function clearSessionReviewFlag(sessionId, { note = null, admin = null, ipAddress = null } = {}) {
    const session = await prismaClient.session.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        routerId: true,
        macAddress: true,
        ipAddress: true,
        tetherStrikes: true,
        flaggedForReview: true,
        flaggedReason: true,
      },
    });
    if (!session) {
      throw new NotFoundError('Session not found');
    }

    const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 300) : null;
    const now = new Date();

    const updated = await prismaClient.session.update({
      where: { id: session.id },
      data: {
        flaggedForReview: false,
        flaggedReason: null,
        flaggedAt: null,
      },
    });

    await prismaClient.tetherEvent.create({
      data: {
        sessionId: session.id,
        routerId: session.routerId || null,
        macAddress: session.macAddress,
        ipAddress: session.ipAddress || null,
        policy: tetherConfig?.policy || 'suspend',
        action: 'FLAG_CLEARED',
        strikeNumber: session.tetherStrikes || 0,
        detectedAt: now,
        details: {
          clearedBy: admin?.email || null,
          previousReason: session.flaggedReason || null,
          note: cleanNote,
        },
      },
    });

    await writeAuditLog({
      admin,
      action: 'TETHER_FLAG_CLEARED',
      targetType: 'SESSION',
      targetId: session.id,
      ipAddress,
      metadata: {
        previousReason: session.flaggedReason || null,
        tetherStrikes: session.tetherStrikes,
        note: cleanNote,
      },
    });

    await safeInvalidateCache('tether-flag-cleared');
    return {
      sessionId: updated.id,
      flaggedForReview: false,
      note: cleanNote,
    };
  }

  /**
   * Manually resume a tether-suspended/blocked ACTIVE session immediately on the router.
   */
  async function resumeTetherSuspendedSession(
    sessionId,
    { note = null, admin = null, ipAddress = null } = {},
  ) {
    const session = await prismaClient.session.findUnique({
      where: { id: sessionId },
    });
    if (!session) {
      throw new NotFoundError('Session not found');
    }

    const now = new Date();
    if (session.status !== 'ACTIVE') {
      throw new ConflictError(`Cannot resume session with status ${session.status}`);
    }
    if (session.expiresAt && new Date(session.expiresAt) <= now) {
      await prismaClient.session.update({
        where: { id: session.id },
        data: {
          status: 'EXPIRED',
          endedAt: session.expiresAt,
          isOnline: false,
          isSuspendedForTether: false,
          tetherSuspendedAt: null,
          tetherSuspendedUntil: null,
        },
      });
      throw new ConflictError('Cannot resume an expired session');
    }

    const targetRouter = await resolveSessionRouter(session.routerId);
    const resumeResult =
      typeof targetRouter?.resumeUser === 'function'
        ? await targetRouter.resumeUser({
            routerUserId: session.routerUserId,
            username: session.routerUsername,
            password: session.routerPassword,
            macAddress: session.macAddress,
            ipAddress: session.ipAddress,
          })
        : { resumed: true, loggedInImmediately: false };

    const countSuspendedTime = tetherConfig?.countSuspendedTime !== false;
    const suspendedAtMs = session.tetherSuspendedAt
      ? new Date(session.tetherSuspendedAt).getTime()
      : now.getTime();
    const suspendedMs = session.isSuspendedForTether ? Math.max(0, now.getTime() - suspendedAtMs) : 0;
    const nextExpiresAt =
      !countSuspendedTime && session.expiresAt && suspendedMs > 0
        ? new Date(new Date(session.expiresAt).getTime() + suspendedMs)
        : session.expiresAt;

    const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 300) : null;

    const updated = await prismaClient.session.update({
      where: { id: session.id },
      data: {
        isSuspendedForTether: false,
        tetherSuspendedAt: null,
        tetherSuspendedUntil: null,
        ...(nextExpiresAt && !countSuspendedTime && suspendedMs > 0
          ? { expiresAt: nextExpiresAt }
          : {}),
        ...(resumeResult?.loggedInImmediately ? { isOnline: true, lastSeenAt: now } : {}),
      },
    });

    await prismaClient.tetherEvent
      .updateMany({
        where: {
          sessionId: session.id,
          action: { in: ['SUSPENDED', 'BLOCKED'] },
          restoredAt: null,
        },
        data: { restoredAt: now },
      })
      .catch(() => {});

    await prismaClient.tetherEvent.create({
      data: {
        sessionId: session.id,
        routerId: session.routerId || null,
        macAddress: session.macAddress,
        ipAddress: session.ipAddress || null,
        policy: tetherConfig?.policy || 'suspend',
        action: 'RESTORED',
        strikeNumber: session.tetherStrikes || 0,
        detectedAt: now,
        restoredAt: now,
        details: {
          autoRestored: false,
          resumedBy: admin?.email || null,
          note: cleanNote,
          loggedInImmediately: Boolean(resumeResult?.loggedInImmediately),
        },
      },
    });

    await writeAuditLog({
      admin,
      action: 'TETHER_SESSION_RESUMED',
      targetType: 'SESSION',
      targetId: session.id,
      ipAddress,
      metadata: {
        note: cleanNote,
        resumedOnRouter: Boolean(resumeResult?.resumed),
        loggedInImmediately: Boolean(resumeResult?.loggedInImmediately),
      },
    });

    if (realtime?.emitSessionTether) {
      realtime.emitSessionTether(session.transactionId, {
        sessionId: session.id,
        action: 'RESTORED',
        tetherSuspended: false,
        tetherSuspendedUntil: null,
        expiresAt: updated.expiresAt,
        message: 'Hotspot connection restored by operator.',
      });
    }

    await safeInvalidateCache('tether-session-resumed');
    return {
      resumed: true,
      sessionId: updated.id,
      expiresAt: updated.expiresAt,
      loggedInImmediately: Boolean(resumeResult?.loggedInImmediately),
      note: cleanNote,
    };
  }

  return {
    getOverview,
    listUsers,
    getUserDetail,
    listOnlineNow,
    disconnectOnlineSession,
    getNeedsAttention,
    connectPaidTransaction,
    listVouchers,
    createVoucherBatch,
    cancelVoucher,
    revokeVoucher,
    getReports,
    exportReportsCsv,
    listAuditLogs,
    listStaff,
    createStaff,
    updateStaff,
    resetStaffPassword,
    listTetherEvents,
    listFlaggedSessions,
    clearSessionReviewFlag,
    resumeTetherSuspendedSession,
  };
}

export const dashboardService = createDashboardService();
export default dashboardService;
