import { useState } from 'react';
import { BarChart3, Flame, Package, TrendingUp, Users } from 'lucide-react';
import type { PackageSalesItem, PeakHoursRow, RevenueSeriesPoint } from '../types/api';

export function RevenueTimeSeriesChart({
  points,
  granularity,
}: {
  points: RevenueSeriesPoint[];
  granularity: 'hour' | 'day' | 'week';
}) {
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const totalRev = points.reduce((s, p) => s + p.revenueKes, 0);
  const totalPaid = points.reduce((s, p) => s + p.paidCount, 0);

  if (!points.length || (totalRev === 0 && totalPaid === 0)) {
    return (
      <div className="empty-state compact">
        <div className="empty-icon-wrap">
          <BarChart3 size={22} aria-hidden="true" />
        </div>
        <h4>No confirmed revenue in this period</h4>
        <p className="muted">
          Completed M-Pesa payments will populate this {granularity === 'hour' ? 'hourly' : granularity === 'week' ? 'weekly' : 'daily'} trend automatically.
        </p>
      </div>
    );
  }

  const width = 760;
  const height = 230;
  const padLeft = 56;
  const padRight = 16;
  const padTop = 26;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxRev = Math.max(10, ...points.map((p) => p.revenueKes));
  const yMax = Math.ceil(maxRev / 50) * 50;
  const slotW = plotW / points.length;
  const barW = Math.min(44, Math.max(8, slotW * 0.62));
  const ticks = 4;
  const labelEvery = points.length > 14 ? Math.ceil(points.length / 10) : 1;
  const hovered = activeIdx !== null ? points[activeIdx] : null;

  return (
    <div className="chart-container">
      <div className="chart-caption">
        <span className="muted">
          {hovered
            ? `${hovered.label}: KES ${hovered.revenueKes.toLocaleString()} · ${hovered.paidCount} paid · ${hovered.failedCount} failed`
            : `Period total: KES ${totalRev.toLocaleString()} across ${totalPaid.toLocaleString()} paid payments`}
        </span>
      </div>
      <div className="chart-scroll">
        <svg viewBox={`0 0 ${width} ${height}`} className="revenue-svg" role="img" aria-label="Revenue over time in KES">
          {Array.from({ length: ticks + 1 }, (_, i) => {
            const frac = i / ticks;
            const y = padTop + plotH - frac * plotH;
            const val = Math.round(yMax * frac);
            return (
              <g key={i}>
                <line
                  x1={padLeft}
                  x2={width - padRight}
                  y1={y}
                  y2={y}
                  className={i === 0 ? 'chart-axis' : 'chart-grid'}
                />
                <text x={padLeft - 8} y={y + 4} textAnchor="end" className="chart-tick">
                  {val.toLocaleString()}
                </text>
              </g>
            );
          })}
          {points.map((pt, idx) => {
            const barH = pt.revenueKes > 0 ? Math.max(4, (pt.revenueKes / yMax) * plotH) : 2;
            const x = padLeft + idx * slotW + (slotW - barW) / 2;
            const y = padTop + plotH - barH;
            const selected = activeIdx === idx;
            const showLabel = idx % labelEvery === 0 || idx === points.length - 1;
            return (
              <g
                key={pt.key}
                tabIndex={0}
                className="chart-bar-group"
                onMouseEnter={() => setActiveIdx(idx)}
                onMouseLeave={() => setActiveIdx(null)}
                onFocus={() => setActiveIdx(idx)}
                onBlur={() => setActiveIdx(null)}
              >
                <title>{`${pt.label}: KES ${pt.revenueKes.toLocaleString()} (${pt.paidCount} paid)`}</title>
                <rect
                  x={x}
                  y={y}
                  width={barW}
                  height={barH}
                  rx={4}
                  className={pt.revenueKes > 0 ? (selected ? 'chart-bar active' : 'chart-bar') : 'chart-bar-zero'}
                />
                {showLabel && (
                  <text x={x + barW / 2} y={height - 10} textAnchor="middle" className="chart-tick">
                    {pt.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

export function SalesByPackageChart({ items }: { items: PackageSalesItem[] }) {
  if (!items.length) {
    return (
      <div className="empty-state compact">
        <div className="empty-icon-wrap">
          <Package size={20} aria-hidden="true" />
        </div>
        <h4>No package sales yet</h4>
        <p className="muted">Paid purchases grouped by WiFi package will appear here.</p>
      </div>
    );
  }

  const maxRev = Math.max(1, ...items.map((i) => i.revenueKes));
  const rowH = 38;
  const height = items.length * rowH + 16;
  const width = 460;
  const labelW = 148;
  const barMaxW = 210;

  return (
    <div className="chart-scroll">
      <svg viewBox={`0 0 ${width} ${height}`} className="pkg-svg" role="img" aria-label="Sales by WiFi package">
        {items.map((item, idx) => {
          const y = 10 + idx * rowH;
          const w = Math.max(6, Math.round((item.revenueKes / maxRev) * barMaxW));
          return (
            <g key={item.packageId}>
              <title>{`${item.name} (${item.code}): KES ${item.revenueKes.toLocaleString()} · ${item.count} sales (${item.sharePercent}%)`}</title>
              <text x={0} y={y + 15} className="chart-val">
                {item.name.length > 20 ? `${item.name.slice(0, 19)}…` : item.name}
              </text>
              <text x={0} y={y + 28} className="chart-tick">
                {item.count} paid · {item.sharePercent}%
              </text>
              <rect x={labelW} y={y + 6} width={barMaxW} height={14} rx={7} className="chart-track" />
              <rect x={labelW} y={y + 6} width={w} height={14} rx={7} className="chart-bar" />
              <text x={labelW + barMaxW + 10} y={y + 17} className="chart-val">
                KES {item.revenueKes.toLocaleString()}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function PaymentFunnelChart({
  funnel,
}: {
  funnel: {
    stkStarted: number;
    paid: number;
    connected: number;
    paidRatePercent: number;
    connectedRatePercent: number;
  };
}) {
  if (funnel.stkStarted === 0 && funnel.paid === 0 && funnel.connected === 0) {
    return (
      <div className="empty-state compact">
        <div className="empty-icon-wrap">
          <TrendingUp size={20} aria-hidden="true" />
        </div>
        <h4>No checkout funnel activity</h4>
        <p className="muted">Tracks STK Prompts started → Confirmed Paid → Connected on router.</p>
      </div>
    );
  }

  const base = Math.max(1, funnel.stkStarted, funnel.paid, funnel.connected);
  const stages = [
    { label: 'STK Started', value: funnel.stkStarted, sub: '100%', cls: 'funnel-bar-1' },
    { label: 'Paid (M-Pesa)', value: funnel.paid, sub: `${funnel.paidRatePercent}% of started`, cls: 'funnel-bar-2' },
    { label: 'Connected', value: funnel.connected, sub: `${funnel.connectedRatePercent}% of paid`, cls: 'funnel-bar-3' },
  ];

  const width = 440;
  const height = 148;
  const barX = 118;
  const maxW = 225;

  return (
    <div className="chart-scroll">
      <svg viewBox={`0 0 ${width} ${height}`} className="pkg-svg" role="img" aria-label="Payment conversion funnel">
        {stages.map((st, idx) => {
          const y = 12 + idx * 44;
          const w = st.value > 0 ? Math.max(10, Math.round((st.value / base) * maxW)) : 4;
          return (
            <g key={st.label}>
              <text x={0} y={y + 15} className="chart-val">{st.label}</text>
              <text x={0} y={y + 29} className="chart-tick">{st.sub}</text>
              <rect x={barX} y={y + 6} width={maxW} height={18} rx={9} className="chart-track" />
              <rect x={barX} y={y + 6} width={w} height={18} rx={9} className={st.cls} />
              <text x={barX + maxW + 10} y={y + 19} className="chart-val">
                {st.value.toLocaleString()}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function NewVsReturningChart({
  data,
}: {
  data: {
    newCustomers: number;
    returningCustomers: number;
    newRevenueKes: number;
    returningRevenueKes: number;
  };
}) {
  const totalCustomers = data.newCustomers + data.returningCustomers;
  if (totalCustomers === 0) {
    return (
      <div className="empty-state compact">
        <div className="empty-icon-wrap">
          <Users size={20} aria-hidden="true" />
        </div>
        <h4>No paying customers in this range</h4>
        <p className="muted">Compares first-time WiFi buyers against returning customers.</p>
      </div>
    );
  }

  const newPct = Math.round((data.newCustomers / totalCustomers) * 100);
  const retPct = 100 - newPct;
  const width = 400;
  const newW = Math.round((data.newCustomers / totalCustomers) * width);

  return (
    <div className="nvr-stack">
      <svg viewBox={`0 0 ${width} 26`} className="nvr-svg" role="img" aria-label={`New ${newPct}% vs Returning ${retPct}%`}>
        <rect x={0} y={4} width={width} height={18} rx={9} className="chart-track" />
        {newW > 0 && <rect x={0} y={4} width={newW} height={18} rx={9} className="chart-bar" />}
        {width - newW > 0 && (
          <rect x={newW} y={4} width={width - newW} height={18} rx={newW === 0 ? 9 : 4} className="funnel-bar-1" />
        )}
      </svg>
      <div className="nvr-legend">
        <div className="nvr-item">
          <span className="legend-dot dot-green" aria-hidden="true" />
          <div>
            <strong>New Customers: {data.newCustomers.toLocaleString()} ({newPct}%)</strong>
            <div className="muted">KES {data.newRevenueKes.toLocaleString()}</div>
          </div>
        </div>
        <div className="nvr-item">
          <span className="legend-dot dot-blue" aria-hidden="true" />
          <div>
            <strong>Returning: {data.returningCustomers.toLocaleString()} ({retPct}%)</strong>
            <div className="muted">KES {data.returningRevenueKes.toLocaleString()}</div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function PeakHoursHeatmap({
  rows,
  maxCount,
}: {
  rows: PeakHoursRow[];
  maxCount: number;
}) {
  if (maxCount === 0) {
    return (
      <div className="empty-state compact">
        <div className="empty-icon-wrap">
          <Flame size={20} aria-hidden="true" />
        </div>
        <h4>No hourly activity yet</h4>
        <p className="muted">Shows busiest days and hours (East Africa Time) as payments arrive.</p>
      </div>
    );
  }

  const cellW = 24;
  const cellH = 22;
  const gap = 3;
  const padLeft = 40;
  const padTop = 22;
  const width = padLeft + 24 * (cellW + gap) + 6;
  const height = padTop + rows.length * (cellH + gap) + 8;

  const levelClass = (count: number) => {
    if (count <= 0) return 'heat-0';
    const ratio = count / maxCount;
    if (ratio >= 0.75) return 'heat-4';
    if (ratio >= 0.5) return 'heat-3';
    if (ratio >= 0.25) return 'heat-2';
    return 'heat-1';
  };

  return (
    <div className="chart-scroll">
      <svg viewBox={`0 0 ${width} ${height}`} className="heatmap-svg" role="img" aria-label="Peak hours heatmap by day of week and hour (EAT)">
        {Array.from({ length: 24 }, (_, hr) =>
          hr % 2 === 0 ? (
            <text
              key={hr}
              x={padLeft + hr * (cellW + gap) + cellW / 2}
              y={14}
              textAnchor="middle"
              className="chart-tick"
            >
              {String(hr).padStart(2, '0')}
            </text>
          ) : null,
        )}
        {rows.map((row, rIdx) => {
          const y = padTop + rIdx * (cellH + gap);
          return (
            <g key={row.dayLabel}>
              <text x={padLeft - 8} y={y + 15} textAnchor="end" className="chart-tick">
                {row.dayLabel}
              </text>
              {row.hours.map((count, hr) => {
                const x = padLeft + hr * (cellW + gap);
                return (
                  <rect
                    key={hr}
                    x={x}
                    y={y}
                    width={cellW}
                    height={cellH}
                    rx={4}
                    className={levelClass(count)}
                  >
                    <title>{`${row.dayLabel} ${String(hr).padStart(2, '0')}:00 EAT — ${count} paid`}</title>
                  </rect>
                );
              })}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
