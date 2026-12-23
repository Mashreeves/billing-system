import { AppError, ServiceUnavailableError } from './errors.js';

const PLACEHOLDER_RE = /change_me|example\.ngrok-free\.app|placeholder|your[-_]|replace[-_]?me/i;
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|::1)$/i;

/**
 * Returns true if a config value is empty or still uses an example placeholder.
 */
export function isPlaceholderValue(value) {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_RE.test(trimmed);
}

/**
 * Validate the configured M-Pesa callback target so Safaricom can actually reach it.
 * Never returns the callback secret value.
 */
export function inspectCallbackConfig(mpesaConfig = {}) {
  const baseUrl = (mpesaConfig.callbackBaseUrl || '').trim();
  const legacyUrl = (mpesaConfig.callbackUrl || '').trim();
  const secret = (mpesaConfig.callbackSecret || '').trim();

  const rawTarget = baseUrl || legacyUrl;
  if (!rawTarget) {
    return {
      ok: false,
      code: 'MPESA_CALLBACK_UNREACHABLE',
      status: 'missing',
      message:
        'MPESA_CALLBACK_BASE_URL is not set. Start ngrok (ngrok http 3000), set MPESA_CALLBACK_BASE_URL to the HTTPS URL, and restart the server.',
    };
  }

  if (isPlaceholderValue(rawTarget)) {
    return {
      ok: false,
      code: 'MPESA_CALLBACK_UNREACHABLE',
      status: 'placeholder',
      message:
        'MPESA_CALLBACK_BASE_URL is still using an example placeholder. Replace it with your active ngrok HTTPS URL and restart the server.',
    };
  }

  let parsed;
  try {
    parsed = new URL(rawTarget);
  } catch {
    return {
      ok: false,
      code: 'MPESA_CALLBACK_UNREACHABLE',
      status: 'invalid',
      message: 'MPESA_CALLBACK_BASE_URL is not a valid URL. Expected https://<your-domain-or-ngrok-host>.',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      code: 'MPESA_CALLBACK_UNREACHABLE',
      status: 'not_https',
      message:
        'Safaricom Daraja requires an HTTPS CallBackURL. Use your ngrok https:// forwarding URL (not http://).',
    };
  }

  if (LOCAL_HOST_RE.test(parsed.hostname)) {
    return {
      ok: false,
      code: 'MPESA_CALLBACK_UNREACHABLE',
      status: 'localhost',
      message:
        'MPESA_CALLBACK_BASE_URL points to localhost, which Safaricom cannot reach. Expose port 3000 with ngrok (ngrok http 3000) and use the public https:// URL.',
    };
  }

  if (baseUrl && (!secret || isPlaceholderValue(secret) || secret.length < 16)) {
    return {
      ok: false,
      code: 'MPESA_CALLBACK_SECRET_INVALID',
      status: 'invalid_secret',
      message:
        'MPESA_CALLBACK_SECRET is missing, too short (<16 chars), or still a placeholder. Generate a random secret in .env.',
    };
  }

  return {
    ok: true,
    code: null,
    status: 'ok',
    origin: parsed.origin,
    message: `Callback base URL is a valid public HTTPS origin (${parsed.origin}).`,
  };
}

/**
 * Map Safaricom Daraja STK callback / STK Query ResultCodes into clear,
 * customer-friendly explanations covering: user cancelled, wrong PIN,
 * insufficient funds, timeout, busy handset, and amount mismatch.
 */
export function classifyDarajaResult(resultCode, resultDesc = null) {
  const code =
    resultCode !== null && resultCode !== undefined && Number.isFinite(Number(resultCode))
      ? Number(resultCode)
      : null;
  const descLower = String(resultDesc || '').toLowerCase();

  if (code === 0) {
    return {
      category: 'SUCCESS',
      title: 'Payment confirmed',
      customerMessage: 'Your M-Pesa payment was confirmed.',
      retryable: false,
    };
  }

  // User explicitly cancelled the STK prompt on handset
  if (code === 1032 || code === 1031 || descLower.includes('cancel')) {
    return {
      category: 'USER_CANCELLED',
      title: 'Payment cancelled',
      customerMessage:
        'You cancelled the M-Pesa prompt on your phone. No money was deducted. Tap Try Again when ready.',
      retryable: true,
    };
  }

  // Wrong M-Pesa PIN / initiator credential rejected
  if (code === 2001 || descLower.includes('wrong pin') || descLower.includes('initiator information is invalid')) {
    return {
      category: 'WRONG_PIN',
      title: 'Wrong M-Pesa PIN',
      customerMessage:
        'The M-Pesa PIN entered was incorrect. Double-check your PIN and tap Try Again.',
      retryable: true,
    };
  }

  // Insufficient M-Pesa balance
  if (code === 1 || descLower.includes('insufficient') || descLower.includes('balance is insufficient')) {
    return {
      category: 'INSUFFICIENT_FUNDS',
      title: 'Insufficient M-Pesa balance',
      customerMessage:
        'Your M-Pesa balance is not enough for this package. Top up your M-Pesa account or select a smaller package.',
      retryable: true,
    };
  }

  // DS timeout / handset unreachable / prompt expired before PIN entered
  if (
    code === 1037 ||
    code === 1036 ||
    code === 1019 ||
    descLower.includes('timeout') ||
    descLower.includes('timed out') ||
    descLower.includes('cannot be reached') ||
    descLower.includes('expired')
  ) {
    return {
      category: 'TIMEOUT',
      title: 'M-Pesa prompt timed out',
      customerMessage:
        'No PIN was entered before the M-Pesa prompt expired (or your phone could not be reached). Keep your screen unlocked and tap Try Again.',
      retryable: true,
    };
  }

  // Another USSD / STK menu already open on handset
  if (code === 1001 || descLower.includes('unable to lock subscriber')) {
    return {
      category: 'PHONE_BUSY',
      title: 'Another M-Pesa prompt is open',
      customerMessage:
        'Another M-Pesa prompt or SIM menu is already active on your phone. Close it, wait a few seconds, and tap Try Again.',
      retryable: true,
    };
  }

  // Push delivery failed transiently
  if (code === 1025 || code === 9999) {
    return {
      category: 'DELIVERY_FAILED',
      title: 'Could not reach M-Pesa on your phone',
      customerMessage:
        'Safaricom could not deliver the M-Pesa prompt to your phone right now. Check your mobile signal and tap Try Again.',
      retryable: true,
    };
  }

  // Internal server guard: paid amount did not match stored Transaction.amountKes
  if (code === -1 || descLower.includes('amount mismatch')) {
    return {
      category: 'AMOUNT_MISMATCH',
      title: 'Payment amount mismatch',
      customerMessage:
        'The amount received did not match the selected package price. Please contact support with your M-Pesa receipt.',
      retryable: false,
    };
  }

  return {
    category: 'PAYMENT_FAILED',
    title: 'Payment not completed',
    customerMessage:
      resultDesc || 'The M-Pesa payment could not be completed. You have not been charged. Tap Try Again.',
    retryable: true,
  };
}

