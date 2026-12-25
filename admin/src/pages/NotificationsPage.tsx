import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  Lock,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
} from 'lucide-react';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useAdminLive } from '../lib/live';
import type {
  ApiEnvelope,
  NotificationLanguage,
  NotificationSettings,
  NotificationSettingsOverview,
  SmsDeliveryStatus,
  SmsNotificationLogRow,
} from '../types/api';

function formatDateTime(iso: string | null | undefined) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function statusPillClass(status: SmsDeliveryStatus) {
  if (status === 'SENT') return 'pill-active';
  if (status === 'FAILED') return 'pill-failed';
  return 'pill-pending';
}

export function NotificationsPage() {
  const { isOwner } = useAuth();
  const { pollIntervalMs } = useAdminLive();
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [draft, setDraft] = useState<NotificationSettings | null>(null);
  const [testPhone, setTestPhone] = useState('');
  const [testLang, setTestLang] = useState<NotificationLanguage>('EN');

  const [categoryFilter, setCategoryFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [langFilter, setLangFilter] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  const settingsQuery = useQuery<NotificationSettingsOverview>({
    queryKey: ['admin', 'notifications', 'settings'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<NotificationSettingsOverview>>(
        '/api/admin/notifications/settings',
      );
      return res.data;
    },
    refetchInterval: pollIntervalMs,
  });

  const logsParams = new URLSearchParams({
    page: String(page),
    limit: '25',
  });
  if (categoryFilter) logsParams.set('category', categoryFilter);
  if (statusFilter) logsParams.set('status', statusFilter);
  if (langFilter) logsParams.set('language', langFilter);
  if (search.trim()) logsParams.set('search', search.trim());

  const logsQuery = useQuery<ApiEnvelope<SmsNotificationLogRow[]>>({
    queryKey: ['admin', 'notifications', 'logs', page, categoryFilter, statusFilter, langFilter, search],
    queryFn: () =>
      apiRequest<ApiEnvelope<SmsNotificationLogRow[]>>(
        `/api/admin/notifications/logs?${logsParams.toString()}`,
      ),
    refetchInterval: pollIntervalMs,
  });

  useEffect(() => {
    if (!settingsQuery.data) return;
    setDraft(settingsQuery.data.settings);
    setTestLang(settingsQuery.data.settings.defaultLanguage);
  }, [settingsQuery.data]);

  const isDirty = useMemo(() => {
    if (!settingsQuery.data || !draft) return false;
    const orig = settingsQuery.data.settings;
    return (
      orig.smsEnabled !== draft.smsEnabled ||
      orig.defaultLanguage !== draft.defaultLanguage ||
      orig.receiptsEnabled !== draft.receiptsEnabled ||
      orig.expiryRemindersEnabled !== draft.expiryRemindersEnabled ||
      orig.expiryReminderMinutes !== draft.expiryReminderMinutes ||
      orig.expirySmsEnabled !== draft.expirySmsEnabled ||
      orig.otpEnabled !== draft.otpEnabled ||
      orig.tetherWarningsEnabled !== draft.tetherWarningsEnabled
    );
  }, [settingsQuery.data, draft]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!draft) return null;
      const res = await apiRequest<ApiEnvelope<NotificationSettingsOverview>>(
        '/api/admin/notifications/settings',
        {
          method: 'PUT',
          body: {
            smsEnabled: draft.smsEnabled,
            defaultLanguage: draft.defaultLanguage,
            receiptsEnabled: draft.receiptsEnabled,
            expiryRemindersEnabled: draft.expiryRemindersEnabled,
            expiryReminderMinutes: Number(draft.expiryReminderMinutes),
            expirySmsEnabled: draft.expirySmsEnabled,
            otpEnabled: draft.otpEnabled,
            tetherWarningsEnabled: draft.tetherWarningsEnabled,
          },
        },
      );
      return res.data;
    },
    onSuccess: (updated) => {
      if (updated) {
        setDraft(updated.settings);
      }
      notify({
        title: 'Notification settings saved',
        description: 'SMS toggles and template language updated and audit-logged.',
        variant: 'success',
      });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'notifications'] });
    },
    onError: (err) => {
      notify({
        title: 'Save failed',
        description: err instanceof ApiError ? err.message : 'Unable to save notification settings.',
        variant: 'error',
      });
    },
  });

  const testMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest<
        ApiEnvelope<{ sent: boolean; status: SmsDeliveryStatus; provider: string; error?: string }>
      >('/api/admin/notifications/test', {
        method: 'POST',
        body: {
          phone: testPhone.trim(),
          language: testLang,
        },
      });
      return res.data;
    },
    onSuccess: (res) => {
      notify({
        title: res.sent ? 'Test SMS dispatched' : 'Test SMS failed',
        description: res.sent
          ? `Delivered via ${res.provider} (${testLang}) and logged below.`
          : res.error || `Provider ${res.provider} reported ${res.status}.`,
        variant: res.sent ? 'success' : 'error',
      });
      setTestPhone('');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'notifications'] });
    },
    onError: (err) => {
      notify({
        title: 'Test SMS error',
        description: err instanceof ApiError ? err.message : 'Enter a valid Kenyan phone number.',
        variant: 'error',
      });
    },
  });

  if (settingsQuery.isLoading || !draft) {
    return (
      <div className="page-stack">
        <div className="page-header">
          <div>
            <h1>SMS Notifications</h1>
            <p className="muted">Loading SMS provider posture, switches, and delivery ledger...</p>
          </div>
        </div>
        <div className="card skeleton-card" aria-hidden="true" />
        <div className="card skeleton-chart" aria-hidden="true" />
      </div>
    );
  }

  if (settingsQuery.isError || !settingsQuery.data) {
    return (
      <section className="card empty-state" role="alert">
        <div className="empty-icon-wrap danger">
          <AlertCircle size={24} aria-hidden="true" />
        </div>
        <h2>Unable to load SMS notification settings</h2>
        <p className="muted">
          {settingsQuery.error instanceof ApiError
            ? settingsQuery.error.message
            : 'Could not reach the server.'}
        </p>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void settingsQuery.refetch()}
        >
          Retry
        </button>
      </section>
    );
  }

  const { provider, stats, templates } = settingsQuery.data;
  const logs = logsQuery.data?.data ?? [];
  const logsMeta = logsQuery.data?.meta;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>SMS Notifications</h1>
          <p className="muted">
            Configure Africa&apos;s Talking / SMS delivery switches, English &amp; Swahili templates,
            and inspect delivery statuses. Failures never block WiFi provisioning.
          </p>
        </div>

        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              void settingsQuery.refetch();
              void logsQuery.refetch();
            }}
            disabled={settingsQuery.isFetching || logsQuery.isFetching}
          >
            <RefreshCw
              size={15}
              className={settingsQuery.isFetching || logsQuery.isFetching ? 'spin-icon' : ''}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </button>

          {isOwner && (
            <>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={!isDirty || saveMutation.isPending}
                onClick={() => setDraft(settingsQuery.data.settings)}
              >
                <RotateCcw size={15} aria-hidden="true" />
                <span>Reset</span>
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!isDirty || saveMutation.isPending}
                onClick={() => saveMutation.mutate()}
              >
                <Save size={15} aria-hidden="true" />
                <span>{saveMutation.isPending ? 'Saving...' : 'Save Settings'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {!isOwner && (
        <div className="alert alert-warning" role="status">
          <Lock size={16} aria-hidden="true" />
          <span>
            Read-only settings view. An <strong>OWNER</strong> account is required to change SMS
            switches or default language.
          </span>
        </div>
      )}

      <div className={`alert ${provider.configured ? 'alert-info' : 'alert-warning'}`} role="note">
        <strong>Provider: {provider.provider}</strong>
        {provider.provider === 'log'
          ? ' — Local development sink active (messages are logged and stored below). Set SMS_PROVIDER=africastalking with AFRICASTALKING_USERNAME & AFRICASTALKING_API_KEY in .env for live SMS.'
          : provider.configured
            ? ` — Configured (${provider.sandbox ? 'Sandbox' : 'Live'}${provider.senderId ? ` · Sender ID: ${provider.senderId}` : ''}).`
            : ` — Missing environment variables: ${provider.missing.join(', ')}.`}
      </div>

      <section className="kpi-grid kpi-grid-4">
        <article className="card kpi-card">
          <span className="kpi-label">Sent (24h)</span>
          <strong className="kpi-value accent-green">{stats.sent24h}</strong>
          <small className="muted">Confirmed by SMS provider</small>
        </article>
        <article className="card kpi-card">
          <span className="kpi-label">Failed (24h)</span>
          <strong className={`kpi-value${stats.failed24h > 0 ? ' accent-red' : ''}`}>
            {stats.failed24h}
          </strong>
          <small className="muted">Provisioning never blocked</small>
        </article>
        <article className="card kpi-card">
          <span className="kpi-label">Skipped (24h)</span>
          <strong className="kpi-value">{stats.skipped24h}</strong>
          <small className="muted">Suppressed by switches below</small>
        </article>
        <article className="card kpi-card">
          <span className="kpi-label">Default Language</span>
          <strong className="kpi-value mono">
            {draft.defaultLanguage === 'SW' ? 'Swahili (SW)' : 'English (EN)'}
          </strong>
          <small className="muted">{stats.total} total logged SMS</small>
        </article>
      </section>

      <div className="two-col-grid">
        {/* Settings Panel */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Notification Switches</h2>
              <p className="muted">Turn individual SMS triggers on or off at any time.</p>
            </div>
            {isDirty && <span className="pill pill-pending">Unsaved</span>}
          </div>

          <div className="form-stack">
            <label className="toggle-card" htmlFor="notif-master-sms">
              <div>
                <strong>Enable SMS Notifications (Master Switch)</strong>
                <p>When OFF, all automated customer SMS notifications are skipped.</p>
              </div>
              <input
                id="notif-master-sms"
                type="checkbox"
                className="toggle-input"
                checked={draft.smsEnabled}
                disabled={!isOwner}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, smsEnabled: e.target.checked } : prev))
                }
              />
            </label>

            <div className="pricing-settings-grid">
              <div className="field">
                <label htmlFor="notif-default-lang">Default Template Language</label>
                <select
                  id="notif-default-lang"
                  className="inline-select"
                  value={draft.defaultLanguage}
                  disabled={!isOwner}
                  onChange={(e) =>
                    setDraft((prev) =>
                      prev
                        ? { ...prev, defaultLanguage: e.target.value === 'SW' ? 'SW' : 'EN' }
                        : prev,
                    )
                  }
                >
                  <option value="EN">English (EN)</option>
                  <option value="SW">Kiswahili (SW)</option>
                </select>
              </div>

              <div className="field">
                <label htmlFor="notif-reminder-mins">Expiry Reminder Lead Time (min)</label>
                <input
                  id="notif-reminder-mins"
                  type="number"
                  min={1}
                  max={60}
                  step={1}
                  value={draft.expiryReminderMinutes}
                  disabled={!isOwner || !draft.smsEnabled || !draft.expiryRemindersEnabled}
                  onChange={(e) =>
                    setDraft((prev) =>
                      prev
                        ? {
                            ...prev,
                            expiryReminderMinutes: Math.min(
                              60,
                              Math.max(1, parseInt(e.target.value, 10) || 10),
                            ),
                          }
                        : prev,
                    )
                  }
                />
              </div>
            </div>

            <label className="toggle-card" htmlFor="notif-receipts">
              <div>
                <strong>M-Pesa Payment Receipts</strong>
                <p>Send receipt, package name, and expiry time after payment activates.</p>
              </div>
              <input
                id="notif-receipts"
                type="checkbox"
                className="toggle-input"
                checked={draft.receiptsEnabled}
                disabled={!isOwner || !draft.smsEnabled}
                onChange={(e) =>
                  setDraft((prev) =>
                    prev ? { ...prev, receiptsEnabled: e.target.checked } : prev,
                  )
                }
              />
            </label>

            <label className="toggle-card" htmlFor="notif-expiry">
              <div>
                <strong>Pre-Expiry Reminders ({draft.expiryReminderMinutes} min before)</strong>
                <p>Remind customers automatically before their active session expires.</p>
              </div>
              <input
                id="notif-expiry"
                type="checkbox"
                className="toggle-input"
                checked={draft.expiryRemindersEnabled}
                disabled={!isOwner || !draft.smsEnabled}
                onChange={(e) =>
                  setDraft((prev) =>
                    prev ? { ...prev, expiryRemindersEnabled: e.target.checked } : prev,
                  )
                }
              />
            </label>

            <label className="toggle-card" htmlFor="notif-session-expired">
              <div>
                <strong>Session Ended SMS (Buy-Again Link)</strong>
                <p>Send an SMS with the portal link when a customer&apos;s WiFi time ends.</p>
              </div>
              <input
                id="notif-session-expired"
                type="checkbox"
                className="toggle-input"
                checked={draft.expirySmsEnabled}
                disabled={!isOwner || !draft.smsEnabled}
                onChange={(e) =>
                  setDraft((prev) =>
                    prev ? { ...prev, expirySmsEnabled: e.target.checked } : prev,
                  )
                }
              />
            </label>

            <label className="toggle-card" htmlFor="notif-otp">
              <div>
                <strong>Device-Switch One-Time Codes (OTP)</strong>
                <p>Required for customers switching an active pass to another MAC address.</p>
              </div>
              <input
                id="notif-otp"
                type="checkbox"
                className="toggle-input"
                checked={draft.otpEnabled}
                disabled={!isOwner || !draft.smsEnabled}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, otpEnabled: e.target.checked } : prev))
                }
              />
            </label>

            <label className="toggle-card" htmlFor="notif-tether">
              <div>
                <strong>Hotspot Sharing (Tether) Warnings</strong>
                <p>Alert customers by SMS when hotspot sharing is detected on their device.</p>
              </div>
              <input
                id="notif-tether"
                type="checkbox"
                className="toggle-input"
                checked={draft.tetherWarningsEnabled}
                disabled={!isOwner || !draft.smsEnabled}
                onChange={(e) =>
                  setDraft((prev) =>
                    prev ? { ...prev, tetherWarningsEnabled: e.target.checked } : prev,
                  )
                }
              />
            </label>
          </div>
        </section>

        {/* Test SMS & Template Previews */}
        <div className="page-stack">
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Send Test SMS</h2>
                <p className="muted">
                  Verify your active provider ({provider.provider}) and record a real delivery log.
                </p>
              </div>
            </div>

            <form
              className="form-stack"
              onSubmit={(e) => {
                e.preventDefault();
                if (!testPhone.trim()) return;
                testMutation.mutate();
              }}
            >
              <div className="pricing-settings-grid">
                <div className="field">
                  <label htmlFor="test-sms-phone">Kenyan Phone Number</label>
                  <input
                    id="test-sms-phone"
                    type="tel"
                    placeholder="0712 345 678"
                    value={testPhone}
                    onChange={(e) => setTestPhone(e.target.value)}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="test-sms-lang">Language</label>
                  <select
                    id="test-sms-lang"
                    className="inline-select"
                    value={testLang}
                    onChange={(e) => setTestLang(e.target.value === 'SW' ? 'SW' : 'EN')}
                  >
                    <option value="EN">English (EN)</option>
                    <option value="SW">Kiswahili (SW)</option>
                  </select>
                </div>
              </div>
              <div>
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={testMutation.isPending || !testPhone.trim()}
                >
                  <Send size={14} aria-hidden="true" />
                  <span>{testMutation.isPending ? 'Sending...' : 'Send Test SMS'}</span>
                </button>
              </div>
            </form>
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>English &amp; Swahili Templates</h2>
                <p className="muted">Live message copy used for each notification category.</p>
              </div>
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>English (EN)</th>
                    <th>Swahili (SW)</th>
                  </tr>
                </thead>
                <tbody>
                  {templates.map((tpl) => (
                    <tr key={tpl.category}>
                      <td>
                        <strong>{tpl.label}</strong>
                      </td>
                      <td className="diff-cell">{tpl.en}</td>
                      <td className="diff-cell">{tpl.sw}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>

      {/* Delivery Log Table */}
      <section className="card section-card">
        <div className="card-header">
          <div>
            <h2>Delivery Log ({logsMeta?.total ?? logs.length})</h2>
            <p className="muted">
              Stored delivery status for every SMS attempt (OTP codes are always redacted at rest).
            </p>
          </div>

          <div className="filter-bar">
            <input
              type="search"
              className="inline-input"
              aria-label="Search delivery logs"
              placeholder="Search phone or message..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
            <select
              aria-label="Filter by category"
              className="inline-select"
              value={categoryFilter}
              onChange={(e) => {
                setCategoryFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="">All Types</option>
              <option value="RECEIPT">Receipt</option>
              <option value="VOUCHER_CODE">Voucher Code</option>
              <option value="EXPIRY_REMINDER">Expiry Reminder</option>
              <option value="SESSION_EXPIRED">Session Ended</option>
              <option value="DEVICE_SWITCH_OTP">Device-Switch OTP</option>
              <option value="TETHER_WARNING">Tether Warning</option>
              <option value="TEST">Test SMS</option>
            </select>
            <select
              aria-label="Filter by delivery status"
              className="inline-select"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="">All Statuses</option>
              <option value="SENT">Sent</option>
              <option value="FAILED">Failed</option>
              <option value="SKIPPED">Skipped</option>
            </select>
            <select
              aria-label="Filter by language"
              className="inline-select"
              value={langFilter}
              onChange={(e) => {
                setLangFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="">EN &amp; SW</option>
              <option value="EN">English (EN)</option>
              <option value="SW">Swahili (SW)</option>
            </select>
          </div>
        </div>

        {logsQuery.isLoading ? (
          <div className="card-body">
            <div className="skeleton-card" aria-hidden="true" />
          </div>
        ) : logs.length === 0 ? (
          <div className="empty-state compact">
            <div className="empty-icon-wrap">
              {statusFilter === 'FAILED' ? (
                <CheckCircle2 size={22} className="accent-green" aria-hidden="true" />
              ) : (
                <MessageSquare size={22} aria-hidden="true" />
              )}
            </div>
            <h4>No SMS delivery records match</h4>
            <p className="muted">
              Delivery logs appear automatically when receipts, expiry reminders, OTPs, tether
              warnings, or test messages are triggered.
            </p>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Phone</th>
                    <th>Type / Lang</th>
                    <th>Status</th>
                    <th>Message</th>
                    <th>Provider / Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((row) => (
                    <tr key={row.id}>
                      <td>{formatDateTime(row.createdAt)}</td>
                      <td className="mono">{row.phone}</td>
                      <td>
                        <div>
                          <strong>{row.category.replace(/_/g, ' ')}</strong>
                        </div>
                        <div className="muted mono">{row.language}</div>
                      </td>
                      <td>
                        <span className={`pill ${statusPillClass(row.status)}`}>{row.status}</span>
                        {row.errorMessage && (
                          <div className="muted diff-cell">{row.errorMessage}</div>
                        )}
                      </td>
                      <td className="diff-cell">{row.message}</td>
                      <td>
                        <div className="mono">{row.provider}</div>
                        <div className="muted mono">
                          {row.cost || row.providerStatusText || row.providerMessageId || '—'}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {logsMeta && logsMeta.totalPages > 1 && (
              <div className="pagination-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </button>
                <span className="muted">
                  Page {logsMeta.page} of {logsMeta.totalPages} ({logsMeta.total} total)
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={page >= logsMeta.totalPages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
