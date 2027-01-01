import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, Edit3, Package, Plus, Power, RefreshCw, X } from 'lucide-react';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import type { AdminPackagePricing, ApiEnvelope } from '../types/api';

interface PackageFormState {
  code: string;
  name: string;
  description: string;
  priceKes: number;
  durationMinutes: number;
  dataLimitMb: string;
  downloadSpeedKbps: number;
  uploadSpeedKbps: number;
  maxDevices: number;
  routerProfileName: string;
  sortOrder: number;
  isActive: boolean;
}

const EMPTY_FORM: PackageFormState = {
  code: '',
  name: '',
  description: '',
  priceKes: 20,
  durationMinutes: 60,
  dataLimitMb: '',
  downloadSpeedKbps: 5120,
  uploadSpeedKbps: 2048,
  maxDevices: 1,
  routerProfileName: 'pkg-1hr-5m',
  sortOrder: 0,
  isActive: true,
};

function formatSpeed(kbps: number) {
  if (kbps >= 1024) {
    const m = kbps / 1024;
    return `${Number.isInteger(m) ? m : m.toFixed(1)} Mbps`;
  }
  return `${kbps} Kbps`;
}

function formatSpeedPair(downKbps: number, upKbps: number) {
  if (downKbps >= 1024 && upKbps >= 1024) {
    const d = downKbps / 1024;
    const u = upKbps / 1024;
    const ds = Number.isInteger(d) ? d : d.toFixed(1);
    const us = Number.isInteger(u) ? u : u.toFixed(1);
    return `${ds} / ${us} Mbps`;
  }
  return `${formatSpeed(downKbps)} / ${formatSpeed(upKbps)}`;
}

