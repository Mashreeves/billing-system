import React, { useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { LogIn, Moon, Sun, Wifi } from 'lucide-react';
import { ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useTheme } from '../lib/theme';
import { useToast } from '../components/ToastProvider';

export function sanitizeInternalPath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') return '/';
  const trimmed = rawPath.trim();
  // Reject protocol-relative URLs (//evil.com), backslashes (\evil.com), control chars/tabs, or non-root paths
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    /[\\\t\r\n]/.test(trimmed) ||
    trimmed === '/login'
  ) {
    return '/';
  }
  return trimmed;
}

export function LoginPage() {
  const { isAuthenticated, mustChangePassword, login } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { notify } = useToast();
  const navigate = useNavigate();
  const location = useLocation();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const fromPath = sanitizeInternalPath((location.state as { from?: string } | null)?.from);

  if (isAuthenticated) {
    return <Navigate to={mustChangePassword ? '/change-password' : fromPath} replace />;
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setError('');

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setError('Enter both your admin email and password.');
      return;
    }

    setSubmitting(true);
    try {
      const signedIn = await login(trimmedEmail, password);
      setPassword('');
      if (signedIn.mustChangePassword || signedIn.usingDefaultPassword) {
        notify({
          title: 'Password change required',
          description: 'Replace the default seed password before continuing.',
          variant: 'info',
        });
        navigate('/change-password', { replace: true });
      } else {
        notify({ title: `Welcome back, ${signedIn.name}`, variant: 'success' });
        navigate(fromPath === '/login' ? '/' : fromPath, { replace: true });
      }
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Unable to sign in right now.';
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="center-shell">
      <div className="login-topbar">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={toggleTheme}
          aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
        >
          {theme === 'dark' ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
          <span>{theme === 'dark' ? 'Light Mode' : 'Dark Mode'}</span>
        </button>
      </div>

      <section className="card auth-card auth-card-split">
        <div className="auth-header">
          <div className="auth-brand">
            <div className="brand-mark" aria-hidden="true">
              <Wifi size={20} strokeWidth={1.75} />
            </div>
            <div>
              <h1>WiFi Billing Admin</h1>
              <p className="muted">Sign in to your operator console.</p>
            </div>
          </div>
        </div>

        <div className="auth-body">
          {error && (
            <div className="alert alert-error" role="alert">
              {error}
            </div>
          )}

          <form className="form-stack" onSubmit={handleSubmit} noValidate>
            <div className="field">
              <label htmlFor="login-email">Email Address</label>
              <input
                id="login-email"
                type="email"
                autoComplete="username"
                placeholder="admin@wifibilling.local"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="login-password">Password</label>
              <input
                id="login-password"
                type="password"
                autoComplete="current-password"
                placeholder="Enter your password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>

            <button type="submit" className="btn btn-primary btn-full" disabled={submitting}>
              <LogIn size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>{submitting ? 'Signing in...' : 'Sign In'}</span>
            </button>
          </form>

          <div className="auth-footer">
            <a href="/portal">Open Customer Captive Portal</a>
          </div>
        </div>
      </section>
    </main>
  );
}
