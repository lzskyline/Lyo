# Lyo sync server deployment

This compose stack contains the Rust sync binary and Caddy TLS reverse proxy. It has no web administration or login page. Account and device operations run from the CLI against the mounted data volume.

## First account

Set the public DNS name and start the stack.

```sh
export LYO_SYNC_DOMAIN=sync.example.com
docker compose -f deploy/docker-compose.yml up -d --build
```

Register the single account. The pairing code is printed once and is only stored as an Argon2id hash.

```sh
docker compose -f deploy/docker-compose.yml run --rm \
  lyo-sync-server account register --username alice
```

Use the printed code with the client `POST /v1/pair` request. A pairing code is one-time and expires after 15 minutes.

## Device operations

```sh
docker compose -f deploy/docker-compose.yml run --rm lyo-sync-server device add laptop

docker compose -f deploy/docker-compose.yml run --rm lyo-sync-server device list
docker compose -f deploy/docker-compose.yml run --rm lyo-sync-server device revoke DEVICE_ID
docker compose -f deploy/docker-compose.yml run --rm lyo-sync-server health
```

`device list` never prints bearer tokens, pairing codes, or password hashes. Revocation takes effect on the next HTTP or WebSocket authentication check.

## Updates manifest

Edit `deploy/updates-manifest.json` with a signed client release, then restart the server. Clients read it from `GET /updates/latest.json`.

## Backup mirror

The command below exports the local Lyo vault mirror through the `lyo-core` Markdown exporter.

```sh
docker compose -f deploy/docker-compose.yml run --rm \
  -v "$PWD/mirror:/mirror" lyo-sync-server \
  backup-mirror --output /mirror
```

## Restic backup and weekly recovery drill

The host scripts keep the SQLite snapshot and CAS blobs in one encrypted restic
repository, then mirror Markdown exports with rclone's `--backup-dir`. Credentials
are read from the environment and never written to the JSON report or heartbeat.

```sh
export LYO_SERVER_BIN=/usr/local/bin/lyo-sync-server
export LYO_SERVER_DATA_DIR=/var/lib/lyo
export RESTIC_REPOSITORY=rclone:koofr:/lyo/backup/restic
export RESTIC_PASSWORD='use-a-secret-manager'
export LYO_RCLONE_MIRROR_REMOTE=koofr:/lyo/backup/mirror
export LYO_RCLONE_BACKUP_DIR=koofr:/lyo/backup/mirror-history
deploy/scripts/backup.sh
deploy/scripts/weekly-drill.sh
```

Run `backup.sh` from cron or a systemd timer after the sync service is idle. Run
`weekly-drill.sh` once per week and inspect the generated report path.
