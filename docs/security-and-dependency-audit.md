# Security Hardening & Dependency Audit Report (Stage G)

**Audit Date:** 2026-12-23  
**Policy:** Read-only `npm audit` inspection on root (`package.json`) and Admin SPA (`admin/package.json`). `npm audit fix --force` was **NOT** run to avoid breaking upgrades.

---

## 1. Application Security Controls Verified

| Control | Implementation | Verification |
| --- | --- | --- |
| **Helmet & Strict CSP** | `src/app.js`: `default-src 'self'`, `script-src 'self'`, `style-src 'self'` + exact SHA-256 hash (`'sha256-nzTgYzXYDNe6BAHiiI7NNlfK8n/auuOAhh2t92YvuXo='`) for `@radix-ui/react-dialog`'s `react-remove-scroll`, `script-src-attr 'none'`, `object-src 'none'`, `frame-ancestors 'self'`, `base-uri 'self'`, `img-src 'self' data:`, `connect-src 'self' ws: wss:`, `form-action 'self' http: https:` (required for MikroTik local hotspot login POST). Zero `'unsafe-inline'` or `'unsafe-eval'`. | Automated assertions in `stageG-hardening.vitest.test.js`, `phase5.ui-and-mikrotik.test.js`, and Playwright E2E zero-CSP-violation checks |
| **Secure Admin Cookies & CSRF** | `src/middleware/auth.js`: `wifi_admin_session` (`httpOnly: true`, `sameSite: 'lax'`, `secure: true` in production / HTTPS), paired with double-submit `wifi_admin_csrf` cookie + timing-safe `X-CSRF-Token` validation (`verifyCsrfForCookieAuth`) on every state-changing admin route. | Verified in `stage2-admin-auth.vitest.test.js` & `stageG-hardening.vitest.test.js` |
| **CORS Lockdown** | `src/config/index.js` + `src/app.js`: refuses `CORS_ORIGIN=*` when `NODE_ENV=production` because credentialed cookies require explicit allowed origins. | Unit-tested in `stageG-hardening.vitest.test.js` |
| **Server-Side RBAC & Password Rotation** | `requireOwner` enforces `OWNER`-only access on `/system/info`, `/mpesa/diagnostics`, `/pricing` writes, `/notifications/settings` writes, `/audit-logs`, and `/staff/*`. `requireStaffWrite` blocks `VIEWER` on all mutations. `requirePasswordRotated` blocks dashboard access (`403 PASSWORD_CHANGE_REQUIRED`) until default or reset passwords are changed. | Verified across Stage 2, C, D, E, F, G tests |
| **Rate Limits on Every Public Write Endpoint** | Dual/tiered `express-rate-limit` limiters on `POST /api/payments/stk-push`, `POST /api/payments/hourly-stk-push`, `POST /api/vouchers/redeem`, `POST /api/portal/recover`, `POST /api/sessions/reconnect`, `POST /api/sessions/switch-device/request`, `POST /api/sessions/switch-device/verify`, `POST /api/admin/auth/login`, `POST /api/admin/auth/change-password`, `POST /api/admin/notifications/test`, and high-ceiling flood protection on `POST /api/mpesa/callback/:secret`. | Route inspection & `stageG-hardening.vitest.test.js` |
| **Input Validation & Output Escaping** | Strict Zod schemas (`validate()`) with `.strict()` unknown-key rejection on public & admin routes; `express.json({ limit: '100kb' })`; HTML escaping in `src/views/portal.view.js`; `textContent`-only DOM rendering in `public/portal/portal.js`; CSV formula injection neutralization (`escapeCsvCell`) on exports; `sanitizeInternalPath()` in `admin/src/pages/LoginPage.tsx`. | Automated tests across all stages |
| **No Stack Traces to Clients** | `src/middleware/errorHandler.js` never returns `err.stack` in any environment, returns generic messages in production, and strips database/Redis connection strings (`postgresql://`, `redis://`, `password=`, `apiKey`) from 500 responses even in dev/test. | Verified in `stageG-hardening.vitest.test.js` |
| **Secrets Never Logged or Returned** | `src/lib/logger.js` globally redacts `authorization`, `cookie`, `set-cookie`, `x-csrf-token`, `x-mpesa-callback-secret`, `apiKey`, `password`, `passwordHash`, `routerPassword`, `passkey`, `consumerSecret`, `callbackSecret`, `jwtSecret`, `encryptionKey`, `webhookToken`, `accessToken`, and `otpCode`. `src/app.js` redacts callback secrets in `pino-http` URLs. Router passwords are AES-256-GCM encrypted at rest and never returned. Vouchers and OTPs are stored strictly as SHA-256 hashes, and OTP SMS log entries redact codes to `******`. | Verified in `stageG-hardening.vitest.test.js` |

