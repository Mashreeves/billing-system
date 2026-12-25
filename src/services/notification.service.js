import { config } from '../config/index.js';
import { ServiceUnavailableError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { normalizeKenyanPhone } from '../lib/normalizers.js';
import { prisma } from '../lib/prisma.js';
import {
  getSmsTemplateCatalog,
  normalizeNotificationLanguage,
  redactOtpInMessage,
  renderSmsTemplate,
} from '../lib/smsTemplates.js';
import { redactVoucherCodes } from '../lib/voucherCrypto.js';
import { maskPhoneNumber, smsService } from './sms.js';

export const DEFAULT_NOTIFICATION_SETTINGS = Object.freeze({
  id: 'default',
  smsEnabled: true,
  defaultLanguage: config.sms?.defaultLanguage || 'EN',
  receiptsEnabled: true,
  expiryRemindersEnabled: true,
  expiryReminderMinutes: config.sms?.expiryReminderMinutes ?? 10,
  expirySmsEnabled: false,
  otpEnabled: true,
  tetherWarningsEnabled: Boolean(config.tether?.notifySms),
  updatedByAdminId: null,
  updatedAt: null,
});

function normalizeSettingsRow(row) {
  if (!row) return { ...DEFAULT_NOTIFICATION_SETTINGS };
  return {
    id: row.id || 'default',
    smsEnabled: Boolean(row.smsEnabled),
    defaultLanguage: normalizeNotificationLanguage(row.defaultLanguage, 'EN'),
    receiptsEnabled: Boolean(row.receiptsEnabled),
    expiryRemindersEnabled: Boolean(row.expiryRemindersEnabled),
    expiryReminderMinutes: Math.max(
      1,
      Math.min(60, Number(row.expiryReminderMinutes ?? DEFAULT_NOTIFICATION_SETTINGS.expiryReminderMinutes)),
    ),
    expirySmsEnabled: Boolean(row.expirySmsEnabled),
    otpEnabled: Boolean(row.otpEnabled),
    tetherWarningsEnabled: Boolean(row.tetherWarningsEnabled),
    updatedByAdminId: row.updatedByAdminId ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}

function isCategoryEnabled(settings, category) {
  if (!settings.smsEnabled) return false;
  switch (category) {
    case 'RECEIPT':
      return Boolean(settings.receiptsEnabled);
    case 'VOUCHER_CODE':
      return Boolean(settings.receiptsEnabled);
    case 'EXPIRY_REMINDER':
      return Boolean(settings.expiryRemindersEnabled);
    case 'SESSION_EXPIRED':
      return Boolean(settings.expirySmsEnabled);
    case 'DEVICE_SWITCH_OTP':
      return Boolean(settings.otpEnabled);
    case 'TETHER_WARNING':
      return Boolean(settings.tetherWarningsEnabled);
    case 'TEST':
      return true;
    default:
      return false;
  }
}

/**
 * Central SMS Notifications orchestrator.
 *
 * Responsibilities:
 *   - Persists & reads singleton operator NotificationSettings (all categories switchable)
 *   - Renders concise English (EN) & Swahili (SW) SMS templates
 *   - Sends via the pluggable smsService (Africa's Talking, webhook, or dev log sink)
 *   - Stores every delivery status (SENT | FAILED | SKIPPED) in sms_notifications
 *     with OTP codes strictly redacted before persistence
 *   - Guarantees non-blocking delivery for receipts, expiry reminders & tether warnings
 *     so SMS provider outages NEVER interrupt payment settlement or router provisioning
 */
export function createNotificationService({
  prismaClient = prisma,
  sms = smsService,
  portalConfig = config.portal,
  log = logger,
} = {}) {
  const brand = portalConfig?.brandName || config.portal.brandName || 'WiFi Hotspot';

  async function getSettings() {
    if (!prismaClient?.notificationSettings) {
      return { ...DEFAULT_NOTIFICATION_SETTINGS };
    }
    const existing = await prismaClient.notificationSettings.findUnique({
      where: { id: 'default' },
    });
    if (existing) {
      return normalizeSettingsRow(existing);
    }
    if (prismaClient.notificationSettings.upsert) {
      const created = await prismaClient.notificationSettings.upsert({
        where: { id: 'default' },
        update: {},
        create: {
          id: 'default',
          defaultLanguage: DEFAULT_NOTIFICATION_SETTINGS.defaultLanguage,
          expiryReminderMinutes: DEFAULT_NOTIFICATION_SETTINGS.expiryReminderMinutes,
          tetherWarningsEnabled: DEFAULT_NOTIFICATION_SETTINGS.tetherWarningsEnabled,
        },
      });
      return normalizeSettingsRow(created);
    }
    return { ...DEFAULT_NOTIFICATION_SETTINGS };
  }

  async function recordDeliveryRow(data) {
    if (!prismaClient?.smsNotification?.create) return null;
    try {
      return await prismaClient.smsNotification.create({ data });
    } catch (error) {
      log.warn({ err: error.message, category: data.category }, 'Failed to persist SmsNotification row');
      return null;
    }
  }

  async function writeAuditLog({ admin = null, action, targetId = 'default', metadata = null, ipAddress = null }) {
    if (!prismaClient?.adminAuditLog?.create) return;
    try {
      await prismaClient.adminAuditLog.create({
        data: {
          adminId: admin?.id || null,
          adminEmail: admin?.email || null,
          action,
          targetType: 'NOTIFICATION_SETTINGS',
          targetId,
          metadata,
          ipAddress,
        },
      });
    } catch (error) {
      log.warn({ err: error.message, action }, 'Failed to write AdminAuditLog for notification change');
    }
  }

  async function sendNotification({
    category,
    to,
    vars = {},
    language = null,
    transactionId = null,
    sessionId = null,
    redactCode = null,
    throwOnFailure = false,
    forceSend = false,
    metadata = {},
  }) {
    const settings = await getSettings();
    const resolvedLanguage = normalizeNotificationLanguage(language, settings.defaultLanguage);
    const message = renderSmsTemplate(category, resolvedLanguage, {
      brand,
      provider: sms?.driverName || 'log',
      ...vars,
    });
    const otpRedacted = redactCode ? redactOtpInMessage(message, redactCode) : message;
    const storedMessage = redactVoucherCodes(otpRedacted, vars.voucherCode || null);
    const provider = sms?.driverName || 'log';

    if (!forceSend && !isCategoryEnabled(settings, category)) {
      const reason = !settings.smsEnabled
        ? 'SMS notifications are disabled in settings'
        : `${category} notifications are disabled in settings`;

      const row = await recordDeliveryRow({
        category,
        language: resolvedLanguage,
        phone: to,
        message: storedMessage,
        provider,
        status: 'SKIPPED',
        errorMessage: reason,
        transactionId,
        sessionId,
      });

      if (throwOnFailure) {
        throw new ServiceUnavailableError(
          'SMS verification is currently disabled by the WiFi operator. Please contact support.',
        );
      }

      return {
        sent: false,
        skipped: true,
        status: 'SKIPPED',
        reason,
        notificationId: row?.id || null,
      };
    }

    try {
      const result = await sms.sendSms({
        to,
        message,
        category: category.toLowerCase(),
        metadata: {
          ...metadata,
          transactionId,
          sessionId,
          language: resolvedLanguage,
        },
      });

      const delivered = result?.delivered !== false;
      const status = delivered ? 'SENT' : 'FAILED';
      const sentAt = delivered ? new Date() : null;

      const row = await recordDeliveryRow({
        category,
        language: resolvedLanguage,
        phone: to,
        message: storedMessage,
        provider: result?.provider || provider,
        status,
        providerMessageId: result?.messageId || null,
        providerStatusCode: result?.statusCode ?? null,
        providerStatusText: result?.statusText || null,
        cost: result?.cost || null,
        errorMessage: delivered ? null : 'Provider reported message not delivered',
        transactionId,
        sessionId,
        sentAt,
      });

      return {
        sent: delivered,
        skipped: false,
        status,
        provider: result?.provider || provider,
        providerMessageId: result?.messageId || null,
        notificationId: row?.id || null,
      };
    } catch (error) {
      const errorMessage = String(error?.message || 'SMS delivery failed').slice(0, 500);
      const row = await recordDeliveryRow({
        category,
        language: resolvedLanguage,
        phone: to,
        message: storedMessage,
        provider,
        status: 'FAILED',
        providerMessageId: error?.providerMessageId || null,
        providerStatusCode: error?.providerStatusCode ?? null,
        providerStatusText: error?.providerStatusText || null,
        errorMessage,
        transactionId,
        sessionId,
      });

      log.warn(
        {
          category,
          provider,
          to: maskPhoneNumber(to),
          transactionId,
          sessionId,
          err: errorMessage,
        },
        'SMS notification delivery failed (non-blocking unless OTP)',
      );

      if (throwOnFailure) {
        throw error;
      }

      return {
        sent: false,
        skipped: false,
        status: 'FAILED',
        error: errorMessage,
        notificationId: row?.id || null,
      };
    }
  }

  /**
   * Payment receipt SMS sent once per paid transaction after provisioning succeeds.
   * Strictly idempotent (never double-sends on job retries) and never throws.
   */
  async function sendPaymentReceipt({ transaction, session = null, voucherCode = null, language = null }) {
    if (!transaction?.phone) {
      return { sent: false, skipped: true, reason: 'missing_phone' };
    }

    if (transaction.id && prismaClient?.smsNotification?.findFirst) {
      const alreadySent = await prismaClient.smsNotification
        .findFirst({
          where: {
            transactionId: transaction.id,
            category: 'RECEIPT',
            status: 'SENT',
          },
          select: { id: true },
        })
        .catch(() => null);
      if (alreadySent) {
        return { sent: false, skipped: true, reason: 'already_sent' };
      }
    }

    return sendNotification({
      category: 'RECEIPT',
      to: transaction.phone,
      language,
      transactionId: transaction.id || null,
      sessionId: session?.id || null,
      throwOnFailure: false,
      vars: {
        amountKes: transaction.amountKes,
        receipt: transaction.mpesaReceiptNumber || 'CONFIRMED',
        packageName: transaction.package?.name || session?.package?.name || 'WiFi',
        expiresAt: session?.expiresAt || null,
        ...(voucherCode ? { voucherCode } : {}),
      },
    });
  }

  /**
   * Sends a post-payment or replacement voucher code via SMS.
   * Always redacts the code before persisting sms_notifications; never throws.
   */
  async function sendVoucherCodeSms({
    phone,
    voucherCode,
    expiresAt = null,
    isReplacement = false,
    transactionId = null,
    sessionId = null,
    language = null,
  }) {
    if (!phone || !voucherCode) {
      return { sent: false, skipped: true, reason: 'missing_params' };
    }
    return sendNotification({
      category: 'VOUCHER_CODE',
      to: phone,
      language,
      transactionId,
      sessionId,
      throwOnFailure: false,
      vars: {
        voucherCode,
        expiresAt,
        isReplacement,
      },
    });
  }

  /**
   * Pre-expiry reminder SMS (default 10 minutes before session expiry). Never throws.
   */
  async function sendExpiryReminder({ session, phone = null, remainingMinutes = 10, language = null }) {
    const targetPhone = phone || session?.customer?.phone || session?.transaction?.phone || null;
    if (!targetPhone) {
      return { sent: false, skipped: true, reason: 'missing_phone' };
    }

    return sendNotification({
      category: 'EXPIRY_REMINDER',
      to: targetPhone,
      language,
      transactionId: session?.transactionId || null,
      sessionId: session?.id || null,
      throwOnFailure: false,
      vars: {
        packageName: session?.package?.name || 'WiFi',
        minutesRemaining: remainingMinutes,
        expiresAt: session?.expiresAt || null,
      },
    });
  }

  /**
   * Optional SMS sent once when a session ends ("Your WiFi time has ended. Buy a new package: <portal link>").
   * Switchable via NotificationSettings.expirySmsEnabled (EN & SW). Never throws or blocks disconnect.
   */
  async function sendSessionExpiredSms({ session, phone = null, portalUrl = null, language = null }) {
    const targetPhone = phone || session?.customer?.phone || session?.transaction?.phone || null;
    if (!targetPhone) {
      return { sent: false, skipped: true, reason: 'missing_phone' };
    }

    if (session?.id && prismaClient?.smsNotification?.findFirst) {
      const alreadySent = await prismaClient.smsNotification
        .findFirst({
          where: {
            sessionId: session.id,
            category: 'SESSION_EXPIRED',
            status: 'SENT',
          },
          select: { id: true },
        })
        .catch(() => null);
      if (alreadySent) {
        return { sent: false, skipped: true, reason: 'already_sent' };
      }
    }

    const effectivePortalUrl =
      portalUrl || portalConfig?.publicUrl || config.portal.publicUrl || '';

    return sendNotification({
      category: 'SESSION_EXPIRED',
      to: targetPhone,
      language,
      transactionId: session?.transactionId || null,
      sessionId: session?.id || null,
      throwOnFailure: false,
      vars: {
        portalUrl: effectivePortalUrl,
      },
    });
  }

  /**
   * Device-switch one-time code SMS. Redacts the OTP in sms_notifications storage,
   * and throws if delivery fails so the user sees an honest retry message.
   */
  async function sendDeviceSwitchOtp({
    sessionId,
    transactionId = null,
    challengeId,
    phone,
    otpCode,
    ttlMinutes = 5,
    ipAddress = null,
    language = null,
  }) {
    return sendNotification({
      category: 'DEVICE_SWITCH_OTP',
      to: phone,
      language,
      transactionId,
      sessionId,
      redactCode: otpCode,
      throwOnFailure: true,
      metadata: { challengeId, ipAddress },
      vars: {
        code: otpCode,
        ttlMinutes,
      },
    });
  }

  /**
   * Hotspot (tethering) detection warning SMS. Never blocks router enforcement.
   */
  async function sendTetherWarning({
    session,
    phone = null,
    action = 'SUSPENDED',
    cooldownSeconds = 45,
    language = null,
    forceWhenEnvEnabled = false,
  }) {
    const targetPhone = phone || session?.customer?.phone || session?.transaction?.phone || null;
    if (!targetPhone) {
      return { sent: false, skipped: true, reason: 'missing_phone' };
    }

    return sendNotification({
      category: 'TETHER_WARNING',
      to: targetPhone,
      language,
      transactionId: session?.transactionId || null,
      sessionId: session?.id || null,
      throwOnFailure: false,
      forceSend: Boolean(forceWhenEnvEnabled),
      vars: {
        action,
        cooldownSeconds,
      },
    });
  }

  /**
   * Admin-triggered test SMS via the configured provider (audited).
   */
  async function sendTestSms({ phone, language = null, admin = null, ipAddress = null }) {
    const normalizedPhone = normalizeKenyanPhone(phone) || phone;
    const result = await sendNotification({
      category: 'TEST',
      to: normalizedPhone,
      language,
      forceSend: true,
      throwOnFailure: false,
      metadata: { triggeredBy: admin?.email || null },
    });

    await writeAuditLog({
      admin,
      action: 'NOTIFICATION_TEST_SMS',
      targetId: result.notificationId || 'test',
      ipAddress,
      metadata: {
        phone: maskPhoneNumber(normalizedPhone),
        language: language || 'default',
        status: result.status,
        provider: result.provider || sms?.driverName || 'log',
      },
    });

    return result;
  }

  async function getDeliverySummary24h() {
    if (!prismaClient?.smsNotification?.count) {
      return { sent24h: 0, failed24h: 0, skipped24h: 0, total: 0 };
    }
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [sent24h, failed24h, skipped24h, total] = await Promise.all([
      prismaClient.smsNotification.count({ where: { status: 'SENT', createdAt: { gte: since } } }),
      prismaClient.smsNotification.count({ where: { status: 'FAILED', createdAt: { gte: since } } }),
      prismaClient.smsNotification.count({ where: { status: 'SKIPPED', createdAt: { gte: since } } }),
      prismaClient.smsNotification.count(),
    ]);
    return { sent24h, failed24h, skipped24h, total };
  }

  async function getAdminSettingsOverview() {
    const [settings, stats] = await Promise.all([getSettings(), getDeliverySummary24h()]);
    const provider = sms?.getProviderDiagnostics
      ? sms.getProviderDiagnostics()
      : { provider: sms?.driverName || 'log', configured: true, sandbox: true, senderId: null, missing: [] };

    return {
      settings,
      provider,
      stats,
      templates: getSmsTemplateCatalog(brand),
    };
  }

  async function updateSettings(patch, { admin = null, ipAddress = null } = {}) {
    const current = await getSettings();
    const updateData = {
      ...(patch.smsEnabled !== undefined ? { smsEnabled: Boolean(patch.smsEnabled) } : {}),
      ...(patch.defaultLanguage !== undefined
        ? { defaultLanguage: normalizeNotificationLanguage(patch.defaultLanguage) }
        : {}),
      ...(patch.receiptsEnabled !== undefined ? { receiptsEnabled: Boolean(patch.receiptsEnabled) } : {}),
      ...(patch.expiryRemindersEnabled !== undefined
        ? { expiryRemindersEnabled: Boolean(patch.expiryRemindersEnabled) }
        : {}),
      ...(patch.expiryReminderMinutes !== undefined
        ? { expiryReminderMinutes: Number(patch.expiryReminderMinutes) }
        : {}),
      ...(patch.expirySmsEnabled !== undefined
        ? { expirySmsEnabled: Boolean(patch.expirySmsEnabled) }
        : {}),
      ...(patch.otpEnabled !== undefined ? { otpEnabled: Boolean(patch.otpEnabled) } : {}),
      ...(patch.tetherWarningsEnabled !== undefined
        ? { tetherWarningsEnabled: Boolean(patch.tetherWarningsEnabled) }
        : {}),
      updatedByAdminId: admin?.id || null,
    };

    const saved = await prismaClient.notificationSettings.upsert({
      where: { id: 'default' },
      update: updateData,
      create: {
        id: 'default',
        ...updateData,
      },
    });

    await writeAuditLog({
      admin,
      action: 'NOTIFICATION_SETTINGS_UPDATED',
      targetId: 'default',
      ipAddress,
      metadata: {
        before: {
          smsEnabled: current.smsEnabled,
          defaultLanguage: current.defaultLanguage,
          receiptsEnabled: current.receiptsEnabled,
          expiryRemindersEnabled: current.expiryRemindersEnabled,
          expiryReminderMinutes: current.expiryReminderMinutes,
          expirySmsEnabled: current.expirySmsEnabled,
          otpEnabled: current.otpEnabled,
          tetherWarningsEnabled: current.tetherWarningsEnabled,
        },
        after: updateData,
      },
    });

    log.info({ adminId: admin?.id, fields: Object.keys(patch) }, 'Updated SMS notification settings');
    return getAdminSettingsOverview();
  }

  async function listNotifications({
    category,
    status,
    language,
    search,
    page = 1,
    limit = 25,
  } = {}) {
    const where = {
      ...(category ? { category } : {}),
      ...(status ? { status } : {}),
      ...(language ? { language } : {}),
    };

    if (search) {
      const trimmed = search.trim();
      const normalizedPhone = normalizeKenyanPhone(trimmed);
      where.OR = [
        { phone: { contains: trimmed, mode: 'insensitive' } },
        { message: { contains: trimmed, mode: 'insensitive' } },
        { providerMessageId: { contains: trimmed, mode: 'insensitive' } },
        ...(normalizedPhone && normalizedPhone !== trimmed
          ? [{ phone: { contains: normalizedPhone, mode: 'insensitive' } }]
          : []),
      ];
    }

    const skip = (page - 1) * limit;
    const [items, total] = await Promise.all([
      prismaClient.smsNotification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          transaction: {
            select: { id: true, mpesaReceiptNumber: true, amountKes: true },
          },
          session: {
            select: { id: true, macAddress: true, status: true },
          },
        },
      }),
      prismaClient.smsNotification.count({ where }),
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

  return {
    getSettings,
    getAdminSettingsOverview,
    updateSettings,
    listNotifications,
    sendNotification,
    sendPaymentReceipt,
    sendVoucherCodeSms,
    sendExpiryReminder,
    sendSessionExpiredSms,
    sendDeviceSwitchOtp,
    sendTetherWarning,
    sendTestSms,
  };
}

export const notificationService = createNotificationService();
export default notificationService;
