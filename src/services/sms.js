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
 *   - Stage A: device-switch OTP verification codes
 *   - Stage B: optional hotspot-tethering customer notifications
 *   - Stage D: 10-minute pre-expiry session reminders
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
      return { delivered: false, provider: 'log', messageId };
    }

    log.info(
      { provider: 'log', to, category, message, messageId },
      '[sms:log] Outbound SMS message (configure SMS_PROVIDER=africastalking|webhook for live SMS)',
    );
    return { delivered: true, provider: 'log', messageId };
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
        'Failed to contact Africa\'s Talking SMS API',
      );
      throw new ServiceUnavailableError('Unable to send verification SMS right now. Please try again.');
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      log.error(
        { status: response.status, provider: 'africastalking', to: maskPhoneNumber(to), category },
        'Africa\'s Talking SMS API rejected request',
      );
      throw new ServiceUnavailableError('SMS delivery failed. Please try again shortly.');
    }

    const recipient = payload?.SMSMessageData?.Recipients?.[0];
    const messageId = recipient?.messageId || null;
    const statusCode = Number(recipient?.statusCode ?? 101);
    if (recipient && statusCode >= 400) {
      log.warn(
        { statusCode, status: recipient.status, to: maskPhoneNumber(to), category },
        'Africa\'s Talking reported SMS recipient delivery rejection',
      );
      throw new ServiceUnavailableError('Could not deliver verification SMS to that phone number.');
    }

    log.info(
      { provider: 'africastalking', to: maskPhoneNumber(to), category, messageId },
      'Delivered SMS via Africa\'s Talking',
    );
    return { delivered: true, provider: 'africastalking', messageId };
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
      throw new ServiceUnavailableError('Unable to send verification SMS right now. Please try again.');
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      log.error(
        { status: response.status, provider: 'webhook', to: maskPhoneNumber(to), category },
        'SMS webhook gateway returned non-2xx status',
      );
      throw new ServiceUnavailableError('SMS delivery failed. Please try again shortly.');
    }

    const messageId = payload?.messageId || payload?.id || null;
    log.info(
      { provider: 'webhook', to: maskPhoneNumber(to), category, messageId },
      'Delivered SMS via webhook gateway',
    );
    return { delivered: true, provider: 'webhook', messageId };
  }

  return {
    driverName,

    async sendSms({ to, message, category = 'general', metadata = {} }) {
      if (driverName === 'africastalking') {
        return sendViaAfricasTalking({ to, message, category, metadata });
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
