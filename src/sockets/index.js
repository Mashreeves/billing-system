import { Server } from 'socket.io';
import { z } from 'zod';
import { config } from '../config/index.js';
import { logger } from '../lib/logger.js';

const uuidSchema = z.string().uuid('transactionId must be a valid UUID');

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

export function initSocketServer(httpServer, { corsOrigins = config.corsOrigins, log = logger } = {}) {
  const io = new Server(httpServer, {
    cors: {
      origin: corsOrigins,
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

    socket.on('transaction:subscribe', handleSubscribe);
    socket.on('subscribe', handleSubscribe);
    socket.on('transaction:unsubscribe', handleUnsubscribe);
    socket.on('unsubscribe', handleUnsubscribe);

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

  return {
    emitPaymentUpdated(transactionId, payload) {
      emitToTransaction(transactionId, 'payment:updated', payload);
    },
    emitSessionProvisioning(transactionId, payload) {
      emitToTransaction(transactionId, 'session:provisioning', payload);
    },
    emitSessionActive(transactionId, payload) {
      emitToTransaction(transactionId, 'session:active', payload);
    },
    emitSessionFailed(transactionId, payload) {
      emitToTransaction(transactionId, 'session:failed', payload);
    },
    emitSessionExpired(transactionId, payload) {
      emitToTransaction(transactionId, 'session:expired', payload);
    },
  };
}

export const realtimeEvents = createRealtimeEmitter();

export async function closeSocketServer() {
  if (!ioInstance) return;
  const io = ioInstance;
  ioInstance = null;
  await new Promise((resolve) => io.close(() => resolve()));
}
