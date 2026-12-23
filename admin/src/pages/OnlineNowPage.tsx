import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, PowerOff, Radio, RefreshCw, Search, X } from 'lucide-react';
import { PaginationBar } from '../components/PaginationBar';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import { useAdminLive } from '../lib/live';
import type { ApiEnvelope, OnlineDeviceRow } from '../types/api';

function formatTimeLeft(sec: number | null) {
  if (sec === null) return 'No expiry';
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

function formatAgo(iso: string | null) {
  if (!iso) return '—';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 60) return `${sec}s ago`;
  return `${Math.floor(sec / 60)}m ago`;
}

export function OnlineNowPage() {
  const { pollIntervalMs } = useAdminLive();
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState<OnlineDeviceRow | null>(null);
  const [reason, setReason] = useState('');

  const params = new URLSearchParams({ page: String(page), limit: '20' });
  if (search.trim()) params.set('search', search.trim());

  const onlineQuery = useQuery({
    queryKey: ['admin', 'online', search.trim(), page],
    queryFn: () => apiRequest<ApiEnvelope<OnlineDeviceRow[]>>(`/api/admin/online?${params.toString()}`),
    refetchInterval: pollIntervalMs,
  });

  const disconnectMutation = useMutation({
    mutationFn: async ({ sessionId, reasonText }: { sessionId: string; reasonText: string }) => {
      return apiRequest(`/api/admin/online/${sessionId}/disconnect`, {
        method: 'POST',
        body: { reason: reasonText },
      });
    },
    onSuccess: () => {
      notify({
        title: 'Device disconnected',
        description: 'Session revoked on router and recorded in the audit log.',
        variant: 'success',
      });
      setTarget(null);
      setReason('');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'online'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'sessions'] });
    },
    onError: (err) => {
      notify({
        title: 'Disconnect failed',
        description: err instanceof ApiError ? err.message : 'Unable to disconnect device.',
        variant: 'error',
      });
    },
  });

  const items = onlineQuery.data?.data ?? [];
  const meta = onlineQuery.data?.meta;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Online Now</h1>
          <p className="muted">
            Live devices with an ACTIVE session seen on the router within the last 90 seconds
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void onlineQuery.refetch()}
          disabled={onlineQuery.isFetching}
        >
          <RefreshCw size={15} className={onlineQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </div>

      <section className="card section-card">
        <div className="toolbar">
          <div className="search-field">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search phone, MAC, IP, or username..."
              aria-label="Search online devices"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>
          <span className="muted">
            Total online: <strong>{meta?.total ?? items.length}</strong>
          </span>
        </div>

        {onlineQuery.isLoading ? (
          <div className="card-body">
            <div className="skeleton-card" aria-hidden="true" />
          </div>
        ) : onlineQuery.isError ? (
          <div className="card-body">
            <div className="alert alert-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />{' '}
              {onlineQuery.error instanceof ApiError ? onlineQuery.error.message : 'Failed to load online devices.'}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon-wrap">
              <Radio size={22} aria-hidden="true" />
            </div>
            <h4>No devices online right now</h4>
            <p className="muted">
              Devices appear here automatically once their session is ACTIVE and seen by the router sync job.
            </p>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Phone</th>
                    <th>MAC / IP</th>
                    <th>Package</th>
                    <th>Time Left</th>
                    <th>Router</th>
                    <th>Last Seen</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((row) => (
                    <tr key={row.sessionId}>
                      <td className="mono">{row.phone || 'Voucher'}</td>
                      <td>
                        <div className="mono">{row.macAddress}</div>
                        <div className="muted mono">{row.ipAddress || '—'}</div>
                      </td>
                      <td>{row.package?.name || '—'}</td>
                      <td className="mono">
                        <strong>{formatTimeLeft(row.remainingSeconds)}</strong>
                      </td>
                      <td>{row.router?.name || 'Default'}</td>
                      <td className="mono">{formatAgo(row.lastSeenAt)}</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => {
                            setTarget(row);
                            setReason('');
                          }}
                        >
                          <PowerOff size={14} aria-hidden="true" />
                          <span>Disconnect</span>
                        </button>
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

      {/* Disconnect Confirmation Modal */}
      <Dialog.Root open={Boolean(target)} onOpenChange={(open) => !open && setTarget(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="modal-card" aria-describedby={undefined}>
            <div className="modal-header">
              <Dialog.Title>Disconnect Device</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="icon-btn" aria-label="Close modal">
                  <X size={18} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            {target && (
              <form
                className="form-stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (reason.trim().length < 3) return;
                  disconnectMutation.mutate({
                    sessionId: target.sessionId,
                    reasonText: reason.trim(),
                  });
                }}
              >
                <p className="muted">
                  This immediately disconnects{' '}
                  <strong className="mono">{target.phone || target.macAddress}</strong> ({target.macAddress})
                  from the hotspot and marks the session <strong>REVOKED</strong>. This action is audit-logged.
                </p>
                <div className="field">
                  <label htmlFor="disconnect-reason">Reason for disconnect (required)</label>
                  <input
                    id="disconnect-reason"
                    type="text"
                    required
                    minLength={3}
                    maxLength={300}
                    placeholder="e.g. Abuse / hotspot sharing / customer request"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </div>
                <div className="modal-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setTarget(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-danger"
                    disabled={reason.trim().length < 3 || disconnectMutation.isPending}
                  >
                    {disconnectMutation.isPending ? 'Disconnecting...' : 'Confirm Disconnect'}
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
