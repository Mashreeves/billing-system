import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Banknote,
  CheckCircle2,
  Clock,
  Radio,
  RefreshCw,
  Router as RouterIcon,
  ShieldAlert,
  Ticket,
  Users,
  WifiOff,
} from 'lucide-react';
import {
  NewVsReturningChart,
  PaymentFunnelChart,
  PeakHoursHeatmap,
  RevenueTimeSeriesChart,
  SalesByPackageChart,
} from '../components/DashboardCharts';
import { ApiError, apiRequest } from '../lib/api';
import { useAdminLive } from '../lib/live';
import type { ApiEnvelope, ChangeMetric, DashboardOverview } from '../types/api';

type RangePreset = 'today' | '7d' | '30d' | 'custom';

function DeltaBadge({ metric, invertGood = false }: { metric: ChangeMetric; invertGood?: boolean }) {
  const pct = metric.changePercent ?? 0;
  if (pct === 0 && metric.delta === 0) {
    return <span className="delta-badge delta-neutral">0% vs prev</span>;
  }
  const positive = pct > 0;
  const isGood = invertGood ? !positive : positive;
  const sign = positive ? '+' : '';
  return (
    <span className={`delta-badge ${isGood ? 'delta-good' : 'delta-bad'}`}>
      {sign}
      {pct}% vs prev
    </span>
  );
}