function formatDuration(mins: number) {
  if (mins < 60) return `${mins} min`;
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

export function PackagesPage() {
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<AdminPackagePricing | null>(null);
  const [form, setForm] = useState<PackageFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);

  const packagesQuery = useQuery<AdminPackagePricing[]>({
    queryKey: ['admin', 'packages'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<AdminPackagePricing[]>>('/api/admin/packages');
      return res.data.filter((p) => p.code !== 'CUSTOM_HOURLY');
    },
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const dataLimitMb = form.dataLimitMb.trim() ? Number.parseInt(form.dataLimitMb.trim(), 10) : null;
      const base = {
        name: form.name.trim(),
        description: form.description.trim() || null,
        priceKes: Number(form.priceKes),
        durationMinutes: Number(form.durationMinutes),
        dataLimitMb,
        downloadSpeedKbps: Number(form.downloadSpeedKbps),
        uploadSpeedKbps: Number(form.uploadSpeedKbps),
        maxDevices: Number(form.maxDevices),
        routerProfileName: form.routerProfileName.trim(),
        sortOrder: Number(form.sortOrder),
        isActive: form.isActive,
      };
      if (editing) {
        return apiRequest(`/api/admin/packages/${editing.id}`, { method: 'PATCH', body: base });
      }
      return apiRequest('/api/admin/packages', {
        method: 'POST',
        body: { code: form.code.trim().toUpperCase(), ...base },
      });
    },
    onSuccess: () => {
      setFormError(null);
      notify({
        title: editing ? 'Package updated' : 'Package created',
        description: 'Changes are live for new customer purchases.',
        variant: 'success',
      });
      setModalOpen(false);
      setEditing(null);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'packages'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-pricing'] });
    },
    onError: (err) => {
      const msg = err instanceof ApiError ? err.message : 'Check package fields and try again.';
      setFormError(msg);
      notify({
        title: 'Save failed',
        description: msg,
        variant: 'error',
      });
    },
  });

  const toggleActiveMutation = useMutation({
    mutationFn: (pkg: AdminPackagePricing) =>
      apiRequest(`/api/admin/packages/${pkg.id}`, {
        method: 'PATCH',
        body: { isActive: !pkg.isActive },
      }),
    onSuccess: () => {
      notify({ title: 'Package status updated', variant: 'success' });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'packages'] });
    },
    onError: (err) => {
      notify({
        title: 'Update failed',
        description: err instanceof ApiError ? err.message : 'Could not update package.',
        variant: 'error',
      });
    },
  });

  const openCreate = () => {
    setEditing(null);
    setFormError(null);
    setForm(EMPTY_FORM);
    setModalOpen(true);
  };

  const openEdit = (pkg: AdminPackagePricing) => {
    setEditing(pkg);
    setFormError(null);
    setForm({
      code: pkg.code,
      name: pkg.name,
      description: pkg.description || '',
      priceKes: pkg.priceKes,
      durationMinutes: pkg.durationMinutes,
      dataLimitMb: pkg.dataLimitMb ? String(pkg.dataLimitMb) : '',
      downloadSpeedKbps: pkg.downloadSpeedKbps,
      uploadSpeedKbps: pkg.uploadSpeedKbps,
      maxDevices: pkg.maxDevices,
      routerProfileName: pkg.routerProfileName,
      sortOrder: pkg.sortOrder,
      isActive: pkg.isActive,
    });
    setModalOpen(true);
  };

  const packages = packagesQuery.data ?? [];

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Packages</h1>
          <p className="muted">
            Prepaid Wi-Fi plans, bandwidth limits, and active catalog status.
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void packagesQuery.refetch()}
            disabled={packagesQuery.isFetching}
          >
            <RefreshCw size={15} className={packagesQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Refresh</span>
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
            <Plus size={15} aria-hidden="true" />
            <span>New Package</span>
          </button>
        </div>
      </div>

      {packagesQuery.isLoading ? (
        <section className="pkg-admin-grid" aria-label="Loading packages">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="card skeleton-card" aria-hidden="true" />
          ))}
        </section>
      ) : packagesQuery.isError ? (
        <section className="card section-card">
          <div className="card-body">
            <div className="alert alert-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />{' '}
              {packagesQuery.error instanceof ApiError ? packagesQuery.error.message : 'Failed to load packages.'}
            </div>
          </div>
        </section>
      ) : packages.length === 0 ? (
        <section className="card section-card">
          <div className="empty-state">
            <div className="empty-icon-wrap">
              <Package size={22} aria-hidden="true" />
            </div>
            <h4>No packages configured</h4>
            <p className="muted">Create your first WiFi plan to display on the captive portal.</p>
          </div>
        </section>
      ) : (
        <section className="pkg-admin-grid" aria-label="WiFi packages">
          {packages.map((pkg) => (
            <article
              key={pkg.id}
              className={`card pkg-admin-card${pkg.isActive ? '' : ' inactive'}`}
            >
              <div className="pkg-admin-head">
                <span className="pkg-admin-dur">{formatDuration(pkg.durationMinutes)}</span>
                <span className={`pill ${pkg.isActive ? 'pill-active' : 'pill-expired'}`}>
                  {pkg.isActive ? 'ACTIVE' : 'INACTIVE'}
                </span>
              </div>

              <div className="pkg-admin-title">
                <h3>{pkg.name}</h3>
                <div className="muted mono">{pkg.code}</div>
              </div>

              {pkg.description && <p className="pkg-admin-desc">{pkg.description}</p>}

              <div className="pkg-admin-specs">
                <div className="pkg-admin-spec-row">
                  <span>Duration</span>
                  <strong>{formatDuration(pkg.durationMinutes)}</strong>
                </div>
                <div className="pkg-admin-spec-row">
                  <span>Speed</span>
                  <strong className="mono">
                    {formatSpeedPair(pkg.downloadSpeedKbps, pkg.uploadSpeedKbps)}
                  </strong>
                </div>
                <div className="pkg-admin-spec-row">
                  <span>Data Cap</span>
                  <strong>{pkg.dataLimitMb ? `${pkg.dataLimitMb} MB` : 'Unlimited'}</strong>
                </div>
                <div className="pkg-admin-spec-row">
                  <span>Max Devices</span>
                  <strong>
                    {pkg.maxDevices} {pkg.maxDevices === 1 ? 'device' : 'devices'}
                  </strong>
                </div>
                <div className="pkg-admin-spec-row">
                  <span>Profile</span>
                  <strong className="mono">{pkg.routerProfileName}</strong>
                </div>
              </div>

              <div className="pkg-admin-footer">
                <div className="pkg-admin-price-row">
                  <strong className="pkg-admin-price">
                    <span className="pkg-admin-currency">KES</span>
                    <span>{pkg.priceKes.toLocaleString()}</span>
                  </strong>
                  <span className="pkg-admin-mode">{pkg.pricingMode}</span>
                </div>
                <div className="pkg-admin-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => openEdit(pkg)}
                  >
                    <Edit3 size={14} aria-hidden="true" />
                    <span>Edit</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={toggleActiveMutation.isPending}
                    onClick={() => toggleActiveMutation.mutate(pkg)}
                  >
                    <Power size={14} aria-hidden="true" />
                    <span>{pkg.isActive ? 'Deactivate' : 'Activate'}</span>
                  </button>
                </div>
              </div>
            </article>
          ))}
        </section>
      )}

      {/* Create / Edit Package Modal */}
      <Dialog.Root open={modalOpen} onOpenChange={setModalOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="modal-card modal-wide" aria-describedby={undefined}>
            <div className="modal-header">
              <Dialog.Title>{editing ? `Edit Package (${editing.code})` : 'Create WiFi Package'}</Dialog.Title>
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
                setFormError(null);
                saveMutation.mutate();
              }}
            >
              {formError && (
                <div className="alert alert-error" role="alert">
                  <AlertCircle size={16} aria-hidden="true" /> {formError}
                </div>
              )}

              <div className="form-section">
                <h3 className="form-section-title">Plan Identity &amp; Pricing</h3>
                <div className="form-grid-2">
                  {!editing && (
                    <div className="field">
                      <label htmlFor="pkg-code">Package Code</label>
                      <input
                        id="pkg-code"
                        type="text"
                        required
                        placeholder="e.g. 6HR"
                        value={form.code}
                        onChange={(e) => setForm((f) => ({ ...f, code: e.target.value.toUpperCase() }))}
                      />
                      <span className="field-hint">Unique uppercase SKU (immutable after creation).</span>
                    </div>
                  )}
                  <div className="field">
                    <label htmlFor="pkg-name">Display Name</label>
                    <input
                      id="pkg-name"
                      type="text"
                      required
                      placeholder="e.g. 6 Hours Stream Pass"
                      value={form.name}
                      onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="pkg-price">Price (KES, whole integer)</label>
                    <input
                      id="pkg-price"
                      type="number"
                      min={1}
                      required
                      value={form.priceKes}
                      onChange={(e) => setForm((f) => ({ ...f, priceKes: parseInt(e.target.value, 10) || 1 }))}
                    />
                    <span className="field-hint">Whole KES charged via M-Pesa STK Push.</span>
                  </div>
                  <div className="field">
                    <label htmlFor="pkg-duration">Duration (Minutes)</label>
                    <input
                      id="pkg-duration"
                      type="number"
                      min={1}
                      required
                      value={form.durationMinutes}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, durationMinutes: parseInt(e.target.value, 10) || 1 }))
                      }
                    />
                    <span className="field-hint">Displays as {formatDuration(form.durationMinutes)} on the portal.</span>
                  </div>
                </div>
              </div>

              <div className="form-section">
                <h3 className="form-section-title">Bandwidth, Quota &amp; Device Limits</h3>
                <div className="form-grid-2">
                  <div className="field">
                    <label htmlFor="pkg-down">Download Speed (Kbps)</label>
                    <input
                      id="pkg-down"
                      type="number"
                      min={64}
                      required
                      value={form.downloadSpeedKbps}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, downloadSpeedKbps: parseInt(e.target.value, 10) || 64 }))
                      }
                    />
                    <span className="field-hint">Enforced as {formatSpeed(form.downloadSpeedKbps)} downstream.</span>
                  </div>
                  <div className="field">
                    <label htmlFor="pkg-up">Upload Speed (Kbps)</label>
                    <input
                      id="pkg-up"
                      type="number"
                      min={64}
                      required
                      value={form.uploadSpeedKbps}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, uploadSpeedKbps: parseInt(e.target.value, 10) || 64 }))
                      }
                    />
                    <span className="field-hint">Enforced as {formatSpeed(form.uploadSpeedKbps)} upstream.</span>
                  </div>
                  <div className="field">
                    <label htmlFor="pkg-data">Data Cap (MB, blank = unlimited)</label>
                    <input
                      id="pkg-data"
                      type="number"
                      min={1}
                      placeholder="Unlimited"
                      value={form.dataLimitMb}
                      onChange={(e) => setForm((f) => ({ ...f, dataLimitMb: e.target.value }))}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="pkg-devices">Max Devices (shared-users)</label>
                    <input
                      id="pkg-devices"
                      type="number"
                      min={1}
                      max={20}
                      required
                      value={form.maxDevices}
                      onChange={(e) => setForm((f) => ({ ...f, maxDevices: parseInt(e.target.value, 10) || 1 }))}
                    />
                  </div>
                </div>
              </div>

              <div className="form-section">
                <h3 className="form-section-title">Router Profile &amp; Catalog Display</h3>
                <div className="form-grid-2">
                  <div className="field">
                    <label htmlFor="pkg-profile">MikroTik Profile Name</label>
                    <input
                      id="pkg-profile"
                      type="text"
                      required
                      value={form.routerProfileName}
                      onChange={(e) => setForm((f) => ({ ...f, routerProfileName: e.target.value }))}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="pkg-sort">Sort Order</label>
                    <input
                      id="pkg-sort"
                      type="number"
                      min={0}
                      value={form.sortOrder}
                      onChange={(e) => setForm((f) => ({ ...f, sortOrder: parseInt(e.target.value, 10) || 0 }))}
                    />
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="pkg-desc">Description</label>
                  <input
                    id="pkg-desc"
                    type="text"
                    maxLength={500}
                    placeholder="Optional internal or catalog summary"
                    value={form.description}
                    onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                  />
                </div>
              </div>

              <div className="modal-actions">
                <button type="button" className="btn btn-secondary" onClick={() => setModalOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={saveMutation.isPending}>
                  {saveMutation.isPending ? 'Saving...' : editing ? 'Save Changes' : 'Create Package'}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
