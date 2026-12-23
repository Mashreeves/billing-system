# Setup Log (No Secrets)

Running log of local Windows environment setup and verification steps for the WiFi Billing System.

## Environment Audited
- **OS**: Microsoft Windows 11 Pro `10.0.26200` (Build `26200`)
- **Shell**: Windows PowerShell `5.1.26100.10068` (non-elevated)
- **Node.js**: `v24.20.0` (requirement `>=20`)
- **npm**: `11.19.0`
- **Git**: `2.56.0.windows.4`
- **winget**: `v1.29.380`
- **Project path**: `C:\Users\mash\OneDrive\Desktop\billing system` (inside OneDrive Desktop)

## Services & Dependencies Configured
1. **Node.js packages**: Installed all declared dependencies and devDependencies (`npm install`), verified 0 missing imports across `src/`, `prisma/`, and `tests/`, and generated Prisma Client `v6.19.3` (`npx prisma generate`).
2. **PostgreSQL 16**: Verified Windows service `postgresql-x64-16` (`PostgreSQL 16.16`) running on `localhost:5432` with `C:\Program Files\PostgreSQL\16\bin\psql.exe`. Database `wifi_billing` migrated (`_prisma_migrations`, `packages`, `customers`, `transactions`, `payment_callbacks`, `sessions`, `admin_users`) and seeded with 4 packages (`1HR`, `3HR`, `1DAY`, `1WK`).
3. **Redis**: Configured via `REDIS_URL` in `.env` (verified live `PING` -> `PONG` via `src/lib/redis.js` and `/health`). Added `scripts/start-redis.ps1` and `scripts/stop-redis.ps1` supporting both hosted `REDIS_URL` and local portable Redis (`tools/redis/`).
4. **Environment configuration (`.env`)**: Preserved existing `.env` (confirmed `.env` and `tools/` are in `.gitignore`). Generated cryptographic `MPESA_CALLBACK_SECRET`, `JWT_SECRET`, `ENCRYPTION_KEY`, and `SESSION_SECRET`; kept `ROUTER_DRIVER=mock`; left Daraja credentials (`MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_PASSKEY`) blank for user sandbox entry.
5. **Startup checks & log noise reduction**:
   - Added fail-fast startup dependency check in `src/server.js` exiting with one clear message if PostgreSQL or Redis is unreachable.
   - Added 30-second throttled Redis error logging (`logRedisErrorThrottled`) shared across `src/lib/redis.js` and all BullMQ workers.
6. **Helper scripts created**:
   - `scripts/start-redis.ps1` / `scripts/stop-redis.ps1`
   - `scripts/start-dev.ps1` / `scripts/stop-dev.ps1`
   - `scripts/reset-dev-db.ps1` (confirmation-prompted, restricted strictly to `wifi_billing`)
   - `scripts/simulate-payment.js` (`npm run simulate:payment`, refuses when `NODE_ENV=production`)
7. **Verification**:
   - Verified `GET /health` (`200 ok`, `postgres: up`, `redis: up`, `routerDriver: mock`) and `GET /api/packages` (`200`, 4 active packages) via `curl.exe`.
   - Ran `npm run simulate:payment` end-to-end against live PostgreSQL + Redis + BullMQ `authorize-session` + mock router: confirmed `PAID` transaction, 1 `ACTIVE` session, duplicate callback idempotency (no second session), wrong-amount rejection (`FAILED`, 0 sessions), and invalid secret rejection (`401`).
   - Ran automated Vitest (`npm test`) and Node (`npm run test:node`) test suites.
