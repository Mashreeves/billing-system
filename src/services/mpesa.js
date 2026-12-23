import axios from 'axios';
import { config } from '../config/index.js';
import { BadRequestError, ServiceUnavailableError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { formatDarajaTimestamp, parseStkCallback } from '../lib/normalizers.js';
import { redis } from '../lib/redis.js';

const TOKEN_SAFETY_BUFFER_SECONDS = 120;
const DARAJA_STILL_PROCESSING_CODE = '500.001.1001';

/**
 * Isolated M-Pesa Daraja API client behind a small, testable interface.
 * Handles OAuth token caching (in-memory until expiry + optional Redis cache),
 * STK Push initiation, STK Push status queries, and callback payload parsing.
 * Never logs secrets, passkeys, or full OAuth tokens.
 */
export function createMpesaService({
  mpesaConfig = config.mpesa,
  httpClient = null,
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

  function isConfigured() {
    const hasCallbackTarget = Boolean(
      (mpesaConfig.callbackBaseUrl && mpesaConfig.callbackSecret) || mpesaConfig.callbackUrl,
    );
    return Boolean(
      mpesaConfig.consumerKey &&
        mpesaConfig.consumerSecret &&
        mpesaConfig.shortcode &&
        mpesaConfig.passkey &&
        hasCallbackTarget,
    );
  }

  function assertConfigured() {
    if (!isConfigured()) {
      throw new ServiceUnavailableError(
        'M-Pesa Daraja credentials are not configured. Set MPESA_* variables in .env.',
      );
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
   */
  function buildCallbackUrl() {
    if (mpesaConfig.callbackBaseUrl && mpesaConfig.callbackSecret) {
      const base = mpesaConfig.callbackBaseUrl.replace(/\/+$/, '');
      return `${base}/api/mpesa/callback/${encodeURIComponent(mpesaConfig.callbackSecret)}`;
    }

    const url = new URL(mpesaConfig.callbackUrl);
    if (mpesaConfig.callbackSecret && !url.searchParams.has('token')) {
      url.searchParams.set('token', mpesaConfig.callbackSecret);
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
      if (error instanceof ServiceUnavailableError) {
        throw error;
      }
      log.error(
        {
          status: error.response?.status,
          darajaError: error.response?.data?.errorMessage || error.message,
        },
        'Failed to obtain M-Pesa Daraja OAuth token',
      );
      throw new ServiceUnavailableError('Unable to authenticate with M-Pesa gateway');
    }
  }

  async function getAccessToken({ forceRefresh = false } = {}) {
    assertConfigured();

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
    assertConfigured();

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
      if (error instanceof ServiceUnavailableError || error instanceof BadRequestError) {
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

      throw new ServiceUnavailableError(
        `M-Pesa STK Push failed: ${darajaMessage || 'Gateway unavailable'}`,
      );
    }
  }

  async function queryStkStatus({ checkoutRequestId }) {
    assertConfigured();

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

      throw new ServiceUnavailableError(
        `M-Pesa STK Query failed: ${errorData?.errorMessage || error.message}`,
      );
    }
  }

  return {
    isConfigured,
    getAccessToken,
    initiateStkPush,
    queryStkStatus,
    parseStkCallback,
  };
}

export const mpesaService = createMpesaService();
export default mpesaService;
