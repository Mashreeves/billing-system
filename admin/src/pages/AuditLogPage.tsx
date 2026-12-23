import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, ClipboardList, RefreshCw, Search, ShieldAlert } from 'lucide-react';
import { PaginationBar } from '../components/PaginationBar';
import { ApiError, apiRequest } from '../lib/api';
import { useAuth } from '../lib/auth';
import type { AdminAuditLogRow, ApiEnvelope, DeviceSwitchAuditRow } from '../types/api';

function formatDateTime(iso: string) {
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function AuditLogPage() {
  const { isOwner } = useAuth();
  const [type, setType] = useState<'admin' | 'device_switches'>('admin');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  const params = new URLSearchParams({
    type,
    page: String(page),
    limit: '30',
  });
  if (search.trim()) params.set('search', search.trim());

  const logsQuery = useQuery({
    queryKey: ['admin', 'audit-logs', type, search.trim(), page],
    queryFn: () =>
      apiRequest<ApiEnvelope<Array<AdminAuditLogRow | DeviceSwitchAuditRow>>>(
        `/api/admin/audit-logs?${params.toString()}`,
      ),
    enabled: isOwner,
  });

  if (!isOwner) {
    return (
      <section className="card empty-state" role="alert">
        <div className="empty-icon-wrap danger">
          <ShieldAlert size={24} aria-hidden="true" />
        </div>
        <h2>Owner Access Required</h2>
        <p className="muted">Audit logs are restricted to OWNER accounts.</p>
      </section>
    );
  }

  const items = logsQuery.data?.data ?? [];
  const meta = logsQuery.data?.meta;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Audit Log</h1>
          <p className="muted">
            OWNER-only immutable trail of administrative actions and customer device MAC switches
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void logsQuery.refetch()}
          disabled={logsQuery.isFetching}
        >
          <RefreshCw size={15} className={logsQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </div>

      <section className="card section-card">
        <div className="toolbar">
          <div className="segmented" role="group" aria-label="Audit log source">
            <button
              type="button"
              className={`seg-btn${type === 'admin' ? ' active' : ''}`}
              onClick={() => {
                setType('admin');
                setPage(1);
              }}
            >
              Admin Actions
            </button>
            <button
              type="button"
              className={`seg-btn${type === 'device_switches' ? ' active' : ''}`}
              onClick={() => {
                setType('device_switches');
                setPage(1);
              }}
            >
              Device Switches
            </button>
          </div>

          <div className="search-field">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              placeholder={
                type === 'admin' ? 'Search email, action, or target...' : 'Search phone or MAC...'
              }
              aria-label="Search audit logs"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>
        </div>

        {logsQuery.isLoading ? (
          <div className="card-body">
            <div className="skeleton-card" aria-hidden="true" />
          </div>
        ) : logsQuery.isError ? (
          <div className="card-body">
            <div className="alert alert-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />{' '}
              {logsQuery.error instanceof ApiError ? logsQuery.error.message : 'Failed to load audit log.'}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon-wrap">
              <ClipboardList size={22} aria-hidden="true" />
            </div>
            <h4>No audit entries yet</h4>
            <p className="muted">Privileged changes and device switches will appear here automatically.</p>
          </div>
        ) : type === 'admin' ? (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Admin</th>
                    <th>Action</th>
                    <th>Target</th>
                    <th>Details</th>
                    <th>IP</th>
                  </tr>
                </thead>
                <tbody>
                  {(items as AdminAuditLogRow[]).map((row) => (
                    <tr key={row.id}>
                      <td className="mono">{formatDateTime(row.createdAt)}</td>
                      <td className="mono">{row.adminEmail || '—'}</td>
                      <td>
                        <span className="pill pill-paid">{row.action}</span>
                      </td>
                      <td className="mono">
                        {row.targetType}
                        {row.targetId ? `:${row.targetId.slice(0, 12)}` : ''}
                      </td>
                      <td className="diff-cell">
                        {row.metadata ? JSON.stringify(row.metadata) : '—'}
                      </td>
                      <td className="mono">{row.ipAddress || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <PaginationBar meta={meta} onPageChange={setPage} />
          </>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Phone</th>
                    <th>From MAC</th>
                    <th>To MAC</th>
                    <th>Method</th>
                    <th>IP</th>
                  </tr>
                </thead>
                <tbody>
                  {(items as DeviceSwitchAuditRow[]).map((row) => (
                    <tr key={row.id}>
                      <td className="mono">{formatDateTime(row.createdAt)}</td>
                      <td className="mono">{row.phone || '—'}</td>
                      <td className="mono">{row.fromMacAddress}</td>
                      <td className="mono"><strong>{row.toMacAddress}</strong></td>
                      <td>
                        <span className="pill pill-pending">{row.verificationMethod}</span>
                      </td>
                      <td className="mono">{row.ipAddress || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <PaginationBar meta={meta} onPageChange={setPage} />
          </>
        )}
      </section>
    </div>
  );
}
