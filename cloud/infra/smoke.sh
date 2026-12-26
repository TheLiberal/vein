#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
bun run check
bun test
bun run test:edge
for dir in edge-gateway console; do
 WRANGLER_SEND_METRICS=false bunx wrangler deploy --dry-run --config "$dir/wrangler.toml"
done
caddy validate --config host-agent/Caddyfile
cd infra
tofu init -backend=false -lockfile=readonly
tofu fmt -check
tofu validate
