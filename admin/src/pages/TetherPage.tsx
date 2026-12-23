import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import { useAdminLive } from '../lib/live';
import type {
  ApiEnvelope,
  FlaggedSessionRow,
  PaginationMeta,
  TetherAction,
  TetherEventRow,
  TetherPolicySummary,
} from '../types/api';

type TetherTab = 'flagged' | 'events';

interface TetherEventsResponse {
  data: TetherEventRow[];
  meta: PaginationMeta & {
    policy?: TetherPolicySummary;
    counts?: {
      flaggedForReview: number;
      suspendedNow: number;
    };
  };
}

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

function actionPillClass(action: TetherAction) {
  if (action === 'RESTORED' || action === 'FLAG_CLEARED') return 'pill-active';
  if (action === 'BLOCKED' || action === 'FLAGGED_REVIEW') return 'pill-failed';
  return 'pill-pending';
}

export function TetherPage() {
  const { pollIntervalMs } = useAdminLive();
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<TetherTab>('flagged');
  const [search, setSearch] = useState('');
  const [actionFilter, setActionFilter] = useState<string>('');
  const [flaggedPage, setFlaggedPage] = useState(1);
  const [eventsPage, setEventsPage] = useState(1);

  const flaggedParams = new URLSearchParams({
    page: String(flaggedPage),
    limit: '25',
  });
  if (search.trim()) flaggedParams.set('search', search.trim());

  const eventsParams = new URLSearchParams({
    page: String(eventsPage),
    limit: '25',
  });
  if (search.trim()) eventsParams.set('search', search.trim());
  if (actionFilter) eventsParams.set('action', actionFilter);

  const flaggedQuery = useQuery<ApiEnvelope<FlaggedSessionRow[]>>({
    queryKey: ['admin', 'tether', 'flagged', flaggedPage, search],
    queryFn: () =>
      apiRequest<ApiEnvelope<FlaggedSessionRow[]>>(
        `/api/admin/tether/flagged?${flaggedParams.toString()}`,
      ),
    refetchInterval: pollIntervalMs,
  });

  const eventsQuery = useQuery<TetherEventsResponse>({
    queryKey: ['admin', 'tether', 'events', eventsPage, search, actionFilter],
    queryFn: () =>
      apiRequest<TetherEventsResponse>(`/api/admin/tether/events?${eventsParams.toString()}`),
    refetchInterval: pollIntervalMs,
  });

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'tether'] });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'attention'] });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'sessions'] });
  };

  const clearFlagMutation = useMutation({
    mutationFn: (sessionId: string) =>
      apiRequest(`/api/admin/tether/sessions/${sessionId}/clear-flag`, {
        method: 'POST',
        body: { note: 'Reviewed and cleared by operator' },
      }),
    onSuccess: () => {
      notify({
        title: 'Review flag cleared',
        description: 'Session removed from review queue and audit-logged.',
        variant: 'success',
      });
      invalidateAll();
    },
    onError: (err) => {
      notify({
        title: 'Clear flag failed',
        description: err instanceof ApiError ? err.message : 'Unable to clear review flag.',
        variant: 'error',
      });
    },
  });

  const resumeMutation = useMutation({
    mutationFn: (sessionId: string) =>
      apiRequest(`/api/admin/tether/sessions/${sessionId}/resume`, {
        method: 'POST',
        body: { note: 'Manually resumed from Tether & Reviews console' },
      }),
    onSuccess: () => {
      notify({
        title: 'Session resumed',
        description: 'Hotspot user re-enabled on router and audit-logged.',
        variant: 'success',
      });
      invalidateAll();
    },
    onError: (err) => {
      notify({
        title: 'Resume failed',
        description: err instanceof ApiError ? err.message : 'Unable to resume session.',
        variant: 'error',
      });
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (sessionId: string) =>
      apiRequest(`/api/admin/sessions/${sessionId}/revoke`, {
        method: 'POST',
        body: { reason: 'Revoked after hotspot-sharing review' },
      }),
    onSuccess: () => {
      notify({
        title: 'Session revoked',
        description: 'Device disconnected from router and audit-logged.',
        variant: 'info',
      });
      invalidateAll();
    },
    onError: (err) => {
      notify({
        title: 'Revoke failed',
        description: err instanceof ApiError ? err.message : 'Unable to revoke session.',
        variant: 'error',
      });
    },
  });

  const policy = eventsQuery.data?.meta?.policy;
  const counts = eventsQuery.data?.meta?.counts;
  const flaggedRows = flaggedQuery.data?.data ?? [];
  const flaggedMeta = flaggedQuery.data?.meta;
  const eventRows = eventsQuery.data?.data ?? [];
  const eventsMeta = eventsQuery.data?.meta;

  const isBusy =
    clearFlagMutation.isPending || resumeMutation.isPending || revokeMutation.isPending;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Tether &amp; Reviews</h1>
          <p className="muted">
            Best-effort TTL hotspot-sharing detection, auto suspend/restore history, and sessions flagged for admin review
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            void flaggedQuery.refetch();
            void eventsQuery.refetch();
          }}
          disabled={flaggedQuery.isFetching || eventsQuery.isFetching}
        >
          <RefreshCw
            size={15}
            className={flaggedQuery.isFetching || eventsQuery.isFetching ? 'spin-icon' : ''}
            aria-hidden="true"
          />
          <span>Refresh</span>
        </button>
      </div>

      <div className="alert alert-info" role="note">
        TTL-based tethering detection is best-effort and depends on RouterOS mangle rules (see{' '}
        <span className="mono">docs/mikrotik-setup.md</span>). Sessions hitting the strike threshold
        are flagged here for review rather than terminated automatically.
      </div>

      <section className="kpi-grid kpi-grid-4">
        <article className="card kpi-card">
          <span className="kpi-label">Active Policy</span>
          <strong className="kpi-value mono">{(policy?.mode || 'suspend').toUpperCase()}</strong>
          <small className="muted">
            TTL {policy?.ttlValues?.join(', ') || '63, 127'} · list{' '}
            <span className="mono">{policy?.addressListName || 'tether-suspect'}</span>
          </small>
        </article>
        <article className="card kpi-card">
          <span className="kpi-label">Flagged for Review</span>
          <strong
            className={`kpi-value${(counts?.flaggedForReview ?? 0) > 0 ? ' accent-red' : ' accent-green'}`}
          >
            {counts?.flaggedForReview ?? flaggedMeta?.total ?? 0}
          </strong>
          <small className="muted">
            Threshold: {policy?.strikesBeforeReview ?? 5} strikes
          </small>
        </article>
        <article className="card kpi-card">
          <span className="kpi-label">Suspended Right Now</span>
          <strong
            className={`kpi-value${(counts?.suspendedNow ?? 0) > 0 ? ' accent-amber' : ''}`}
          >
            {counts?.suspendedNow ?? 0}
          </strong>
          <small className="muted">
            Cooldown: {policy?.suspendCooldownSeconds ?? 45}s (
            {policy?.countSuspendedTime === false ? 'clock paused' : 'clock runs'})
          </small>
        </article>
        <article className="card kpi-card">
          <span className="kpi-label">Logged Events</span>
          <strong className="kpi-value">{eventsMeta?.total ?? 0}</strong>
          <small className="muted">
            Poll every {Math.round((policy?.monitorIntervalMs ?? 15000) / 1000)}s
          </small>
        </article>
      </section>

      <section className="card section-card">
        <div className="card-header">
          <div className="segmented" role="tablist" aria-label="Tether views">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'flagged'}
              className={`seg-btn${tab === 'flagged' ? ' active' : ''}`}
              onClick={() => setTab('flagged')}
            >
              Flagged for Review ({flaggedMeta?.total ?? flaggedRows.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'events'}
              className={`seg-btn${tab === 'events' ? ' active' : ''}`}
              onClick={() => setTab('events')}
            >
              Tether Events ({eventsMeta?.total ?? eventRows.length})
            </button>
          </div>

          <div className="filter-bar">
            <input
              type="search"
              className="inline-input"
              aria-label="Search by phone, MAC, or IP"
              placeholder="Search phone, MAC, IP..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setFlaggedPage(1);
                setEventsPage(1);
              }}
            />

            {tab === 'events' && (
              <select
                aria-label="Filter by tether action"
                className="inline-select"
                value={actionFilter}
                onChange={(e) => {
                  setActionFilter(e.target.value);
                  setEventsPage(1);
                }}
              >
                <option value="">All Actions</option>
                <option value="SUSPENDED">Suspended</option>
                <option value="RESTORED">Restored</option>
                <option value="WARNED">Warned</option>
                <option value="BLOCKED">Blocked</option>
                <option value="FLAGGED_REVIEW">Flagged Review</option>
                <option value="FLAG_CLEARED">Flag Cleared</option>
              </select>
            )}
          </div>
        </div>

        {tab === 'flagged' ? (
          flaggedQuery.isLoading ? (
            <div className="card-body">
              <div className="skeleton-card" aria-hidden="true" />
            </div>
          ) : flaggedQuery.isError ? (
            <div className="card-body">
              <div className="alert alert-error" role="alert">
                <AlertCircle size={16} aria-hidden="true" />{' '}
                {flaggedQuery.error instanceof ApiError
                  ? flaggedQuery.error.message
                  : 'Failed to load flagged sessions.'}
              </div>
            </div>
          ) : flaggedRows.length === 0 ? (
            <div className="empty-state compact">
              <div className="empty-icon-wrap">
                <CheckCircle2 size={22} className="accent-green" aria-hidden="true" />
              </div>
              <h4>No sessions flagged for review</h4>
              <p className="muted">
                Sessions reaching {policy?.strikesBeforeReview ?? 5} tether strikes or blocked by
                policy will appear here.
              </p>
            </div>
          ) : (
            <>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Customer / Device</th>
                      <th>Package / Router</th>
                      <th>Status</th>
                      <th>Strikes &amp; Reason</th>
                      <th>Flagged At</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {flaggedRows.map((s) => (
                      <tr key={s.id}>
                        <td>
                          <div className="mono">
                            <strong>{s.customer?.phone || 'Voucher / Unknown'}</strong>
                          </div>
                          <div className="muted mono">
                            {s.macAddress} {s.ipAddress ? `· ${s.ipAddress}` : ''}
                          </div>
                        </td>
                        <td>
                          <div>{s.package?.name || '—'}</div>
                          <div className="muted">{s.router?.name || 'Default Router'}</div>
                        </td>
                        <td>
                          <span
                            className={`pill ${
                              s.isSuspendedForTether
                                ? 'pill-failed'
                                : s.status === 'ACTIVE'
                                  ? 'pill-active'
                                  : 'pill-pending'
                            }`}
                          >
                            {s.isSuspendedForTether ? 'SUSPENDED' : s.status}
                          </span>
                          {s.tetherSuspendedUntil && (
                            <div className="muted">Until {formatDateTime(s.tetherSuspendedUntil)}</div>
                          )}
                        </td>
                        <td>
                          <div>
                            <strong>{s.tetherStrikes} strikes</strong>
                          </div>
                          <div className="muted diff-cell">{s.flaggedReason || 'Flagged for review'}</div>
                        </td>
                        <td>{formatDateTime(s.flaggedAt)}</td>
                        <td>
                          <div className="row-actions">
                            {s.status === 'ACTIVE' && s.isSuspendedForTether && (
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={isBusy}
                                onClick={() => resumeMutation.mutate(s.id)}
                              >
                                <Play size={13} aria-hidden="true" />
                                <span>Resume</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              disabled={isBusy}
                              onClick={() => clearFlagMutation.mutate(s.id)}
                            >
                              <ShieldCheck size={13} aria-hidden="true" />
                              <span>Clear Flag</span>
                            </button>
                            {s.status === 'ACTIVE' && (
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                disabled={isBusy}
                                onClick={() => {
                                  if (
                                    window.confirm(
                                      `Revoke session for ${s.customer?.phone || s.macAddress} immediately?`,
                                    )
                                  ) {
                                    revokeMutation.mutate(s.id);
                                  }
                                }}
                              >
                                <XCircle size={13} aria-hidden="true" />
                                <span>Revoke</span>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {flaggedMeta && flaggedMeta.totalPages > 1 && (
                <div className="pagination-row">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={flaggedPage <= 1}
                    onClick={() => setFlaggedPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </button>
                  <span className="muted">
                    Page {flaggedMeta.page} of {flaggedMeta.totalPages} ({flaggedMeta.total} total)
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={flaggedPage >= flaggedMeta.totalPages}
                    onClick={() => setFlaggedPage((p) => p + 1)}
                  >
                    Next
                  </button>
                </div>
              )}
            </>
          )
        ) : eventsQuery.isLoading ? (
          <div className="card-body">
            <div className="skeleton-card" aria-hidden="true" />
          </div>
        ) : eventsQuery.isError ? (
          <div className="card-body">
            <div className="alert alert-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />{' '}
              {eventsQuery.error instanceof ApiError
                ? eventsQuery.error.message
                : 'Failed to load tether events.'}
            </div>
          </div>
        ) : eventRows.length === 0 ? (
          <div className="empty-state compact">
            <div className="empty-icon-wrap">
              <ShieldAlert size={22} aria-hidden="true" />
            </div>
            <h4>No hotspot-sharing events recorded</h4>
            <p className="muted">
              Events appear automatically when MikroTik TTL mangle rules flag a client in{' '}
              <span className="mono">{policy?.addressListName || 'tether-suspect'}</span>.
            </p>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Detected At</th>
                    <th>Customer / Device</th>
                    <th>Action</th>
                    <th>Strike / Policy</th>
                    <th>Restored At</th>
                    <th>Router</th>
                  </tr>
                </thead>
                <tbody>
                  {eventRows.map((ev) => (
                    <tr key={ev.id}>
                      <td>{formatDateTime(ev.detectedAt)}</td>
                      <td>
                        <div className="mono">
                          <strong>{ev.session?.customer?.phone || 'Voucher / Unknown'}</strong>
                        </div>
                        <div className="muted mono">
                          {ev.macAddress} {ev.ipAddress ? `· ${ev.ipAddress}` : ''}
                        </div>
                      </td>
                      <td>
                        <span className={`pill ${actionPillClass(ev.action)}`}>
                          {ev.action.replace('_', ' ')}
                        </span>
                      </td>
                      <td>
                        <span className="mono">#{ev.strikeNumber}</span> ·{' '}
                        <span className="muted">{ev.policy}</span>
                      </td>
                      <td>{formatDateTime(ev.restoredAt)}</td>
                      <td>{ev.router?.name || 'Default Router'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {eventsMeta && eventsMeta.totalPages > 1 && (
              <div className="pagination-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={eventsPage <= 1}
                  onClick={() => setEventsPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </button>
                <span className="muted">
                  Page {eventsMeta.page} of {eventsMeta.totalPages} ({eventsMeta.total} total)
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={eventsPage >= eventsMeta.totalPages}
                  onClick={() => setEventsPage((p) => p + 1)}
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
