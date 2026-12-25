import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  PlugZap,
  RefreshCw,
  Router as RouterIcon,
  ShieldAlert,
} from 'lucide-react';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import { useAdminLive } from '../lib/live';
import type { ApiEnvelope, NeedsAttentionData } from '../types/api';

function formatWaiting(sec: number) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

export function NeedsAttentionPage() {
  const { pollIntervalMs } = useAdminLive();
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [notes, setNotes] = useState<Record<string, string>>({});

  const attentionQuery = useQuery<NeedsAttentionData>({
    queryKey: ['admin', 'attention'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<NeedsAttentionData>>('/api/admin/needs-attention');
      return res.data;
    },
    refetchInterval: pollIntervalMs,
  });

  const connectMutation = useMutation({
    mutationFn: async ({ transactionId, note }: { transactionId: string; note?: string }) => {
      const res = await apiRequest<
        ApiEnvelope<{ connected: boolean; alreadyActive: boolean; queued: boolean; error?: string }>
      >(`/api/admin/needs-attention/${transactionId}/connect`, {
        method: 'POST',
        body: note ? { note } : {},
      });
      return res.data;
    },
    onSuccess: (res) => {
      if (res.connected) {
        notify({
          title: res.alreadyActive ? 'Already connected' : 'Customer connected',
          description: res.alreadyActive
            ? 'Session was already ACTIVE on the router.'
            : 'Hotspot session activated and audit-logged.',
          variant: 'success',
        });
      } else {
        notify({
          title: 'Provisioning retry queued',
          description: res.error || 'Router was unreachable; background retry scheduled.',
          variant: 'info',
        });
      }
      void queryClient.invalidateQueries({ queryKey: ['admin', 'attention'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'online'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'sessions'] });
    },
    onError: (err) => {
      notify({
        title: 'Connect failed',
        description: err instanceof ApiError ? err.message : 'Unable to re-run provisioning.',
        variant: 'error',
      });
    },
  });

  const reconcileMutation = useMutation({
    mutationFn: (transactionId: string) =>
      apiRequest(`/api/admin/transactions/${transactionId}/reconcile`, { method: 'POST' }),
    onSuccess: () => {
      notify({ title: 'Reconciliation checked', description: 'Queried Daraja STK status.', variant: 'info' });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'attention'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'transactions'] });
    },
    onError: (err) => {
      notify({
        title: 'Reconcile failed',
        description: err instanceof ApiError ? err.message : 'Could not query Daraja.',
        variant: 'error',
      });
    },
  });

  if (attentionQuery.isLoading) {
    return (
      <div className="page-stack">
        <div className="page-header">
          <h1>Needs Attention</h1>
        </div>
        <div className="card skeleton-chart" aria-hidden="true" />
      </div>
    );
  }

  if (attentionQuery.isError || !attentionQuery.data) {
    return (
      <section className="card empty-state" role="alert">
        <div className="empty-icon-wrap danger">
          <AlertCircle size={24} aria-hidden="true" />
        </div>
        <h2>Unable to load attention queue</h2>
        <p className="muted">
          {attentionQuery.error instanceof ApiError
            ? attentionQuery.error.message
            : 'Could not reach the server.'}
        </p>
        <button type="button" className="btn btn-primary" onClick={() => void attentionQuery.refetch()}>
          Retry
        </button>
      </section>
    );
  }

  const {
    summary,
    paidNotConnected,
    offlineRouters,
    stuckPending,
    voucherLockoutBursts = [],
  } = attentionQuery.data;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Needs Attention</h1>
          <p className="muted">
            Paid customers awaiting connection (highlighted &gt; 2 min), offline routers, and stuck pending payments
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void attentionQuery.refetch()}
          disabled={attentionQuery.isFetching}
        >
          <RefreshCw size={15} className={attentionQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </div>

      <section className="kpi-grid kpi-grid-4">
        <article className="card kpi-card">
          <span className="kpi-label">Paid Not Connected</span>
          <strong className={`kpi-value${summary.paidNotConnected > 0 ? ' accent-red' : ' accent-green'}`}>
            {summary.paidNotConnected}
          </strong>
          <small className="muted">{summary.overTwoMinutes} waiting &gt; 2 min</small>
        </article>
        <article className="card kpi-card">
          <span className="kpi-label">Failed Provisioning</span>
          <strong className={`kpi-value${summary.failedProvisioning > 0 ? ' accent-amber' : ''}`}>
            {summary.failedProvisioning}
          </strong>
          <small className="muted">With router errors or retries</small>
        </article>
        <article className="card kpi-card">
          <span className="kpi-label">Offline Routers</span>
          <strong className={`kpi-value${summary.offlineRouters > 0 ? ' accent-red' : ' accent-green'}`}>
            {summary.offlineRouters}
          </strong>
          <small className="muted">Active routers unreachable</small>
        </article>
        <article className="card kpi-card">
          <span className="kpi-label">Stuck Pending (&gt;2m)</span>
          <strong className={`kpi-value${summary.stuckPending > 0 ? ' accent-amber' : ''}`}>
            {summary.stuckPending}
          </strong>
          <small className="muted">Eligible for Daraja query</small>
        </article>
      </section>

      {/* Paid Not Connected Queue */}
      <section className="card section-card">
        <div className="card-header">
          <div>
            <h2>Paid But Not Connected ({paidNotConnected.length})</h2>
            <p className="muted">
              Idempotent &ldquo;Connect Now&rdquo; safely retries router activation without creating duplicate sessions.
            </p>
          </div>
        </div>

        {paidNotConnected.length === 0 ? (
          <div className="empty-state compact">
            <div className="empty-icon-wrap">
              <CheckCircle2 size={22} className="accent-green" aria-hidden="true" />
            </div>
            <h4>Every paid customer is connected</h4>
            <p className="muted">No PAID transactions are waiting on router activation.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Customer / MAC</th>
                  <th>Receipt &amp; Package</th>
                  <th>Waiting</th>
                  <th>Router Error</th>
                  <th>Operator Note</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {paidNotConnected.map((item) => (
                  <tr key={item.transactionId} className={item.overTwoMinutes ? 'row-urgent' : ''}>
                    <td>
                      <div className="mono"><strong>{item.phone}</strong></div>
                      <div className="muted mono">{item.macAddress}</div>
                    </td>
                    <td>
                      <div className="mono">{item.mpesaReceiptNumber || '—'} · KES {item.amountKes}</div>
                      <div className="muted">{item.package?.name || '—'}</div>
                    </td>
                    <td>
                      <span className={`pill ${item.overTwoMinutes ? 'pill-failed' : 'pill-pending'}`}>
                        {formatWaiting(item.waitingSeconds)}
                      </span>
                    </td>
                    <td className="diff-cell">
                      {item.provisionError || item.sessionStatus || 'No session created yet'}
                    </td>
                    <td>
                      <input
                        type="text"
                        className="inline-input"
                        aria-label={`Resolution note for ${item.phone}`}
                        placeholder="Optional note..."
                        value={notes[item.transactionId] ?? item.attentionNote ?? ''}
                        onChange={(e) =>
                          setNotes((prev) => ({ ...prev, [item.transactionId]: e.target.value }))
                        }
                      />
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={connectMutation.isPending}
                        onClick={() =>
                          connectMutation.mutate({
                            transactionId: item.transactionId,
                            note: (notes[item.transactionId] ?? item.attentionNote ?? '').trim() || undefined,
                          })
                        }
                      >
                        <PlugZap size={14} aria-hidden="true" />
                        <span>Connect Now</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Offline Routers & Stuck Pending */}
      <div className="two-col-grid">
        <section className="card section-card">
          <div className="card-header">
            <div className="title-with-icon">
              <RouterIcon size={17} aria-hidden="true" />
              <h2>Offline Routers ({offlineRouters.length})</h2>
            </div>
          </div>
          {offlineRouters.length === 0 ? (
            <div className="card-body">
              <p className="muted">All active routers are healthy.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Router</th>
                    <th>Host</th>
                    <th>Last Error</th>
                  </tr>
                </thead>
                <tbody>
                  {offlineRouters.map((r) => (
                    <tr key={r.id}>
                      <td><strong>{r.name}</strong></td>
                      <td className="mono">{r.host}:{r.port}</td>
                      <td className="diff-cell">{r.lastError || 'Unreachable'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card section-card">
          <div className="card-header">
            <div className="title-with-icon">
              <Clock size={17} aria-hidden="true" />
              <h2>Stuck Pending Payments ({stuckPending.length})</h2>
            </div>
          </div>
          {stuckPending.length === 0 ? (
            <div className="card-body">
              <p className="muted">No pending payments stuck over 2 minutes.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Phone</th>
                    <th>Amount</th>
                    <th>Waiting</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {stuckPending.map((tx) => (
                    <tr key={tx.transactionId}>
                      <td className="mono">{tx.phone}</td>
                      <td className="mono">KES {tx.amountKes}</td>
                      <td>
                        <span className="pill pill-pending">{formatWaiting(tx.waitingSeconds)}</span>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={reconcileMutation.isPending}
                          onClick={() => reconcileMutation.mutate(tx.transactionId)}
                        >
                          Reconcile
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* Voucher Lockout Bursts (Brute-Force Alerts — zero codes logged) */}
      {voucherLockoutBursts.length > 0 && (
        <section className="card section-card">
          <div className="card-header">
            <div className="title-with-icon">
              <ShieldAlert size={17} className="accent-red" aria-hidden="true" />
              <h2>Voucher Lockout Bursts (Last 24h: {voucherLockoutBursts.length})</h2>
            </div>
            <p className="muted">
              Repeated failed voucher redemptions automatically locked in Redis (codes are never recorded).
            </p>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Scope</th>
                  <th>IP / MAC</th>
                  <th>Failures</th>
                  <th>Lockout</th>
                </tr>
              </thead>
              <tbody>
                {voucherLockoutBursts.map((ev) => (
                  <tr key={ev.id} className="row-urgent">
                    <td>{new Date(ev.createdAt).toLocaleString()}</td>
                    <td><span className="pill pill-failed">{ev.scope || 'ip'}</span></td>
                    <td className="mono">
                      <div>{ev.ipAddress || '—'}</div>
                      {ev.macAddress && <div className="muted">{ev.macAddress}</div>}
                    </td>
                    <td>{ev.failureCount}</td>
                    <td>{Math.round(ev.lockoutSeconds / 60)} min (L{ev.lockoutLevel})</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
