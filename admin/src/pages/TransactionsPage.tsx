import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  CreditCard,
  Download,
  Eye,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { PaginationBar } from '../components/PaginationBar';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import { useAdminLive } from '../lib/live';
import type {
  AdminPackagePricing,
  ApiEnvelope,
  TransactionDetail,
  TransactionSummary,
} from '../types/api';

function formatDateTime(iso: string | null | undefined) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function TransactionsPage() {
  const { pollIntervalMs } = useAdminLive();
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [packageId, setPackageId] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [page, setPage] = useState(1);
  const [detailId, setDetailId] = useState<string | null>(null);

  const buildQueryParams = (includePage = true) => {
    const p = new URLSearchParams();
    if (includePage) {
      p.set('page', String(page));
      p.set('limit', '20');
    }
    if (search.trim()) p.set('search', search.trim());
    if (status) p.set('status', status);
    if (packageId) p.set('packageId', packageId);
    if (fromDate) p.set('from', new Date(`${fromDate}T00:00:00+03:00`).toISOString());
    if (toDate) p.set('to', new Date(`${toDate}T23:59:59+03:00`).toISOString());
    return p.toString();
  };

  const packagesQuery = useQuery({
    queryKey: ['admin', 'packages'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<AdminPackagePricing[]>>('/api/admin/packages');
      return res.data;
    },
    staleTime: 60_000,
  });

  const txQuery = useQuery({
    queryKey: ['admin', 'transactions', search.trim(), status, packageId, fromDate, toDate, page],
    queryFn: () =>
      apiRequest<ApiEnvelope<TransactionSummary[]>>(`/api/admin/transactions?${buildQueryParams(true)}`),
    refetchInterval: pollIntervalMs,
  });

  const detailQuery = useQuery({
    queryKey: ['admin', 'transactions', 'detail', detailId],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<TransactionDetail>>(
        `/api/admin/transactions/${detailId}`,
      );
      return res.data;
    },
    enabled: Boolean(detailId),
  });

  const reconcileMutation = useMutation({
    mutationFn: (id: string) =>
      apiRequest<ApiEnvelope<{ reconciled: boolean; state: string; message?: string }>>(
        `/api/admin/transactions/${id}/reconcile`,
        { method: 'POST' },
      ),
    onSuccess: (res) => {
      notify({
        title: res.data.reconciled ? 'Transaction settled' : 'Still pending on M-Pesa',
        description: res.data.message || `State: ${res.data.state}`,
        variant: res.data.reconciled ? 'success' : 'info',
      });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'transactions'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
    onError: (err) => {
      notify({
        title: 'Reconciliation failed',
        description: err instanceof ApiError ? err.message : 'Unable to query M-Pesa.',
        variant: 'error',
      });
    },
  });

  const items = txQuery.data?.data ?? [];
  const meta = txQuery.data?.meta;
  const exportUrl = `/api/admin/transactions/export?${buildQueryParams(false)}`;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Transactions</h1>
          <p className="muted">
            M-Pesa payment ledger, Daraja callback records, and CSV export.
          </p>
        </div>
        <div className="page-actions">
          <a href={exportUrl} className="btn btn-secondary btn-sm">
            <Download size={15} aria-hidden="true" />
            <span>Export CSV</span>
          </a>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void txQuery.refetch()}
            disabled={txQuery.isFetching}
          >
            <RefreshCw size={15} className={txQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      <section className="card section-card">
        <div className="toolbar">
          <div className="search-field">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search phone, receipt, MAC, or ID..."
              aria-label="Search transactions"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>

          <select
            aria-label="Filter by status"
            className="inline-select"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All Statuses</option>
            <option value="PAID">PAID</option>
            <option value="PENDING">PENDING</option>
            <option value="FAILED">FAILED</option>
          </select>

          <select
            aria-label="Filter by package"
            className="inline-select"
            value={packageId}
            onChange={(e) => {
              setPackageId(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All Packages</option>
            {(packagesQuery.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.code})
              </option>
            ))}
          </select>

          <input
            type="date"
            aria-label="From date"
            className="inline-input"
            value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              setPage(1);
            }}
          />
          <input
            type="date"
            aria-label="To date"
            className="inline-input"
            value={toDate}
            onChange={(e) => {
              setToDate(e.target.value);
              setPage(1);
            }}
          />
        </div>

        {txQuery.isLoading ? (
          <div className="card-body">
            <div className="skeleton-card" aria-hidden="true" />
          </div>
        ) : txQuery.isError ? (
          <div className="card-body">
            <div className="alert alert-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />{' '}
              {txQuery.error instanceof ApiError ? txQuery.error.message : 'Failed to load transactions.'}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon-wrap">
              <CreditCard size={22} aria-hidden="true" />
            </div>
            <h4>No transactions match your filters</h4>
            <p className="muted">Try clearing filters or wait for new captive portal M-Pesa payments.</p>
          </div>
        ) : (
          <>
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
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((tx) => (
                    <tr key={tx.id}>
                      <td>{formatDateTime(tx.createdAt)}</td>
                      <td>
                        <div className="mono">{tx.phone}</div>
                        <div className="muted mono">{tx.macAddress}</div>
                      </td>
                      <td>{tx.package?.name || '—'}</td>
                      <td className="mono">KES {tx.amountKes.toLocaleString()}</td>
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
                      <td>
                        <div className="row-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setDetailId(tx.id)}
                          >
                            <Eye size={14} aria-hidden="true" />
                            <span>Inspect</span>
                          </button>
                          {tx.status === 'PENDING' && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              disabled={reconcileMutation.isPending}
                              onClick={() => reconcileMutation.mutate(tx.id)}
                            >
                              Reconcile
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

      {/* Transaction Forensic Drawer */}
      <Dialog.Root open={Boolean(detailId)} onOpenChange={(open) => !open && setDetailId(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="right-drawer" aria-describedby={undefined}>
            <div className="drawer-header">
              <Dialog.Title className="brand-title">Transaction Forensics</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="icon-btn" aria-label="Close drawer">
                  <X size={20} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>

            {detailQuery.isLoading ? (
              <div className="card-body">
                <p className="muted">Loading callback audit trail...</p>
              </div>
            ) : detailQuery.isError || !detailQuery.data ? (
              <div className="card-body">
                <div className="alert alert-error">Could not load transaction detail.</div>
              </div>
            ) : (
              <div className="drawer-scroll">
                <div className="detail-list">
                  <div className="detail-row">
                    <span className="muted">Transaction ID</span>
                    <span className="mono truncate-mono" title={detailQuery.data.id}>
                      {detailQuery.data.id}
                    </span>
                  </div>
                  <div className="detail-row">
                    <span className="muted">Phone / MAC</span>
                    <span className="mono">
                      {detailQuery.data.phone} · {detailQuery.data.macAddress}
                    </span>
                  </div>
                  <div className="detail-row">
                    <span className="muted">Amount &amp; Status</span>
                    <span>
                      <strong className="mono">KES {detailQuery.data.amountKes}</strong>{' '}
                      <span className={`pill pill-${detailQuery.data.status.toLowerCase()}`}>
                        {detailQuery.data.status}
                      </span>
                    </span>
                  </div>
                  <div className="detail-row">
                    <span className="muted">M-Pesa Receipt</span>
                    <strong className="mono">{detailQuery.data.mpesaReceiptNumber || '—'}</strong>
                  </div>
                  <div className="detail-row">
                    <span className="muted">CheckoutRequestID</span>
                    <span className="mono truncate-mono" title={detailQuery.data.checkoutRequestId || ''}>
                      {detailQuery.data.checkoutRequestId || '—'}
                    </span>
                  </div>
                  <div className="detail-row">
                    <span className="muted">Result</span>
                    <span>{detailQuery.data.resultDesc || '—'}</span>
                  </div>
                </div>

                <h3 className="drawer-section-title">
                  Raw Callback History ({detailQuery.data.callbacks.length})
                </h3>
                {detailQuery.data.callbacks.length === 0 ? (
                  <p className="muted">No Safaricom callbacks archived yet for this transaction.</p>
                ) : (
                  <div className="form-stack">
                    {detailQuery.data.callbacks.map((cb) => (
                      <div key={cb.id} className="callback-box">
                        <div className="detail-row">
                          <span className="mono">{formatDateTime(cb.receivedAt)}</span>
                          <span>
                            {cb.isDuplicate && <span className="pill pill-pending">DUPLICATE</span>}{' '}
                            <span className="muted mono">ResultCode: {cb.resultCode ?? '—'}</span>
                          </span>
                        </div>
                        <pre className="json-pre">{JSON.stringify(cb.rawPayload, null, 2)}</pre>
                      </div>
                    ))}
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
