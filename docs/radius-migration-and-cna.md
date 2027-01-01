# Phase 3: Multi-Vendor FreeRADIUS + RFC 5176 CoA/PoD Migration & Mobile CNA Guide

This guide upgrades a site from direct MikroTik RouterOS API push (`ROUTER_DRIVER=mikrotik`, `use-radius=no`) to a **vendor-agnostic FreeRADIUS + PostgreSQL + RFC 5176 CoA/PoD** architecture (`ROUTER_DRIVER=radius`) over WireGuard, while keeping `mikrotik.router.js` intact for instant rollback or mixed-fleet deployments.

Supported NAS vendors out of the box via standard + vendor attributes in [`src/services/drivers/radius.router.js`](../src/services/drivers/radius.router.js):
- **MikroTik RouterOS** (`Mikrotik-Rate-Limit`, `Mikrotik-Total-Limit`, `Mikrotik-Total-Limit-Gigawords`, `Session-Timeout`, `Simultaneous-Use`, `Acct-Interim-Interval`, CoA/PoD UDP `3799`)
- **CoovaChilli / OpenWrt** (`WISPr-Bandwidth-Max-Up`, `WISPr-Bandwidth-Max-Down`, `ChilliSpot-Max-Total-Octets`, `Session-Timeout`, CoA/PoD UDP `3799`)
- **UniFi / Cambium / Generic WISPr NAS** (`WISPr-Bandwidth-Max-Up/Down`, `Session-Timeout`, `Acct-Interim-Interval`)

---

## 1. VPS FreeRADIUS 3.x Setup (Over WireGuard `10.10.0.1`)

### 1.1 Install FreeRADIUS & PostgreSQL Driver
```bash
sudo apt update
sudo apt install -y freeradius freeradius-postgresql freeradius-utils
```

### 1.2 Create Least-Privilege PostgreSQL Role for FreeRADIUS
Apply the Phase 3 Prisma migration first (`npx prisma migrate deploy`), then grant minimal privileges:
```sql
CREATE USER freeradius WITH PASSWORD 'REPLACE_WITH_STRONG_FREERADIUS_DB_PASSWORD';
GRANT CONNECT ON DATABASE wifi_billing TO freeradius;
GRANT USAGE ON SCHEMA public TO freeradius;
GRANT SELECT ON nas, radcheck, radreply, radusergroup, radgroupcheck, radgroupreply TO freeradius;
GRANT SELECT, INSERT, UPDATE ON radacct, radpostauth TO freeradius;
GRANT USAGE, SELECT ON SEQUENCE radacct_radacctid_seq, radpostauth_id_seq TO freeradius;
```

### 1.3 Deploy Configs & Restrict Firewall Strictly to WireGuard (`wg0`)
```bash
sudo cp /opt/wifi-billing/deploy/freeradius/clients.conf /etc/freeradius/3.0/clients.conf
sudo cp /opt/wifi-billing/deploy/freeradius/mods-available/sql /etc/freeradius/3.0/mods-available/sql
sudo cp /opt/wifi-billing/deploy/freeradius/sites-available/default /etc/freeradius/3.0/sites-available/default

# Edit DB password in /etc/freeradius/3.0/mods-available/sql & localhost secret in clients.conf
sudo ln -sf /etc/freeradius/3.0/mods-available/sql /etc/freeradius/3.0/mods-enabled/sql
sudo chown -R freerad:freerad /etc/freeradius/3.0/
sudo chmod 640 /etc/freeradius/3.0/clients.conf /etc/freeradius/3.0/mods-available/sql

# Allow RADIUS Auth (1812) and Accounting (1813) ONLY on WireGuard interface wg0 (NEVER public WAN!)
sudo ufw allow in on wg0 to 10.10.0.1 port 1812 proto udp comment "FreeRADIUS Auth (WireGuard only)"
sudo ufw allow in on wg0 to 10.10.0.1 port 1813 proto udp comment "FreeRADIUS Acct (WireGuard only)"

# Validate configuration in foreground debug mode first (Ctrl+C once "Ready to process requests" appears)
sudo systemctl stop freeradius
sudo freeradius -X

# Start FreeRADIUS as a systemd service
sudo systemctl enable --now freeradius
sudo systemctl status freeradius
```

> **Note on dynamic NAS reloads:** When adding a brand-new router to PostgreSQL `nas` via `/admin/routers` (`driver: "radius"`), FreeRADIUS reads `nas` at startup (`read_clients = yes`). Reload FreeRADIUS once after registering a new site router (`sudo systemctl reload freeradius` or `sudo systemctl restart freeradius`).

---

## 2. MikroTik RouterOS Single-Site Switch (`use-radius=yes`)

Run these commands on **one test MikroTik router** connected over WireGuard (`VPS = 10.10.0.1`, `MikroTik = 10.10.0.2`). Replace `REPLACE_WITH_STRONG_SITE1_RADIUS_SECRET` with the exact same secret saved in `/admin/routers` (`radiusSecret`) for that router.

