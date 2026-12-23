# Production Deployment & Go-Live Runbook (Ubuntu VPS)

This guide takes the WiFi Billing System from local Windows development to a hardened **Ubuntu 22.04 / 24.04 LTS VPS** connected privately to your MikroTik hotspot router(s) via WireGuard, terminating HTTPS with Nginx + Let's Encrypt, and processing live M-Pesa Daraja payments.

All supporting templates live in [`deploy/`](../deploy/):
- [`deploy/nginx-wifi-billing.conf`](../deploy/nginx-wifi-billing.conf)
- [`deploy/ecosystem.config.cjs`](../deploy/ecosystem.config.cjs)
- [`deploy/Dockerfile`](../deploy/Dockerfile) & [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml)
- [`deploy/logrotate-wifi-billing`](../deploy/logrotate-wifi-billing)
- [`deploy/wireguard-wg0.conf.example`](../deploy/wireguard-wg0.conf.example)
- [`deploy/healthcheck-alert.sh`](../deploy/healthcheck-alert.sh)
- [`scripts/backup-db.sh`](../scripts/backup-db.sh)

---

## 1. Ubuntu VPS Baseline & Firewall

Recommended minimum VPS sizing for 1–5 hotspot sites (up to ~500 concurrent users): **2 vCPU, 2–4 GB RAM, 40 GB SSD**, Ubuntu 22.04 or 24.04 LTS, static IPv4, DNS `A` record pointing `wifi.yourdomain.co.ke` to the VPS IP.

```bash
# 1. Update OS & create dedicated non-root application user
sudo apt update && sudo apt upgrade -y
sudo adduser --disabled-password --gecos "" wifibilling
sudo usermod -aG sudo wifibilling

# 2. Configure UFW firewall — expose ONLY SSH, HTTP/HTTPS, and WireGuard UDP
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 51820/udp comment "WireGuard to MikroTik routers"
sudo ufw enable
sudo ufw status verbose
```

> **Never expose ports `3000` (Node), `5432` (PostgreSQL), or `6379` (Redis) publicly.** Bind all three strictly to `127.0.0.1`!

---

## 2. Install Core Services (Node.js 20+, PostgreSQL 16, Redis 6.2+)

### Option A: Native Services + PM2 (Recommended for Simple Single-VPS Ops)

```bash
# 1. Node.js 20 LTS (official NodeSource repo)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs git build-essential
node -v   # Expect v20.x or newer

# 2. PostgreSQL 16
sudo apt install -y postgresql postgresql-contrib
sudo -u postgres psql -c "CREATE USER billing WITH PASSWORD 'REPLACE_STRONG_DB_PASSWORD';"
sudo -u postgres psql -c "CREATE DATABASE wifi_billing OWNER billing;"
sudo systemctl enable --now postgresql

# 3. Redis 7.x (BullMQ requires Redis >= 6.2 — install from official Redis APT repo)
sudo apt install -y lsb-release curl gpg
curl -fsSL https://packages.redis.io/gpg | sudo gpg --dearmor -o /usr/share/keyrings/redis-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/redis-archive-keyring.gpg] https://packages.redis.io/deb $(lsb_release -cs) main" | sudo tee /etc/apt/sources.list.d/redis.list
sudo apt update && sudo apt install -y redis
redis-server --version   # Expect >= 6.2 (typically 7.x)
```

Configure `/etc/redis/redis.conf` for BullMQ reliability and security:
```conf
bind 127.0.0.1 ::1
protected-mode yes
requirepass REPLACE_STRONG_REDIS_PASSWORD
appendonly yes
maxmemory-policy noeviction
```
Then restart Redis:
```bash
sudo systemctl enable --now redis-server
sudo systemctl restart redis-server
redis-cli -a 'REPLACE_STRONG_REDIS_PASSWORD' ping   # Expect PONG
```

### Option B: Docker Engine + `deploy/docker-compose.prod.yml`

