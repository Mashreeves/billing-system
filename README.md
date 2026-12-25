# WiFi Billing System

Production-grade prepaid WiFi hotspot billing backend built with Node.js (ES Modules), Express, PostgreSQL + Prisma, Redis + BullMQ, Socket.IO, M-Pesa Daraja STK Push, and MikroTik RouterOS (`node-routeros`).

Users connect to a MikroTik hotspot, get redirected to a captive portal, pick a prepaid package, pay via M-Pesa STK Push, and automatically receive router-enforced internet access for the paid duration.

---

## Implemented Architecture (Phases 1–4 Complete)

- **Phase 1 — Foundation**: Express app, Zod-validated fail-fast config loader, Docker Compose (PostgreSQL 16 + Redis 7), complete Prisma schema (`Package`, `Customer`, `Transaction`, `PaymentCallback`, `Session`, `AdminUser`), initial SQL migration, idempotent seed script, Pino structured logging with secret redaction, Helmet, tiered rate limiting, and central error handling.
- **Phase 2 — M-Pesa Payments & Live Status**: Isolated Daraja adapter (`src/services/mpesa.js`) with Redis/memory single-flight OAuth caching, Kenyan phone & MAC normalizers, append-only raw callback auditing (`payment_callbacks`), multi-layer idempotent settlement (`SELECT ... FOR UPDATE` + unique `checkout_request_id` + unique `sessions.transaction_id`), callback secret/IP guard, BullMQ delayed `stk-query` fallback worker, and Socket.IO transaction status rooms.
- **Phase 3 — Router Control & Sessions**: Isolated router interface (`src/services/router.js`) with MikroTik `node-routeros` driver and hardware-free mock driver (`ROUTER_DRIVER=mock|mikrotik`), session orchestration (`src/services/session.service.js`), BullMQ `provision` + periodic `reconcile` workers, active MAC lookup, and receipt-verified MAC-change reconnect.
- **Phase 4 — Admin Operations API**: HS256 JWT authentication with live DB revocation checks, RBAC (`SUPER_ADMIN`, `OPERATOR`, `VIEWER`), package CRUD, filterable/paginated transaction ledger & raw callback forensics, manual Daraja STK Query reconciliation, session retry-provision & immediate revoke, router diagnostics, and revenue/conversion KPIs.
- **Web UIs & MikroTik Deployment Assets**:
  - **Captive Portal** (`/portal/`, with `/` redirecting cleanly while preserving MikroTik query params): Mobile-first, zero-CDN UI with live Socket.IO payment stepper, HTTP polling fallback, MikroTik `link-login-only` auto-login, active session countdown, receipt reconnect, and local dev mode.
  - **Admin Dashboard** (`/admin/`): Operations console with JWT login, role-aware RBAC controls, KPI cards, package create/edit modal, transaction forensics & reconciliation, session retry/revoke, and live router diagnostics.
  - **MikroTik Deployment** (`mikrotik/`): Ready-to-import RouterOS script (`hotspot-setup.rsc`) configuring least-privilege API user, all 4 hotspot profiles, login methods, and walled garden rules, plus replacement `hotspot-html/login.html` & `alogin.html` templates (see `mikrotik/README.md`).

---

## Prerequisites

- **Node.js** `20+` (ES Modules)
- **Docker** & **Docker Compose** (for local PostgreSQL 16 and Redis 7)
- **Safaricom Daraja Sandbox Account** + public tunnel (e.g., `ngrok`) for testing live STK Push callbacks
- **MikroTik RouterOS** (optional during local dev — set `ROUTER_DRIVER=mock` to develop without hardware)

---

## Local Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Create your `.env` file

Copy the template and review values (defaults match `docker-compose.yml` and use `ROUTER_DRIVER=mock`):

```bash
# macOS / Linux / Git Bash
cp .env.example .env

# Windows PowerShell
Copy-Item .env.example .env
```

> Never commit `.env` or real M-Pesa, MikroTik, or JWT credentials to version control.

### 3. Start PostgreSQL and Redis

```bash
docker compose up -d
docker compose ps
```

### 4. Generate Prisma client, apply migrations, and seed sample packages

```bash
npm run db:generate
npm run db:migrate:deploy
npm run db:seed
```

The seed script is idempotent and creates 4 sample Kenyan WiFi packages (`1HR`, `3HR`, `1DAY`, `1WK`) with matching MikroTik profile names (`pkg-1hr-5m`, `pkg-3hr-5m`, `pkg-1day-10m`, `pkg-1wk-10m`), plus a bootstrap `SUPER_ADMIN` user when `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` are set in `.env`.

### 5. Run the API server

```bash
# Development (auto-reloads on file changes)
npm run dev

# Production
npm start
```

---

## Switching Between Mock Router and MikroTik Hardware

- **Local development (no hardware)**: keep `ROUTER_DRIVER=mock` in `.env`. The in-memory mock driver simulates hotspot users, profiles, active sessions, MAC binding updates, and uptime expiry while logging every action via Pino.
- **Production / MikroTik lab**: set `ROUTER_DRIVER=mikrotik` along with `MIKROTIK_HOST`, `MIKROTIK_PORT` (`8728` API / `8729` API-SSL), `MIKROTIK_USER`, `MIKROTIK_PASSWORD`, and `MIKROTIK_TLS`. Configure matching `/ip/hotspot/user/profile` profiles on MikroTik for each package's `routerProfileName` so RouterOS enforces bandwidth, `shared-users`, `idle-timeout`, and `limit-uptime` directly in hardware.

---

## API Reference

