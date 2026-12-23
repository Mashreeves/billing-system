import { Navigate, useNavigate } from 'react-router-dom';
import { LogOut, ShieldAlert } from 'lucide-react';
import { PasswordChangeForm } from '../components/PasswordChangeForm';
import { useAuth } from '../lib/auth';

export function ChangePasswordPage() {
  const { admin, isAuthenticated, mustChangePassword, logout } = useAuth();
  const navigate = useNavigate();

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  if (!mustChangePassword) {
    return <Navigate to="/security" replace />;
  }

  return (
    <main className="center-shell">
      <section className="card auth-card auth-card-wide">
        <div className="auth-brand">
          <div className="brand-mark warning" aria-hidden="true">
            <ShieldAlert size={22} />
          </div>
          <div>
            <h1>Change Default Password</h1>
            <p className="muted">
              Signed in as <strong>{admin?.email}</strong>. You must set a strong personal password
              before accessing the operations dashboard.
            </p>
          </div>
        </div>

        <PasswordChangeForm
          submitLabel="Set New Password & Continue"
          onSuccess={() => navigate('/', { replace: true })}
        />

        <div className="auth-footer">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={async () => {
              await logout();
              navigate('/login', { replace: true });
            }}
          >
            <LogOut size={15} aria-hidden="true" />
            <span>Sign out</span>
          </button>
        </div>
      </section>
    </main>
  );
}
