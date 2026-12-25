# MikroTik RouterOS Production & Lab Setup Guide

> **RouterOS Version Notice:** All commands below are written in standard RouterOS v7 syntax (`/ip/hotspot/...`, `/ip/firewall/...`) and are also compatible with RouterOS v6 (where spaces like `/ip hotspot ...` are used interchangeably). **Always verify exact syntax and default hotspot profile names against your running RouterOS version (`/system resource print`) before importing onto a live router.**

This guide configures a MikroTik RouterOS device (physical RouterBoard or MikroTik CHR VM) to work with the WiFi Billing System backend, including:

1. Hotspot server & automatic MAC login (`login-by=mac,http-chap,http-pap,mac-cookie`)
2. Bandwidth & single-device user profiles matching `prisma/seed.js`
3. Walled garden rules allowing unauthenticated clients to reach only the billing portal
4. Restricted least-privilege API user with **API-SSL (TLS on port `8729`)**
5. TTL-based hotspot (tethering) detection firewall mangle rules (`tether-suspect`)
6. End-to-end **Lab Test Procedure** using MikroTik CHR in VirtualBox or a real router with a real phone hotspot

A starter importable script also lives at [`mikrotik/hotspot-setup.rsc`](../mikrotik/hotspot-setup.rsc).

---

## 1. Prerequisites & Network Plan

Choose these values for your site before running commands:

| Variable | Example (LAN Lab) | Example (Production VPS + WireGuard) |
| --- | --- | --- |
| Hotspot bridge/interface | `bridge-hotspot` (`10.5.50.1/24`) | `bridge-hotspot` (`10.5.50.1/24`) |
| Billing server API IP | `192.168.88.10` | `10.10.0.1` (WireGuard tunnel IP) |
| Captive portal domain | `192.168.88.10` (port `3000`) | `wifi.yourdomain.co.ke` (port `443`) |
| API username | `billing-api` | `billing-api` |
| API service port | `8729` (API-SSL recommended) | `8729` (API-SSL over WireGuard) |
| Tethering suspect list | `tether-suspect` | `tether-suspect` |

> **Why M-Pesa STK Push works behind a Walled Garden:** M-Pesa STK Push triggers over the customer's **cellular SIM network** (Safaricom Daraja -> customer SIM toolkit -> Safaricom callback -> your billing server). Unauthenticated hotspot phones only need Walled Garden access to **your captive portal domain/IP**, not to the public internet.

---

## 2. Hotspot Server & Automatic MAC Login

If you have not initialized the Hotspot server on your client bridge/interface yet:

```routeros
/ip/hotspot/setup
# Select hotspot interface (e.g. bridge-hotspot), local address (10.5.50.1/24),
# masquerade=yes, pool (10.5.50.2-10.5.50.254), DNS servers, and DNS name (e.g. wifi.local).
```

Enable MAC authentication alongside `http-chap`, `http-pap`, and `mac-cookie` on the generated Hotspot Server Profile (usually `hsprof1` — inspect with `/ip/hotspot/profile/print`):

```routeros
/ip/hotspot/profile/set [find name="hsprof1"] \
  login-by=mac,http-chap,http-pap,mac-cookie \
  mac-auth-mode=mac-as-username-and-password \
  use-radius=no
```

> **How Zero-Portal-Visit Automatic MAC Reconnection Works (Driver Verified):**
> 1. On payment (or voucher redemption), `mikrotik.router.js` (`grantAccess`) creates a `/ip/hotspot/user` entry (`wf_*` or `wv_*`) bound strictly to `mac-address=<DEVICE_MAC>` with `shared-users=<maxDevices>` (default `1`), `limit-uptime=<duration + grace>`, optional `limit-bytes-total`, and `disabled=no`, then immediately invokes `/ip/hotspot/active/login` using the client's IP.
> 2. Because every hotspot user profile below sets `add-mac-cookie=yes` (matching the package duration) and the hotspot server profile enables `login-by=mac,http-chap,http-pap,mac-cookie`, RouterOS issues a MAC cookie immediately upon login. Whenever that phone leaves Wi-Fi, wakes from sleep, or returns after a tether cool-down (`resumeUser` sets `disabled=no` + calls `/ip/hotspot/active/login`), RouterOS authenticates the device automatically by MAC with **no captive portal visit required**.
> 3. Keeping unique `wf_*`/`wv_*` usernames (rather than reusing the raw MAC as `name`) prevents RouterOS unique-name collisions across renewals while still binding access strictly to `mac-address=<DEVICE_MAC>`.
> 4. On session expiry or admin revocation (`revokeAccess`), the driver removes `/ip/hotspot/active`, removes `/ip/hotspot/user`, flushes established `/ip/firewall/connection` entries for the device IP (stopping running video/VoIP streams immediately), and deletes matching `/ip/hotspot/cookie` entries so expired devices return straight to the captive portal's **"Your time has ended"** buy-again screen.
> 5. Note on API permissions for connection drop: the `billing-api-group` policy (`read,write,api,test`) includes firewall connection-table cleanup (`/ip/firewall/connection/print` & `/remove`) and hotspot cookie cleanup (`/ip/hotspot/cookie/print` & `/remove`). Verify with `/ip/firewall/connection/print count-only` logged in as `billing-api`.

