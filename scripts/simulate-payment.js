import crypto from 'node:crypto';
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

// Hard safety guard: never allow synthetic payment simulation in production.
if ((process.env.NODE_ENV || '').trim().toLowerCase() === 'production') {
  console.error('Refusing to run scripts/simulate-payment.js when NODE_ENV=production.');
  process.exit(1);
}

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.SIMULATE_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const CALLBACK_SECRET = (process.env.MPESA_CALLBACK_SECRET || '').trim();

if (!CALLBACK_SECRET) {
  console.error('MPESA_CALLBACK_SECRET must be set in .env before running simulate-payment.');
  process.exit(1);
}

const prisma = new PrismaClient();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function randomMac() {
  const bytes = crypto.randomBytes(5);
  // 02 prefix = locally administered unicast MAC so it never collides with real hardware.
  return ['02', ...Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))]
    .join(':')
    .toUpperCase();
}

function randomKenyanPhone() {
  const suffix = String(crypto.randomInt(10000000, 99999999));
  return `2547${suffix}`;
}

function buildDarajaCallback({
  merchantRequestId,
  checkoutRequestId,
  amount,
  receiptNumber,
  phone,
  resultCode = 0,
  resultDesc = 'The service request is processed successfully.',
}) {
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: merchantRequestId,
        CheckoutRequestID: checkoutRequestId,
        ResultCode: resultCode,
        ResultDesc: resultDesc,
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

async function postCallback(secret, payload) {
  const response = await fetch(`${BASE_URL}/api/mpesa/callback/${encodeURIComponent(secret)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function main() {
  console.log('=== WiFi Billing Dev Payment Simulator ===');
  console.log(`Target API: ${BASE_URL} (NODE_ENV=${process.env.NODE_ENV || 'development'})`);

  // Verify local server is reachable before mutating test records.
  try {
    const healthRes = await fetch(`${BASE_URL}/health`);
    const health = await healthRes.json().catch(() => ({}));
    console.log(
      `Health check: HTTP ${healthRes.status} (status=${health.status}, postgres=${health.dependencies?.postgres?.status}, redis=${health.dependencies?.redis?.status}, routerDriver=${health.routerDriver})`,
    );
  } catch (error) {
    console.error(`Cannot reach local server at ${BASE_URL}. Start it first with "npm run dev".`);
    console.error(`Details: ${error.message}`);
    process.exit(1);
  }

  // 1. Pick an active package and create a PENDING Transaction directly in the DB
  console.log('\n--- Step 1: Create PENDING Transaction in DB ---');
  const pkg = await prisma.package.findFirst({
    where: { isActive: true },
    orderBy: [{ sortOrder: 'asc' }, { priceKes: 'asc' }],
  });

  if (!pkg) {
    console.error('No active packages found in database. Run "npm run db:seed" first.');
    process.exit(1);
  }

  const runTag = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const phone = randomKenyanPhone();
  const macAddress = randomMac();
  const merchantRequestId = `MR_SIM_${runTag}`;
  const checkoutRequestId = `ws_CO_SIM_${runTag}`;
  const receiptNumber = `SIM${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  const customer = await prisma.customer.upsert({
    where: { phone },
    update: { lastMacAddress: macAddress },
    create: { phone, lastMacAddress: macAddress },
  });

  const pendingTx = await prisma.transaction.create({
    data: {
      customerId: customer.id,
      packageId: pkg.id,
      phone,
      macAddress,
      ipAddress: '10.5.50.99',
      amountKes: pkg.priceKes,
      status: 'PENDING',
      merchantRequestId,
      checkoutRequestId,
    },
  });

  console.log(
    JSON.stringify(
      {
        package: { id: pkg.id, code: pkg.code, name: pkg.name, priceKes: pkg.priceKes, durationMinutes: pkg.durationMinutes },
        transactionId: pendingTx.id,
        status: pendingTx.status,
        checkoutRequestId,
        phone,
        macAddress,
      },
      null,
      2,
    ),
  );

  // 2. POST a realistic successful Daraja callback
  console.log('\n--- Step 2: POST Successful Daraja Callback (/api/mpesa/callback/[REDACTED]) ---');
  const successPayload = buildDarajaCallback({
    merchantRequestId,
    checkoutRequestId,
    amount: pkg.priceKes,
    receiptNumber,
    phone,
  });

  const firstCbRes = await postCallback(CALLBACK_SECRET, successPayload);
  console.log(`HTTP ${firstCbRes.status}:`, JSON.stringify(firstCbRes.body));

  // 3. Wait a few seconds for BullMQ authorize-session worker, then inspect DB state
  console.log('\n--- Step 3: Wait 3s & Check Transaction and Session ---');
  await sleep(3000);

  const settledTx = await prisma.transaction.findUnique({
    where: { id: pendingTx.id },
    include: { session: true },
  });
  const sessionsAfterFirst = await prisma.session.findMany({
    where: { transactionId: pendingTx.id },
  });

  console.log(
    JSON.stringify(
      {
        transactionId: settledTx.id,
        transactionStatus: settledTx.status,
        mpesaReceiptNumber: settledTx.mpesaReceiptNumber,
        paidAt: settledTx.paidAt,
        sessionExists: Boolean(settledTx.session),
        sessionCount: sessionsAfterFirst.length,
        session: settledTx.session
          ? {
              id: settledTx.session.id,
              status: settledTx.session.status,
              routerUsername: settledTx.session.routerUsername,
              routerUserId: settledTx.session.routerUserId,
              startsAt: settledTx.session.startsAt,
              expiresAt: settledTx.session.expiresAt,
            }
          : null,
      },
      null,
      2,
    ),
  );

  // 4. Send the SAME callback again and prove no second Session was created
  console.log('\n--- Step 4: Replay Identical Callback (Idempotency Check) ---');
  const duplicateCbRes = await postCallback(CALLBACK_SECRET, successPayload);
  console.log(`HTTP ${duplicateCbRes.status}:`, JSON.stringify(duplicateCbRes.body));

  await sleep(1500);

  const sessionsAfterReplay = await prisma.session.findMany({
    where: { transactionId: pendingTx.id },
  });
  const callbacksForTx = await prisma.paymentCallback.findMany({
    where: { checkoutRequestId },
    orderBy: { receivedAt: 'asc' },
    select: { id: true, isDuplicate: true, resultCode: true, receivedAt: true },
  });

  console.log(
    JSON.stringify(
      {
        sessionCountBeforeReplay: sessionsAfterFirst.length,
        sessionCountAfterReplay: sessionsAfterReplay.length,
        noSecondSessionCreated:
          sessionsAfterReplay.length === 1 &&
          sessionsAfterReplay[0].id === sessionsAfterFirst[0]?.id,
        rawCallbacksArchived: callbacksForTx.length,
        duplicateFlags: callbacksForTx.map((c) => c.isDuplicate),
      },
      null,
      2,
    ),
  );

  // 5a. Wrong amount callback
  console.log('\n--- Step 5a: Callback with Wrong Amount ---');
  const wrongAmount = pkg.priceKes > 1 ? pkg.priceKes - 1 : pkg.priceKes + 10;
  const mismatchCheckoutId = `ws_CO_SIM_BADAMT_${runTag}`;
  const mismatchMerchantId = `MR_SIM_BADAMT_${runTag}`;
  const mismatchTx = await prisma.transaction.create({
    data: {
      customerId: customer.id,
      packageId: pkg.id,
      phone,
      macAddress: randomMac(),
      ipAddress: '10.5.50.100',
      amountKes: pkg.priceKes,
      status: 'PENDING',
      merchantRequestId: mismatchMerchantId,
      checkoutRequestId: mismatchCheckoutId,
    },
  });

  const wrongAmountPayload = buildDarajaCallback({
    merchantRequestId: mismatchMerchantId,
    checkoutRequestId: mismatchCheckoutId,
    amount: wrongAmount,
    receiptNumber: `BAD${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
    phone,
  });

  const mismatchCbRes = await postCallback(CALLBACK_SECRET, wrongAmountPayload);
  await sleep(1500);

  const mismatchTxAfter = await prisma.transaction.findUnique({
    where: { id: mismatchTx.id },
    include: { session: true },
  });

  console.log(
    JSON.stringify(
      {
        expectedAmountKes: pkg.priceKes,
        sentAmountKes: wrongAmount,
        callbackHttpStatus: mismatchCbRes.status,
        callbackResponse: mismatchCbRes.body,
        transactionStatus: mismatchTxAfter.status,
        resultCode: mismatchTxAfter.resultCode,
        resultDesc: mismatchTxAfter.resultDesc,
        sessionCreated: Boolean(mismatchTxAfter.session),
      },
      null,
      2,
    ),
  );

  // 5b. Bad callback secret
  console.log('\n--- Step 5b: Callback with Invalid Secret ---');
  const badSecretRes = await postCallback('invalid-forged-secret-00000000', successPayload);
  console.log(
    JSON.stringify(
      {
        httpStatus: badSecretRes.status,
        response: badSecretRes.body,
        rejected: badSecretRes.status === 401,
      },
      null,
      2,
    ),
  );

  console.log('\n=== Simulation Complete ===');
}

main()
  .catch((error) => {
    console.error('Simulation failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
