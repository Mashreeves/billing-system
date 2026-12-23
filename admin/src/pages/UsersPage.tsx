import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, Eye, RefreshCw, Search, Users, X } from 'lucide-react';
import { PaginationBar } from '../components/PaginationBar';
import { ApiError, apiRequest } from '../lib/api';
import { useAdminLive } from '../lib/live';
import type {
  AdminUserCustomerDetail,
  AdminUserCustomerRow,
  ApiEnvelope,
  UserComputedStatus,
} from '../types/api';

const STATUS_OPTIONS: Array<{ value: 'all' | UserComputedStatus; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'online', label: 'Online' },
  { value: 'paid_offline', label: 'Paid Offline' },
  { value: 'paid_not_connected', label: 'Paid Not Connected' },
  { value: 'expired', label: 'Expired' },
  { value: 'never_paid', label: 'Never Paid' },
];

function statusLabel(st: UserComputedStatus) {
  switch (st) {
    case 'online':
      return { text: 'ONLINE', cls: 'pill-active' };
    case 'paid_offline':
      return { text: 'PAID OFFLINE', cls: 'pill-pending' };
    case 'paid_not_connected':
      return { text: 'NOT CONNECTED', cls: 'pill-failed' };
    case 'expired':
      return { text: 'EXPIRED', cls: 'pill-expired' };
    default:
      return { text: 'NEVER PAID', cls: 'pill-expired' };
  }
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

export function UsersPage() {
  const { pollIntervalMs } = useAdminLive();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<'all' | UserComputedStatus>('all');
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const params = new URLSearchParams({
    status,
    page: String(page),
    limit: '20',
  });
  if (search.trim()) params.set('search', search.trim());

  const usersQuery = useQuery({
    queryKey: ['admin', 'users', status, search.trim(), page],
    queryFn: () => apiRequest<ApiEnvelope<AdminUserCustomerRow[]>>(`/api/admin/users?${params.toString()}`),
    refetchInterval: pollIntervalMs,
  });

  const detailQuery = useQuery({
    queryKey: ['admin', 'users', 'detail', selectedId],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<AdminUserCustomerDetail>>(
        `/api/admin/users/${selectedId}`,
      );
      return res.data;
    },
    enabled: Boolean(selectedId),
  });

  const items = usersQuery.data?.data ?? [];
  const meta = usersQuery.data?.meta;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Users</h1>
          <p className="muted">
            Search customers by phone, MAC address, or M-Pesa receipt and inspect their full history
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void usersQuery.refetch()}
          disabled={usersQuery.isFetching}
        >
          <RefreshCw size={15} className={usersQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </div>

      <section className="card section-card">
        <div className="toolbar">
          <div className="search-field">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search phone, MAC, or receipt..."
              aria-label="Search users"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>

          <div className="filter-chips" role="group" aria-label="User status filter">
            {STATUS_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`chip-btn${status === opt.value ? ' active' : ''}`}
                onClick={() => {
                  setStatus(opt.value);
                  setPage(1);
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {usersQuery.isLoading ? (
          <div className="card-body">
            <div className="skeleton-card" aria-hidden="true" />
          </div>
        ) : usersQuery.isError ? (
          <div className="card-body">
            <div className="alert alert-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />{' '}
              {usersQuery.error instanceof ApiError ? usersQuery.error.message : 'Failed to load users.'}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon-wrap">
              <Users size={22} aria-hidden="true" />
            </div>
            <h4>No matching customers</h4>
            <p className="muted">Try adjusting your search query or status filter.</p>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Phone</th>
                    <th>Last MAC</th>
                    <th>Status</th>
                    <th>Total Spent</th>
                    <th>Payments</th>
                    <th>Last Seen</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((u) => {
                    const badge = statusLabel(u.computedStatus);
                    return (
                      <tr key={u.id}>
                        <td className="mono">
                          <strong>{u.phone}</strong>
                        </td>
                        <td className="mono">{u.lastMacAddress || '—'}</td>
                        <td>
                          <span className={`pill ${badge.cls}`}>{badge.text}</span>
                        </td>
                        <td className="mono">KES {u.totalSpentKes.toLocaleString()}</td>
                        <td>{u.paidCount} paid / {u.totalTransactions} total</td>
                        <td>{formatDateTime(u.lastSeenAt)}</td>
                        <td>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setSelectedId(u.id)}
                          >
                            <Eye size={14} aria-hidden="true" />
                            <span>Details</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <PaginationBar meta={meta} onPageChange={setPage} />
          </>
        )}
      </section>

      {/* Customer Detail Drawer */}
      <Dialog.Root open={Boolean(selectedId)} onOpenChange={(open) => !open && setSelectedId(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="right-drawer" aria-describedby={undefined}>
            <div className="drawer-header">
              <Dialog.Title className="brand-title">Customer Profile</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="icon-btn" aria-label="Close drawer">
                  <X size={20} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>

            {detailQuery.isLoading ? (
              <div className="card-body">
                <p className="muted">Loading customer details...</p>
              </div>
            ) : detailQuery.isError || !detailQuery.data ? (
              <div className="card-body">
                <div className="alert alert-error">Unable to load customer details.</div>
              </div>
            ) : (
              <div className="drawer-scroll">
                <div className="detail-list">
                  <div className="detail-row">
                    <span className="muted">Phone</span>
                    <strong className="mono">{detailQuery.data.phone}</strong>
                  </div>
                  <div className="detail-row">
                    <span className="muted">Last MAC</span>
                    <strong className="mono">{detailQuery.data.lastMacAddress || '—'}</strong>
                  </div>
                  <div className="detail-row">
                    <span className="muted">Status</span>
                    <span className={`pill ${statusLabel(detailQuery.data.computedStatus).cls}`}>
                      {statusLabel(detailQuery.data.computedStatus).text}
                    </span>
                  </div>
                  <div className="detail-row">
                    <span className="muted">Total Spent</span>
                    <strong className="mono">KES {detailQuery.data.totalSpentKes.toLocaleString()}</strong>
                  </div>
                  <div className="detail-row">
                    <span className="muted">Last Seen</span>
                    <span>{formatDateTime(detailQuery.data.lastSeenAt)}</span>
                  </div>
                </div>

                <h3 className="drawer-section-title">
                  Transactions ({detailQuery.data.transactions.length})
                </h3>
                {detailQuery.data.transactions.length === 0 ? (
                  <p className="muted">No transactions recorded.</p>
                ) : (
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Time</th>
                          <th>Package</th>
                          <th>Amount</th>
                          <th>Receipt</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detailQuery.data.transactions.map((tx) => (
                          <tr key={tx.id}>
                            <td>{formatDateTime(tx.createdAt)}</td>
                            <td>{tx.package?.name || '—'}</td>
                            <td className="mono">KES {tx.amountKes}</td>
                            <td className="mono">{tx.mpesaReceiptNumber || '—'}</td>
                            <td>
                              <span className={`pill pill-${tx.status.toLowerCase()}`}>{tx.status}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <h3 className="drawer-section-title">
                  Sessions ({detailQuery.data.sessions.length})
                </h3>
                {detailQuery.data.sessions.length === 0 ? (
                  <p className="muted">No sessions recorded.</p>
                ) : (
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>MAC</th>
                          <th>Package</th>
                          <th>Status</th>
                          <th>Expires</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detailQuery.data.sessions.map((s) => (
                          <tr key={s.id}>
                            <td className="mono">{s.macAddress}</td>
                            <td>{s.package?.name || '—'}</td>
                            <td>
                              <span className={`pill pill-${s.status.toLowerCase()}`}>{s.status}</span>
                            </td>
                            <td>{formatDateTime(s.expiresAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