Upload the custom redirect pages from [`mikrotik/hotspot-html/`](../mikrotik/hotspot-html/) (`login.html` and `alogin.html`) into your router's `hotspot/` directory (or `flash/hotspot/` on routers with flash storage), replacing the portal URL placeholder with your billing server URL so MikroTik passes `?mac=$(mac)&ip=$(ip)&link-login-only=$(link-login-only)&link-orig=$(link-orig)` to `/portal`.

---

## 3. Hotspot User Profiles (Speed & Device Limits)

These profile names match the default seeded packages in `prisma/seed.js`. MikroTik `rate-limit` uses `upload/download` from the client perspective (e.g. `2M/5M` = 2 Mbps up, 5 Mbps down):

```routeros
/ip/hotspot/user/profile/add name="pkg-1hr-5m"   rate-limit="2M/5M"  shared-users=1 idle-timeout=15m keepalive-timeout=2m add-mac-cookie=yes mac-cookie-timeout=1h comment="1 Hour Express"
/ip/hotspot/user/profile/add name="pkg-3hr-5m"   rate-limit="2M/5M"  shared-users=1 idle-timeout=15m keepalive-timeout=2m add-mac-cookie=yes mac-cookie-timeout=3h comment="3 Hours Quick Pass"
/ip/hotspot/user/profile/add name="pkg-1day-10m" rate-limit="5M/10M" shared-users=1 idle-timeout=30m keepalive-timeout=2m add-mac-cookie=yes mac-cookie-timeout=1d comment="24 Hour Pass"
/ip/hotspot/user/profile/add name="pkg-1wk-10m"  rate-limit="5M/10M" shared-users=2 idle-timeout=30m keepalive-timeout=2m add-mac-cookie=yes mac-cookie-timeout=7d comment="7 Day Weekly"
```

---

## 4. Walled Garden (Portal Domain & IP Only)

Allow unauthenticated hotspot clients to reach **only** your captive portal domain and/or server IP:

```routeros
# Remove old managed rules (optional on re-run)
/ip/hotspot/walled-garden/ip/remove [find comment~"^wifi-billing:"]
/ip/hotspot/walled-garden/remove [find comment~"^wifi-billing:"]

# Allow portal hostname (for HTTPS reverse proxy / domain deployments)
/ip/hotspot/walled-garden/add action=accept dst-host="wifi.yourdomain.co.ke" comment="wifi-billing: portal domain"

# Allow billing server IP (HTTP/HTTPS + local dev port 3000 if testing on LAN)
/ip/hotspot/walled-garden/ip/add action=accept dst-address=192.168.88.10 protocol=tcp dst-port=80 comment="wifi-billing: portal HTTP"
/ip/hotspot/walled-garden/ip/add action=accept dst-address=192.168.88.10 protocol=tcp dst-port=443 comment="wifi-billing: portal HTTPS"
/ip/hotspot/walled-garden/ip/add action=accept dst-address=192.168.88.10 protocol=tcp dst-port=3000 comment="wifi-billing: portal dev port"
```

---

## 5. Restricted API User & API-SSL (`8729`) Setup

Never connect the billing backend as the MikroTik `admin` user. Create a least-privilege group (`read,write,api,test` only — no SSH, WinBox, FTP, policy, reboot, or sensitive):

