/**
 * Safe Local Load Test Suite for the Wi-Fi Billing System.
 *
 * Scenarios:
 *   A. Read Baseline (GET /health & GET / -> /portal/) at 50 then 150 concurrent connections
 *   B. Rate Limiter Verification (POST /api/payments/stk-push burst -> 429, zero 500s)
 *   C. M-Pesa Webhook Idempotency Race (20 concurrent identical ResultCode=0 callbacks -> 1 session, 1 voucher, 0 5xx)
 *   D. DB Connection Pool & BullMQ Worker Check under mixed concurrent HTTP + webhook load
 *
 * Usage:
 *   node scripts/load-test.js
 *   node scripts/load-test.js --c1 50 --c2 150 --light-ms 3000 --heavy-ms 5000 --race 20
 *
 * Environment overrides:
 *   LOAD_TEST_BASE_URL, LOAD_TEST_CONCURRENCY_LIGHT, LOAD_TEST_CONCURRENCY_HEAVY,
 *   LOAD_TEST_LIGHT_DURATION_MS, LOAD_TEST_HEAVY_DURATION_MS, LOAD_TEST_STK_BURST,
 *   LOAD_TEST_RACE_COUNT, LOAD_TEST_POOL_CONCURRENCY, LOAD_TEST_POOL_DURATION_MS
 */
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

// Hard safety guard: never run synthetic load tests against production.
if ((process.env.NODE_ENV || '').trim().toLowerCase() === 'production') {
  console.error('Refusing to run scripts/load-test.js when NODE_ENV=production.');
  process.exit(1);
}

const { values: cli } = parseArgs({
  options: {
    url: { type: 'string' },
    c1: { type: 'string' },
    c2: { type: 'string' },
    'light-ms': { type: 'string' },
    'heavy-ms': { type: 'string' },
    'stk-burst': { type: 'string' },
    race: { type: 'string' },
    'pool-c': { type: 'string' },
    'pool-ms': { type: 'string' },
    'pool-jobs': { type: 'string' },
    'keep-data': { type: 'boolean', default: false },
    'allow-remote': { type: 'boolean', default: false },
  },
  strict: false,
});

function numOpt(cliVal, envKey, fallback) {
  const raw = cliVal ?? process.env[envKey];
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const BASE_URL = (
  cli.url ||
  process.env.LOAD_TEST_BASE_URL ||
  `http://localhost:${process.env.PORT || 3000}`
).replace(/\/+$/, '');

const parsedUrl = new URL(BASE_URL);
const isLocalHost = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsedUrl.hostname);
if (!isLocalHost && !cli['allow-remote']) {
  console.error(
    `Refusing to load-test non-local host "${parsedUrl.hostname}". Pass --allow-remote only for staging.`,
  );
  process.exit(1);
}

const CALLBACK_SECRET = (process.env.MPESA_CALLBACK_SECRET || '').trim();
if (!CALLBACK_SECRET) {
  console.error('MPESA_CALLBACK_SECRET must be set in .env to run Scenario C & D webhook tests.');
  process.exit(1);
}

const CFG = {
  cLight: numOpt(cli.c1, 'LOAD_TEST_CONCURRENCY_LIGHT', 50),
  cHeavy: numOpt(cli.c2, 'LOAD_TEST_CONCURRENCY_HEAVY', 150),
  lightMs: numOpt(cli['light-ms'], 'LOAD_TEST_LIGHT_DURATION_MS', 3000),
  heavyMs: numOpt(cli['heavy-ms'], 'LOAD_TEST_HEAVY_DURATION_MS', 5000),
  stkBurst: numOpt(cli['stk-burst'], 'LOAD_TEST_STK_BURST', 30),
  raceCount: numOpt(cli.race, 'LOAD_TEST_RACE_COUNT', 20),
  poolConcurrency: numOpt(cli['pool-c'], 'LOAD_TEST_POOL_CONCURRENCY', 80),
  poolMs: numOpt(cli['pool-ms'], 'LOAD_TEST_POOL_DURATION_MS', 5000),
  poolJobs: numOpt(cli['pool-jobs'], 'LOAD_TEST_POOL_JOBS', 5),
  keepData: Boolean(cli['keep-data']),
};