If you prefer containerized PostgreSQL 16, Redis 7, and Node 20 (still fronted by host Nginx + Let's Encrypt TLS):
```bash
# Install official Docker Engine + Compose plugin, then from /opt/wifi-billing:
docker compose -f deploy/docker-compose.prod.yml up -d --build
docker compose -f deploy/docker-compose.prod.yml exec app npx prisma migrate deploy
docker compose -f deploy/docker-compose.prod.yml exec app node prisma/seed.js
```

---

## 3. WireGuard VPN Tunnel to MikroTik Routers

Never open MikroTik API ports (`8728`/`8729`) to the public internet. Connect each site router to the VPS over WireGuard (`10.10.0.0/24`):

```bash
# On Ubuntu VPS
sudo apt install -y wireguard
umask 077
wg genkey | tee /etc/wireguard/vps_private.key | wg pubkey > /etc/wireguard/vps_public.key
wg genpsk > /etc/wireguard/site1.psk

sudo cp /opt/wifi-billing/deploy/wireguard-wg0.conf.example /etc/wireguard/wg0.conf
# Edit /etc/wireguard/wg0.conf with vps_private.key, MikroTik site1 public key, and site1.psk
sudo chmod 600 /etc/wireguard/wg0.conf
sudo systemctl enable --now wg-quick@wg0
sudo wg show
```

On the **MikroTik Router (RouterOS v7)**:
```routeros
/interface/wireguard/add name=wg-billing listen-port=51820
/ip/address/add address=10.10.0.2/24 interface=wg-billing
/interface/wireguard/peers/add \
  interface=wg-billing \
  public-key="REPLACE_WITH_VPS_PUBLIC_KEY" \
  preshared-key="REPLACE_WITH_SITE1_PSK" \
  endpoint-address="YOUR_VPS_PUBLIC_IP" \
  endpoint-port=51820 \
  allowed-address=10.10.0.1/32 \
  persistent-keepalive=25s

# Restrict MikroTik api-ssl strictly to the VPS WireGuard IP (10.10.0.1/32)
/ip/service/set api-ssl disabled=no port=8729 certificate="api-ssl-cert" address=10.10.0.1/32
/ip/service/set api disabled=yes
```

Verify from the VPS: `ping -c 3 10.10.0.2` and test RouterOS API-SSL in `/admin/routers` using host `10.10.0.2`, port `8729`, `Use TLS = checked`.

---

## 4. Deploy Application, Build Bundle & Start PM2

```bash
sudo mkdir -p /opt/wifi-billing /var/log/wifi-billing
sudo chown -R wifibilling:wifibilling /opt/wifi-billing /var/log/wifi-billing

# As user wifibilling
cd /opt/wifi-billing
git clone <YOUR_PRIVATE_REPO_URL> .

# Install backend + admin dependencies and build the React Admin SPA (admin/dist/)
npm ci
npm --prefix admin ci
npm run build

# Copy and configure production .env (see Section 6 checklist!)
cp .env.example .env
chmod 600 .env
nano .env

# Run production pre-flight check (secret-free) before starting
npm run prod:check

# Apply committed Prisma migrations and seed default packages + initial admin
npx prisma generate
npx prisma migrate deploy
npx prisma db seed

# Install & launch with PM2
sudo npm install -g pm2
pm2 start deploy/ecosystem.config.cjs --env production
pm2 save
pm2 startup systemd -u wifibilling --hp /home/wifibilling
# Run the sudo command printed by pm2 startup!

# Verify locally on the VPS
curl -s http://127.0.0.1:3000/health
```

---

## 5. Nginx + Let's Encrypt HTTPS, Log Rotation, Backups & Monitoring

### Nginx + Certbot TLS
```bash
sudo apt install -y nginx certbot python3-certbot-nginx
sudo cp /opt/wifi-billing/deploy/nginx-wifi-billing.conf /etc/nginx/sites-available/wifi-billing
sudo sed -i 's/wifi.yourdomain.co.ke/wifi.REALDOMAIN.co.ke/g' /etc/nginx/sites-available/wifi-billing
sudo ln -sf /etc/nginx/sites-available/wifi-billing /etc/nginx/sites-enabled/wifi-billing
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx

# Issue Let's Encrypt certificate and verify automatic renewal
sudo certbot --nginx -d wifi.REALDOMAIN.co.ke --redirect
sudo certbot renew --dry-run
```

### Log Rotation
```bash
sudo cp /opt/wifi-billing/deploy/logrotate-wifi-billing /etc/logrotate.d/wifi-billing
sudo logrotate -d /etc/logrotate.d/wifi-billing
```

### Nightly PostgreSQL Backups & Monitoring Cron
```bash
chmod +x /opt/wifi-billing/scripts/backup-db.sh /opt/wifi-billing/deploy/healthcheck-alert.sh

# Add to wifibilling's crontab (`crontab -e`):
# Nightly PostgreSQL dump at 02:30 EAT (23:30 UTC) with SHA-256 verification & 14-day retention
30 23 * * * /opt/wifi-billing/scripts/backup-db.sh >> /var/log/wifi-billing/backup.log 2>&1

# Health & disk-usage alert check every 2 minutes
*/2 * * * * HEALTH_URL=https://wifi.REALDOMAIN.co.ke/health ALERT_WEBHOOK_URL=https://hooks.example.com/your-webhook /opt/wifi-billing/deploy/healthcheck-alert.sh
```

> **Offsite Backups & Restore Drills:** Sync `/opt/wifi-billing/backups/` nightly to encrypted object storage (S3 / Backblaze B2 / Cloudflare R2 via `rclone`) so a VPS disk failure never loses financial or customer history. Run a quarterly restore test into an isolated database using `pg_restore`.
>
> **External Uptime Monitor:** Also configure an external uptime probe (e.g. UptimeRobot / Better Stack / Healthchecks.io) checking `GET https://wifi.REALDOMAIN.co.ke/health` every 1–5 minutes and alerting your phone/email if it returns non-`200`.

---

## 6. Production Environment Checklist & Mandatory Secrets Rotation

Before going live, rotate **every** development/default secret:

```bash
# Generate fresh random JWT_SECRET, MPESA_CALLBACK_SECRET, ENCRYPTION_KEY, SESSION_SECRET
npm run secrets:generate
```

### Secrets Rotation Checklist
- [ ] **`JWT_SECRET`**: Regenerated (96-char hex) — invalidates all dev JWT tokens cleanly.
- [ ] **`MPESA_CALLBACK_SECRET`**: Regenerated (64-char hex) — unpredictable callback webhook path.
- [ ] **`ENCRYPTION_KEY`**: Regenerated (64-char hex AES-256-GCM key). *(If rotating on a DB that already has saved routers, re-enter each router's API password in `/admin/routers` immediately after rotation.)*
- [ ] **`SESSION_SECRET`**: Regenerated (64-char hex).
- [ ] **PostgreSQL & Redis Passwords**: Unique strong passwords (NOT `billing_dev_password`).
- [ ] **Seed Admin Password**: Sign in to `https://wifi.yourdomain.co.ke/admin` right after seeding — you will be forced to `/admin/change-password`. Set a strong unique owner password (12+ chars, mixed case + number + symbol) and **delete `SEED_ADMIN_PASSWORD` from `.env`**.
- [ ] **MikroTik `billing-api` Password**: Unique strong password restricted to `10.10.0.1/32` over `api-ssl` (`8729`).

### Production `.env` Checklist
- [ ] `NODE_ENV=production`
- [ ] `HOST=127.0.0.1`, `PORT=3000`, `TRUST_PROXY=1`
- [ ] `CORS_ORIGIN=https://wifi.yourdomain.co.ke` (never `*`, never `localhost`)
- [ ] `ADMIN_COOKIE_SECURE=true` (enforced automatically when `NODE_ENV=production`)
- [ ] `MPESA_ENV=production`
- [ ] `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_PASSKEY` (live Daraja app credentials)
- [ ] `MPESA_SHORTCODE` (your approved PayBill or Till Store Number — NOT `174379`), `MPESA_TRANSACTION_TYPE` (`CustomerPayBillOnline` or `CustomerBuyGoodsOnline`), `MPESA_PARTY_B` (Till Number if different from Store Number)
- [ ] `MPESA_CALLBACK_BASE_URL=https://wifi.yourdomain.co.ke` (HTTPS, no trailing slash, no ngrok)
- [ ] `ROUTER_DRIVER=mikrotik`, `MIKROTIK_HOST=10.10.0.2`, `MIKROTIK_PORT=8729`, `MIKROTIK_TLS=true`
- [ ] `SMS_PROVIDER=africastalking`, `AFRICASTALKING_USERNAME`, `AFRICASTALKING_API_KEY`, `AFRICASTALKING_SANDBOX=false`, `SMS_SENDER_ID`
- [ ] `PORTAL_BRAND_NAME`, `PORTAL_SUPPORT_PHONE`, `PORTAL_ACCENT_COLOR` set to your real business details
- [ ] Run `npm run prod:check` -> **0 blockers**
- [ ] Run `npm run mpesa:check -- --probe-callback` -> **Live Daraja OAuth `OK` + HTTPS callback probe `OK`**

---

## 7. Daraja Go-Live & Daily Revenue Reconciliation Checklist

### Step A — Safaricom Daraja Production Approval
1. Complete **Go-Live** on [developer.safaricom.co.ke](https://developer.safaricom.co.ke/) by linking your registered PayBill or BuyGoods Till organization, uploading verification documents, and having the **M-Pesa Organization Administrator** approve the API user & Live App.
2. Copy the **Production** Consumer Key, Consumer Secret, and **Production Lipa na M-Pesa Online Passkey** (emailed by Safaricom after Go-Live approval — different from the sandbox passkey!) into `.env`.
3. Restart PM2 (`pm2 restart wifi-billing --update-env`) and verify with `npm run mpesa:check -- --probe-callback`.

### Step B — First Low-Value Live Payment Verification
1. Temporarily create or confirm a low-value package (e.g. `KES 1` or `KES 5` test pass, or your lowest standard live pass) in `/admin/packages`.
2. Connect a real smartphone to your live MikroTik hotspot WiFi (ensuring `/portal` opens via MikroTik walled garden with `?mac=...&ip=...`).
3. Complete ONE real M-Pesa STK Push payment from a real Safaricom line and verify every link in the chain:
   - [ ] Real STK PIN prompt arrives within 5 seconds showing your official PayBill / Till name.
   - [ ] Within seconds of entering PIN, Safaricom delivers callback to `https://wifi.yourdomain.co.ke/api/mpesa/callback/<REDACTED>` (check `/admin/transactions` -> Inspect -> raw callback archived).
   - [ ] `Transaction` status is `PAID` with the real M-Pesa receipt number matching the customer's SMS.
   - [ ] `Session` status is `ACTIVE`, device is listed in `/ip/hotspot/active/print` on MikroTik, and real internet browsing works.
   - [ ] Customer receives the M-Pesa payment receipt SMS (check `/admin/notifications` delivery log).
   - [ ] Deactivate any temporary KES 1 test package immediately after verification.

### Step C — Daily Revenue Reconciliation (System vs. M-Pesa Statement)
Run this 5-minute check at the close of every business day (e.g. 22:00 EAT or next morning 08:00 EAT):

1. **Export System Revenue**: Open `/admin/reports` (or `/admin/transactions` filtered to `status=PAID` for the target EAT business day) and click **Export CSV**. Note **Paid Transaction Count** and **Total Revenue (KES)**.
2. **Download M-Pesa Statement**: Log in to the **Safaricom M-Pesa Organization Portal** (PayBill / Till statement for the exact same date range) and filter to incoming Lipa na M-Pesa Online (`C2B / STK`) credits.
3. **Compare Totals & Counts**:
   - System `PAID` count == M-Pesa statement incoming STK count
   - System `PAID` gross KES == M-Pesa statement gross KES
4. **Resolve Any Discrepancies**:
   - **Receipt in M-Pesa statement, `PENDING` in system**: Open `/admin/needs-attention` or `/admin/transactions` -> click **Reconcile** (queries Daraja STK Status API to settle and provision automatically).
   - **Receipt in M-Pesa statement, `PAID` in system, no `ACTIVE` session**: Open `/admin/needs-attention` -> click **Connect Now** (idempotent re-provisioning + audit note).
   - **Amount mismatch or failed callback**: Inspect raw payloads in `/admin/transactions` -> **Inspect** and check `/var/log/wifi-billing/error.log`.
5. **Archive Reconciliation**: Save both CSVs (system report + M-Pesa statement) in your accounting folder with any exception notes.
