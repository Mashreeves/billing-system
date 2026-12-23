import React, { Suspense, lazy, useCallback } from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AppShell } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ToastProvider, useToast } from './components/ToastProvider';
import { AuthProvider, useAuth } from './lib/auth';
import { AdminLiveProvider } from './lib/live';
import { ThemeProvider } from './lib/theme';
import { ChangePasswordPage } from './pages/ChangePasswordPage';
import { LoginPage } from './pages/LoginPage';
import { NotFoundPage } from './pages/NotFoundPage';

// Route-level code splitting for fast initial dashboard load
const OverviewPage = lazy(() =>
  import('./pages/OverviewPage').then((m) => ({ default: m.OverviewPage })),
);
const UsersPage = lazy(() => import('./pages/UsersPage').then((m) => ({ default: m.UsersPage })));
const OnlineNowPage = lazy(() =>
  import('./pages/OnlineNowPage').then((m) => ({ default: m.OnlineNowPage })),
);
const NeedsAttentionPage = lazy(() =>
  import('./pages/NeedsAttentionPage').then((m) => ({ default: m.NeedsAttentionPage })),
);
const TetherPage = lazy(() =>
  import('./pages/TetherPage').then((m) => ({ default: m.TetherPage })),
);
const TransactionsPage = lazy(() =>
  import('./pages/TransactionsPage').then((m) => ({ default: m.TransactionsPage })),
);
const SessionsPage = lazy(() =>
  import('./pages/SessionsPage').then((m) => ({ default: m.SessionsPage })),
);
const PackagesPage = lazy(() =>
  import('./pages/PackagesPage').then((m) => ({ default: m.PackagesPage })),
);
const PricingPage = lazy(() =>
  import('./pages/PricingPage').then((m) => ({ default: m.PricingPage })),
);
const VouchersPage = lazy(() =>
  import('./pages/VouchersPage').then((m) => ({ default: m.VouchersPage })),
);
const RoutersPage = lazy(() =>
  import('./pages/RoutersPage').then((m) => ({ default: m.RoutersPage })),
);
const NotificationsPage = lazy(() =>
  import('./pages/NotificationsPage').then((m) => ({ default: m.NotificationsPage })),
);
const ReportsPage = lazy(() =>
  import('./pages/ReportsPage').then((m) => ({ default: m.ReportsPage })),
);
const AuditLogPage = lazy(() =>
  import('./pages/AuditLogPage').then((m) => ({ default: m.AuditLogPage })),
);
const StaffPage = lazy(() => import('./pages/StaffPage').then((m) => ({ default: m.StaffPage })));
const SecurityPage = lazy(() =>
  import('./pages/SecurityPage').then((m) => ({ default: m.SecurityPage })),
);
const SystemPage = lazy(() =>
  import('./pages/SystemPage').then((m) => ({ default: m.SystemPage })),
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

function PageLoader() {
  return (
    <div className="page-stack" role="status" aria-live="polite">
      <div className="card skeleton-card" />
      <div className="card skeleton-chart" />
    </div>
  );
}

function ProtectedRoutes() {
  const { isAuthenticated, isLoading, mustChangePassword } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return (
      <main className="center-shell">
        <div className="loading-pill" role="status" aria-live="polite">
          Checking admin session...
        </div>
      </main>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" state={{ from: location.pathname }} replace />;
  }

  if (mustChangePassword) {
    return <Navigate to="/change-password" replace />;
  }

  return <Outlet />;
}

function OwnerOnlyRoute({ children }: { children: React.ReactNode }) {
  const { isOwner } = useAuth();
  if (!isOwner) {
    return <Navigate to="/" replace />;
  }
  return <>{children}</>;
}

function AuthRoutesWithToast() {
  const { notify } = useToast();

  const handleSessionExpired = useCallback(() => {
    notify({
      title: 'Session expired',
      description: 'Please sign in again to continue.',
      variant: 'error',
    });
  }, [notify]);

  return (
    <AuthProvider onSessionExpired={handleSessionExpired}>
      <AdminLiveProvider>
        <Suspense fallback={<PageLoader />}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/change-password" element={<ChangePasswordPage />} />
            <Route element={<ProtectedRoutes />}>
              <Route element={<AppShell />}>
                <Route index element={<OverviewPage />} />
                <Route path="online" element={<OnlineNowPage />} />
                <Route path="attention" element={<NeedsAttentionPage />} />
                <Route path="tether" element={<TetherPage />} />
                <Route path="users" element={<UsersPage />} />
                <Route path="transactions" element={<TransactionsPage />} />
                <Route path="sessions" element={<SessionsPage />} />
                <Route path="packages" element={<PackagesPage />} />
                <Route path="pricing" element={<PricingPage />} />
                <Route path="vouchers" element={<VouchersPage />} />
                <Route path="routers" element={<RoutersPage />} />
                <Route path="notifications" element={<NotificationsPage />} />
                <Route path="reports" element={<ReportsPage />} />
                <Route path="security" element={<SecurityPage />} />
                <Route
                  path="audit"
                  element={
                    <OwnerOnlyRoute>
                      <AuditLogPage />
                    </OwnerOnlyRoute>
                  }
                />
                <Route
                  path="staff"
                  element={
                    <OwnerOnlyRoute>
                      <StaffPage />
                    </OwnerOnlyRoute>
                  }
                />
                <Route
                  path="system"
                  element={
                    <OwnerOnlyRoute>
                      <SystemPage />
                    </OwnerOnlyRoute>
                  }
                />
                <Route path="*" element={<NotFoundPage />} />
              </Route>
            </Route>
          </Routes>
        </Suspense>
      </AdminLiveProvider>
    </AuthProvider>
  );
}

export function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <BrowserRouter basename="/admin">
              <AuthRoutesWithToast />
            </BrowserRouter>
          </ToastProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;
