import crypto from 'node:crypto';
import { ConflictError, NotFoundError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { projectPublicPackage } from '../lib/pricing.js';
import { prisma } from '../lib/prisma.js';
import { jobQueues } from '../jobs/queues.js';
import { normalizeVoucherCode } from '../validators/vouchers.validator.js';
import {
  createPricingService,
  pricingService as defaultPricingService,
} from './pricing.service.js';
import { sessionService as defaultSessionService } from './session.service.js';

/**
 * Compute SHA-256 digest of a normalized voucher code.
 * Plaintext voucher codes are never stored in PostgreSQL or written to logs.
 */
export function hashVoucherCode(rawCode) {
  const normalized = normalizeVoucherCode(rawCode);
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function generateVoucherRouterCredentials() {
  const suffix = crypto.randomBytes(5).toString('hex');
  return {
    routerUsername: `wv_${suffix}`,
    routerPassword: crypto.randomBytes(6).toString('hex'),
  };
}

export function createVoucherService({
  prismaClient = prisma,
  sessions = defaultSessionService,
  queues = jobQueues,
  pricing = null,
  log = logger,
} = {}) {
  const resolvedPricing =
    pricing || (prismaClient === prisma ? defaultPricingService : createPricingService({ prismaClient, log }));
  async function redeemVoucher({ code, macAddress, ipAddress = null }) {
    const codeHash = hashVoucherCode(code);
    const now = new Date();

    const existingSession = await prismaClient.session.findFirst({
      where: {
        macAddress,
        OR: [
          { status: 'PROVISIONING' },
          { status: 'ACTIVE', expiresAt: { gt: now } },
          { status: 'ACTIVE', expiresAt: null },
        ],
      },
      select: { id: true, status: true, expiresAt: true },
    });

    if (existingSession) {
      throw new ConflictError('This device already has an active or provisioning WiFi session', {
        sessionId: existingSession.id,
        status: existingSession.status,
        expiresAt: existingSession.expiresAt,
      });
    }

    const { session: createdSession, pkg } = await prismaClient.$transaction(async (tx) => {
      // Lock the voucher row so concurrent redemptions of the same code can never succeed twice.
      const rows = await tx.$queryRaw`
        SELECT id, status, package_id, expires_at
        FROM vouchers
        WHERE code_hash = ${codeHash}
        FOR UPDATE
      `;

      const voucher = Array.isArray(rows) ? rows[0] : null;
      if (!voucher) {
        throw new NotFoundError('Voucher code is invalid');
      }

      if (voucher.status === 'REDEEMED') {
        throw new ConflictError('This voucher has already been used');
      }

      if (voucher.status === 'CANCELLED') {
        throw new ConflictError('This voucher is no longer valid');
      }

      if (voucher.expires_at && new Date(voucher.expires_at) <= now) {
        throw new ConflictError('This voucher has expired');
      }

      const foundPkg = await tx.package.findFirst({
        where: { id: voucher.package_id, isActive: true },
        select: {
          id: true,
          code: true,
          name: true,
          durationMinutes: true,
          downloadSpeedKbps: true,
          uploadSpeedKbps: true,
          dataLimitMb: true,
          maxDevices: true,
          routerProfileName: true,
        },
      });

      if (!foundPkg) {
        throw new NotFoundError('The WiFi package linked to this voucher is no longer available');
      }

      await tx.voucher.update({
        where: { id: voucher.id },
        data: {
          status: 'REDEEMED',
          redeemedAt: now,
          redeemedByMac: macAddress,
        },
      });

      const creds = generateVoucherRouterCredentials();
      const newSession = await tx.session.create({
        data: {
          voucherId: voucher.id,
          packageId: foundPkg.id,
          macAddress,
          ipAddress,
          routerUsername: creds.routerUsername,
          routerPassword: creds.routerPassword,
          routerProfileName: foundPkg.routerProfileName,
          durationMinutes: foundPkg.durationMinutes,
          status: 'PROVISIONING',
        },
      });

      return { session: newSession, pkg: foundPkg };
    });

    log.info(
      { sessionId: createdSession.id, packageCode: pkg.code, macAddress },
      'Voucher redeemed; provisioning hotspot session',
    );

    const settings = await resolvedPricing.getSettings().catch(() => ({ showSpeedOnPortal: false }));
    const publicPkg = projectPublicPackage(pkg, { showSpeedOnPortal: Boolean(settings?.showSpeedOnPortal) });

    try {
      const provResult = await sessions.provisionSession(createdSession.id);
      const active = provResult.session || createdSession;
      const expiresAt = active.expiresAt || null;
      const remainingSeconds = expiresAt
        ? Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000))
        : null;

      return {
        sessionId: active.id,
        status: active.status || 'ACTIVE',
        macAddress: active.macAddress,
        startsAt: active.startsAt || null,
        expiresAt,
        remainingSeconds,
        loggedInImmediately: Boolean(provResult.loggedInImmediately),
        routerLogin: {
          username: createdSession.routerUsername,
          password: createdSession.routerPassword,
        },
        package: publicPkg,
      };
    } catch (error) {
      log.warn(
        { err: error, sessionId: createdSession.id },
        'Immediate router provisioning failed after voucher redeem; enqueueing retry',
      );
      await queues
        .enqueueProvisionSession({ sessionId: createdSession.id, transactionId: null })
        .catch(() => {});

      return {
        sessionId: createdSession.id,
        status: 'PROVISIONING',
        macAddress: createdSession.macAddress,
        startsAt: null,
        expiresAt: null,
        remainingSeconds: null,
        loggedInImmediately: false,
        package: publicPkg,
      };
    }
  }

  return {
    redeemVoucher,
  };
}

export const voucherService = createVoucherService();
export default voucherService;
