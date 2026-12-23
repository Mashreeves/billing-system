#!/usr/bin/env bash
# =============================================================================
# WiFi Billing System - Health & Disk Alert Script (Ubuntu VPS Cron)
# =============================================================================
# Cron example (every 2 minutes):
#   */2 * * * * HEALTH_URL=https://wifi.yourdomain.co.ke/health ALERT_WEBHOOK_URL=https://hooks.example.com/... /opt/wifi-billing/deploy/healthcheck-alert.sh
# =============================================================================
set -euo pipefail

HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/health}"
DISK_THRESHOLD_PCT="${DISK_THRESHOLD_PCT:-85}"
ALERT_WEBHOOK_URL="${ALERT_WEBHOOK_URL:-}"
HOST_LABEL="$(hostname -f 2>/dev/null || hostname)"

send_alert() {
  local message="$1"
  echo "[healthcheck-alert] ALERT: ${message}" >&2
  if [[ -n "${ALERT_WEBHOOK_URL}" ]]; then
    # Compatible with Slack/Discord/generic JSON webhooks (uses 'text' key)
    curl -fsS -m 10 -X POST -H "Content-Type: application/json" \
      -d "{\"text\":\"[WiFi Billing][${HOST_LABEL}] ${message}\"}" \
      "${ALERT_WEBHOOK_URL}" > /dev/null || true
  fi
}

HTTP_CODE="$(curl -sS -m 10 -o /tmp/wifi_health.json -w "%{http_code}" "${HEALTH_URL}" || echo "000")"
if [[ "${HTTP_CODE}" != "200" ]]; then
  send_alert "Health check failed (HTTP ${HTTP_CODE}) on ${HEALTH_URL}"
  exit 1
fi

if ! grep -q '"status":"ok"' /tmp/wifi_health.json; then
  send_alert "Health check returned degraded status on ${HEALTH_URL}"
  exit 1
fi

DISK_USED_PCT="$(df -P / | awk 'NR==2 {gsub("%",""); print $5}')"
if [[ "${DISK_USED_PCT}" -ge "${DISK_THRESHOLD_PCT}" ]]; then
  send_alert "Root disk usage high: ${DISK_USED_PCT}% (threshold ${DISK_THRESHOLD_PCT}%)"
  exit 1
fi
