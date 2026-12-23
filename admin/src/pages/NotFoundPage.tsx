import { Link } from 'react-router-dom';
import { ArrowLeft, FileQuestion } from 'lucide-react';
import { useAuth } from '../lib/auth';

export function NotFoundPage() {
  const { isAuthenticated } = useAuth();

  return (
    <section className="card empty-state not-found-card">
      <div className="empty-icon-wrap">
        <FileQuestion size={28} aria-hidden="true" />
      </div>
      <h1>404 — Page Not Found</h1>
      <p className="muted">The admin page you requested does not exist or has been moved.</p>
      <Link to={isAuthenticated ? '/' : '/login'} className="btn btn-primary">
        <ArrowLeft size={16} aria-hidden="true" />
        <span>{isAuthenticated ? 'Back to Overview' : 'Go to Sign In'}</span>
      </Link>
    </section>
  );
}
