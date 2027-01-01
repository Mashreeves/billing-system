#!/usr/bin/env bash
# =============================================================================
# WiFi Billing System - Nightly PostgreSQL Backup Script (Linux / Ubuntu VPS)
# =============================================================================
# Cron example (run nightly at 02:30 EAT):
#   30 2 * * * /opt/wifi-billing/scripts/backup-db.sh >> /var/log/wifi-billing/backup.log 2>&1
#
# Creates a compressed custom-format dump (.dump), verifies integrity with
# pg_restore --list, saves a SHA-256 checksum, and prunes backups older than
# RETENTION_DAYS (default: 14). Never prints secrets or passes credentials on CLI.
# =============================================================================
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUTPUT_DIR="${BACKUP_DIR:-${PROJECT_ROOT}/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

PGPASS_FILE=""
cleanup() {
  if [[ -n "${PGPASS_FILE}" && -f "${PGPASS_FILE}" ]]; then
    rm -f "${PGPASS_FILE}"
  fi
  unset PGPASSWORD PGPASSFILE DATABASE_URL
}
trap cleanup EXIT

urldecode() {
  local data="${1//+/ }"
  printf '%b' "${data//%/\\x}"
}

escape_pgpass() {
  local val="$1"
  val="${val//\\/\\\\}"
  val="${val//:/\\:}"
  printf '%s' "${val}"
}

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

# Parse DATABASE_URL in-process so credentials are NEVER passed on pg_dump's command line
# (which would otherwise expose the password in `ps aux` / `/proc/<pid>/cmdline`).
rest="${DATABASE_URL#*://}"
if [[ "${rest}" == "${DATABASE_URL}" ]]; then
  echo "[backup-db] ERROR: Invalid DATABASE_URL scheme." >&2
  exit 1
fi

userinfo="${rest%%@*}"
host_and_path="${rest#*@}"
if [[ "${userinfo}" == "${rest}" ]]; then
  echo "[backup-db] ERROR: DATABASE_URL is missing user/host separator." >&2
  exit 1
fi

raw_user="${userinfo%%:*}"
raw_pass=""
if [[ "${userinfo}" == *:* ]]; then
  raw_pass="${userinfo#*:}"
fi

host_port="${host_and_path%%/*}"
path_and_query="${host_and_path#*/}"
raw_db="${path_and_query%%\?*}"
query_str=""
if [[ "${path_and_query}" == *\?* ]]; then
  query_str="${path_and_query#*\?}"
fi

db_host="${host_port%%:*}"
db_port="5432"
if [[ "${host_port}" == *:* ]]; then
  db_port="${host_port#*:}"
fi

db_user="$(urldecode "${raw_user}")"
db_pass="$(urldecode "${raw_pass}")"
db_name="$(urldecode "${raw_db}")"

if [[ -z "${db_host}" || -z "${db_user}" || -z "${db_name}" ]]; then
  echo "[backup-db] ERROR: Could not parse host, user, or database name from DATABASE_URL." >&2
  exit 1
fi

# Preserve optional sslmode query parameter when present
if [[ "${query_str}" =~ (^|&)sslmode=([^&]+) ]]; then
  export PGSSLMODE="${BASH_REMATCH[2]}"
fi

PGPASS_FILE="$(mktemp "${TMPDIR:-/tmp}/wifi_billing_pgpass.XXXXXX")"
chmod 600 "${PGPASS_FILE}"
printf '%s:%s:%s:%s:%s\n' \
  "$(escape_pgpass "${db_host}")" \
  "$(escape_pgpass "${db_port}")" \
  "$(escape_pgpass "${db_name}")" \
  "$(escape_pgpass "${db_user}")" \
  "$(escape_pgpass "${db_pass}")" > "${PGPASS_FILE}"
unset raw_pass db_pass userinfo rest

export PGHOST="${db_host}"
export PGPORT="${db_port}"
export PGUSER="${db_user}"
export PGDATABASE="${db_name}"
export PGPASSFILE="${PGPASS_FILE}"

mkdir -p "${OUTPUT_DIR}"
chmod 700 "${OUTPUT_DIR}"

TIMESTAMP="$(date -u +%Y%m%d_%H%M%S)"
DUMP_FILE="${OUTPUT_DIR}/wifi_billing_${TIMESTAMP}.dump"
SHA_FILE="${DUMP_FILE}.sha256"

echo "[backup-db] Starting PostgreSQL dump of '${PGDATABASE}' on ${PGHOST}:${PGPORT} -> ${DUMP_FILE}"
pg_dump -F c -Z 6 --no-owner --no-privileges -f "${DUMP_FILE}"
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
