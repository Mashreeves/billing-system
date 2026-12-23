import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from './auth';

export type LiveConnectionState = 'live' | 'reconnecting' | 'polling';

interface AdminLiveContextValue {
  status: LiveConnectionState;
  lastEventAt: string | null;
  pollIntervalMs: number;
}

interface MinimalSocket {
  on: (event: string, fn: (...args: unknown[]) => void) => void;
  off: (event: string, fn?: (...args: unknown[]) => void) => void;
  emit: (event: string, payload?: unknown, ack?: (resp: { ok?: boolean }) => void) => void;
  disconnect: () => void;
}

declare global {
  interface Window {
    io?: (options?: Record<string, unknown>) => MinimalSocket;
  }
}

const AdminLiveContext = createContext<AdminLiveContextValue>({
  status: 'polling',
  lastEventAt: null,
  pollIntervalMs: 15_000,
});

const LIVE_INVALIDATE_KEYS = [
  ['admin', 'overview'],
  ['admin', 'online'],
  ['admin', 'attention'],
  ['admin', 'users'],
  ['admin', 'transactions'],
  ['admin', 'sessions'],
];

export function AdminLiveProvider({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, mustChangePassword } = useAuth();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LiveConnectionState>('polling');
  const [lastEventAt, setLastEventAt] = useState<string | null>(null);
  const lastInvalidatedRef = useRef<number>(0);

  useEffect(() => {
    if (!isAuthenticated || mustChangePassword) {
      setStatus('polling');
      return undefined;
    }

    if (typeof window === 'undefined' || typeof window.io !== 'function') {
      setStatus('polling');
      return undefined;
    }

    let disposed = false;
    setStatus('reconnecting');

    const socket = window.io({
      transports: ['websocket', 'polling'],
      withCredentials: true,
      reconnection: true,
      reconnectionDelay: 2000,
      reconnectionDelayMax: 15000,
    });

    const subscribeAdminRoom = () => {
      socket.emit('admin:subscribe', {}, (ack) => {
        if (disposed) return;
        if (ack && ack.ok) {
          setStatus('live');
        } else {
          setStatus('polling');
        }
      });
    };

    const handleMetricsUpdated = () => {
      if (disposed) return;
      const now = Date.now();
      setLastEventAt(new Date(now).toISOString());
      // Throttle invalidations during burst settlements so the UI stays snappy.
      if (now - lastInvalidatedRef.current < 1500) return;
      lastInvalidatedRef.current = now;
      for (const queryKey of LIVE_INVALIDATE_KEYS) {
        void queryClient.invalidateQueries({ queryKey });
      }
    };

    socket.on('connect', subscribeAdminRoom);
    socket.on('admin:metrics:updated', handleMetricsUpdated);
    socket.on('disconnect', () => {
      if (!disposed) setStatus('reconnecting');
    });
    socket.on('connect_error', () => {
      if (!disposed) setStatus('polling');
    });

    return () => {
      disposed = true;
      socket.emit('admin:unsubscribe');
      socket.disconnect();
    };
  }, [isAuthenticated, mustChangePassword, queryClient]);

  const value = useMemo<AdminLiveContextValue>(
    () => ({
      status,
      lastEventAt,
      pollIntervalMs: status === 'live' ? 30_000 : 12_000,
    }),
    [status, lastEventAt],
  );

  return <AdminLiveContext.Provider value={value}>{children}</AdminLiveContext.Provider>;
}

export function useAdminLive() {
  return useContext(AdminLiveContext);
}