```routeros
# 1. Point RouterOS Hotspot AAA to FreeRADIUS over WireGuard (10.10.0.1:1812/1813)
/radius/remove [find comment~"^wifi-billing-radius:"]
/radius/add \
  service=hotspot \
  address=10.10.0.1 \
  secret="REPLACE_WITH_STRONG_SITE1_RADIUS_SECRET" \
  authentication-port=1812 \
  accounting-port=1813 \
  timeout=3000ms \
  src-address=10.10.0.2 \
  comment="wifi-billing-radius: VPS FreeRADIUS over WireGuard"

# 2. Enable RFC 5176 CoA / Disconnect-Request (PoD) on UDP 3799 (strictly from WireGuard VPS)
/radius/incoming/set accept=yes port=3799
/ip/firewall/filter/add \
  chain=input \
  in-interface=wg-billing \
  src-address=10.10.0.1 \
  protocol=udp \
  dst-port=3799 \
  action=accept \
  place-before=0 \
  comment="wifi-billing-radius: Allow RFC 5176 CoA/PoD from VPS"

# 3. Enable RADIUS + Zero-Portal MAC Authentication + Interim Accounting on Hotspot Server Profile
/ip/hotspot/profile/set [find name="hsprof1"] \
  use-radius=yes \
  radius-accounting=yes \
  radius-interim-update=3m \
  radius-mac-format=XX:XX:XX:XX:XX:XX \
  login-by=mac,http-chap,http-pap,mac-cookie \
  mac-auth-mode=mac-as-username-and-password

# 4. Verify NAS identity matches Router.nasIdentifier in /admin/routers (passed via login.html &nas_id=$(identity))
/system/identity/set name="site-westlands-01"
```

---

## 3. Eliminating HTTPS → HTTP Mixed-Content Warnings in Mobile CNAs

When the captive portal runs over HTTPS (`https://wifi.yourdomain.co.ke/portal/`), older setups submit a hidden HTML form (`POST http://10.5.50.1/login`) back to the router. Modern iOS Safari CNA and Android WebView block or warn on **HTTPS → HTTP mixed-content POSTs**.

Two production paths completely eliminate mixed-content warnings:

### Option A (Recommended with `ROUTER_DRIVER=radius`): Pure RADIUS MAC-Auth Release (Zero Browser Form POST)
1. Enable `use-radius=yes` and `login-by=mac` on MikroTik (or `macauth` on CoovaChilli) as shown in Section 2.
2. When M-Pesa settles, [`radius.router.js`](../src/services/drivers/radius.router.js) writes **both** the session credentials (`wf_*`) **and** a MAC-auth entry (`User-Name = AA:BB:CC:DD:EE:FF`, `Auth-Type := Accept`, `Expiration`, `Mikrotik-Rate-Limit`, `Session-Timeout`, `Simultaneous-Use`) into `radcheck`/`radreply`, and returns `loggedInImmediately: true`.
3. Because `loggedInImmediately: true` is returned in `session:active`, [`public/portal/portal.js`](../public/portal/portal.js) **never submits the hidden HTTP form (`#mlf`) to `link-login-only`**. Instead, the portal displays **"You are connected"** with the voucher code and countdown, and the user's next HTTP/HTTPS packet (or tapping **Start Browsing**) triggers MikroTik's transparent RADIUS MAC `Access-Request` -> `Access-Accept` with zero mixed-content POST!
4. Keep `alogin.html` minimal so if the CNA triggers a re-check (`captive.apple.com` / `connectivitycheck.gstatic.com`), iOS/Android immediately detects internet connectivity and dismisses the CNA sheet cleanly.

### Option B (When Browser Login Form Is Still Required): HTTPS RouterOS Hotspot Login
If a site still needs interactive `link-login-only` form login (`login-by=https,mac`):
1. Issue a valid Let's Encrypt certificate for a site-specific DNS name pointing to the hotspot gateway IP (e.g., `hs-westlands.yourdomain.co.ke` → `A 10.5.50.1`) using DNS-01 (`certbot certonly --manual --preferred-challenges dns -d hs-westlands.yourdomain.co.ke`).
2. Upload `fullchain.pem` and `privkey.pem` to MikroTik and import them:
   ```routeros
   /certificate/import file-name=fullchain.pem passphrase=""
   /certificate/import file-name=privkey.pem passphrase=""
   /ip/hotspot/profile/set [find name="hsprof1"] \
     dns-name="hs-westlands.yourdomain.co.ke" \
     login-by=https,mac,http-chap \
     ssl-certificate=fullchain.pem_0
   ```