```routeros
/user/group/add name="billing-api-group" \
  policy=read,write,api,test,!local,!telnet,!ssh,!ftp,!reboot,!policy,!winbox,!password,!web,!sniff,!sensitive,!romon

/user/add name="billing-api" \
  password="REPLACE_WITH_LONG_RANDOM_PASSWORD" \
  group="billing-api-group" \
  address=192.168.88.10/32 \
  comment="WiFi Billing Backend API"
```

### Enable API-SSL (TLS on Port `8729`)

Generate a RouterOS TLS certificate (or import your own CA-signed certificate) and bind it to `api-ssl`:

```routeros
# 1. Create a local CA + server certificate on RouterOS (adjust common-name to your router IP/hostname)
/certificate/add name="billing-ca" common-name="billing-ca" key-size=2048 days-valid=3650 key-usage=key-cert-sign,crl-sign
/certificate/sign "billing-ca"

/certificate/add name="api-ssl-cert" common-name="192.168.88.1" key-size=2048 days-valid=3650 key-usage=tls-server
/certificate/sign "api-ssl-cert" ca="billing-ca"

# 2. Enable api-ssl restricted strictly to your billing server IP (or WireGuard IP)
/ip/service/set api-ssl disabled=no port=8729 certificate="api-ssl-cert" address=192.168.88.10/32

# 3. Disable plaintext api (8728) once api-ssl is verified
/ip/service/set api disabled=yes
```

Configure the backend (either in `.env` for a single router, or in the Admin Dashboard under **Routers** for multi-router encrypted storage):

```dotenv
ROUTER_DRIVER=mikrotik
MIKROTIK_HOST=192.168.88.1
MIKROTIK_PORT=8729
MIKROTIK_USER=billing-api
MIKROTIK_PASSWORD=REPLACE_WITH_LONG_RANDOM_PASSWORD
MIKROTIK_TLS=true
# Keep false for RouterOS self-signed certs; set true when using a CA-signed cert trusted by Node.js
MIKROTIK_TLS_REJECT_UNAUTHORIZED=false
MIKROTIK_REUSE_CONNECTIONS=true
MIKROTIK_MAX_RETRIES=2
MIKROTIK_RETRY_DELAY_MS=500
MIKROTIK_POOL_IDLE_MS=60000
```

> **Multi-Router Support:** You can register multiple MikroTik routers in `/admin/routers`. Each router's API password is encrypted at rest using AES-256-GCM (`ENCRYPTION_KEY`) and never returned by any API endpoint. Click **Test Connection** on any router to verify live connectivity and latency.

---

## 6. Hotspot (Tethering) Detection — TTL Firewall Mangle Rules

### How TTL Detection Works

Most phones and laptops originate IPv4 packets with standard default TTL values:
- **Android / iOS / macOS / Linux:** TTL `64`
- **Windows:** TTL `128`

When a customer enables their phone's WiFi hotspot / tethering and connects a **second device** (another phone or laptop), the sharing phone acts as a NAT router and **decrements the IPv4 TTL by 1** before forwarding packets to the MikroTik router:
- Tethered Android / iOS / macOS / Linux client arrives at MikroTik with **TTL = `63`**
- Tethered Windows client arrives at MikroTik with **TTL = `127`**

### MikroTik Firewall Mangle Rules (Configurable TTLs)

Replace `bridge-hotspot` with your actual hotspot client interface, and adjust `ttl=equal:63` / `ttl=equal:127` if your `TETHER_TTL_VALUES` configuration differs:

