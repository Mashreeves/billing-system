/**
 * Bilingual SMS Notification Templates (English & Swahili) for:
 *   - RECEIPT           : M-Pesa payment receipt & active pass confirmation
 *   - EXPIRY_REMINDER   : 10-minute (configurable) pre-expiry reminder
 *   - DEVICE_SWITCH_OTP : 6-digit device-switch one-time code
 *   - TETHER_WARNING    : Hotspot sharing detection warning / suspension notice
 *   - TEST              : Operator test message from Admin Console
 */

export const SUPPORTED_NOTIFICATION_LANGUAGES = Object.freeze(['EN', 'SW']);

export function normalizeNotificationLanguage(lang, fallback = 'EN') {
  const upper = String(lang || '').trim().toUpperCase();
  if (upper === 'SW' || upper === 'SWAHILI') return 'SW';
  if (upper === 'EN' || upper === 'ENGLISH') return 'EN';
  return fallback === 'SW' ? 'SW' : 'EN';
}

export function formatEatTimeLabel(date) {
  if (!date) return '';
  try {
    return new Date(date).toLocaleString('en-KE', {
      timeZone: 'Africa/Nairobi',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return new Date(date).toISOString().slice(11, 16) + ' UTC';
  }
}

export function redactOtpInMessage(message, otpCode) {
  if (!otpCode) return String(message || '');
  return String(message || '').split(String(otpCode)).join('******');
}

export function renderSmsTemplate(category, language = 'EN', vars = {}) {
  const lang = normalizeNotificationLanguage(language);
  const brand = String(vars.brand || 'WiFi Hotspot').trim();

  switch (category) {
    case 'RECEIPT': {
      const amount = Number(vars.amountKes ?? 0);
      const receipt = vars.receipt || 'CONFIRMED';
      const pkgName = vars.packageName || 'WiFi';
      const expiresText = vars.expiresAt ? formatEatTimeLabel(vars.expiresAt) : '';
      const codeSnippetEn = vars.voucherCode
        ? ` Reconnect code: ${vars.voucherCode} (keep safe).`
        : '';
      const codeSnippetSw = vars.voucherCode
        ? ` Msimbo wa kuunganisha: ${vars.voucherCode} (tunza).`
        : '';

      if (lang === 'SW') {
        return expiresText
          ? `${brand}: Malipo ya KES ${amount} yamepokelewa (Kumb ${receipt}). Kifurushi cha ${pkgName} kinatumika hadi ${expiresText}.${codeSnippetSw}`
          : `${brand}: Malipo ya KES ${amount} yamepokelewa (Kumb ${receipt}). Kifurushi cha ${pkgName} kinaunganishwa sasa.${codeSnippetSw}`;
      }
      return expiresText
        ? `${brand}: Payment of KES ${amount} received (Ref ${receipt}). Your ${pkgName} WiFi pass is active until ${expiresText}.${codeSnippetEn}`
        : `${brand}: Payment of KES ${amount} received (Ref ${receipt}). Your ${pkgName} WiFi pass is activating now.${codeSnippetEn}`;
    }

    case 'VOUCHER_CODE': {
      const code = String(vars.voucherCode || '');
      const expiresText = vars.expiresAt ? formatEatTimeLabel(vars.expiresAt) : '';
      const isReplacement = Boolean(vars.isReplacement);

      if (lang === 'SW') {
        return isReplacement
          ? `${brand}: Msimbo wako mpya wa WiFi ni ${code}${expiresText ? ` (hadi ${expiresText})` : ''}. Msimbo wa zamani umefutwa.`
          : `${brand}: Msimbo wako wa WiFi ni ${code}${expiresText ? ` (hadi ${expiresText})` : ''}. Tunza msimbo huu kuunganisha tena.`;
      }
      return isReplacement
        ? `${brand}: Your replacement WiFi code is ${code}${expiresText ? ` (valid until ${expiresText})` : ''}. Your previous code no longer works.`
        : `${brand}: Your WiFi code is ${code}${expiresText ? ` (valid until ${expiresText})` : ''}. Keep this code to reconnect.`;
    }

    case 'SESSION_EXPIRED': {
      const portalUrl = String(vars.portalUrl || '').trim();
      if (lang === 'SW') {
        return portalUrl
          ? `${brand}: Muda wako wa WiFi umeisha. Nunua kifurushi kipya: ${portalUrl}`
          : `${brand}: Muda wako wa WiFi umeisha. Fungua portal ya WiFi kununua kifurushi kipya.`;
      }
      return portalUrl
        ? `${brand}: Your WiFi time has ended. Buy a new package: ${portalUrl}`
        : `${brand}: Your WiFi time has ended. Open the WiFi portal to buy a new package.`;
    }

    case 'EXPIRY_REMINDER': {
      const pkgName = vars.packageName || 'WiFi';
      const minutes = Math.max(1, Math.round(Number(vars.minutesRemaining ?? 10)));
      const expiresText = vars.expiresAt ? formatEatTimeLabel(vars.expiresAt) : '';

      if (lang === 'SW') {
        return expiresText
          ? `${brand}: Kifurushi chako cha ${pkgName} kitaisha baada ya dakika ${minutes} (${expiresText}). Fungua portal ya WiFi kuongeza muda.`
          : `${brand}: Kifurushi chako cha ${pkgName} kitaisha baada ya dakika ${minutes}. Fungua portal ya WiFi kuongeza muda.`;
      }
      return expiresText
        ? `${brand}: Your ${pkgName} WiFi pass expires in ${minutes} min (${expiresText}). Open the WiFi portal to renew.`
        : `${brand}: Your ${pkgName} WiFi pass expires in ${minutes} min. Open the WiFi portal to renew.`;
    }

    case 'DEVICE_SWITCH_OTP': {
      const code = String(vars.code || '');
      const ttlMinutes = Math.max(1, Math.round(Number(vars.ttlMinutes ?? 5)));

      if (lang === 'SW') {
        return `Nambari yako ya kubadilisha kifaa ya ${brand} ni ${code}. Inatumika kwa dakika ${ttlMinutes}. Usimpe mtu yeyote.`;
      }
      return `Your ${brand} device-switch code is ${code}. Valid for ${ttlMinutes} min. Do not share this code.`;
    }

    case 'TETHER_WARNING': {
      const action = String(vars.action || 'SUSPENDED').toUpperCase();
      const cooldownSeconds = Math.max(5, Math.round(Number(vars.cooldownSeconds ?? 45)));

      if (lang === 'SW') {
        if (action === 'BLOCKED') {
          return `${brand}: Kugawana intaneti (hotspot) kumegunduliwa. Zima hotspot ili uunganishwe tena. Kifurushi kimesitishwa kwa ukaguzi.`;
        }
        if (action === 'SUSPENDED') {
          return `${brand}: Kugawana intaneti (hotspot) kumegunduliwa. Zima hotspot ili uunganishwe tena kiotomatiki baada ya sekunde ${cooldownSeconds}.`;
        }
        return `${brand}: Kugawana intaneti (hotspot) kumegunduliwa. Tafadhali zima hotspot ili uendelee kutumia WiFi.`;
      }

      if (action === 'BLOCKED') {
        return `${brand}: Hotspot sharing detected. Turn it off to reconnect. Your pass is paused pending review.`;
      }
      if (action === 'SUSPENDED') {
        return `${brand}: Hotspot sharing detected. Turn it off to reconnect. Access resumes automatically in ${cooldownSeconds}s once sharing is off.`;
      }
      return `${brand}: Hotspot sharing detected. Turn it off to keep your connection active.`;
    }

    case 'TEST': {
      const provider = vars.provider || 'log';
      if (lang === 'SW') {
        return `${brand}: Ujumbe wa majaribio kutoka mfumo wa WiFi (${provider}). Arifa za SMS zinafanya kazi.`;
      }
      return `${brand}: Test SMS from WiFi Billing System (${provider}). Notifications are working.`;
    }

    default:
      throw new Error(`Unsupported SMS template category: ${category}`);
  }
}

/**
 * Sample template catalog rendered in both English and Swahili for Admin UI previews.
 */
export function getSmsTemplateCatalog(brand = 'WiFi Hotspot') {
  const sampleExpiry = new Date(Date.now() + 60 * 60_000);
  return [
    {
      category: 'RECEIPT',
      label: 'Payment Receipt',
      en: renderSmsTemplate('RECEIPT', 'EN', {
        brand,
        amountKes: 50,
        receipt: 'QGR7X8Y9Z0',
        packageName: '24 Hour Pass',
        expiresAt: sampleExpiry,
      }),
      sw: renderSmsTemplate('RECEIPT', 'SW', {
        brand,
        amountKes: 50,
        receipt: 'QGR7X8Y9Z0',
        packageName: '24 Hour Pass',
        expiresAt: sampleExpiry,
      }),
    },
    {
      category: 'EXPIRY_REMINDER',
      label: 'Expiry Reminder (10 min)',
      en: renderSmsTemplate('EXPIRY_REMINDER', 'EN', {
        brand,
        packageName: '24 Hour Pass',
        minutesRemaining: 10,
        expiresAt: sampleExpiry,
      }),
      sw: renderSmsTemplate('EXPIRY_REMINDER', 'SW', {
        brand,
        packageName: '24 Hour Pass',
        minutesRemaining: 10,
        expiresAt: sampleExpiry,
      }),
    },
    {
      category: 'SESSION_EXPIRED',
      label: 'Session Ended (Buy Again)',
      en: renderSmsTemplate('SESSION_EXPIRED', 'EN', {
        brand,
        portalUrl: 'https://wifi.example.com/portal',
      }),
      sw: renderSmsTemplate('SESSION_EXPIRED', 'SW', {
        brand,
        portalUrl: 'https://wifi.example.com/portal',
      }),
    },
    {
      category: 'DEVICE_SWITCH_OTP',
      label: 'Device-Switch OTP',
      en: renderSmsTemplate('DEVICE_SWITCH_OTP', 'EN', {
        brand,
        code: '482913',
        ttlMinutes: 5,
      }),
      sw: renderSmsTemplate('DEVICE_SWITCH_OTP', 'SW', {
        brand,
        code: '482913',
        ttlMinutes: 5,
      }),
    },
    {
      category: 'TETHER_WARNING',
      label: 'Hotspot Sharing Warning',
      en: renderSmsTemplate('TETHER_WARNING', 'EN', {
        brand,
        action: 'SUSPENDED',
        cooldownSeconds: 45,
      }),
      sw: renderSmsTemplate('TETHER_WARNING', 'SW', {
        brand,
        action: 'SUSPENDED',
        cooldownSeconds: 45,
      }),
    },
  ];
}
