#!/usr/bin/env bash
set -euo pipefail

server_bin="${LYO_SERVER_BIN:-lyo-sync-server}"
data_dir="${LYO_SERVER_DATA_DIR:-./data}"
repository="${RESTIC_REPOSITORY:?RESTIC_REPOSITORY is required}"
restic_password="${RESTIC_PASSWORD:?RESTIC_PASSWORD is required}"
restore_dir="$(mktemp -d "${TMPDIR:-/tmp}/lyo-weekly-drill.XXXXXX")"
status="failed"
report_path="${LYO_BACKUP_REPORT_PATH:-${data_dir}/weekly-drill-report.json}"

finish() {
  local code=$?
  mkdir -p "$(dirname "$report_path")"
  printf '{"status":"%s","finished_at":"%s"}\n' "$status" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$report_path"
  if [[ -n "${LYO_HEARTBEAT_WEBHOOK_URL:-}" ]]; then
    curl --fail --silent --show-error --max-time 15 -H 'Content-Type: application/json' \
      --data "{\"status\":\"$status\",\"finished_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" \
      "$LYO_HEARTBEAT_WEBHOOK_URL" >/dev/null || true
  fi
  rm -rf "$restore_dir"
  exit "$code"
}
trap finish EXIT

RESTIC_PASSWORD="$restic_password" restic -r "$repository" check
RESTIC_PASSWORD="$restic_password" restic -r "$repository" restore latest --target "$restore_dir"
restored_db="$(find "$restore_dir" -type f \( -name 'server.db' -o -name 'lyo-server.db' \) -print -quit)"
if [[ -z "$restored_db" ]]; then
  echo "restored database not found" >&2
  exit 1
fi
sqlite3 "$restored_db" 'PRAGMA integrity_check;' | grep -Fxq ok
restored_data_dir="$(dirname "$restored_db")"
if [[ ! -d "$restored_data_dir/blobs" ]]; then
  echo "restored blobs directory not found beside server.db" >&2
  exit 1
fi
"$server_bin" --data-dir "$restored_data_dir" health --verify-blobs >/dev/null
status="ok"
