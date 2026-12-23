import { useQuery } from '@tanstack/react-query';
import { AlertCircle, RefreshCw, Server, ShieldAlert } from 'lucide-react';
import { ApiError, apiRequest } from '../lib/api';
import { useAuth } from '../lib/auth';
import type { ApiEnvelope, SystemInfo } from '../types/api';

export function SystemPage() {
  const { isOwner } = useAuth();

  const systemQuery = useQuery<SystemInfo>({
    queryKey: ['admin', 'system', 'info'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<SystemInfo>>('/api/admin/system/info');
      return res.data;
    },
    enabled: isOwner,
  });

  if (!isOwner) {
    return (
      <section className="card empty-state" role="alert">
        <div className="empty-icon-wrap danger">
          <ShieldAlert size={24} aria-hidden="true" />
        </div>
        <h2>Owner Access Required</h2>
        <p className="muted">
          This section is restricted to OWNER accounts. Contact your system owner if you need access.
        </p>
      </section>
    );
  }

  if (systemQuery.isLoading) {
    return (
      <div className="page-stack">
        <div className="page-header">
          <h1>System Posture</h1>
        </div>
        <div className="card skeleton-chart" aria-hidden="true" />
      </div>
    );
  }

  if (systemQuery.isError) {
    const msg =
      systemQuery.error instanceof ApiError
        ? systemQuery.error.message
        : 'Unable to load system posture.';
    return (
      <section className="card empty-state" role="alert">
        <div className="empty-icon-wrap danger">
          <AlertCircle size={24} aria-hidden="true" />
        </div>
        <h2>Failed to load system info</h2>
        <p className="muted">{msg}</p>
        <button type="button" className="btn btn-primary" onClick={() => void systemQuery.refetch()}>
          <RefreshCw size={15} aria-hidden="true" />
          <span>Retry</span>
        </button>
      </section>
    );
  }

  const info = systemQuery.data!;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>System Posture</h1>
          <p className="muted">OWNER-only runtime configuration &amp; operator access summary</p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void systemQuery.refetch()}
          disabled={systemQuery.isFetching}
        >
          <RefreshCw size={15} className={systemQuery.isFetching ? 'spin-icon' : ''} aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </div>

      <div className="two-col-grid">
        <section className="card section-card">
          <div className="card-header">
            <div className="title-with-icon">
              <Server size={18} aria-hidden="true" />
              <h2>Runtime Services</h2>
            </div>
          </div>
          <div className="card-body detail-list">
            <div className="detail-row">
              <span className="muted">Environment</span>
              <strong className="mono">{info.environment}</strong>
            </div>
            <div className="detail-row">
              <span className="muted">Router Driver</span>
              <strong className="mono">{info.routerDriver}</strong>
            </div>
            <div className="detail-row">
              <span className="muted">M-Pesa Environment</span>
              <strong className="mono">{info.mpesaEnv}</strong>
            </div>
            <div className="detail-row">
              <span className="muted">M-Pesa Credentials</span>
              <span className={`pill ${info.mpesaConfigured ? 'pill-paid' : 'pill-pending'}`}>
                {info.mpesaConfigured ? 'CONFIGURED' : 'NOT SET'}
              </span>
            </div>
            <div className="detail-row">
              <span className="muted">BullMQ Workers</span>
              <span className={`pill ${info.workersEnabled ? 'pill-active' : 'pill-failed'}`}>
                {info.workersEnabled ? 'ENABLED' : 'DISABLED'}
              </span>
            </div>
          </div>
        </section>

        <section className="card section-card">
          <div className="card-header">
            <h2>Access &amp; Portal Branding</h2>
          </div>
          <div className="card-body detail-list">
            <div className="detail-row">
              <span className="muted">Portal Brand Name</span>
              <strong>{info.portalBrandName}</strong>
            </div>
            <div className="detail-row">
              <span className="muted">Admin Session Timeout</span>
              <strong>{info.sessionTimeoutMinutes} minutes</strong>
            </div>
            <div className="detail-row">
              <span className="muted">Active Owner Accounts</span>
              <strong>{info.adminCounts.owners}</strong>
            </div>
            <div className="detail-row">
              <span className="muted">Active Staff Accounts</span>
              <strong>{info.adminCounts.staff}</strong>
            </div>
            <div className="detail-row">
              <span className="muted">Total Admin Accounts</span>
              <strong>
                {info.adminCounts.active} active / {info.adminCounts.total} total
              </strong>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