function formatDurationSeconds(sec: number | null | undefined) {
  if (sec === null || sec === undefined) return '—';
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function formatDateTime(iso: string | null) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function OverviewPage() {
  const { pollIntervalMs } = useAdminLive();
  const [range, setRange] = useState<RangePreset>('7d');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [routerId, setRouterId] = useState('');

  const queryParams = new URLSearchParams();
  queryParams.set('range', range);
  if (range === 'custom' && customFrom && customTo) {
    queryParams.set('from', new Date(`${customFrom}T00:00:00+03:00`).toISOString());
    queryParams.set('to', new Date(`${customTo}T23:59:59+03:00`).toISOString());
  }
  if (routerId) queryParams.set('routerId', routerId);

  const canFetchCustom = range !== 'custom' || (Boolean(customFrom) && Boolean(customTo));

  const overviewQuery = useQuery<DashboardOverview>({
    queryKey: ['admin', 'overview', range, customFrom, customTo, routerId],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<DashboardOverview>>(
        `/api/admin/dashboard/overview?${queryParams.toString()}`,
      );
      return res.data;
    },
    enabled: canFetchCustom,
    refetchInterval: pollIntervalMs,
  });

  if (overviewQuery.isLoading) {
    return (
      <div className="page-stack">
        <div className="page-header">
          <div>
            <h1>Overview</h1>
            <p className="muted">Loading live billing, presence, and network metrics...</p>
          </div>
        </div>
        <div className="kpi-grid kpi-grid-4">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="card skeleton-card" aria-hidden="true" />
          ))}
        </div>
        <div className="card skeleton-chart" aria-hidden="true" />
      </div>
    );
  }

  if (overviewQuery.isError) {
    const errMsg =
      overviewQuery.error instanceof ApiError
        ? overviewQuery.error.message
        : 'Could not load dashboard metrics.';
    return (
      <section className="card empty-state" role="alert">
        <div className="empty-icon-wrap danger">
          <AlertCircle size={24} aria-hidden="true" />
        </div>
        <h2>Unable to load overview</h2>
        <p className="muted">{errMsg}</p>
        <button type="button" className="btn btn-primary" onClick={() => void overviewQuery.refetch()}>
          <RefreshCw size={15} aria-hidden="true" />
          <span>Retry</span>
        </button>
      </section>
    );
  }

  const data = overviewQuery.data;
  if (!data) {
    return (
      <div className="page-stack">
        <div className="page-header">
          <h1>Overview</h1>
        </div>
        <div className="alert alert-info">Choose both From and To dates for a custom range.</div>
      </div>
    );
  }

  const { kpis, charts, topPackages, topCustomers, onlineNowPreview, needsAttentionPreview } = data;
  const voucherKpis = kpis.vouchers ?? {
    issuedToday: 0,
    paymentIssuedToday: 0,
    batchIssuedToday: 0,
    activeCodes: 0,
    unusedBatchCodes: 0,
    expiredToday: 0,
    failedRedemptionsToday: 0,
    failedRedemptions24h: 0,
    lockoutsToday: 0,
    lockouts24h: 0,
  };
  const isBrandNew =
    kpis.totalUsers === 0 &&
    kpis.successfulPayments.current === 0 &&
    kpis.onlineNow === 0 &&
    voucherKpis.issuedToday === 0;
  const totalAttentionAlerts =
    needsAttentionPreview.paidNotConnectedCount +
    needsAttentionPreview.offlineRoutersCount +
    needsAttentionPreview.stuckPendingCount +
    (needsAttentionPreview.voucherLockouts24h ?? 0);

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Overview</h1>
          <p className="muted">
            Revenue, M-Pesa conversion, active presence ({data.onlineWindowSeconds}s window), and router health.
          </p>
        </div>

        <div className="filter-bar">
          <div className="segmented" role="group" aria-label="Date range">
            {(['today', '7d', '30d', 'custom'] as RangePreset[]).map((preset) => (
              <button
                key={preset}
                type="button"
                className={`seg-btn${range === preset ? ' active' : ''}`}
                onClick={() => setRange(preset)}
              >
                {preset === 'today' ? 'Today' : preset === '7d' ? '7 Days' : preset === '30d' ? '30 Days' : 'Custom'}
              </button>
            ))}
          </div>

          {range === 'custom' && (
            <div className="custom-dates">
              <input
                type="date"
                aria-label="From date"
                className="inline-input"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
              />
              <span className="muted">to</span>
              <input
                type="date"
                aria-label="To date"
                className="inline-input"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
              />
            </div>
          )}

          {data.routers.length > 0 && (
            <select
              aria-label="Filter by router"
              className="inline-select"
              value={routerId}
              onChange={(e) => setRouterId(e.target.value)}
            >
              <option value="">All Routers</option>
              {data.routers.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} ({r.status})
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void overviewQuery.refetch()}
            disabled={overviewQuery.isFetching}
          >
            <RefreshCw size={15} className={overviewQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {isBrandNew && (
        <div className="alert alert-info" role="status">
          No payments recorded yet. Metrics and active sessions appear automatically after the first customer checkout.
        </div>
      )}

      {/* Primary KPI Grid */}
      <section className="kpi-grid kpi-grid-4" aria-label="Revenue and payment KPIs">
        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Revenue Today</span>
            <Banknote size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value accent-green">
            KES {kpis.revenueToday.current.toLocaleString()}
          </strong>
          <div className="kpi-foot">
            <DeltaBadge metric={kpis.revenueToday} />
          </div>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Revenue (7 Days)</span>
            <Banknote size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value">KES {kpis.revenueWeek.current.toLocaleString()}</strong>
          <div className="kpi-foot">
            <DeltaBadge metric={kpis.revenueWeek} />
          </div>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Revenue (30 Days)</span>
            <Banknote size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value">KES {kpis.revenueMonth.current.toLocaleString()}</strong>
          <div className="kpi-foot">
            <DeltaBadge metric={kpis.revenueMonth} />
          </div>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Paid &amp; Success Rate</span>
            <CheckCircle2 size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value">
            {kpis.successfulPayments.current.toLocaleString()}{' '}
            <span className="kpi-slash">({kpis.paymentSuccessRate.current}%)</span>
          </strong>
          <div className="kpi-foot">
            <DeltaBadge metric={kpis.successfulPayments} />
            <span className="muted">{kpis.failedPayments.current} failed</span>
          </div>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Online Now</span>
            <Radio size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value accent-green">{kpis.onlineNow.toLocaleString()}</strong>
          <small className="muted">Active &amp; seen on router &le; 90s</small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Paid But Offline</span>
            <WifiOff size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value accent-amber">{kpis.paidButOffline.toLocaleString()}</strong>
          <small className="muted">Active time left, not on router</small>
        </article>

        <article className={`card kpi-card${kpis.paidButNotConnected > 0 ? ' card-alert-border' : ''}`}>
          <div className="kpi-head">
            <span className="kpi-label">Paid Not Connected</span>
            <AlertTriangle size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className={`kpi-value${kpis.paidButNotConnected > 0 ? ' accent-red' : ''}`}>
            {kpis.paidButNotConnected.toLocaleString()}
          </strong>
          <small className="muted">
            {kpis.paidButNotConnectedOver2m > 0
              ? `${kpis.paidButNotConnectedOver2m} waiting > 2 min`
              : 'No delayed activations'}
          </small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Total / New Users</span>
            <Users size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value">
            {kpis.totalUsers.toLocaleString()}{' '}
            <span className="kpi-slash">/ +{kpis.newUsers.current}</span>
          </strong>
          <div className="kpi-foot">
            <DeltaBadge metric={kpis.newUsers} />
          </div>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Pending Payments</span>
            <Clock size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value accent-amber">{kpis.pendingPayments.toLocaleString()}</strong>
          <small className="muted">Awaiting M-Pesa PIN / callback</small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Routers Online</span>
            <RouterIcon size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value">
            <span className={kpis.routersOnline.online > 0 ? 'accent-green' : 'accent-red'}>
              {kpis.routersOnline.online}
            </span>{' '}
            <span className="kpi-slash">/ {kpis.routersOnline.total}</span>
          </strong>
          <small className="muted">
            {kpis.routersOnline.offline > 0 ? `${kpis.routersOnline.offline} offline` : 'All routers reachable'}
          </small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">ARPU (Period)</span>
            <Banknote size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value">KES {kpis.arpuKes.current.toLocaleString()}</strong>
          <div className="kpi-foot">
            <DeltaBadge metric={kpis.arpuKes} />
          </div>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Avg Session Length</span>
            <Activity size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value">{kpis.avgSessionMinutes.current} min</strong>
          <small className="muted">
            {kpis.expiredSessions} expired · {kpis.revokedSessions} revoked
            {(kpis.flaggedForReview ?? 0) > 0 ? (
              <>
                {' · '}
                <Link to="/tether">{kpis.flaggedForReview} flagged</Link>
              </>
            ) : null}
          </small>
        </article>
      </section>

      {/* Voucher Codes & Redemption Security KPIs */}
      <section className="kpi-grid kpi-grid-4" aria-label="Voucher codes and security KPIs">
        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Codes Issued Today</span>
            <Ticket size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value">{voucherKpis.issuedToday.toLocaleString()}</strong>
          <small className="muted">
            {voucherKpis.paymentIssuedToday} payment · {voucherKpis.batchIssuedToday} batch ·{' '}
            <Link to="/vouchers">View</Link>
          </small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Active Codes</span>
            <CheckCircle2 size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value accent-green">{voucherKpis.activeCodes.toLocaleString()}</strong>
          <small className="muted">{voucherKpis.unusedBatchCodes} unused batch codes</small>
        </article>

        <article className="card kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">Codes Expired Today</span>
            <Clock size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className="kpi-value">{voucherKpis.expiredToday.toLocaleString()}</strong>
          <small className="muted">Ended automatically on expiry</small>
        </article>

        <article className={`card kpi-card${voucherKpis.lockouts24h > 0 ? ' card-alert-border' : ''}`}>
          <div className="kpi-head">
            <span className="kpi-label">Failed Redemptions &amp; Lockouts</span>
            <ShieldAlert size={16} strokeWidth={1.75} className="kpi-icon" aria-hidden="true" />
          </div>
          <strong className={`kpi-value${voucherKpis.lockouts24h > 0 ? ' accent-red' : ''}`}>
            {voucherKpis.failedRedemptionsToday.toLocaleString()}{' '}
            <span className="kpi-slash">/ {voucherKpis.lockoutsToday} locked</span>
          </strong>
          <small className="muted">
            24h: {voucherKpis.failedRedemptions24h} failed · {voucherKpis.lockouts24h} lockouts
            {voucherKpis.lockouts24h > 0 ? (
              <>
                {' · '}
                <Link to="/needs-attention">Inspect</Link>
              </>
            ) : null}
          </small>
        </article>
      </section>

      {/* Revenue Over Time */}
      <section className="card section-card">
        <div className="card-header">
          <div>
            <h2>Revenue Over Time</h2>
            <p className="muted">
              Grouped by {charts.revenueSeries.granularity} (East Africa Time)
            </p>
          </div>
          <Link to="/reports" className="btn btn-ghost btn-sm">
            <span>Full Reports</span>
            <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
        <div className="card-body">
          <RevenueTimeSeriesChart
            points={charts.revenueSeries.points}
            granularity={charts.revenueSeries.granularity}
          />
        </div>
      </section>

      {/* Analytics Grid */}
      <div className="two-col-grid">
        <section className="card section-card">
          <div className="card-header">
            <div>
              <h2>Sales by Package</h2>
              <p className="muted">Revenue share across packages in the selected range</p>
            </div>
          </div>
          <div className="card-body">
            <SalesByPackageChart items={charts.salesByPackage} />
          </div>
        </section>

        <section className="card section-card">
          <div className="card-header">
            <div>
              <h2>Payment Funnel</h2>
              <p className="muted">STK Push started &rarr; Paid &rarr; Connected on router</p>
            </div>
          </div>
          <div className="card-body">
            <PaymentFunnelChart funnel={charts.paymentFunnel} />
          </div>
        </section>
      </div>

      <div className="two-col-grid">
        <section className="card section-card">
          <div className="card-header">
            <div>
              <h2>New vs Returning Customers</h2>
              <p className="muted">Based on first-ever confirmed payment date</p>
            </div>
          </div>
          <div className="card-body">
            <NewVsReturningChart data={charts.newVsReturning} />
          </div>
        </section>

        <section className="card section-card">
          <div className="card-header">
            <div>
              <h2>Peak Hours Heatmap</h2>
              <p className="muted">Paid purchases by day of week &times; hour (EAT)</p>
            </div>
          </div>
          <div className="card-body">
            <PeakHoursHeatmap
              rows={charts.peakHoursHeatmap.rows}
              maxCount={charts.peakHoursHeatmap.maxCount}
            />
          </div>
        </section>
      </div>

      {/* Live Operational Panels */}
      <div className="two-col-grid">
        <section className="card section-card">
          <div className="card-header">
            <div>
              <h2>Online Now ({kpis.onlineNow})</h2>
              <p className="muted">Devices active on the hotspot within the last 90s</p>
            </div>
            <Link to="/online" className="btn btn-secondary btn-sm">
              <span>Manage</span>
              <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </div>
          {onlineNowPreview.length === 0 ? (
            <div className="card-body">
              <div className="empty-state compact">
                <h4>No devices currently online</h4>
                <p className="muted">Active devices reported by the router sync job appear here live.</p>
              </div>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Phone / MAC</th>
                    <th>Package</th>
                    <th>Time Left</th>
                    <th>Router</th>
                  </tr>
                </thead>
                <tbody>
                  {onlineNowPreview.map((item) => (
                    <tr key={item.sessionId}>
                      <td>
                        <div className="mono">{item.phone || 'Voucher'}</div>
                        <div className="muted mono">{item.macAddress}</div>
                      </td>
                      <td>{item.packageName || '—'}</td>
                      <td className="mono">{formatDurationSeconds(item.remainingSeconds)}</td>
                      <td>{item.routerName}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card section-card">
          <div className="card-header">
            <div>
              <h2>Needs Attention ({totalAttentionAlerts})</h2>
              <p className="muted">
                {needsAttentionPreview.paidNotConnectedCount} paid not connected ·{' '}
                {needsAttentionPreview.offlineRoutersCount} offline routers ·{' '}
                {needsAttentionPreview.stuckPendingCount} stuck pending
              </p>
            </div>
            <Link to="/attention" className="btn btn-secondary btn-sm">
              <span>Open Queue</span>
              <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </div>
          {needsAttentionPreview.items.length === 0 && totalAttentionAlerts === 0 ? (
            <div className="card-body">
              <div className="empty-state compact">
                <h4>All clear</h4>
                <p className="muted">No delayed activations, failed router sessions, or offline routers.</p>
              </div>
            </div>
          ) : needsAttentionPreview.items.length === 0 ? (
            <div className="card-body">
              <div className="alert alert-warning">
                {needsAttentionPreview.offlineRoutersCount} offline router(s) and{' '}
                {needsAttentionPreview.stuckPendingCount} pending payment(s) stuck &gt; 2 min. Open the
                Needs Attention queue to resolve.
              </div>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Amount</th>
                    <th>Waiting</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {needsAttentionPreview.items.map((item) => (
                    <tr key={item.transactionId} className={item.overTwoMinutes ? 'row-urgent' : ''}>
                      <td>
                        <div className="mono">{item.phone}</div>
                        <div className="muted mono">{item.mpesaReceiptNumber || item.macAddress}</div>
                      </td>
                      <td>KES {item.amountKes}</td>
                      <td className="mono">
                        <span className={item.overTwoMinutes ? 'pill pill-failed' : 'pill pill-pending'}>
                          {formatDurationSeconds(item.waitingSeconds)}
                        </span>
                      </td>
                      <td className="muted">{item.provisionError || item.sessionStatus || 'No session'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {/* Top Packages & Top Customers */}
      <div className="two-col-grid">
        <section className="card section-card">
          <div className="card-header">
            <h2>Top Packages</h2>
          </div>
          {topPackages.length === 0 ? (
            <div className="card-body">
              <p className="muted">No completed sales in the selected period.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Package</th>
                    <th>Sales</th>
                    <th>Share</th>
                    <th>Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {topPackages.map((pkg) => (
                    <tr key={pkg.packageId}>
                      <td>
                        <strong>{pkg.name}</strong> <span className="muted mono">({pkg.code})</span>
                      </td>
                      <td>{pkg.count}</td>
                      <td>{pkg.sharePercent}%</td>
                      <td className="mono">KES {pkg.revenueKes.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card section-card">
          <div className="card-header">
            <h2>Top Customers (By Spend)</h2>
            <Link to="/users" className="btn btn-ghost btn-sm">
              <span>All Users</span>
              <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </div>
          {topCustomers.length === 0 ? (
            <div className="card-body">
              <p className="muted">No paying customers in the selected period.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Phone</th>
                    <th>Payments</th>
                    <th>Last Paid</th>
                    <th>Total Spent</th>
                  </tr>
                </thead>
                <tbody>
                  {topCustomers.map((c) => (
                    <tr key={c.customerId}>
                      <td className="mono">{c.phone}</td>
                      <td>{c.paidCount}</td>
                      <td>{formatDateTime(c.lastPaidAt)}</td>
                      <td className="mono">
                        <strong>KES {c.totalSpentKes.toLocaleString()}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
