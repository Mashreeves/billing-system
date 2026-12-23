#!/usr/bin/env bash
# =============================================================================
# WiFi Billing System - Nightly PostgreSQL Backup Script (Linux / Ubuntu VPS)
# =============================================================================
# Cron example (run nightly at 02:30 EAT):
#   30 2 * * * /opt/wifi-billing/scripts/backup-db.sh >> /var/log/wifi-billing-backup.log 2>&1
#
# Creates a compressed custom-format dump (.dump), verifies integrity with
# pg_restore --list, saves a SHA-256 checksum, and prunes backups older than
# RETENTION_DAYS (default: 14). Never prints secrets.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUTPUT_DIR="${BACKUP_DIR:-${PROJECT_ROOT}/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

if [[ -f "${PROJECT_ROOT}/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${PROJECT_ROOT}/.env"
  set +a
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "[backup-db] ERROR: DATABASE_URL is not set." >&2
  exit 1
fi

mkdir -p "${OUTPUT_DIR}"
chmod 700 "${OUTPUT_DIR}"

TIMESTAMP="$(date -u +%Y%m%d_%H%M%S)"
DUMP_FILE="${OUTPUT_DIR}/wifi_billing_${TIMESTAMP}.dump"
SHA_FILE="${DUMP_FILE}.sha256"

echo "[backup-db] Starting PostgreSQL dump -> ${DUMP_FILE}"
pg_dump "${DATABASE_URL}" -F c -Z 6 --no-owner --no-privileges -f "${DUMP_FILE}"
chmod 600 "${DUMP_FILE}"

# Verify archive table-of-contents before marking backup valid
pg_restore --list "${DUMP_FILE}" > /dev/null

sha256sum "${DUMP_FILE}" > "${SHA_FILE}"
chmod 600 "${SHA_FILE}"

SIZE_HUMAN="$(du -h "${DUMP_FILE}" | cut -f1)"
echo "[backup-db] Backup verified: ${DUMP_FILE} (${SIZE_HUMAN})"

if [[ "${RETENTION_DAYS}" -gt 0 ]]; then
  find "${OUTPUT_DIR}" -type f -name "wifi_billing_*.dump*" -mtime "+${RETENTION_DAYS}" -delete
fi