3. Add OCSP/CRL responders (e.g., Let's Encrypt `*.lencr.org`) to `/ip/hotspot/walled-garden` if strict mobile CNAs perform certificate revocation checks prior to authorization:
   ```routeros
   /ip/hotspot/walled-garden/add action=accept dst-host="*.lencr.org" comment="wifi-billing: TLS OCSP"
   ```
4. Update `mikrotik/hotspot-html/login.html` to redirect to `https://wifi.yourdomain.co.ke/portal/?mac=$(mac)&ip=$(ip)&nas_id=$(identity)&link-login-only=$(link-login-only-esc)&link-orig=$(link-orig-esc)`. Both the portal and `link-login-only` are now valid HTTPS—zero mixed-content warnings.

---

## 4. Single-Site Cutover Checklist (Zero-Downtime Mixed Fleet)

Because `createRouterManager` supports **mixed fleets** (per-router `driver: "mikrotik"` vs `driver: "radius"`), cut over **one test site first** while keeping all other sites on `mikrotik`:

1. **Apply migration & verify tables on VPS:**
   ```bash
   npx prisma migrate deploy
   psql "$DATABASE_URL" -c "\dt nas; \dt rad*"
   ```
2. **Start FreeRADIUS & verify local auth with `radtest`:**
   ```bash
   sudo systemctl status freeradius
   # Temporarily test against a provisioned radcheck user:
   radtest <test_user> <test_pass> 127.0.0.1 0 REPLACE_WITH_LOCALHOST_TESTING_SECRET
   # Expect: Received Access-Accept
   ```
3. **Register or switch ONLY Site 1 in `/admin/routers`:**
   - Set `driver: "radius"`, `host: "10.10.0.2"`, `port: 3799`, `nasIdentifier: "site-westlands-01"`, `siteId: "westlands"`, and enter the strong `radiusSecret`.
   - Confirm PostgreSQL `nas` contains `nasname = '10.10.0.2'` (`SELECT nasname, shortname, ports FROM nas;`) and reload FreeRADIUS (`sudo systemctl reload freeradius`).
   - Click **Test Connection** in `/admin/routers` → expect `ONLINE`.
4. **Apply Section 2 RouterOS commands on Site 1** (`use-radius=yes`, `radius-accounting=yes`, `/radius/incoming/set accept=yes port=3799`).
5. **Run live end-to-end verification on a real phone at Site 1:**
   - [ ] Join Wi-Fi → CNA opens `https://wifi.yourdomain.co.ke/portal/?mac=...&nas_id=site-westlands-01` cleanly with **0 mixed-content warnings**.
   - [ ] Complete low-value M-Pesa payment → verify `transactions.router_id` matches Site 1 and `radcheck`/`radreply` contain `Mikrotik-Rate-Limit`, `WISPr-Bandwidth-Max-*`, `Session-Timeout`, `Simultaneous-Use`, `Acct-Interim-Interval`.
   - [ ] Confirm phone gains internet automatically (RADIUS MAC-auth) and `SELECT username, nasipaddress, callingstationid, acctstarttime, acctinputoctets, acctoutputoctets FROM radacct WHERE acctstoptime IS NULL;` shows the live session.
   - [ ] Confirm `SELECT username, reply, authdate FROM radpostauth ORDER BY authdate DESC LIMIT 5;` logs `Access-Accept` with `pass = '[REDACTED]'`.
   - [ ] Click **Revoke** (or let session expire) in `/admin/sessions` → verify `radcheck`/`radreply` rows are removed, RouterOS receives RFC 5176 **Disconnect-Request (UDP 3799)** and replies **Disconnect-ACK**, internet drops immediately, and `radacct.acctstoptime` closes with final byte counters synced to `sessions.bytes_in`/`bytes_out`.
   - [ ] Toggle phone Wi-Fi off/on with an active pass → verify zero-portal-visit automatic reconnect via RADIUS MAC-auth.
6. **Once Site 1 is stable for 24–48 hours**, repeat per site or set global `ROUTER_DRIVER=radius` in `.env` after all sites are migrated.

---

## 5. Instant Rollback Plan (< 2 Minutes, Zero Data Loss)

If Site 1 encounters any RADIUS connectivity, secret mismatch, or CoA issue, revert immediately without touching PostgreSQL data:

1. **On the MikroTik router (instant revert to local Hotspot DB):**
   ```routeros
   /ip/hotspot/profile/set [find name="hsprof1"] use-radius=no
   ```
2. **In the Billing Admin Dashboard (`/admin/routers`) or `.env`:**
   - Edit Site 1 router back to `driver: "mikrotik"`, `port: 8729`, `useTls: true` (and if global driver was changed, set `ROUTER_DRIVER=mikrotik` in `.env` and restart PM2: `pm2 reload wifi-billing`).
   - Re-enable API-SSL if it was paused (`/ip/service/set api-ssl disabled=no`).
3. **Re-provision any currently paid users on Site 1:**
   - Open `/admin/needs-attention` or `/admin/sessions` and click **Connect now / Retry Provision** — `authorize-session` / `mikrotik.router.js` is strictly idempotent and will immediately recreate `/ip/hotspot/user` entries on RouterOS without re-charging customers.
