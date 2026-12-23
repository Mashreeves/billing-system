import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = 'postgresql://billing:test@localhost:5432/wifi_billing_test';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.ROUTER_DRIVER = 'mock';
process.env.ENABLE_WORKERS = 'false';

const { createApp } = await import('../src/app.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

describe('Phase 5: Captive Portal, Admin Console & MikroTik Artifacts', () => {
  let server;
  let baseUrl;

  before(async () => {
    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('redirects / to /portal/ while preserving MikroTik hotspot query parameters', async () => {
    const res = await fetch(`${baseUrl}/?mac=AA:BB:CC:DD:EE:FF&ip=10.5.50.25`, {
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/portal/?mac=AA:BB:CC:DD:EE:FF&ip=10.5.50.25');
  });

  it('serves Captive Portal HTML/CSS/JS with zero external CDNs and MikroTik-safe CSP', async () => {
    const res = await fetch(`${baseUrl}/portal/`);
    const html = await res.text();
    const csp = res.headers.get('content-security-policy') || '';

    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    assert.match(html, /src="\/socket\.io\/socket\.io(\.min)?\.js"/);
    assert.match(html, /src="\/portal\/portal\.js"/);
    assert.doesNotMatch(html, /https?:\/\/cdn|unpkg\.com|fonts\.googleapis\.com/i);

    // CSP keeps strict script-src 'self' while allowing ws:/wss: and MikroTik form-action
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /connect-src 'self' ws: wss:/);
    assert.match(csp, /form-action 'self' http: https:/);
    assert.doesNotMatch(csp, /upgrade-insecure-requests/);

    const jsRes = await fetch(`${baseUrl}/portal/portal.js`);
    assert.equal(jsRes.status, 200);
    const cssRes = await fetch(`${baseUrl}/portal/portal.css`);
    assert.equal(cssRes.status, 200);
  });

  it('serves Admin Dashboard UI HTML/CSS/JS cleanly', async () => {
    const res = await fetch(`${baseUrl}/admin/`);
    const html = await res.text();

    assert.equal(res.status, 200);
    assert.match(html, /WiFi Billing Admin/);
    const jsMatch = html.match(/src="(\/admin\/assets\/[^"]+\.js)"/);
    const cssMatch = html.match(/href="(\/admin\/assets\/[^"]+\.css)"/);
    assert.ok(jsMatch, 'Expected built Vite JS bundle script in /admin/ HTML');
    assert.ok(cssMatch, 'Expected built Vite CSS bundle link in /admin/ HTML');

    const jsRes = await fetch(`${baseUrl}${jsMatch[1]}`);
    assert.equal(jsRes.status, 200);
    const cssRes = await fetch(`${baseUrl}${cssMatch[1]}`);
    assert.equal(cssRes.status, 200);
  });

  it('keeps MikroTik setup script profiles in exact sync with prisma/seed.js', async () => {
    const [rsc, loginHtml, seedJs] = await Promise.all([
      fs.readFile(path.join(ROOT_DIR, 'mikrotik/hotspot-setup.rsc'), 'utf8'),
      fs.readFile(path.join(ROOT_DIR, 'mikrotik/hotspot-html/login.html'), 'utf8'),
      fs.readFile(path.join(ROOT_DIR, 'prisma/seed.js'), 'utf8'),
    ]);

    const seedProfiles = [...seedJs.matchAll(/routerProfileName:\s*'([^']+)'/g)].map((m) => m[1]);
    assert.equal(seedProfiles.length, 4);

    for (const profile of seedProfiles) {
      assert.ok(
        rsc.includes(`name="${profile}"`),
        `Expected mikrotik/hotspot-setup.rsc to define profile "${profile}"`,
      );
    }

    assert.match(rsc, /\/ip\/hotspot\/walled-garden\/ip/);
    assert.match(rsc, /billing-api-group/);
    assert.match(loginHtml, /\$\(mac\)/);
    assert.match(loginHtml, /\$\(link-login-only-esc\)/);
  });
});
