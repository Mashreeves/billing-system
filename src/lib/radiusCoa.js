import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';

/**
 * Native Node.js RFC 2865 / RFC 5176 RADIUS Dynamic Authorization (CoA / PoD) client.
 * Requires ZERO external binaries (no radclient dependency on Windows or Alpine containers).
 *
 * Packet layout (RFC 2865 §3 / RFC 5176 §3.2):
 *   [Code:1][Identifier:1][Length:2][Authenticator:16][Attributes...]
 * Request Authenticator (RFC 5176 §3.2):
 *   MD5(Code || Identifier || Length || 16x0x00 || Attributes || SharedSecret)
 * Response Authenticator verification:
 *   MD5(RespCode || RespId || RespLength || ReqAuthenticator || RespAttributes || SharedSecret)
 */

export const RADIUS_CODES = Object.freeze({
  DISCONNECT_REQUEST: 40,
  DISCONNECT_ACK: 41,
  DISCONNECT_NAK: 42,
  COA_REQUEST: 43,
  COA_ACK: 44,
  COA_NAK: 45,
});

export const RADIUS_ATTRS = Object.freeze({
  USER_NAME: 1,
  NAS_IP_ADDRESS: 4,
  FRAMED_IP_ADDRESS: 8,
  VENDOR_SPECIFIC: 26,
  SESSION_TIMEOUT: 27,
  CALLING_STATION_ID: 31,
  NAS_IDENTIFIER: 32,
  ACCT_SESSION_ID: 44,
  ERROR_CAUSE: 101,
});

export const VENDOR_IDS = Object.freeze({
  WISPR: 14122,
  CHILLISPOT: 14559,
  MIKROTIK: 14988,
});

export const ERROR_CAUSE_NAMES = Object.freeze({
  201: 'Residual Session Context Removed',
  202: 'Invalid EAP Packet',
  401: 'Unsupported Attribute',
  402: 'Missing Attribute',
  403: 'NAS Identification Mismatch',
  404: 'Invalid Request',
  405: 'Unsupported Service',
  406: 'Unsupported Extension',
  501: 'Administratively Prohibited',
  502: 'Request Not Routable',
  503: 'Session Context Not Found',
  504: 'Session Context Not Removable',
  505: 'Other Proxy Processing Error',
  506: 'Resources Unavailable',
  507: 'Request Initiated',
});

function encodeStringAttr(type, str) {
  const valueBuf = Buffer.from(String(str), 'utf8').subarray(0, 253);
  const out = Buffer.alloc(2 + valueBuf.length);
  out[0] = type;
  out[1] = out.length;
  valueBuf.copy(out, 2);
  return out;
}

function encodeUint32Attr(type, num) {
  const out = Buffer.alloc(6);
  out[0] = type;
  out[1] = 6;
  out.writeUInt32BE(Math.max(0, Math.floor(Number(num) || 0)) >>> 0, 2);
  return out;
}

function encodeIpv4Attr(type, ipv4) {
  if (!ipv4 || net.isIPv4(String(ipv4).trim()) === false) return null;
  const parts = String(ipv4)
    .trim()
    .split('.')
    .map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return null;
  return Buffer.from([type, 6, parts[0], parts[1], parts[2], parts[3]]);
}

function encodeVsaString(vendorId, vendorType, str) {
  const valBuf = Buffer.from(String(str), 'utf8').subarray(0, 245);
  const subLen = 2 + valBuf.length;
  const totalLen = 2 + 4 + subLen;
  const out = Buffer.alloc(totalLen);
  out[0] = RADIUS_ATTRS.VENDOR_SPECIFIC;
  out[1] = totalLen;
  out.writeUInt32BE(vendorId >>> 0, 2);
  out[6] = vendorType;
  out[7] = subLen;
  valBuf.copy(out, 8);
  return out;
}

function encodeVsaUint32(vendorId, vendorType, num) {
  const out = Buffer.alloc(12);
  out[0] = RADIUS_ATTRS.VENDOR_SPECIFIC;
  out[1] = 12;
  out.writeUInt32BE(vendorId >>> 0, 2);
  out[6] = vendorType;
  out[7] = 6;
  out.writeUInt32BE(Math.max(0, Math.floor(Number(num) || 0)) >>> 0, 8);
  return out;
}

