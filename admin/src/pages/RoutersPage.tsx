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
  driver: 'mock' | 'mikrotik';
  host: string;
  port: number;
  username: string;
  password: string;
  useTls: boolean;
  hotspotServer: string;
  location: string;
  isActive: boolean;
}

const EMPTY_FORM: RouterFormState = {
  name: '',
  driver: 'mikrotik',
  host: '192.168.88.1',
  port: 8728,
  username: 'billing-api',
  password: '',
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
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        driver: form.driver,
        host: form.host.trim(),
        port: Number(form.port),
        username: form.username.trim() || null,
        useTls: form.useTls,
        hotspotServer: form.hotspotServer.trim() || 'all',
        location: form.location.trim() || null,
        isActive: form.isActive,
      };
      if (form.password.trim()) {
        payload.password = form.password;
      }
      if (editing) {
        return apiRequest(`/api/admin/routers/${editing.id}`, { method: 'PATCH', body: payload });
      }
      return apiRequest('/api/admin/routers', { method: 'POST', body: payload });
    },
    onSuccess: () => {
      notify({
        title: editing ? 'Router updated' : 'Router added',
        description: 'Credentials are stored encrypted (AES-256-GCM) and never returned by the API.',
        variant: 'success',
      });
      setModalOpen(false);
      setEditing(null);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'routers'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
    },
    onError: (err) => {
      notify({
        title: 'Save failed',
        description: err instanceof ApiError ? err.message : 'Check router details and try again.',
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
    setForm(EMPTY_FORM);
    setModalOpen(true);
  };

  const openEdit = (r: AdminRouterRow) => {
    setEditing(r);
    setForm({
      name: r.name,
      driver: r.driver,
      host: r.host,
      port: r.port,
      username: r.username || '',
      password: '',
      useTls: r.useTls,
      hotspotServer: r.hotspotServer,
      location: r.location || '',
      isActive: r.isActive,
    });
    setModalOpen(true);
  };

  const routers = routersQuery.data ?? [];

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Routers</h1>
          <p className="muted">
            Manage MikroTik and mock routers with encrypted credentials and live connectivity checks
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
                  <th>Name / Location</th>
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
                      <strong>{r.name}</strong>
                      <div className="muted">{r.location || r.hotspotServer}</div>
                    </td>
                    <td className="mono">{r.driver}</td>
                    <td className="mono">
                      {r.host}:{r.port} {r.useTls ? '(TLS)' : ''}
                      <div className="muted">
                        {r.username || 'no user'} · {r.hasPassword ? 'password encrypted' : 'no password'}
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
                          className="btn btn-primary btn-sm"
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
                saveMutation.mutate();
              }}
            >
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
                    onChange={(e) =>
                      setForm((f) => ({
                        ...f,
                        driver: e.target.value === 'mock' ? 'mock' : 'mikrotik',
                      }))
                    }
                  >
                    <option value="mikrotik">mikrotik (RouterOS API)</option>
                    <option value="mock">mock (Local Dev Simulator)</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="r-host">Host / IP Address</label>
                  <input
                    id="r-host"
                    type="text"
                    required
                    value={form.host}
                    onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label htmlFor="r-port">API Port (8728 plain / 8729 TLS)</label>
                  <input
                    id="r-port"
                    type="number"
                    min={1}
                    max={65535}
                    required
                    value={form.port}
                    onChange={(e) => setForm((f) => ({ ...f, port: parseInt(e.target.value, 10) || 8728 }))}
                  />
                </div>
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