```routeros
# Remove old managed tether rules before re-adding
/ip/firewall/mangle/remove [find comment~"^wifi-billing-tether:"]

# Flag hotspot-client TCP/UDP packets arriving with TTL=63 (Android/iOS/Linux/macOS behind a phone hotspot)
/ip/firewall/mangle/add \
  chain=prerouting \
  in-interface=bridge-hotspot \
  protocol=tcp \
  ttl=equal:63 \
  action=add-src-to-address-list \
  address-list=tether-suspect \
  address-list-timeout=30s \
  passthrough=yes \
  comment="wifi-billing-tether: TTL 63 (TCP)"

/ip/firewall/mangle/add \
  chain=prerouting \
  in-interface=bridge-hotspot \
  protocol=udp \
  ttl=equal:63 \
  action=add-src-to-address-list \
  address-list=tether-suspect \
  address-list-timeout=30s \
  passthrough=yes \
  comment="wifi-billing-tether: TTL 63 (UDP)"

# Flag hotspot-client TCP/UDP packets arriving with TTL=127 (Windows behind a phone hotspot)
/ip/firewall/mangle/add \
  chain=prerouting \
  in-interface=bridge-hotspot \
  protocol=tcp \
  ttl=equal:127 \
  action=add-src-to-address-list \
  address-list=tether-suspect \
  address-list-timeout=30s \
  passthrough=yes \
  comment="wifi-billing-tether: TTL 127 (TCP)"

/ip/firewall/mangle/add \
  chain=prerouting \
  in-interface=bridge-hotspot \
  protocol=udp \
  ttl=equal:127 \
  action=add-src-to-address-list \
  address-list=tether-suspect \
  address-list-timeout=30s \
  passthrough=yes \
  comment="wifi-billing-tether: TTL 127 (UDP)"
```

> **Important FastTrack Note:** If your router uses FastTrack (`/ip/firewall/filter` rule with `action=fasttrack-connection`), FastTrack bypasses mangle for established connections. Either exclude `in-interface=bridge-hotspot` from FastTrack or keep Hotspot queues enabled (MikroTik Hotspot queues already disable FastTrack on hotspot client traffic).
>
> **Important Timeout Tuning:** Keep `address-list-timeout=30s` **shorter** than `TETHER_SUSPEND_COOLDOWN_SECONDS` (default `45` seconds). That guarantees the stale suspect entry expires on the router before the backend automatically restores the customer's session.

### Verifying Real TTL Values on Your Network Before Enforcing

Before setting `TETHER_POLICY=suspend` in production, start with **`TETHER_POLICY=warn`** and verify actual TTL values on your hardware:

1. Connect a normal phone directly to the hotspot (no tethering) and add temporary logging rules:
   ```routeros
   /ip/firewall/mangle/add chain=prerouting in-interface=bridge-hotspot ttl=equal:64 action=passthrough comment="debug-ttl-64"
   /ip/firewall/mangle/add chain=prerouting in-interface=bridge-hotspot ttl=equal:63 action=passthrough comment="debug-ttl-63"
   /ip/firewall/mangle/add chain=prerouting in-interface=bridge-hotspot ttl=equal:128 action=passthrough comment="debug-ttl-128"
   /ip/firewall/mangle/add chain=prerouting in-interface=bridge-hotspot ttl=equal:127 action=passthrough comment="debug-ttl-127"
   ```
2. Watch counters with `/ip/firewall/mangle/print stats where comment~"^debug-ttl-"`.
   - Confirm normal direct devices increment **`64`** (phones/Linux/macOS) or **`128`** (Windows) and **do NOT** increment `63` or `127`.
   - If you have an intermediate NAT router between your AP and MikroTik, *every* device would arrive at TTL `63`/`127`! Ensure your APs run in **Bridge mode** (Layer 2) so MikroTik sees each client's original MAC and unmodified TTL.
3. Enable hotspot sharing on a test phone, connect a laptop to that phone's hotspot, browse a website on the laptop, and confirm **`debug-ttl-63`** or **`debug-ttl-127`** increments and `/ip/firewall/address-list/print where list=tether-suspect` shows the sharing phone's hotspot IP.
4. Remove the temporary debug rules (`/ip/firewall/mangle/remove [find comment~"^debug-ttl-"]`), then switch `TETHER_POLICY=suspend`.

### Backend Environment Controls

| Variable | Default | Description |
| --- | --- | --- |
| `TETHER_POLICY` | `suspend` | `off` (disabled), `warn` (log + strikes only), `suspend` (auto disable + restore after cool-down), `block` (disable & hold for manual admin review) |
| `TETHER_MONITOR_INTERVAL_MS` | `15000` | How often the `tether-monitor` BullMQ job polls `tether-suspect` (15 seconds) |
| `TETHER_ADDRESS_LIST` | `tether-suspect` | Must match the RouterOS mangle `address-list` name |
| `TETHER_TTL_VALUES` | `63,127` | Documented TTL values configured on the router |
| `TETHER_SUSPEND_COOLDOWN_SECONDS` | `45` | Wait time before automatically re-enabling the user |
| `TETHER_STRIKES_BEFORE_REVIEW` | `5` | Strikes before flagging the session in `/admin/tether` (does NOT auto-revoke) |
| `TETHER_COUNT_SUSPENDED_TIME` | `true` | `true` = expiry clock keeps running while suspended; `false` = expiry is extended by suspended time |
| `TETHER_NOTIFY_SMS` | `false` | Optional SMS warning through the SMS interface (failures never block enforcement) |

