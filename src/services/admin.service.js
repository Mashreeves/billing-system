import bcrypt from 'bcryptjs';
import { config } from '../config/index.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import { ConflictError, NotFoundError, UnauthorizedError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { normalizeKenyanPhone } from '../lib/normalizers.js';
import { invalidatePackagesCache } from '../lib/packagesCache.js';
import { prisma } from '../lib/prisma.js';
import { invalidateDashboardCache } from '../lib/redis.js';
import { jobQueues } from '../jobs/queues.js';
import {
  getDefaultPasswordCandidates,
  isUsingDefaultPasswordHash,
  normalizeEffectiveRole,
  signAdminToken,
} from '../middleware/auth.js';
import { billingService } from './billing.service.js';
import { createMikrotikRouter } from './drivers/mikrotik.router.js';
import { createRadiusRouter } from './drivers/radius.router.js';
import { mpesaService } from './mpesa.js';
import { routerService } from './router.js';
import { sessionService } from './session.service.js';

// Precomputed dummy bcrypt hash keeps login response timing constant when an email does not exist.
const DUMMY_PASSWORD_HASH = '$2b$12$C6UzMDM.H6dfI/f/IKcEeO7H0x2sY8W8vG0z4J6pC4mN8lK9xP1qK';
const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function toEatDateKey(date) {
  const shifted = new Date(new Date(date).getTime() + EAT_OFFSET_MS);
  return shifted.toISOString().slice(0, 10);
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

function escapeCsvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection in exported CSV files.
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function sanitizeRouterRecord(record, liveStatus = null) {
  const isMock = record.driver === 'mock';
  const status = liveStatus
    ? liveStatus.connected
      ? 'ONLINE'
      : 'OFFLINE'
    : record.lastStatus || (isMock ? 'ONLINE' : 'UNKNOWN');

  return {
    id: record.id,
    name: record.name,
    nasIdentifier: record.nasIdentifier || null,
    siteId: record.siteId || null,
    driver: record.driver,
    host: record.host,
    port: record.port,
    username: record.username || null,
    hasPassword: Boolean(record.password),
    hasRadiusSecret: Boolean(record.radiusSecret),
    useTls: Boolean(record.useTls),
    hotspotServer: record.hotspotServer || 'all',
    location: record.location || null,
    isActive: Boolean(record.isActive),
    status,
    identity: liveStatus?.identity || null,
    latencyMs: liveStatus?.latencyMs ?? record.lastLatencyMs ?? null,
    activeUsersCount: liveStatus?.activeUsersCount ?? null,
    profilesCount: liveStatus?.profilesCount ?? null,
    lastCheckedAt: record.lastCheckedAt || (liveStatus ? new Date().toISOString() : null),
    lastError: liveStatus?.error ?? record.lastError ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function buildDateRangeFilter(from, to) {
  if (!from && !to) return undefined;
  return {
    ...(from ? { gte: from } : {}),
    ...(to ? { lte: to } : {}),
  };
}

function buildTransactionsWhere({
  status,
  phone,
  macAddress,
  mpesaReceiptNumber,
  packageId,
  routerId,
  search,
  from,
  to,
} = {}) {
  const createdAt = buildDateRangeFilter(from, to);
  const where = {
    ...(status ? { status } : {}),
    ...(phone ? { phone } : {}),
    ...(macAddress ? { macAddress } : {}),
    ...(mpesaReceiptNumber ? { mpesaReceiptNumber } : {}),
    ...(packageId ? { packageId } : {}),
    ...(routerId ? { routerId } : {}),
    ...(createdAt ? { createdAt } : {}),
  };

  if (search) {
    const trimmed = search.trim();
    const normalizedPhone = normalizeKenyanPhone(trimmed);
    const orClauses = [
      { id: { contains: trimmed, mode: 'insensitive' } },
      { phone: { contains: trimmed, mode: 'insensitive' } },
      { mpesaReceiptNumber: { contains: trimmed, mode: 'insensitive' } },
      { macAddress: { contains: trimmed, mode: 'insensitive' } },
      { checkoutRequestId: { contains: trimmed, mode: 'insensitive' } },
    ];
    if (normalizedPhone && normalizedPhone !== trimmed) {
      orClauses.push({ phone: { contains: normalizedPhone, mode: 'insensitive' } });
    }
    where.OR = orClauses;
  }

  return where;
}

/**
 * Administrative operations service: authentication, package management, transaction
 * inspection & manual Daraja reconciliation, session ops, router diagnostics, and KPIs.
 */
export function createAdminService({
  prismaClient = prisma,
  mpesa = mpesaService,
  billing = billingService,
  sessions = sessionService,
  router = routerService,
  queues = jobQueues,
  authConfig = config.auth,
  probeMikrotik = null,
  log = logger,
} = {}) {
  async function login({ email, password }, { ipAddress = null } = {}) {
    const normalizedEmail = email.trim().toLowerCase();

    const admin = await prismaClient.adminUser.findUnique({
      where: { email: normalizedEmail },
    });

    const hashToCompare = admin?.passwordHash || DUMMY_PASSWORD_HASH;
    const isPasswordValid = await bcrypt.compare(password, hashToCompare);

    if (!admin || !admin.isActive || !isPasswordValid) {
      const reason = !admin
        ? 'unknown_email'
        : !admin.isActive
          ? 'account_inactive'
          : 'invalid_password';

      // Audit every failed admin authentication attempt without ever logging or storing the password.
      if (prismaClient.adminAuditLog?.create) {
        await prismaClient.adminAuditLog
          .create({
            data: {
              adminId: admin?.id || null,
              adminEmail: normalizedEmail,
              action: 'ADMIN_LOGIN_FAILED',
              targetType: 'ADMIN_AUTH',
              targetId: admin?.id || null,
              ipAddress,
              metadata: { email: normalizedEmail, reason },
            },
          })
          .catch((err) => {
            log.warn({ err: err.message }, 'Failed to persist ADMIN_LOGIN_FAILED audit log');
          });
      }

      log.warn({ email: normalizedEmail, ipAddress, reason }, 'Admin login failed');
      throw new UnauthorizedError('Invalid email or password');
    }

    const usingDefaultPassword = getDefaultPasswordCandidates().includes(password);
    const mustChangePassword = Boolean(admin.mustChangePassword) || usingDefaultPassword;

    const lastLoginAt = new Date();
    await prismaClient.adminUser.update({
      where: { id: admin.id },
      data: { lastLoginAt },
    });

    const accessToken = signAdminToken(admin, authConfig);
    const timeoutMins = Number(authConfig.sessionTimeoutMinutes || 60);
    const sessionExpiresAt = new Date(Date.now() + timeoutMins * 60 * 1000).toISOString();

    log.info({ adminId: admin.id, role: admin.role }, 'Admin authenticated');

    return {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: authConfig.sessionTimeoutMinutes
        ? `${authConfig.sessionTimeoutMinutes}m`
        : authConfig.jwtExpiresIn,
      sessionExpiresAt,
      admin: {
        id: admin.id,
        email: admin.email,
        name: admin.name,
        role: admin.role,
        effectiveRole: normalizeEffectiveRole(admin.role),
        lastLoginAt,
        usingDefaultPassword,
        mustChangePassword,
      },
    };
  }

  async function getProfile(adminId) {
    const admin = await prismaClient.adminUser.findUnique({
      where: { id: adminId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
        lastLoginAt: true,
        createdAt: true,
        passwordHash: true,
      },
    });

    if (!admin) {
      throw new NotFoundError('Admin account not found');
    }

    const usingDefaultPassword = await isUsingDefaultPasswordHash(admin.passwordHash);
    const mustChangePassword = Boolean(admin.mustChangePassword) || usingDefaultPassword;
    const { passwordHash: _ignoredHash, ...safeProfile } = admin;

    return {
      ...safeProfile,
      effectiveRole: normalizeEffectiveRole(admin.role),
      usingDefaultPassword,
      mustChangePassword,
    };
  }

  async function changePassword(adminId, { currentPassword, newPassword }) {
    const admin = await prismaClient.adminUser.findUnique({
      where: { id: adminId },
      select: {
        id: true,
        email: true,
        passwordHash: true,
        isActive: true,
      },
    });

    if (!admin || !admin.isActive) {
      throw new NotFoundError('Admin account not found');
    }

    const matchesCurrent = await bcrypt.compare(currentPassword, admin.passwordHash);
    if (!matchesCurrent) {
      throw new UnauthorizedError('Current password is incorrect');
    }

    const newHash = await bcrypt.hash(newPassword, 12);
    const usingDefaultPassword = getDefaultPasswordCandidates().includes(newPassword);
    await prismaClient.adminUser.update({
      where: { id: admin.id },
      data: {
        passwordHash: newHash,
        mustChangePassword: usingDefaultPassword,
      },
    });

    log.info({ adminId: admin.id }, 'Admin changed password');

    return {
      changed: true,
      usingDefaultPassword,
      mustChangePassword: usingDefaultPassword,
    };
  }

  async function recordAudit({ admin = null, adminId = null, action, targetType, targetId = null, metadata = null, ipAddress = null }) {
    if (!prismaClient.adminAuditLog?.create) return;
    try {
      await prismaClient.adminAuditLog.create({
        data: {
          adminId: admin?.id || adminId || null,
          adminEmail: admin?.email || null,
          action,
          targetType,
          targetId,
          metadata,
          ipAddress,
        },
      });
    } catch (error) {
      log.warn({ err: error.message, action }, 'Failed to write AdminAuditLog entry');
    }
  }

  async function listAllPackages() {
    return prismaClient.package.findMany({
      orderBy: [{ sortOrder: 'asc' }, { priceKes: 'asc' }],
    });
  }

  async function createPackage(data, { adminId, admin, ipAddress } = {}) {
    const created = await prismaClient.package.create({
      data,
    });
    invalidatePackagesCache();

    await recordAudit({
      admin,
      adminId,
      action: 'PACKAGE_CREATED',
      targetType: 'PACKAGE',
      targetId: created.id,
      ipAddress,
      metadata: { code: created.code, name: created.name, priceKes: created.priceKes },
    });

    log.info({ adminId, packageId: created.id, code: created.code }, 'Admin created package');
    return created;
  }

  async function updatePackage(packageId, data, { adminId, admin, ipAddress } = {}) {
    const existing = await prismaClient.package.findUnique({
      where: { id: packageId },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundError('Package not found');
    }

    const updated = await prismaClient.package.update({
      where: { id: packageId },
      data,
    });
    invalidatePackagesCache();

    await recordAudit({
      admin,
      adminId,
      action: 'PACKAGE_UPDATED',
      targetType: 'PACKAGE',
      targetId: updated.id,
      ipAddress,
      metadata: { code: updated.code, fields: Object.keys(data) },
    });

    log.info({ adminId, packageId: updated.id, code: updated.code }, 'Admin updated package');
    return updated;
  }

  async function listTransactions({
    status,
    phone,
    macAddress,
    mpesaReceiptNumber,
    packageId,
    routerId,
    search,
    from,
    to,
    page = 1,
    limit = 20,
  } = {}) {
    const where = buildTransactionsWhere({
      status,
      phone,
      macAddress,
      mpesaReceiptNumber,
      packageId,
      routerId,
      search,
      from,
      to,
    });

    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      prismaClient.transaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          package: {
            select: { id: true, code: true, name: true, durationMinutes: true },
          },
          session: {
            select: { id: true, status: true, startsAt: true, expiresAt: true },
          },
        },
      }),
      prismaClient.transaction.count({ where }),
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

  async function exportTransactionsCsv(filters = {}) {
    const where = buildTransactionsWhere(filters);
    const rows = await prismaClient.transaction.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 5000,
      include: {
        package: {
          select: { code: true, name: true },
        },
        session: {
          select: { status: true },
        },
      },
    });

    const header = [
      'Time (ISO)',
      'Phone',
      'MAC Address',
      'Package',
      'Amount (KES)',
      'M-Pesa Receipt',
      'Status',
      'Session Status',
      'Result',
    ];

    const lines = [header.map(escapeCsvCell).join(',')];
    for (const tx of rows) {
      lines.push(
        [
          tx.createdAt ? new Date(tx.createdAt).toISOString() : '',
          tx.phone,
          tx.macAddress,
          tx.package?.name || tx.package?.code || '',
          tx.amountKes,
          tx.mpesaReceiptNumber || '',
          tx.status,
          tx.session?.status || '',
          tx.resultDesc || '',
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }

    return `${lines.join('\r\n')}\r\n`;
  }

  async function getTransactionDetail(transactionId) {
    const transaction = await prismaClient.transaction.findUnique({
      where: { id: transactionId },
      include: {
        customer: {
          select: { id: true, phone: true, lastMacAddress: true, isBlocked: true },
        },
        package: {
          select: {
            id: true,
            code: true,
            name: true,
            priceKes: true,
            durationMinutes: true,
            routerProfileName: true,
          },
        },
        session: {
          select: {
            id: true,
            macAddress: true,
            ipAddress: true,
            routerUsername: true,
            routerProfileName: true,
            routerUserId: true,
            durationMinutes: true,
            status: true,
            bytesIn: true,
            bytesOut: true,
            acctSessionTime: true,
            startsAt: true,
            expiresAt: true,
            endedAt: true,
            provisionAttempts: true,
            provisionError: true,
            createdAt: true,
          },
        },
        callbacks: {
          orderBy: { receivedAt: 'asc' },
        },
      },
    });

    if (!transaction) {
      throw new NotFoundError('Transaction not found');
    }

    if (transaction.session) {
      transaction.session = {
        ...transaction.session,
        bytesIn: transaction.session.bytesIn != null ? Number(transaction.session.bytesIn) : null,
        bytesOut: transaction.session.bytesOut != null ? Number(transaction.session.bytesOut) : null,
      };
    }

    return transaction;
  }

  async function reconcileTransaction(transactionId, { adminId } = {}) {
    const transaction = await prismaClient.transaction.findUnique({
      where: { id: transactionId },
      select: { id: true, status: true, checkoutRequestId: true },
    });

    if (!transaction) {
      throw new NotFoundError('Transaction not found');
    }

    if (transaction.status !== 'PENDING') {
      throw new ConflictError(`Transaction is already ${transaction.status} and does not need reconciliation`);
    }

    if (!transaction.checkoutRequestId) {
      throw new ConflictError('Transaction does not have a CheckoutRequestID to query');
    }

    const queryResult = await mpesa.queryStkStatus({
      checkoutRequestId: transaction.checkoutRequestId,
    });

    if (queryResult.state !== 'SETTLED') {
      return {
        reconciled: false,
        state: 'PENDING',
        message: queryResult.resultDesc || 'Transaction is still pending on M-Pesa',
      };
    }

    const settlement = await billing.settleTransaction({
      checkoutRequestId: transaction.checkoutRequestId,
      resultCode: queryResult.resultCode,
      resultDesc: queryResult.resultDesc,
      mpesaReceiptNumber: null,
      paidAmount: null,
      callbackId: null,
      source: 'admin-reconcile',
    });

    log.info(
      { adminId, transactionId, outcome: settlement.outcome, resultCode: queryResult.resultCode },
      'Admin manually reconciled transaction via Daraja STK Query',
    );

    return {
      reconciled: true,
      state: 'SETTLED',
      settlement,
    };
  }

  async function listSessions({ status, macAddress, phone, routerId, search, page = 1, limit = 20 } = {}) {
    const where = {
      ...(status ? { status } : {}),
      ...(macAddress ? { macAddress } : {}),
      ...(phone ? { customer: { phone } } : {}),
      ...(routerId ? { routerId } : {}),
    };

    if (search) {
      const trimmed = search.trim();
      const normalizedPhone = normalizeKenyanPhone(trimmed);
      const orClauses = [
        { macAddress: { contains: trimmed, mode: 'insensitive' } },
        { routerUsername: { contains: trimmed, mode: 'insensitive' } },
        { customer: { phone: { contains: trimmed, mode: 'insensitive' } } },
        { transaction: { mpesaReceiptNumber: { contains: trimmed, mode: 'insensitive' } } },
      ];
      if (normalizedPhone && normalizedPhone !== trimmed) {
        orClauses.push({ customer: { phone: { contains: normalizedPhone, mode: 'insensitive' } } });
      }
      where.OR = orClauses;
    }

    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      prismaClient.session.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          transactionId: true,
          macAddress: true,
          ipAddress: true,
          routerUsername: true,
          routerProfileName: true,
          routerUserId: true,
          durationMinutes: true,
          status: true,
          isOnline: true,
          lastSeenAt: true,
          bytesIn: true,
          bytesOut: true,
          acctSessionTime: true,
          startsAt: true,
          expiresAt: true,
          endedAt: true,
          revokeReason: true,
          provisionAttempts: true,
          provisionError: true,
          createdAt: true,
          customer: {
            select: { id: true, phone: true },
          },
          package: {
            select: { id: true, code: true, name: true },
          },
          transaction: {
            select: { id: true, status: true, amountKes: true, mpesaReceiptNumber: true },
          },
        },
      }),
      prismaClient.session.count({ where }),
    ]);

    return {
      items: items.map((s) => ({
        ...s,
        bytesIn: s.bytesIn != null ? Number(s.bytesIn) : null,
        bytesOut: s.bytesOut != null ? Number(s.bytesOut) : null,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async function retryProvisionSession(sessionId, { adminId, admin, ipAddress } = {}) {
    const session = await prismaClient.session.findUnique({
      where: { id: sessionId },
      include: {
        transaction: {
          select: { id: true, status: true },
        },
      },
    });

    if (!session) {
      throw new NotFoundError('Session not found');
    }

    if (session.transaction?.status !== 'PAID') {
      throw new ConflictError('Cannot provision access for a transaction that is not PAID');
    }

    if (session.status !== 'PROVISIONING') {
      throw new ConflictError(
        `Session is currently ${session.status}; only PROVISIONING sessions can be retried`,
      );
    }

    await queues.enqueueProvisionSession(
      { sessionId: session.id, transactionId: session.transactionId },
      { force: true },
    );

    await recordAudit({
      admin,
      adminId,
      action: 'SESSION_RETRY_PROVISION',
      targetType: 'SESSION',
      targetId: session.id,
      ipAddress,
      metadata: { transactionId: session.transactionId },
    });

    log.info(
      { adminId, sessionId: session.id, transactionId: session.transactionId },
      'Admin re-enqueued session router provisioning',
    );

    return {
      queued: true,
      sessionId: session.id,
      transactionId: session.transactionId,
    };
  }

  async function revokeSession(sessionId, { adminId, admin, reason = null, ipAddress } = {}) {
    const result = await sessions.revokeSession(sessionId, { reason });
    await recordAudit({
      admin,
      adminId,
      action: 'SESSION_REVOKED',
      targetType: 'SESSION',
      targetId: sessionId,
      ipAddress,
      metadata: { reason: reason || null, revoked: result.revoked },
    });
    await invalidateDashboardCache().catch(() => {});
    log.info({ adminId, sessionId, revoked: result.revoked, reason }, 'Admin revoked hotspot session');
    return result;
  }

  async function getRouterStatus() {
    const [status, profiles, activeSessions] = await Promise.all([
      router.getStatus(),
      router.listProfiles(),
      router.listActiveSessions(),
    ]);

    return {
      status,
      profiles,
      activeSessions,
    };
  }

  async function ensureDefaultMockRouter() {
    if (!prismaClient.router || router.driverName !== 'mock') return;
    const existingMock = await prismaClient.router.findFirst({
      where: { driver: 'mock' },
      select: { id: true },
    });
    if (!existingMock) {
      await prismaClient.router.create({
        data: {
          name: 'Local Mock Router',
          driver: 'mock',
          host: '127.0.0.1',
          port: 8728,
          hotspotServer: 'all',
          location: 'Local Development',
          isActive: true,
          lastStatus: 'ONLINE',
          lastLatencyMs: 0,
          lastCheckedAt: new Date(),
        },
      });
    }
  }

  async function syncRouterToFreeRadiusNas(record, plainRadiusSecret) {
    if (!prismaClient?.radNas?.upsert || !record?.host || !plainRadiusSecret) return;
    const coaPort =
      record.port && record.port !== 8728 && record.port !== 8729 ? record.port : 3799;
    await prismaClient.radNas
      .upsert({
        where: { nasname: record.host },
        update: {
          shortname: (record.nasIdentifier || record.name).slice(0, 32),
          ports: coaPort,
          secret: plainRadiusSecret.slice(0, 60),
          description: `Router ${record.name}${record.siteId ? ` (${record.siteId})` : ''}`.slice(0, 200),
        },
        create: {
          nasname: record.host,
          shortname: (record.nasIdentifier || record.name).slice(0, 32),
          type: 'other',
          ports: coaPort,
          secret: plainRadiusSecret.slice(0, 60),
          description: `Router ${record.name}${record.siteId ? ` (${record.siteId})` : ''}`.slice(0, 200),
        },
      })
      .catch((err) => {
        log.warn({ err: err.message, routerId: record.id }, 'Failed to sync Router into FreeRADIUS nas table');
      });
  }

  async function removeRouterFromFreeRadiusNas(nasname, { excludeRouterId = null } = {}) {
    if (!prismaClient?.radNas?.deleteMany || !nasname) return;
    try {
      if (prismaClient.router?.findFirst) {
        const otherActive = await prismaClient.router.findFirst({
          where: {
            ...(excludeRouterId ? { id: { not: excludeRouterId } } : {}),
            host: nasname,
            isActive: true,
            OR: [{ driver: 'radius' }, { radiusSecret: { not: null } }],
          },
          select: { id: true },
        });
        if (otherActive) {
          return;
        }
      }
      await prismaClient.radNas.deleteMany({
        where: { nasname },
      });
    } catch (err) {
      log.warn({ err: err.message, nasname }, 'Failed to remove stale Router entry from FreeRADIUS nas table');
    }
  }

  async function listRouters() {
    await ensureDefaultMockRouter();

    const records = await prismaClient.router.findMany({
      orderBy: [{ createdAt: 'asc' }],
    });

    let liveMockStatus = null;
    if (router.driverName === 'mock' && records.some((r) => r.driver === 'mock')) {
      liveMockStatus = await router.getStatus().catch(() => null);
    }

    return records.map((record) =>
      sanitizeRouterRecord(record, record.driver === 'mock' ? liveMockStatus : null),
    );
  }

  async function createRouter(data, { adminId, admin, ipAddress } = {}) {
    const existing = await prismaClient.router.findUnique({
      where: { name: data.name },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictError(`A router named "${data.name}" already exists`);
    }

    if (data.nasIdentifier) {
      const existingNas = await prismaClient.router.findUnique({
        where: { nasIdentifier: data.nasIdentifier },
        select: { id: true },
      });
      if (existingNas) {
        throw new ConflictError(`A router with NAS identifier "${data.nasIdentifier}" already exists`);
      }
    }

    const encryptionKey =
      config.security?.encryptionKey || (config.isProd ? '' : authConfig?.jwtSecret);
    const encryptedPassword = data.password ? encryptSecret(data.password, encryptionKey) : null;
    const encryptedRadiusSecret = data.radiusSecret
      ? encryptSecret(data.radiusSecret, encryptionKey)
      : null;

    const created = await prismaClient.router.create({
      data: {
        name: data.name,
        nasIdentifier: data.nasIdentifier || null,
        siteId: data.siteId || null,
        driver: data.driver,
        host: data.host,
        port: data.port,
        username: data.username || null,
        password: encryptedPassword,
        radiusSecret: encryptedRadiusSecret,
        useTls: data.useTls,
        hotspotServer: data.hotspotServer,
        location: data.location || null,
        isActive: data.isActive,
        lastStatus: data.driver === 'mock' ? 'ONLINE' : null,
        lastLatencyMs: data.driver === 'mock' ? 0 : null,
        lastCheckedAt: data.driver === 'mock' ? new Date() : null,
      },
    });

    if (created.isActive) {
      const plainRadiusSecret =
        data.radiusSecret || (created.driver === 'radius' ? config.radius?.defaultSecret || '' : '');
      if (plainRadiusSecret) {
        await syncRouterToFreeRadiusNas(created, plainRadiusSecret);
      }
    }

    await recordAudit({
      admin,
      adminId,
      action: 'ROUTER_CREATED',
      targetType: 'ROUTER',
      targetId: created.id,
      ipAddress,
      metadata: { name: created.name, driver: created.driver, host: created.host },
    });

    log.info({ adminId, routerId: created.id, driver: created.driver }, 'Admin created router');

    const liveMockStatus =
      created.driver === 'mock' && router.driverName === 'mock'
        ? await router.getStatus().catch(() => null)
        : null;
    return sanitizeRouterRecord(created, liveMockStatus);
  }

  async function updateRouter(routerId, data, { adminId, admin, ipAddress } = {}) {
    const existing = await prismaClient.router.findUnique({
      where: { id: routerId },
    });
    if (!existing) {
      throw new NotFoundError('Router not found');
    }

    const updateData = { ...data };
    const encryptionKey =
      config.security?.encryptionKey || (config.isProd ? '' : authConfig?.jwtSecret);

    if (updateData.nasIdentifier && updateData.nasIdentifier !== existing.nasIdentifier) {
      const conflictNas = await prismaClient.router.findUnique({
        where: { nasIdentifier: updateData.nasIdentifier },
        select: { id: true },
      });
      if (conflictNas && conflictNas.id !== routerId) {
        throw new ConflictError(
          `A router with NAS identifier "${updateData.nasIdentifier}" already exists`,
        );
      }
    }

    // Never overwrite saved secrets with empty strings when editing other fields.
    if (updateData.password === '' || updateData.password === null) {
      delete updateData.password;
    } else if (updateData.password !== undefined) {
      updateData.password = encryptSecret(updateData.password, encryptionKey);
    }

    if (updateData.radiusSecret === '' || updateData.radiusSecret === null) {
      delete updateData.radiusSecret;
    } else if (updateData.radiusSecret !== undefined) {
      updateData.radiusSecret = encryptSecret(updateData.radiusSecret, encryptionKey);
    }

    const updated = await prismaClient.router.update({
      where: { id: routerId },
      data: updateData,
    });

    // Clean up orphaned FreeRADIUS `nas` row when router host IP changes or router is deactivated/switched off RADIUS.
    if (existing.host && existing.host !== updated.host) {
      await removeRouterFromFreeRadiusNas(existing.host, { excludeRouterId: updated.id });
    }

    if (!updated.isActive) {
      await removeRouterFromFreeRadiusNas(updated.host, { excludeRouterId: updated.id });
    } else if (updated.driver === 'radius' || data.radiusSecret || updated.radiusSecret) {
      const plainSecret =
        data.radiusSecret ||
        (updated.radiusSecret
          ? decryptSecret(updated.radiusSecret, encryptionKey)
          : updated.driver === 'radius'
            ? config.radius?.defaultSecret || ''
            : '');
      if (plainSecret) {
        await syncRouterToFreeRadiusNas(updated, plainSecret);
      }
    } else if (existing.driver === 'radius' || existing.radiusSecret) {
      await removeRouterFromFreeRadiusNas(updated.host, { excludeRouterId: updated.id });
    }

    await recordAudit({
      admin,
      adminId,
      action: 'ROUTER_UPDATED',
      targetType: 'ROUTER',
      targetId: updated.id,
      ipAddress,
      metadata: {
        name: updated.name,
        fields: Object.keys(data).filter((k) => k !== 'password' && k !== 'radiusSecret'),
      },
    });

    log.info({ adminId, routerId: updated.id, driver: updated.driver }, 'Admin updated router');

    const liveMockStatus =
      updated.driver === 'mock' && router.driverName === 'mock'
        ? await router.getStatus().catch(() => null)
        : null;
    return sanitizeRouterRecord(updated, liveMockStatus);
  }

  async function deleteRouter(routerId, { adminId, admin, ipAddress } = {}) {
    const existing = await prismaClient.router.findUnique({
      where: { id: routerId },
    });
    if (!existing) {
      throw new NotFoundError('Router not found');
    }

    await prismaClient.router.delete({
      where: { id: routerId },
    });

    await removeRouterFromFreeRadiusNas(existing.host, { excludeRouterId: routerId });

    await recordAudit({
      admin,
      adminId,
      action: 'ROUTER_DELETED',
      targetType: 'ROUTER',
      targetId: existing.id,
      ipAddress,
      metadata: {
        name: existing.name,
        driver: existing.driver,
        host: existing.host,
        nasIdentifier: existing.nasIdentifier || null,
      },
    });
    await invalidateDashboardCache().catch(() => {});

    log.info({ adminId, routerId: existing.id, name: existing.name }, 'Admin deleted router');
    return { deleted: true, id: existing.id, name: existing.name };
  }

  async function testRouterConnection(routerId, { adminId } = {}) {
    const record = await prismaClient.router.findUnique({
      where: { id: routerId },
    });
    if (!record) {
      throw new NotFoundError('Router not found');
    }

    const startedAt = Date.now();
    let testResult;

    if (record.driver === 'mock') {
      const live = await router.getStatus();
      testResult = {
        connected: Boolean(live.connected),
        status: live.connected ? 'ONLINE' : 'OFFLINE',
        driver: 'mock',
        identity: live.identity || 'Mock-MikroTik-Dev',
        latencyMs: live.latencyMs ?? Date.now() - startedAt,
        activeUsersCount: live.activeUsersCount ?? 0,
        profilesCount: live.profilesCount ?? 0,
        error: null,
      };
    } else if (record.driver === 'radius') {
      const encryptionKey =
        config.security?.encryptionKey || (config.isProd ? '' : authConfig?.jwtSecret);
      const plainSecret = record.radiusSecret
        ? decryptSecret(record.radiusSecret, encryptionKey)
        : config.radius?.defaultSecret || '';
      const radDriver = createRadiusRouter({
        prismaClient,
        nasIp: record.host,
        coaPort: record.port && record.port !== 8728 && record.port !== 8729 ? record.port : 3799,
        radiusSecret: plainSecret,
        nasIdentifier: record.nasIdentifier || record.name,
        log,
      });
      const live = await radDriver.getStatus();
      const hasSecret = Boolean(plainSecret);
      testResult = {
        connected: Boolean(live.connected && hasSecret),
        status: live.connected && hasSecret ? 'ONLINE' : 'OFFLINE',
        driver: 'radius',
        identity: live.identity || record.nasIdentifier || record.host,
        latencyMs: live.latencyMs ?? Date.now() - startedAt,
        activeUsersCount: live.activeUsersCount ?? 0,
        profilesCount: live.profilesCount ?? 0,
        error: hasSecret ? null : 'Missing RADIUS shared secret on this router',
      };
    } else {
      try {
        const encryptionKey =
          config.security?.encryptionKey || (config.isProd ? '' : authConfig?.jwtSecret);
        const plainPassword = record.password
          ? decryptSecret(record.password, encryptionKey)
          : '';
        const probeFn =
          probeMikrotik ||
          (async (cfg) => {
            const client = createMikrotikRouter({ routerConfig: cfg, log });
            return client.getStatus();
          });

        const live = await probeFn({
          driver: 'mikrotik',
          host: record.host,
          port: record.port,
          user: record.username || '',
          password: plainPassword,
          tls: record.useTls,
          tlsRejectUnauthorized: config.router.tlsRejectUnauthorized,
          tlsCa: config.router.tlsCa,
          tlsCaPath: config.router.tlsCaPath,
          timeoutSeconds: 3,
          reuseConnections: false,
          maxRetries: 0,
          hotspotServer: record.hotspotServer || 'all',
        });

        testResult = {
          connected: Boolean(live.connected),
          status: live.connected ? 'ONLINE' : 'OFFLINE',
          driver: 'mikrotik',
          identity: live.identity || record.host,
          latencyMs: live.latencyMs ?? Date.now() - startedAt,
          activeUsersCount: live.activeUsersCount ?? 0,
          profilesCount: live.profilesCount ?? 0,
          error: live.connected ? null : live.error || 'Router did not respond',
        };
      } catch (error) {
        testResult = {
          connected: false,
          status: 'OFFLINE',
          driver: 'mikrotik',
          identity: record.host,
          latencyMs: Date.now() - startedAt,
          activeUsersCount: null,
          profilesCount: null,
          error: error.message || 'Unable to connect to MikroTik router',
        };
      }
    }

    const checkedAt = new Date();
    const updated = await prismaClient.router.update({
      where: { id: record.id },
      data: {
        lastStatus: testResult.status,
        lastLatencyMs: testResult.latencyMs,
        lastCheckedAt: checkedAt,
        lastError: testResult.error,
      },
    });

    log.info(
      { adminId, routerId: record.id, status: testResult.status, latencyMs: testResult.latencyMs },
      'Admin tested router connection',
    );

    return {
      router: sanitizeRouterRecord(updated, testResult),
      test: testResult,
    };
  }

  async function getStatsSummary({ from, to } = {}) {
    const createdAt = buildDateRangeFilter(from, to);
    const txWhere = createdAt ? { createdAt } : {};
    const now = new Date();

    const todayKey = toEatDateKey(now);
    const dayKeys = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      dayKeys.push(toEatDateKey(new Date(now.getTime() - offset * DAY_MS)));
    }
    const sevenDaysStart = eatDayStartUtc(dayKeys[0]);

    const [
      paidAgg,
      pendingCount,
      failedCount,
      liveActiveSessions,
      provisioningSessions,
      activeSessions,
      expiredSessions,
      revokedSessions,
      recentWeekTxs,
    ] = await Promise.all([
      prismaClient.transaction.aggregate({
        where: { ...txWhere, status: 'PAID' },
        _sum: { amountKes: true },
        _count: { _all: true },
      }),
      prismaClient.transaction.count({ where: { ...txWhere, status: 'PENDING' } }),
      prismaClient.transaction.count({ where: { ...txWhere, status: 'FAILED' } }),
      prismaClient.session.count({
        where: {
          status: 'ACTIVE',
          OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
        },
      }),
      prismaClient.session.count({ where: { status: 'PROVISIONING' } }),
      prismaClient.session.count({ where: { status: 'ACTIVE' } }),
      prismaClient.session.count({ where: { status: 'EXPIRED' } }),
      prismaClient.session.count({ where: { status: 'REVOKED' } }),
      prismaClient.transaction.findMany({
        where: { createdAt: { gte: sevenDaysStart } },
        take: 10000,
      }),
    ]);

    const buckets = new Map(
      dayKeys.map((date) => [
        date,
        {
          date,
          label: formatDayLabel(date),
          revenueKes: 0,
          successfulPayments: 0,
          pendingPayments: 0,
          failedPayments: 0,
        },
      ]),
    );

    for (const tx of recentWeekTxs) {
      const key = toEatDateKey(tx.createdAt);
      const bucket = buckets.get(key);
      if (!bucket) continue;
      if (tx.status === 'PAID') {
        bucket.revenueKes += Number(tx.amountKes) || 0;
        bucket.successfulPayments += 1;
      } else if (tx.status === 'PENDING') {
        bucket.pendingPayments += 1;
      } else if (tx.status === 'FAILED') {
        bucket.failedPayments += 1;
      }
    }

    const last7Days = dayKeys.map((date) => {
      const b = buckets.get(date);
      return {
        date: b.date,
        label: b.label,
        revenueKes: b.revenueKes,
        successfulPayments: b.successfulPayments,
      };
    });

    const todayBucket = buckets.get(todayKey) || {
      date: todayKey,
      revenueKes: 0,
      successfulPayments: 0,
      pendingPayments: 0,
      failedPayments: 0,
    };

    let weekRevenueKes = 0;
    let weekPaid = 0;
    let weekFailed = 0;
    let weekPending = 0;
    for (const bucket of buckets.values()) {
      weekRevenueKes += bucket.revenueKes;
      weekPaid += bucket.successfulPayments;
      weekFailed += bucket.failedPayments;
      weekPending += bucket.pendingPayments;
    }

    // Real router online/offline counts
    let routerSummary = { total: 0, online: 0, offline: 0 };
    if (prismaClient.router) {
      const routersList = await listRouters();
      const onlineCount = routersList.filter((r) => r.status === 'ONLINE').length;
      const offlineCount = routersList.filter((r) => r.status === 'OFFLINE').length;
      routerSummary = {
        total: routersList.length,
        online: onlineCount,
        offline: offlineCount,
      };
    } else {
      const live = await router.getStatus().catch(() => null);
      if (live) {
        routerSummary = {
          total: 1,
          online: live.connected ? 1 : 0,
          offline: live.connected ? 0 : 1,
        };
      }
    }

    const paidCount = paidAgg._count._all;
    const totalTransactions = paidCount + pendingCount + failedCount;
    const settledCount = paidCount + failedCount;
    const conversionRatePercent =
      settledCount > 0 ? Number(((paidCount / settledCount) * 100).toFixed(2)) : 0;

    return {
      range: {
        from: from ? from.toISOString() : null,
        to: to ? to.toISOString() : null,
      },
      today: {
        date: todayBucket.date,
        revenueKes: todayBucket.revenueKes,
        successfulPayments: todayBucket.successfulPayments,
        pendingPayments: todayBucket.pendingPayments,
        failedPayments: todayBucket.failedPayments,
      },
      thisWeek: {
        revenueKes: weekRevenueKes,
        successfulPayments: weekPaid,
        failedPayments: weekFailed,
        pendingPayments: weekPending,
      },
      last7Days,
      routers: routerSummary,
      revenue: {
        totalKes: paidAgg._sum.amountKes ?? 0,
        paidTransactions: paidCount,
      },
      transactions: {
        total: totalTransactions,
        pending: pendingCount,
        paid: paidCount,
        failed: failedCount,
        conversionRatePercent,
      },
      sessions: {
        liveActive: liveActiveSessions,
        provisioning: provisioningSessions,
        active: activeSessions,
        expired: expiredSessions,
        revoked: revokedSessions,
      },
    };
  }

  async function getSystemInfo() {
    let adminCounts = { total: 0, active: 0, owners: 0, staff: 0 };
    if (prismaClient.adminUser?.findMany) {
      const admins = await prismaClient.adminUser.findMany({
        select: { role: true, isActive: true },
      });
      adminCounts = {
        total: admins.length,
        active: admins.filter((a) => a.isActive).length,
        owners: admins.filter((a) => a.isActive && normalizeEffectiveRole(a.role) === 'OWNER').length,
        staff: admins.filter((a) => a.isActive && normalizeEffectiveRole(a.role) === 'STAFF').length,
      };
    }

    return {
      environment: config.nodeEnv,
      routerDriver: router.driverName || config.routerDriver,
      mpesaEnv: config.mpesa.env,
      mpesaConfigured: Boolean(mpesa?.isConfigured?.()),
      workersEnabled: config.enableWorkers,
      sessionTimeoutMinutes: authConfig.sessionTimeoutMinutes || config.auth.sessionTimeoutMinutes,
      portalBrandName: config.portal.brandName,
      adminCounts,
    };
  }

  async function getMpesaDiagnostics({ probeCallback = false } = {}) {
    return mpesa.runDiagnostics({ checkCallbackReachability: Boolean(probeCallback) });
  }

  return {
    login,
    getProfile,
    changePassword,
    listAllPackages,
    createPackage,
    updatePackage,
    listTransactions,
    exportTransactionsCsv,
    getTransactionDetail,
    reconcileTransaction,
    listSessions,
    retryProvisionSession,
    revokeSession,
    getRouterStatus,
    listRouters,
    createRouter,
    updateRouter,
    deleteRouter,
    testRouterConnection,
    getStatsSummary,
    getSystemInfo,
    getMpesaDiagnostics,
  };
}

export const adminService = createAdminService();
export default adminService;
