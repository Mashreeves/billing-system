import type { ReactElement } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from '../components/ToastProvider';
import { ThemeProvider } from '../lib/theme';
import { LoginPage, sanitizeInternalPath } from '../pages/LoginPage';
import { NotificationsPage } from '../pages/NotificationsPage';
import { TetherPage } from '../pages/TetherPage';
import { NeedsAttentionPage } from '../pages/NeedsAttentionPage';
import { RoutersPage } from '../pages/RoutersPage';
import { VouchersPage } from '../pages/VouchersPage';

// Mock useAuth & useAdminLive cleanly for isolated component tests
const mockAuthState = {
  admin: {
    id: 'admin-1',
    email: 'owner@test.local',
    name: 'Test Owner',
    role: 'OWNER',
    effectiveRole: 'OWNER' as 'OWNER' | 'STAFF' | 'VIEWER',
    lastLoginAt: null,
    usingDefaultPassword: false,
    mustChangePassword: false,
  },
  isAuthenticated: true,
  isLoading: false,
  isOwner: true,
  mustChangePassword: false,
  login: vi.fn(),
  logout: vi.fn(),
  refreshProfile: vi.fn(),
  markPasswordChanged: vi.fn(),
};

vi.mock('../lib/auth', () => ({
  useAuth: () => mockAuthState,
}));

vi.mock('../lib/live', () => ({
  useAdminLive: () => ({ status: 'live', pollIntervalMs: 60000 }),
}));

function renderWithProviders(ui: ReactElement, { route = '/' } = {}) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return render(
    <ThemeProvider>
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <MemoryRouter initialEntries={[route]}>{ui}</MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>
    </ThemeProvider>,
  );
}

