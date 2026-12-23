import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, History, Lock, RefreshCw, RotateCcw, Save } from 'lucide-react';
import { useToast } from '../components/ToastProvider';
import { ApiError, apiRequest } from '../lib/api';
import { useAuth } from '../lib/auth';
import type {
  AdminPackagePricing,
  AdminPricingOverview,
  ApiEnvelope,
  PricingMode,
  PricingSettings,
} from '../types/api';

interface PackageDraft {
  id: string;
  pricingMode: PricingMode;
  discountPercent: number;
  priceKes: number;
}

function calcHourlyKes(
  durationMinutes: number,
  baseHourlyRateKes: number,
  discountPercent: number,
  roundingStepKes: number,
  minimumChargeKes: number,
): number {
  const step = roundingStepKes === 5 || roundingStepKes === 10 ? roundingStepKes : 1;
  const minCharge = Math.max(1, Math.round(minimumChargeKes || 1));
  const rate = Math.max(1, Number(baseHourlyRateKes || 1));
  const discount = Math.min(99, Math.max(0, Number(discountPercent || 0)));
  const raw = rate * (durationMinutes / 60) * (1 - discount / 100);
  const rounded = Math.round(raw / step) * step;
  return Math.max(1, minCharge, Math.round(rounded));
}

function calcPackagePreview(pkg: AdminPackagePricing, draft: PackageDraft, settings: PricingSettings): number {
  if (draft.pricingMode === 'FIXED') {
    return Math.max(1, Math.round(Number(draft.priceKes || 1)));
  }
  return calcHourlyKes(
    pkg.durationMinutes,
    settings.baseHourlyRateKes,
    draft.discountPercent,
    settings.roundingStepKes,
    settings.minimumChargeKes,
  );
}