/**
 * Translate outbound Daraja HTTP/network errors (OAuth, STK Push, STK Query) into
 * structured AppError/ServiceUnavailableError instances with clear, secret-free guidance.
 */
export function classifyDarajaHttpError(error, { stage = 'stk_push', env = 'sandbox' } = {}) {
  if (error instanceof AppError) {
    return error;
  }

  const status = error?.response?.status ?? null;
  const data = error?.response?.data || {};
  const darajaCode = String(data.errorCode || data.ResponseCode || '').trim();
  const rawMessage = String(
    data.errorMessage || data.ResponseDescription || error?.message || '',
  ).trim();
  const lower = rawMessage.toLowerCase();

  // Network / HTTP timeouts
  if (
    error?.code === 'ECONNABORTED' ||
    error?.code === 'ETIMEDOUT' ||
    error?.name === 'TimeoutError' ||
    lower.includes('timeout')
  ) {
    return new AppError(
      'M-Pesa Daraja gateway timed out. Check internet connectivity and try again in a moment.',
      {
        statusCode: 503,
        code: 'MPESA_GATEWAY_TIMEOUT',
        details: { stage, env },
      },
    );
  }

  // DNS / connection refused / TLS / offline
  if (
    error?.code === 'ENOTFOUND' ||
    error?.code === 'ECONNREFUSED' ||
    error?.code === 'EAI_AGAIN' ||
    error?.code === 'ECONNRESET'
  ) {
    return new AppError(
      'Cannot reach Safaricom Daraja servers right now. Check server internet connectivity and DNS.',
      {
        statusCode: 503,
        code: 'MPESA_GATEWAY_UNREACHABLE',
        details: { stage, env, networkCode: error.code },
      },
    );
  }

  // Callback URL rejected by Safaricom
  if (lower.includes('callbackurl') || lower.includes('callback url')) {
    return new AppError(
      'Safaricom rejected CallBackURL. Ensure ngrok is running and MPESA_CALLBACK_BASE_URL is a valid public https:// URL.',
      {
        statusCode: 503,
        code: 'MPESA_CALLBACK_UNREACHABLE',
        details: { stage, darajaCode: darajaCode || undefined },
      },
    );
  }

  // Wrong Consumer Key / Consumer Secret / Shortcode / Passkey / Invalid Token
  if (
    (stage === 'oauth' && (status === 400 || status === 401 || status === 403)) ||
    status === 401 ||
    status === 403 ||
    darajaCode === '404.001.03' ||
    lower.includes('wrong credentials') ||
    lower.includes('invalid access token') ||
    lower.includes('invalid credentials') ||
    lower.includes('invalid password') ||
    lower.includes('passkey') ||
    lower.includes('shortcode')
  ) {
    const hint =
      stage === 'oauth'
        ? `M-Pesa Daraja rejected your OAuth credentials for MPESA_ENV=${env}. Verify MPESA_CONSUMER_KEY and MPESA_CONSUMER_SECRET in .env.`
        : `M-Pesa Daraja rejected your STK credentials for MPESA_ENV=${env}. Verify MPESA_SHORTCODE, MPESA_PASSKEY, and app credentials in .env.`;
    return new AppError(hint, {
      statusCode: 503,
      code: 'MPESA_INVALID_CREDENTIALS',
      details: { stage, env, status, darajaCode: darajaCode || undefined },
    });
  }

  // Invalid phone number rejected by Safaricom
  if (lower.includes('invalid phonenumber') || lower.includes('invalid party')) {
    return new AppError(
      'Safaricom rejected this phone number. Use a valid Safaricom M-Pesa number (2547XXXXXXXX or 2541XXXXXXXX).',
      {
        statusCode: 400,
        code: 'MPESA_INVALID_PHONE',
        details: { stage, darajaCode: darajaCode || undefined },
      },
    );
  }

  return new ServiceUnavailableError(
    `M-Pesa ${stage === 'oauth' ? 'authentication' : stage === 'stk_query' ? 'status query' : 'STK Push'} failed: ${rawMessage || 'Gateway unavailable'}`,
  );
}
