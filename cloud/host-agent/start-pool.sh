#!/usr/bin/env bash
set -euo pipefail

# Initialize point-to-point network namespaces for configured slots (idempotent)
SLOTS="${SLOTS:-8}"
for i in $(seq 1 "$SLOTS"); do
  if ! ip netns list | grep -qw "vein-cloud-$i"; then
    /app/host-agent/slot.sh "$i"
  fi
done

# Start egress proxy, Caddy, and host-agent
bun /app/host-agent/egress.ts &
caddy run --config /app/host-agent/Caddyfile &
exec bun /app/host-agent/agent.ts
