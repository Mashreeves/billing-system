import crypto from 'node:crypto';
import { config } from '../config/index.js';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { projectPublicPackage } from '../lib/pricing.js';
import { prisma } from '../lib/prisma.js';
import {
  computeVoucherLookupHashes,
  enforceMinResponseTime,
  extractVoucherLast4,
  generateSecureVoucherCode,
  hashVoucherCode,
  maskVoucherLast4,
  normalizeVoucherCode,
} from '../lib/voucherCrypto.js';
import {
  createVoucherLockoutGuard,
  voucherLockoutGuard as defaultLockoutGuard,
} from '../lib/voucherLockout.js';
import { jobQueues } from '../jobs/queues.js';
import {
  createNotificationService,
  notificationService as defaultNotificationService,
} from './notification.service.js';
import {
  createPricingService,
  pricingService as defaultPricingService,
} from './pricing.service.js';
import { sessionService as defaultSessionService } from './session.service.js';
import { maskMacAddress, maskPhoneNumber, smsService as defaultSmsService } from './sms.js';

export {
  computeVoucherLookupHashes,
  extractVoucherLast4,
  generateSecureVoucherCode,
  hashVoucherCode,
  maskVoucherLast4,
  normalizeVoucherCode,
};

const GENERIC_INVALID_CODE_MSG = 'Invalid or expired code';
const MAX_CODE_GENERATION_RETRIES = 6;

function generateVoucherRouterCredentials() {
  const suffix = crypto.randomBytes(5).toString('hex');
  return {
    routerUsername: `wv_${suffix}`,
    routerPassword: crypto.randomBytes(6).toString('hex'),
  };
}

