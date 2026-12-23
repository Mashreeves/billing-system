import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  AlertCircle,
  Banknote,
  CheckCircle2,
  Clock,
  Inbox,
  RefreshCw,
  Router as RouterIcon,
} from 'lucide-react';
import { RevenueChart } from '../components/RevenueChart';
import { ApiError, apiRequest } from '../lib/api';
import type { ApiEnvelope, StatsSummary, TransactionSummary } from '../types/api';

function formatDateTime(iso: string) {
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function OverviewPage() {
  const statsQuery = useQuery<StatsSummary>({
    queryKey: ['admin', 'stats', 'summary'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<StatsSummary>>('/api/admin/stats/summary');
      return res.data;
    },
    refetchInterval: 30_000,
  });

  const recentTxQuery = useQuery<TransactionSummary[]>({
    queryKey: ['admin', 'transactions', 'recent'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<TransactionSummary[]>>(
        '/api/admin/transactions?limit=6&page=1',
      );
      return res.data;
    },
    refetchInterval: 30_000,
  });

  const isRefreshing = statsQuery.isFetching || recentTxQuery.isFetching;

  const handleRefresh = () => {
    void statsQuery.refetch();
    void recentTxQuery.refetch();
  };

  if (statsQuery.isLoading) {
    return (
      <div className="page-stack">
        <div className="page-header">
          <div>
            <h1>Overview</h1>
            <p className="muted">Live billing, payment, session, and router health</p>
          </div>
        </div>
        <div className="kpi-grid">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="card skeleton-card" aria-hidden="true" />
          ))}
        </div>
        <div className="card skeleton-chart" aria-hidden="true" />
      </div>
    );
  }

  if (statsQuery.isError) {
    const errMsg =
      statsQuery.error instanceof ApiError
        ? statsQuery.error.message
        : 'Could not load dashboard metrics.';
    return (
      <section className="card empty-state" role="alert">
        <div className="empty-icon-wrap danger">
          <AlertCircle size={24} aria-hidden="true" />
        </div>
        <h2>Unable to load overview</h2>
        <p className="muted">{errMsg}</p>
        <button type="button" className="btn btn-primary" onClick={handleRefresh}>
          <RefreshCw size={15} aria-hidden="true" />
          <span>Retry</span>
        </button>
      </section>
    );
  }

  const stats = statsQuery.data!;
  const recentTx = recentTxQuery.data ?? [];
  const isBrandNewSystem = stats.transactions.total === 0 && stats.sessions.liveActive === 0;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Overview</h1>
          <p className="muted">Real-time revenue, M-Pesa settlement, sessions, and router status</p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={handleRefresh}
          disabled={isRefreshing}
        >
          <RefreshCw size={15} className={isRefreshing ? 'spin-icon' : ''} aria-hidden="true" />
          <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
        </button>
      </div>

      {isBrandNewSystem && (
        <div className="alert alert-info" role="status">
          Your billing system is online and ready. No customer transactions have been recorded yet —
          metrics will update automatically as payments arrive from the captive portal.
        </div>
      )}

      {/* Real-time KPI Grid */}
      <section className="kpi-grid" aria-label="Key metrics">
        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Revenue Today</span>
            <Banknote size={17} className="kpi-icon green" aria-hidden="true" />
          </div>
          <strong className="kpi-value accent-green">
            KES {stats.today.revenueKes.toLocaleString()}
          </strong>
          <small className="muted">
            {stats.today.successfulPayments} paid today · All-time: KES{' '}
            {stats.revenue.totalKes.toLocaleString()}
          </small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Revenue This Week</span>
            <Banknote size={17} className="kpi-icon blue" aria-hidden="true" />
          </div>
          <strong className="kpi-value">
            KES {stats.thisWeek.revenueKes.toLocaleString()}
          </strong>
          <small className="muted">
            {stats.thisWeek.successfulPayments} paid in the last 7 days
          </small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Successful / Failed</span>
            <CheckCircle2 size={17} className="kpi-icon green" aria-hidden="true" />
          </div>
          <strong className="kpi-value">
            {stats.transactions.paid}{' '}
            <span className="kpi-slash">/</span>{' '}
            <span className="accent-red">{stats.transactions.failed}</span>
          </strong>
          <small className="muted">
            {stats.transactions.conversionRatePercent}% settlement success rate
          </small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Pending Payments</span>
            <Clock size={17} className="kpi-icon amber" aria-hidden="true" />
          </div>
          <strong className="kpi-value accent-amber">{stats.transactions.pending}</strong>
          <small className="muted">{stats.today.pendingPayments} initiated today</small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Active Sessions</span>
            <Activity size={17} className="kpi-icon blue" aria-hidden="true" />
          </div>
          <strong className="kpi-value accent-blue">{stats.sessions.liveActive}</strong>
          <small className="muted">
            {stats.sessions.provisioning} provisioning · {stats.sessions.expired} expired ·{' '}
            {stats.sessions.revoked} revoked
          </small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Routers Online</span>
            <RouterIcon size={17} className="kpi-icon green" aria-hidden="true" />
          </div>
          <strong className="kpi-value">
            <span className={stats.routers.online > 0 ? 'accent-green' : 'accent-red'}>
              {stats.routers.online}
            </span>{' '}
            <span className="kpi-slash">/ {stats.routers.total}</span>
          </strong>
          <small className="muted">
            {stats.routers.total === 0
              ? 'No routers registered'
              : stats.routers.offline > 0
                ? `${stats.routers.offline} offline`
                : 'All configured routers reachable'}
          </small>
        </article>
      </section>

      {/* 7-Day Revenue Chart */}
      <section className="card section-card">
        <div className="card-header">
          <div>
            <h2>7-Day Revenue</h2>
            <p className="muted">Confirmed M-Pesa payments grouped by day (EAT)</p>
          </div>
        </div>
        <div className="card-body">
          <RevenueChart days={stats.last7Days} />
        </div>
      </section>

      {/* Recent Payments */}
      <section className="card section-card">
        <div className="card-header">
          <div>
            <h2>Recent Payments</h2>
            <p className="muted">Latest transactions received by the billing engine</p>
          </div>
        </div>

        {recentTxQuery.isLoading ? (
          <div className="card-body">
            <p className="muted">Loading recent transactions...</p>
          </div>
        ) : recentTx.length === 0 ? (
          <div className="card-body">
            <div className="empty-state compact">
              <div className="empty-icon-wrap">
                <Inbox size={22} aria-hidden="true" />
              </div>
              <h4>No transactions yet</h4>
              <p className="muted">
                When customers pay via M-Pesa on the captive portal, their payment status and WiFi
                session will appear here.
              </p>
            </div>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Phone</th>
                  <th>Package</th>
                  <th>Amount</th>
                  <th>Receipt</th>
                  <th>Payment</th>
                  <th>Session</th>
                </tr>
              </thead>
              <tbody>
                {recentTx.map((tx) => (
                  <tr key={tx.id}>
                    <td>{formatDateTime(tx.createdAt)}</td>
                    <td className="mono">{tx.phone}</td>
                    <td>{tx.package?.name || '—'}</td>
                    <td>KES {tx.amountKes.toLocaleString()}</td>
                    <td className="mono">{tx.mpesaReceiptNumber || '—'}</td>
                    <td>
                      <span className={`pill pill-${tx.status.toLowerCase()}`}>{tx.status}</span>
                    </td>
                    <td>
                      {tx.session ? (
                        <span className={`pill pill-${tx.session.status.toLowerCase()}`}>
                          {tx.session.status}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
