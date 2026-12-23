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

export function createPackagesService({
  prismaClient = prisma,
  pricing = defaultPricingService,
} = {}) {
  async function listActivePackages({ code } = {}) {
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

    return rows
      .filter((pkg) => pkg.code !== CUSTOM_HOURLY_PACKAGE_CODE)
      .map((pkg) => projectPublicPackage(pkg, { showSpeedOnPortal: settings.showSpeedOnPortal }));
  }

  return { listActivePackages };
}

export const packagesService = createPackagesService();
export const listActivePackages = packagesService.listActivePackages;
export default packagesService;
