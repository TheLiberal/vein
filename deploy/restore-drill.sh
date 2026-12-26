#!/usr/bin/env bash
# Existing R2 mode: restore-drill.sh [scratch-parent] [litestream.yml]
# Nightly mode: restore-drill.sh --soak DIR (from linux-soak.ts --drill-dir)
set -euo pipefail
umask 077
LS=${LITESTREAM_BIN:-litestream}
VEIN_BIN=${VEIN_BIN:-./bin/vein}
DRILL_PORT=${DRILL_PORT:-18899}
[[ "$("$LS" version)" == v0.3.13 ]] || { echo "Expected Litestream v0.3.13" >&2; exit 1; }

ledger=
if [[ ${1:-} == --soak ]]; then
  root=$(cd "${2:?missing soak directory}" && pwd)
  ledger="$root/acks.json"
  [[ -s "$ledger" ]] || { echo "Missing soak acknowledgements" >&2; exit 1; }
  config="$root/litestream.yml"
  source_db="$root/soak.db"
  parent=${TMPDIR:-/tmp}
  # Local S3Mock ignores signatures. Never send real AWS credentials to it.
  AWS_ACCESS_KEY_ID=$(openssl rand -hex 16)
  AWS_SECRET_ACCESS_KEY=$(openssl rand -hex 32)
  export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
  unset AWS_SESSION_TOKEN
else
  parent=${1:-/tmp/vein-restore-drill}
  config=${2:-deploy/litestream.yml}
  source_db=/var/lib/vein/vein.db
fi
mkdir -p "$parent"
scratch=$(mktemp -d "$parent/drill.XXXXXXXX")
db="$scratch/vein.db"
cleanup() {
  if [[ -n ${pid:-} ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
"$LS" restore -config "$config" -o "$db" "$source_db" >"$scratch/restore.log" 2>&1 ||
  { echo "Litestream restore failed" >&2; exit 1; }
[[ -s "$db" && $(sqlite3 "$db" 'PRAGMA integrity_check') == ok ]] ||
  { echo "Restored database failed integrity_check" >&2; exit 1; }

# Compare before startup so migrations or recovery cannot mask missing writes.
if [[ -n "$ledger" ]]; then
  python3 - "$db" "$ledger" <<'PY'
import json, pathlib, sqlite3, sys
db = sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri() + "?mode=ro", uri=True)
with open(sys.argv[2]) as f:
    manifest = json.load(f)
events = manifest["events"]
if not events or len(events) != manifest["count"]:
    sys.exit("Empty or incomplete acknowledgement ledger")
for event, run, status in db.execute("""
    SELECT e.id, r.id, r.status FROM events e JOIN runs r
    ON e.env = r.env AND e.id = r.event_id
"""):
    ack = events.pop(event, None)
    if not ack or (ack["run"], ack["status"]) != (run, status):
        sys.exit(f"Unexpected restored event/run or status for {event}")
if events:
    sys.exit(f"Missing {len(events)} acknowledged event/run pairs")
print(f'Restored all {manifest["count"]} acknowledged event/run pairs')
PY
fi

args=(--port "$DRILL_PORT" --db "$db" --sync-mode full --start-fenced)
epoch=${VEIN_CELL_EPOCH:-}
if [[ -z "$epoch" ]]; then
  epoch=$(sqlite3 "$db" 'SELECT MAX(fenced_epoch + 1, observed_epoch) FROM cell_fence WHERE id = 1;' || true)
fi
if [[ -n "$epoch" && "$epoch" -gt 0 ]]; then args+=(--cell-epoch "$epoch"); fi
url="http://127.0.0.1:$DRILL_PORT/healthz"
if curl -s --max-time 1 "$url" >/dev/null; then echo "Drill port in use" >&2; exit 1; fi
env -u VEIN_LEASE_URL -u VEIN_EXIT_ON_FENCE -u VEIN_APP_URL "$VEIN_BIN" "${args[@]}" &
pid=$!
for ((i=0; i<100; i++)); do
  kill -0 "$pid" || exit 1
  if body=$(curl -fs --max-time 1 "$url"); then
    [[ "$body" == *'"fenced":true'* ]] || { echo "Instance is not fenced" >&2; exit 1; }
    kill -0 "$pid"
    echo "Restore drill passed (integrity_check=ok, fenced=true)"
    exit 0
  fi
  sleep 0.1
done
echo "Fenced boot timed out" >&2
exit 1
