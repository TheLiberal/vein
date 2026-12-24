#!/usr/bin/env sh
# Vein container entrypoint:
# - If VEIN_BACKUP_S3_URL is set (e.g. s3://my-bucket/vein.db), automatically restores
#   from object storage on cold boot and continuously replicates SQLite WAL via Litestream.
# - Otherwise runs /usr/local/bin/vein directly with zero sidecar overhead.
set -eu

DB_PATH="${VEIN_DB:-/data/vein.db}"

if [ -n "${VEIN_BACKUP_S3_URL:-}" ]; then
  CFG="/tmp/litestream.yml"
  cat > "$CFG" <<EOF
dbs:
  - path: ${DB_PATH}
    replicas:
      - url: ${VEIN_BACKUP_S3_URL}
        sync-interval: 1s
EOF
  echo "vein: Litestream enabled -> ${VEIN_BACKUP_S3_URL}" >&2
  litestream restore -if-db-not-exists -if-replica-exists -config "$CFG" "$DB_PATH"
  exec litestream replicate -config "$CFG" -exec "/usr/local/bin/vein $*"
fi

exec /usr/local/bin/vein "$@"