### Public Captive Portal & Webhooks
| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/health` | PostgreSQL + Redis readiness check (`200 ok` / `503 degraded`) |
| `GET` | `/api/packages` | List active WiFi packages (omits speed fields unless `showSpeedOnPortal` is ON) |
| `POST` | `/api/payments/stk-push` | Initiate M-Pesa STK Push for a package (`{ packageId, phone, mac, acceptedTerms? }`, per-IP + per-phone rate limits) |
| `POST` | `/api/payments/hourly-stk-push` | Optional custom "Buy by the hour" STK Push (`{ hours, phone, mac, acceptedTerms? }`; server validates hour limits & computes whole KES price) |
| `POST` | `/api/mpesa/callback/:secret` | Safaricom Daraja webhook (secret-guarded, raw-archived, idempotent) |
| `GET` | `/api/payments/:transactionId/status` | Polling fallback returning `PENDING` / `PAID` / `FAILED` and `session` info when paid |
| `GET` | `/api/sessions/current?mac=...` | Check active/provisioning session for a device MAC |
| `GET` | `/api/portal/status?mac=...&ip=...` | R2 automatic portal state lookup (`ACTIVE`, `PROVISIONING` with auto-retry, `PENDING`, or `NONE`) |
| `POST` | `/api/portal/recover` | R2 "I already paid" lookup by phone or M-Pesa receipt (rate-limited; refuses other MAC with `409 SESSION_BOUND_TO_OTHER_DEVICE`) |
| `POST` | `/api/sessions/switch-device/request` | R1 Step 1: verify payer phone, enforce switch limit & cool-down, send 6-digit SMS OTP |
| `POST` | `/api/sessions/switch-device/verify` | R1 Step 2: verify 6-digit SMS OTP, move router MAC binding, write `DeviceSwitchAudit` |
| `POST` | `/api/sessions/reconnect` | Backwards-compatible receipt-verified MAC reconnect (writes `DeviceSwitchAudit`) |

### Admin API (`/api/admin/*`)
All admin endpoints accept either the `wifi_admin_session` `httpOnly` cookie (used by the React dashboard) or an `Authorization: Bearer <JWT>` header. Cookie-authenticated state-changing requests (`POST`, `PATCH`, `PUT`, `DELETE`) also require the double-submit `X-CSRF-Token` header matching the `wifi_admin_csrf` cookie. Accounts still using the default seed password receive `403 PASSWORD_CHANGE_REQUIRED` on operational endpoints until they rotate their password via `POST /api/admin/auth/change-password`.

| Method | Endpoint | Roles | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/admin/auth/login` | Public (rate-limited) | Authenticate admin, issue HS256 JWT + `httpOnly` session cookie + CSRF cookie |
| `POST` | `/api/admin/auth/logout` | Any active admin | Clear `wifi_admin_session` and `wifi_admin_csrf` cookies (CSRF-protected for cookie sessions) |
| `GET` | `/api/admin/auth/me` | Any active admin | Current admin profile, `effectiveRole` (`OWNER`/`STAFF`/`VIEWER`), `mustChangePassword`, `sessionExpiresAt`, `csrfToken` |
| `POST` | `/api/admin/auth/change-password` | Any active admin (rate-limited) | Rotate password (enforces min 10 chars, upper, lower, digit, symbol) |
| `GET` | `/api/admin/system/info` | `OWNER` (`SUPER_ADMIN`) | Read-only runtime posture & admin counts (zero secrets) |
| `GET` | `/api/admin/mpesa/diagnostics` | `OWNER` (`SUPER_ADMIN`) | Secret-free Daraja configuration check, live OAuth token verification, and optional callback reachability probe (`?probeCallback=true`) |
| `GET` | `/api/admin/pricing` | Any active admin | Read portal speed toggle (`showSpeedOnPortal`), hourly pricing settings, package pricing modes, and `PriceHistory` |
| `POST` | `/api/admin/pricing/preview` | Any active admin | Compute live package & hourly price previews without writing to the database |
| `PUT` | `/api/admin/pricing` | `OWNER` (`SUPER_ADMIN`) | Save pricing settings & package pricing modes/discounts; writes `PriceHistory` and `AdminAuditLog` |
| `GET` | `/api/admin/pricing/history` | Any active admin | Paginated `PriceHistory` audit log (`page`, `limit`) |
| `GET` | `/api/admin/packages` | Any active admin | List all packages (active & inactive, incl. `routerProfileName`) |
| `POST` | `/api/admin/packages` | `OWNER`, `STAFF` | Create a WiFi package |
| `PATCH` | `/api/admin/packages/:id` | `OWNER`, `STAFF` | Update package pricing, speeds, profile, or `isActive` |
| `GET` | `/api/admin/transactions` | Any active admin | Paginated/filterable ledger (`status`, `search`, `phone`, `macAddress`, `mpesaReceiptNumber`, `from`, `to`) |
| `GET` | `/api/admin/transactions/export` | Any active admin | Formula-safe CSV export of filtered transactions |
| `GET` | `/api/admin/transactions/:id` | Any active admin | Full transaction detail including linked session and all raw `payment_callbacks` |
| `POST` | `/api/admin/transactions/:id/reconcile` | `OWNER`, `STAFF` | Manually query Daraja STK Query for a stuck `PENDING` transaction |
| `GET` | `/api/admin/sessions` | Any active admin | Paginated/filterable sessions (`status`, `macAddress`, `phone`) |
| `POST` | `/api/admin/sessions/:id/retry-provision` | `OWNER`, `STAFF` | Force re-enqueue MikroTik provisioning for a stuck `PROVISIONING` session |
| `POST` | `/api/admin/sessions/:id/revoke` | `OWNER`, `STAFF` | Disconnect user on router immediately and mark session `REVOKED` |
| `GET` | `/api/admin/router/status` | Any active admin | Router connectivity, hotspot profiles, and active sessions |
| `GET` | `/api/admin/routers` | Any active admin | List configured routers with live/cached status (passwords never returned) |
| `POST` | `/api/admin/routers` | `OWNER`, `STAFF` | Add a router configuration |
| `PATCH` | `/api/admin/routers/:id` | `OWNER`, `STAFF` | Update a router configuration |
| `POST` | `/api/admin/routers/:id/test` | `OWNER`, `STAFF` | Live connectivity test for a configured router |
| `GET` | `/api/admin/stats/summary` | Any active admin | Legacy revenue (`today`, `thisWeek`, `last7Days`, `revenue`), transaction conversion, active sessions, and `routers` online/offline counts |
| `GET` | `/api/admin/dashboard/overview` | Any active admin | Live Stage C KPIs with period-over-period deltas (`range=today\|7d\|30d\|custom`, `from`, `to`, `routerId`), inline SVG chart datasets (revenue series, package sales, 7×24 peak hours heatmap, new vs returning, payment funnel), top packages/customers, live Online Now & Needs Attention previews (8s Redis cache) |
| `GET` | `/api/admin/users` | Any active admin | Paginated searchable customer list (phone, MAC, receipt) with status filter (`online`, `paid_offline`, `paid_not_connected`, `expired`, `never_paid`) |
| `GET` | `/api/admin/users/:id` | Any active admin | Customer profile drawer with full transaction and session history |
| `GET` | `/api/admin/online` | Any active admin | Paginated live connected devices (`ACTIVE` session seen on router within last 90 seconds) |
| `POST` | `/api/admin/online/:id/disconnect` | `OWNER`, `STAFF` | Disconnect an online device immediately (requires a reason, recorded in `AdminAuditLog`) |
| `GET` | `/api/admin/needs-attention` | Any active admin | Operational queue: paid-not-connected (flagged `> 2 min`), failed provisioning, offline routers, and stuck pending payments |
| `POST` | `/api/admin/needs-attention/:id/connect` | `OWNER`, `STAFF` | Idempotent "Connect now" re-provisioning for a PAID transaction with optional operator note (audit-logged) |
| `GET` | `/api/admin/vouchers` | Any active admin | Paginated voucher inventory (hashes never returned; shows prefix, batch, status, package, expiry) |
| `POST` | `/api/admin/vouchers/batch` | `OWNER`, `STAFF` | Generate 1–500 vouchers (stores SHA-256 hashes only; returns plaintext codes ONCE for print/CSV export) |
| `POST` | `/api/admin/vouchers/:id/cancel` | `OWNER`, `STAFF` | Cancel an `UNUSED` voucher (audit-logged) |
| `GET` | `/api/admin/reports` | Any active admin | Revenue breakdown by day (EAT), package, and router (`from`, `to`, `routerId`) |
| `GET` | `/api/admin/reports/export` | Any active admin | Formula-safe CSV export of report breakdowns (`groupBy=day\|package\|router`) |
| `GET` | `/api/admin/audit-logs` | `OWNER` | Paginated `AdminAuditLog` (`type=admin`) and `DeviceSwitchAudit` (`type=device_switches`) |
| `GET` | `/api/admin/staff` | `OWNER` | List admin accounts (`OWNER` / `STAFF`) |
| `POST` | `/api/admin/staff` | `OWNER` | Create an `OWNER` or `STAFF` account with strong password policy & forced first-login rotation |
| `PATCH` | `/api/admin/staff/:id` | `OWNER` | Update staff name/role or deactivate/reactivate (self-deactivation/demotion blocked) |
| `POST` | `/api/admin/staff/:id/reset-password` | `OWNER` | Set temporary strong password and force rotation (`mustChangePassword = true`) on next login |

### Socket.IO Live Events

Captive portal clients join a room named directly after the `transactionId`:

```js
socket.emit('transaction:subscribe', { transactionId }, (ack) => console.log(ack));
socket.on('payment:updated', (data) => console.log('Payment:', data));
socket.on('session:provisioning', (data) => console.log('Provisioning:', data));
socket.on('session:active', (data) => console.log('Connected:', data));
socket.on('session:failed', (data) => console.log('Provision delayed:', data));
socket.on('session:expired', (data) => console.log('Session ended:', data));
```

Authenticated Admin Dashboard clients subscribe to the live operations room (`admin:live`) using their `httpOnly` `wifi_admin_session` cookie (or Bearer JWT):

```js
socket.emit('admin:subscribe', {}, (ack) => console.log(ack)); // { ok: true, room: 'admin:live' }
socket.on('admin:metrics:updated', (data) => console.log('Live refresh:', data));
```

---

## Testing Real M-Pesa (Daraja Sandbox) with ngrok (Stage D)

### 1. Complete Your Daraja Sandbox Credentials in `.env`
1. Sign in at [developer.safaricom.co.ke](https://developer.safaricom.co.ke/), open **My Apps**, and create (or select) a Sandbox App with **Lipa Na M-Pesa Sandbox** enabled.
2. Copy **Consumer Key** → `MPESA_CONSUMER_KEY` and **Consumer Secret** → `MPESA_CONSUMER_SECRET`.
3. Open **APIs → M-Pesa Express (STK Push) → Simulate** to copy the sandbox **Passkey** → `MPESA_PASSKEY` (sandbox shortcode is `MPESA_SHORTCODE=174379`).
4. Ensure `MPESA_CALLBACK_SECRET` is a random string (min 16 chars; generate with `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`).

### 2. Start `ngrok` and Set `MPESA_CALLBACK_BASE_URL`
Safaricom requires a public **HTTPS** endpoint to deliver asynchronous callbacks (localhost or plain `http://` URLs are rejected).

1. One-time ngrok auth (if not done yet):
   ```powershell
   ngrok config add-authtoken <YOUR_NGROK_AUTHTOKEN>
   ```
2. Start the tunnel in a dedicated PowerShell terminal:
   ```powershell
   ngrok http 3000
   ```
3. Copy the **`https://....ngrok-free.app`** forwarding URL shown by ngrok into `.env`:
   ```env
   MPESA_ENV=sandbox
   MPESA_CONSUMER_KEY=<your-sandbox-consumer-key>
   MPESA_CONSUMER_SECRET=<your-sandbox-consumer-secret>
   MPESA_SHORTCODE=174379
   MPESA_PASSKEY=<your-sandbox-passkey>
   MPESA_CALLBACK_BASE_URL=https://<your-active-id>.ngrok-free.app
   MPESA_CALLBACK_SECRET=<your-random-secret>
   ROUTER_DRIVER=mock
   ```
   The backend sends `${MPESA_CALLBACK_BASE_URL}/api/mpesa/callback/${MPESA_CALLBACK_SECRET}` as `CallBackURL` to Daraja.

### 3. Restart the Server & Run Diagnostics (`npm run mpesa:check`)
Because `.env` is read at startup, restart your local server whenever `MPESA_CALLBACK_BASE_URL` or credentials change:

```powershell
.\scripts\start-redis.ps1
npm run dev:stable
```

In a second terminal, run the secret-free Daraja diagnostics command:

```powershell
npm run mpesa:check
```

`npm run mpesa:check` validates every required `MPESA_*` variable, requests a fresh Daraja OAuth token **without ever printing or exposing it**, and probes `${MPESA_CALLBACK_BASE_URL}/health` to verify your ngrok tunnel reaches your running Express server. (Use `node scripts/check-mpesa.js --skip-callback` to test `.env` + OAuth before starting the local server.)

### 4. Make a Real Sandbox STK Push & Watch `PENDING → PAID → ACTIVE`
1. Open the captive portal in a browser with a test MAC:
   `http://localhost:3000/portal/?mac=AA:BB:CC:DD:EE:01&ip=10.5.50.10`
2. Pick a package (e.g., `1 Hour Express`), enter your Safaricom phone number (e.g., `07XXXXXXXX`), accept the terms, and click **Pay with M-Pesa**.
   - Alternatively, send a direct request with `curl.exe` after grabbing a `packageId` from `curl.exe -s http://localhost:3000/api/packages`:
     ```powershell
     curl.exe -X POST http://localhost:3000/api/payments/stk-push `
       -H "Content-Type: application/json" `
       -d '{"packageId":"<PACKAGE_UUID>","phone":"0712345678","mac":"AA:BB:CC:DD:EE:01","acceptedTerms":true}'
     ```
3. **Watch the live lifecycle**:
   - The portal immediately moves to **Check your phone** (`Transaction.status = PENDING`) with a live countdown and Socket.IO subscription.
   - Enter your M-Pesa PIN on the Safaricom STK Push prompt on your handset.
   - Safaricom POSTs the callback to `${MPESA_CALLBACK_BASE_URL}/api/mpesa/callback/<secret>` (visible in ngrok's live inspector at `http://127.0.0.1:4040`).
   - The backend archives the raw payload in `payment_callbacks`, marks `Transaction = PAID`, runs the BullMQ `authorize-session` job on the mock router, sets `Session = ACTIVE`, and pushes live Socket.IO updates so the portal switches to **Welcome back!** with the countdown.
   - Open `http://localhost:3000/admin/transactions` and click **Inspect** on the transaction to verify the stored M-Pesa receipt and raw Safaricom callback history.

### 5. Clear Daraja Failure Modes & Handling
| Failure Scenario | Daraja Signal / ResultCode | How the System Responds |
| --- | --- | --- |
| **Wrong credentials** | HTTP `400`/`401`/`403` on OAuth, or `Invalid Credentials` / `Invalid Passkey` / `404.001.03` | Returns `503 MPESA_INVALID_CREDENTIALS` with clear `.env` field guidance (never logs secrets); flagged immediately by `npm run mpesa:check` |
| **Unreachable callback** | Missing / placeholder / `http://` / `localhost` `MPESA_CALLBACK_BASE_URL`, Daraja `Invalid CallBackURL`, or failed `/health` tunnel probe | Blocked before STK Push with `503 MPESA_CALLBACK_UNREACHABLE` + exact ngrok fix steps; verified by `npm run mpesa:check` |
| **Timeout** | Outbound Daraja HTTP timeout (`ECONNABORTED`/`ETIMEDOUT`) OR callback `ResultCode: 1037` / `1036` / `1019` | Outbound returns `503 MPESA_GATEWAY_TIMEOUT`; callback marks `FAILED` with `failureCategory: "TIMEOUT"` and clear portal retry prompt (stale `PENDING` > 2m auto-queried by `reconcile-pending`) |
| **User cancelled** | Callback `ResultCode: 1032` (or `1031`) | Marks `FAILED` (`failureCategory: "USER_CANCELLED"`); portal shows **"Payment cancelled — No money was deducted. Tap Try Again when ready."** |
| **Wrong PIN** | Callback `ResultCode: 2001` | Marks `FAILED` (`failureCategory: "WRONG_PIN"`); portal shows **"Wrong M-Pesa PIN — Double-check your PIN and tap Try Again."** |
| **Insufficient funds** | Callback `ResultCode: 1` | Marks `FAILED` (`failureCategory: "INSUFFICIENT_FUNDS"`); portal shows **"Insufficient M-Pesa balance — Top up or select a smaller package."** |

### 6. Offline Local Callback Simulation (`npm run simulate:payment`)
When developing completely offline without Daraja credentials or ngrok (`ROUTER_DRIVER=mock`, refused when `NODE_ENV=production`), run:

```powershell
npm run simulate:payment
```

This creates a synthetic `PENDING` transaction, posts a sample callback to `/api/mpesa/callback/<MPESA_CALLBACK_SECRET>`, proves idempotency on duplicate replay, and tests wrong-amount and bad-secret rejection.

---

## Testing & Scripts

```bash
# Run Vitest test suites
npm test

# Run all suites (Vitest + Node integration tests)
npm run test:all

# Validate Daraja .env config, live OAuth token (redacted), and ngrok callback reachability
npm run mpesa:check
```

| Script | Description |
| --- | --- |
| `npm run dev` | Start API server with `node --watch --watch-path=./src` |
| `npm run dev:stable` | Start API server without watcher (recommended inside OneDrive) |
| `npm run admin:dev` | Run Vite dev server for the React Admin Dashboard (`http://localhost:5173/admin`, proxying `/api` to `:3000`) |
| `npm run admin:build` | Type-check and build the React Admin Dashboard into `admin/dist/` (served at `/admin`) |
| `npm run build` | Build production UI assets (`admin:build`) |
| `npm start` | Start API server |
| `npm run mpesa:check` | Secret-free Daraja config, OAuth token, and ngrok callback reachability diagnostics |
| `npm test` | Run backend Vitest API & hardening suites (`tests/*.vitest.test.js`) |
| `npm run test:node` | Run Node built-in suites (`tests/phase*.test.js`) |
| `npm run test:admin` | Run Admin React component tests (`admin/src/__tests__/`) |
| `npm run test:e2e` | Run Playwright headless Chrome E2E flows against isolated `wifi_billing_test` DB |
| `npm run test:all` | Run backend Vitest, Node, and Admin component test suites |
| `npm run db:backup` | Run verified nightly PostgreSQL custom-format dump (`scripts/backup-db.ps1`) |
| `npm run prod:check` | Secret-free production pre-flight checklist against `.env` & `admin/dist/` |
| `npm run secrets:generate` | Generate fresh random hex secrets for production rotation |
| `npm run simulate:payment` | Dev-only CLI M-Pesa callback simulator (refuses in production) |

---

## Captive Portal (Stage 1 — Production UI)

The customer captive portal is served at **`/portal`** (server-rendered English-only HTML + one CSS file + ES5-safe vanilla JS, `< 100 KB` total uncompressed weight, zero external CDNs, light & dark mode). Speed chips and public speed fields are hidden by default (`showSpeedOnPortal = false`) and can be toggled on by an `OWNER` in **Admin → Pricing & Portal** (`/admin/pricing`). Optional custom **"Buy by the hour"** checkout can also be toggled on in `/admin/pricing` with configurable base hourly rate, rounding step (`1`, `5`, or `10 KES`), minimum charge, and min/max hours.

### Portal Endpoints Added
- **`GET /portal` & `GET /portal/`**: Server-rendered HTML that validates and sanitizes MikroTik redirect query parameters (`mac`, `ip`, `link-login` / `link-login-only`, `link-orig`, `lang`, `tx`) and injects operator branding from `.env`.
- **`GET /portal/portal.css`**: Operator-themed single CSS stylesheet applying `PORTAL_ACCENT_COLOR` under strict CSP (`style-src 'self'`).
- **`GET /api/portal/session?mac=<MAC>`**: Returning-customer lookup by normalized MAC address; returns remaining time and active MikroTik hotspot login credentials so returning customers reconnect without paying again.
- **`GET /api/portal/config`**: Public non-secret branding & timeout configuration (`brandName`, `logoPath`, `accentColor`, `supportPhone`, `stkTimeoutMs`, `vouchersEnabled`).
- **`POST /api/vouchers/redeem`**: Strictly rate-limited (Redis escalating lockout per IP, per MAC, and per phone: 5 failures in 10 min → 15m lockout doubling each escalation) and Zod-validated voucher redemption endpoint for both `ADMIN_BATCH` and `PAYMENT` vouchers. Looks up codes strictly by HMAC-SHA256 hash (`VOUCHER_PEPPER`, with `VOUCHER_PEPPER_PREVIOUS` rotation support), pads response latency (`VOUCHER_MIN_RESPONSE_MS`), and returns a uniform `"Invalid or expired code"` on every failure. Rejects codes in URLs/query strings (POST bodies only).
- **`POST /api/vouchers/reveal`**: Ephemeral one-time reveal fallback for polling clients after payment completes; consumes and deletes the encrypted Redis buffer so the server never returns the plain code a second time.
- **`POST /api/vouchers/lost-code/request` & `POST /api/vouchers/lost-code/verify`**: `"Lost your code?"` phone + SMS OTP verification flow that marks prior active `PAYMENT` voucher(s) on the session `REPLACED` (immediately invalidating old codes) and issues a fresh cryptographically random replacement code once.

### Portal Post-Payment Code & Self-Service Screens (Stage B)
- **Connected screen (`You are connected`)**: Displays the 12-character reconnect code (`XXXX-XXXX-XXXX`) with a **Copy** button and `"Keep this code to reconnect"` note, persists it in the browser's `localStorage` (`wifi_portal_vcode`) scoped to the device MAC and session ID so reloads on the same device show it again, and immediately consumes the server's one-time reveal buffer. Opening the portal on a fresh browser without `localStorage` displays only the masked code (`••••-••••-XXXX` from `GET /api/portal/status`) with a `"Lost your code? Get a replacement"` link.
- **`Add time` flow**: Extends the active session (`addTime: true` on STK Push / hourly STK Push) and issues its own post-payment code; `GET /api/payments/:id/status` resolves the extended `boundSession` for polling parity.
- **`Enter your voucher code`**: Redeems both `ADMIN_BATCH` and `PAYMENT` vouchers via POST body (`POST /api/vouchers/redeem`), automatically opens the SMS OTP switch-device box on `409 SESSION_BOUND_TO_OTHER_DEVICE`, and shows friendly cooldown timers on `429 VOUCHER_LOCKED_OUT`.
- **`Lost your code?`**: 2-step phone + 6-digit SMS OTP replacement flow that displays the newly issued code once with a **Copy** button and `"Connect with this code"` shortcut while immediately invalidating prior active codes.
- **Automatic detection & Randomised MAC help**: On portal open, `ACTIVE` devices auto-login and show the live countdown + code card; `PROVISIONING` retries automatically; `PENDING` resumes the STK waiting screen; `EXPIRED` shows `"Your time has ended"` with the plans, pre-filled phone from the last purchase, and `"Buy another package"`; unknown MACs show plans plus quiet links to `"Enter voucher code"`, `"Already paid?"` (with plain-language Randomised MAC / Private Wi-Fi Address explanation), and `"Lost your code?"`. Total portal weight stays under `100 KiB` uncompressed (`~99.7 KiB` raw / `~32.6 KiB` gzipped) with zero external resources.

### Automatic Disconnect on Expiry, Safety Nets & Expiry SMS (Stage C)
- **Complete disconnect**: When a session ends (time elapsed past `EXPIRY_GRACE_SECONDS`, default `0`, or package `dataLimitMb` exhausted), the system removes the router's `/ip/hotspot/user` and `/ip/hotspot/active` entries, flushes established `/ip/firewall/connection` entries for the device IP so active streams stop immediately, sets `Session` (`endedReason: TIME_EXPIRED | DATA_EXHAUSTED`) and linked `Voucher`(s) to `EXPIRED`, invalidates the dashboard cache, and pushes live Socket.IO `session:expired` to BOTH the transaction room and the open portal's `device:subscribe` MAC room (plus `admin:metrics:updated`).
- **Three idempotent safety nets**:
  1. MikroTik `limit-uptime` (aligned with `EXPIRY_GRACE_SECONDS`) and `limit-bytes-total` enforced in hardware.
  2. Periodic `reconcile-sessions` BullMQ job expiring elapsed `ACTIVE` sessions.
  3. Periodic `router-sync` BullMQ sweep expiring elapsed/data-exhausted sessions AND removing any orphaned billing-managed router user (`wf_*`, `wv_*`, or `session:*` comment) without an `ACTIVE` (or `PROVISIONING`) DB session while leaving non-billing operator users untouched.
- **Buy-again portal & expired code prompt**: Open portals switch live to `"Your time has ended"` (or on reload via `GET /api/portal/status` returning `state: "EXPIRED"`) with the customer's last phone number pre-filled from device `localStorage` and a `"Buy another package"` button. Re-entering an expired code bound to that device displays `"This code has expired. Buy a new package."` while preserving anti-enumeration `"Invalid or expired code"` for unrelated devices.
- **Optional expiry SMS (EN & SW)**: Controlled via `NotificationSettings.expirySmsEnabled` in **Admin → SMS Notifications** (default OFF; `PORTAL_PUBLIC_URL` sets the `<portal link>`). Sends `"Your WiFi time has ended. Buy a new package: <portal link>"` (EN) or `"Muda wako wa WiFi umeisha. Nunua kifurushi kipya: <portal link>"` (SW) at most once per expired session; SMS failures never block disconnect.

### Admin Vouchers, Overview Security KPIs & MikroTik Lab Guide (Stage D)
- **`GET /api/admin/vouchers` & `/admin/vouchers`**: Lists BOTH `PAYMENT` and `ADMIN_BATCH` vouchers with source, status, package, and search filters (last 4 chars, MAC, phone, M-Pesa receipt, batch ID). Displays **masked codes only** (`••••-••••-XXXX`), bound device/phone, issue/redeem/expiry times, and revocation details. Plain `PAYMENT` codes can never be viewed after issuance.
- **`POST /api/admin/vouchers/:id/revoke`**: Revokes an `ACTIVE` or `UNUSED` voucher with a mandatory reason, immediately disconnects any bound active session on the router, and writes a `VOUCHER_REVOKED` entry to `admin_audit_logs` (masked code only).
- **Overview & Needs Attention security visibility**: `GET /api/admin/dashboard/overview` and `/admin/overview` report live **Codes Issued Today**, **Active Codes**, **Codes Expired Today**, and **Failed Redemptions & Lockouts**; `/admin/needs-attention` surfaces recent 24-hour lockout bursts without ever logging codes.
- **MikroTik MAC-auth & CHR lab guide**: See [`docs/mikrotik-setup.md`](docs/mikrotik-setup.md) (Sections 2 and 8) for verified zero-portal-visit MAC reconnection setup and the complete real-router / MikroTik CHR manual test procedure.

### Cryptographic Voucher Security & `VOUCHER_PEPPER` Rotation (Stage A)
- **Format & entropy**: 12 characters (`XXXX-XXXX-XXXX`, e.g. `K7M2-9QXD-4TRH`) generated exclusively via Node's `crypto.randomInt` over the unambiguous 30-character alphabet (`23456789ABCDEFGHJKMNPQRSTVWXYZ`, excluding `0`, `O`, `1`, `I`, `L`, `U` — `~58.9` bits of entropy). Nothing in a code derives from phone, MAC, transaction ID, time, package, or a counter.
- **Storage & redaction**: Only `HMAC-SHA256(VOUCHER_PEPPER, normalizedCode)` and the last 4 characters (`code_last4` → `••••-••••-4TRH`) are persisted. Plaintext codes are redacted from Pino logs, error responses, and `sms_notifications` storage.
- **How to rotate `VOUCHER_PEPPER` with zero downtime**:
  1. Generate a new 64-hex secret with `npm run secrets:generate`.
  2. Move the current `VOUCHER_PEPPER` value into `VOUCHER_PEPPER_PREVIOUS` in `.env`, and set the new value as `VOUCHER_PEPPER`.
  3. Restart the server (`npm run dev:stable` / `pm2 reload`). New vouchers are hashed with the new `VOUCHER_PEPPER`, while existing unexpired vouchers hashed under `VOUCHER_PEPPER_PREVIOUS` continue to redeem seamlessly.
  4. Once all previously issued active vouchers have expired, remove `VOUCHER_PEPPER_PREVIOUS` from `.env` and restart.
- **Lockout & security settings (`.env`)**:
  - `VOUCHER_PEPPER` (required ≥ 32 chars in dev & prod), `VOUCHER_PEPPER_PREVIOUS` (optional during rotation)
  - `VOUCHER_LOCKOUT_MAX_FAILURES=5`, `VOUCHER_LOCKOUT_WINDOW_SECONDS=600`, `VOUCHER_LOCKOUT_BASE_SECONDS=900`, `VOUCHER_LOCKOUT_MAX_SECONDS=86400`
  - `VOUCHER_MIN_RESPONSE_MS=120`, `VOUCHER_REVEAL_TTL_SECONDS=600`, `EXPIRY_GRACE_SECONDS=0`

### Operator Branding Configuration (`.env`)
| Variable | Default | Description |
| --- | --- | --- |
| `PORTAL_BRAND_NAME` | `WiFi Hotspot` | Business name displayed in portal header, `<title>`, and footer |
| `PORTAL_LOGO_PATH` | `/portal/logo.svg` | Local image path served under `public/` |
| `PORTAL_ACCENT_COLOR` | `#0f9d58` | 6-digit hex accent color applied dynamically in `/portal/portal.css` |
| `PORTAL_SUPPORT_PHONE` | *(empty)* | Support phone/WhatsApp number rendered as a `tel:` link in footer |
| `VOUCHER_RATE_LIMIT_WINDOW_MS` | `900000` | Sliding window (ms) for `POST /api/vouchers/redeem` rate limits |
| `VOUCHER_RATE_LIMIT_MAX_REQUESTS` | `5` | Max voucher redemption attempts per IP and per MAC per window |

### Single-Device Binding, Auto-Detection & SMS Switch-Device (Stage A — R1 & R2)
- **One paid session = one device**: Router authorization respects each package's `maxDevices` (default `1`, enforcing `shared-users=1` on the MikroTik profile and binding `mac-address` on `/ip/hotspot/user`). Package cards show `1 device per payment` and checkout requires accepting the one-device-per-payment WiFi terms.
- **Automatic detection on portal open (`GET /api/portal/status`)**:
  - `ACTIVE`: auto-submits MikroTik hotspot login credentials and displays **Welcome back** with a live countdown (hides the payment screen).
  - `PROVISIONING` (paid transaction whose router authorization failed or is delayed): automatically retries provisioning and shows **Connecting...**.
  - `PENDING`: resumes the live M-Pesa waiting screen for that transaction.
  - `NONE`: displays packages.
- **"I already paid" recovery (`POST /api/portal/recover`) & Randomised MAC handling**: Customers enter either their Kenyan phone number or M-Pesa receipt code. Same-MAC sessions reconnect immediately; sessions bound to another MAC (another device or Android/iPhone Private Wi-Fi Address rotation) are refused with `409 SESSION_BOUND_TO_OTHER_DEVICE` and guided through SMS OTP verification (`POST /api/sessions/switch-device/request` -> `POST /api/sessions/switch-device/verify`). Every switch is recorded in `device_switch_audits`.
- **Database tables/columns added**: `sessions.switch_count`, `sessions.last_switched_at`, `device_switch_otps` (salted SHA-256 hashes only — never plaintext OTPs), and `device_switch_audits`.

| Variable | Default | Description |
| --- | --- | --- |
| `DEVICE_SWITCH_MAX_PER_SESSION` | `1` | Maximum SMS-verified device switches allowed per paid session |
| `DEVICE_SWITCH_COOLDOWN_SECONDS` | `300` | Minimum wait (seconds) between consecutive device switches on a session |
| `DEVICE_SWITCH_OTP_TTL_SECONDS` | `300` | Validity window (seconds) for a 6-digit SMS switch code |
| `DEVICE_SWITCH_OTP_MAX_ATTEMPTS` | `5` | Maximum wrong OTP guesses before a challenge is locked |
| `RECOVERY_RATE_LIMIT_WINDOW_MS` | `300000` | Sliding window (ms) for `POST /api/portal/recover` (per-IP & per-MAC) |
| `RECOVERY_RATE_LIMIT_MAX_REQUESTS` | `10` | Max recovery lookups per window |
| `DEVICE_SWITCH_RATE_LIMIT_WINDOW_MS` | `900000` | Sliding window (ms) for `/api/sessions/switch-device/*` |
| `DEVICE_SWITCH_RATE_LIMIT_MAX_REQUESTS` | `5` | Max switch requests/verifications per target phone/challenge per window |
| `SMS_PROVIDER` | `log` | Pluggable SMS driver: `log` (dev sink; redacts OTP in prod), `africastalking`, or `webhook` |
| `SMS_SENDER_ID` | *(empty)* | Optional sender ID / shortcode passed to SMS gateway |
| `AFRICASTALKING_USERNAME` | *(empty)* | Required when `SMS_PROVIDER=africastalking` |
| `AFRICASTALKING_API_KEY` | *(empty)* | Required when `SMS_PROVIDER=africastalking` |
| `AFRICASTALKING_SANDBOX` | `false` | Use Africa's Talking sandbox endpoint when `true` |
| `SMS_WEBHOOK_URL` | *(empty)* | Required when `SMS_PROVIDER=webhook` |
| `SMS_WEBHOOK_TOKEN` | *(empty)* | Optional Bearer token for webhook SMS gateway |
| `SMS_HTTP_TIMEOUT_MS` | `10000` | Outbound SMS HTTP request timeout (ms) |

---

## Admin Dashboard (Stages 2 & C — Full Live React + Vite + TypeScript Console)

The production admin dashboard lives in `admin/` (React 18, TypeScript, Vite with route-level `React.lazy` code splitting, React Router, TanStack Query, Radix UI primitives, plain CSS — zero inline styles under strict Helmet CSP, light & dark mode, mobile drawer) and is served directly by Express at **`/admin`** from `admin/dist/`.

### Pages & Roles
- **Monitor (OWNER & STAFF)**: **Overview** (`/admin`, date-range & router filter, KPI deltas, inline SVG charts, peak hours heatmap, funnel, live Online Now & Needs Attention panels), **Online Now** (`/admin/online`, Disconnect with required reason), **Needs Attention** (`/admin/attention`, paid-not-connected queue highlighted `> 2 min` with idempotent "Connect now" & notes, offline routers, stuck pending), **Tether & Reviews** (`/admin/tether`, hotspot-sharing events & sessions flagged for admin review with Resume / Clear Flag / Revoke), **Users** (`/admin/users`, search phone/MAC/receipt, status filters, detail drawer).
- **Operations (OWNER & STAFF)**: **Transactions** (`/admin/transactions`, pagination, search/filters, raw callback forensics drawer, Reconcile, CSV export), **Sessions** (`/admin/sessions`, re-provision, audited Revoke), **Packages** (`/admin/packages`, CRUD + activate/deactivate, no hard deletes), **Pricing & Portal** (`/admin/pricing`, OWNER write / STAFF read-only), **Vouchers** (`/admin/vouchers`, hashed batches with one-time plain code print/CSV, cancel unused), **Routers** (`/admin/routers`, AES-256-GCM encrypted credentials at rest, Test Connection), **Notifications** (`/admin/notifications`, OWNER switches / STAFF read-only, EN/SW template previews, test SMS, delivery log).
- **Insights & Admin**: **Reports** (`/admin/reports`, revenue by day/package/router + CSV), **Account & Security** (`/admin/security`), plus **OWNER-only** **Audit Log** (`/admin/audit`), **Staff Management** (`/admin/staff`), and **System Posture** (`/admin/system`).

### Live Presence & Background Job (`router-sync`)
- Repeatable BullMQ job `router-sync` (`src/jobs/workers/router-sync.worker.js`, every `ROUTER_SYNC_INTERVAL_MS`, default 30s) polls `router.listActiveSessions()`, updates `Session.isOnline` & `Session.lastSeenAt`, stores a lightweight snapshot in Redis (`presence:sessions`), invalidates the 8-second dashboard aggregate cache, and broadcasts `admin:metrics:updated` to authenticated admins in `admin:live` (with automatic polling fallback and a topbar **Live / Polling** indicator).
- **Metric definitions**:
  - **Online now**: `ACTIVE` unexpired session with `isOnline = true` and `lastSeenAt` within `ONLINE_PRESENCE_WINDOW_SECONDS` (default 90s).
  - **Paid but offline**: `ACTIVE` unexpired session not seen on the router within the last 90s.
  - **Paid but not connected**: `PAID` transaction with no session or session still in `PROVISIONING` (highlighted when waiting `> 2 minutes`).

### Build & Run
```powershell
# Build the production bundle served by Express at http://localhost:3000/admin
npm run admin:build
npm run dev:stable

# Optional: run Vite HMR dev server at http://localhost:5173/admin (with API running on :3000)
npm run admin:dev
```

### Security, Presence & Cache Configuration (`.env`)
| Variable | Default | Description |
| --- | --- | --- |
| `ADMIN_SESSION_TIMEOUT_MINUTES` | `60` | Sliding/fixed lifetime in minutes for both the admin JWT and `httpOnly` `wifi_admin_session` cookie |
| `ADMIN_COOKIE_SECURE` | *(auto)* | Optional boolean override (`true` automatically in production or over HTTPS) |
| `ENCRYPTION_KEY` | *(recommended 64-hex)* | AES-256-GCM key used by `src/lib/crypto.js` to encrypt `Router.password` at rest |
| `ROUTER_SYNC_INTERVAL_MS` | `30000` | Cadence (ms) of the `router-sync` BullMQ presence worker |
| `ONLINE_PRESENCE_WINDOW_SECONDS` | `90` | Max seconds since `lastSeenAt` for an `ACTIVE` session to count as **Online now** |
| `DASHBOARD_CACHE_TTL_SECONDS` | `8` | Short Redis cache TTL (5–10s) for `GET /api/admin/dashboard/overview` aggregates |

- **Roles (`AdminRole`)**: `OWNER` and `STAFF` (legacy `SUPER_ADMIN` maps to `OWNER`, `OPERATOR` maps to `STAFF`). `OWNER`-only endpoints (`/system/info`, `/pricing` writes, `/audit-logs`, `/staff/*`) are enforced on the server and hidden for `STAFF` in the UI.
- **Forced Password Rotation**: Any account using the default seed password OR flagged with `mustChangePassword = true` (set automatically on staff creation/reset) is redirected to `/admin/change-password` and blocked with `403 PASSWORD_CHANGE_REQUIRED` until rotated.

---

## Real MikroTik, Multi-Router & Hotspot (Tethering) Detection (Stage E)

See the complete step-by-step RouterOS setup and VirtualBox CHR / real-router lab guide in [`docs/mikrotik-setup.md`](docs/mikrotik-setup.md).

### Production MikroTik Driver & Multi-Router Support
- **API-SSL (`8729`) & TLS**: Enable `MIKROTIK_TLS=true` (`MIKROTIK_PORT=8729`) with configurable `MIKROTIK_TLS_REJECT_UNAUTHORIZED` (`false` for RouterOS self-signed certificates, `true` for CA-signed certificates).
- **Connection Reuse, Timeouts & Retries**: `src/services/drivers/mikrotik.router.js` pools a serialized RouterOS API connection per router (idle close after `MIKROTIK_POOL_IDLE_MS`, default `60s`), retries transient socket/timeout drops (`MIKROTIK_MAX_RETRIES`, exponential backoff), fails fast on invalid credentials, and guarantees idempotent `grantAccess` and `revokeAccess`.
- **Multi-Router Registry**: Register additional MikroTik routers in `/admin/routers`. Router passwords are encrypted at rest with AES-256-GCM (`ENCRYPTION_KEY`) and resolved dynamically per router via `routerManager` (`src/services/router.js`).

### Hotspot (Tethering) Detection with Automatic Suspend & Restore
- **Router Side**: Firewall mangle rules in [`docs/mikrotik-setup.md`](docs/mikrotik-setup.md) match hotspot-client packets arriving with forwarded TTL values (configurable `TETHER_TTL_VALUES`, default `63,127`) and add their source IP to `tether-suspect` with a short `30s` timeout.
- **Backend Job (`tether-monitor`)**: Repeatable BullMQ worker (`src/jobs/workers/tether-monitor.worker.js`, every `TETHER_MONITOR_INTERVAL_MS`, default `15s`) polls `listSuspectAddresses()`, maps IP → MAC → `ACTIVE` session, and applies `TETHER_POLICY`:
  - `off`: Disabled (still auto-restores any previously suspended active session).
  - `warn`: Logs `WARNED` `TetherEvent` + increments strikes without disconnecting.
  - `suspend` *(default)*: Disables the hotspot user (`disabled=yes`) and drops the active session for `TETHER_SUSPEND_COOLDOWN_SECONDS` (default `45s`), then automatically re-enables the user (`disabled=no`) so the device reconnects by MAC once hotspot sharing is off. Set `TETHER_COUNT_SUSPENDED_TIME=false` to pause/extend session expiry during suspension.
  - `block`: Disables the hotspot user and holds the session for manual admin review in `/admin/tether`.
- **Strike Flagging & Admin Panel**: Sessions reaching `TETHER_STRIKES_BEFORE_REVIEW` (default `5`) are flagged for review (`sessions.flagged_for_review = true`, never auto-revoked) and managed at **`/admin/tether`** via `GET /api/admin/tether/events`, `GET /api/admin/tether/flagged`, `POST /api/admin/tether/sessions/:id/resume`, and `POST /api/admin/tether/sessions/:id/clear-flag` (all audit-logged).
- **Customer Portal Notice**: Suspended customers see **"Hotspot sharing detected. Turn it off to reconnect."** on `/portal`, plus optional SMS notifications when `TETHER_NOTIFY_SMS=true` (failures never block enforcement).
- **Honest Limitations**: TTL-based tethering detection is **best-effort**. Technically sophisticated users can bypass it by altering outbound TTL on tethered devices or routing through an on-device proxy; misconfigured APs running NAT instead of Layer-2 Bridge mode can cause false positives (always validate in `TETHER_POLICY=warn` first); and whether a phone's own WiFi stays connected when its mobile hotspot starts is phone OS/chipset behaviour that the billing system cannot control. Simulated tether helpers on the mock router exist strictly for automated tests and are never exposed in the UI.

| Variable | Default | Description |
| --- | --- | --- |
| `MIKROTIK_TLS` | `false` | Enable RouterOS API-SSL (port `8729`) |
| `MIKROTIK_TLS_REJECT_UNAUTHORIZED` | `false` | Require CA-verified TLS cert (`true`) or allow RouterOS self-signed cert (`false`) |
| `MIKROTIK_REUSE_CONNECTIONS` | `true` | Reuse pooled RouterOS API connection per router with idle close |
| `MIKROTIK_MAX_RETRIES` | `2` | Bounded retries with exponential backoff on transient socket/timeout errors |
| `MIKROTIK_RETRY_DELAY_MS` | `500` | Base retry delay (ms) for transient MikroTik API errors |
| `MIKROTIK_POOL_IDLE_MS` | `60000` | Idle close timeout (ms) for pooled RouterOS API connections |
| `TETHER_POLICY` | `suspend` | `off` \| `warn` \| `suspend` \| `block` |
| `TETHER_MONITOR_INTERVAL_MS` | `15000` | Polling cadence (ms) for `tether-monitor` BullMQ worker |
| `TETHER_ADDRESS_LIST` | `tether-suspect` | RouterOS firewall address-list populated by TTL mangle rules |
| `TETHER_TTL_VALUES` | `63,127` | Configurable forwarded TTL values documented for router mangle rules |
| `TETHER_SUSPEND_COOLDOWN_SECONDS` | `45` | Cool-down before automatic `resumeUser` in `suspend` mode |
| `TETHER_STRIKES_BEFORE_REVIEW` | `5` | Strikes before flagging session for admin review (no auto-revoke) |
| `TETHER_COUNT_SUSPENDED_TIME` | `true` | `true`: expiry clock continues while suspended; `false`: extend expiry on restore |
| `TETHER_NOTIFY_SMS` | `false` | Send optional tether alert via SMS provider interface (non-blocking) |

---

## SMS Notifications (Stage F)

The system uses a pluggable SMS provider interface (`src/services/sms.js` supporting `africastalking`, `webhook`, and local `log`) orchestrated by `src/services/notification.service.js`:

- **4 Notification Categories** (all independently switchable under **Admin → Notifications** at `/admin/notifications`, plus a master SMS switch):
  1. **M-Pesa Payment Receipts (`RECEIPT`)**: Sent once per paid transaction after router authorization activates the session (idempotent; SMS failures never block or delay router provisioning).
  2. **Pre-Expiry Reminders (`EXPIRY_REMINDER`)**: Repeatable `expiry-reminder` BullMQ worker (`src/jobs/workers/expiry-reminder.worker.js`, runs every `EXPIRY_REMINDER_INTERVAL_MS`, default 60s) sends a reminder `expiryReminderMinutes` (default `10`) minutes before expiry, stamped atomically via `sessions.expiry_reminder_sent_at` so duplicates never occur.
  3. **Device-Switch One-Time Codes (`DEVICE_SWITCH_OTP`)**: 6-digit OTPs sent during device switching; plaintext OTP codes are redacted (`******`) before storing the delivery audit row.
  4. **Hotspot Sharing Warnings (`TETHER_WARNING`)**: Sent when `tether-monitor` warns, suspends, or blocks a device (non-blocking).
- **Bilingual Templates (English & Swahili)**: `src/lib/smsTemplates.js` provides concise `EN` and `SW` templates for every category, switchable in **Admin → Notifications** (`OWNER` write, `STAFF` read-only).
- **Stored Delivery Ledger**: Every attempt is persisted in `sms_notifications` (`SENT`, `FAILED`, or `SKIPPED`, including provider message ID, status code/text, cost, and error message) and searchable via `/admin/notifications`.
- **Admin Endpoints**: `GET /api/admin/notifications/settings`, `PUT /api/admin/notifications/settings` (`OWNER` only), `GET /api/admin/notifications/logs`, and `POST /api/admin/notifications/test` (`OWNER`/`STAFF`).

| Variable | Default | Description |
| --- | --- | --- |
| `SMS_PROVIDER` | `log` | `log` (dev sink), `africastalking` (Africa's Talking REST API), or `webhook` |
| `AFRICASTALKING_USERNAME` | *(empty)* | Required when `SMS_PROVIDER=africastalking` (`sandbox` for testing) |
| `AFRICASTALKING_API_KEY` | *(empty)* | Required when `SMS_PROVIDER=africastalking` (never logged or returned to clients) |
| `AFRICASTALKING_SANDBOX` | `false` | Use Africa's Talking sandbox endpoint when `true` |
| `SMS_SENDER_ID` | *(empty)* | Optional registered alphanumeric sender ID / shortcode |
| `SMS_DEFAULT_LANGUAGE` | `EN` | Default SMS template language (`EN` \| `SW`; also switchable in Admin UI) |
| `EXPIRY_REMINDER_INTERVAL_MS` | `60000` | Cadence (ms) of the repeatable `expiry-reminder` BullMQ worker |
| `EXPIRY_REMINDER_MINUTES` | `10` | Default lead time (minutes before expiry) for pre-expiry reminder SMS |

---

## Security Hardening, Quality & Nightly Backups (Stage G)

### Security Posture & Dependency Audit
See the complete hardening checklist and read-only `npm audit` report (root + `admin/`, without running `npm audit fix --force`) in [`docs/security-and-dependency-audit.md`](docs/security-and-dependency-audit.md). Key controls enforced:
- Strict Helmet CSP (`script-src 'self'`, `script-src-attr 'none'`, `style-src 'self'` + exact SHA-256 hash for Radix Dialog's `react-remove-scroll`, zero `'unsafe-inline'` or `'unsafe-eval'`).
- Double-submit CSRF cookie (`wifi_admin_csrf` + `X-CSRF-Token`), `httpOnly`/`SameSite=Lax`/`Secure` admin cookies, server-enforced `OWNER`/`STAFF` RBAC, and `CORS_ORIGIN=*` blocked in production.
- Tiered rate limits on every public write endpoint (including M-Pesa callback flood protection via `CALLBACK_RATE_LIMIT_*`), strict Zod validation, zero stack traces or DB DSNs sent to clients, and comprehensive Pino redaction (`authorization`, `cookie`, `set-cookie`, `x-csrf-token`, `apiKey`, `password`, `routerPassword`, `passkey`, `consumerSecret`, `jwtSecret`, `encryptionKey`, `otpCode`).

### Automated Test Layers
```powershell
npm test             # Backend API, database & security hardening tests (Vitest)
npm run test:node    # Node built-in Phase 1-5 integration suites
npm run test:admin   # Admin React component tests (Vitest + Testing Library + jsdom)
npm run test:e2e     # Playwright headless Chrome E2E (portal + admin login-to-revoke) on isolated wifi_billing_test DB
```

### Nightly PostgreSQL Backups & Verified Restore Procedure
Backups are stored locally in `backups/` (gitignored) as compressed PostgreSQL custom archives (`.dump`) with companion `.sha256` checksums and automatic archive TOC verification (`pg_restore --list`):

```powershell
# 1. Create a verified backup dump (default retention: 14 days)
.\scripts\backup-db.ps1

# 2. Safe restore drill into an isolated verification database (NEVER touches live wifi_billing)
.\scripts\restore-db.ps1 -BackupFile .\backups\wifi_billing_<timestamp>.dump

# 3. Disaster recovery overwrite of live database (requires -AllowLiveOverwrite + typing "RESTORE LIVE")
.\scripts\restore-db.ps1 -BackupFile .\backups\wifi_billing_<timestamp>.dump -TargetDatabase wifi_billing -AllowLiveOverwrite
```

- **Windows Task Scheduler (nightly 02:30):** Schedule `powershell.exe` with arguments `-NoProfile -ExecutionPolicy Bypass -File "C:\path\to\billing system\scripts\backup-db.ps1"`.
- **Ubuntu/Linux cron (nightly 02:30):** Use [`scripts/backup-db.sh`](scripts/backup-db.sh): `30 2 * * * /opt/wifi-billing/scripts/backup-db.sh >> /var/log/wifi-billing-backup.log 2>&1`.

---

## Production Deployment & Go-Live (Stage H)

See the complete Ubuntu 22.04 / 24.04 VPS deployment and go-live guide in [`docs/production-deployment-and-golive.md`](docs/production-deployment-and-golive.md), backed by ready-to-use templates in [`deploy/`](deploy/):

- **Ubuntu VPS Stack**: Node.js 20+ LTS, PostgreSQL 16, Redis 7 (`>= 6.2` with `appendonly yes` & `maxmemory-policy noeviction`), UFW firewall, WireGuard VPN (`deploy/wireguard-wg0.conf.example`) to MikroTik routers over `api-ssl` (`8729`), Nginx + Let's Encrypt HTTPS (`deploy/nginx-wifi-billing.conf`), PM2 (`deploy/ecosystem.config.cjs`) or Docker (`deploy/Dockerfile` + `deploy/docker-compose.prod.yml`), log rotation (`deploy/logrotate-wifi-billing`), and cron health/disk alerts (`deploy/healthcheck-alert.sh`).
- **Build, Rotate Secrets & Pre-Flight Check**:
  ```powershell
  npm run build             # Builds admin/dist/ served by Express at /admin
  npm run secrets:generate  # Prints fresh JWT_SECRET, MPESA_CALLBACK_SECRET, ENCRYPTION_KEY, SESSION_SECRET
  npm run prod:check        # Secret-free production environment & build readiness check
  ```
- **Go-Live & Daily Reconciliation**: Step-by-step checklist covering Daraja production Go-Live approval, first low-value live M-Pesa payment verification, and daily revenue reconciliation comparing `/admin/reports` CSV against the Safaricom M-Pesa Organization Portal statement.

---

## Running Locally on Windows

### Prerequisites
- **Node.js 20+** and **npm**
- **Git**
- **PostgreSQL 16** Windows service (`postgresql-x64-16`, `C:\Program Files\PostgreSQL\16\bin\psql.exe`)
- **Redis**: Either a hosted Redis URL (`REDIS_URL` in `.env`, e.g. free tier from [redis.io/try-free](https://redis.io/try-free) with `rediss://` if TLS is enabled) or portable Redis extracted into `tools\redis\` (gitignored).

### First-Time Setup
```powershell
npm install
Copy-Item .env.example .env   # Skip if .env already exists; set DATABASE_URL and REDIS_URL
npx prisma generate
npx prisma migrate dev
npx prisma db seed
```

### Daily Start & Stop
```powershell
# Start Redis (if local), verify PostgreSQL, and run the API server
.\scripts\start-dev.ps1

# In another terminal, stop the dev server (and local Redis if used)
.\scripts\stop-dev.ps1

# Reset ONLY the wifi_billing dev database (asks for YES confirmation)
.\scripts\reset-dev-db.ps1
```

### Verify Live Endpoints (PowerShell — use `curl.exe`, not the `curl` alias)
```powershell
curl.exe -s http://localhost:3000/health
curl.exe -s http://localhost:3000/api/packages
npm run simulate:payment
```

### Expose Local Callbacks with ngrok
```powershell
ngrok http 3000
```
Copy the `https://....ngrok-free.app` URL into `MPESA_CALLBACK_BASE_URL` in `.env`, fill in your Safaricom sandbox keys (`MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_PASSKEY`) from [developer.safaricom.co.ke](https://developer.safaricom.co.ke/), and restart `.\scripts\start-dev.ps1`.

### Running Tests
```powershell
npm test           # Vitest payment & callback test suite
npm run test:all   # Vitest + all Node integration suites
```

### Troubleshooting (Windows)
| Symptom / Error | Likely Cause | Fix |
| --- | --- | --- |
| `ECONNREFUSED 127.0.0.1:6379` | Redis is not running or `REDIS_URL` points to localhost without local Redis | Run `.\scripts\start-redis.ps1` or set `REDIS_URL` in `.env` to a hosted Redis instance |
| `Prisma P1000` / `Can't reach database server` | Wrong username/password in `DATABASE_URL` or PostgreSQL service stopped | Ensure `DATABASE_URL` uses `postgres:<your_password>` (URL-encode `@`, `#`, `%`), and check `Get-Service postgresql-x64-16` (start in Admin PowerShell: `Start-Service postgresql-x64-16`) |
| `EPERM` / `EBUSY` during `npm install` or `prisma generate` | OneDrive sync locking files inside `node_modules` | Pause OneDrive sync briefly or move the repository outside OneDrive (e.g. `C:\dev\billing-system`) |
| `EADDRINUSE :::3000` | Previous `node` process still bound to port 3000 | Run `.\scripts\stop-dev.ps1` or change `PORT` in `.env` |
| `npm run db:generate` | Generate Prisma Client from `prisma/schema.prisma` |
| `npm run db:migrate` | Create/apply migrations interactively (`prisma migrate dev`) |
| `npm run db:migrate:deploy` | Apply committed migrations (`prisma migrate deploy`) |
| `npm run db:seed` | Run idempotent database seed (`prisma/seed.js`) |
| `npm run db:studio` | Open Prisma Studio GUI |
