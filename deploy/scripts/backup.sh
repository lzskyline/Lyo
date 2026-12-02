#!/usr/bin/env bash
set -euo pipefail

server_bin="${LYO_SERVER_BIN:-lyo-sync-server}"
data_dir="${LYO_SERVER_DATA_DIR:-./data}"
repository="${RESTIC_REPOSITORY:?RESTIC_REPOSITORY is required}"
restic_password="${RESTIC_PASSWORD:?RESTIC_PASSWORD is required}"
mirror_remote="${LYO_RCLONE_MIRROR_REMOTE:?LYO_RCLONE_MIRROR_REMOTE is required}"
backup_dir="${LYO_RCLONE_BACKUP_DIR:-.lyo-backups}"
report_path="${LYO_BACKUP_REPORT_PATH:-${data_dir}/backup-report.json}"
started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
stage_dir="$(mktemp -d "${TMPDIR:-/tmp}/lyo-backup-stage.XXXXXX")"
snapshot_path="${stage_dir}/server.db"
snapshot_id=""
error_message=""
status="failed"

json_escape() {
  python3 -c 'import json,sys; print(json.dumps(sys.stdin.read().strip()))'
}

write_report() {
  local finished_at
  finished_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  mkdir -p "$(dirname "$report_path")"
  printf '{"status":%s,"started_at":%s,"finished_at":%s,"snapshot_id":%s,"error":%s}\n' \
    "$(printf '%s' "$status" | json_escape)" \
    "$(printf '%s' "$started_at" | json_escape)" \
    "$(printf '%s' "$finished_at" | json_escape)" \
    "$(printf '%s' "$snapshot_id" | json_escape)" \
    "$(printf '%s' "$error_message" | json_escape)" > "$report_path"
}

send_heartbeat() {
  if [[ -z "${LYO_HEARTBEAT_WEBHOOK_URL:-}" ]]; then
    return 0
  fi
  curl --fail --silent --show-error --max-time 15 \
    -H 'Content-Type: application/json' \
    --data "$(printf '{\"status\":\"%s\",\"finished_at\":\"%s\"}' "$status" "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" \
    "$LYO_HEARTBEAT_WEBHOOK_URL" >/dev/null
}

finish() {
  local exit_code=$?
  if (( exit_code != 0 )); then
    status="failed"
    if [[ -z "$error_message" ]]; then
      error_message="backup command failed"
    fi
  fi
  write_report || true
  send_heartbeat || true
  rm -rf "$stage_dir"
  exit "$exit_code"
}
trap finish EXIT

"$server_bin" --data-dir "$data_dir" snapshot --output "$snapshot_path"
snapshot_id="server.db"
mkdir -p "$data_dir/blobs"
cp -R "$data_dir/blobs" "$stage_dir/blobs"
RESTIC_PASSWORD="$restic_password" restic -r "$repository" backup "$stage_dir/server.db" "$stage_dir/blobs"
RESTIC_PASSWORD="$restic_password" restic -r "$repository" forget --prune \
  --keep-hourly 48 --keep-daily 30 --keep-weekly 12 --keep-monthly 24
"$server_bin" --data-dir "$data_dir" backup-mirror --output "$data_dir/mirror"
rclone sync --backup-dir "$backup_dir" "$data_dir/mirror" "$mirror_remote"
status="ok"
