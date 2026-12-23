import { useState } from 'react';
import { BarChart3 } from 'lucide-react';
import type { DayRevenuePoint } from '../types/api';

export function RevenueChart({ days }: { days: DayRevenuePoint[] }) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const totalRevenue = days.reduce((sum, d) => sum + d.revenueKes, 0);
  const totalPayments = days.reduce((sum, d) => sum + d.successfulPayments, 0);

  if (days.length === 0 || (totalRevenue === 0 && totalPayments === 0)) {
    return (
      <div className="empty-state">
        <div className="empty-icon-wrap">
          <BarChart3 size={24} aria-hidden="true" />
        </div>
        <h4>No revenue in the last 7 days</h4>
        <p className="muted">
          Completed M-Pesa payments from the captive portal will populate this 7-day revenue chart automatically.
        </p>
      </div>
    );
  }

  const width = 720;
  const height = 230;
  const padLeft = 54;
  const padRight = 18;
  const padTop = 28;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxRevenue = Math.max(10, ...days.map((d) => d.revenueKes));
  const yMax = Math.ceil(maxRevenue / 50) * 50;
  const slotW = plotW / days.length;
  const barW = Math.min(54, Math.max(22, slotW * 0.56));
  const ticks = 4;

  const hovered = activeIndex !== null ? days[activeIndex] : null;

  return (
    <div className="chart-container">
      <div className="chart-caption">
        <span className="muted">
          {hovered
            ? `${hovered.label} (${hovered.date}): KES ${hovered.revenueKes.toLocaleString()} · ${hovered.successfulPayments} paid`
            : `7-day total: KES ${totalRevenue.toLocaleString()} across ${totalPayments} paid transactions`}
        </span>
      </div>

      <div className="chart-scroll">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="revenue-svg"
          role="img"
          aria-label="Daily revenue in KES over the last 7 days"
        >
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

          {days.map((day, idx) => {
            const barH = day.revenueKes > 0 ? Math.max(4, (day.revenueKes / yMax) * plotH) : 3;
            const x = padLeft + idx * slotW + (slotW - barW) / 2;
            const y = padTop + plotH - barH;
            const isSelected = activeIndex === idx;

            return (
              <g
                key={day.date}
                tabIndex={0}
                role="graphics-symbol"
                aria-label={`${day.label}: KES ${day.revenueKes}, ${day.successfulPayments} paid`}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseLeave={() => setActiveIndex(null)}
                onFocus={() => setActiveIndex(idx)}
                onBlur={() => setActiveIndex(null)}
                className="chart-bar-group"
              >
                <title>{`${day.label} (${day.date}): KES ${day.revenueKes.toLocaleString()} (${day.successfulPayments} paid)`}</title>
                <rect
                  x={x}
                  y={y}
                  width={barW}
                  height={barH}
                  rx={6}
                  className={
                    day.revenueKes > 0
                      ? isSelected
                        ? 'chart-bar active'
                        : 'chart-bar'
                      : 'chart-bar-zero'
                  }
                />
                {day.revenueKes > 0 && (
                  <text
                    x={x + barW / 2}
                    y={Math.max(15, y - 7)}
                    textAnchor="middle"
                    className="chart-val"
                  >
                    {day.revenueKes.toLocaleString()}
                  </text>
                )}
                <text x={x + barW / 2} y={height - 10} textAnchor="middle" className="chart-tick">
                  {day.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