---

## 2. Dependency Audit Report (`npm audit`, Read-Only)

### A. Backend Root (`package.json`)
`npm audit --json` reported **13 total findings** (2 critical, 7 high, 4 moderate — **most are dev-only or transitive behind major-version upgrades**):

| Package | Severity | Scope | Advisory | Risk Assessment & Recommended Action |
| --- | --- | --- | --- | --- |
| `vitest` / `tinypool` / `@vitest/mocker` | Critical / Moderate | **Dev-only** (`devDependencies`, never runs in production) | GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr, GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8 | Zero production runtime exposure. Plan controlled major upgrade to `vitest@5.x` in a dedicated maintenance PR. |
| `deepmerge-ts` / `effect` (via `prisma` CLI `@prisma/config`) | High | **Dev/CLI-only** (`prisma` CLI, not `@prisma/client` runtime) | GHSA-ggr8-5vv4-36mx, GHSA-7589-6fvf-x4pw | Not reachable from HTTP requests. Update when upgrading Prisma CLI cleanly. |
| `zod` (`3.24.x` < `4.6.6`) | High | Runtime (`dependencies`) | GHSA-mrhx-c7xc-m3w5 (memory exhaustion on oversized constrained collections) | **Mitigated at edge**: `express.json({ limit: '100kb' })` caps all inbound payloads and all array schemas enforce `.max(...)` bounds. Plan dedicated `zod@4` migration PR (breaking schema syntax changes). |
| `ws` (`8.x` <= `8.22.2`, via `socket.io` / `engine.io`) | High | Runtime (transitive) | GHSA-37g9-w4hg-h9qr (unbounded automatic pong responses) | Non-breaking patch available in `ws >= 8.22.3` (`npm update ws` or clean lockfile refresh before production VPS build). |
| `cron-parser` (`<= 5.10.0`) & `semver` (`7.0.0–7.8.5`) (via `bullmq@5.x`) | Moderate | Runtime (transitive) | GHSA-r9w7-75q6-r884, GHSA-rfgr-cjwv-66j6 | **Mitigated by design**: application never passes user-supplied cron expressions or semver ranges to BullMQ (all schedulers use fixed integer `{ every: intervalMs }`). Upgradeable with `bullmq@6.x` in a planned major upgrade. |

### B. Admin SPA (`admin/package.json`)
`npm --prefix admin audit --json` reported **2 total findings** (1 high, 1 moderate — both under `react-router@6.x`):

| Package | Severity | Scope | Advisory | Risk Assessment & Recommended Action |
| --- | --- | --- | --- | --- |
| `react-router` (via `react-router-dom@6.x`) | High / Moderate | Client-side SPA bundle | GHSA-x8j4-g9rr-8j87 (ReDoS trailing slashes), GHSA-337j-9hxr-rhxg (SSR `deserializeErrors`), GHSA-wrjc-x8rr-h8h6 & GHSA-7m2v-44vx-v55w (open redirect via `\` / tab) | **Mitigated**: Admin UI is static client-side SPA (no SSR hydration -> `deserializeErrors` unused), routes are static, and `sanitizeInternalPath()` in `LoginPage.tsx` blocks `//`, `\`, and control/tab characters on redirects. Plan `react-router-dom@7.18.8+` upgrade separately. |

---

## 3. Recommended Pre-Production Dependency Maintenance

Before deploying to the Ubuntu VPS (Stage H), run a controlled non-breaking update of transitive `ws` (`npm update ws`) and verify `npm run test:all`. Schedule major upgrades (`zod@4`, `bullmq@6`, `react-router-dom@7`, `vitest@5`) in isolated branches with full test runs rather than using `npm audit fix --force`.
