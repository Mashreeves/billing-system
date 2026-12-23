import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error?.message || 'An unexpected interface error occurred.',
    };
  }

  componentDidCatch(error: Error) {
    console.error('Admin UI ErrorBoundary caught error:', error);
  }

  handleReload = () => {
    this.setState({ hasError: false, message: '' });
    window.location.reload();
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <main className="center-shell">
        <section className="card error-boundary-card" role="alert">
          <div className="empty-icon-wrap danger">
            <AlertTriangle size={28} aria-hidden="true" />
          </div>
          <h1>Something went wrong</h1>
          <p className="muted">{this.state.message}</p>
          <button type="button" className="btn btn-primary" onClick={this.handleReload}>
            <RotateCcw size={16} aria-hidden="true" />
            <span>Reload Dashboard</span>
          </button>
        </section>
      </main>
    );
  }
}