function hashRecoveryOtp(challengeId, code) {
  return crypto
    .createHash('sha256')
    .update(`vrec:${challengeId}:${String(code).trim()}`, 'utf8')
    .digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isUniqueConstraintError(err, fieldHint = null) {
  if (!err || err.code !== 'P2002') return false;
  if (!fieldHint) return true;
  const target = err.meta?.target;
  if (Array.isArray(target)) return target.some((t) => String(t).includes(fieldHint));
  if (typeof target === 'string') return target.includes(fieldHint);
  return String(err.message || '').includes(fieldHint);
}

export function createVoucherService({
  prismaClient = prisma,
  sessions = defaultSessionService,
  queues = jobQueues,
  pricing = null,
  notifications = null,
  sms = defaultSmsService,
  lockout = null,
  voucherConfig = config.vouchers,
  portalConfig = config.portal,
  switchConfig = config.deviceSwitch,
  log = logger,
} = {}) {
  const resolvedPricing =
    pricing || (prismaClient === prisma ? defaultPricingService : createPricingService({ prismaClient, log }));
  const resolvedLockout =
    lockout ||
    (prismaClient === prisma
      ? defaultLockoutGuard
      : createVoucherLockoutGuard({ prismaClient, redisClient: null, log }));
  const resolvedNotifications =
    notifications ||
    (prismaClient === prisma && sms === defaultSmsService
      ? defaultNotificationService
      : createNotificationService({ prismaClient, sms, portalConfig, log }));

  const effectivePepper = () => voucherConfig?.pepper || config.vouchers.pepper;
  const effectivePreviousPepper = () => voucherConfig?.previousPepper ?? config.vouchers.previousPepper;
  const effectiveMinResponseMs = () =>
    voucherConfig?.minResponseMs !== undefined ? voucherConfig.minResponseMs : config.vouchers.minResponseMs;

  async function resolveKnownPhoneForMac(macAddress, explicitPhone = null) {
    if (explicitPhone) return explicitPhone;
    if (!macAddress || !prismaClient?.customer?.findFirst) return null;
    try {
      const cust = await prismaClient.customer.findFirst({
        where: { lastMacAddress: macAddress },
        select: { phone: true },
      });
      return cust?.phone || null;
    } catch {
      return null;
    }
  }

  /**
   * Issues exactly ONE post-payment voucher (source = PAYMENT) linked uniquely to `transaction.id`.
   * Duplicate callbacks, job retries, and manual re-provisioning NEVER create a second voucher
   * and NEVER return the plaintext code a second time.
   */
  async function issuePaymentVoucherForTransaction({ transaction, session }) {
    if (!transaction?.id) {
      throw new Error('transaction.id is required to issue a payment voucher');
    }

    const existing = prismaClient.voucher?.findUnique
      ? await prismaClient.voucher
          .findUnique({ where: { transactionId: transaction.id } })
          .catch(() => null)
      : null;

    if (existing) {
      return {
        created: false,
        voucher: existing,
        plainCode: null,
        last4: existing.codeLast4 || extractVoucherLast4(existing.codePrefix),
        maskedCode: maskVoucherLast4(existing.codeLast4 || existing.codePrefix),
      };
    }

    const now = new Date();
    const expiresAt = session?.expiresAt ? new Date(session.expiresAt) : null;
    const boundMacAddress = session?.macAddress || transaction.macAddress || null;
    const boundPhone = transaction.phone || null;

    for (let attempt = 0; attempt < MAX_CODE_GENERATION_RETRIES; attempt += 1) {
      const plainCode = generateSecureVoucherCode();
      const codeHash = hashVoucherCode(plainCode, effectivePepper());
      const codeLast4 = extractVoucherLast4(plainCode);
      const maskedCode = maskVoucherLast4(codeLast4);

      try {
        const voucher = await prismaClient.voucher.create({
          data: {
            source: 'PAYMENT',
            codeHash,
            codePrefix: maskedCode,
            codeLast4,
            packageId: transaction.packageId,
            transactionId: transaction.id,
            customerId: transaction.customerId || null,
            boundSessionId: session?.id || null,
            boundMacAddress,
            boundPhone,
            status: 'ACTIVE',
            issuedAt: now,
            expiresAt,
          },
        });

        await resolvedLockout.storeOneTimeReveal(transaction.id, {
          plainCode,
          macAddress: boundMacAddress,
        });

        log.info(
          {
            voucherId: voucher.id,
            transactionId: transaction.id,
            sessionId: session?.id || null,
            maskedCode,
            source: 'PAYMENT',
          },
          'Issued post-payment voucher code',
        );

        return {
          created: true,
          voucher,
          plainCode,
          last4: codeLast4,
          maskedCode,
        };
      } catch (error) {
        if (isUniqueConstraintError(error, 'transaction_id')) {
          const raced = await prismaClient.voucher.findUnique({
            where: { transactionId: transaction.id },
          });
          return {
            created: false,
            voucher: raced,
            plainCode: null,
            last4: raced?.codeLast4 || '',
            maskedCode: maskVoucherLast4(raced?.codeLast4 || raced?.codePrefix || ''),
          };
        }
        if (isUniqueConstraintError(error, 'code_hash') && attempt < MAX_CODE_GENERATION_RETRIES - 1) {
          log.warn({ attempt: attempt + 1 }, 'Retrying payment voucher generation after rare hash collision');
          continue;
        }
        throw error;
      }
    }

    throw new Error('Unable to generate a unique voucher code after maximum retries');
  }

  /**
   * One-time reveal fallback for polling clients right after payment completes.
   * Atomically consumes and deletes the ephemeral encrypted Redis buffer so the server
   * NEVER returns the plaintext code again after issuing it.
   */
  async function claimOneTimePaymentCode({ transactionId, macAddress }) {
    const voucher = await prismaClient.voucher.findUnique({
      where: { transactionId },
      select: {
        id: true,
        source: true,
        codeLast4: true,
        codePrefix: true,
        boundMacAddress: true,
        expiresAt: true,
        issuedCodeShownAt: true,
        status: true,
      },
    });

    if (!voucher || voucher.source !== 'PAYMENT') {
      throw new NotFoundError('No payment voucher found for this transaction');
    }

    if (voucher.boundMacAddress && voucher.boundMacAddress !== macAddress) {
      throw new ForbiddenError('This payment voucher belongs to another device');
    }

    const last4 = voucher.codeLast4 || extractVoucherLast4(voucher.codePrefix);
    const maskedCode = maskVoucherLast4(last4);

    if (voucher.issuedCodeShownAt) {
      return {
        code: null,
        maskedCode,
        last4,
        expiresAt: voucher.expiresAt,
        alreadyShown: true,
      };
    }

    const plainCode = await resolvedLockout.consumeOneTimeReveal(transactionId, macAddress);
    if (!plainCode) {
      return {
        code: null,
        maskedCode,
        last4,
        expiresAt: voucher.expiresAt,
        alreadyShown: true,
      };
    }

    await prismaClient.voucher
      .update({
        where: { id: voucher.id },
        data: { issuedCodeShownAt: new Date() },
      })
      .catch(() => {});

    return {
      code: plainCode,
      maskedCode,
      last4,
      expiresAt: voucher.expiresAt,
      alreadyShown: false,
    };
  }

  /**
   * Unified constant-time-safe redemption for BOTH ADMIN_BATCH and PAYMENT vouchers:
   *   - Enforces escalating Redis lockouts across IP, MAC, and phone (when known).
   *   - Looks up by HMAC-SHA256 hash only (supports VOUCHER_PEPPER_PREVIOUS rotation).
   *   - Returns uniform "Invalid or expired code" with padded minimum response time on failure.
   *   - Enforces MAC binding on PAYMENT vouchers using existing switch-device SMS OTP rules.
   */
  async function redeemVoucher({
    code,
    macAddress,
    ipAddress = null,
    phone = null,
    requestIp = null,
  }) {
    const startedAt = Date.now();
    const effectiveIp = requestIp || ipAddress || null;
    const knownPhone = await resolveKnownPhoneForMac(macAddress, phone);

    // 1. Check escalating lockout across IP, MAC, and known phone
    const lockState = await resolvedLockout.checkLockout({
      ipAddress: effectiveIp,
      macAddress,
      phone: knownPhone,
    });
    if (lockState.locked) {
      await enforceMinResponseTime(startedAt, effectiveMinResponseMs());
      throw new AppError('Too many failed code attempts. Please try again later.', {
        statusCode: 429,
        code: 'VOUCHER_LOCKED_OUT',
        details: {
          retryAfterSeconds: lockState.retryAfterSeconds,
          lockoutLevel: lockState.lockoutLevel,
          scope: lockState.scope,
        },
      });
    }

    const lookupHashes = computeVoucherLookupHashes(code, {
      pepper: effectivePepper(),
      previousPepper: effectivePreviousPepper(),
    });
    const now = new Date();

    const expiredCodeMessage = 'This code has expired. Buy a new package.';

    async function failGeneric(internalReason, extraPhone = null, { isOwnedExpired = false } = {}) {
      const failOutcome = await resolvedLockout.recordFailure({
        ipAddress: effectiveIp,
        macAddress,
        phone: extraPhone || knownPhone,
        reason: internalReason,
      });
      await enforceMinResponseTime(startedAt, effectiveMinResponseMs());
      if (failOutcome.locked) {
        throw new AppError('Too many failed code attempts. Please try again later.', {
          statusCode: 429,
          code: 'VOUCHER_LOCKED_OUT',
          details: {
            retryAfterSeconds: failOutcome.retryAfterSeconds,
            lockoutLevel: failOutcome.lockoutLevel,
            scope: failOutcome.scope,
          },
        });
      }
      if (isOwnedExpired) {
        throw new AppError(expiredCodeMessage, {
          statusCode: 400,
          code: 'VOUCHER_EXPIRED',
        });
      }
      throw new AppError(GENERIC_INVALID_CODE_MSG, {
        statusCode: 400,
        code: 'INVALID_VOUCHER_CODE',
      });
    }

    // 2. Hash-indexed lookup inside a transaction (FOR UPDATE on real PostgreSQL)
    const txResult = await prismaClient.$transaction(async (tx) => {
      let voucherRow = null;
      if (tx.$queryRaw) {
        const primaryHash = lookupHashes[0];
        const secondaryHash = lookupHashes[1] || primaryHash;
        const rows = await tx.$queryRaw`
          SELECT
            id,
            source,
            status,
            package_id,
            transaction_id,
            bound_session_id,
            bound_mac_address,
            bound_phone,
            expires_at
          FROM vouchers
          WHERE code_hash = ${primaryHash} OR code_hash = ${secondaryHash}
          FOR UPDATE
        `;
        voucherRow = Array.isArray(rows) ? rows[0] || null : null;
      } else if (tx.voucher?.findFirst) {
        const found = await tx.voucher.findFirst({
          where: { codeHash: { in: lookupHashes } },
        });
        if (found) {
          voucherRow = {
            id: found.id,
            source: found.source || 'ADMIN_BATCH',
            status: found.status,
            package_id: found.packageId,
            transaction_id: found.transactionId || null,
            bound_session_id: found.boundSessionId || null,
            bound_mac_address: found.boundMacAddress || null,
            bound_phone: found.boundPhone || null,
            expires_at: found.expiresAt || null,
          };
        }
      }

      if (!voucherRow) {
        return { outcome: 'invalid', reason: 'not_found' };
      }

      const source = voucherRow.source || 'ADMIN_BATCH';
      const status = voucherRow.status;
      const isOwnedByThisDevice = Boolean(
        voucherRow.bound_mac_address && voucherRow.bound_mac_address === macAddress,
      );

      // Reject revoked, cancelled, or replaced codes uniformly
      if (status === 'CANCELLED' || status === 'REVOKED' || status === 'REPLACED') {
        return { outcome: 'invalid', reason: status.toLowerCase(), boundPhone: voucherRow.bound_phone };
      }

      if (status === 'EXPIRED') {
        return {
          outcome: 'invalid',
          reason: 'expired',
          boundPhone: voucherRow.bound_phone,
          isOwnedExpired: isOwnedByThisDevice,
        };
      }

      const graceMs = Math.max(0, Number(config.expiry?.graceSeconds || 0)) * 1000;
      if (voucherRow.expires_at && new Date(voucherRow.expires_at).getTime() + graceMs <= now.getTime()) {
        if (status === 'ACTIVE' || status === 'UNUSED' || status === 'REDEEMED') {
          await tx.voucher
            .update({ where: { id: voucherRow.id }, data: { status: 'EXPIRED' } })
            .catch(() => {});
        }
        return {
          outcome: 'invalid',
          reason: 'expired',
          boundPhone: voucherRow.bound_phone,
          isOwnedExpired: isOwnedByThisDevice,
        };
      }

      // --- Path A: Post-Payment Voucher (source === 'PAYMENT') ---
      if (source === 'PAYMENT') {
        if (status !== 'ACTIVE') {
          return { outcome: 'invalid', reason: `payment_${status.toLowerCase()}`, boundPhone: voucherRow.bound_phone };
        }

        const boundSession = voucherRow.bound_session_id
          ? await tx.session.findUnique({
              where: { id: voucherRow.bound_session_id },
              include: {
                package: {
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
                },
              },
            })
          : null;

        if (!boundSession || boundSession.status === 'REVOKED' || boundSession.status === 'EXPIRED') {
          await tx.voucher
            .update({ where: { id: voucherRow.id }, data: { status: 'EXPIRED' } })
            .catch(() => {});
          const ownedExpired =
            boundSession?.status === 'EXPIRED' &&
            (isOwnedByThisDevice || boundSession.macAddress === macAddress);
          return {
            outcome: 'invalid',
            reason: boundSession?.status === 'EXPIRED' ? 'session_expired' : 'session_ended',
            boundPhone: voucherRow.bound_phone,
            isOwnedExpired: ownedExpired,
          };
        }

        if (
          boundSession.status === 'ACTIVE' &&
          boundSession.expiresAt &&
          new Date(boundSession.expiresAt).getTime() + graceMs <= now.getTime()
        ) {
          await tx.session.update({
            where: { id: boundSession.id },
            data: { status: 'EXPIRED', isOnline: false, endedAt: boundSession.expiresAt, endedReason: 'TIME_EXPIRED' },
          });
          await tx.voucher
            .update({ where: { id: voucherRow.id }, data: { status: 'EXPIRED' } })
            .catch(() => {});
          return {
            outcome: 'invalid',
            reason: 'session_expired',
            boundPhone: voucherRow.bound_phone,
            isOwnedExpired: isOwnedByThisDevice || boundSession.macAddress === macAddress,
          };
        }

        const boundMac = boundSession.macAddress || voucherRow.bound_mac_address;
        if (boundMac && boundMac !== macAddress) {
          return {
            outcome: 'wrong_device',
            voucherId: voucherRow.id,
            boundMac,
            boundPhone: voucherRow.bound_phone,
            session: boundSession,
          };
        }

        await tx.voucher.update({
          where: { id: voucherRow.id },
          data: { redeemedAt: now, redeemedByMac: macAddress },
        });

        return {
          outcome: 'payment_same_device',
          voucherId: voucherRow.id,
          boundPhone: voucherRow.bound_phone,
          session: boundSession,
        };
      }

      // --- Path B: Admin Batch Voucher (source === 'ADMIN_BATCH') ---
      if (status !== 'UNUSED') {
        return { outcome: 'invalid', reason: 'already_redeemed' };
      }

      const existingSession = await tx.session.findFirst({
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
        return { outcome: 'device_already_active', existingSession };
      }

      const foundPkg = await tx.package.findFirst({
        where: { id: voucherRow.package_id, isActive: true },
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
        return { outcome: 'invalid', reason: 'package_inactive' };
      }

      const creds = generateVoucherRouterCredentials();
      const newSession = await tx.session.create({
        data: {
          voucherId: voucherRow.id,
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

      await tx.voucher.update({
        where: { id: voucherRow.id },
        data: {
          status: 'REDEEMED',
          redeemedAt: now,
          redeemedByMac: macAddress,
          boundMacAddress: macAddress,
          boundSessionId: newSession.id,
        },
      });

      return { outcome: 'batch_redeemed', session: newSession, pkg: foundPkg };
    });

    if (txResult.outcome === 'invalid') {
      return failGeneric(txResult.reason, txResult.boundPhone || null, {
        isOwnedExpired: Boolean(txResult.isOwnedExpired),
      });
    }

    if (txResult.outcome === 'device_already_active') {
      throw new ConflictError('This device already has an active or provisioning WiFi session', {
        sessionId: txResult.existingSession.id,
        status: txResult.existingSession.status,
        expiresAt: txResult.existingSession.expiresAt,
      });
    }

    if (txResult.outcome === 'wrong_device') {
      await resolvedLockout.recordSecurityEvent({
        eventType: 'WRONG_DEVICE_ATTEMPT',
        scope: 'mac',
        ipAddress: effectiveIp,
        macAddress,
        phone: txResult.boundPhone || knownPhone,
        reason: 'session_bound_to_other_device',
      });

      const eligibility = sessions.evaluateSwitchEligibility
        ? sessions.evaluateSwitchEligibility(txResult.session, now)
        : {
            canSwitchDevice: (txResult.session.switchCount || 0) < (switchConfig?.maxPerSession ?? 1),
            switchesUsed: txResult.session.switchCount || 0,
            maxSwitches: switchConfig?.maxPerSession ?? 1,
            switchesRemaining: Math.max(
              0,
              (switchConfig?.maxPerSession ?? 1) - (txResult.session.switchCount || 0),
            ),
            cooldownRemainingSeconds: 0,
            switchBlockedReason: null,
          };

      const remainingSeconds = txResult.session.expiresAt
        ? Math.max(0, Math.floor((new Date(txResult.session.expiresAt).getTime() - now.getTime()) / 1000))
        : (txResult.session.durationMinutes || 0) * 60;

      throw new AppError(
        'This WiFi code is already bound to another device. Verify your phone number with an SMS code to switch it to this device.',
        {
          statusCode: 409,
          code: 'SESSION_BOUND_TO_OTHER_DEVICE',
          details: {
            sessionId: txResult.session.id,
            transactionId: txResult.session.transactionId || null,
            maskedPhone: maskPhoneNumber(txResult.boundPhone),
            maskedBoundMac: maskMacAddress(txResult.boundMac),
            packageName: txResult.session.package?.name || null,
            expiresAt: txResult.session.expiresAt,
            remainingSeconds,
            ...eligibility,
            macRandomizationHint: true,
          },
        },
      );
    }

    // Valid redemption/reconnection -> clear active failure counters
    await resolvedLockout.clearFailures({
      ipAddress: effectiveIp,
      macAddress,
      phone: txResult.boundPhone || knownPhone,
    });

    const settings = await resolvedPricing.getSettings().catch(() => ({ showSpeedOnPortal: false }));

    if (txResult.outcome === 'payment_same_device') {
      const active = txResult.session;
      const publicPkg = active.package
        ? projectPublicPackage(active.package, { showSpeedOnPortal: Boolean(settings?.showSpeedOnPortal) })
        : null;

      if (active.status === 'PROVISIONING') {
        try {
          const prov = await sessions.provisionSession(active.id);
          const ready = prov.session || active;
          return {
            sessionId: ready.id,
            status: ready.status || 'ACTIVE',
            macAddress: ready.macAddress,
            startsAt: ready.startsAt || null,
            expiresAt: ready.expiresAt || null,
            remainingSeconds: ready.expiresAt
              ? Math.max(0, Math.floor((new Date(ready.expiresAt).getTime() - Date.now()) / 1000))
              : null,
            loggedInImmediately: Boolean(prov.loggedInImmediately),
            reconnected: true,
            routerLogin: { username: ready.routerUsername, password: ready.routerPassword },
            package: publicPkg,
          };
        } catch {
          await queues
            .enqueueProvisionSession({ sessionId: active.id, transactionId: active.transactionId })
            .catch(() => {});
          return {
            sessionId: active.id,
            status: 'PROVISIONING',
            macAddress: active.macAddress,
            startsAt: null,
            expiresAt: null,
            remainingSeconds: null,
            loggedInImmediately: false,
            reconnected: true,
            package: publicPkg,
          };
        }
      }

      return {
        sessionId: active.id,
        status: 'ACTIVE',
        macAddress: active.macAddress,
        startsAt: active.startsAt || null,
        expiresAt: active.expiresAt || null,
        remainingSeconds: active.expiresAt
          ? Math.max(0, Math.floor((new Date(active.expiresAt).getTime() - Date.now()) / 1000))
          : null,
        loggedInImmediately: false,
        reconnected: true,
        routerLogin: { username: active.routerUsername, password: active.routerPassword },
        package: publicPkg,
      };
    }

    // Batch voucher redeemed -> provision hotspot session on router
    const createdSession = txResult.session;
    const pkg = txResult.pkg;
    const publicPkg = projectPublicPackage(pkg, { showSpeedOnPortal: Boolean(settings?.showSpeedOnPortal) });

    log.info(
      { sessionId: createdSession.id, packageCode: pkg.code, macAddress },
      'Admin batch voucher redeemed; provisioning hotspot session',
    );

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

  /**
   * "Lost your code?" Step 1: Verify phone has an active paid session and send a 6-digit SMS OTP.
   */
  async function requestLostCodeReplacement({ phone, macAddress, ipAddress = null, requestIp = null }) {
    const effectiveIp = requestIp || ipAddress || null;
    const lockState = await resolvedLockout.checkLockout({
      ipAddress: effectiveIp,
      macAddress,
      phone,
    });
    if (lockState.locked) {
      throw new AppError('Too many attempts. Please try again later.', {
        statusCode: 429,
        code: 'VOUCHER_LOCKED_OUT',
        details: {
          retryAfterSeconds: lockState.retryAfterSeconds,
          lockoutLevel: lockState.lockoutLevel,
          scope: lockState.scope,
        },
      });
    }

    const now = new Date();
    const activeSession = await prismaClient.session.findFirst({
      where: {
        status: 'ACTIVE',
        OR: [{ expiresAt: { gt: now } }, { expiresAt: null }],
        transaction: { phone, status: 'PAID' },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        transaction: { select: { id: true, phone: true } },
        package: { select: { id: true, name: true } },
      },
    });

    if (!activeSession) {
      await resolvedLockout.recordFailure({
        ipAddress: effectiveIp,
        macAddress,
        phone,
        reason: 'lost_code_no_active_session',
      });
      throw new NotFoundError('No active paid WiFi session was found for that phone number.');
    }

    if (prismaClient.voucherRecoveryOtp?.updateMany) {
      await prismaClient.voucherRecoveryOtp.updateMany({
        where: { sessionId: activeSession.id, consumedAt: null },
        data: { consumedAt: now },
      });
    }

    const challengeId = crypto.randomUUID();
    const otpCode = String(crypto.randomInt(100000, 1000000));
    const ttlSeconds = switchConfig?.otpTtlSeconds ?? 300;
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

    await prismaClient.voucherRecoveryOtp.create({
      data: {
        id: challengeId,
        sessionId: activeSession.id,
        phone,
        macAddress,
        codeHash: hashRecoveryOtp(challengeId, otpCode),
        attempts: 0,
        maxAttempts: switchConfig?.otpMaxAttempts ?? 5,
        expiresAt,
      },
    });

    const ttlMinutes = Math.max(1, Math.round(ttlSeconds / 60));
    if (resolvedNotifications?.sendDeviceSwitchOtp) {
      await resolvedNotifications.sendDeviceSwitchOtp({
        sessionId: activeSession.id,
        transactionId: activeSession.transactionId,
        challengeId,
        phone,
        otpCode,
        ttlMinutes,
        ipAddress: effectiveIp,
      });
    } else {
      await sms.sendSms({
        to: phone,
        message: `Your ${portalConfig?.brandName || 'WiFi Hotspot'} code-recovery OTP is ${otpCode}. Valid for ${ttlMinutes} min.`,
        category: 'device_switch_otp',
        metadata: { sessionId: activeSession.id, challengeId },
      });
    }

    return {
      challengeId,
      sessionId: activeSession.id,
      maskedPhone: maskPhoneNumber(phone),
      expiresAt,
      expiresInSeconds: ttlSeconds,
    };
  }

  /**
   * "Lost your code?" Step 2: Verify SMS OTP, invalidate all active PAYMENT vouchers on that
   * session (status = REPLACED so old codes immediately stop working), and issue ONE fresh
   * replacement code returned ONCE (plus non-blocking redacted SMS).
   */
  async function verifyLostCodeReplacement({
    challengeId,
    code,
    macAddress,
    ipAddress = null,
    requestIp = null,
  }) {
    const effectiveIp = requestIp || ipAddress || null;
    const now = new Date();

    const challenge = await prismaClient.voucherRecoveryOtp.findUnique({
      where: { id: challengeId },
      include: {
        session: {
          include: {
            package: { select: { id: true, name: true } },
            transaction: { select: { id: true, phone: true, customerId: true } },
          },
        },
      },
    });

    if (!challenge || !challenge.session) {
      throw new NotFoundError('Verification code challenge was not found. Request a new SMS code.');
    }

    const lockState = await resolvedLockout.checkLockout({
      ipAddress: effectiveIp,
      macAddress,
      phone: challenge.phone,
    });
    if (lockState.locked) {
      throw new AppError('Too many failed verification attempts. Please try again later.', {
        statusCode: 429,
        code: 'VOUCHER_LOCKED_OUT',
        details: {
          retryAfterSeconds: lockState.retryAfterSeconds,
          lockoutLevel: lockState.lockoutLevel,
          scope: lockState.scope,
        },
      });
    }

    if (challenge.consumedAt) {
      throw new AppError('This verification code has already been used. Request a new code.', {
        statusCode: 409,
        code: 'OTP_ALREADY_USED',
      });
    }
    if (new Date(challenge.expiresAt) <= now) {
      throw new AppError('This verification code has expired. Request a new code.', {
        statusCode: 410,
        code: 'OTP_EXPIRED',
      });
    }
    if (challenge.macAddress !== macAddress) {
      throw new ForbiddenError('This verification code was requested from a different device.');
    }
    if (challenge.attempts >= challenge.maxAttempts) {
      throw new AppError('Too many incorrect code attempts. Request a new SMS code.', {
        statusCode: 429,
        code: 'OTP_MAX_ATTEMPTS',
      });
    }

    const expectedHash = hashRecoveryOtp(challenge.id, code);
    if (!safeEqualHex(expectedHash, challenge.codeHash)) {
      const nextAttempts = challenge.attempts + 1;
      const exhausted = nextAttempts >= challenge.maxAttempts;
      await prismaClient.voucherRecoveryOtp.update({
        where: { id: challenge.id },
        data: { attempts: nextAttempts, ...(exhausted ? { consumedAt: now } : {}) },
      });
      await resolvedLockout.recordFailure({
        ipAddress: effectiveIp,
        macAddress,
        phone: challenge.phone,
        reason: 'lost_code_invalid_otp',
      });
      throw new AppError('Invalid verification code. Please check your SMS and try again.', {
        statusCode: exhausted ? 429 : 400,
        code: exhausted ? 'OTP_MAX_ATTEMPTS' : 'INVALID_OTP',
      });
    }

    const session = challenge.session;
    if (
      session.status !== 'ACTIVE' ||
      (session.expiresAt && new Date(session.expiresAt) <= now)
    ) {
      throw new AppError('Your WiFi session has already expired. Buy a new package.', {
        statusCode: 409,
        code: 'SESSION_EXPIRED',
      });
    }

    // Consume OTP + replace old active voucher(s) + create fresh replacement voucher atomically
    let replacement = null;
    for (let attempt = 0; attempt < MAX_CODE_GENERATION_RETRIES; attempt += 1) {
      const plainCode = generateSecureVoucherCode();
      const codeHash = hashVoucherCode(plainCode, effectivePepper());
      const codeLast4 = extractVoucherLast4(plainCode);
      const maskedCode = maskVoucherLast4(codeLast4);

      try {
        replacement = await prismaClient.$transaction(async (tx) => {
          const consumed = await tx.voucherRecoveryOtp.updateMany({
            where: { id: challenge.id, consumedAt: null },
            data: { consumedAt: now },
          });
          if (consumed && typeof consumed.count === 'number' && consumed.count === 0) {
            throw new AppError('This verification code has already been used.', {
              statusCode: 409,
              code: 'OTP_ALREADY_USED',
            });
          }

          const newVoucher = await tx.voucher.create({
            data: {
              source: 'PAYMENT',
              codeHash,
              codePrefix: maskedCode,
              codeLast4,
              packageId: session.packageId,
              customerId: session.customerId || session.transaction?.customerId || null,
              boundSessionId: session.id,
              boundMacAddress: session.macAddress,
              boundPhone: challenge.phone,
              status: 'ACTIVE',
              issuedAt: now,
              issuedCodeShownAt: now,
              expiresAt: session.expiresAt,
            },
          });

          const prevReplaced = await tx.voucher.updateMany({
            where: {
              boundSessionId: session.id,
              source: 'PAYMENT',
              status: 'ACTIVE',
              id: { not: newVoucher.id },
            },
            data: {
              status: 'REPLACED',
              replacedByVoucherId: newVoucher.id,
            },
          });

          return {
            voucher: newVoucher,
            plainCode,
            last4: codeLast4,
            maskedCode,
            replacedCount: prevReplaced?.count ?? 0,
          };
        });
        break;
      } catch (error) {
        if (isUniqueConstraintError(error, 'code_hash') && attempt < MAX_CODE_GENERATION_RETRIES - 1) {
          continue;
        }
        throw error;
      }
    }

    await resolvedLockout.clearFailures({
      ipAddress: effectiveIp,
      macAddress,
      phone: challenge.phone,
    });

    await resolvedLockout.recordSecurityEvent({
      eventType: 'CODE_REPLACED',
      scope: 'phone',
      ipAddress: effectiveIp,
      macAddress,
      phone: challenge.phone,
      reason: `replaced_${replacement.replacedCount}_voucher`,
    });

    // Best-effort SMS delivery of replacement code (redacted in sms_notifications; never blocks!)
    if (resolvedNotifications?.sendVoucherCodeSms) {
      await resolvedNotifications
        .sendVoucherCodeSms({
          phone: challenge.phone,
          voucherCode: replacement.plainCode,
          expiresAt: session.expiresAt,
          isReplacement: true,
          transactionId: session.transactionId,
          sessionId: session.id,
        })
        .catch(() => {});
    }

    log.info(
      {
        sessionId: session.id,
        voucherId: replacement.voucher.id,
        maskedCode: replacement.maskedCode,
        replacedCount: replacement.replacedCount,
      },
      'Issued replacement payment voucher code; previous code invalidated',
    );

    return {
      code: replacement.plainCode,
      maskedCode: replacement.maskedCode,
      last4: replacement.last4,
      sessionId: session.id,
      expiresAt: session.expiresAt,
      replacedCount: replacement.replacedCount,
      boundMacMatchesCurrentDevice: session.macAddress === macAddress,
    };
  }

  return {
    issuePaymentVoucherForTransaction,
    claimOneTimePaymentCode,
    redeemVoucher,
    requestLostCodeReplacement,
    verifyLostCodeReplacement,
  };
}

export const voucherService = createVoucherService();
export default voucherService;