### Honest Limitations (Read Before Go-Live)

- **Best-effort detection:** TTL inspection is a network heuristic, not cryptographic proof. A technically skilled user can bypass TTL detection by modifying outbound TTL values on the tethered device (e.g., increasing Windows TTL from 128 to 129 or Linux TTL from 64 to 65) or by using a local HTTP/SOCKS proxy app running directly on the sharing phone.
- **Topology dependence:** If an access point is accidentally configured in Router/NAT mode instead of Bridge/AP mode, all clients behind that AP will appear with a decremented TTL (`63`/`127`) and trigger false positives. Always run APs in Layer-2 Bridge mode and validate in `TETHER_POLICY=warn` mode first.
- **Phone WiFi + Hotspot hardware behaviour:** Whether a smartphone keeps its own WiFi client connection active when the user switches on its Mobile Hotspot depends strictly on the phone's WiFi chipset and OS (dual-STA / WiFi sharing support). Many phones automatically disconnect from WiFi when mobile hotspot starts; the billing system cannot control phone radio hardware.

---

## 7. Lab Test Procedure (MikroTik CHR in VirtualBox or Real Router)

Use this step-by-step lab procedure to verify the real MikroTik driver, API-SSL, MAC login, and hotspot tethering suspend/restore end-to-end before production deployment.

### Option A: MikroTik CHR in VirtualBox (No Physical Router Needed)

