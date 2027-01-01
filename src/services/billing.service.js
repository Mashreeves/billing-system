import { config } from '../config/index.js';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { classifyDarajaResult } from '../lib/mpesaErrors.js';
import { signTransactionSocketToken } from '../lib/portalToken.js';
import {
  calculateCustomHoursPriceKes,
  CUSTOM_HOURLY_PACKAGE_CODE,
} from '../lib/pricing.js';
import { prisma } from '../lib/prisma.js';
import { jobQueues } from '../jobs/queues.js';
import { realtimeEvents } from '../sockets/index.js';
import { mpesaService } from './mpesa.js';
import {
  createPricingService,
  pricingService as defaultPricingService,
} from './pricing.service.js';

const PENDING_DEDUP_WINDOW_MS = 60_000;

/**
 * Core billing orchestrator. Enforces strict separation between money state
 * (Transaction) and network access state (Session), plus multi-layer callback
 * idempotency (append-only PaymentCallback audit log, PostgreSQL FOR UPDATE row lock,
 * exact package-amount verification, and deduplicated "authorize-session" BullMQ job).
 */
export function createBillingService({
  prismaClient = prisma,
  mpesa = mpesaService,
  queues = jobQueues,
  realtime = realtimeEvents,
  pricing = null,
  portalConfig = config.portal,
  authConfig = config.auth,
  log = logger,
} = {}) {
  const resolvedPricing =
    pricing || (prismaClient === prisma ? defaultPricingService : createPricingService({ prismaClient, log }));

  /**
   * Resolve the target multi-site Router record by explicit routerId or captive-portal
   * nas_id (Router.nasIdentifier). Falls back to null (default .env router) with a warning
   * when no nas_id/routerId is provided or no active matching Router exists.
   */
  async function resolveTargetRouterId({ routerId = null, nasId = null, macAddress = null } = {}) {
    const cleanNasId = typeof nasId === 'string' && nasId.trim() ? nasId.trim() : null;
    const cleanRouterId = typeof routerId === 'string' && routerId.trim() ? routerId.trim() : null;

    if (!cleanRouterId && !cleanNasId) {
      log.warn(
        { macAddress },
        'Checkout started without nas_id or routerId; falling back to default .env router',
      );
      return null;
    }

    if (!prismaClient?.router) {
      return cleanRouterId;
    }

    if (cleanRouterId) {
      const byId = prismaClient.router.findFirst
        ? await prismaClient.router
            .findFirst({
              where: { id: cleanRouterId, isActive: true },
              select: { id: true, nasIdentifier: true },
            })
            .catch(() => null)
        : prismaClient.router.findUnique
          ? await prismaClient.router
              .findUnique({
                where: { id: cleanRouterId },
                select: { id: true, isActive: true },
              })
              .catch(() => null)
          : null;

      if (byId && byId.isActive !== false) {
        return byId.id;
      }

      log.warn(
        { routerId: cleanRouterId, macAddress },
        'Requested routerId was not found or inactive; falling back to nas_id/default router',
      );
    }

    if (cleanNasId) {
      const byNas = prismaClient.router.findFirst
        ? await prismaClient.router
            .findFirst({
              where: { nasIdentifier: cleanNasId, isActive: true },
              select: { id: true, nasIdentifier: true },
            })
            .catch(() => null)
        : prismaClient.router.findUnique
          ? await prismaClient.router
              .findUnique({
                where: { nasIdentifier: cleanNasId },
                select: { id: true, isActive: true },
              })
              .catch(() => null)
          : null;

      if (byNas && byNas.isActive !== false) {
        return byNas.id;
      }

      log.warn(
        { nasId: cleanNasId, macAddress },
        'No active Router matches nas_id; falling back to default .env router',
      );
    }

    return null;
  }

  async function initiatePayment({
    packageId,
    phone,
    mac,
    macAddress,
    ip,
    ipAddress,
    nasId = null,
    nas_id = null,
    routerId = null,
    addTime = false,
  }) {
    const resolvedMac = mac || macAddress;
    const resolvedIp = ip || ipAddress || null;
    const resolvedRouterId = await resolveTargetRouterId({
      routerId,
      nasId: nasId || nas_id,
      macAddress: resolvedMac,
    });

    // Always read authoritative price from PostgreSQL; NEVER trust any client-sent amount.
    const pkg = await prismaClient.package.findFirst({
      where: { id: packageId, isActive: true },
    });

    if (!pkg) {
      throw new NotFoundError('Selected WiFi package is not available');
    }

    const customer = await prismaClient.customer.upsert({
      where: { phone },
      update: { lastMacAddress: resolvedMac },
      create: { phone, lastMacAddress: resolvedMac },
    });

    if (customer.isBlocked) {
      throw new ForbiddenError('This account is currently blocked from purchasing packages');
    }

    const now = new Date();
    const existingSession = await prismaClient.session.findFirst({
      where: {
        macAddress: resolvedMac,
        OR: [
          { status: 'PROVISIONING' },
          { status: 'ACTIVE', expiresAt: { gt: now } },
          { status: 'ACTIVE', expiresAt: null },
        ],
      },
      select: { id: true, status: true, expiresAt: true },
    });

    if (existingSession && !(addTime && existingSession.status === 'ACTIVE')) {
      throw new ConflictError('This device already has an active or provisioning WiFi session', {
        sessionId: existingSession.id,
        status: existingSession.status,
        expiresAt: existingSession.expiresAt,
      });
    }

    // Prevent rapid double-tap checkouts while an STK prompt is already live on the handset.
    const recentPendingCutoff = new Date(Date.now() - PENDING_DEDUP_WINDOW_MS);
    const recentPendingTx = await prismaClient.transaction.findFirst({
      where: {
        macAddress: resolvedMac,
        packageId: pkg.id,
        status: 'PENDING',
        createdAt: { gte: recentPendingCutoff },
      },
      select: { id: true, checkoutRequestId: true },
    });

    if (recentPendingTx) {
      throw new ConflictError(
        'A payment prompt is already pending for this device. Check your phone to enter your M-Pesa PIN.',
        {
          transactionId: recentPendingTx.id,
          checkoutRequestId: recentPendingTx.checkoutRequestId,
        },
      );
    }

    // Create Transaction (PENDING) BEFORE calling Daraja so every outbound request is audited.
    // Record server-side terms version & acceptance timestamp automatically when payment starts.
    const transaction = await prismaClient.transaction.create({
      data: {
        customerId: customer.id,
        packageId: pkg.id,
        ...(resolvedRouterId ? { routerId: resolvedRouterId } : {}),
        phone,
        macAddress: resolvedMac,
        ipAddress: resolvedIp,
        amountKes: pkg.priceKes,
        termsVersion: portalConfig?.termsVersion || config.portal.termsVersion,
        termsAcceptedAt: now,
        status: 'PENDING',
      },
    });

    let stkResponse;
    try {
      stkResponse = await mpesa.initiateStkPush({
        phone,
        amountKes: pkg.priceKes,
        accountReference: pkg.code,
        transactionDesc: pkg.name,
      });
    } catch (error) {
      // Never leave a synchronously rejected STK request stuck in PENDING.
      await prismaClient.transaction.update({
        where: { id: transaction.id },
        data: {
          status: 'FAILED',
          resultDesc: error.message?.slice(0, 255) || 'STK Push initiation failed',
        },
      });
      throw error;
    }

    const updatedTransaction = await prismaClient.transaction.update({
      where: { id: transaction.id },
      data: {
        merchantRequestId: stkResponse.merchantRequestId,
        checkoutRequestId: stkResponse.checkoutRequestId,
      },
    });

    const socketToken = signTransactionSocketToken({
      transactionId: updatedTransaction.id,
      macAddress: resolvedMac,
      secret: authConfig?.jwtSecret || null,
    });

    return {
      transactionId: updatedTransaction.id,
      routerId: updatedTransaction.routerId || resolvedRouterId || null,
      socketToken,
      checkoutRequestId: updatedTransaction.checkoutRequestId,
      status: updatedTransaction.status,
      amountKes: updatedTransaction.amountKes,
      customerMessage: stkResponse.customerMessage,
      package: {
        id: pkg.id,
        code: pkg.code,
        name: pkg.name,
        durationMinutes: pkg.durationMinutes,
      },
    };
  }

  /**
   * Optional customer "Buy by the hour" checkout.
   * Server validates integer hours against admin PricingSettings and computes the exact
   * whole-KES price; callback verification still checks the stored Transaction.amountKes.
   */
  async function initiateHourlyPayment({
    hours,
    phone,
    mac,
    macAddress,
    ip,
    ipAddress,
    nasId = null,
    nas_id = null,
    routerId = null,
    addTime = false,
  }) {
    const resolvedMac = mac || macAddress;
    const resolvedIp = ip || ipAddress || null;
    const resolvedRouterId = await resolveTargetRouterId({
      routerId,
      nasId: nasId || nas_id,
      macAddress: resolvedMac,
    });

    const settings = await resolvedPricing.getSettings();
    if (!settings.buyByHourEnabled) {
      throw new AppError('Custom hourly purchases are currently disabled by the operator.', {
        statusCode: 403,
        code: 'HOURLY_PURCHASE_DISABLED',
      });
    }

    if (
      !Number.isInteger(hours) ||
      hours < settings.buyByHourMinHours ||
      hours > settings.buyByHourMaxHours
    ) {
      throw new AppError(
        `Hours must be a whole number between ${settings.buyByHourMinHours} and ${settings.buyByHourMaxHours}.`,
        {
          statusCode: 400,
          code: 'HOURS_OUT_OF_RANGE',
          details: {
            minHours: settings.buyByHourMinHours,
            maxHours: settings.buyByHourMaxHours,
          },
        },
      );
    }

    const amountKes = calculateCustomHoursPriceKes(hours, settings);
    const durationMinutes = hours * 60;

    // Maintain a single hidden internal template package (isActive: false so it never shows in /api/packages).
    let hourlyPkg = null;
    if (prismaClient.package?.upsert) {
      hourlyPkg = await prismaClient.package.upsert({
        where: { code: CUSTOM_HOURLY_PACKAGE_CODE },
        update: {
          priceKes: settings.baseHourlyRateKes,
          pricingMode: 'HOURLY',
          routerProfileName: settings.buyByHourRouterProfile,
          downloadSpeedKbps: settings.buyByHourDownloadSpeedKbps,
          uploadSpeedKbps: settings.buyByHourUploadSpeedKbps,
          maxDevices: settings.buyByHourMaxDevices,
          isActive: false,
        },
        create: {
          code: CUSTOM_HOURLY_PACKAGE_CODE,
          name: 'Custom Hourly Pass',
          description: 'Internal template for customer hourly purchases',
          priceKes: settings.baseHourlyRateKes,
          pricingMode: 'HOURLY',
          discountPercent: 0,
          durationMinutes: 60,
          downloadSpeedKbps: settings.buyByHourDownloadSpeedKbps,
          uploadSpeedKbps: settings.buyByHourUploadSpeedKbps,
          maxDevices: settings.buyByHourMaxDevices,
          routerProfileName: settings.buyByHourRouterProfile,
          isActive: false,
          sortOrder: 999,
        },
      });
    } else if (prismaClient.package?.findFirst) {
      hourlyPkg = await prismaClient.package.findFirst({
        where: { code: CUSTOM_HOURLY_PACKAGE_CODE },
      });
    }

    if (!hourlyPkg) {
      throw new NotFoundError('Hourly package template is not available');
    }

    const customer = await prismaClient.customer.upsert({
      where: { phone },
      update: { lastMacAddress: resolvedMac },
      create: { phone, lastMacAddress: resolvedMac },
    });

    if (customer.isBlocked) {
      throw new ForbiddenError('This account is currently blocked from purchasing packages');
    }

    const now = new Date();
    const existingSession = await prismaClient.session.findFirst({
      where: {
        macAddress: resolvedMac,
        OR: [
          { status: 'PROVISIONING' },
          { status: 'ACTIVE', expiresAt: { gt: now } },
          { status: 'ACTIVE', expiresAt: null },
        ],
      },
      select: { id: true, status: true, expiresAt: true },
    });

    if (existingSession && !(addTime && existingSession.status === 'ACTIVE')) {
      throw new ConflictError('This device already has an active or provisioning WiFi session', {
        sessionId: existingSession.id,
        status: existingSession.status,
        expiresAt: existingSession.expiresAt,
      });
    }

    const recentPendingCutoff = new Date(Date.now() - PENDING_DEDUP_WINDOW_MS);
    const recentPendingTx = await prismaClient.transaction.findFirst({
      where: {
        macAddress: resolvedMac,
        packageId: hourlyPkg.id,
        status: 'PENDING',
        createdAt: { gte: recentPendingCutoff },
      },
      select: { id: true, checkoutRequestId: true },
    });

    if (recentPendingTx) {
      throw new ConflictError(
        'A payment prompt is already pending for this device. Check your phone to enter your M-Pesa PIN.',
        {
          transactionId: recentPendingTx.id,
          checkoutRequestId: recentPendingTx.checkoutRequestId,
        },
      );
    }

    const transaction = await prismaClient.transaction.create({
      data: {
        customerId: customer.id,
        packageId: hourlyPkg.id,
        ...(resolvedRouterId ? { routerId: resolvedRouterId } : {}),
        phone,
        macAddress: resolvedMac,
        ipAddress: resolvedIp,
        amountKes,
        requestedDurationMinutes: durationMinutes,
        termsVersion: portalConfig?.termsVersion || config.portal.termsVersion,
        termsAcceptedAt: now,
        status: 'PENDING',
      },
    });

    let stkResponse;
    try {
      stkResponse = await mpesa.initiateStkPush({
        phone,
        amountKes,
        accountReference: `${hours}HR`,
        transactionDesc: `${hours} Hour${hours === 1 ? '' : 's'} WiFi`,
      });
    } catch (error) {
      await prismaClient.transaction.update({
        where: { id: transaction.id },
        data: {
          status: 'FAILED',
          resultDesc: error.message?.slice(0, 255) || 'STK Push initiation failed',
        },
      });
      throw error;
    }

    const updatedTransaction = await prismaClient.transaction.update({
      where: { id: transaction.id },
      data: {
        merchantRequestId: stkResponse.merchantRequestId,
        checkoutRequestId: stkResponse.checkoutRequestId,
      },
    });

    const socketToken = signTransactionSocketToken({
      transactionId: updatedTransaction.id,
      macAddress: resolvedMac,
      secret: authConfig?.jwtSecret || null,
    });

    return {
      transactionId: updatedTransaction.id,
      routerId: updatedTransaction.routerId || resolvedRouterId || null,
      socketToken,
      checkoutRequestId: updatedTransaction.checkoutRequestId,
      status: updatedTransaction.status,
      amountKes: updatedTransaction.amountKes,
      hours,
      durationMinutes,
      customerMessage: stkResponse.customerMessage,
      package: {
        id: hourlyPkg.id,
        code: `${hours}HR`,
        name: `${hours} Hour${hours === 1 ? '' : 's'} Custom Pass`,
        durationMinutes,
      },
    };
  }

  /**
   * Idempotent settlement engine shared by BOTH POST /api/mpesa/callback/:secret
   * and the repeatable BullMQ reconcile-pending worker.
   */
  async function settleTransaction({
    checkoutRequestId,
    resultCode,
    resultDesc = null,
    mpesaReceiptNumber = null,
    paidAmount = null,
    paidPhone = null,
    transactionDate = null,
    callbackId = null,
    source = 'callback',
  }) {
    const settlement = await prismaClient.$transaction(async (tx) => {
      // Row-level lock serializes concurrent duplicate webhooks and reconcile-pending sweeps.
      const rows = await tx.$queryRaw`
        SELECT
          id,
          status,
          amount_kes,
          phone,
          package_id,
          customer_id,
          mac_address,
          ip_address,
          mpesa_receipt_number
        FROM transactions
        WHERE checkout_request_id = ${checkoutRequestId}
        FOR UPDATE
      `;

      const existing = Array.isArray(rows) ? rows[0] : null;
      if (!existing) {
        return { outcome: 'unmatched' };
      }

      if (callbackId) {
        await tx.paymentCallback.update({
          where: { id: callbackId },
          data: { transactionId: existing.id },
        });
      }

      // Already PAID or FAILED: mark duplicate and do nothing (never grant access twice).
      if (existing.status !== 'PENDING') {
        if (callbackId) {
          await tx.paymentCallback.update({
            where: { id: callbackId },
            data: { isDuplicate: true },
          });
        }

        // Edge case: reconcile-pending settles PAID via STK Query without MpesaReceiptNumber.
        // If a late Safaricom webhook arrives later with the receipt, backfill it safely.
        if (existing.status === 'PAID' && !existing.mpesa_receipt_number && mpesaReceiptNumber) {
          await tx.transaction.update({
            where: { id: existing.id },
            data: {
              mpesaReceiptNumber,
              ...(transactionDate ? { paidAt: transactionDate } : {}),
            },
          });
        }

        return {
          outcome: 'duplicate',
          transactionId: existing.id,
          status: existing.status,
        };
      }

      // Any non-zero ResultCode -> FAILED with ResultDesc.
      if (resultCode !== 0) {
        await tx.transaction.update({
          where: { id: existing.id },
          data: {
            status: 'FAILED',
            resultCode,
            resultDesc,
          },
        });

        return {
          outcome: 'failed',
          transactionId: existing.id,
          resultCode,
          resultDesc,
        };
      }

      // Verify paid amount strictly matches the authoritative package price in DB.
      const expectedAmountKes = Number(existing.amount_kes);
      if (paidAmount !== null && paidAmount !== expectedAmountKes) {
        const mismatchDesc = `Amount mismatch: received ${paidAmount} KES, expected ${expectedAmountKes} KES`;
        await tx.transaction.update({
          where: { id: existing.id },
          data: {
            status: 'FAILED',
            resultCode: -1,
            resultDesc: mismatchDesc,
            mpesaReceiptNumber,
          },
        });

        return {
          outcome: 'failed',
          transactionId: existing.id,
          resultCode: -1,
          resultDesc: mismatchDesc,
          amountMismatch: true,
        };
      }

      const paidAt = transactionDate instanceof Date ? transactionDate : new Date();
      await tx.transaction.update({
        where: { id: existing.id },
        data: {
          status: 'PAID',
          resultCode: 0,
          resultDesc: resultDesc || 'Payment confirmed',
          mpesaReceiptNumber,
          amountKes: paidAmount ?? expectedAmountKes,
          phone: paidPhone || existing.phone,
          paidAt,
        },
      });

      return {
        outcome: 'paid',
        transactionId: existing.id,
        mpesaReceiptNumber,
        amountKes: paidAmount ?? expectedAmountKes,
        phone: paidPhone || existing.phone,
        paidAt,
      };
    });

    // Post-commit side effects ONLY run after PostgreSQL commits successfully.
    if (settlement.outcome === 'unmatched') {
      log.warn({ checkoutRequestId, source }, 'Settlement received for unknown CheckoutRequestID');
      return settlement;
    }

    if (settlement.outcome === 'duplicate') {
      log.info(
        { transactionId: settlement.transactionId, checkoutRequestId, source },
        'Ignored duplicate settlement for already-terminal transaction',
      );
      return settlement;
    }

    if (settlement.outcome === 'failed') {
      if (settlement.amountMismatch) {
        log.error(
          { transactionId: settlement.transactionId, checkoutRequestId, paidAmount },
          'M-Pesa amount mismatch detected; transaction rejected and access denied',
        );
      }

      const classified = classifyDarajaResult(settlement.resultCode, settlement.resultDesc);
      realtime.emitPaymentUpdated(settlement.transactionId, {
        transactionId: settlement.transactionId,
        status: 'FAILED',
        resultCode: settlement.resultCode,
        resultDesc: settlement.resultDesc,
        failureCategory: classified.category,
        failureTitle: classified.title,
        userMessage: classified.customerMessage,
        retryable: classified.retryable,
      });

      return settlement;
    }

    // Outcome === 'paid': notify captive portal and enqueue idempotent "authorize-session" job.
    realtime.emitPaymentUpdated(settlement.transactionId, {
      transactionId: settlement.transactionId,
      status: 'PAID',
      mpesaReceiptNumber: settlement.mpesaReceiptNumber,
      amountKes: settlement.amountKes,
      paidAt: settlement.paidAt,
    });

    realtime.emitSessionProvisioning(settlement.transactionId, {
      transactionId: settlement.transactionId,
      status: 'PROVISIONING',
    });

    try {
      await queues.enqueueAuthorizeSession({
        transactionId: settlement.transactionId,
      });
    } catch (error) {
      log.error(
        { err: error, transactionId: settlement.transactionId },
        'Failed to enqueue authorize-session job after payment settlement',
      );
    }

    return settlement;
  }

  /**
   * Persist EVERY raw M-Pesa callback payload before running settlement logic.
   */
  async function handleMpesaCallback({ rawPayload, sourceIp = null }) {
    const safeRawPayload =
      rawPayload && typeof rawPayload === 'object' ? rawPayload : { raw: rawPayload ?? null };
    const parsed = mpesa.parseStkCallback(safeRawPayload);

    const callbackRecord = await prismaClient.paymentCallback.create({
      data: {
        checkoutRequestId: parsed.checkoutRequestId,
        merchantRequestId: parsed.merchantRequestId,
        resultCode: parsed.resultCode,
        rawPayload: safeRawPayload,
        sourceIp,
      },
      select: { id: true },
    });

    if (!parsed.isValidShape) {
      log.warn(
        { callbackId: callbackRecord.id, sourceIp },
        'Archived malformed or unrecognized M-Pesa callback payload',
      );
      return {
        callbackId: callbackRecord.id,
        outcome: 'malformed',
      };
    }

    const settlement = await settleTransaction({
      checkoutRequestId: parsed.checkoutRequestId,
      resultCode: parsed.resultCode,
      resultDesc: parsed.resultDesc,
      mpesaReceiptNumber: parsed.mpesaReceiptNumber,
      paidAmount: parsed.amount,
      paidPhone: parsed.phone,
      transactionDate: parsed.transactionDate,
      callbackId: callbackRecord.id,
      source: 'callback',
    });

    return {
      callbackId: callbackRecord.id,
      ...settlement,
    };
  }

  async function getTransactionStatus(transactionId) {
    const transaction = await prismaClient.transaction.findUnique({
      where: { id: transactionId },
      select: {
        id: true,
        status: true,
        amountKes: true,
        checkoutRequestId: true,
        mpesaReceiptNumber: true,
        resultCode: true,
        resultDesc: true,
        paidAt: true,
        createdAt: true,
        package: {
          select: {
            id: true,
            code: true,
            name: true,
            durationMinutes: true,
          },
        },
        session: {
          select: {
            id: true,
            status: true,
            macAddress: true,
            startsAt: true,
            expiresAt: true,
          },
        },
      },
    });

    if (!transaction) {
      throw new NotFoundError('Transaction not found');
    }

    // For "Add time" purchases that extended an existing active session, resolve via the transaction's voucher.
    let resolvedSession = transaction.session || null;
    if (!resolvedSession && transaction.status === 'PAID' && prismaClient.voucher?.findUnique) {
      const txVoucher = await prismaClient.voucher
        .findUnique({
          where: { transactionId: transaction.id },
          select: {
            boundSession: {
              select: {
                id: true,
                status: true,
                macAddress: true,
                startsAt: true,
                expiresAt: true,
              },
            },
          },
        })
        .catch(() => null);
      if (txVoucher?.boundSession) {
        resolvedSession = txVoucher.boundSession;
      }
    }

    const sessionInfo = resolvedSession
      ? {
          id: resolvedSession.id,
          status: resolvedSession.status,
          macAddress: resolvedSession.macAddress,
          startsAt: resolvedSession.startsAt,
          expiresAt: resolvedSession.expiresAt,
          remainingSeconds:
            resolvedSession.status === 'ACTIVE' && resolvedSession.expiresAt
              ? Math.max(
                  0,
                  Math.floor((new Date(resolvedSession.expiresAt).getTime() - Date.now()) / 1000),
                )
              : null,
        }
      : null;

    const failureInfo =
      transaction.status === 'FAILED'
        ? classifyDarajaResult(transaction.resultCode, transaction.resultDesc)
        : null;

    return {
      transactionId: transaction.id,
      status: transaction.status,
      amountKes: transaction.amountKes,
      checkoutRequestId: transaction.checkoutRequestId,
      mpesaReceiptNumber: transaction.mpesaReceiptNumber,
      resultCode: transaction.resultCode,
      resultDesc: transaction.resultDesc,
      ...(failureInfo
        ? {
            failureCategory: failureInfo.category,
            failureTitle: failureInfo.title,
            userMessage: failureInfo.customerMessage,
            retryable: failureInfo.retryable,
          }
        : {}),
      paidAt: transaction.paidAt,
      createdAt: transaction.createdAt,
      package: transaction.package,
      session: sessionInfo,
    };
  }

  return {
    initiatePayment,
    initiateHourlyPayment,
    handleMpesaCallback,
    settleTransaction,
    getTransactionStatus,
  };
}

export const billingService = createBillingService();
export default billingService;
