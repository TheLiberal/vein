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

# Boot with --start-fenced so a DR drill NEVER dispatches production webhooks or crons!
DRILL_ARGS=(--port "$DRILL_PORT" --db "$TARGET_DB" --sync-mode full --start-fenced)
if [ -n "${VEIN_CELL_EPOCH:-}" ]; then
  DRILL_ARGS+=(--cell-epoch "$VEIN_CELL_EPOCH")
elif command -v sqlite3 >/dev/null 2>&1; then
  DRILL_EP="$(sqlite3 "$TARGET_DB" "SELECT MAX(fenced_epoch + 1, observed_epoch) FROM cell_fence WHERE id = 1;" 2>/dev/null || true)"
  if [ -n "$DRILL_EP" ] && [ "$DRILL_EP" -gt 0 ] 2>/dev/null; then
    DRILL_ARGS+=(--cell-epoch "$DRILL_EP")
  fi
fi

echo "[drill] Booting fenced Vein engine against restored database on :$DRILL_PORT"
env -u VEIN_LEASE_URL -u VEIN_EXIT_ON_FENCE -u VEIN_APP_URL "$VEIN_BIN" "${DRILL_ARGS[@]}" &
VPID=$!
trap 'kill $VPID 2>/dev/null || true; rm -rf "$RESTORE_DIR"' EXIT

sleep 1
echo "[drill] Verifying /healthz on restored instance:"
HEALTHZ_BODY="$(curl -fsS "http://127.0.0.1:${DRILL_PORT}/healthz")"
echo "$HEALTHZ_BODY"
case "$HEALTHZ_BODY" in
  *'"fenced":true'*) ;;
  *)
    echo "[drill] ERROR: expected fenced=true in /healthz response!" >&2
    exit 1
    ;;
esac
echo "[drill] Restore drill PASSED."
