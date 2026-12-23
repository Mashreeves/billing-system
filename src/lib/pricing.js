/**
 * Pure, deterministic pricing engine for admin-controlled hourly & fixed WiFi packages
 * and optional customer "Buy by the hour" checkout.
 *
 * Financial invariant:
 * - Always produces a positive whole integer KES (>= 1) for M-Pesa Daraja STK Push.
 * - Never mutates historical Transaction.amountKes rows; applies to NEW purchases only.
 */

export const ALLOWED_ROUNDING_STEPS = Object.freeze([1, 5, 10]);
export const CUSTOM_HOURLY_PACKAGE_CODE = 'CUSTOM_HOURLY';

export const DEFAULT_PRICING_SETTINGS = Object.freeze({
  id: 'default',
  showSpeedOnPortal: false,
  baseHourlyRateKes: 10,
  roundingStepKes: 1,
  minimumChargeKes: 5,
  buyByHourEnabled: false,
  buyByHourMinHours: 1,
  buyByHourMaxHours: 24,
  buyByHourRouterProfile: 'pkg-1hr-5m',
  buyByHourDownloadSpeedKbps: 5120,
  buyByHourUploadSpeedKbps: 2048,
  buyByHourMaxDevices: 1,
});

/**
 * Compute whole-shilling KES price for a HOURLY duration:
 *   raw = baseHourlyRateKes * (durationMinutes / 60) * (1 - discountPercent / 100)
 *   rounded = Math.round(raw / roundingStepKes) * roundingStepKes
 *   final = Math.max(1, minimumChargeKes, rounded)
 */
export function calculateHourlyPriceKes({
  durationMinutes,
  baseHourlyRateKes,
  discountPercent = 0,
  roundingStepKes = 1,
  minimumChargeKes = 1,
}) {
  const mins = Number(durationMinutes);
  const rate = Number(baseHourlyRateKes);
  const discount = Number(discountPercent || 0);
  const step = ALLOWED_ROUNDING_STEPS.includes(Number(roundingStepKes))
    ? Number(roundingStepKes)
    : 1;
  const minCharge = Math.max(1, Math.round(Number(minimumChargeKes || 1)));

  if (!Number.isFinite(mins) || mins <= 0) {
    throw new Error('durationMinutes must be a positive number');
  }
  if (!Number.isFinite(rate) || rate < 1) {
    throw new Error('baseHourlyRateKes must be at least 1 KES');
  }
  if (!Number.isFinite(discount) || discount < 0 || discount >= 100) {
    throw new Error('discountPercent must be between 0 and 99.99');
  }

  const hours = mins / 60;
  const raw = rate * hours * (1 - discount / 100);
  const rounded = Math.round(raw / step) * step;
  return Math.max(1, minCharge, Math.round(rounded));
}

export function calculatePackagePriceKes(pkg, settings = DEFAULT_PRICING_SETTINGS) {
  const mode = pkg?.pricingMode === 'HOURLY' ? 'HOURLY' : 'FIXED';
  if (mode === 'FIXED') {
    const fixed = Math.round(Number(pkg?.priceKes));
    return Math.max(1, Number.isFinite(fixed) ? fixed : 1);
  }
  return calculateHourlyPriceKes({
    durationMinutes: pkg.durationMinutes,
    baseHourlyRateKes: settings.baseHourlyRateKes,
    discountPercent: pkg.discountPercent ?? 0,
    roundingStepKes: settings.roundingStepKes,
    minimumChargeKes: settings.minimumChargeKes,
  });
}

export function calculateCustomHoursPriceKes(hours, settings = DEFAULT_PRICING_SETTINGS) {
  const hrs = Number(hours);
  if (!Number.isInteger(hrs) || hrs < 1) {
    throw new Error('hours must be a positive whole number');
  }
  return calculateHourlyPriceKes({
    durationMinutes: hrs * 60,
    baseHourlyRateKes: settings.baseHourlyRateKes,
    discountPercent: 0,
    roundingStepKes: settings.roundingStepKes,
    minimumChargeKes: settings.minimumChargeKes,
  });
}

/**
 * Strip speed fields from a public/portal package object unless showSpeedOnPortal is true.
 * Speed remains stored on Package and enforced on the router regardless of portal display.
 */
export function projectPublicPackage(pkg, { showSpeedOnPortal = false } = {}) {
  if (!pkg) return null;
  const out = {
    id: pkg.id,
    code: pkg.code,
    name: pkg.name,
    ...(pkg.description !== undefined ? { description: pkg.description } : {}),
    ...(pkg.priceKes !== undefined ? { priceKes: pkg.priceKes } : {}),
    durationMinutes: pkg.durationMinutes,
    ...(pkg.dataLimitMb !== undefined ? { dataLimitMb: pkg.dataLimitMb } : {}),
    ...(pkg.maxDevices !== undefined ? { maxDevices: pkg.maxDevices } : {}),
    ...(pkg.isPopular !== undefined ? { isPopular: Boolean(pkg.isPopular) } : {}),
  };

  if (showSpeedOnPortal) {
    if (pkg.downloadSpeedKbps !== undefined) out.downloadSpeedKbps = pkg.downloadSpeedKbps;
    if (pkg.uploadSpeedKbps !== undefined) out.uploadSpeedKbps = pkg.uploadSpeedKbps;
  }

  return out;
}
