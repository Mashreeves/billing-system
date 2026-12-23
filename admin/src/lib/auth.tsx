import React, { createContext, useCallback, useContext, useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, apiRequest, setCsrfToken } from './api';
import type { AdminUser, ApiEnvelope, LoginResponseData } from '../types/api';

interface AuthContextValue {
  admin: AdminUser | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  isOwner: boolean;
  mustChangePassword: boolean;
  sessionExpiresAt: string | null;
  login: (email: string, password: string) => Promise<AdminUser>;
  logout: () => Promise<void>;
  refreshSession: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);
const AUTH_QUERY_KEY = ['admin', 'auth', 'me'] as const;

export function AuthProvider({
  children,
  onSessionExpired,
}: {
  children: React.ReactNode;
  onSessionExpired?: () => void;
}) {
  const queryClient = useQueryClient();

  const meQuery = useQuery<AdminUser | null>({
    queryKey: AUTH_QUERY_KEY,
    queryFn: async () => {
      try {
        const res = await apiRequest<ApiEnvelope<AdminUser>>('/api/admin/auth/me', {
          skipUnauthorizedEvent: true,
        });
        if (res.data?.csrfToken) {
          setCsrfToken(res.data.csrfToken);
        }
        return res.data;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setCsrfToken(null);
          return null;
        }
        throw err;
      }
    },
    retry: false,
    staleTime: 60_000,
  });

  const admin = meQuery.data ?? null;

  const clearLocalAuth = useCallback(() => {
    setCsrfToken(null);
    queryClient.setQueryData(AUTH_QUERY_KEY, null);
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'admin' || q.queryKey[1] !== 'auth' });
  }, [queryClient]);

  // Listen for 401 session expiry from any API request
  useEffect(() => {
    const handleUnauthorized = () => {
      const hadSession = Boolean(queryClient.getQueryData(AUTH_QUERY_KEY));
      clearLocalAuth();
      if (hadSession && onSessionExpired) {
        onSessionExpired();
      }
    };
    window.addEventListener('admin:unauthorized', handleUnauthorized);
    return () => window.removeEventListener('admin:unauthorized', handleUnauthorized);
  }, [clearLocalAuth, onSessionExpired, queryClient]);

  // Enforce automatic client-side timeout when JWT session cookie expires
  useEffect(() => {
    const expiresAtIso = admin?.sessionExpiresAt;
    if (!expiresAtIso) return;
    const msRemaining = new Date(expiresAtIso).getTime() - Date.now();
    if (msRemaining <= 0) {
      clearLocalAuth();
      onSessionExpired?.();
      return;
    }
    const timer = window.setTimeout(() => {
      clearLocalAuth();
      onSessionExpired?.();
    }, Math.min(msRemaining + 1000, 2_147_483_000));

    return () => window.clearTimeout(timer);
  }, [admin?.sessionExpiresAt, clearLocalAuth, onSessionExpired]);

  const login = useCallback(
    async (email: string, password: string): Promise<AdminUser> => {
      const res = await apiRequest<ApiEnvelope<LoginResponseData>>('/api/admin/auth/login', {
        method: 'POST',
        body: { email, password },
        skipUnauthorizedEvent: true,
      });

      setCsrfToken(res.data.csrfToken);
      const nextAdmin: AdminUser = {
        ...res.data.admin,
        csrfToken: res.data.csrfToken,
        sessionExpiresAt: res.data.sessionExpiresAt,
      };
      queryClient.setQueryData(AUTH_QUERY_KEY, nextAdmin);
      return nextAdmin;
    },
    [queryClient],
  );

  const logout = useCallback(async () => {
    try {
      await apiRequest('/api/admin/auth/logout', {
        method: 'POST',
        skipUnauthorizedEvent: true,
      });
    } catch {
      // Clear client state even if session already expired
    } finally {
      clearLocalAuth();
    }
  }, [clearLocalAuth]);

  const refreshSession = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
  }, [queryClient]);

  const value = useMemo<AuthContextValue>(
    () => ({
      admin,
      isLoading: meQuery.isLoading,
      isAuthenticated: Boolean(admin),
      isOwner: admin?.effectiveRole === 'OWNER',
      mustChangePassword: Boolean(admin?.mustChangePassword || admin?.usingDefaultPassword),
      sessionExpiresAt: admin?.sessionExpiresAt ?? null,
      login,
      logout,
      refreshSession,
    }),
    [admin, login, logout, meQuery.isLoading, refreshSession],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
