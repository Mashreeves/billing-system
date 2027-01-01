import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Activity,
  AlertCircle,
  PlugZap,
  PowerOff,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { PaginationBar } from '../components/PaginationBar';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import { useAdminLive } from '../lib/live';
import type { AdminSessionRow, ApiEnvelope } from '../types/api';

function formatDateTime(iso: string | null) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function SessionsPage() {
  const { pollIntervalMs } = useAdminLive();
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [revokeTarget, setRevokeTarget] = useState<AdminSessionRow | null>(null);
  const [reason, setReason] = useState('');

  const params = new URLSearchParams({ page: String(page), limit: '20' });
  if (status) params.set('status', status);
  if (search.trim()) params.set('search', search.trim());

  const sessionsQuery = useQuery({
    queryKey: ['admin', 'sessions', status, search.trim(), page],
    queryFn: () =>
      apiRequest<ApiEnvelope<AdminSessionRow[]>>(`/api/admin/sessions?${params.toString()}`),
    refetchInterval: pollIntervalMs,
  });

  const revokeMutation = useMutation({
    mutationFn: ({ id, reasonText }: { id: string; reasonText: string }) =>
      apiRequest(`/api/admin/sessions/${id}/revoke`, {
        method: 'POST',
        body: reasonText ? { reason: reasonText } : {},
      }),
    onSuccess: () => {
      notify({
        title: 'Session revoked',
        description: 'Device disconnected on router and audit-logged.',
        variant: 'success',
      });
      setRevokeTarget(null);
      setReason('');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'online'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
    onError: (err) => {
      notify({
        title: 'Revoke failed',
        description: err instanceof ApiError ? err.message : 'Unable to revoke session.',
        variant: 'error',
      });
    },
  });

  const retryMutation = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`/api/admin/sessions/${id}/retry-provision`, { method: 'POST' }),
    onSuccess: () => {
      notify({
        title: 'Re-provisioning queued',
        description: 'Router authorization job has been re-enqueued.',
        variant: 'success',
      });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'sessions'] });
    },
    onError: (err) => {
      notify({
        title: 'Retry failed',
        description: err instanceof ApiError ? err.message : 'Unable to retry provisioning.',
        variant: 'error',
      });
    },
  });

  const items = sessionsQuery.data?.data ?? [];
  const meta = sessionsQuery.data?.meta;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Sessions</h1>
          <p className="muted">
            Active and historical hotspot sessions with re-provisioning and audited revoke.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void sessionsQuery.refetch()}
          disabled={sessionsQuery.isFetching}
        >
          <RefreshCw size={15} className={sessionsQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </div>

      <section className="card section-card">
        <div className="toolbar">
          <div className="search-field">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search phone, MAC, username, or receipt..."
              aria-label="Search sessions"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>
          <select
            aria-label="Filter by session status"
            className="inline-select"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All Statuses</option>
            <option value="ACTIVE">ACTIVE</option>
            <option value="PROVISIONING">PROVISIONING</option>
            <option value="EXPIRED">EXPIRED</option>
            <option value="REVOKED">REVOKED</option>
          </select>
        </div>

        {sessionsQuery.isLoading ? (
          <div className="card-body">
            <div className="skeleton-card" aria-hidden="true" />
          </div>
        ) : sessionsQuery.isError ? (
          <div className="card-body">
            <div className="alert alert-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />{' '}
              {sessionsQuery.error instanceof ApiError ? sessionsQuery.error.message : 'Failed to load sessions.'}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon-wrap">
              <Activity size={22} aria-hidden="true" />
            </div>
            <h4>No sessions found</h4>
            <p className="muted">Hotspot sessions created by M-Pesa payments or vouchers appear here.</p>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Customer / MAC</th>
                    <th>Package</th>
                    <th>Router User</th>
                    <th>Status</th>
                    <th>Presence</th>
                    <th>Expires / Ended</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <div className="mono">{s.customer?.phone || 'Voucher'}</div>
                        <div className="muted mono">{s.macAddress}</div>
                      </td>
                      <td>{s.package?.name || '—'}</td>
                      <td className="mono">{s.routerUsername}</td>
                      <td>
                        <span className={`pill pill-${s.status.toLowerCase()}`}>{s.status}</span>
                        {s.revokeReason && <div className="muted diff-cell">{s.revokeReason}</div>}
                        {s.provisionError && <div className="muted diff-cell">{s.provisionError}</div>}
                      </td>
                      <td>
                        {s.status === 'ACTIVE' ? (
                          <span className={`pill ${s.isOnline ? 'pill-active' : 'pill-pending'}`}>
                            {s.isOnline ? 'ONLINE' : 'OFFLINE'}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>{formatDateTime(s.endedAt || s.expiresAt)}</td>
                      <td>
                        <div className="row-actions">
                          {s.status === 'PROVISIONING' && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              disabled={retryMutation.isPending}
                              onClick={() => retryMutation.mutate(s.id)}
                            >
                              <PlugZap size={14} aria-hidden="true" />
                              <span>Re-provision</span>
                            </button>
                          )}
                          {(s.status === 'ACTIVE' || s.status === 'PROVISIONING') && (
                            <button
                              type="button"
                              className="btn btn-danger-outline btn-sm"
                              onClick={() => {
                                setRevokeTarget(s);
                                setReason('');
                              }}
                            >
                              <PowerOff size={14} aria-hidden="true" />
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
            <PaginationBar meta={meta} onPageChange={setPage} />
          </>
        )}
      </section>

      <Dialog.Root open={Boolean(revokeTarget)} onOpenChange={(open) => !open && setRevokeTarget(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="modal-card" aria-describedby={undefined}>
            <div className="modal-header">
              <Dialog.Title>Revoke WiFi Session</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="icon-btn" aria-label="Close modal">
                  <X size={18} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            {revokeTarget && (
              <form
                className="form-stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  revokeMutation.mutate({ id: revokeTarget.id, reasonText: reason.trim() });
                }}
              >
                <p className="muted">
                  Disconnect <strong className="mono">{revokeTarget.macAddress}</strong> (
                  {revokeTarget.customer?.phone || revokeTarget.routerUsername}) immediately? Financial
                  transaction records remain untouched.
                </p>
                <div className="field">
                  <label htmlFor="revoke-reason">Reason (recorded in audit log)</label>
                  <input
                    id="revoke-reason"
                    type="text"
                    required
                    minLength={3}
                    maxLength={300}
                    placeholder="e.g. Customer requested termination / policy violation"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </div>
                <div className="modal-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setRevokeTarget(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-danger"
                    disabled={reason.trim().length < 3 || revokeMutation.isPending}
                  >
                    {revokeMutation.isPending ? 'Revoking...' : 'Confirm Revoke'}
                  </button>
                </div>
              </form>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
