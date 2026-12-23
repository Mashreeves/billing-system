import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, BarChart2, Download, RefreshCw } from 'lucide-react';
import { ApiError, apiRequest } from '../lib/api';
import type { AdminRouterRow, ApiEnvelope, ReportsData } from '../types/api';

function isoDateDaysAgo(days: number) {
  const dt = new Date(Date.now() - days * 86_400_000 + 3 * 3_600_000);
  return dt.toISOString().slice(0, 10);
}

export function ReportsPage() {
  const [fromDate, setFromDate] = useState(() => isoDateDaysAgo(29));
  const [toDate, setToDate] = useState(() => isoDateDaysAgo(0));
  const [routerId, setRouterId] = useState('');
  const [groupBy, setGroupBy] = useState<'day' | 'package' | 'router'>('day');

  const routersQuery = useQuery<AdminRouterRow[]>({
    queryKey: ['admin', 'routers'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<AdminRouterRow[]>>('/api/admin/routers');
      return res.data;
    },
    staleTime: 60_000,
  });

  const buildParams = (extra?: Record<string, string>) => {
    const p = new URLSearchParams();
    if (fromDate) p.set('from', new Date(`${fromDate}T00:00:00+03:00`).toISOString());
    if (toDate) p.set('to', new Date(`${toDate}T23:59:59+03:00`).toISOString());
    if (routerId) p.set('routerId', routerId);
    if (extra) {
      for (const [k, v] of Object.entries(extra)) p.set(k, v);
    }
    return p.toString();
  };

  const reportsQuery = useQuery<ReportsData>({
    queryKey: ['admin', 'reports', fromDate, toDate, routerId],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<ReportsData>>(`/api/admin/reports?${buildParams()}`);
      return res.data;
    },
  });

  const exportUrl = `/api/admin/reports/export?${buildParams({ groupBy })}`;
  const data = reportsQuery.data;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Reports</h1>
          <p className="muted">
            Confirmed revenue breakdown by day, WiFi package, and router with CSV export
          </p>
        </div>
        <div className="page-actions">
          <a href={exportUrl} className="btn btn-primary btn-sm">
            <Download size={15} aria-hidden="true" />
            <span>Export CSV ({groupBy})</span>
          </a>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void reportsQuery.refetch()}
            disabled={reportsQuery.isFetching}
          >
            <RefreshCw size={15} className={reportsQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      <section className="card section-card">
        <div className="toolbar">
          <div className="custom-dates">
            <label htmlFor="rep-from" className="muted">From</label>
            <input
              id="rep-from"
              type="date"
              className="inline-input"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
            />
            <label htmlFor="rep-to" className="muted">To</label>
            <input
              id="rep-to"
              type="date"
              className="inline-input"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
            />
          </div>

          {(routersQuery.data?.length ?? 0) > 0 && (
            <select
              aria-label="Filter report by router"
              className="inline-select"
              value={routerId}
              onChange={(e) => setRouterId(e.target.value)}
            >
              <option value="">All Routers</option>
              {(routersQuery.data ?? []).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          )}

          <div className="segmented" role="group" aria-label="Report breakdown view">
            {(['day', 'package', 'router'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                className={`seg-btn${groupBy === tab ? ' active' : ''}`}
                onClick={() => setGroupBy(tab)}
              >
                By {tab === 'day' ? 'Day' : tab === 'package' ? 'Package' : 'Router'}
              </button>
            ))}
          </div>
        </div>
      </section>

      {reportsQuery.isLoading ? (
        <div className="card skeleton-chart" aria-hidden="true" />
      ) : reportsQuery.isError || !data ? (
        <div className="alert alert-error" role="alert">
          <AlertCircle size={16} aria-hidden="true" />{' '}
          {reportsQuery.error instanceof ApiError ? reportsQuery.error.message : 'Failed to load reports.'}
        </div>
      ) : (
        <>
          <section className="kpi-grid kpi-grid-4">
            <article className="card kpi-card">
              <span className="kpi-label">Total Revenue</span>
              <strong className="kpi-value accent-green">
                KES {data.summary.totalRevenueKes.toLocaleString()}
              </strong>
              <small className="muted">{data.summary.paidCount} paid transactions</small>
            </article>
            <article className="card kpi-card">
              <span className="kpi-label">Success Rate</span>
              <strong className="kpi-value">{data.summary.successRatePercent}%</strong>
              <small className="muted">{data.summary.failedCount} failed</small>
            </article>
            <article className="card kpi-card">
              <span className="kpi-label">Average Payment</span>
              <strong className="kpi-value">KES {data.summary.avgTransactionKes.toLocaleString()}</strong>
              <small className="muted">Per paid checkout</small>
            </article>
            <article className="card kpi-card">
              <span className="kpi-label">Pending In Range</span>
              <strong className="kpi-value accent-amber">{data.summary.pendingCount}</strong>
              <small className="muted">Unsettled checkouts</small>
            </article>
          </section>

          <section className="card section-card">
            <div className="card-header">
              <div className="title-with-icon">
                <BarChart2 size={17} aria-hidden="true" />
                <h2>
                  {groupBy === 'day'
                    ? 'Revenue by Day (EAT)'
                    : groupBy === 'package'
                      ? 'Revenue by Package'
                      : 'Revenue by Router'}
                </h2>
              </div>
            </div>

            {groupBy === 'day' &&
              (data.byDay.length === 0 ? (
                <div className="empty-state compact">
                  <h4>No transactions in selected date range</h4>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Date (EAT)</th>
                        <th>Paid</th>
                        <th>Failed</th>
                        <th>Pending</th>
                        <th>Revenue</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byDay.map((row) => (
                        <tr key={row.date}>
                          <td className="mono">{row.date} ({row.label})</td>
                          <td>{row.paidCount}</td>
                          <td>{row.failedCount}</td>
                          <td>{row.pendingCount}</td>
                          <td className="mono"><strong>KES {row.revenueKes.toLocaleString()}</strong></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}

            {groupBy === 'package' &&
              (data.byPackage.length === 0 ? (
                <div className="empty-state compact">
                  <h4>No package sales in selected date range</h4>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Package</th>
                        <th>Code</th>
                        <th>Paid</th>
                        <th>Failed</th>
                        <th>Revenue</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byPackage.map((row) => (
                        <tr key={row.packageId}>
                          <td><strong>{row.name}</strong></td>
                          <td className="mono">{row.code}</td>
                          <td>{row.paidCount}</td>
                          <td>{row.failedCount}</td>
                          <td className="mono"><strong>KES {row.revenueKes.toLocaleString()}</strong></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}

            {groupBy === 'router' &&
              (data.byRouter.length === 0 ? (
                <div className="empty-state compact">
                  <h4>No router revenue in selected date range</h4>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Router</th>
                        <th>Paid</th>
                        <th>Failed</th>
                        <th>Revenue</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byRouter.map((row) => (
                        <tr key={row.routerId || row.routerName}>
                          <td><strong>{row.routerName}</strong></td>
                          <td>{row.paidCount}</td>
                          <td>{row.failedCount}</td>
                          <td className="mono"><strong>KES {row.revenueKes.toLocaleString()}</strong></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
          </section>
        </>
      )}
    </div>
  );
}
