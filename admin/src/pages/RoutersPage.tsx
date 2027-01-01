import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Edit3,
  Plus,
  RefreshCw,
  Router as RouterIcon,
  Wifi,
  X,
} from 'lucide-react';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import type { AdminRouterRow, ApiEnvelope } from '../types/api';

interface RouterFormState {
  name: string;
  nasIdentifier: string;
  siteId: string;
  driver: 'mock' | 'mikrotik' | 'radius';
  host: string;
  port: number;
  username: string;
  password: string;
  radiusSecret: string;
  useTls: boolean;
  hotspotServer: string;
  location: string;
  isActive: boolean;
}

const SLUG_PATTERN = /^[A-Za-z0-9._-]+$/;

const EMPTY_FORM: RouterFormState = {
  name: '',
  nasIdentifier: '',
  siteId: '',
  driver: 'mikrotik',
  host: '192.168.88.1',
  port: 8728,
  username: 'billing-api',
  password: '',
  radiusSecret: '',
  useTls: false,
  hotspotServer: 'all',
  location: '',
  isActive: true,
};

function formatDateTime(iso: string | null) {
  if (!iso) return 'Never';
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function RoutersPage() {
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<AdminRouterRow | null>(null);
  const [form, setForm] = useState<RouterFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  const routersQuery = useQuery<AdminRouterRow[]>({
    queryKey: ['admin', 'routers'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<AdminRouterRow[]>>('/api/admin/routers');
      return res.data;
    },
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const nasIdentifier = form.nasIdentifier.trim();
      const siteId = form.siteId.trim();
      const radiusSecret = form.radiusSecret.trim();

      if (nasIdentifier && !SLUG_PATTERN.test(nasIdentifier)) {
        throw new Error('NAS Identifier may contain only letters, numbers, dots, underscores, and hyphens.');
      }
      if (siteId && !SLUG_PATTERN.test(siteId)) {
        throw new Error('Site ID may contain only letters, numbers, dots, underscores, and hyphens.');
      }
      if (form.driver === 'radius' && !editing && !radiusSecret) {
        throw new Error('RADIUS Shared Secret is required when adding a FreeRADIUS router.');
      }
      if (radiusSecret && radiusSecret.length < 8) {
        throw new Error('RADIUS Shared Secret must be at least 8 characters long.');
      }

      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        nasIdentifier: nasIdentifier || null,
        siteId: siteId || null,
        driver: form.driver,
        host: form.host.trim(),
        port: Number(form.port),
        username: form.username.trim() || null,
        useTls: form.driver === 'mikrotik' ? form.useTls : false,
        hotspotServer: form.hotspotServer.trim() || 'all',
        location: form.location.trim() || null,
        isActive: form.isActive,
      };
      if (form.password.trim()) {
        payload.password = form.password;
      }
      if (radiusSecret) {
        payload.radiusSecret = radiusSecret;
      }
      if (editing) {
        return apiRequest(`/api/admin/routers/${editing.id}`, { method: 'PATCH', body: payload });
      }
      return apiRequest('/api/admin/routers', { method: 'POST', body: payload });
    },
    onSuccess: () => {
      setFormError(null);
      notify({
        title: editing ? 'Router updated' : 'Router added',
        description:
          form.driver === 'radius'
            ? 'RADIUS secret stored encrypted (AES-256-GCM) and synced with FreeRADIUS nas table.'
            : 'Credentials are stored encrypted (AES-256-GCM) and never returned by the API.',
        variant: 'success',
      });
      setModalOpen(false);
      setEditing(null);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'routers'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
    onError: (err) => {
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Check router details and try again.';
      setFormError(msg);
      notify({
        title: 'Save failed',
        description: msg,
        variant: 'error',
      });
    },
  });

  const testMutation = useMutation({
    mutationFn: async (id: string) => {
      setTestingId(id);
      const res = await apiRequest<
        ApiEnvelope<{
          router: AdminRouterRow;
          test: { connected: boolean; status: string; latencyMs: number; identity: string; error: string | null };
        }>
      >(`/api/admin/routers/${id}/test`, { method: 'POST' });
      return res.data;
    },
    onSuccess: (res) => {
      notify({
        title: res.test.connected ? `Router ONLINE (${res.test.latencyMs}ms)` : 'Router OFFLINE',
        description: res.test.connected
          ? `Identity: ${res.test.identity}`
          : res.test.error || 'Connection refused or timed out.',
        variant: res.test.connected ? 'success' : 'error',
      });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'routers'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'attention'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
    onError: (err) => {
      notify({
        title: 'Test failed',
        description: err instanceof ApiError ? err.message : 'Could not run health check.',
        variant: 'error',
      });
    },
    onSettled: () => setTestingId(null),
  });

  const openCreate = () => {
    setEditing(null);
    setFormError(null);
    setForm(EMPTY_FORM);
    setModalOpen(true);
  };

  const openEdit = (r: AdminRouterRow) => {
    setEditing(r);
    setFormError(null);
    setForm({
      name: r.name,
      nasIdentifier: r.nasIdentifier || '',
      siteId: r.siteId || '',
      driver: r.driver,
      host: r.host,
      port: r.port,
      username: r.username || '',
      password: '',
      radiusSecret: '',
      useTls: r.useTls,
      hotspotServer: r.hotspotServer,
      location: r.location || '',
      isActive: r.isActive,
    });
    setModalOpen(true);
  };

  const handleDriverChange = (nextDriver: 'mock' | 'mikrotik' | 'radius') => {
    setForm((f) => {
      let nextPort = f.port;
      if (nextDriver === 'radius' && (f.port === 8728 || f.port === 8729)) {
        nextPort = 3799;
      } else if (nextDriver === 'mikrotik' && f.port === 3799) {
        nextPort = f.useTls ? 8729 : 8728;
      }
      return {
        ...f,
        driver: nextDriver,
        port: nextPort,
        useTls: nextDriver === 'mikrotik' ? f.useTls : false,
      };
    });
  };

  const routers = routersQuery.data ?? [];

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Routers</h1>
          <p className="muted">
            MikroTik API, FreeRADIUS NAS, and multi-site routing endpoints.
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void routersQuery.refetch()}
            disabled={routersQuery.isFetching}
          >
            <RefreshCw size={15} className={routersQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Refresh</span>
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
            <Plus size={15} aria-hidden="true" />
            <span>Add Router</span>
          </button>
        </div>
      </div>

      <section className="card section-card">
        {routersQuery.isLoading ? (
          <div className="card-body">
            <div className="skeleton-card" aria-hidden="true" />
          </div>
        ) : routersQuery.isError ? (
          <div className="card-body">
            <div className="alert alert-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />{' '}
              {routersQuery.error instanceof ApiError ? routersQuery.error.message : 'Failed to load routers.'}
            </div>
          </div>
        ) : routers.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon-wrap">
              <RouterIcon size={22} aria-hidden="true" />
            </div>
            <h4>No routers registered</h4>
            <p className="muted">Add your MikroTik hotspot router to monitor connectivity and sessions.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Name / Site / NAS ID</th>
                  <th>Driver</th>
                  <th>Endpoint</th>
                  <th>Status</th>
                  <th>Latency</th>
                  <th>Last Checked</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {routers.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <strong>{r.name}</strong>{' '}
                      {!r.isActive && <span className="pill pill-pending">INACTIVE</span>}
                      <div className="muted">
                        {r.location || r.hotspotServer}
                        {r.nasIdentifier ? ` · NAS: ${r.nasIdentifier}` : ''}
                        {r.siteId ? ` · Site: ${r.siteId}` : ''}
                      </div>
                    </td>
                    <td className="mono">{r.driver}</td>
                    <td className="mono">
                      {r.host}:{r.port}{' '}
                      {r.driver === 'radius' ? '(CoA)' : r.useTls ? '(TLS)' : ''}
                      <div className="muted">
                        {r.driver === 'radius'
                          ? r.hasRadiusSecret
                            ? 'RADIUS secret encrypted'
                            : 'no RADIUS secret'
                          : `${r.username || 'no user'} · ${r.hasPassword ? 'password encrypted' : 'no password'}${
                              r.hasRadiusSecret ? ' · RADIUS secret set' : ''
                            }`}
                      </div>
                    </td>
                    <td>
                      <span
                        className={`pill ${
                          r.status === 'ONLINE'
                            ? 'pill-active'
                            : r.status === 'OFFLINE'
                              ? 'pill-failed'
                              : 'pill-pending'
                        }`}
                      >
                        {r.status}
                      </span>
                      {r.lastError && <div className="muted diff-cell">{r.lastError}</div>}
                    </td>
                    <td className="mono">{r.latencyMs !== null ? `${r.latencyMs}ms` : '—'}</td>
                    <td>{formatDateTime(r.lastCheckedAt)}</td>
                    <td>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={testingId === r.id}
                          onClick={() => testMutation.mutate(r.id)}
                        >
                          <Wifi size={14} aria-hidden="true" />
                          <span>{testingId === r.id ? 'Testing...' : 'Test Connection'}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => openEdit(r)}
                        >
                          <Edit3 size={14} aria-hidden="true" />
                          <span>Edit</span>
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Dialog.Root open={modalOpen} onOpenChange={setModalOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="modal-card modal-wide" aria-describedby={undefined}>
            <div className="modal-header">
              <Dialog.Title>{editing ? `Edit Router (${editing.name})` : 'Add Router'}</Dialog.Title>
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
                <h3 className="form-section-title">Site Identity &amp; Driver</h3>
                <div className="form-grid-2">
                  <div className="field">
                    <label htmlFor="r-name">Router Name</label>
                    <input
                      id="r-name"
                      type="text"
                      required
                      placeholder="e.g. Site A - Main MikroTik"
                      value={form.name}
                      onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="r-driver">Driver</label>
                    <select
                      id="r-driver"
                      className="inline-select"
                      value={form.driver}
                      onChange={(e) => {
                        const val = e.target.value;
                        handleDriverChange(
                          val === 'mock' ? 'mock' : val === 'radius' ? 'radius' : 'mikrotik',
                        );
                      }}
                    >
                      <option value="mikrotik">mikrotik (RouterOS API)</option>
                      <option value="radius">radius (FreeRADIUS + CoA/PoD)</option>
                      <option value="mock">mock (Local Dev Simulator)</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="r-nas-id">NAS Identifier (nas_id slug)</label>
                    <input
                      id="r-nas-id"
                      type="text"
                      maxLength={64}
                      pattern="[A-Za-z0-9._-]+"
                      placeholder="e.g. site-westlands-01"
                      value={form.nasIdentifier}
                      onChange={(e) => setForm((f) => ({ ...f, nasIdentifier: e.target.value }))}
                    />
                    <span className="field-hint">Matches hotspot redirect <code>nas_id</code> for multi-site routing.</span>
                  </div>
                  <div className="field">
                    <label htmlFor="r-site-id">Site ID</label>
                    <input
                      id="r-site-id"
                      type="text"
                      maxLength={64}
                      pattern="[A-Za-z0-9._-]+"
                      placeholder="e.g. westlands"
                      value={form.siteId}
                      onChange={(e) => setForm((f) => ({ ...f, siteId: e.target.value }))}
                    />
                    <span className="field-hint">Optional regional grouping tag for reporting.</span>
                  </div>
                  <div className="field">
                    <label htmlFor="r-hs">Hotspot Server</label>
                    <input
                      id="r-hs"
                      type="text"
                      required
                      value={form.hotspotServer}
                      onChange={(e) => setForm((f) => ({ ...f, hotspotServer: e.target.value }))}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="r-loc">Location</label>
                    <input
                      id="r-loc"
                      type="text"
                      placeholder="e.g. Westlands Block B"
                      value={form.location}
                      onChange={(e) => setForm((f) => ({ ...f, location: e.target.value }))}
                    />
                  </div>
                </div>
              </div>

              <div className="form-section">
                <h3 className="form-section-title">Network Endpoint &amp; Encrypted Credentials</h3>
                <div className="form-grid-2">
                  <div className="field">
                    <label htmlFor="r-host">Host / WireGuard NAS IP</label>
                    <input
                      id="r-host"
                      type="text"
                      required
                      placeholder={form.driver === 'radius' ? 'e.g. 10.10.0.2' : 'e.g. 192.168.88.1'}
                      value={form.host}
                      onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="r-port">
                      {form.driver === 'radius'
                        ? 'CoA / PoD UDP Port (default 3799)'
                        : 'API Port (8728 plain / 8729 TLS)'}
                    </label>
                    <input
                      id="r-port"
                      type="number"
                      min={1}
                      max={65535}
                      required
                      value={form.port}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          port: parseInt(e.target.value, 10) || (f.driver === 'radius' ? 3799 : 8728),
                        }))
                      }
                    />
                  </div>
                  {form.driver !== 'radius' && (
                    <>
                      <div className="field">
                        <label htmlFor="r-user">API Username</label>
                        <input
                          id="r-user"
                          type="text"
                          value={form.username}
                          onChange={(e) => setForm((f) => ({ ...f, username: e.target.value }))}
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="r-pass">
                          API Password {editing ? '(leave blank to keep existing)' : '(encrypted at rest)'}
                        </label>
                        <input
                          id="r-pass"
                          type="password"
                          autoComplete="new-password"
                          placeholder={editing?.hasPassword ? '•••••••• (unchanged)' : 'Enter router password'}
                          value={form.password}
                          onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
                        />
                      </div>
                    </>
                  )}
                  <div className="field">
                    <label htmlFor="r-radius-secret">
                      RADIUS Shared Secret{' '}
                      {editing?.hasRadiusSecret
                        ? '(leave blank to keep existing)'
                        : form.driver === 'radius'
                          ? '(required, write-only)'
                          : '(optional, write-only)'}
                    </label>
                    <input
                      id="r-radius-secret"
                      type="password"
                      autoComplete="new-password"
                      required={form.driver === 'radius' && !editing?.hasRadiusSecret}
                      placeholder={
                        editing?.hasRadiusSecret
                          ? '•••••••• (unchanged)'
                          : 'Enter RADIUS / CoA shared secret'
                      }
                      value={form.radiusSecret}
                      onChange={(e) => setForm((f) => ({ ...f, radiusSecret: e.target.value }))}
                    />
                    <span className="field-hint">Stored AES-256-GCM encrypted and synced to FreeRADIUS <code>nas</code>. Never displayed back.</span>
                  </div>
                </div>
              </div>

              {form.driver === 'mikrotik' && (
                <label className="toggle-card" htmlFor="r-tls">
                  <div>
                    <strong>Use API-SSL (TLS)</strong>
                    <p>Recommended for production MikroTik links (port 8729).</p>
                  </div>
                  <input
                    id="r-tls"
                    type="checkbox"
                    className="toggle-input"
                    checked={form.useTls}
                    onChange={(e) => setForm((f) => ({ ...f, useTls: e.target.checked }))}
                  />
                </label>
              )}

              <label className="toggle-card" htmlFor="r-active">
                <div>
                  <strong>Router Active</strong>
                  <p>
                    Deactivating stops polling and removes this NAS from the FreeRADIUS{' '}
                    <code>nas</code> table automatically.
                  </p>
                </div>
                <input
                  id="r-active"
                  type="checkbox"
                  className="toggle-input"
                  checked={form.isActive}
                  onChange={(e) => setForm((f) => ({ ...f, isActive: e.target.checked }))}
                />
              </label>

              <div className="modal-actions">
                <button type="button" className="btn btn-secondary" onClick={() => setModalOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={saveMutation.isPending}>
                  {saveMutation.isPending ? 'Saving...' : editing ? 'Save Changes' : 'Add Router'}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
