import { config } from '../config/index.js';
import { invalidatePackagesCache, registerPackagesCache } from '../lib/packagesCache.js';
import { prisma } from '../lib/prisma.js';
import { CUSTOM_HOURLY_PACKAGE_CODE, projectPublicPackage } from '../lib/pricing.js';
import { pricingService as defaultPricingService } from './pricing.service.js';

// Explicit field projection ensures internal router metadata (e.g. routerProfileName)
// is never exposed on public captive-portal endpoints. Speed fields are stripped unless
// the operator explicitly enables showSpeedOnPortal in PricingSettings.
const PUBLIC_PACKAGE_SELECT = {
  id: true,
  code: true,
  name: true,
  description: true,
  priceKes: true,
  durationMinutes: true,
  dataLimitMb: true,
  downloadSpeedKbps: true,
  uploadSpeedKbps: true,
  maxDevices: true,
  isPopular: true,
};

export { invalidatePackagesCache };

export function createPackagesService({
  prismaClient = prisma,
  pricing = defaultPricingService,
  cacheTtlMs = config.packagesCacheTtlMs,
} = {}) {
  const cache = registerPackagesCache(new Map());
  const inFlight = new Map();

  async function listActivePackages({ code } = {}) {
    const cacheKey = code ? `code:${code}` : '__ALL__';
    const now = Date.now();

    if (cacheTtlMs > 0) {
      const hit = cache.get(cacheKey);
      if (hit && hit.expiresAt > now) {
        return hit.data;
      }
      if (inFlight.has(cacheKey)) {
        return inFlight.get(cacheKey);
      }
    }

    const loadPromise = (async () => {
      const [settings, rows] = await Promise.all([
        pricing.getSettings(),
        prismaClient.package.findMany({
          where: {
            isActive: true,
            ...(code ? { code } : {}),
          },
          orderBy: [{ sortOrder: 'asc' }, { priceKes: 'asc' }],
          select: PUBLIC_PACKAGE_SELECT,
        }),
      ]);

      const projected = rows
        .filter((pkg) => pkg.code !== CUSTOM_HOURLY_PACKAGE_CODE)
        .map((pkg) => projectPublicPackage(pkg, { showSpeedOnPortal: settings.showSpeedOnPortal }));

      if (cacheTtlMs > 0) {
        cache.set(cacheKey, {
          data: projected,
          expiresAt: Date.now() + cacheTtlMs,
        });
      }

      return projected;
    })();

    if (cacheTtlMs > 0) {
      inFlight.set(cacheKey, loadPromise);
    }

    try {
      return await loadPromise;
    } finally {
      inFlight.delete(cacheKey);
    }
  }

  function invalidateCache() {
    cache.clear();
  }

  return { listActivePackages, invalidateCache };
}

export const packagesService = createPackagesService();
export const listActivePackages = packagesService.listActivePackages;
export default packagesService;