function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 1 ? '24 Hours' : `${days} Days`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? '1 Hour' : `${hours} Hours`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function formatSpeed(kbps: number): string {
  if (kbps >= 1024) {
    const mbps = kbps / 1024;
    return `${Number.isInteger(mbps) ? mbps : mbps.toFixed(1)} Mbps`;
  }
  return `${kbps} Kbps`;
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatJsonSummary(obj: Record<string, unknown>): string {
  return Object.entries(obj)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(', ');
}

export function PricingPage() {
  const { isOwner } = useAuth();
  const { notify } = useToast();
  const queryClient = useQueryClient();

  const pricingQuery = useQuery({
    queryKey: ['admin-pricing'],
    queryFn: async () => {
      const res = await apiRequest<ApiEnvelope<AdminPricingOverview>>('/api/admin/pricing');
      return res.data;
    },
  });

  const [settingsDraft, setSettingsDraft] = useState<PricingSettings | null>(null);
  const [pkgDrafts, setPkgDrafts] = useState<Record<string, PackageDraft>>({});

  useEffect(() => {
    if (!pricingQuery.data) return;
    setSettingsDraft(pricingQuery.data.settings);
    const map: Record<string, PackageDraft> = {};
    for (const pkg of pricingQuery.data.packages) {
      map[pkg.id] = {
        id: pkg.id,
        pricingMode: pkg.pricingMode,
        discountPercent: pkg.discountPercent,
        priceKes: pkg.priceKes,
      };
    }
    setPkgDrafts(map);
  }, [pricingQuery.data]);

  const previewRows = useMemo(() => {
    if (!pricingQuery.data || !settingsDraft) return [];
    return pricingQuery.data.packages.map((pkg) => {
      const draft: PackageDraft = pkgDrafts[pkg.id] || {
        id: pkg.id,
        pricingMode: pkg.pricingMode,
        discountPercent: pkg.discountPercent,
        priceKes: pkg.priceKes,
      };
      const previewPriceKes = calcPackagePreview(pkg, draft, settingsDraft);
      const changed =
        draft.pricingMode !== pkg.pricingMode ||
        (draft.pricingMode === 'HOURLY' && draft.discountPercent !== pkg.discountPercent) ||
        previewPriceKes !== pkg.priceKes;

      return {
        pkg,
        draft,
        previewPriceKes,
        deltaKes: previewPriceKes - pkg.priceKes,
        changed,
      };
    });
  }, [pricingQuery.data, settingsDraft, pkgDrafts]);

  const settingsDirty = useMemo(() => {
    if (!pricingQuery.data || !settingsDraft) return false;
    const orig = pricingQuery.data.settings;
    return (
      orig.showSpeedOnPortal !== settingsDraft.showSpeedOnPortal ||
      orig.baseHourlyRateKes !== settingsDraft.baseHourlyRateKes ||
      orig.roundingStepKes !== settingsDraft.roundingStepKes ||
      orig.minimumChargeKes !== settingsDraft.minimumChargeKes ||
      orig.buyByHourEnabled !== settingsDraft.buyByHourEnabled ||
      orig.buyByHourMinHours !== settingsDraft.buyByHourMinHours ||
      orig.buyByHourMaxHours !== settingsDraft.buyByHourMaxHours ||
      orig.buyByHourRouterProfile !== settingsDraft.buyByHourRouterProfile
    );
  }, [pricingQuery.data, settingsDraft]);

  const hasUnsavedChanges = settingsDirty || previewRows.some((r) => r.changed);

  const sampleHourly = useMemo(() => {
    if (!settingsDraft) return [];
    const min = Math.max(1, settingsDraft.buyByHourMinHours);
    const max = Math.max(min, settingsDraft.buyByHourMaxHours);
    const hoursSet = new Set<number>([
      min,
      Math.min(max, Math.max(min, 2)),
      Math.min(max, Math.max(min, 6)),
      max,
    ]);
    return [...hoursSet]
      .sort((a, b) => a - b)
      .map((hours) => ({
        hours,
        priceKes: calcHourlyKes(
          hours * 60,
          settingsDraft.baseHourlyRateKes,
          0,
          settingsDraft.roundingStepKes,
          settingsDraft.minimumChargeKes,
        ),
      }));
  }, [settingsDraft]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!settingsDraft || !pricingQuery.data) throw new Error('Pricing data is not loaded');
      const payload = {
        settings: {
          showSpeedOnPortal: settingsDraft.showSpeedOnPortal,
          baseHourlyRateKes: Number(settingsDraft.baseHourlyRateKes),
          roundingStepKes: settingsDraft.roundingStepKes,
          minimumChargeKes: Number(settingsDraft.minimumChargeKes),
          buyByHourEnabled: settingsDraft.buyByHourEnabled,
          buyByHourMinHours: Number(settingsDraft.buyByHourMinHours),
          buyByHourMaxHours: Number(settingsDraft.buyByHourMaxHours),
          buyByHourRouterProfile: settingsDraft.buyByHourRouterProfile.trim(),
        },
        packages: previewRows.map((r) => ({
          id: r.pkg.id,
          pricingMode: r.draft.pricingMode,
          ...(r.draft.pricingMode === 'HOURLY'
            ? { discountPercent: Number(r.draft.discountPercent) }
            : { priceKes: Number(r.draft.priceKes) }),
        })),
      };
      const res = await apiRequest<ApiEnvelope<AdminPricingOverview>>('/api/admin/pricing', {
        method: 'PUT',
        body: payload,
      });
      return res.data;
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(['admin-pricing'], updated);
      notify({
        title: 'Pricing updated',
        description:
          updated.changesCount && updated.changesCount > 0
            ? `${updated.changesCount} change(s) saved and logged to Price History. Applies to new purchases only.`
            : 'No pricing values changed.',
        variant: 'success',
      });
    },
    onError: (err) => {
      notify({
        title: 'Could not save pricing',
        description: err instanceof ApiError ? err.message : 'Please check your values and try again.',
        variant: 'error',
      });
    },
  });

  const handleReset = () => {
    if (!pricingQuery.data) return;
    setSettingsDraft(pricingQuery.data.settings);
    const map: Record<string, PackageDraft> = {};
    for (const pkg of pricingQuery.data.packages) {
      map[pkg.id] = {
        id: pkg.id,
        pricingMode: pkg.pricingMode,
        discountPercent: pkg.discountPercent,
        priceKes: pkg.priceKes,
      };
    }
    setPkgDrafts(map);
  };

  const updatePkgDraft = (id: string, patch: Partial<PackageDraft>) => {
    setPkgDrafts((prev) => {
      const current = prev[id];
      if (!current) return prev;
      return { ...prev, [id]: { ...current, ...patch } };
    });
  };

  if (pricingQuery.isLoading || !settingsDraft) {
    return (
      <div className="page-stack">
        <div className="page-header">
          <div>
            <h1>Pricing &amp; Portal Settings</h1>
            <p className="muted">Loading current pricing configuration...</p>
          </div>
        </div>
        <div className="panel">
          <div className="skeleton skeleton-title" />
          <div className="skeleton skeleton-row" />
          <div className="skeleton skeleton-row" />
        </div>
      </div>
    );
  }

  if (pricingQuery.isError) {
    return (
      <div className="page-stack">
        <div className="alert alert-error" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>
            {pricingQuery.error instanceof Error
              ? pricingQuery.error.message
              : 'Failed to load pricing settings.'}
          </span>
        </div>
      </div>
    );
  }

  const history = pricingQuery.data?.history ?? [];
  const invalidHoursRange = settingsDraft.buyByHourMinHours > settingsDraft.buyByHourMaxHours;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1>Pricing &amp; Portal Settings</h1>
          <p className="muted">
            Control hourly rates, package discounts, customer portal speed visibility, and optional hourly checkout. Changes apply to new purchases only.
          </p>
        </div>

        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => pricingQuery.refetch()}
            disabled={pricingQuery.isFetching}
          >
            <RefreshCw size={15} className={pricingQuery.isFetching ? 'spin' : ''} aria-hidden="true" />
            <span>Refresh</span>
          </button>

          {isOwner && (
            <>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleReset}
                disabled={!hasUnsavedChanges || saveMutation.isPending}
              >
                <RotateCcw size={15} aria-hidden="true" />
                <span>Reset</span>
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => saveMutation.mutate()}
                disabled={!hasUnsavedChanges || invalidHoursRange || saveMutation.isPending}
              >
                <Save size={15} aria-hidden="true" />
                <span>{saveMutation.isPending ? 'Saving...' : 'Save Pricing Changes'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {!isOwner && (
        <div className="alert alert-warning" role="status">
          <Lock size={16} aria-hidden="true" />
          <span>
            Read-only view. Your account has <strong>STAFF</strong> access; an <strong>OWNER</strong> account is required to change pricing or portal visibility settings.
          </span>
        </div>
      )}

      {invalidHoursRange && (
        <div className="alert alert-error" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>Minimum custom hours cannot exceed maximum custom hours.</span>
        </div>
      )}

      {/* Card 1: Portal Visibility & Base Hourly Pricing */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Hourly Rate &amp; Portal Display</h2>
            <p className="muted">
              Server always computes M-Pesa amounts from these rules (whole KES, minimum 1 KES).
            </p>
          </div>
          {hasUnsavedChanges && <span className="status-badge status-pending">Unsaved changes</span>}
        </div>

        <div className="form-stack">
          <label className="toggle-card" htmlFor="toggle-show-speed">
            <div>
              <strong>Show speed limits on customer portal</strong>
              <p>
                Default is OFF. Speed chips and speed fields are omitted from public portal APIs while OFF, and router bandwidth limits remain enforced.
              </p>
            </div>
            <input
              id="toggle-show-speed"
              type="checkbox"
              className="toggle-input"
              checked={settingsDraft.showSpeedOnPortal}
              disabled={!isOwner}
              onChange={(e) =>
                setSettingsDraft((prev) => (prev ? { ...prev, showSpeedOnPortal: e.target.checked } : prev))
              }
            />
          </label>

          <div className="pricing-settings-grid">
            <div className="field">
              <label htmlFor="base-hourly-rate">Base Hourly Rate (KES / hr)</label>
              <input
                id="base-hourly-rate"
                type="number"
                min={1}
                max={10000}
                step={1}
                value={settingsDraft.baseHourlyRateKes}
                disabled={!isOwner}
                onChange={(e) =>
                  setSettingsDraft((prev) =>
                    prev
                      ? { ...prev, baseHourlyRateKes: Math.max(1, parseInt(e.target.value, 10) || 1) }
                      : prev,
                  )
                }
              />
            </div>

            <div className="field">
              <label htmlFor="rounding-step">Rounding Step (KES)</label>
              <select
                id="rounding-step"
                className="inline-select"
                value={settingsDraft.roundingStepKes}
                disabled={!isOwner}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  const step: 1 | 5 | 10 = val === 5 ? 5 : val === 10 ? 10 : 1;
                  setSettingsDraft((prev) => (prev ? { ...prev, roundingStepKes: step } : prev));
                }}
              >
                <option value={1}>Nearest 1 KES</option>
                <option value={5}>Nearest 5 KES</option>
                <option value={10}>Nearest 10 KES</option>
              </select>
            </div>

            <div className="field">
              <label htmlFor="minimum-charge">Minimum Charge (KES)</label>
              <input
                id="minimum-charge"
                type="number"
                min={1}
                max={10000}
                step={1}
                value={settingsDraft.minimumChargeKes}
                disabled={!isOwner}
                onChange={(e) =>
                  setSettingsDraft((prev) =>
                    prev
                      ? { ...prev, minimumChargeKes: Math.max(1, parseInt(e.target.value, 10) || 1) }
                      : prev,
                  )
                }
              />
            </div>
          </div>

          <label className="toggle-card" htmlFor="toggle-buy-by-hour">
            <div>
              <strong>Enable &ldquo;Buy by the hour&rdquo; stepper on customer portal</strong>
              <p>
                Lets customers choose a custom whole number of hours between your min and max limits.
              </p>
            </div>
            <input
              id="toggle-buy-by-hour"
              type="checkbox"
              className="toggle-input"
              checked={settingsDraft.buyByHourEnabled}
              disabled={!isOwner}
              onChange={(e) =>
                setSettingsDraft((prev) => (prev ? { ...prev, buyByHourEnabled: e.target.checked } : prev))
              }
            />
          </label>

          <div className="pricing-settings-grid">
            <div className="field">
              <label htmlFor="min-hours">Min Custom Hours</label>
              <input
                id="min-hours"
                type="number"
                min={1}
                max={168}
                step={1}
                value={settingsDraft.buyByHourMinHours}
                disabled={!isOwner}
                onChange={(e) =>
                  setSettingsDraft((prev) =>
                    prev
                      ? { ...prev, buyByHourMinHours: Math.max(1, parseInt(e.target.value, 10) || 1) }
                      : prev,
                  )
                }
              />
            </div>

            <div className="field">
              <label htmlFor="max-hours">Max Custom Hours</label>
              <input
                id="max-hours"
                type="number"
                min={1}
                max={168}
                step={1}
                value={settingsDraft.buyByHourMaxHours}
                disabled={!isOwner}
                onChange={(e) =>
                  setSettingsDraft((prev) =>
                    prev
                      ? { ...prev, buyByHourMaxHours: Math.max(1, parseInt(e.target.value, 10) || 1) }
                      : prev,
                  )
                }
              />
            </div>

            <div className="field">
              <label htmlFor="hourly-profile">Custom Hourly Router Profile</label>
              <input
                id="hourly-profile"
                type="text"
                value={settingsDraft.buyByHourRouterProfile}
                disabled={!isOwner}
                onChange={(e) =>
                  setSettingsDraft((prev) =>
                    prev ? { ...prev, buyByHourRouterProfile: e.target.value } : prev,
                  )
                }
              />
            </div>
          </div>

          <div>
            <span className="muted">Custom hourly price preview:</span>
            <div className="sample-hourly-row">
              {sampleHourly.map((item) => (
                <span className="sample-chip" key={item.hours}>
                  <strong>{item.hours === 1 ? '1 hour' : `${item.hours} hours`}</strong>
                  <span>KES {item.priceKes}</span>
                </span>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Card 2: Package Pricing & Live Preview Table */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Package Pricing &amp; Live Preview</h2>
            <p className="muted">
              Switch packages between HOURLY (base rate &times; hours &times; (1 &minus; discount%)) and FIXED price. Speed limits remain visible to admins and enforced on the router.
            </p>
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Package</th>
                <th>Duration</th>
                <th>Router Speed</th>
                <th>Mode</th>
                <th>Discount %</th>
                <th>Fixed Price</th>
                <th>Current</th>
                <th>Preview</th>
                <th>Delta</th>
              </tr>
            </thead>
            <tbody>
              {previewRows.map(({ pkg, draft, previewPriceKes, deltaKes }) => (
                <tr key={pkg.id}>
                  <td>
                    <strong>{pkg.name}</strong>
                    <div className="muted mono">{pkg.code}</div>
                  </td>
                  <td>{formatDuration(pkg.durationMinutes)}</td>
                  <td className="mono">
                    {formatSpeed(pkg.downloadSpeedKbps)} / {formatSpeed(pkg.uploadSpeedKbps)}
                  </td>
                  <td>
                    <select
                      aria-label={`Pricing mode for ${pkg.name}`}
                      className="inline-select compact"
                      value={draft.pricingMode}
                      disabled={!isOwner}
                      onChange={(e) =>
                        updatePkgDraft(pkg.id, {
                          pricingMode: e.target.value === 'HOURLY' ? 'HOURLY' : 'FIXED',
                        })
                      }
                    >
                      <option value="FIXED">FIXED</option>
                      <option value="HOURLY">HOURLY</option>
                    </select>
                  </td>
                  <td>
                    {draft.pricingMode === 'HOURLY' ? (
                      <input
                        aria-label={`Discount percent for ${pkg.name}`}
                        className="inline-input compact"
                        type="number"
                        min={0}
                        max={99}
                        step={1}
                        value={draft.discountPercent}
                        disabled={!isOwner}
                        onChange={(e) =>
                          updatePkgDraft(pkg.id, {
                            discountPercent: Math.min(99, Math.max(0, Number(e.target.value) || 0)),
                          })
                        }
                      />
                    ) : (
                      <span className="muted">&mdash;</span>
                    )}
                  </td>
                  <td>
                    {draft.pricingMode === 'FIXED' ? (
                      <input
                        aria-label={`Fixed KES price for ${pkg.name}`}
                        className="inline-input compact"
                        type="number"
                        min={1}
                        max={1000000}
                        step={1}
                        value={draft.priceKes}
                        disabled={!isOwner}
                        onChange={(e) =>
                          updatePkgDraft(pkg.id, {
                            priceKes: Math.max(1, parseInt(e.target.value, 10) || 1),
                          })
                        }
                      />
                    ) : (
                      <span className="muted">Computed</span>
                    )}
                  </td>
                  <td className="mono">KES {pkg.priceKes}</td>
                  <td className="mono">
                    <strong>KES {previewPriceKes}</strong>
                  </td>
                  <td className="mono">
                    {deltaKes > 0 ? (
                      <span className="delta-up">+KES {deltaKes}</span>
                    ) : deltaKes < 0 ? (
                      <span className="delta-down">-KES {Math.abs(deltaKes)}</span>
                    ) : (
                      <span className="delta-same">No change</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Card 3: Price History Audit Log */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Price History</h2>
            <p className="muted">
              Immutable audit log of every pricing and portal visibility update.
            </p>
          </div>
          <History size={18} className="muted" aria-hidden="true" />
        </div>

        {history.length === 0 ? (
          <div className="empty-state">
            <strong>No price changes recorded yet</strong>
            <p>When an owner updates pricing or portal settings, every old and new value will be recorded here.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Changed By</th>
                  <th>Scope</th>
                  <th>Summary</th>
                  <th>Old &rarr; New</th>
                </tr>
              </thead>
              <tbody>
                {history.map((item) => (
                  <tr key={item.id}>
                    <td className="mono">{formatDateTime(item.createdAt)}</td>
                    <td>
                      <div>{item.adminName || 'Admin'}</div>
                      <div className="muted">{item.adminEmail || ''}</div>
                    </td>
                    <td>
                      <span className="status-badge status-paid">{item.entityType}</span>
                    </td>
                    <td>{item.summary}</td>
                    <td className="diff-cell">
                      <div>
                        <strong>Old:</strong> {formatJsonSummary(item.oldValues)}
                      </div>
                      <div>
                        <strong>New:</strong> {formatJsonSummary(item.newValues)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
