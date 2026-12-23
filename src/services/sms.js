import crypto from 'node:crypto';
import { config } from '../config/index.js';
import { ServiceUnavailableError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

function formatInternationalPhone(phone) {
  const digits = String(phone || '').replace(/[^\d]/g, '');
  if (!digits) return '';
  return `+${digits}`;
}

export function maskPhoneNumber(phone) {
  const digits = String(phone || '').replace(/[^\d]/g, '');
  if (digits.length < 7) return '****';
  return `${digits.slice(0, 4)}****${digits.slice(-3)}`;
}

export function maskMacAddress(mac) {
  const parts = String(mac || '').split(':');
  if (parts.length !== 6) return '**:**:**:**:**:**';
  return `${parts[0]}:${parts[1]}:**:**:${parts[4]}:${parts[5]}`;
}

/**
 * Isolated SMS provider interface shared by:
 *   - Payment receipts (after M-Pesa settlement + router authorization)
 *   - Pre-expiry session reminders (default 10 minutes before expiry)
 *   - Device-switch one-time codes (OTP)
 *   - Hotspot-tethering customer warnings
 *
 * Drivers:
 *   - "log"            : Local development/test sink (redacts message body in production)
 *   - "africastalking" : Africa's Talking SMS REST API (sandbox or live)
 *   - "webhook"        : Generic HTTPS JSON webhook gateway (Bearer-authenticated)
 */
export function createSmsService({
  provider = config.sms.provider,
  smsConfig = config.sms,
  isProd = config.isProd,
  fetchFn = globalThis.fetch,
  onSend = null,
  log = logger,
} = {}) {
  const driverName = provider || 'log';

  async function sendViaLog({ to, message, category, metadata }) {
    const messageId = `log_${crypto.randomBytes(6).toString('hex')}`;
    if (typeof onSend === 'function') {
      await onSend({ to, message, category, metadata, messageId });
    }

    if (isProd) {
      log.warn(
        { provider: 'log', to: maskPhoneNumber(to), category, messageId },
        'SMS_PROVIDER=log is active in production; message body redacted and not delivered externally',
      );
      return {
        delivered: false,
        provider: 'log',
        messageId,
        statusCode: 200,
        statusText: 'LoggedOnlyInProd',
        cost: null,
      };
    }

    log.info(
      { provider: 'log', to, category, message, messageId },
      '[sms:log] Outbound SMS message (configure SMS_PROVIDER=africastalking|webhook for live SMS)',
    );
    return {
      delivered: true,
      provider: 'log',
      messageId,
      statusCode: 101,
      statusText: 'LoggedDev',
      cost: 'KES 0.0000',
    };
  }

  async function sendViaAfricasTalking({ to, message, category }) {
    const endpoint = smsConfig.africasTalkingSandbox
      ? 'https://api.sandbox.africastalking.com/version1/messaging'
      : 'https://api.africastalking.com/version1/messaging';

    const form = new URLSearchParams();
    form.set('username', smsConfig.africasTalkingUsername);
    form.set('to', formatInternationalPhone(to));
    form.set('message', message);
    if (smsConfig.senderId) {
      form.set('from', smsConfig.senderId);
    }

    let response;
    try {
      response = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          apiKey: smsConfig.africasTalkingApiKey,
        },
        body: form.toString(),
        signal: AbortSignal.timeout(smsConfig.httpTimeoutMs || 10_000),
      });
    } catch (error) {
      log.error(
        { err: error, provider: 'africastalking', to: maskPhoneNumber(to), category },
        "Failed to contact Africa's Talking SMS API",
      );
      throw new ServiceUnavailableError(
        'Unable to send SMS right now. Check network or Africa\'s Talking status.',
      );
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      log.error(
        { status: response.status, provider: 'africastalking', to: maskPhoneNumber(to), category },
        "Africa's Talking SMS API rejected request",
      );
      const err = new ServiceUnavailableError(
        `Africa's Talking SMS API returned HTTP ${response.status}`,
      );
      err.providerStatusCode = response.status;
      throw err;
    }

    const recipient = payload?.SMSMessageData?.Recipients?.[0];
    const messageId = recipient?.messageId || null;
    const statusCode = recipient?.statusCode !== undefined ? Number(recipient.statusCode) : 101;
    const statusText = recipient?.status || payload?.SMSMessageData?.Message || 'Sent';
    const cost = recipient?.cost || null;

    if (recipient && statusCode >= 400) {
      log.warn(
        { statusCode, status: statusText, to: maskPhoneNumber(to), category },
        "Africa's Talking reported SMS recipient delivery rejection",
      );
      const err = new ServiceUnavailableError(
        `Could not deliver SMS (${statusText || `code ${statusCode}`}).`,
      );
      err.providerStatusCode = statusCode;
      err.providerStatusText = statusText;
      err.providerMessageId = messageId;
      throw err;
    }

    log.info(
      { provider: 'africastalking', to: maskPhoneNumber(to), category, messageId, statusCode, cost },
      "Delivered SMS via Africa's Talking",
    );
    return {
      delivered: true,
      provider: 'africastalking',
      messageId,
      ...(recipient?.status ? { statusCode, statusText: recipient.status } : {}),
      ...(cost ? { cost } : {}),
    };
  }

  async function sendViaWebhook({ to, message, category, metadata }) {
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (smsConfig.webhookToken) {
      headers.Authorization = `Bearer ${smsConfig.webhookToken}`;
    }

    let response;
    try {
      response = await fetchFn(smsConfig.webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          to: formatInternationalPhone(to),
          message,
          from: smsConfig.senderId || undefined,
          category,
          metadata,
        }),
        signal: AbortSignal.timeout(smsConfig.httpTimeoutMs || 10_000),
      });
    } catch (error) {
      log.error(
        { err: error, provider: 'webhook', to: maskPhoneNumber(to), category },
        'Failed to contact SMS webhook gateway',
      );
      throw new ServiceUnavailableError('Unable to reach SMS webhook gateway.');
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      log.error(
        { status: response.status, provider: 'webhook', to: maskPhoneNumber(to), category },
        'SMS webhook gateway returned non-2xx status',
      );
      const err = new ServiceUnavailableError(`SMS webhook gateway returned HTTP ${response.status}`);
      err.providerStatusCode = response.status;
      throw err;
    }

    const messageId = payload?.messageId || payload?.id || null;
    log.info(
      { provider: 'webhook', to: maskPhoneNumber(to), category, messageId },
      'Delivered SMS via webhook gateway',
    );
    return {
      delivered: true,
      provider: 'webhook',
      messageId,
      ...(payload?.status ? { statusCode: response.status, statusText: payload.status } : {}),
      ...(payload?.cost ? { cost: payload.cost } : {}),
    };
  }

  function getProviderDiagnostics() {
    if (driverName === 'africastalking') {
      const missing = [];
      if (!smsConfig.africasTalkingUsername) missing.push('AFRICASTALKING_USERNAME');
      if (!smsConfig.africasTalkingApiKey) missing.push('AFRICASTALKING_API_KEY');
      return {
        provider: 'africastalking',
        configured: missing.length === 0,
        sandbox: Boolean(smsConfig.africasTalkingSandbox),
        senderId: smsConfig.senderId || null,
        missing,
      };
    }
    if (driverName === 'webhook') {
      const missing = smsConfig.webhookUrl ? [] : ['SMS_WEBHOOK_URL'];
      return {
        provider: 'webhook',
        configured: missing.length === 0,
        sandbox: false,
        senderId: smsConfig.senderId || null,
        missing,
      };
    }
    return {
      provider: 'log',
      configured: true,
      sandbox: true,
      senderId: smsConfig.senderId || null,
      missing: [],
    };
  }

  return {
    driverName,
    getProviderDiagnostics,

    async sendSms({ to, message, category = 'general', metadata = {} }) {
      if (driverName === 'africastalking') {
        return sendViaAfricasTalking({ to, message, category });
      }
      if (driverName === 'webhook') {
        return sendViaWebhook({ to, message, category, metadata });
      }
      if (driverName === 'log') {
        return sendViaLog({ to, message, category, metadata });
      }
      throw new Error(`Unsupported SMS_PROVIDER: "${driverName}"`);
    },
  };
}

export const smsService = createSmsService();
export default smsService;
