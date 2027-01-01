import { BadRequestError, NotFoundError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { invalidatePackagesCache } from '../lib/packagesCache.js';
import { prisma } from '../lib/prisma.js';
import {
  calculateCustomHoursPriceKes,
  calculatePackagePriceKes,
  CUSTOM_HOURLY_PACKAGE_CODE,
  DEFAULT_PRICING_SETTINGS,
} from '../lib/pricing.js';

const SETTINGS_DIFF_FIELDS = [
  'showSpeedOnPortal',
  'baseHourlyRateKes',
  'roundingStepKes',
  'minimumChargeKes',
  'buyByHourEnabled',
  'buyByHourMinHours',
  'buyByHourMaxHours',
  'buyByHourRouterProfile',
  'buyByHourDownloadSpeedKbps',
  'buyByHourUploadSpeedKbps',
  'buyByHourMaxDevices',
];

function normalizeSettingsRow(row) {
  if (!row) return { ...DEFAULT_PRICING_SETTINGS };
  return {
    id: row.id || 'default',
    showSpeedOnPortal: Boolean(row.showSpeedOnPortal),
    baseHourlyRateKes: Number(row.baseHourlyRateKes ?? DEFAULT_PRICING_SETTINGS.baseHourlyRateKes),
    roundingStepKes: Number(row.roundingStepKes ?? DEFAULT_PRICING_SETTINGS.roundingStepKes),
    minimumChargeKes: Number(row.minimumChargeKes ?? DEFAULT_PRICING_SETTINGS.minimumChargeKes),
    buyByHourEnabled: Boolean(row.buyByHourEnabled),
    buyByHourMinHours: Number(row.buyByHourMinHours ?? DEFAULT_PRICING_SETTINGS.buyByHourMinHours),
    buyByHourMaxHours: Number(row.buyByHourMaxHours ?? DEFAULT_PRICING_SETTINGS.buyByHourMaxHours),
    buyByHourRouterProfile:
      row.buyByHourRouterProfile || DEFAULT_PRICING_SETTINGS.buyByHourRouterProfile,
    buyByHourDownloadSpeedKbps: Number(
      row.buyByHourDownloadSpeedKbps ?? DEFAULT_PRICING_SETTINGS.buyByHourDownloadSpeedKbps,
    ),
    buyByHourUploadSpeedKbps: Number(
      row.buyByHourUploadSpeedKbps ?? DEFAULT_PRICING_SETTINGS.buyByHourUploadSpeedKbps,
    ),
    buyByHourMaxDevices: Number(
      row.buyByHourMaxDevices ?? DEFAULT_PRICING_SETTINGS.buyByHourMaxDevices,
    ),
    updatedByAdminId: row.updatedByAdminId ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}

function buildSettingsSummary(oldValues, newValues) {
  const parts = [];
  if ('showSpeedOnPortal' in newValues) {
    parts.push(`Show speed on portal: ${oldValues.showSpeedOnPortal ? 'ON' : 'OFF'} -> ${newValues.showSpeedOnPortal ? 'ON' : 'OFF'}`);
  }
  if ('baseHourlyRateKes' in newValues) {
    parts.push(`Base hourly rate: KES ${oldValues.baseHourlyRateKes} -> KES ${newValues.baseHourlyRateKes}`);
  }
  if ('roundingStepKes' in newValues) {
    parts.push(`Rounding step: KES ${oldValues.roundingStepKes} -> KES ${newValues.roundingStepKes}`);
  }
  if ('minimumChargeKes' in newValues) {
    parts.push(`Minimum charge: KES ${oldValues.minimumChargeKes} -> KES ${newValues.minimumChargeKes}`);
  }
  if ('buyByHourEnabled' in newValues) {
    parts.push(`Buy by hour: ${oldValues.buyByHourEnabled ? 'ON' : 'OFF'} -> ${newValues.buyByHourEnabled ? 'ON' : 'OFF'}`);
  }
  if ('buyByHourMinHours' in newValues || 'buyByHourMaxHours' in newValues) {
    parts.push('Updated custom hourly limits');
  }
  if ('buyByHourRouterProfile' in newValues) {
    parts.push(`Hourly router profile: ${oldValues.buyByHourRouterProfile} -> ${newValues.buyByHourRouterProfile}`);
  }
  return parts.length ? parts.join('; ') : 'Updated pricing settings';
}

export function createPricingService({ prismaClient = prisma, log = logger } = {}) {
  async function getSettings() {
    if (!prismaClient?.pricingSettings) {
      return { ...DEFAULT_PRICING_SETTINGS };
    }
    const existing = await prismaClient.pricingSettings.findUnique({
      where: { id: 'default' },
    });
    if (existing) {
      return normalizeSettingsRow(existing);
    }
    if (prismaClient.pricingSettings.upsert) {
      const created = await prismaClient.pricingSettings.upsert({
        where: { id: 'default' },
        update: {},
        create: { id: 'default' },
      });
      return normalizeSettingsRow(created);
    }
    return { ...DEFAULT_PRICING_SETTINGS };
  }

  async function getPublicPricingConfig() {
    const s = await getSettings();
    return {
      showSpeedOnPortal: s.showSpeedOnPortal,
      hourlyPricing: {
        enabled: s.buyByHourEnabled,
        baseHourlyRateKes: s.baseHourlyRateKes,
        roundingStepKes: s.roundingStepKes,
        minimumChargeKes: s.minimumChargeKes,
        minHours: s.buyByHourMinHours,
        maxHours: s.buyByHourMaxHours,
        maxDevices: s.buyByHourMaxDevices,
      },
    };
  }

  async function listManagedPackages() {
    const rows = await prismaClient.package.findMany({
      orderBy: [{ sortOrder: 'asc' }, { priceKes: 'asc' }],
    });
    return rows.filter((p) => p.code !== CUSTOM_HOURLY_PACKAGE_CODE);
  }

  async function listPriceHistory({ page = 1, limit = 30 } = {}) {
    if (!prismaClient?.priceHistory) {
      return {
        items: [],
        pagination: { page, limit, total: 0, totalPages: 0 },
      };
    }
    const skip = (page - 1) * limit;
    const [items, total] = await Promise.all([
      prismaClient.priceHistory.findMany({
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prismaClient.priceHistory.count(),
    ]);
    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async function getAdminPricingOverview() {
    const [settings, packages, historyResult] = await Promise.all([
      getSettings(),
      listManagedPackages(),
      listPriceHistory({ page: 1, limit: 30 }),
    ]);

    return {
      settings,
      packages: packages.map((pkg) => ({
        ...pkg,
        pricingMode: pkg.pricingMode || 'FIXED',
        discountPercent: Number(pkg.discountPercent ?? 0),
        computedHourlyPriceKes: calculatePackagePriceKes(
          { ...pkg, pricingMode: 'HOURLY', discountPercent: Number(pkg.discountPercent ?? 0) },
          settings,
        ),
      })),
      history: historyResult.items,
      historyPagination: historyResult.pagination,
    };
  }

  async function previewPricing({ settings: partialSettings = {}, packages: pkgOverrides = [] } = {}) {
    const currentSettings = await getSettings();
    const candidateSettings = {
      ...currentSettings,
      ...partialSettings,
    };

    if (candidateSettings.buyByHourMinHours > candidateSettings.buyByHourMaxHours) {
      throw new BadRequestError('buyByHourMinHours must be less than or equal to buyByHourMaxHours');
    }

    const currentPackages = await listManagedPackages();
    const overrideById = new Map((pkgOverrides || []).map((item) => [item.id, item]));

    const previewPackages = currentPackages.map((pkg) => {
      const override = overrideById.get(pkg.id);
      const nextMode = override?.pricingMode ?? pkg.pricingMode ?? 'FIXED';
      const nextDiscount =
        override?.discountPercent !== undefined
          ? Number(override.discountPercent)
          : Number(pkg.discountPercent ?? 0);
      const nextFixedPrice =
        override?.priceKes !== undefined ? Number(override.priceKes) : Number(pkg.priceKes);

      const previewPriceKes = calculatePackagePriceKes(
        {
          durationMinutes: pkg.durationMinutes,
          pricingMode: nextMode,
          discountPercent: nextDiscount,
          priceKes: nextFixedPrice,
        },
        candidateSettings,
      );

      return {
        id: pkg.id,
        code: pkg.code,
        name: pkg.name,
        durationMinutes: pkg.durationMinutes,
        isActive: pkg.isActive,
        currentPricingMode: pkg.pricingMode || 'FIXED',
        currentDiscountPercent: Number(pkg.discountPercent ?? 0),
        currentPriceKes: pkg.priceKes,
        previewPricingMode: nextMode,
        previewDiscountPercent: nextDiscount,
        previewPriceKes,
        deltaKes: previewPriceKes - pkg.priceKes,
      };
    });

    const sampleHoursSet = new Set([
      candidateSettings.buyByHourMinHours,
      Math.min(candidateSettings.buyByHourMaxHours, Math.max(candidateSettings.buyByHourMinHours, 2)),
      Math.min(candidateSettings.buyByHourMaxHours, Math.max(candidateSettings.buyByHourMinHours, 6)),
      candidateSettings.buyByHourMaxHours,
    ]);
    const sampleHourly = [...sampleHoursSet]
      .sort((a, b) => a - b)
      .map((hours) => ({
        hours,
        priceKes: calculateCustomHoursPriceKes(hours, candidateSettings),
      }));

    return {
      settings: candidateSettings,
      packages: previewPackages,
      sampleHourly,
    };
  }

  async function updatePricing(
    { settings: partialSettings = {}, packages: pkgUpdates = [] } = {},
    { admin = null, ipAddress = null } = {},
  ) {
    const currentSettings = await getSettings();
    const nextSettingsData = {
      ...currentSettings,
      ...partialSettings,
    };

    if (nextSettingsData.buyByHourMinHours > nextSettingsData.buyByHourMaxHours) {
      throw new BadRequestError('buyByHourMinHours must be less than or equal to buyByHourMaxHours');
    }

    const currentPackages = await listManagedPackages();
    const pkgById = new Map(currentPackages.map((p) => [p.id, p]));

    for (const upd of pkgUpdates || []) {
      if (!pkgById.has(upd.id)) {
        throw new NotFoundError(`Package ${upd.id} not found`);
      }
    }

    const updateById = new Map((pkgUpdates || []).map((item) => [item.id, item]));

    // Build settings diff
    const oldSettingsDiff = {};
    const newSettingsDiff = {};
    for (const field of SETTINGS_DIFF_FIELDS) {
      if (nextSettingsData[field] !== currentSettings[field]) {
        oldSettingsDiff[field] = currentSettings[field];
        newSettingsDiff[field] = nextSettingsData[field];
      }
    }
    const settingsChanged = Object.keys(newSettingsDiff).length > 0;

    // Build package changes (recalculates EVERY HOURLY package whenever base rate / rounding / min changes)
    const packageChanges = [];
    for (const pkg of currentPackages) {
      const upd = updateById.get(pkg.id);
      const oldMode = pkg.pricingMode || 'FIXED';
      const oldDiscount = Number(pkg.discountPercent ?? 0);
      const oldPrice = Number(pkg.priceKes);

      const nextMode = upd?.pricingMode ?? oldMode;
      const nextDiscount =
        nextMode === 'HOURLY'
          ? upd?.discountPercent !== undefined
            ? Number(upd.discountPercent)
            : oldDiscount
          : 0;
      const nextFixedCandidate = upd?.priceKes !== undefined ? Number(upd.priceKes) : oldPrice;

      const nextPrice = calculatePackagePriceKes(
        {
          durationMinutes: pkg.durationMinutes,
          pricingMode: nextMode,
          discountPercent: nextDiscount,
          priceKes: nextFixedCandidate,
        },
        nextSettingsData,
      );

      if (nextMode !== oldMode || nextDiscount !== oldDiscount || nextPrice !== oldPrice) {
        packageChanges.push({
          pkg,
          oldValues: { pricingMode: oldMode, discountPercent: oldDiscount, priceKes: oldPrice },
          newValues: { pricingMode: nextMode, discountPercent: nextDiscount, priceKes: nextPrice },
        });
      }
    }

    const runMutation = async (tx) => {
      if (settingsChanged) {
        await tx.pricingSettings.upsert({
          where: { id: 'default' },
          update: {
            ...newSettingsDiff,
            updatedByAdminId: admin?.id || null,
          },
          create: {
            id: 'default',
            showSpeedOnPortal: nextSettingsData.showSpeedOnPortal,
            baseHourlyRateKes: nextSettingsData.baseHourlyRateKes,
            roundingStepKes: nextSettingsData.roundingStepKes,
            minimumChargeKes: nextSettingsData.minimumChargeKes,
            buyByHourEnabled: nextSettingsData.buyByHourEnabled,
            buyByHourMinHours: nextSettingsData.buyByHourMinHours,
            buyByHourMaxHours: nextSettingsData.buyByHourMaxHours,
            buyByHourRouterProfile: nextSettingsData.buyByHourRouterProfile,
            buyByHourDownloadSpeedKbps: nextSettingsData.buyByHourDownloadSpeedKbps,
            buyByHourUploadSpeedKbps: nextSettingsData.buyByHourUploadSpeedKbps,
            buyByHourMaxDevices: nextSettingsData.buyByHourMaxDevices,
            updatedByAdminId: admin?.id || null,
          },
        });

        if (tx.priceHistory?.create) {
          await tx.priceHistory.create({
            data: {
              adminId: admin?.id || null,
              adminEmail: admin?.email || null,
              adminName: admin?.name || null,
              entityType: 'SETTINGS',
              summary: buildSettingsSummary(oldSettingsDiff, newSettingsDiff),
              oldValues: oldSettingsDiff,
              newValues: newSettingsDiff,
            },
          });
        }
      }

      for (const ch of packageChanges) {
        await tx.package.update({
          where: { id: ch.pkg.id },
          data: {
            pricingMode: ch.newValues.pricingMode,
            discountPercent: ch.newValues.discountPercent,
            priceKes: ch.newValues.priceKes,
          },
        });

        if (tx.priceHistory?.create) {
          const summaryParts = [];
          if (ch.oldValues.priceKes !== ch.newValues.priceKes) {
            summaryParts.push(`Price KES ${ch.oldValues.priceKes} -> KES ${ch.newValues.priceKes}`);
          }
          if (ch.oldValues.pricingMode !== ch.newValues.pricingMode) {
            summaryParts.push(`Mode ${ch.oldValues.pricingMode} -> ${ch.newValues.pricingMode}`);
          }
          if (ch.oldValues.discountPercent !== ch.newValues.discountPercent) {
            summaryParts.push(`Discount ${ch.oldValues.discountPercent}% -> ${ch.newValues.discountPercent}%`);
          }
          await tx.priceHistory.create({
            data: {
              adminId: admin?.id || null,
              adminEmail: admin?.email || null,
              adminName: admin?.name || null,
              entityType: 'PACKAGE',
              packageId: ch.pkg.id,
              packageCode: ch.pkg.code,
              packageName: ch.pkg.name,
              summary: `${ch.pkg.name} (${ch.pkg.code}): ${summaryParts.join(', ')}`,
              oldValues: ch.oldValues,
              newValues: ch.newValues,
            },
          });
        }
      }

      if ((settingsChanged || packageChanges.length > 0) && tx.adminAuditLog?.create) {
        await tx.adminAuditLog.create({
          data: {
            adminId: admin?.id || null,
            adminEmail: admin?.email || null,
            action: 'PRICING_UPDATED',
            targetType: 'PRICING_SETTINGS',
            targetId: 'default',
            ipAddress: ipAddress || null,
            metadata: {
              settingsChanged,
              changedSettingKeys: Object.keys(newSettingsDiff),
              updatedPackages: packageChanges.map((c) => ({
                code: c.pkg.code,
                oldPriceKes: c.oldValues.priceKes,
                newPriceKes: c.newValues.priceKes,
                pricingMode: c.newValues.pricingMode,
                discountPercent: c.newValues.discountPercent,
              })),
            },
          },
        });
      }
    };

    if (typeof prismaClient.$transaction === 'function') {
      await prismaClient.$transaction(runMutation);
    } else {
      await runMutation(prismaClient);
    }

    invalidatePackagesCache();

    const changesCount = (settingsChanged ? 1 : 0) + packageChanges.length;
    log.info(
      { adminId: admin?.id, settingsChanged, packagesUpdated: packageChanges.length },
      'Admin updated pricing configuration',
    );

    const overview = await getAdminPricingOverview();
    return {
      ...overview,
      changesCount,
    };
  }

  return {
    getSettings,
    getPublicPricingConfig,
    getAdminPricingOverview,
    previewPricing,
    updatePricing,
    listPriceHistory,
  };
}

export const pricingService = createPricingService();
export default pricingService;
