# MikroTik RouterOS Hotspot Deployment Guide

This folder contains the ready-to-import RouterOS configuration script and hotspot HTML redirect templates required to connect a physical MikroTik router to the WiFi Billing backend.

## Files

- `hotspot-setup.rsc` — Creates the least-privilege `billing-api` user, configures the 4 hotspot user profiles matching `prisma/seed.js`, sets hotspot login methods, and configures walled garden rules.
- `hotspot-html/login.html` — Replaces RouterOS's default hotspot login page and forwards `$(mac)`, `$(ip)`, `$(link-login-only-esc)`, and `$(link-orig-esc)` to the Captive Portal (`/portal/`).
- `hotspot-html/alogin.html` — Post-login confirmation page redirecting users online after MikroTik authorizes the session.

## Setup Steps

1. **Run MikroTik's Hotspot Setup Wizard first** (if you haven't already):
   ```routeros
   /ip/hotspot/setup
   ```
   Note your Hotspot Server Profile name (usually `hsprof1`).

2. **Edit configuration variables** at the top of `hotspot-setup.rsc`:
   - `billingServerIp` — IP address of your Node.js billing server (LAN IP or public IP).
   - `billingPortalHost` — Domain name if serving behind Nginx/TLS (or leave blank if using IP only).
   - `billingPortalPort` — Port (`3000` in dev, `80`/`443` behind reverse proxy).
   - `apiPassword` — Strong random password (must match `MIKROTIK_PASSWORD` in `.env`).
   - `hotspotServerProfile` — Your hotspot profile name (default `hsprof1`).

3. **Upload and import `hotspot-setup.rsc`** via WinBox **Files** or SCP:
   ```routeros
   /import file-name=hotspot-setup.rsc
   ```

4. **Update the billing URL** inside `hotspot-html/login.html` (`http://192.168.88.10:3000/portal/...` → your real server URL), then upload both `login.html` and `alogin.html` into the router's `hotspot/` (or `flash/hotspot/`) directory, replacing the defaults.

5. **Switch `.env` from mock to MikroTik hardware**:
   ```env
   ROUTER_DRIVER=mikrotik
   MIKROTIK_HOST=192.168.88.1
   MIKROTIK_PORT=8728
   MIKROTIK_USER=billing-api
   MIKROTIK_PASSWORD=<same password set in hotspot-setup.rsc>
   MIKROTIK_TLS=false
   ```
   *(For WAN/cloud deployments, enable `/ip/service set api-ssl disabled=no`, configure a RouterOS TLS certificate, set `MIKROTIK_TLS=true`, `MIKROTIK_PORT=8729`, and disable plain `api` port `8728`.)*

6. **Verify from the Admin Console**:
   Open `http://<billing-host>/admin/` → **Router** tab and confirm **Driver: MIKROTIK**, **Connection: ONLINE**, and all 4 hotspot profiles (`pkg-1hr-5m`, `pkg-3hr-5m`, `pkg-1day-10m`, `pkg-1wk-10m`) appear.
