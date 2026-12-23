import { config } from '../src/config/index.js';
import { disconnectRedis } from '../src/lib/redis.js';
import { mpesaService } from '../src/services/mpesa.js';

const skipCallback = process.argv.includes('--skip-callback');

function statusTag(ok, label) {
  return ok ? '[OK]     ' : `[${String(label || 'FAIL').toUpperCase().padEnd(7)}]`;
}

async function main() {
  console.log('=== M-Pesa Daraja Diagnostics (No Secrets Exposed) ===');
  console.log(`Environment : ${config.mpesa.env} (${config.mpesa.baseUrl})`);
  console.log(`Local Port  : ${config.port}`);
  console.log('');

  const report = await mpesaService.runDiagnostics({
    checkCallbackReachability: !skipCallback,
  });

  console.log('1. Configuration (.env)');
  for (const field of Object.values(report.config.fields)) {
    const detail = field.ok
      ? field.value
        ? `(${field.value})`
        : `(set, ${field.length} chars — value hidden)`
      : `— ${field.fix}`;
    console.log(`   ${statusTag(field.ok, field.status)} ${field.key} ${detail}`);
  }

  console.log('');
  console.log('2. Daraja OAuth Token Request');
  const oauthTag = report.oauth.ok ? 'OK' : report.oauth.attempted ? 'FAIL' : 'SKIP';
  const oauthTiming = report.oauth.latencyMs !== null ? ` (${report.oauth.latencyMs}ms)` : '';
  console.log(`   ${statusTag(report.oauth.ok, oauthTag)} ${report.oauth.message}${oauthTiming}`);
  if (!report.oauth.ok && report.oauth.code) {
    console.log(`             Code: ${report.oauth.code}`);
  }

  console.log('');
  console.log('3. Public Callback URL Reachability');
  const cbTag = report.callbackReachability.ok
    ? 'OK'
    : report.callbackReachability.attempted
      ? 'FAIL'
      : skipCallback
        ? 'SKIP'
        : 'MISSING';
  console.log(`   ${statusTag(report.callbackReachability.ok, cbTag)} ${report.callbackReachability.message}`);

  console.log('');
  if (report.overallReady) {
    console.log('RESULT: READY for real M-Pesa Daraja STK Push testing.');
    process.exitCode = 0;
  } else {
    console.log('RESULT: NOT READY. Fix the items marked above, restart the server, and re-run "npm run mpesa:check".');
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error('Diagnostics failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectRedis().catch(() => {});
  });
