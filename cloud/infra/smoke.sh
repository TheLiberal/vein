#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ -z "${VEIN_DR_ENGINE:-}" ]; then
  build=$(mktemp -d)
  trap 'rm -rf "$build"' EXIT
  VEIN_DR_ENGINE="$build/vein"
  (cd ../engine && blood pkg update && blood build vein.main -o "$VEIN_DR_ENGINE" --release)
fi
export VEIN_DR_ENGINE
case "$VEIN_DR_ENGINE" in /*) ;; *) echo "VEIN_DR_ENGINE must be absolute" >&2; exit 1 ;; esac
test -x "$VEIN_DR_ENGINE" || { echo "Build bin/vein or set VEIN_DR_ENGINE" >&2; exit 1; }
test "$(litestream version)" = "0.5.21"
bun run check
bun test
bun run test:edge
(cd console && bun install --frozen-lockfile && bun run build && bunx cf deploy dist --dry-run)
(cd edge-gateway && bunx cf deploy --dry-run)
caddy validate --config host-agent/Caddyfile
cd infra
tofu init -backend=false -lockfile=readonly
tofu fmt -check
tofu validate