8. **Watcher & Dual-Stack `localhost` Fixes**:
   - Scoped `npm run dev` to `node --watch --watch-path=./src src/server.js` (preventing OneDrive `node_modules` sync restarts) and added `npm run dev:stable` (`node src/server.js`).
   - Updated `src/server.js` wildcard bind (`HOST=0.0.0.0` / `::`) to dual-stack `server.listen(config.port)` so `localhost`, `127.0.0.1`, and `[::1]` all succeed on Windows.
   - Verified `npm run dev:stable` stayed up uninterrupted for >3 minutes (`196.3s` on a single PID) with `HTTP 200` on `localhost`, `127.0.0.1`, `[::1]` `/health` and `/api/packages` from a second terminal. Note: while the repo remains inside OneDrive, OneDrive metadata sync can still touch directories inside `src\` and trigger `node --watch` restarts, so `npm run dev:stable` is recommended for uninterrupted local runs.
9. **WiFi Hub Captive Portal, Admin Dashboard, Router Registry & Demo Seed**:
   - Added Prisma `Router` model (`prisma/migrations/20261201110336_add_routers/`) and ensured default `Local Mock Router` is seeded (`prisma/seed.js`).
   - Added missing backend endpoints (validated with Zod + tested in Vitest): `GET /api/portal/config`, dev-only `POST /api/dev/payments/initiate` & `POST /api/dev/payments/:transactionId/simulate-callback` (404 in production), `POST /api/admin/auth/change-password` + `usingDefaultPassword` flag, `today` + `last7Days` metrics on `GET /api/admin/stats/summary`, transaction `search` + `GET /api/admin/transactions/export` (CSV), and `/api/admin/routers` CRUD + `POST /api/admin/routers/:id/test`.
   - Built shared mobile-first light/dark stylesheet (`public/shared.css`) & helpers (`public/shared.js`) under brand **WiFi Hub** with strict Helmet CSP (`script-src 'self'`, `style-src 'self'`, zero inline JS/CSS).
   - Upgraded `/portal` (phone validation/normalization, Voucher coming-soon box, live status screen with expiry/retry, dev-only Simulate payment buttons) and `/admin` (unauth login redirect, default-password warning banner, Overview + 7-day SVG chart, searchable Transactions + CSV export, Sessions revoke, Packages CRUD, Routers + Test Connection, Account Change Password).
   - Added dev-only `npm run seed:demo` and `npm run seed:demo:clear` (`scripts/seed-demo.js`, refused in production) and verified 63/63 automated tests (`npm run test:all`).
10. **Stage 1 Production Captive Portal (`/portal`) & Real Vouchers**:
   - Cleared all demo data from PostgreSQL and removed `scripts/seed-demo.js`, `seed:demo*` npm scripts, `src/routes/dev.routes.js`, and all fake/simulated-payment portal buttons.
   - Added `Voucher` model (`prisma/migrations/20261201113000_add_vouchers/migration.sql`) storing SHA-256 `codeHash` only (with nullable `Session.transactionId`/`customerId` + unique `Session.voucherId`).
   - Added configurable operator branding (`PORTAL_BRAND_NAME`, `PORTAL_LOGO_PATH`, `PORTAL_ACCENT_COLOR`, `PORTAL_SUPPORT_PHONE`) and voucher rate limits (`VOUCHER_RATE_LIMIT_*`) in `src/config/index.js` and `.env.example`.
   - Added `GET /portal` (server-rendered HTML via `src/views/portal.view.js`), `GET /portal/portal.css` (dynamic operator accent under strict CSP `'self'`), `GET /api/portal/session` (returning-customer MAC lookup), `GET /api/portal/config`, and `POST /api/vouchers/redeem` (strict dual per-IP + per-MAC rate limiting + atomic `FOR UPDATE` redemption).
   - Built lightweight ES5-safe portal frontend (`public/portal/portal.css`, `public/portal/i18n.js` with full English & Swahili translations, `public/portal/portal.js` with STK countdown, Socket.IO + polling fallback, reload recovery via `?tx=`/`localStorage`, double-click protection, offline handling, and `public/portal/logo.svg`) staying strictly under 100 KB total uncompressed weight.
   - Verified 66/66 tests (`npm run test:all`) including `tests/stage1-portal.vitest.test.js` and documented new endpoints in `README.md`.
11. **Stage 2 Production Admin Dashboard Foundation (`/admin` — React + Vite + TypeScript)**:
    - Added `OWNER` and `STAFF` to `AdminRole` enum (`prisma/migrations/20261201121500_add_owner_staff_roles/migration.sql`), applied migration (`npx prisma migrate deploy`), regenerated Prisma Client, and defaulted new seed admins to `OWNER` (`prisma/seed.js`).
    - Upgraded admin authentication (`src/middleware/auth.js`, `src/controllers/admin.controller.js`, `src/routes/admin.routes.js`, `src/services/admin.service.js`, `src/validators/admin.validator.js`, `src/config/index.js`):
      - `httpOnly` `SameSite=Lax` session cookie (`wifi_admin_session`) + double-submit CSRF cookie/header (`wifi_admin_csrf` / `X-CSRF-Token`) on state-changing cookie requests.
      - Added `POST /api/admin/auth/logout`, configurable `ADMIN_SESSION_TIMEOUT_MINUTES` (default `60`), `requirePasswordRotated` guard (`403 PASSWORD_CHANGE_REQUIRED` until default seed password is changed), bounded hash-check memoization, stronger password policy (10+ chars, upper/lower/digit/symbol), and `OWNER`-only `GET /api/admin/system/info`.
      - Extended `GET /api/admin/stats/summary` with `thisWeek` revenue/payment totals and `routers` (`total`, `online`, `offline`) counts.
    - Built React + Vite + TypeScript admin app in `admin/` (React Router, TanStack Query, Radix UI Dialog/DropdownMenu/Toast, plain CSS light/dark theme, zero inline styles under strict CSP): responsive AppShell + mobile drawer, user menu + role badge, global ErrorBoundary, 404 page, Sign-in page, Forced First-Login Change-Password flow with live strength meter, Overview page with real KPIs, 7-day SVG revenue chart & empty states, Account Security page, and `OWNER`-only System Posture page.
    - Wired Express to serve `admin/dist/` at `/admin` with SPA fallback (`/admin/*` -> `admin/dist/index.html`, `404` for missing `/admin/assets/*`), added `npm run admin:dev`, `npm run admin:build`, and `npm run build`, and removed obsolete legacy static admin files (`public/admin/*`, `public/shared.css`, `public/shared.js`).
    - Verified `npm run admin:build` (`tsc --noEmit && vite build`), 72/72 tests (`npm run test:all` incl. `tests/stage2-admin-auth.vitest.test.js`), and live HTTP/cookie/CSRF/forced-rotation/CSP checks against `npm run dev:stable`.
12. **Stage A — R1 Single-Device Binding & R2 Portal Auto-Detection / Recovery**:
    - Added migration `prisma/migrations/20261201160000_add_device_switch_and_otp/migration.sql` (applied via `npx prisma migrate deploy`, Prisma Client regenerated): added `sessions.switch_count`, `sessions.last_switched_at`, `device_switch_otps` (hashed OTPs only), and `device_switch_audits` (immutable switch audit ledger).
    - Added pluggable SMS provider interface (`src/services/sms.js`) supporting `log` (dev sink, redacted in production), `africastalking`, and `webhook`, plus configurable `DEVICE_SWITCH_*`, `RECOVERY_RATE_LIMIT_*`, and `SMS_*` settings in `src/config/index.js` and `.env.example`.
    - Updated `mock.router.js`, `mikrotik.router.js`, `session.service.js`, and `src/jobs/authorize-session.js` to enforce `maxDevices` (`shared-users=1` default) and device MAC binding.
    - Added endpoints: `GET /api/portal/status`, `POST /api/portal/recover`, `POST /api/sessions/switch-device/request`, and `POST /api/sessions/switch-device/verify` with Zod validation and dedicated rate limiters; added optional `acceptedTerms` validation to `POST /api/payments/stk-push`.
    - Updated `/portal` (`src/views/portal.view.js`, `public/portal/portal.js`, `public/portal/i18n.js`, `public/portal/portal.css`) with `1 device per payment` badges, required terms checkbox, 4-state auto-detection (`ACTIVE` Welcome back without payment screen, `PROVISIONING` auto-retry connecting screen, `PENDING` resume waiting screen, `NONE` packages), "Already Paid" recovery by phone or receipt, randomised-MAC guidance, and in-place SMS OTP switch-device flow — keeping total uncompressed portal weight at `98.84 KiB` (`101,211 bytes < 100 KB`).
    - Verified 78/78 tests (`npm run test:all`, incl. new `tests/stageA-device-and-recovery.vitest.test.js`) and live HTTP verification against `npm run dev:stable`.
13. **Stage 1 — Portal Speed Toggle, English-Only Portal & Admin Hourly Pricing**:
    - Added additive Prisma migration `prisma/migrations/20261201170000_add_pricing_settings_and_history/migration.sql` (applied without resetting DB; Prisma Client regenerated): added `PricingMode` enum (`FIXED` | `HOURLY`), `packages.pricing_mode`, `packages.discount_percent`, `transactions.requested_duration_minutes`, `pricing_settings` (singleton with `show_speed_on_portal = false` default), `price_history`, and `admin_audit_logs`.
    - Removed Swahili (`public/portal/i18n.js`, `?lang=sw`, language switcher) and hid speed chips/fields across `/portal` and all public endpoints (`GET /api/packages`, `GET /api/portal/session`, `GET /api/portal/status`, `POST /api/portal/recover`, `/api/sessions/*`, `/api/vouchers/redeem`) unless `showSpeedOnPortal` is enabled; router speed enforcement and admin speed fields remain intact.
    - Built pure pricing engine (`src/lib/pricing.js`), `src/services/pricing.service.js`, `POST /api/payments/hourly-stk-push` (server-validated integer hours & whole-KES computation; callback still verifies stored `Transaction.amountKes`), `GET/PUT /api/admin/pricing` (`OWNER` write / `STAFF` read-only), `POST /api/admin/pricing/preview`, and `GET /api/admin/pricing/history`.
    - Added `/admin/pricing` (`admin/src/pages/PricingPage.tsx`) with live preview table, `showSpeedOnPortal` toggle, optional "Buy by the hour" portal stepper (`#hourly-box`), and `PriceHistory` audit table; rebuilt `admin/dist/` (`tsc --noEmit && vite build`).
    - Verified portal weight `90.78 KiB` (`92,961 bytes < 100 KB`), `npm run test:all` (82/82 tests incl. `tests/stage1-pricing-and-portal.vitest.test.js`), and live HTTP checks against `npm run dev:stable`.
