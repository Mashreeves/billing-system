#!/usr/bin/env bash
# =============================================================================
# WiFi Billing System - Health & Disk Alert Script (Ubuntu VPS Cron)
# =============================================================================
# Cron example (every 2 minutes):
#   */2 * * * * HEALTH_URL=https://wifi.yourdomain.co.ke/health ALERT_WEBHOOK_URL=https://hooks.example.com/... /opt/wifi-billing/deploy/healthcheck-alert.sh
# =============================================================================
set -euo pipefail
umask 077

HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/health}"
DISK_THRESHOLD_PCT="${DISK_THRESHOLD_PCT:-85}"
ALERT_WEBHOOK_URL="${ALERT_WEBHOOK_URL:-}"
HOST_LABEL="$(hostname -f 2>/dev/null || hostname)"

HEALTH_TMP="$(mktemp "${TMPDIR:-/tmp}/wifi_health.XXXXXX")"
trap 'rm -f "${HEALTH_TMP}"' EXIT

json_escape() {
  local str="$1"
  str="${str//\\/\\\\}"
  str="${str//\"/\\\"}"
  str="${str//$'\n'/\\n}"
  str="${str//$'\r'/\\r}"
  str="${str//$'\t'/\\t}"
  printf '%s' "${str}"
}

send_alert() {
  local message="$1"
  local full_text="[WiFi Billing][${HOST_LABEL}] ${message}"
  echo "[healthcheck-alert] ALERT: ${message}" >&2
  if [[ -n "${ALERT_WEBHOOK_URL}" ]]; then
    local payload
    if command -v jq >/dev/null 2>&1; then
      payload="$(jq -n --arg text "${full_text}" '{text: $text}')"
    else
      payload="{\"text\":\"$(json_escape "${full_text}")\"}"
    fi
    # Compatible with Slack/Discord/generic JSON webhooks (uses 'text' key)
    curl -fsS -m 10 -X POST -H "Content-Type: application/json" \
      -d "${payload}" \
      "${ALERT_WEBHOOK_URL}" > /dev/null || true
  fi
}

HTTP_CODE="$(curl -sS -m 10 -o "${HEALTH_TMP}" -w "%{http_code}" "${HEALTH_URL}" || echo "000")"
if [[ "${HTTP_CODE}" != "200" ]]; then
  send_alert "Health check failed (HTTP ${HTTP_CODE}) on ${HEALTH_URL}"
  exit 1
fi

if ! grep -q '"status":"ok"' "${HEALTH_TMP}"; then
  send_alert "Health check returned degraded status on ${HEALTH_URL}"
  exit 1
fi

DISK_USED_PCT="$(df -P / | awk 'NR==2 {gsub("%",""); print $5}')"
if [[ "${DISK_USED_PCT}" -ge "${DISK_THRESHOLD_PCT}" ]]; then
  send_alert "Root disk usage high: ${DISK_USED_PCT}% (threshold ${DISK_THRESHOLD_PCT}%)"
  exit 1
fi
