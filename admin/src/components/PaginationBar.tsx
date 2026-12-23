import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { PaginationMeta } from '../types/api';

export function PaginationBar({
  meta,
  onPageChange,
}: {
  meta?: PaginationMeta;
  onPageChange: (nextPage: number) => void;
}) {
  if (!meta || meta.total === 0) return null;
  const page = Math.max(1, meta.page || 1);
  const totalPages = Math.max(1, meta.totalPages || 1);
  const start = (page - 1) * meta.limit + 1;
  const end = Math.min(meta.total, page * meta.limit);

  return (
    <div className="pagination-bar">
      <span className="muted">
        Showing <strong>{start}</strong>–<strong>{end}</strong> of{' '}
        <strong>{meta.total.toLocaleString()}</strong>
      </span>
      <div className="pagination-actions">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          <ChevronLeft size={15} aria-hidden="true" />
          <span>Previous</span>
        </button>
        <span className="muted mono">
          Page {page} / {totalPages}
        </span>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          <span>Next</span>
          <ChevronRight size={15} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