1. Download the official **MikroTik Cloud Hosted Router (CHR)** `.vdi` image from [mikrotik.com/download](https://mikrotik.com/download) (Free tier supports 1 Mbps per interface — plenty for full API, hotspot, and tethering tests).
2. Create a VirtualBox VM (`Linux -> Other Linux (64-bit)`, 256 MB RAM, attach the CHR `.vdi` disk):
   - **Adapter 1 (`ether1` — WAN/Mgmt):** Bridged Adapter to your host LAN (gives CHR internet + lets your Windows billing server reach CHR over LAN).
   - **Adapter 2 (`ether2` — Hotspot LAN):** Internal Network (`hotspot-lab`) or a USB WiFi AP bridged to VirtualBox for testing with a real smartphone.
3. Boot CHR, log in as `admin` (blank password), set a strong password, note `ether1` DHCP IP (`/ip/address/print`), and run Sections 2–6 above (using `ether2` as the hotspot interface and your Windows PC IP as `billingServerIp`).

### Option B: Physical MikroTik RouterBoard (e.g. hAP ac2 / hEX / RB951)

1. Connect `ether1` to your upstream internet/modem, and bridge your WiFi AP / `wlan1` into `bridge-hotspot` (`10.5.50.1/24`).
2. Connect your Windows development PC running the WiFi Billing System on the management/LAN subnet (e.g. `192.168.88.10`), and apply Sections 2–6.

### End-to-End Verification Checklist

1. **Test API-SSL Connectivity:**
   - Open `http://localhost:3000/admin/routers`, add your MikroTik router with **Driver: `mikrotik`**, **Port: `8729`**, **Use TLS: checked**, user `billing-api`, and your API password.
   - Click **Test Connection** — confirm status becomes **ONLINE** with live RouterOS identity and latency (ms).
   - Set `ROUTER_DRIVER=mikrotik` + matching `MIKROTIK_*` values in `.env` and restart with `npm run dev:stable`.
2. **Test Captive Portal Payment & Automatic MAC Login:**
   - Join the MikroTik hotspot WiFi with a test smartphone (disable "Private/Randomised MAC" or test both).
   - Confirm the captive portal opens at `/portal?mac=...&ip=...`, complete a Daraja Sandbox STK Push (or redeem an admin-created voucher), and verify:
     - `/ip/hotspot/user/print` shows the new `wf_...` user with `mac-address=<PHONE_MAC>` and `limit-uptime=<duration>`.
     - `/ip/hotspot/active/print` shows the phone online and internet browsing works.
     - Disconnect WiFi on the phone, reconnect to the hotspot, and confirm `/portal` automatically recognizes the MAC (`Welcome back` + remaining countdown) with no payment screen.
3. **Test Normal Traffic (Zero False Positives):**
   - Browse normally on the phone for 2 minutes.
   - Confirm `/ip/firewall/address-list/print where list=tether-suspect` stays **empty** and `/admin/tether` shows **0 events**.
4. **Test Tethering Auto-Suspend & Auto-Restore:**
   - Set `TETHER_POLICY=suspend`, `TETHER_MONITOR_INTERVAL_MS=15000`, `TETHER_SUSPEND_COOLDOWN_SECONDS=45` in `.env` and restart.
   - On a WiFi-sharing-capable phone (e.g. Android WiFi Sharing / Samsung Mobile Hotspot with WiFi sharing enabled, or a travel router/laptop acting as a hotspot client behind `ether2`), turn on hotspot sharing and connect a second laptop/phone to browse a page.
   - Confirm within 15 seconds:
     - `/ip/firewall/address-list/print where list=tether-suspect` lists the phone's IP.
     - `/ip/hotspot/user/print` shows `disabled=yes` (`X` flag) for the phone's `wf_...` user, and `/ip/hotspot/active/print` no longer lists it (internet drops immediately).
     - Refreshing `/portal` on the phone displays **"Hotspot sharing detected. Turn it off to reconnect."**
     - `/admin/tether` -> **Tether Events** logs a `SUSPENDED` event (`strike #1`).
   - Turn OFF hotspot sharing on the phone and wait 45–60 seconds.
   - Confirm automatically (with zero user or admin action):
     - `tether-suspect` entry expires (after 30s).
     - `tether-monitor` calls `resumeUser`, setting `disabled=no` on `/ip/hotspot/user`.
     - The phone reconnects automatically by MAC, internet returns, and `/admin/tether` logs `RESTORED` with `Restored At` populated on the `SUSPENDED` row.
5. **Test Strike Threshold Flagging (No Auto-Revoke):**
   - Repeat tethering until `tetherStrikes` reaches `TETHER_STRIKES_BEFORE_REVIEW` (default `5`; set `TETHER_STRIKES_BEFORE_REVIEW=2` temporarily in lab if desired).
   - Confirm the session appears under `/admin/tether` -> **Flagged for Review** while remaining `ACTIVE` (not revoked), and test **Clear Flag**, **Resume**, and **Revoke** from the Admin UI, verifying each action is recorded in `/admin/audit`.

---

## 8. Post-Payment Voucher, Zero-Portal Reconnect & Expiry Disconnect Lab Procedure

Run this complete end-to-end manual test procedure on a real MikroTik RouterBoard or MikroTik CHR VM to verify every post-payment voucher, automatic reconnection, expiry disconnect, and admin control before going live.

### Pre-Flight Setup
1. Confirm `ROUTER_DRIVER=mikrotik`, `VOUCHER_PEPPER` (64 hex chars), `EXPIRY_GRACE_SECONDS=0`, and your Daraja sandbox + ngrok `MPESA_CALLBACK_BASE_URL` are configured in `.env`.
2. In `/admin/notifications`, optionally switch **Session Ended SMS (Buy-Again Link)** ON and pick **English (EN)** or **Kiswahili (SW)** so you can verify expiry SMS delivery in the Delivery Log.
3. For rapid expiry testing, create a temporary 2-minute package (e.g. `LAB2M`, `2` minutes, `KES 5`, `dataLimitMb: null`, profile `pkg-1hr-5m`) in `/admin/packages`.

### Step-by-Step Verification

1. **Payment → Reconnect Code Issuance & One-Time Server Security:**
   - Join the MikroTik hotspot Wi-Fi on Phone A (set Wi-Fi privacy to **Use phone MAC** for the auto-connect test).
   - Select the 2-minute package on `/portal`, enter a phone number, tap **Pay with M-Pesa**, and approve the Daraja sandbox STK prompt.
   - Verify on Phone A's **"You are connected"** screen:
     - A 12-character code (`XXXX-XXXX-XXXX`, unambiguous alphabet without `0,O,1,I,L,U`) appears with a **Copy** button and `"Keep this code to reconnect"`.
     - Reload `/portal` in the same browser -> the exact same code still displays (from `localStorage`).
     - Open a private/incognito tab on Phone A -> `/portal` shows **ONLY** the masked code (`••••-••••-XXXX`) with a `"Lost your code? Get a replacement"` link (proving the server never re-issues plaintext codes).
   - Verify on RouterOS:
     ```routeros
     /ip/hotspot/user/print where mac-address="<PHONE_A_MAC>"
     /ip/hotspot/active/print where mac-address="<PHONE_A_MAC>"
     /ip/hotspot/cookie/print where mac-address="<PHONE_A_MAC>"
     ```
     Confirm `disabled=no`, `mac-address` matches Phone A, `limit-uptime=2m`, active session is present, and a MAC cookie exists.

2. **Automatic Zero-Portal-Visit Reconnection:**
   - Toggle Phone A's Wi-Fi OFF for 10 seconds, then turn Wi-Fi back ON (also test locking the screen for 1 minute and waking it).
   - Open any website directly (do **not** visit `/portal`) and verify internet works immediately with no captive-portal pop-up, and `/ip/hotspot/active/print` shows Phone A active again.

3. **Wrong-Device Refusal & `"Lost your code?"` Replacement:**
   - On Phone B (a different MAC), open `/portal`, tap **Enter voucher code**, and submit Phone A's code.
   - Verify Phone B is refused (`409 SESSION_BOUND_TO_OTHER_DEVICE`) and guided directly into the **SMS OTP Switch Device** flow.
   - On Phone A, tap **Lost your code?**, verify with the 6-digit SMS OTP, confirm a new replacement code is displayed once, and confirm trying the old code returns `"Invalid or expired code"`.

4. **Automatic Disconnect on Expiry (Running Streams Dropped) & Buy-Again Screen:**
   - On Phone A, start a continuous ping or YouTube/audio stream while waiting for the 2-minute package to expire.
   - At expiry (within `RECONCILE_INTERVAL_MS` / `ROUTER_SYNC_INTERVAL_MS`, or immediately when RouterOS `limit-uptime` triggers):
     - Confirm the running ping/stream stops immediately.
     - Verify on RouterOS that ALL three tables are clean for Phone A:
       ```routeros
       /ip/hotspot/active/print where mac-address="<PHONE_A_MAC>"
       /ip/hotspot/user/print where mac-address="<PHONE_A_MAC>"
       /ip/hotspot/cookie/print where mac-address="<PHONE_A_MAC>"
       /ip/firewall/connection/print where src-address~"<PHONE_A_IP>"
       ```
     - Re-open `/portal` on Phone A (or watch an already-open `/portal` tab transition live via Socket.IO): confirm **"Your time has ended"** appears with the package list, Phone A's phone number **pre-filled**, and a **"Buy another package"** button.
     - Tap **Enter voucher code** and enter Phone A's expired code -> confirm exact message **`"This code has expired. Buy a new package."`** appears.
     - Check `/admin/notifications` Delivery Log -> confirm the `SESSION_EXPIRED` SMS (`"Your WiFi time has ended. Buy a new package: <portal link>"`) was recorded once.

5. **Admin Vouchers Page, Masked Display, Revoke & Overview KPIs:**
   - Open `http://localhost:3000/admin/overview` -> verify **Codes Issued Today**, **Active Codes**, **Codes Expired Today**, and **Failed Redemptions & Lockouts** show accurate live counts.
   - Open `http://localhost:3000/admin/vouchers` -> filter by **Source** (`Payment Codes` vs `Admin Batches`) and **Status**; confirm **ONLY masked codes (`••••-••••-XXXX`)** appear alongside bound MAC, phone, M-Pesa receipt, and issue/redeem/expiry timestamps.
   - Buy one more session on Phone A, then click **Revoke** on its `ACTIVE` Payment voucher in `/admin/vouchers`, enter a revocation reason, and confirm:
     - Voucher becomes `REVOKED`, Phone A's router user/active entry/connections drop immediately, and `/admin/audit` records `VOUCHER_REVOKED` with the reason and masked code only (never plaintext).
   - Remove the temporary 2-minute lab package (deactivate it in `/admin/packages`) before production cutover.
