import { ShieldCheck } from 'lucide-react';
import { PasswordChangeForm } from '../components/PasswordChangeForm';
import { useAuth } from '../lib/auth';

export function SecurityPage() {
  const { admin, sessionExpiresAt } = useAuth();

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Account &amp; Security</h1>
          <p className="muted">Manage your operator session and password strength</p>
        </div>
      </div>

      <div className="two-col-grid">
        <section className="card section-card">
          <div className="card-header">
            <div className="title-with-icon">
              <ShieldCheck size={18} aria-hidden="true" />
              <h2>Signed-In Operator</h2>
            </div>
          </div>
          <div className="card-body detail-list">
            <div className="detail-row">
              <span className="muted">Name</span>
              <strong>{admin?.name || '—'}</strong>
            </div>
            <div className="detail-row">
              <span className="muted">Email</span>
              <strong className="mono">{admin?.email || '—'}</strong>
            </div>
            <div className="detail-row">
              <span className="muted">Access Role</span>
              <span className={`role-pill role-${(admin?.effectiveRole || 'staff').toLowerCase()}`}>
                {admin?.effectiveRole || 'STAFF'}
              </span>
            </div>
            <div className="detail-row">
              <span className="muted">Session Auth</span>
              <strong>httpOnly Cookie + CSRF Protection</strong>
            </div>
            <div className="detail-row">
              <span className="muted">Session Expires</span>
              <strong>
                {sessionExpiresAt
                  ? new Date(sessionExpiresAt).toLocaleString([], {
                      month: 'short',
                      day: '2-digit',
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : 'Active'}
              </strong>
            </div>
          </div>
        </section>

        <section className="card section-card">
          <div className="card-header">
            <h2>Change Password</h2>
          </div>
          <div className="card-body">
            <PasswordChangeForm />
          </div>
        </section>
      </div>
    </div>
  );
}
