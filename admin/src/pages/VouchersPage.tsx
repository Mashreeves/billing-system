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
  ShieldAlert,
  Ticket,
  X,
} from 'lucide-react';
import { PaginationBar } from '../components/PaginationBar';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import { useAdminLive } from '../lib/live';
import type {
  AdminPackagePricing,
  AdminVoucherRow,
  ApiEnvelope,
  VoucherBatchCreated,
  VoucherStatus,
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

function statusPillClass(status: VoucherStatus) {
  if (status === 'ACTIVE' || status === 'UNUSED') return 'pill-active';
  if (status === 'REDEEMED' || status === 'EXPIRED' || status === 'REPLACED') return 'pill-expired';
  return 'pill-failed';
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
  const { pollIntervalMs } = useAdminLive();
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState('');
  const [source, setSource] = useState('');
  const [status, setStatus] = useState('');
  const [packageId, setPackageId] = useState('');
  const [page, setPage] = useState(1);

  const [genOpen, setGenOpen] = useState(false);
  const [genPkgId, setGenPkgId] = useState('');
  const [genQty, setGenQty] = useState(10);
  const [genExpiry, setGenExpiry] = useState('');
  const [createdBatch, setCreatedBatch] = useState<VoucherBatchCreated | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<AdminVoucherRow | null>(null);
  const [revokeReason, setRevokeReason] = useState('');

  const packagesQuery = useQuery({
    queryKey: ['admin', 'packages'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<AdminPackagePricing[]>>('/api/admin/packages');
      return res.data.filter((p) => p.code !== 'CUSTOM_HOURLY');
    },
    staleTime: 60_000,
  });

  const params = new URLSearchParams({ page: String(page), limit: '20' });
  if (source) params.set('source', source);
  if (status) params.set('status', status);
  if (packageId) params.set('packageId', packageId);
  if (search.trim()) params.set('search', search.trim());

  const vouchersQuery = useQuery({
    queryKey: ['admin', 'vouchers', source, status, packageId, search.trim(), page],
    queryFn: () =>
      apiRequest<ApiEnvelope<AdminVoucherRow[]>>(`/api/admin/vouchers?${params.toString()}`),
    refetchInterval: pollIntervalMs,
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
        description: 'Copy or download the plain codes now — only peppered HMAC-SHA256 hashes are stored.',
        variant: 'success',
      });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'vouchers'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
    onError: (err) => {
      notify({
        title: 'Batch generation failed',
        description: err instanceof ApiError ? err.message : 'Unable to generate vouchers.',
        variant: 'error',
      });
    },
  });

  const revokeMutation = useMutation({
    mutationFn: async ({ id, reason }: { id: string; reason: string }) => {
      const res = await apiRequest<ApiEnvelope<{ maskedCode: string; sessionRevoked: boolean }>>(
        `/api/admin/vouchers/${id}/revoke`,
        {
          method: 'POST',
          body: { reason },
        },
      );
      return res.data;
    },
    onSuccess: (res) => {
      setRevokeTarget(null);
      setRevokeReason('');
      notify({
        title: `Voucher ${res.maskedCode} revoked`,
        description: res.sessionRevoked
          ? 'The bound active WiFi session was also disconnected and audit-logged.'
          : 'Revocation recorded in the audit log.',
        variant: 'info',
      });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'vouchers'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'online'] });
    },
    onError: (err) => {
      notify({
        title: 'Revoke failed',
        description: err instanceof ApiError ? err.message : 'Unable to revoke voucher.',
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
            Post-payment reconnect codes and admin prepaid batches. Only masked codes (••••-••••-XXXX) are
            shown; plain payment codes can never be viewed after issuance.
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
              placeholder="Search last 4 chars, MAC, phone, receipt, or batch..."
              aria-label="Search vouchers"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>
          <select
            aria-label="Filter by voucher source"
            className="inline-select"
            value={source}
            onChange={(e) => {
              setSource(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All Sources</option>
            <option value="PAYMENT">Payment Codes</option>
            <option value="ADMIN_BATCH">Admin Batches</option>
          </select>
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
            <option value="ACTIVE">ACTIVE</option>
            <option value="UNUSED">UNUSED</option>
            <option value="REDEEMED">REDEEMED</option>
            <option value="EXPIRED">EXPIRED</option>
            <option value="REVOKED">REVOKED</option>
            <option value="REPLACED">REPLACED</option>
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
            <h4>No vouchers match</h4>
            <p className="muted">
              Payment codes appear automatically after M-Pesa payments, or generate a prepaid batch above.
            </p>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Code (Masked)</th>
                    <th>Source / Ref</th>
                    <th>Package</th>
                    <th>Status</th>
                    <th>Bound Device</th>
                    <th>Issued</th>
                    <th>Redeemed</th>
                    <th>Expires</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((v) => {
                    const canRevoke = v.status === 'ACTIVE' || v.status === 'UNUSED';
                    const deviceMac = v.boundMacAddress || v.redeemedByMac;
                    return (
                      <tr key={v.id}>
                        <td className="mono">
                          <strong>{v.maskedCode || v.codePrefix}</strong>
                        </td>
                        <td>
                          <div>
                            <span
                              className={`pill ${
                                v.source === 'PAYMENT' ? 'pill-active' : 'pill-pending'
                              }`}
                            >
                              {v.source === 'PAYMENT' ? 'Payment' : 'Admin Batch'}
                            </span>
                          </div>
                          <div className="muted mono">
                            {v.source === 'PAYMENT'
                              ? v.transaction?.mpesaReceiptNumber || 'M-Pesa'
                              : v.batchId || '—'}
                          </div>
                        </td>
                        <td>{v.package?.name || '—'}</td>
                        <td>
                          <span className={`pill ${statusPillClass(v.status)}`}>{v.status}</span>
                          {v.revokedReason && (
                            <div className="muted diff-cell">{v.revokedReason}</div>
                          )}
                        </td>
                        <td className="mono">
                          {deviceMac ? <div>{deviceMac}</div> : <div>—</div>}
                          {v.boundPhone && <div className="muted">{v.boundPhone}</div>}
                        </td>
                        <td>{formatDateTime(v.issuedAt || v.createdAt)}</td>
                        <td>{formatDateTime(v.redeemedAt)}</td>
                        <td>{v.expiresAt ? formatDateTime(v.expiresAt) : 'Never'}</td>
                        <td>
                          {canRevoke ? (
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => {
                                setRevokeTarget(v);
                                setRevokeReason('');
                              }}
                            >
                              <Ban size={14} aria-hidden="true" />
                              <span>Revoke</span>
                            </button>
                          ) : (
                            <span className="muted">—</span>
                          )}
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

      {/* Revoke Voucher Confirmation Modal (Reason Required & Audit Logged) */}
      <Dialog.Root
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setRevokeTarget(null);
            setRevokeReason('');
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="modal-card" aria-describedby={undefined}>
            <div className="modal-header">
              <Dialog.Title>Revoke Voucher {revokeTarget?.maskedCode}</Dialog.Title>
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
                  if (revokeReason.trim().length < 3) return;
                  revokeMutation.mutate({ id: revokeTarget.id, reason: revokeReason.trim() });
                }}
              >
                <div className="alert alert-warning">
                  <ShieldAlert size={16} aria-hidden="true" />{' '}
                  {revokeTarget.source === 'PAYMENT' && revokeTarget.boundSessionId
                    ? 'Revoking this active payment code immediately disables it and disconnects the bound device session on the router. This action is recorded in the audit log.'
                    : 'Revoking this voucher permanently prevents redemption. This action is recorded in the audit log.'}
                </div>
                <div className="field">
                  <label htmlFor="v-revoke-reason">Revocation Reason (Required)</label>
                  <textarea
                    id="v-revoke-reason"
                    rows={3}
                    required
                    minLength={3}
                    maxLength={300}
                    placeholder="e.g. Refund issued, compromised code, policy violation..."
                    value={revokeReason}
                    onChange={(e) => setRevokeReason(e.target.value)}
                  />
                </div>
                <div className="modal-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      setRevokeTarget(null);
                      setRevokeReason('');
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-danger"
                    disabled={revokeReason.trim().length < 3 || revokeMutation.isPending}
                  >
                    {revokeMutation.isPending ? 'Revoking...' : 'Confirm Revoke'}
                  </button>
                </div>
              </form>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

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
                peppered HMAC-SHA256 hashes and the last 4 characters are saved in PostgreSQL.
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
