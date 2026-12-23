/**
 * Normalize Kenyan mobile numbers to Daraja's 12-digit E.164 format without '+'
 * (2547XXXXXXXX or 2541XXXXXXXX). Returns null if invalid.
 */
export function normalizeKenyanPhone(input) {
  if (typeof input !== 'string' && typeof input !== 'number') {
    return null;
  }

  const cleaned = String(input)
    .trim()
    .replace(/[\s\-()]/g, '')
    .replace(/^\+/, '');

  if (/^254[17]\d{8}$/.test(cleaned)) {
    return cleaned;
  }
  if (/^0[17]\d{8}$/.test(cleaned)) {
    return `254${cleaned.slice(1)}`;
  }
  if (/^[17]\d{8}$/.test(cleaned)) {
    return `254${cleaned}`;
  }

  return null;
}

/**
 * Normalize MAC addresses (colon, hyphen, Cisco dot, or bare hex) to uppercase
 * colon-separated format (AA:BB:CC:DD:EE:FF). Rejects all-zero and broadcast MACs.
 */
export function normalizeMacAddress(input) {
  if (typeof input !== 'string') {
    return null;
  }

  const hex = input.trim().replace(/[:\-.]/g, '').toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex)) {
    return null;
  }
  if (hex === '000000000000' || hex === 'FFFFFFFFFFFF') {
    return null;
  }

  return hex.match(/.{2}/g).join(':');
}

/**
 * Format timestamp as YYYYMMDDHHmmss in East Africa Time (UTC+3), as required by
 * Safaricom Daraja STK Push regardless of the server's local timezone.
 */
export function formatDarajaTimestamp(date = new Date()) {
  const eatMs = date.getTime() + 3 * 60 * 60 * 1000;
  const eat = new Date(eatMs);

  const yyyy = eat.getUTCFullYear();
  const mm = String(eat.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(eat.getUTCDate()).padStart(2, '0');
  const hh = String(eat.getUTCHours()).padStart(2, '0');
  const mi = String(eat.getUTCMinutes()).padStart(2, '0');
  const ss = String(eat.getUTCSeconds()).padStart(2, '0');

  return `${yyyy}${mm}${dd}${hh}${mi}${ss}`;
}

/**
 * Parse Daraja's TransactionDate (YYYYMMDDHHmmss in EAT UTC+3) into a UTC Date.
 * Returns null if the input does not match a valid 14-digit Daraja timestamp.
 */
export function parseDarajaTransactionDate(raw) {
  if (raw === undefined || raw === null) return null;
  const str = String(raw).trim();
  if (!/^\d{14}$/.test(str)) return null;

  const year = Number.parseInt(str.slice(0, 4), 10);
  const month = Number.parseInt(str.slice(4, 6), 10);
  const day = Number.parseInt(str.slice(6, 8), 10);
  const hour = Number.parseInt(str.slice(8, 10), 10);
  const minute = Number.parseInt(str.slice(10, 12), 10);
  const second = Number.parseInt(str.slice(12, 14), 10);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const utcMs = Date.UTC(year, month - 1, day, hour - 3, minute, second);
  const parsed = new Date(utcMs);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Defensively extract structured fields from an inbound Daraja STK Push callback payload.
 * Never throws on malformed payloads so raw callbacks can always be archived first.
 */
export function parseStkCallback(rawPayload) {
  const stk = rawPayload?.Body?.stkCallback;
  if (!stk || typeof stk !== 'object') {
    return {
      isValidShape: false,
      merchantRequestId: null,
      checkoutRequestId: null,
      resultCode: null,
      resultDesc: null,
      amount: null,
      mpesaReceiptNumber: null,
      phone: null,
      transactionDate: null,
      transactionDateRaw: null,
    };
  }

  const resultCodeRaw = stk.ResultCode;
  const resultCode =
    typeof resultCodeRaw === 'number' && Number.isInteger(resultCodeRaw)
      ? resultCodeRaw
      : typeof resultCodeRaw === 'string' && /^-?\d+$/.test(resultCodeRaw.trim())
        ? Number.parseInt(resultCodeRaw.trim(), 10)
        : null;

  const items = Array.isArray(stk.CallbackMetadata?.Item) ? stk.CallbackMetadata.Item : [];
  const meta = new Map();
  for (const item of items) {
    if (item && typeof item.Name === 'string' && item.Value !== undefined) {
      meta.set(item.Name, item.Value);
    }
  }

  const rawAmount = meta.get('Amount');
  const amount =
    typeof rawAmount === 'number' && Number.isFinite(rawAmount)
      ? Math.round(rawAmount)
      : typeof rawAmount === 'string' && rawAmount.trim() !== '' && Number.isFinite(Number(rawAmount))
        ? Math.round(Number(rawAmount))
        : null;

  const rawReceipt = meta.get('MpesaReceiptNumber');
  const mpesaReceiptNumber =
    typeof rawReceipt === 'string' && rawReceipt.trim() ? rawReceipt.trim().toUpperCase() : null;

  const rawPhone = meta.get('PhoneNumber');
  const phone = rawPhone !== undefined ? normalizeKenyanPhone(String(rawPhone)) : null;

  const rawTxDate = meta.get('TransactionDate');
  const transactionDateRaw = rawTxDate !== undefined ? String(rawTxDate) : null;
  const transactionDate = parseDarajaTransactionDate(transactionDateRaw);

  const checkoutRequestId =
    typeof stk.CheckoutRequestID === 'string' && stk.CheckoutRequestID.trim()
      ? stk.CheckoutRequestID.trim()
      : null;

  const merchantRequestId =
    typeof stk.MerchantRequestID === 'string' && stk.MerchantRequestID.trim()
      ? stk.MerchantRequestID.trim()
      : null;

  const resultDesc =
    typeof stk.ResultDesc === 'string' && stk.ResultDesc.trim() ? stk.ResultDesc.trim() : null;

  return {
    isValidShape: Boolean(checkoutRequestId && resultCode !== null),
    merchantRequestId,
    checkoutRequestId,
    resultCode,
    resultDesc,
    amount,
    mpesaReceiptNumber,
    phone,
    transactionDate,
    transactionDateRaw,
  };
}
