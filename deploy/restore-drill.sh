#!/usr/bin/env bash
# Automated Disaster Recovery Restore Drill for Vein + Litestream (Cloudflare R2)
set -euo pipefail

RESTORE_DIR="${1:-/tmp/vein-restore-drill}"
LITESTREAM_CFG="${2:-deploy/litestream.yml}"
VEIN_BIN="${VEIN_BIN:-./bin/vein}"
DRILL_PORT="${DRILL_PORT:-18899}"

rm -rf "$RESTORE_DIR"
mkdir -p "$RESTORE_DIR"
TARGET_DB="$RESTORE_DIR/vein.db"

echo "[drill] Restoring WAL snapshot from R2 using $LITESTREAM_CFG -> $TARGET_DB"
litestream restore -config "$LITESTREAM_CFG" -o "$TARGET_DB" /var/lib/vein/vein.db

echo "[drill] Booting Vein engine against restored database on :$DRILL_PORT"
"$VEIN_BIN" --port "$DRILL_PORT" --db "$TARGET_DB" --sync-mode full &
VPID=$!
trap 'kill $VPID 2>/dev/null || true; rm -rf "$RESTORE_DIR"' EXIT

sleep 1
echo "[drill] Verifying /health on restored instance:"
curl -fsS "http://127.0.0.1:${DRILL_PORT}/health"
echo ""
echo "[drill] Restore drill PASSED."