describe('Admin Component Tests (Stage G)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockAuthState.isAuthenticated = true;
    mockAuthState.isOwner = true;
    mockAuthState.mustChangePassword = false;
    mockAuthState.admin.effectiveRole = 'OWNER';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('LoginPage: sanitizes redirect targets against open redirects and validates empty inputs', async () => {
    expect(sanitizeInternalPath('/transactions')).toBe('/transactions');
    expect(sanitizeInternalPath('//evil.com')).toBe('/');
    expect(sanitizeInternalPath('/\\evil.com')).toBe('/');
    expect(sanitizeInternalPath('/\tevil.com')).toBe('/');
    expect(sanitizeInternalPath('https://evil.com')).toBe('/');
    expect(sanitizeInternalPath('/login')).toBe('/');
    expect(sanitizeInternalPath(undefined)).toBe('/');

    mockAuthState.isAuthenticated = false;
    renderWithProviders(<LoginPage />, { route: '/login' });

    expect(screen.getByLabelText(/Email Address/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Password/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));
    expect(
      await screen.findByText(/Enter both your admin email and password/i),
    ).toBeInTheDocument();
  });

  it('NotificationsPage: renders EN/SW templates and locks settings switches for STAFF accounts', async () => {
    mockAuthState.isOwner = false;
    mockAuthState.admin.effectiveRole = 'STAFF';

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/admin/notifications/settings')) {
        return new Response(
          JSON.stringify({
            data: {
              settings: {
                id: 'default',
                smsEnabled: true,
                defaultLanguage: 'EN',
                receiptsEnabled: true,
                expiryRemindersEnabled: true,
                expiryReminderMinutes: 10,
                otpEnabled: true,
                tetherWarningsEnabled: false,
                updatedByAdminId: null,
                updatedAt: null,
              },
              provider: {
                provider: 'africastalking',
                configured: true,
                sandbox: true,
                senderId: 'WIFINET',
                missing: [],
              },
              stats: { sent24h: 12, failed24h: 1, skipped24h: 0, total: 13 },
              templates: [
                {
                  category: 'RECEIPT',
                  label: 'Payment Receipt',
                  en: 'WiFi Hotspot: Payment of KES 50 received.',
                  sw: 'WiFi Hotspot: Malipo ya KES 50 yamepokelewa.',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          data: [],
          meta: { page: 1, limit: 25, total: 0, totalPages: 0 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    renderWithProviders(<NotificationsPage />);

    expect(await screen.findByText(/Read-only settings view/i)).toBeInTheDocument();
    expect(screen.getByText(/Malipo ya KES 50 yamepokelewa/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Enable SMS Notifications/i)).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Save Settings/i })).not.toBeInTheDocument();
  });

  it('TetherPage: displays Flagged for Review queue and calls Resume API on click', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/admin/tether/flagged')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'sess-flag-1',
                transactionId: 'tx-1',
                macAddress: 'AA:BB:CC:11:22:33',
                ipAddress: '10.5.50.44',
                routerUsername: 'wf_test1',
                status: 'ACTIVE',
                isOnline: false,
                startsAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
                tetherStrikes: 5,
                isSuspendedForTether: true,
                tetherSuspendedAt: new Date().toISOString(),
                tetherSuspendedUntil: null,
                flaggedForReview: true,
                flaggedReason: 'Reached tether strike threshold (5/5)',
                flaggedAt: new Date().toISOString(),
                customer: { id: 'c1', phone: '254712345678' },
                package: { id: 'p1', code: '1HR', name: '1 Hour Express' },
                router: { id: 'r1', name: 'Main MikroTik' },
              },
            ],
            meta: { page: 1, limit: 25, total: 1, totalPages: 1 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/admin/tether/events')) {
        return new Response(
          JSON.stringify({
            data: [],
            meta: {
              page: 1,
              limit: 25,
              total: 0,
              totalPages: 0,
              policy: {
                mode: 'suspend',
                monitorIntervalMs: 15000,
                addressListName: 'tether-suspect',
                ttlValues: [63, 127],
                suspendCooldownSeconds: 45,
                strikesBeforeReview: 5,
                countSuspendedTime: true,
                notifySms: false,
              },
              counts: { flaggedForReview: 1, suspendedNow: 1 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/admin/tether/sessions/sess-flag-1/resume') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({ data: { resumed: true, sessionId: 'sess-flag-1' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    renderWithProviders(<TetherPage />);

    expect(await screen.findByText('254712345678')).toBeInTheDocument();
    expect(screen.getByText(/^5 strikes$/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Resume/i }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/tether/sessions/sess-flag-1/resume',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  it('NeedsAttentionPage: highlights >2m waiting rows and triggers idempotent Connect Now', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/admin/needs-attention') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            data: {
              summary: {
                paidNotConnected: 1,
                overTwoMinutes: 1,
                failedProvisioning: 1,
                offlineRouters: 0,
                stuckPending: 0,
              },
              paidNotConnected: [
                {
                  transactionId: 'tx-urgent-1',
                  sessionId: 'sess-prov-1',
                  sessionStatus: 'PROVISIONING',
                  phone: '254799887766',
                  macAddress: 'AA:BB:CC:99:88:77',
                  amountKes: 50,
                  mpesaReceiptNumber: 'QGR9998887',
                  waitingSeconds: 185,
                  overTwoMinutes: true,
                  provisionAttempts: 2,
                  provisionError: 'MikroTik timeout',
                  attentionNote: null,
                  paidAt: new Date(Date.now() - 185_000).toISOString(),
                  package: { id: 'p1', code: '1DAY', name: '24 Hour Pass' },
                },
              ],
              failedProvisioning: [],
              offlineRouters: [],
              stuckPending: [],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/admin/needs-attention/tx-urgent-1/connect') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            data: { connected: true, alreadyActive: false, queued: false },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    renderWithProviders(<NeedsAttentionPage />);

    expect(await screen.findByText('254799887766')).toBeInTheDocument();
    expect(screen.getByText(/MikroTik timeout/i)).toBeInTheDocument();
    expect(screen.getByText('3m 5s')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Connect Now/i }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/needs-attention/tx-urgent-1/connect',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  it('VouchersPage: lists PAYMENT & ADMIN_BATCH masked codes only and revokes with a mandatory reason', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/admin/packages')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'p1', code: '1HR', name: '1 Hour Express', priceKes: 10 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/admin/vouchers/v-pay-1/revoke') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            data: { id: 'v-pay-1', maskedCode: '••••-••••-4TRH', status: 'REVOKED', sessionRevoked: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/admin/vouchers')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'v-pay-1',
                source: 'PAYMENT',
                batchId: null,
                codePrefix: '••••-••••-4TRH',
                codeLast4: '4TRH',
                maskedCode: '••••-••••-4TRH',
                status: 'ACTIVE',
                issuedAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
                redeemedAt: null,
                redeemedByMac: null,
                boundSessionId: 'sess-1',
                boundMacAddress: 'AA:BB:CC:DD:EE:44',
                boundPhone: '254712345678',
                createdById: null,
                createdAt: new Date().toISOString(),
                package: { id: 'p1', code: '1HR', name: '1 Hour Express', priceKes: 10, durationMinutes: 60 },
                transaction: { id: 'tx-1', mpesaReceiptNumber: 'QGR4TRH99', amountKes: 10, phone: '254712345678' },
              },
              {
                id: 'v-batch-1',
                source: 'ADMIN_BATCH',
                batchId: 'BATCH-20261224-ABC',
                codePrefix: '••••-••••-9QXD',
                codeLast4: '9QXD',
                maskedCode: '••••-••••-9QXD',
                status: 'UNUSED',
                issuedAt: new Date().toISOString(),
                expiresAt: null,
                redeemedAt: null,
                redeemedByMac: null,
                boundMacAddress: null,
                boundPhone: null,
                createdById: 'admin-1',
                createdAt: new Date().toISOString(),
                package: { id: 'p1', code: '1HR', name: '1 Hour Express', priceKes: 10, durationMinutes: 60 },
              },
            ],
            meta: { page: 1, limit: 20, total: 2, totalPages: 1 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    renderWithProviders(<VouchersPage />);

    expect(await screen.findByText('••••-••••-4TRH')).toBeInTheDocument();
    expect(screen.getByText('••••-••••-9QXD')).toBeInTheDocument();
    expect(screen.getByText('AA:BB:CC:DD:EE:44')).toBeInTheDocument();
    expect(screen.getByText('QGR4TRH99')).toBeInTheDocument();
    expect(screen.getByLabelText(/Filter by voucher source/i)).toBeInTheDocument();

    const revokeButtons = screen.getAllByRole('button', { name: /Revoke/i });
    fireEvent.click(revokeButtons[0]);

    const reasonBox = await screen.findByLabelText(/Revocation Reason/i);
    const confirmBtn = screen.getByRole('button', { name: /Confirm Revoke/i });
    expect(confirmBtn).toBeDisabled();

    fireEvent.change(reasonBox, { target: { value: 'Refund processed by operator' } });
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/vouchers/v-pay-1/revoke',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ reason: 'Refund processed by operator' }),
        }),
      );
    });
  });

  it('RoutersPage: supports radius driver, nasIdentifier, siteId, and write-only radiusSecret without displaying secrets', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/admin/routers' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            data: {
              id: 'r-new-1',
              name: 'Westlands RADIUS',
              nasIdentifier: 'site-westlands-01',
              siteId: 'westlands',
              driver: 'radius',
              host: '10.10.0.2',
              port: 3799,
              username: null,
              hasPassword: false,
              hasRadiusSecret: true,
              useTls: false,
              hotspotServer: 'all',
              location: 'Westlands',
              isActive: true,
              status: 'ONLINE',
              identity: 'site-westlands-01',
              latencyMs: 3,
              activeUsersCount: 0,
              profilesCount: 0,
              lastCheckedAt: new Date().toISOString(),
              lastError: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/api/admin/routers') {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'r-rad-1',
                name: 'Kilimani RADIUS NAS',
                nasIdentifier: 'site-kilimani-01',
                siteId: 'kilimani',
                driver: 'radius',
                host: '10.10.0.3',
                port: 3799,
                username: null,
                hasPassword: false,
                hasRadiusSecret: true,
                useTls: false,
                hotspotServer: 'all',
                location: 'Kilimani Plaza',
                isActive: true,
                status: 'ONLINE',
                identity: 'site-kilimani-01',
                latencyMs: 4,
                activeUsersCount: 12,
                profilesCount: 0,
                lastCheckedAt: new Date().toISOString(),
                lastError: null,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    renderWithProviders(<RoutersPage />);

    expect(await screen.findByText('Kilimani RADIUS NAS')).toBeInTheDocument();
    expect(screen.getByText(/NAS: site-kilimani-01/)).toBeInTheDocument();
    expect(screen.getByText(/Site: kilimani/)).toBeInTheDocument();
    expect(screen.getByText(/RADIUS secret encrypted/)).toBeInTheDocument();

    // Edit existing RADIUS router: radiusSecret input must stay blank & masked (write-only)
    fireEvent.click(screen.getByRole('button', { name: /Edit/i }));
    const editSecretInput = (await screen.findByLabelText(/RADIUS Shared Secret/i)) as HTMLInputElement;
    expect(editSecretInput.type).toBe('password');
    expect(editSecretInput.value).toBe('');
    expect(editSecretInput.placeholder).toContain('unchanged');
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));

    // Add new RADIUS router with nasIdentifier, siteId, and write-only radiusSecret
    fireEvent.click(screen.getByRole('button', { name: /Add Router/i }));
    fireEvent.change(await screen.findByLabelText(/Router Name/i), {
      target: { value: 'Westlands RADIUS' },
    });
    fireEvent.change(screen.getByLabelText(/^Driver$/i), { target: { value: 'radius' } });
    fireEvent.change(screen.getByLabelText(/NAS Identifier/i), {
      target: { value: 'site-westlands-01' },
    });
    fireEvent.change(screen.getByLabelText(/Site ID/i), { target: { value: 'westlands' } });
    fireEvent.change(screen.getByLabelText(/Host \/ WireGuard NAS IP/i), {
      target: { value: '10.10.0.2' },
    });
    fireEvent.change(screen.getByLabelText(/RADIUS Shared Secret/i), {
      target: { value: 'StrongRadSecret2027!' },
    });

    const submitButtons = screen.getAllByRole('button', { name: /Add Router/i });
    fireEvent.click(submitButtons[submitButtons.length - 1]);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/routers',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"driver":"radius"'),
        }),
      );
      const postCall = fetchMock.mock.calls.find(
        (c) => c[0] === '/api/admin/routers' && c[1]?.method === 'POST',
      );
      const parsedBody = JSON.parse(String(postCall?.[1]?.body || '{}'));
      expect(parsedBody).toMatchObject({
        name: 'Westlands RADIUS',
        nasIdentifier: 'site-westlands-01',
        siteId: 'westlands',
        driver: 'radius',
        host: '10.10.0.2',
        port: 3799,
        radiusSecret: 'StrongRadSecret2027!',
      });
    });
  });
});