function buildAttributesBuffer({
  username,
  acctSessionId,
  callingStationId,
  framedIpAddress,
  nasIpAddress,
  nasIdentifier,
  sessionTimeout,
  mikrotikRateLimit,
  wisprBandwidthMaxUp,
  wisprBandwidthMaxDown,
} = {}) {
  const chunks = [];
  if (username) chunks.push(encodeStringAttr(RADIUS_ATTRS.USER_NAME, username));
  if (acctSessionId) chunks.push(encodeStringAttr(RADIUS_ATTRS.ACCT_SESSION_ID, acctSessionId));
  if (callingStationId) chunks.push(encodeStringAttr(RADIUS_ATTRS.CALLING_STATION_ID, callingStationId));
  if (framedIpAddress) {
    const ipBuf = encodeIpv4Attr(RADIUS_ATTRS.FRAMED_IP_ADDRESS, framedIpAddress);
    if (ipBuf) chunks.push(ipBuf);
  }
  if (nasIpAddress) {
    const nasBuf = encodeIpv4Attr(RADIUS_ATTRS.NAS_IP_ADDRESS, nasIpAddress);
    if (nasBuf) chunks.push(nasBuf);
  }
  if (nasIdentifier) chunks.push(encodeStringAttr(RADIUS_ATTRS.NAS_IDENTIFIER, nasIdentifier));
  if (sessionTimeout !== undefined && sessionTimeout !== null && Number.isFinite(Number(sessionTimeout))) {
    chunks.push(encodeUint32Attr(RADIUS_ATTRS.SESSION_TIMEOUT, sessionTimeout));
  }
  if (mikrotikRateLimit) {
    chunks.push(encodeVsaString(VENDOR_IDS.MIKROTIK, 8, mikrotikRateLimit));
  }
  if (wisprBandwidthMaxUp) {
    chunks.push(encodeVsaUint32(VENDOR_IDS.WISPR, 7, wisprBandwidthMaxUp));
  }
  if (wisprBandwidthMaxDown) {
    chunks.push(encodeVsaUint32(VENDOR_IDS.WISPR, 8, wisprBandwidthMaxDown));
  }
  return Buffer.concat(chunks);
}

/**
 * Encode a signed RFC 5176 Disconnect-Request (40) or CoA-Request (43) UDP datagram.
 */
export function encodeRadiusPacket({ code, identifier, secret, attributes = {} }) {
  if (!secret || typeof secret !== 'string') {
    throw new Error('RADIUS shared secret is required to sign RFC 5176 packets');
  }
  const id = Number.isInteger(identifier) ? identifier & 0xff : crypto.randomInt(0, 256);
  const attrsBuf = Buffer.isBuffer(attributes) ? attributes : buildAttributesBuffer(attributes);
  const totalLen = 20 + attrsBuf.length;

  const header = Buffer.alloc(20);
  header[0] = code;
  header[1] = id;
  header.writeUInt16BE(totalLen, 2);
  // Request Authenticator bytes [4..19] are zero-filled before MD5 hashing per RFC 5176 §3.2.
  const secretBuf = Buffer.from(secret, 'utf8');
  const authenticator = crypto
    .createHash('md5')
    .update(header)
    .update(attrsBuf)
    .update(secretBuf)
    .digest();
  authenticator.copy(header, 4);

  return {
    identifier: id,
    authenticator,
    buffer: Buffer.concat([header, attrsBuf]),
  };
}

/**
 * Decode and cryptographically verify an incoming RFC 5176 ACK/NAK datagram.
 */
export function decodeRadiusPacket(buf, { expectedIdentifier, requestAuthenticator, secret } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 20) {
    return { valid: false, reason: 'packet_too_short' };
  }
  const code = buf[0];
  const identifier = buf[1];
  const declaredLength = buf.readUInt16BE(2);
  if (declaredLength < 20 || declaredLength > buf.length) {
    return { valid: false, reason: 'invalid_length' };
  }
  if (expectedIdentifier !== undefined && identifier !== expectedIdentifier) {
    return { valid: false, reason: 'identifier_mismatch' };
  }

  const respAuth = buf.subarray(4, 20);
  const attrsBuf = buf.subarray(20, declaredLength);

  if (requestAuthenticator && secret) {
    const checkHeader = Buffer.alloc(20);
    checkHeader[0] = code;
    checkHeader[1] = identifier;
    checkHeader.writeUInt16BE(declaredLength, 2);
    requestAuthenticator.copy(checkHeader, 4);
    const expectedAuth = crypto
      .createHash('md5')
      .update(checkHeader)
      .update(attrsBuf)
      .update(Buffer.from(secret, 'utf8'))
      .digest();
    if (!crypto.timingSafeEqual(respAuth, expectedAuth)) {
      return { valid: false, reason: 'invalid_authenticator' };
    }
  }

  let errorCause = null;
  let offset = 0;
  while (offset + 2 <= attrsBuf.length) {
    const attrType = attrsBuf[offset];
    const attrLen = attrsBuf[offset + 1];
    if (attrLen < 2 || offset + attrLen > attrsBuf.length) break;
    if (attrType === RADIUS_ATTRS.ERROR_CAUSE && attrLen === 6) {
      errorCause = attrsBuf.readUInt32BE(offset + 2);
    }
    offset += attrLen;
  }

  return {
    valid: true,
    code,
    identifier,
    errorCause,
    errorCauseName: errorCause ? ERROR_CAUSE_NAMES[errorCause] || `Error-Cause ${errorCause}` : null,
  };
}

