#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
root="$(cd ../.. && pwd)"
export NEXT_TELEMETRY_DISABLED=1
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R apps/. package.json bun.lock "$work/"
(cd "$root/sdk" && bun pm pack --filename "$work/sdk.tgz" >/dev/null)
cd "$work"
bun install --frozen-lockfile
mkdir -p node_modules/@vein-dev/sdk
tar -xzf sdk.tgz --strip-components=1 -C node_modules/@vein-dev/sdk
if [[ $# == 0 || " $* " == *" next "* ]]; then
  node node_modules/next/dist/bin/next build --webpack
fi
bun "$root/tests/canaries/run.ts" "$@"
