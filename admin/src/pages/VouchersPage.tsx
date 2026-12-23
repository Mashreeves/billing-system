import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Ban,
  Copy,
  Download,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Ticket,
  X,
} from 'lucide-react';
import { PaginationBar } from '../components/PaginationBar';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import type {
  AdminPackagePricing,
  AdminVoucherRow,
  ApiEnvelope,
  VoucherBatchCreated,
} from '../types/api';

function formatDateTime(iso: string | null) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function downloadCodesCsv(batch: VoucherBatchCreated) {
  const lines = ['Batch ID,Package,Code,Expires At'];
  for (const code of batch.codes) {
    lines.push(
      `"${batch.batchId}","${batch.package.name.replace(/"/g, '""')}","${code}","${batch.expiresAt || 'Never'}"`,
    );
  }
  const blob = new Blob([`${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${batch.batchId}-vouchers.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function VouchersPage() {
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [packageId, setPackageId] = useState('');
  const [page, setPage] = useState(1);

  const [genOpen, setGenOpen] = useState(false);
  const [genPkgId, setGenPkgId] = useState('');
  const [genQty, setGenQty] = useState(10);
  const [genExpiry, setGenExpiry] = useState('');
  const [createdBatch, setCreatedBatch] = useState<VoucherBatchCreated | null>(null);

  const packagesQuery = useQuery({
    queryKey: ['admin', 'packages'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<AdminPackagePricing[]>>('/api/admin/packages');
      return res.data.filter((p) => p.code !== 'CUSTOM_HOURLY');
    },
    staleTime: 60_000,
  });

  const params = new URLSearchParams({ page: String(page), limit: '20' });
  if (status) params.set('status', status);
  if (packageId) params.set('packageId', packageId);
  if (search.trim()) params.set('search', search.trim());

  const vouchersQuery = useQuery({
    queryKey: ['admin', 'vouchers', status, packageId, search.trim(), page],
    queryFn: () =>
      apiRequest<ApiEnvelope<AdminVoucherRow[]>>(`/api/admin/vouchers?${params.toString()}`),
  });

  const generateMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest<ApiEnvelope<VoucherBatchCreated>>('/api/admin/vouchers/batch', {
        method: 'POST',
        body: {
          packageId: genPkgId,
          quantity: Number(genQty),
          expiresAt: genExpiry ? new Date(`${genExpiry}T23:59:59+03:00`).toISOString() : null,
        },
      });
      return res.data;
    },
    onSuccess: (batch) => {
      setGenOpen(false);
      setCreatedBatch(batch);
      notify({
        title: `Generated ${batch.quantity} voucher(s)`,
        description: 'Copy or download the plain codes now — only SHA-256 hashes are stored.',
        variant: 'success',
      });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'vouchers'] });
    },
    onError: (err) => {
      notify({
        title: 'Batch generation failed',
        description: err instanceof ApiError ? err.message : 'Unable to generate vouchers.',
        variant: 'error',
      });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) => apiRequest(`/api/admin/vouchers/${id}/cancel`, { method: 'POST' }),
    onSuccess: () => {
      notify({ title: 'Voucher cancelled', variant: 'info' });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'vouchers'] });
    },
    onError: (err) => {
      notify({
        title: 'Cancel failed',
        description: err instanceof ApiError ? err.message : 'Unable to cancel voucher.',
        variant: 'error',
      });
    },
  });

  const packages = packagesQuery.data ?? [];
  const items = vouchersQuery.data?.data ?? [];
  const meta = vouchersQuery.data?.meta;

  const handleCopyCodes = async () => {
    if (!createdBatch) return;
    try {
      await navigator.clipboard.writeText(createdBatch.codes.join('\n'));
      notify({ title: 'Copied all voucher codes to clipboard', variant: 'success' });
    } catch {
      notify({ title: 'Clipboard unavailable', description: 'Use Download CSV instead.', variant: 'error' });
    }
  };

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Vouchers</h1>
          <p className="muted">
            Generate prepaid voucher batches (SHA-256 hashed at rest; plain codes shown once) and cancel unused codes
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void vouchersQuery.refetch()}
            disabled={vouchersQuery.isFetching}
          >
            <RefreshCw size={15} className={vouchersQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setGenPkgId(packages[0]?.id || '');
              setGenQty(10);
              setGenExpiry('');
              setGenOpen(true);
            }}
          >
            <Plus size={15} aria-hidden="true" />
            <span>Generate Batch</span>
          </button>
        </div>
      </div>

      <section className="card section-card">
        <div className="toolbar">
          <div className="search-field">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search prefix, batch ID, or MAC..."
              aria-label="Search vouchers"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>
          <select
            aria-label="Filter by voucher status"
            className="inline-select"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All Statuses</option>
            <option value="UNUSED">UNUSED</option>
            <option value="REDEEMED">REDEEMED</option>
            <option value="CANCELLED">CANCELLED</option>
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
            {packages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.code})
              </option>
            ))}
          </select>
        </div>

        {vouchersQuery.isLoading ? (
          <div className="card-body">
            <div className="skeleton-card" aria-hidden="true" />
          </div>
        ) : vouchersQuery.isError ? (
          <div className="card-body">
            <div className="alert alert-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />{' '}
              {vouchersQuery.error instanceof ApiError ? vouchersQuery.error.message : 'Failed to load vouchers.'}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon-wrap">
              <Ticket size={22} aria-hidden="true" />
            </div>
            <h4>No vouchers found</h4>
            <p className="muted">Generate a batch to print or distribute prepaid WiFi codes.</p>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Prefix (Hashed)</th>
                    <th>Batch ID</th>
                    <th>Package</th>
                    <th>Status</th>
                    <th>Expires</th>
                    <th>Redeemed By</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((v) => (
                    <tr key={v.id}>
                      <td className="mono"><strong>{v.codePrefix}-****</strong></td>
                      <td className="mono">{v.batchId || '—'}</td>
                      <td>{v.package?.name || '—'}</td>
                      <td>
                        <span
                          className={`pill ${
                            v.status === 'UNUSED'
                              ? 'pill-active'
                              : v.status === 'REDEEMED'
                                ? 'pill-expired'
                                : 'pill-failed'
                          }`}
                        >
                          {v.status}
                        </span>
                      </td>
                      <td>{v.expiresAt ? formatDateTime(v.expiresAt) : 'Never'}</td>
                      <td className="mono">
                        {v.redeemedByMac ? `${v.redeemedByMac} (${formatDateTime(v.redeemedAt)})` : '—'}
                      </td>
                      <td>
                        {v.status === 'UNUSED' && (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={cancelMutation.isPending}
                            onClick={() => cancelMutation.mutate(v.id)}
                          >
                            <Ban size={14} aria-hidden="true" />
                            <span>Cancel</span>
                          </button>
                        )}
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

      {/* Generate Batch Modal */}
      <Dialog.Root open={genOpen} onOpenChange={setGenOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="modal-card" aria-describedby={undefined}>
            <div className="modal-header">
              <Dialog.Title>Generate Voucher Batch</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="icon-btn" aria-label="Close modal">
                  <X size={18} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            <form
              className="form-stack"
              onSubmit={(e) => {
                e.preventDefault();
                generateMutation.mutate();
              }}
            >
              <div className="field">
                <label htmlFor="v-pkg">Package</label>
                <select
                  id="v-pkg"
                  className="inline-select"
                  required
                  value={genPkgId}
                  onChange={(e) => setGenPkgId(e.target.value)}
                >
                  <option value="" disabled>Select package...</option>
                  {packages.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} — KES {p.priceKes}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="v-qty">Quantity (1 – 500)</label>
                <input
                  id="v-qty"
                  type="number"
                  min={1}
                  max={500}
                  required
                  value={genQty}
                  onChange={(e) => setGenQty(Math.min(500, Math.max(1, parseInt(e.target.value, 10) || 1)))}
                />
              </div>
              <div className="field">
                <label htmlFor="v-exp">Expiry Date (Optional)</label>
                <input
                  id="v-exp"
                  type="date"
                  value={genExpiry}
                  onChange={(e) => setGenExpiry(e.target.value)}
                />
              </div>
              <div className="alert alert-info">
                Plain voucher codes are displayed <strong>once</strong> immediately after creation. Only
                SHA-256 hashes are saved in PostgreSQL.
              </div>
              <div className="modal-actions">
                <button type="button" className="btn btn-secondary" onClick={() => setGenOpen(false)}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!genPkgId || generateMutation.isPending}
                >
                  {generateMutation.isPending ? 'Generating...' : 'Generate Codes'}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* One-Time Plain Voucher Codes Display Modal */}
      <Dialog.Root open={Boolean(createdBatch)} onOpenChange={(open) => !open && setCreatedBatch(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="modal-card modal-wide" aria-describedby={undefined}>
            <div className="modal-header">
              <Dialog.Title>Save Voucher Codes Now ({createdBatch?.batchId})</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="icon-btn" aria-label="Close modal">
                  <X size={18} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            {createdBatch && (
              <div className="form-stack">
                <div className="alert alert-warning">
                  These {createdBatch.quantity} plain codes for <strong>{createdBatch.package.name}</strong>{' '}
                  cannot be viewed again after you close this dialog. Download CSV or print now.
                </div>
                <div className="page-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => downloadCodesCsv(createdBatch)}>
                    <Download size={14} aria-hidden="true" />
                    <span>Download CSV</span>
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCopyCodes()}>
                    <Copy size={14} aria-hidden="true" />
                    <span>Copy All</span>
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => window.print()}>
                    <Printer size={14} aria-hidden="true" />
                    <span>Print</span>
                  </button>
                </div>
                <div className="voucher-code-grid">
                  {createdBatch.codes.map((code) => (
                    <div key={code} className="voucher-code-card mono">
                      <strong>{code}</strong>
                      <small>{createdBatch.package.name}</small>
                    </div>
                  ))}
                </div>
                <div className="modal-actions">
                  <button type="button" className="btn btn-primary" onClick={() => setCreatedBatch(null)}>
                    I Have Saved These Codes
                  </button>
                </div>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
