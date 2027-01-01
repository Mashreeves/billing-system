import axios from 'axios';
import { config } from '../config/index.js';
import { AppError, BadRequestError, ServiceUnavailableError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import {
  classifyDarajaHttpError,
  inspectCallbackConfig,
  isPlaceholderValue,
} from '../lib/mpesaErrors.js';
import { formatDarajaTimestamp, parseStkCallback } from '../lib/normalizers.js';
import { redis } from '../lib/redis.js';

const TOKEN_SAFETY_BUFFER_SECONDS = 120;
const DARAJA_STILL_PROCESSING_CODE = '500.001.1001';

/**
 * Isolated M-Pesa Daraja API client behind a small, testable interface.
 * Handles OAuth token caching (in-memory until expiry + optional Redis cache),
 * STK Push initiation, STK Push status queries, callback parsing, and secret-free diagnostics.
 * Never logs secrets, passkeys, or full OAuth tokens.
 */
export function createMpesaService({
  mpesaConfig = config.mpesa,
  httpClient = null,
  fetchFn = globalThis.fetch,
  cache = redis,
  log = logger,
} = {}) {
  const client =
    httpClient ||
    axios.create({
      baseURL: mpesaConfig.baseUrl,
      timeout: mpesaConfig.httpTimeoutMs,
      headers: {
        'Content-Type': 'application/json',
      },
    });

  const tokenCacheKey = `mpesa:oauth:token:${mpesaConfig.env}`;
  let memoryToken = { value: null, expiresAtMs: 0 };
  let inFlightTokenRequest = null;

  /**
   * Secret-free completeness audit of all Daraja settings in .env.
   * Never returns secret values (only status, length, and actionable fix hints).
   */
  function validateConfiguration() {
    const checkSecret = (name, value, { minLength = 1, fix }) => {
      const trimmed = typeof value === 'string' ? value.trim() : '';
      if (!trimmed) return { key: name, ok: false, status: 'missing', fix };
      if (isPlaceholderValue(trimmed)) {
        return { key: name, ok: false, status: 'placeholder', fix };
      }
      if (trimmed.length < minLength) {
        return { key: name, ok: false, status: 'invalid', fix };
      }
      return { key: name, ok: true, status: 'set', length: trimmed.length };
    };

    const shortcode = (mpesaConfig.shortcode || '').trim();
    const shortcodeOk = Boolean(shortcode && !isPlaceholderValue(shortcode) && /^\d{5,8}$/.test(shortcode));
    const callbackCheck = inspectCallbackConfig(mpesaConfig);

    const fields = {
      MPESA_ENV: { key: 'MPESA_ENV', ok: true, status: 'set', value: mpesaConfig.env },
      MPESA_TRANSACTION_TYPE: {
        key: 'MPESA_TRANSACTION_TYPE',
        ok: true,
        status: 'set',
        value: mpesaConfig.transactionType,
      },
      MPESA_CONSUMER_KEY: checkSecret('MPESA_CONSUMER_KEY', mpesaConfig.consumerKey, {
        fix: 'Copy Consumer Key from your Safaricom Daraja app (developer.safaricom.co.ke).',
      }),
      MPESA_CONSUMER_SECRET: checkSecret('MPESA_CONSUMER_SECRET', mpesaConfig.consumerSecret, {
        fix: 'Copy Consumer Secret from your Safaricom Daraja app (developer.safaricom.co.ke).',
      }),
      MPESA_SHORTCODE: shortcodeOk
        ? { key: 'MPESA_SHORTCODE', ok: true, status: 'set', value: shortcode }
        : {
            key: 'MPESA_SHORTCODE',
            ok: false,
            status: shortcode ? 'invalid' : 'missing',
            fix: 'Set MPESA_SHORTCODE (sandbox PayBill is 174379).',
          },
      MPESA_PASSKEY: checkSecret('MPESA_PASSKEY', mpesaConfig.passkey, {
        fix: 'Copy the Lipa Na M-Pesa Online Passkey from developer.safaricom.co.ke -> APIs -> M-Pesa Express -> Simulate.',
      }),
      MPESA_CALLBACK_BASE_URL: callbackCheck.ok
        ? { key: 'MPESA_CALLBACK_BASE_URL', ok: true, status: 'set', value: callbackCheck.origin }
        : {
            key: 'MPESA_CALLBACK_BASE_URL',
            ok: false,
            status: callbackCheck.status,
            fix: callbackCheck.message,
          },
      MPESA_CALLBACK_SECRET: checkSecret('MPESA_CALLBACK_SECRET', mpesaConfig.callbackSecret, {
        minLength: 16,
        fix: 'Generate a random 32+ char hex secret (node -e "console.log(require(\'crypto\').randomBytes(24).toString(\'hex\'))").',
      }),
    };

    const missingOrInvalid = Object.values(fields)
      .filter((f) => !f.ok)
      .map((f) => ({ key: f.key, status: f.status, fix: f.fix }));

    const readyForOAuth = Boolean(fields.MPESA_CONSUMER_KEY.ok && fields.MPESA_CONSUMER_SECRET.ok);
    const readyForStkPush = missingOrInvalid.length === 0;

    return {
      env: mpesaConfig.env,
      baseUrl: mpesaConfig.baseUrl,
      readyForOAuth,
      readyForStkPush,
      fields,
      missingOrInvalid,
    };
  }

  function isConfigured() {
    const hasCallbackTarget = Boolean(
      (mpesaConfig.callbackBaseUrl && mpesaConfig.callbackSecret) || mpesaConfig.callbackUrl,
    );
    return Boolean(
      mpesaConfig.consumerKey &&
        !isPlaceholderValue(mpesaConfig.consumerKey) &&
        mpesaConfig.consumerSecret &&
        !isPlaceholderValue(mpesaConfig.consumerSecret) &&
        mpesaConfig.shortcode &&
        !isPlaceholderValue(mpesaConfig.shortcode) &&
        mpesaConfig.passkey &&
        !isPlaceholderValue(mpesaConfig.passkey) &&
        hasCallbackTarget,
    );
  }

  function assertConfigured({ requirePublicCallback = false } = {}) {
    if (!isConfigured()) {
      const audit = validateConfiguration();
      const missingKeys = audit.missingOrInvalid.map((m) => m.key).join(', ');
      throw new AppError(
        missingKeys
          ? `M-Pesa Daraja is not fully configured. Missing or placeholder settings in .env: ${missingKeys}. Run "npm run mpesa:check" for exact setup steps.`
          : 'M-Pesa Daraja credentials are not configured. Set MPESA_* variables in .env.',
        {
          statusCode: 503,
          code: 'MPESA_NOT_CONFIGURED',
          details: { missing: audit.missingOrInvalid.map((m) => m.key) },
        },
      );
    }

    if (requirePublicCallback) {
      const cb = inspectCallbackConfig(mpesaConfig);
      if (!cb.ok) {
        throw new AppError(cb.message, {
          statusCode: 503,
          code: cb.code || 'MPESA_CALLBACK_UNREACHABLE',
        });
      }
    }
  }

  function buildStkPassword(timestamp) {
    return Buffer.from(
      `${mpesaConfig.shortcode}${mpesaConfig.passkey}${timestamp}`,
      'utf8',
    ).toString('base64');
  }

  /**
   * Builds the Daraja CallBackURL pointing to POST /api/mpesa/callback/:secret.
   * Never places MPESA_CALLBACK_SECRET in a query string (?token=).
   */
  function buildCallbackUrl() {
    if (mpesaConfig.callbackBaseUrl && mpesaConfig.callbackSecret) {
      const base = mpesaConfig.callbackBaseUrl.replace(/\/+$/, '');
      return `${base}/api/mpesa/callback/${encodeURIComponent(mpesaConfig.callbackSecret)}`;
    }

    const url = new URL(mpesaConfig.callbackUrl);
    if (mpesaConfig.callbackSecret && !url.pathname.includes('/api/mpesa/callback/')) {
      const base = url.origin;
      return `${base}/api/mpesa/callback/${encodeURIComponent(mpesaConfig.callbackSecret)}`;
    }
    return url.toString();
  }

  async function readCachedToken() {
    if (memoryToken.value && Date.now() < memoryToken.expiresAtMs) {
      return memoryToken.value;
    }

    if (cache && cache.status === 'ready') {
      try {
        const cached = await cache.get(tokenCacheKey);
        if (cached) {
          return cached;
        }
      } catch (error) {
        log.warn({ message: error.message }, 'Failed to read cached M-Pesa OAuth token from Redis');
      }
    }

    return null;
  }

  async function writeCachedToken(token, ttlSeconds) {
    const safeTtl = Math.max(60, ttlSeconds - TOKEN_SAFETY_BUFFER_SECONDS);
    memoryToken = {
      value: token,
      expiresAtMs: Date.now() + safeTtl * 1000,
    };

    if (cache && cache.status === 'ready') {
      try {
        await cache.set(tokenCacheKey, token, 'EX', safeTtl);
      } catch (error) {
        log.warn({ message: error.message }, 'Failed to cache M-Pesa OAuth token in Redis');
      }
    }
  }

  async function clearCachedToken() {
    memoryToken = { value: null, expiresAtMs: 0 };
    if (cache && cache.status === 'ready') {
      try {
        await cache.del(tokenCacheKey);
      } catch (error) {
        log.warn({ message: error.message }, 'Failed to clear cached M-Pesa OAuth token from Redis');
      }
    }
  }

  async function fetchFreshAccessToken() {
    const credentials = Buffer.from(
      `${mpesaConfig.consumerKey}:${mpesaConfig.consumerSecret}`,
      'utf8',
    ).toString('base64');

    try {
      const response = await client.get('/oauth/v1/generate', {
        params: { grant_type: 'client_credentials' },
        headers: {
          Authorization: `Basic ${credentials}`,
        },
      });

      const token = response.data?.access_token;
      const expiresIn = Number.parseInt(response.data?.expires_in ?? '3599', 10);

      if (!token) {
        throw new ServiceUnavailableError('M-Pesa OAuth response did not include an access token');
      }

      await writeCachedToken(token, Number.isFinite(expiresIn) ? expiresIn : 3599);
      return token;
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      log.error(
        {
          status: error.response?.status,
          darajaError: error.response?.data?.errorMessage || error.message,
        },
        'Failed to obtain M-Pesa Daraja OAuth token',
      );
      throw classifyDarajaHttpError(error, { stage: 'oauth', env: mpesaConfig.env });
    }
  }

  async function getAccessToken({ forceRefresh = false } = {}) {
    const hasOAuthCreds = Boolean(
      mpesaConfig.consumerKey &&
        !isPlaceholderValue(mpesaConfig.consumerKey) &&
        mpesaConfig.consumerSecret &&
        !isPlaceholderValue(mpesaConfig.consumerSecret),
    );
    if (!hasOAuthCreds) {
      throw new AppError(
        'M-Pesa OAuth credentials are missing. Set MPESA_CONSUMER_KEY and MPESA_CONSUMER_SECRET in .env.',
        { statusCode: 503, code: 'MPESA_NOT_CONFIGURED' },
      );
    }

    if (!forceRefresh) {
      const cached = await readCachedToken();
      if (cached) return cached;
    } else {
      await clearCachedToken();
    }

    // Single-flight deduplication prevents concurrent OAuth calls during traffic bursts.
    if (!inFlightTokenRequest) {
      inFlightTokenRequest = fetchFreshAccessToken().finally(() => {
        inFlightTokenRequest = null;
      });
    }

    return inFlightTokenRequest;
  }

  /**
   * Non-destructive diagnostics check: validates .env completeness, requests an OAuth token
   * without ever exposing it, and optionally probes ${MPESA_CALLBACK_BASE_URL}/health to verify
   * that Safaricom can reach the callback tunnel (e.g. ngrok).
   */
  async function runDiagnostics({ checkCallbackReachability = true } = {}) {
    const configAudit = validateConfiguration();

    let oauth = {
      attempted: false,
      ok: false,
      latencyMs: null,
      code: null,
      message: 'Skipped because MPESA_CONSUMER_KEY or MPESA_CONSUMER_SECRET is missing.',
    };

    if (configAudit.readyForOAuth) {
      const startedAt = Date.now();
      try {
        const token = await getAccessToken({ forceRefresh: true });
        oauth = {
          attempted: true,
          ok: true,
          latencyMs: Date.now() - startedAt,
          tokenObtained: true,
          tokenLength: typeof token === 'string' ? token.length : 0,
          code: null,
          message: `Daraja ${mpesaConfig.env} OAuth token obtained successfully (token value redacted).`,
        };
      } catch (error) {
        oauth = {
          attempted: true,
          ok: false,
          latencyMs: Date.now() - startedAt,
          tokenObtained: false,
          code: error.code || 'MPESA_OAUTH_FAILED',
          message: error.message || 'Unable to obtain Daraja OAuth token.',
        };
      }
    }

    const cbCheck = inspectCallbackConfig(mpesaConfig);
    let callbackReachability = {
      attempted: false,
      ok: false,
      statusCode: null,
      latencyMs: null,
      code: cbCheck.ok ? null : cbCheck.code,
      message: cbCheck.ok
        ? 'Callback URL format is valid HTTPS (reachability probe not requested).'
        : cbCheck.message,
    };

    if (checkCallbackReachability && cbCheck.ok && typeof fetchFn === 'function') {
      const probeUrl = `${cbCheck.origin}/health`;
      const startedAt = Date.now();
      try {
        const resp = await fetchFn(probeUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'ngrok-skip-browser-warning': 'true',
          },
          signal: AbortSignal.timeout(5000),
        });
        const latencyMs = Date.now() - startedAt;
        if (resp.ok) {
          callbackReachability = {
            attempted: true,
            ok: true,
            statusCode: resp.status,
            latencyMs,
            code: null,
            message: `Public callback tunnel ${cbCheck.origin}/health responded HTTP ${resp.status} in ${latencyMs}ms.`,
          };
        } else {
          callbackReachability = {
            attempted: true,
            ok: false,
            statusCode: resp.status,
            latencyMs,
            code: 'MPESA_CALLBACK_UNREACHABLE',
            message: `Public callback tunnel ${probeUrl} returned HTTP ${resp.status}. Confirm ngrok is forwarding to port ${config.port} and your server is running.`,
          };
        }
      } catch (error) {
        callbackReachability = {
          attempted: true,
          ok: false,
          statusCode: null,
          latencyMs: Date.now() - startedAt,
          code: 'MPESA_CALLBACK_UNREACHABLE',
          message: `Cannot reach ${probeUrl} (${error.message}). Start ngrok ("ngrok http ${config.port}"), update MPESA_CALLBACK_BASE_URL in .env, and restart the server.`,
        };
      }
    }

    return {
      env: mpesaConfig.env,
      baseUrl: mpesaConfig.baseUrl,
      overallReady: Boolean(
        configAudit.readyForStkPush &&
          oauth.ok &&
          (!checkCallbackReachability || callbackReachability.ok),
      ),
      config: configAudit,
      oauth,
      callbackReachability,
    };
  }

  async function postWithTokenRetry(path, payload) {
    let token = await getAccessToken();
    try {
      return await client.post(path, payload, {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (error) {
      // Retry once if Safaricom invalidated a cached token early.
      if (error.response?.status === 401) {
        token = await getAccessToken({ forceRefresh: true });
        return client.post(path, payload, {
          headers: { Authorization: `Bearer ${token}` },
        });
      }
      throw error;
    }
  }

  async function initiateStkPush({ phone, amountKes, accountReference, transactionDesc }) {
    assertConfigured({ requirePublicCallback: true });

    if (!Number.isInteger(amountKes) || amountKes < 1) {
      throw new BadRequestError('M-Pesa STK Push amount must be a positive integer in KES');
    }

    const timestamp = formatDarajaTimestamp();
    const password = buildStkPassword(timestamp);

    // Daraja rejects AccountReference > 12 chars or TransactionDesc > 13 chars.
    const safeAccountRef =
      String(accountReference || 'WiFi')
        .replace(/[^A-Za-z0-9_-]/g, '')
        .slice(0, 12) || 'WiFi';
    const safeDesc =
      String(transactionDesc || 'WiFi Package')
        .replace(/[^\w\s-]/g, '')
        .trim()
        .slice(0, 13) || 'WiFi Package';

    const requestBody = {
      BusinessShortCode: mpesaConfig.shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: mpesaConfig.transactionType,
      Amount: amountKes,
      PartyA: phone,
      PartyB: mpesaConfig.partyB,
      PhoneNumber: phone,
      CallBackURL: buildCallbackUrl(),
      AccountReference: safeAccountRef,
      TransactionDesc: safeDesc,
    };

    try {
      const response = await postWithTokenRetry('/mpesa/stkpush/v1/processrequest', requestBody);
      const data = response.data || {};

      if (String(data.ResponseCode) !== '0' || !data.CheckoutRequestID) {
        throw new ServiceUnavailableError(
          data.ResponseDescription || data.errorMessage || 'M-Pesa rejected the STK Push request',
        );
      }

      return {
        merchantRequestId: data.MerchantRequestID,
        checkoutRequestId: data.CheckoutRequestID,
        responseCode: String(data.ResponseCode),
        responseDescription: data.ResponseDescription || 'Accepted',
        customerMessage: data.CustomerMessage || 'Please enter your M-Pesa PIN on your phone.',
      };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      const darajaMessage =
        error.response?.data?.errorMessage ||
        error.response?.data?.ResponseDescription ||
        error.message;

      log.error(
        {
          status: error.response?.status,
          darajaCode: error.response?.data?.errorCode,
          darajaMessage,
        },
        'M-Pesa STK Push request failed',
      );

      throw classifyDarajaHttpError(error, { stage: 'stk_push', env: mpesaConfig.env });
    }
  }

  async function queryStkStatus({ checkoutRequestId }) {
    assertConfigured({ requirePublicCallback: false });

    const timestamp = formatDarajaTimestamp();
    const password = buildStkPassword(timestamp);

    const requestBody = {
      BusinessShortCode: mpesaConfig.shortcode,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId,
    };

    try {
      const response = await postWithTokenRetry('/mpesa/stkpushquery/v1/query', requestBody);
      const data = response.data || {};

      const resultCodeRaw = data.ResultCode;
      const resultCode =
        resultCodeRaw !== undefined && /^-?\d+$/.test(String(resultCodeRaw).trim())
          ? Number.parseInt(String(resultCodeRaw).trim(), 10)
          : null;

      if (resultCode === null) {
        return {
          state: 'PENDING',
          resultCode: null,
          resultDesc: data.ResponseDescription || 'Transaction is still being processed',
          raw: data,
        };
      }

      return {
        state: 'SETTLED',
        resultCode,
        resultDesc: data.ResultDesc || data.ResponseDescription || null,
        raw: data,
      };
    } catch (error) {
      const errorData = error.response?.data;
      // Daraja returns HTTP 500 with errorCode 500.001.1001 while awaiting customer PIN.
      if (errorData?.errorCode === DARAJA_STILL_PROCESSING_CODE) {
        return {
          state: 'PENDING',
          resultCode: null,
          resultDesc: errorData.errorMessage || 'The transaction is being processed',
          raw: errorData,
        };
      }

      log.warn(
        {
          checkoutRequestId,
          status: error.response?.status,
          darajaCode: errorData?.errorCode,
          darajaMessage: errorData?.errorMessage || error.message,
        },
        'M-Pesa STK Query request failed',
      );

      throw classifyDarajaHttpError(error, { stage: 'stk_query', env: mpesaConfig.env });
    }
  }

  return {
    isConfigured,
    validateConfiguration,
    runDiagnostics,
    getAccessToken,
    initiateStkPush,
    queryStkStatus,
    parseStkCallback,
  };
}

export const mpesaService = createMpesaService();
export default mpesaService;
