import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, AdminRole } from '@prisma/client';

const prisma = new PrismaClient();

const SAMPLE_PACKAGES = [
  {
    code: '1HR',
    name: '1 Hour Express',
    description: 'Fast browsing and messaging for 1 hour',
    priceKes: 10,
    durationMinutes: 60,
    dataLimitMb: null,
    downloadSpeedKbps: 5120,
    uploadSpeedKbps: 2048,
    maxDevices: 1,
    routerProfileName: 'pkg-1hr-5m',
    isActive: true,
    sortOrder: 1,
  },
  {
    code: '3HR',
    name: '3 Hours Quick Pass',
    description: 'Ideal for study sessions, calls, and streaming',
    priceKes: 25,
    durationMinutes: 180,
    dataLimitMb: null,
    downloadSpeedKbps: 5120,
    uploadSpeedKbps: 2048,
    maxDevices: 1,
    routerProfileName: 'pkg-3hr-5m',
    isActive: true,
    sortOrder: 2,
  },
  {
    code: '1DAY',
    name: '24 Hour Pass',
    description: 'Full-day high-speed unlimited internet access',
    priceKes: 50,
    durationMinutes: 1440,
    dataLimitMb: null,
    downloadSpeedKbps: 10240,
    uploadSpeedKbps: 5120,
    maxDevices: 1,
    routerProfileName: 'pkg-1day-10m',
    isActive: true,
    sortOrder: 3,
  },
  {
    code: '1WK',
    name: '7 Day Weekly',
    description: 'One week of high-speed internet for up to 2 devices',
    priceKes: 250,
    durationMinutes: 10080,
    dataLimitMb: null,
    downloadSpeedKbps: 10240,
    uploadSpeedKbps: 5120,
    maxDevices: 2,
    routerProfileName: 'pkg-1wk-10m',
    isActive: true,
    sortOrder: 4,
  },
];

async function main() {
  for (const pkg of SAMPLE_PACKAGES) {
    await prisma.package.upsert({
      where: { code: pkg.code },
      update: {
        name: pkg.name,
        description: pkg.description,
        priceKes: pkg.priceKes,
        durationMinutes: pkg.durationMinutes,
        dataLimitMb: pkg.dataLimitMb,
        downloadSpeedKbps: pkg.downloadSpeedKbps,
        uploadSpeedKbps: pkg.uploadSpeedKbps,
        maxDevices: pkg.maxDevices,
        routerProfileName: pkg.routerProfileName,
        isActive: pkg.isActive,
        sortOrder: pkg.sortOrder,
      },
      create: pkg,
    });
  }

  console.log(`Seeded ${SAMPLE_PACKAGES.length} WiFi packages.`);

  // Ensure a default local mock router record exists so the Admin Routers view shows ONLINE immediately.
  if ((process.env.ROUTER_DRIVER || 'mock') === 'mock') {
    await prisma.router.upsert({
      where: { name: 'Local Mock Router' },
      update: {},
      create: {
        name: 'Local Mock Router',
        driver: 'mock',
        host: '127.0.0.1',
        port: 8728,
        hotspotServer: 'all',
        location: 'Local Development',
        isActive: true,
        lastStatus: 'ONLINE',
        lastLatencyMs: 0,
        lastCheckedAt: new Date(),
      },
    });
    console.log('Ensured default Local Mock Router exists.');
  }

  // Only seed a bootstrap admin when credentials are explicitly provided via .env.
  // update: {} prevents overwriting an admin's rotated password on subsequent seeds.
  const adminEmail = process.env.SEED_ADMIN_EMAIL?.trim();
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;

  if (adminEmail && adminPassword) {
    const passwordHash = await bcrypt.hash(adminPassword, 12);

    await prisma.adminUser.upsert({
      where: { email: adminEmail.toLowerCase() },
      update: {},
      create: {
        email: adminEmail.toLowerCase(),
        passwordHash,
        name: 'System Administrator',
        role: AdminRole.OWNER,
        isActive: true,
        mustChangePassword: true,
      },
    });

    console.log(`Ensured bootstrap admin account exists (${adminEmail.toLowerCase()}).`);
  } else {
    console.log('Skipped bootstrap admin seed (SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD not set).');
  }
}

main()
  .catch((error) => {
    console.error('Seed failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
