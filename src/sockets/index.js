import { Server } from 'socket.io';
import { z } from 'zod';
import { config } from '../config/index.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import {
  ADMIN_SESSION_COOKIE,
  normalizeEffectiveRole,
  parseCookies,
  verifyAdminToken,
} from '../middleware/auth.js';

const uuidSchema = z.string().uuid('transactionId must be a valid UUID');

export const ADMIN_LIVE_ROOM = 'admin:live';

let ioInstance = null;

// Room is named directly after the transactionId so clients can join and receive live updates.
export function transactionRoom(transactionId) {
  return transactionId;
}

function extractTransactionId(payload) {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object') return payload.transactionId;
  return undefined;
}

function extractSocketAdminToken(socket, payload) {
  if (payload && typeof payload === 'object' && typeof payload.token === 'string' && payload.token.trim()) {
    return payload.token.trim();
  }
  const authToken = socket.handshake?.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken.trim();
  }
  const authHeader = socket.handshake?.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookies = parseCookies(socket.handshake?.headers?.cookie);
  if (cookies[ADMIN_SESSION_COOKIE]) {
    return cookies[ADMIN_SESSION_COOKIE];
  }
  return '';
}

export function initSocketServer(
  httpServer,
  {
    corsOrigins = config.corsOrigins,
    prismaClient = prisma,
    authConfig = config.auth,
    log = logger,
  } = {},
) {
  const io = new Server(httpServer, {
    cors: {
      origin: corsOrigins,
      credentials: true,
      methods: ['GET', 'POST'],
    },
    // Captive portals on mobile networks often fall back to polling during WiFi captive-auth handoffs.
    transports: ['websocket', 'polling'],
  });

  io.on('connection', (socket) => {
    log.debug({ socketId: socket.id }, 'Socket.IO client connected');

    function handleSubscribe(payload, ack) {
      const parsed = uuidSchema.safeParse(extractTransactionId(payload));
      if (!parsed.success) {
        if (typeof ack === 'function') {
          ack({ ok: false, error: 'Invalid transactionId' });
        }
        return;
      }

      const room = transactionRoom(parsed.data);
      socket.join(room);
      log.debug({ socketId: socket.id, room }, 'Socket subscribed to transaction room');

      if (typeof ack === 'function') {
        ack({ ok: true, room });
      }
    }

    function handleUnsubscribe(payload, ack) {
      const parsed = uuidSchema.safeParse(extractTransactionId(payload));
      if (!parsed.success) {
        if (typeof ack === 'function') {
          ack({ ok: false, error: 'Invalid transactionId' });
        }
        return;
      }

      const room = transactionRoom(parsed.data);
      socket.leave(room);

      if (typeof ack === 'function') {
        ack({ ok: true, room });
      }
    }

    async function handleAdminSubscribe(payload, ack) {
      const cb = typeof payload === 'function' ? payload : ack;
      const body = typeof payload === 'object' ? payload : null;
      const token = extractSocketAdminToken(socket, body);

      if (!token) {
        if (typeof cb === 'function') cb({ ok: false, error: 'Authentication required' });
        return;
      }

      try {
        const claims = verifyAdminToken(token, authConfig);
        if (!claims?.sub) {
          if (typeof cb === 'function') cb({ ok: false, error: 'Invalid token' });
          return;
        }
        const admin = await prismaClient.adminUser.findUnique({
          where: { id: claims.sub },
          select: { id: true, email: true, role: true, isActive: true },
        });
        if (!admin || !admin.isActive) {
          if (typeof cb === 'function') cb({ ok: false, error: 'Admin account inactive' });
          return;
        }

        socket.join(ADMIN_LIVE_ROOM);
        log.debug({ socketId: socket.id, adminId: admin.id }, 'Admin socket joined live dashboard room');
        if (typeof cb === 'function') {
          cb({
            ok: true,
            room: ADMIN_LIVE_ROOM,
            role: normalizeEffectiveRole(admin.role),
          });
        }
      } catch {
        if (typeof cb === 'function') cb({ ok: false, error: 'Invalid or expired admin session' });
      }
    }

    function handleAdminUnsubscribe(ack) {
      socket.leave(ADMIN_LIVE_ROOM);
      if (typeof ack === 'function') ack({ ok: true, room: ADMIN_LIVE_ROOM });
    }

    socket.on('transaction:subscribe', handleSubscribe);
    socket.on('subscribe', handleSubscribe);
    socket.on('transaction:unsubscribe', handleUnsubscribe);
    socket.on('unsubscribe', handleUnsubscribe);
    socket.on('admin:subscribe', handleAdminSubscribe);
    socket.on('admin:unsubscribe', handleAdminUnsubscribe);

    socket.on('disconnect', (reason) => {
      log.debug({ socketId: socket.id, reason }, 'Socket.IO client disconnected');
    });
  });

  ioInstance = io;
  return io;
}

export function createRealtimeEmitter(getIo = () => ioInstance) {
  function emitToTransaction(transactionId, event, data) {
    const io = typeof getIo === 'function' ? getIo() : getIo;
    if (!io || !transactionId) return;
    io.to(transactionRoom(transactionId)).emit(event, data);
  }

  function emitAdminUpdate(payload = {}) {
    const io = typeof getIo === 'function' ? getIo() : getIo;
    if (!io) return;
    io.to(ADMIN_LIVE_ROOM).emit('admin:metrics:updated', {
      at: new Date().toISOString(),
      ...payload,
    });
  }

  return {
    emitPaymentUpdated(transactionId, payload) {
      emitToTransaction(transactionId, 'payment:updated', payload);
      emitAdminUpdate({ reason: 'payment-updated', transactionId, status: payload?.status });
    },
    emitSessionProvisioning(transactionId, payload) {
      emitToTransaction(transactionId, 'session:provisioning', payload);
      emitAdminUpdate({ reason: 'session-provisioning', transactionId });
    },
    emitSessionActive(transactionId, payload) {
      emitToTransaction(transactionId, 'session:active', payload);
      emitAdminUpdate({ reason: 'session-active', transactionId, sessionId: payload?.sessionId });
    },
    emitSessionFailed(transactionId, payload) {
      emitToTransaction(transactionId, 'session:failed', payload);
      emitAdminUpdate({ reason: 'session-failed', transactionId });
    },
    emitSessionExpired(transactionId, payload) {
      emitToTransaction(transactionId, 'session:expired', payload);
      emitAdminUpdate({ reason: 'session-expired', transactionId, sessionId: payload?.sessionId });
    },
    emitSessionTether(transactionId, payload) {
      emitToTransaction(transactionId, 'session:tether', payload);
      emitAdminUpdate({
        reason: 'session-tether',
        transactionId,
        sessionId: payload?.sessionId,
        action: payload?.action,
      });
    },
    emitAdminUpdate,
  };
}

export const realtimeEvents = createRealtimeEmitter();

export async function closeSocketServer() {
  if (!ioInstance) return;
  const io = ioInstance;
  ioInstance = null;
  await new Promise((resolve) => io.close(() => resolve()));
}