/**
 * Send a signed RFC 5176 UDP packet (Disconnect-Request or CoA-Request) with bounded retries.
 */
async function sendRfc5176Packet({
  code,
  host,
  port = 3799,
  secret,
  attributes = {},
  timeoutMs = 4000,
  retries = 2,
}) {
  if (!host || !secret) {
    return {
      sent: false,
      acked: false,
      skipped: true,
      reason: !host ? 'missing_nas_host' : 'missing_radius_secret',
    };
  }

  const maxAttempts = Math.max(1, Math.min(5, Number(retries) + 1));
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const packet = encodeRadiusPacket({ code, secret, attributes });

    try {
      const reply = await new Promise((resolve, reject) => {
        const family = net.isIPv6(host) ? 'udp6' : 'udp4';
        const sock = dgram.createSocket(family);
        let settled = false;

        const done = (err, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            sock.close();
          } catch {
            // ignore close error
          }
          if (err) reject(err);
          else resolve(val);
        };

        const timer = setTimeout(() => {
          const err = new Error(`RADIUS RFC 5176 timed out after ${timeoutMs}ms (${host}:${port})`);
          err.code = 'ETIMEDOUT';
          done(err);
        }, Math.max(200, Number(timeoutMs) || 4000));
        timer.unref?.();

        sock.on('error', (err) => done(err));
        sock.on('message', (msg) => {
          const decoded = decodeRadiusPacket(msg, {
            expectedIdentifier: packet.identifier,
            requestAuthenticator: packet.authenticator,
            secret,
          });
          if (!decoded.valid) {
            return; // ignore stray/unauthenticated UDP packets until timeout
          }
          done(null, decoded);
        });

        sock.send(packet.buffer, 0, packet.buffer.length, Number(port) || 3799, host, (err) => {
          if (err) done(err);
        });
      });

      const isAck =
        (code === RADIUS_CODES.DISCONNECT_REQUEST && reply.code === RADIUS_CODES.DISCONNECT_ACK) ||
        (code === RADIUS_CODES.COA_REQUEST && reply.code === RADIUS_CODES.COA_ACK);

      return {
        sent: true,
        acked: isAck,
        code: reply.code,
        attempt,
        errorCause: reply.errorCause,
        errorCauseName: reply.errorCauseName,
      };
    } catch (error) {
      lastError = error;
    }
  }

  return {
    sent: true,
    acked: false,
    error: lastError?.message || 'RADIUS CoA/PoD request timed out',
    code: lastError?.code || 'ETIMEDOUT',
  };
}

export async function sendDisconnectRequest({
  host,
  port = 3799,
  secret,
  username,
  acctSessionId,
  callingStationId,
  framedIpAddress,
  nasIpAddress,
  nasIdentifier,
  timeoutMs = 4000,
  retries = 2,
}) {
  return sendRfc5176Packet({
    code: RADIUS_CODES.DISCONNECT_REQUEST,
    host,
    port,
    secret,
    timeoutMs,
    retries,
    attributes: {
      username,
      acctSessionId,
      callingStationId,
      framedIpAddress,
      nasIpAddress,
      nasIdentifier,
    },
  });
}

export async function sendCoaRequest({
  host,
  port = 3799,
  secret,
  username,
  acctSessionId,
  callingStationId,
  framedIpAddress,
  nasIpAddress,
  nasIdentifier,
  sessionTimeout,
  mikrotikRateLimit,
  wisprBandwidthMaxUp,
  wisprBandwidthMaxDown,
  timeoutMs = 4000,
  retries = 2,
}) {
  return sendRfc5176Packet({
    code: RADIUS_CODES.COA_REQUEST,
    host,
    port,
    secret,
    timeoutMs,
    retries,
    attributes: {
      username,
      acctSessionId,
      callingStationId,
      framedIpAddress,
      nasIpAddress,
      nasIdentifier,
      sessionTimeout,
      mikrotikRateLimit,
      wisprBandwidthMaxUp,
      wisprBandwidthMaxDown,
    },
  });
}