const prisma = new PrismaClient();
const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2, enableReadyCheck: false });

function buildBullConnection(urlString) {
  const u = new URL(urlString);
  const dbPath = u.pathname.replace(/^\//, '');
  const db = dbPath ? Number.parseInt(dbPath, 10) : 0;
  return {
    host: u.hostname,
    port: u.port ? Number.parseInt(u.port, 10) : 6379,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(Number.isInteger(db) && db > 0 ? { db } : {}),
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
}

// Track synthetic DB records & Redis keys created during this run for deterministic cleanup.
const createdCustomerPhones = new Set();
const createdTransactionIds = new Set();
const createdCheckoutIds = new Set();
const runId = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomMac() {
  const bytes = crypto.randomBytes(5);
  return ['02', ...Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))]
    .join(':')
    .toUpperCase();
}

function randomKenyanPhone() {
  // 254799xxxxxx synthetic test block (always cleaned up afterward)
  const suffix = String(crypto.randomInt(100000, 999999));
  return `254799${suffix}`;
}

function formatEatDarajaTimestamp(date = new Date()) {
  const eat = new Date(date.getTime() + 3 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${eat.getUTCFullYear()}` +
    `${pad(eat.getUTCMonth() + 1)}` +
    `${pad(eat.getUTCDate())}` +
    `${pad(eat.getUTCHours())}` +
    `${pad(eat.getUTCMinutes())}` +
    `${pad(eat.getUTCSeconds())}`
  );
}

function buildDarajaCallback({
  merchantRequestId,
  checkoutRequestId,
  amount,
  receiptNumber,
  phone,
}) {
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: merchantRequestId,
        CheckoutRequestID: checkoutRequestId,
        ResultCode: 0,
        ResultDesc: 'The service request is processed successfully.',
        CallbackMetadata: {
          Item: [
            { Name: 'Amount', Value: amount },
            { Name: 'MpesaReceiptNumber', Value: receiptNumber },
            { Name: 'TransactionDate', Value: Number(formatEatDarajaTimestamp()) },
            { Name: 'PhoneNumber', Value: Number(phone) },
          ],
        },
      },
    },
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

function createStats(label, concurrency) {
  return {
    label,
    concurrency,
    startedAt: performance.now(),
    endedAt: 0,
    latencies: [],
    s2xx: 0,
    s3xx: 0,
    s4xx: 0,
    s429: 0,
    s5xx: 0,
    errors: 0,
    statusBreakdown: {},
  };
}

function recordOutcome(stats, latencyMs, status, err) {
  stats.latencies.push(latencyMs);
  if (err) {
    stats.errors += 1;
    const key = `ERR:${err.name || 'Error'}`;
    stats.statusBreakdown[key] = (stats.statusBreakdown[key] || 0) + 1;
    return;
  }
  stats.statusBreakdown[status] = (stats.statusBreakdown[status] || 0) + 1;
  if (status >= 200 && status < 300) stats.s2xx += 1;
  else if (status >= 300 && status < 400) stats.s3xx += 1;
  else if (status === 429) stats.s429 += 1;
  else if (status >= 400 && status < 500) stats.s4xx += 1;
  else if (status >= 500) stats.s5xx += 1;
}

function finalizeStats(stats) {
  stats.endedAt = performance.now();
  const durationSec = Math.max(0.001, (stats.endedAt - stats.startedAt) / 1000);
  const sorted = [...stats.latencies].sort((a, b) => a - b);
  const total = sorted.length;
  return {
    label: stats.label,
    concurrency: stats.concurrency,
    total,
    durationSec: Number(durationSec.toFixed(2)),
    rps: Number((total / durationSec).toFixed(1)),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length ? Number(sorted[sorted.length - 1].toFixed(1)) : 0,
    s2xx: stats.s2xx,
    s3xx: stats.s3xx,
    s4xx: stats.s4xx,
    s429: stats.s429,
    s5xx: stats.s5xx,
    errors: stats.errors,
    statusBreakdown: stats.statusBreakdown,
  };
}

async function timedFetch(url, options = {}, timeoutMs = 10_000) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Always drain body so HTTP keep-alive sockets return cleanly to the pool.
    const text = await res.text();
    return { ok: res.ok, status: res.status, headers: res.headers, text, latencyMs: performance.now() - t0, err: null };
  } catch (err) {
    return { ok: false, status: 0, headers: null, text: '', latencyMs: performance.now() - t0, err };
  }
}

async function runTimedLoad({ label, concurrency, durationMs, requestFn }) {
  const stats = createStats(label, concurrency);
  const deadline = performance.now() + durationMs;

  async function worker(workerId) {
    let seq = 0;
    while (performance.now() < deadline) {
      seq += 1;
      const out = await requestFn(workerId, seq);
      recordOutcome(stats, out.latencyMs, out.status, out.err);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));
  return finalizeStats(stats);
}

async function createSyntheticPendingTransaction(pkg, tagSuffix) {
  const phone = randomKenyanPhone();
  const macAddress = randomMac();
  const merchantRequestId = `MR_LT_${runId}_${tagSuffix}`;
  const checkoutRequestId = `ws_CO_LT_${runId}_${tagSuffix}`;
  const receiptNumber = `LT${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  createdCustomerPhones.add(phone);
  createdCheckoutIds.add(checkoutRequestId);

  const customer = await prisma.customer.upsert({
    where: { phone },
    update: { lastMacAddress: macAddress },
    create: { phone, lastMacAddress: macAddress },
  });

  const tx = await prisma.transaction.create({
    data: {
      customerId: customer.id,
      packageId: pkg.id,
      phone,
      macAddress,
      ipAddress: '10.5.50.210',
      amountKes: pkg.priceKes,
      status: 'PENDING',
      merchantRequestId,
      checkoutRequestId,
    },
  });

  createdTransactionIds.add(tx.id);
  return { tx, customer, phone, macAddress, merchantRequestId, checkoutRequestId, receiptNumber };
}

async function deleteRedisKeysByPattern(pattern) {
  let cursor = '0';
  let removed = 0;
  do {
    const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
    cursor = nextCursor;
    if (keys.length) {
      await redis.del(...keys);
      removed += keys.length;
    }
  } while (cursor !== '0');
  return removed;
}

async function cleanupSyntheticData() {
  if (CFG.keepData) {
    console.log('\n[--keep-data] Skipping synthetic DB and Redis rate-limit cleanup.');
    return;
  }

  const phones = Array.from(createdCustomerPhones);
  const txIds = Array.from(createdTransactionIds);
  const checkoutIds = Array.from(createdCheckoutIds);

  // Also capture any transactions created via POST /api/payments/stk-push for our synthetic phones
  if (phones.length) {
    const extraTxs = await prisma.transaction.findMany({
      where: { phone: { in: phones } },
      select: { id: true, checkoutRequestId: true },
    });
    for (const t of extraTxs) {
      txIds.push(t.id);
      if (t.checkoutRequestId) checkoutIds.push(t.checkoutRequestId);
    }
  }

  const uniqueTxIds = [...new Set(txIds)];
  const uniqueCheckoutIds = [...new Set(checkoutIds)];

  const deletedCounts = {
    smsLogs: 0,
    vouchers: 0,
    callbacks: 0,
    sessions: 0,
    transactions: 0,
    customers: 0,
    redisRateKeys: 0,
  };

  if (phones.length || uniqueTxIds.length) {
    const smsRes = prisma.smsNotification?.deleteMany
      ? await prisma.smsNotification
          .deleteMany({
            where: {
              OR: [
                ...(phones.length ? [{ phone: { in: phones } }] : []),
                ...(uniqueTxIds.length ? [{ transactionId: { in: uniqueTxIds } }] : []),
              ],
            },
          })
          .catch(() => ({ count: 0 }))
      : { count: 0 };
    deletedCounts.smsLogs = smsRes.count;
  }
  if (uniqueTxIds.length) {
    const vRes = await prisma.voucher.deleteMany({ where: { transactionId: { in: uniqueTxIds } } });
    deletedCounts.vouchers = vRes.count;
  }
  if (uniqueTxIds.length || uniqueCheckoutIds.length) {
    const cbRes = await prisma.paymentCallback.deleteMany({
      where: {
        OR: [
          ...(uniqueTxIds.length ? [{ transactionId: { in: uniqueTxIds } }] : []),
          ...(uniqueCheckoutIds.length ? [{ checkoutRequestId: { in: uniqueCheckoutIds } }] : []),
        ],
      },
    });
    deletedCounts.callbacks = cbRes.count;
  }
  if (uniqueTxIds.length) {
    const sessRes = await prisma.session.deleteMany({ where: { transactionId: { in: uniqueTxIds } } });
    deletedCounts.sessions = sessRes.count;
    const txRes = await prisma.transaction.deleteMany({ where: { id: { in: uniqueTxIds } } });
    deletedCounts.transactions = txRes.count;
  }
  if (phones.length) {
    const custRes = await prisma.customer.deleteMany({ where: { phone: { in: phones } } });
    deletedCounts.customers = custRes.count;
  }

  // Clear only local load-test rate-limit keys in Redis so normal dev testing isn't throttled afterward.
  for (const prefix of ['rl:stk-ip:*', 'rl:stk-phone:*', 'rl:mpesa-cb:*', 'rl:public:*', 'rl:catalog-read:*']) {
    deletedCounts.redisRateKeys += await deleteRedisKeysByPattern(prefix).catch(() => 0);
  }

  console.log('\n=== Cleanup Summary ===');
  console.log(JSON.stringify(deletedCounts));
}

function pad(str, width, right = false) {
  const s = String(str);
  if (s.length >= width) return s;
  return right ? ' '.repeat(width - s.length) + s : s + ' '.repeat(width - s.length);
}

function printSummaryTable(results) {
  console.log('\n=== Load Test Summary ===');
  const header = [
    pad('Scenario', 34),
    pad('Conc/Reqs', 12, true),
    pad('Req/s', 9, true),
    pad('p50ms', 8, true),
    pad('p95ms', 8, true),
    pad('p99ms', 8, true),
    pad('2xx', 6, true),
    pad('4xx', 5, true),
    pad('429', 5, true),
    pad('5xx', 5, true),
    pad('Err', 5, true),
  ].join(' | ');
  console.log(header);
  console.log('-'.repeat(header.length));
  for (const r of results) {
    console.log(
      [
        pad(r.label, 34),
        pad(`${r.concurrency}/${r.total}`, 12, true),
        pad(r.rps.toFixed(1), 9, true),
        pad(r.p50.toFixed(1), 8, true),
        pad(r.p95.toFixed(1), 8, true),
        pad(r.p99.toFixed(1), 8, true),
        pad(r.s2xx, 6, true),
        pad(r.s4xx, 5, true),
        pad(r.s429, 5, true),
        pad(r.s5xx, 5, true),
        pad(r.errors, 5, true),
      ].join(' | '),
    );
  }
}

async function main() {
  console.log('=== Wi-Fi Billing Local Load Test ===');
  console.log(`Target: ${BASE_URL} | cLight=${CFG.cLight} (${CFG.lightMs}ms) | cHeavy=${CFG.cHeavy} (${CFG.heavyMs}ms) | stkBurst=${CFG.stkBurst} | race=${CFG.raceCount}`);

  // Pre-flight health & package discovery
  const preHealth = await timedFetch(`${BASE_URL}/health`);
  if (preHealth.err || preHealth.status !== 200) {
    console.error(
      `Pre-flight /health failed (status=${preHealth.status}, err=${preHealth.err?.message || 'none'}). Start Redis and the server ("npm run dev:stable") first.`,
    );
    process.exit(1);
  }
  const healthJson = JSON.parse(preHealth.text);
  console.log(
    `Pre-flight /health: HTTP 200 (${preHealth.latencyMs.toFixed(1)}ms) | driver=${healthJson.routerDriver} | postgres=${healthJson.dependencies?.postgres?.status} (${healthJson.dependencies?.postgres?.latencyMs}ms) | redis=${healthJson.dependencies?.redis?.status} (${healthJson.dependencies?.redis?.latencyMs}ms)`,
  );

  const activePkg = await prisma.package.findFirst({
    where: { isActive: true },
    orderBy: [{ sortOrder: 'asc' }, { priceKes: 'asc' }],
  });
  if (!activePkg) {
    console.error('No active Package found in PostgreSQL. Run "npm run db:seed" first.');
    process.exit(1);
  }

  const allResults = [];

  // -------------------------------------------------------------------------
  // Scenario A: Read Baseline (GET /health & GET / -> /portal/)
  // -------------------------------------------------------------------------
  console.log('\n[Scenario A] Running Read Baseline (GET /health & GET / -> /portal/)...');
  const aHealthLight = await runTimedLoad({
    label: `A1. GET /health (${CFG.cLight}c)`,
    concurrency: CFG.cLight,
    durationMs: CFG.lightMs,
    requestFn: () => timedFetch(`${BASE_URL}/health`),
  });
  allResults.push(aHealthLight);

  const aHealthHeavy = await runTimedLoad({
    label: `A2. GET /health (${CFG.cHeavy}c)`,
    concurrency: CFG.cHeavy,
    durationMs: CFG.heavyMs,
    requestFn: () => timedFetch(`${BASE_URL}/health`),
  });
  allResults.push(aHealthHeavy);

  const aRootLight = await runTimedLoad({
    label: `A3. GET / -> /portal/ (${CFG.cLight}c)`,
    concurrency: CFG.cLight,
    durationMs: CFG.lightMs,
    requestFn: () => timedFetch(`${BASE_URL}/?mac=02:AA:BB:CC:DD:01`, { redirect: 'follow' }),
  });
  allResults.push(aRootLight);

  const aRootHeavy = await runTimedLoad({
    label: `A4. GET / -> /portal/ (${CFG.cHeavy}c)`,
    concurrency: CFG.cHeavy,
    durationMs: CFG.heavyMs,
    requestFn: () => timedFetch(`${BASE_URL}/?mac=02:AA:BB:CC:DD:02`, { redirect: 'follow' }),
  });
  allResults.push(aRootHeavy);

  const aPortalDirect = await runTimedLoad({
    label: `A5. GET /portal/ direct (${CFG.cHeavy}c)`,
    concurrency: CFG.cHeavy,
    durationMs: CFG.heavyMs,
    requestFn: () => timedFetch(`${BASE_URL}/portal/?mac=02:AA:BB:CC:DD:03`),
  });
  allResults.push(aPortalDirect);

  const aLiveHeavy = await runTimedLoad({
    label: `A6. GET /health/live (${CFG.cHeavy}c)`,
    concurrency: CFG.cHeavy,
    durationMs: CFG.lightMs,
    requestFn: () => timedFetch(`${BASE_URL}/health/live`),
  });
  allResults.push(aLiveHeavy);

  // -------------------------------------------------------------------------
  // Scenario B: Rate Limiter Verification (POST /api/payments/stk-push)
  // -------------------------------------------------------------------------
  console.log(`\n[Scenario B] Firing ${CFG.stkBurst} STK Push burst requests from same IP & phone...`);
  const burstPhone = randomKenyanPhone();
  createdCustomerPhones.add(burstPhone);

  // Ensure clean rate-limit buckets for this test phone & local IP before measuring exact threshold
  await deleteRedisKeysByPattern('rl:stk-ip:*');
  await deleteRedisKeysByPattern(`rl:stk-phone:*${burstPhone}*`);

  const bStats = createStats(`B. POST /stk-push (${CFG.stkBurst} burst)`, 10);
  let sample429Body = null;
  let sampleRateLimitHeader = null;
  const stkStatuses = [];

  // Send 10 concurrent waves up to CFG.stkBurst requests using local format 0799... (tests normalization too)
  const localBurstPhone = `0${burstPhone.slice(3)}`;
  const queueIdx = Array.from({ length: CFG.stkBurst }, (_, i) => i);
  const stkWorkers = Array.from({ length: 10 }, async () => {
    while (queueIdx.length) {
      const idx = queueIdx.shift();
      if (idx === undefined) break;
      const body = JSON.stringify({
        packageId: activePkg.id,
        phone: localBurstPhone,
        mac: randomMac(),
        ip: `10.5.51.${(idx % 200) + 10}`,
      });
      const out = await timedFetch(`${BASE_URL}/api/payments/stk-push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      recordOutcome(bStats, out.latencyMs, out.status, out.err);
      stkStatuses.push(out.status);
      if (out.status === 429 && !sample429Body) {
        sample429Body = out.text;
        sampleRateLimitHeader = out.headers?.get('ratelimit') || out.headers?.get('retry-after') || null;
      }
    }
  });
  await Promise.all(stkWorkers);
  const bResult = finalizeStats(bStats);
  allResults.push(bResult);
  console.log(
    `  Scenario B breakdown: ${JSON.stringify(bResult.statusBreakdown)} | ratelimit header="${sampleRateLimitHeader || 'none'}" | 429 body=${sample429Body || 'none'}`,
  );

  // -------------------------------------------------------------------------
  // Scenario C: M-Pesa Webhook Idempotency Race (20 identical concurrent callbacks)
  // -------------------------------------------------------------------------
  console.log(`\n[Scenario C] Firing ${CFG.raceCount} identical concurrent ResultCode=0 callbacks...`);
  await deleteRedisKeysByPattern('rl:mpesa-cb:*');

  const raceData = await createSyntheticPendingTransaction(activePkg, 'RACE');
  const racePayload = JSON.stringify(
    buildDarajaCallback({
      merchantRequestId: raceData.merchantRequestId,
      checkoutRequestId: raceData.checkoutRequestId,
      amount: activePkg.priceKes,
      receiptNumber: raceData.receiptNumber,
      phone: raceData.phone,
    }),
  );

  const cStats = createStats(`C. Webhook Race (${CFG.raceCount}x same tx)`, CFG.raceCount);
  await Promise.all(
    Array.from({ length: CFG.raceCount }, async () => {
      const out = await timedFetch(
        `${BASE_URL}/api/mpesa/callback/${encodeURIComponent(CALLBACK_SECRET)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: racePayload,
        },
      );
      recordOutcome(cStats, out.latencyMs, out.status, out.err);
    }),
  );
  const cResult = finalizeStats(cStats);
  allResults.push(cResult);

  // Wait up to 8s for BullMQ authorize-session worker to provision session & voucher
  let raceSessions = [];
  let raceVouchers = [];
  let raceTx = null;
  const raceWaitStart = performance.now();
  for (let i = 0; i < 32; i += 1) {
    raceTx = await prisma.transaction.findUnique({ where: { id: raceData.tx.id } });
    raceSessions = await prisma.session.findMany({ where: { transactionId: raceData.tx.id } });
    raceVouchers = await prisma.voucher.findMany({ where: { transactionId: raceData.tx.id } });
    if (
      raceTx?.status === 'PAID' &&
      raceSessions.length >= 1 &&
      raceSessions[0].status === 'ACTIVE' &&
      raceVouchers.length >= 1
    ) {
      break;
    }
    await sleep(250);
  }
  const raceProvisionMs = Math.round(performance.now() - raceWaitStart);
  const raceCallbacks = await prisma.paymentCallback.findMany({
    where: { checkoutRequestId: raceData.checkoutRequestId },
    select: { id: true, isDuplicate: true, resultCode: true },
  });
  const duplicateFlags = raceCallbacks.filter((c) => c.isDuplicate).length;
  const primaryCallbacks = raceCallbacks.length - duplicateFlags;

  const raceAudit = {
    txStatus: raceTx?.status || 'MISSING',
    sessionCount: raceSessions.length,
    sessionStatus: raceSessions[0]?.status || 'NONE',
    voucherCount: raceVouchers.length,
    callbacksArchived: raceCallbacks.length,
    primaryProcessed: primaryCallbacks,
    markedDuplicate: duplicateFlags,
    workerSettleMs: raceProvisionMs,
    http5xx: cResult.s5xx,
    passed:
      cResult.s5xx === 0 &&
      cResult.errors === 0 &&
      raceTx?.status === 'PAID' &&
      raceSessions.length === 1 &&
      raceSessions[0]?.status === 'ACTIVE' &&
      raceVouchers.length === 1,
  };
  console.log('  Scenario C idempotency verification:', JSON.stringify(raceAudit));

  // -------------------------------------------------------------------------
  // Scenario D: DB Connection Pool & BullMQ Worker Check Under Load
  // -------------------------------------------------------------------------
  console.log(
    `\n[Scenario D] Running mixed load (${CFG.poolConcurrency}c for ${CFG.poolMs}ms) + ${CFG.poolJobs} concurrent BullMQ webhook settlements + /health probes...`,
  );
  await deleteRedisKeysByPattern('rl:public:*');
  await deleteRedisKeysByPattern('rl:catalog-read:*');
  await deleteRedisKeysByPattern('rl:mpesa-cb:*');

  const bullConn = buildBullConnection(redisUrl);
  const monitoredQueueNames = [
    'authorize-session',
    'provision-session',
    'router-sync',
    'tether-monitor',
    'reconcile-sessions',
  ];
  const queues = monitoredQueueNames.map((name) => new Queue(name, { connection: bullConn }));

  const beforeFailed = {};
  for (let i = 0; i < queues.length; i += 1) {
    const counts = await queues[i].getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed');
    beforeFailed[monitoredQueueNames[i]] = counts.failed || 0;
  }

  // Prepare N synthetic PENDING transactions to settle mid-load
  const poolTxList = [];
  for (let i = 0; i < CFG.poolJobs; i += 1) {
    poolTxList.push(await createSyntheticPendingTransaction(activePkg, `POOL_${i}`));
  }

  const healthProbeStats = createStats('D2. /health probes (under load)', 1);
  let probing = true;
  let healthUnhealthyCount = 0;

  const probeLoop = (async () => {
    while (probing) {
      const out = await timedFetch(`${BASE_URL}/health`, {}, 5000);
      recordOutcome(healthProbeStats, out.latencyMs, out.status, out.err);
      if (out.status === 200) {
        try {
          const parsed = JSON.parse(out.text);
          if (parsed.status !== 'ok' || parsed.dependencies?.postgres?.status !== 'up' || parsed.dependencies?.redis?.status !== 'up') {
            healthUnhealthyCount += 1;
          }
        } catch {
          healthUnhealthyCount += 1;
        }
      } else {
        healthUnhealthyCount += 1;
      }
      await sleep(250);
    }
  })();

  // Fire the 5 webhook settlements 500ms into the mixed HTTP storm so BullMQ workers contend with HTTP DB reads
  const webhookStorm = (async () => {
    await sleep(500);
    const cbRes = await Promise.all(
      poolTxList.map((item) =>
        timedFetch(`${BASE_URL}/api/mpesa/callback/${encodeURIComponent(CALLBACK_SECRET)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            buildDarajaCallback({
              merchantRequestId: item.merchantRequestId,
              checkoutRequestId: item.checkoutRequestId,
              amount: activePkg.priceKes,
              receiptNumber: item.receiptNumber,
              phone: item.phone,
            }),
          ),
        }),
      ),
    );
    return cbRes;
  })();

  const dMixedResult = await runTimedLoad({
    label: `D1. Mixed HTTP (${CFG.poolConcurrency}c)`,
    concurrency: CFG.poolConcurrency,
    durationMs: CFG.poolMs,
    requestFn: (workerId, seq) => {
      const pick = (workerId + seq) % 10;
      if (pick < 4) return timedFetch(`${BASE_URL}/health`);
      if (pick < 7) return timedFetch(`${BASE_URL}/portal/?mac=02:BB:CC:DD:EE:${String(workerId % 99).padStart(2, '0')}`);
      return timedFetch(`${BASE_URL}/api/packages`);
    },
  });

  const webhookStormRes = await webhookStorm;
  probing = false;
  await probeLoop;
  const dProbeResult = finalizeStats(healthProbeStats);

  allResults.push(dMixedResult);
  allResults.push(dProbeResult);

  // Wait up to 8s for all 5 mid-load BullMQ authorize-session jobs to complete
  const poolTxIds = poolTxList.map((x) => x.tx.id);
  let activeSessionsUnderLoad = 0;
  let vouchersUnderLoad = 0;
  const poolSettleStart = performance.now();
  for (let i = 0; i < 32; i += 1) {
    activeSessionsUnderLoad = await prisma.session.count({
      where: { transactionId: { in: poolTxIds }, status: 'ACTIVE' },
    });
    vouchersUnderLoad = await prisma.voucher.count({
      where: { transactionId: { in: poolTxIds }, source: 'PAYMENT' },
    });
    if (activeSessionsUnderLoad === CFG.poolJobs && vouchersUnderLoad === CFG.poolJobs) break;
    await sleep(250);
  }
  const poolSettleMs = Math.round(performance.now() - poolSettleStart);

  const queueSnapshot = {};
  let newFailedJobs = 0;
  for (let i = 0; i < queues.length; i += 1) {
    const name = monitoredQueueNames[i];
    const counts = await queues[i].getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed');
    queueSnapshot[name] = counts;
    newFailedJobs += Math.max(0, (counts.failed || 0) - (beforeFailed[name] || 0));
    await queues[i].close();
  }

  const poolAudit = {
    mixedStatusBreakdown: dMixedResult.statusBreakdown,
    healthProbesTotal: dProbeResult.total,
    healthUnhealthyCount,
    webhooksSent: webhookStormRes.length,
    webhooks200: webhookStormRes.filter((r) => r.status === 200).length,
    sessionsProvisionedActive: `${activeSessionsUnderLoad}/${CFG.poolJobs}`,
    vouchersIssued: `${vouchersUnderLoad}/${CFG.poolJobs}`,
    workerSettleMs: poolSettleMs,
    newFailedJobs,
    queues: queueSnapshot,
  };
  console.log('  Scenario D pool & worker audit:', JSON.stringify(poolAudit));

  // Print clean summary table
  printSummaryTable(allResults);

  // Final machine-readable assertions check
  const checks = {
    scenarioA_zero5xx: aHealthLight.s5xx === 0 && aHealthHeavy.s5xx === 0 && aRootLight.s5xx === 0 && aRootHeavy.s5xx === 0,
    scenarioB_rateLimited429: bResult.s429 > 0 && (bResult.statusBreakdown[500] || 0) === 0 && bResult.errors === 0,
    scenarioC_idempotentSingleSessionAndVoucher: raceAudit.passed,
    scenarioD_healthResponsiveAndWorkersHealthy:
      healthUnhealthyCount === 0 &&
      activeSessionsUnderLoad === CFG.poolJobs &&
      vouchersUnderLoad === CFG.poolJobs &&
      newFailedJobs === 0,
  };
  console.log('\n=== Verification Assertions ===');
  console.log(JSON.stringify(checks, null, 2));

  if (!Object.values(checks).every(Boolean)) {
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error('Load test failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await cleanupSyntheticData();
    } catch (cleanErr) {
      console.error('Cleanup error:', cleanErr.message);
    }
    await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
  });
