import React, { useMemo, useState } from 'react';
import { CheckCircle2, Circle, Lock } from 'lucide-react';
import { ApiError, apiRequest } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from './ToastProvider';

interface PasswordRule {
  label: string;
  met: boolean;
}

export function evaluatePasswordStrength(password: string): PasswordRule[] {
  return [
    { label: 'At least 10 characters', met: password.length >= 10 },
    { label: 'One uppercase letter (A–Z)', met: /[A-Z]/.test(password) },
    { label: 'One lowercase letter (a–z)', met: /[a-z]/.test(password) },
    { label: 'One number (0–9)', met: /\d/.test(password) },
    { label: 'One special character (!@#$...)', met: /[^A-Za-z0-9]/.test(password) },
  ];
}

export function PasswordChangeForm({
  onSuccess,
  submitLabel = 'Update Password',
}: {
  onSuccess?: () => void;
  submitLabel?: string;
}) {
  const { refreshSession } = useAuth();
  const { notify } = useToast();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const rules = useMemo(() => evaluatePasswordStrength(newPassword), [newPassword]);
  const allRulesMet = rules.every((r) => r.met);
  const matchesConfirm = newPassword.length > 0 && newPassword === confirmPassword;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setError('');

    if (!currentPassword) {
      setError('Enter your current password.');
      return;
    }
    if (!allRulesMet) {
      setError('Your new password does not meet all strength requirements below.');
      return;
    }
    if (newPassword === currentPassword) {
      setError('Your new password must be different from your current password.');
      return;
    }
    if (!matchesConfirm) {
      setError('New password and confirmation do not match.');
      return;
    }

    setSubmitting(true);
    try {
      await apiRequest('/api/admin/auth/change-password', {
        method: 'POST',
        body: { currentPassword, newPassword },
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      await refreshSession();
      notify({
        title: 'Password updated',
        description: 'Your new admin password is active immediately.',
        variant: 'success',
      });
      onSuccess?.();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Unable to update password.';
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="form-stack" onSubmit={handleSubmit} noValidate>
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      <div className="field">
        <label htmlFor="current-password">Current Password</label>
        <input
          id="current-password"
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          required
        />
      </div>

      <div className="field">
        <label htmlFor="new-password">New Password</label>
        <input
          id="new-password"
          type="password"
          autoComplete="new-password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          required
        />
      </div>

      <ul className="password-rules" aria-label="Password strength requirements">
        {rules.map((rule) => (
          <li key={rule.label} className={rule.met ? 'rule-met' : 'rule-pending'}>
            {rule.met ? (
              <CheckCircle2 size={15} aria-hidden="true" />
            ) : (
              <Circle size={15} aria-hidden="true" />
            )}
            <span>{rule.label}</span>
          </li>
        ))}
      </ul>

      <div className="field">
        <label htmlFor="confirm-password">Confirm New Password</label>
        <input
          id="confirm-password"
          type="password"
          autoComplete="new-password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          required
        />
      </div>

      <button
        type="submit"
        className="btn btn-primary"
        disabled={submitting || !allRulesMet || !matchesConfirm || !currentPassword}
      >
        <Lock size={16} aria-hidden="true" />
        <span>{submitting ? 'Updating...' : submitLabel}</span>
      </button>
    </form>
  );
}
