#!/usr/bin/env sh
# Vein container entrypoint:
# - If VEIN_BACKUP_S3_URL is set (e.g. s3://my-bucket/vein.db), automatically restores
#   from object storage on cold boot and continuously replicates SQLite WAL via Litestream.
# - If VEIN_BACKUP_S3_URL_2 is also set, replicates simultaneously to a second independent
#   cloud (e.g. Cloudflare R2 + AWS S3) and falls back to replica #2 on cold-boot restore.
# - Otherwise runs /usr/local/bin/vein directly with zero sidecar overhead.
set -eu

DB_PATH="${VEIN_DB:-/data/vein.db}"

if [ -n "${VEIN_BACKUP_S3_URL:-}" ]; then
  CFG="/tmp/litestream.yml"
  cat > "$CFG" <<EOF
dbs:
  - path: ${DB_PATH}
    max-checkpoint-page-count: 0
    replicas:
      - name: primary
        url: ${VEIN_BACKUP_S3_URL}
        sync-interval: 1s
EOF

  if [ -n "${VEIN_BACKUP_S3_URL_2:-}" ]; then
    cat >> "$CFG" <<EOF
      - name: secondary
        url: ${VEIN_BACKUP_S3_URL_2}
        sync-interval: 1s
EOF
    if [ -n "${VEIN_BACKUP_S3_2_ACCESS_KEY_ID:-}" ]; then
      printf '        access-key-id: "%s"\n' "$VEIN_BACKUP_S3_2_ACCESS_KEY_ID" >> "$CFG"
    fi
    if [ -n "${VEIN_BACKUP_S3_2_SECRET_ACCESS_KEY:-}" ]; then
      printf '        secret-access-key: "%s"\n' "$VEIN_BACKUP_S3_2_SECRET_ACCESS_KEY" >> "$CFG"
    fi
    if [ -n "${VEIN_BACKUP_S3_2_REGION:-}" ]; then
      printf '        region: "%s"\n' "$VEIN_BACKUP_S3_2_REGION" >> "$CFG"
    fi
    echo "vein: Litestream dual-replica enabled -> primary=${VEIN_BACKUP_S3_URL}, secondary=${VEIN_BACKUP_S3_URL_2}" >&2
    if ! litestream restore -replica primary -if-db-not-exists -if-replica-exists -config "$CFG" "$DB_PATH"; then
      echo "vein: primary replica restore failed, falling back to secondary replica..." >&2
    fi
    if [ ! -f "$DB_PATH" ]; then
      litestream restore -replica secondary -if-db-not-exists -if-replica-exists -config "$CFG" "$DB_PATH"
    fi
  else
    echo "vein: Litestream enabled -> ${VEIN_BACKUP_S3_URL}" >&2
    litestream restore -if-db-not-exists -if-replica-exists -config "$CFG" "$DB_PATH"
  fi

  export VEIN_LITESTREAM=1
  exec litestream replicate -config "$CFG" -exec "/usr/local/bin/vein $*"
fi

exec /usr/local/bin/vein "$@"
