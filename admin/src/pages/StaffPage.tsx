import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  KeyRound,
  Plus,
  Power,
  RefreshCw,
  ShieldAlert,
  UserCog,
  X,
} from 'lucide-react';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import { useAuth } from '../lib/auth';
import type { ApiEnvelope, StaffAccountRow } from '../types/api';

function formatDateTime(iso: string | null) {
  if (!iso) return 'Never';
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function StaffPage() {
  const { admin: currentAdmin, isOwner } = useAuth();
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'STAFF' | 'OWNER'>('STAFF');
  const [password, setPassword] = useState('');

  const [resetTarget, setResetTarget] = useState<StaffAccountRow | null>(null);
  const [resetPassword, setResetPassword] = useState('');

  const staffQuery = useQuery<StaffAccountRow[]>({
    queryKey: ['admin', 'staff'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<StaffAccountRow[]>>('/api/admin/staff');
      return res.data;
    },
    enabled: isOwner,
  });

  const createMutation = useMutation({
    mutationFn: () =>
      apiRequest('/api/admin/staff', {
        method: 'POST',
        body: {
          name: name.trim(),
          email: email.trim().toLowerCase(),
          role,
          password,
          mustChangePassword: true,
        },
      }),
    onSuccess: () => {
      notify({
        title: 'Staff account created',
        description: 'They will be prompted to set a personal password on first sign-in.',
        variant: 'success',
      });
      setCreateOpen(false);
      setName('');
      setEmail('');
      setRole('STAFF');
      setPassword('');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'staff'] });
    },
    onError: (err) => {
      notify({
        title: 'Could not create staff',
        description: err instanceof ApiError ? err.message : 'Check account details and password rules.',
        variant: 'error',
      });
    },
  });

  const toggleActiveMutation = useMutation({
    mutationFn: (member: StaffAccountRow) =>
      apiRequest(`/api/admin/staff/${member.id}`, {
        method: 'PATCH',
        body: { isActive: !member.isActive },
      }),
    onSuccess: () => {
      notify({ title: 'Staff status updated', variant: 'success' });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'staff'] });
    },
    onError: (err) => {
      notify({
        title: 'Update failed',
        description: err instanceof ApiError ? err.message : 'Unable to update staff account.',
        variant: 'error',
      });
    },
  });

  const resetPasswordMutation = useMutation({
    mutationFn: ({ id, newPassword }: { id: string; newPassword: string }) =>
      apiRequest(`/api/admin/staff/${id}/reset-password`, {
        method: 'POST',
        body: { newPassword },
      }),
    onSuccess: () => {
      notify({
        title: 'Password reset',
        description: 'The user must change this temporary password on next sign-in.',
        variant: 'success',
      });
      setResetTarget(null);
      setResetPassword('');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'staff'] });
    },
    onError: (err) => {
      notify({
        title: 'Reset failed',
        description: err instanceof ApiError ? err.message : 'Password must meet strength requirements.',
        variant: 'error',
      });
    },
  });

  if (!isOwner) {
    return (
      <section className="card empty-state" role="alert">
        <div className="empty-icon-wrap danger">
          <ShieldAlert size={24} aria-hidden="true" />
        </div>
        <h2>Owner Access Required</h2>
        <p className="muted">Staff management is restricted to OWNER accounts.</p>
      </section>
    );
  }

  const staff = staffQuery.data ?? [];

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Staff Management</h1>
          <p className="muted">
            OWNER-only operator management: create accounts, deactivate access, and force password resets
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void staffQuery.refetch()}
            disabled={staffQuery.isFetching}
          >
            <RefreshCw size={15} className={staffQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Refresh</span>
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreateOpen(true)}>
            <Plus size={15} aria-hidden="true" />
            <span>Add Staff</span>
          </button>
        </div>
      </div>

      <section className="card section-card">
        {staffQuery.isLoading ? (
          <div className="card-body">
            <div className="skeleton-card" aria-hidden="true" />
          </div>
        ) : staffQuery.isError ? (
          <div className="card-body">
            <div className="alert alert-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />{' '}
              {staffQuery.error instanceof ApiError ? staffQuery.error.message : 'Failed to load staff.'}
            </div>
          </div>
        ) : staff.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon-wrap">
              <UserCog size={22} aria-hidden="true" />
            </div>
            <h4>No admin accounts found</h4>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Name / Email</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Password</th>
                  <th>Last Login</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {staff.map((m) => {
                  const isSelf = currentAdmin?.id === m.id;
                  return (
                    <tr key={m.id}>
                      <td>
                        <strong>{m.name}</strong> {isSelf && <span className="muted">(You)</span>}
                        <div className="muted mono">{m.email}</div>
                      </td>
                      <td>
                        <span className={`role-pill role-${m.effectiveRole.toLowerCase()}`}>
                          {m.effectiveRole}
                        </span>
                      </td>
                      <td>
                        <span className={`pill ${m.isActive ? 'pill-active' : 'pill-failed'}`}>
                          {m.isActive ? 'ACTIVE' : 'DISABLED'}
                        </span>
                      </td>
                      <td>
                        {m.mustChangePassword ? (
                          <span className="pill pill-pending">Rotation Required</span>
                        ) : (
                          <span className="muted">Standard</span>
                        )}
                      </td>
                      <td>{formatDateTime(m.lastLoginAt)}</td>
                      <td>
                        <div className="row-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => {
                              setResetTarget(m);
                              setResetPassword('');
                            }}
                          >
                            <KeyRound size={14} aria-hidden="true" />
                            <span>Reset Password</span>
                          </button>
                          <button
                            type="button"
                            className={`btn btn-sm ${m.isActive ? 'btn-danger' : 'btn-primary'}`}
                            disabled={isSelf || toggleActiveMutation.isPending}
                            title={isSelf ? 'You cannot deactivate your own account' : undefined}
                            onClick={() => toggleActiveMutation.mutate(m)}
                          >
                            <Power size={14} aria-hidden="true" />
                            <span>{m.isActive ? 'Deactivate' : 'Reactivate'}</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Create Staff Modal */}
      <Dialog.Root open={createOpen} onOpenChange={setCreateOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="modal-card" aria-describedby={undefined}>
            <div className="modal-header">
              <Dialog.Title>Create Operator Account</Dialog.Title>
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
                createMutation.mutate();
              }}
            >
              <div className="field">
                <label htmlFor="st-name">Full Name</label>
                <input
                  id="st-name"
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="st-email">Email Address</label>
                <input
                  id="st-email"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="st-role">Role</label>
                <select
                  id="st-role"
                  className="inline-select"
                  value={role}
                  onChange={(e) => setRole(e.target.value === 'OWNER' ? 'OWNER' : 'STAFF')}
                >
                  <option value="STAFF">STAFF (Operations, read-only Pricing)</option>
                  <option value="OWNER">OWNER (Full access including Pricing, Audit, Staff)</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="st-pass">Temporary Password (10+ chars, upper, lower, number, symbol)</label>
                <input
                  id="st-pass"
                  type="password"
                  required
                  minLength={10}
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <div className="modal-actions">
                <button type="button" className="btn btn-secondary" onClick={() => setCreateOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={createMutation.isPending}>
                  {createMutation.isPending ? 'Creating...' : 'Create Account'}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Reset Password Modal */}
      <Dialog.Root open={Boolean(resetTarget)} onOpenChange={(open) => !open && setResetTarget(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="drawer-overlay" />
          <Dialog.Content className="modal-card" aria-describedby={undefined}>
            <div className="modal-header">
              <Dialog.Title>Reset Password</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="icon-btn" aria-label="Close modal">
                  <X size={18} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            {resetTarget && (
              <form
                className="form-stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  resetPasswordMutation.mutate({
                    id: resetTarget.id,
                    newPassword: resetPassword,
                  });
                }}
              >
                <p className="muted">
                  Set a new strong temporary password for <strong>{resetTarget.email}</strong>. They will be
                  forced to change it upon signing in.
                </p>
                <div className="field">
                  <label htmlFor="rst-pass">New Temporary Password</label>
                  <input
                    id="rst-pass"
                    type="password"
                    required
                    minLength={10}
                    autoComplete="new-password"
                    value={resetPassword}
                    onChange={(e) => setResetPassword(e.target.value)}
                  />
                </div>
                <div className="modal-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setResetTarget(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={resetPassword.length < 10 || resetPasswordMutation.isPending}
                  >
                    {resetPasswordMutation.isPending ? 'Resetting...' : 'Reset Password'}
                  </button>
                </div>
              </form>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
