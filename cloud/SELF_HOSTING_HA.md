# Self-Hosting the Vein HA Stack

Everything that powers **Vein Cloud (`vein.run`)** — the control plane, Cloudflare Edge + Durable Object journal, Fly.io NVMe cell pool, Console UI, and AWS Ohio warm-standby Terraform — is open and self-hostable from this directory (`cloud/`).

See the full guide (including the **2-Node Litestream HA** tier, step-by-step **Multi-Cloud HA** setup, quorum invariants, and the copy-pasteable **Agent-Runnable Prompt Template**) in:

- [docs-site/content/docs/self-hosting/ha-multi-cloud.mdx](../docs-site/content/docs/self-hosting/ha-multi-cloud.mdx)

## Quick Architecture Summary

| Component | Path | Role |
|---|---|---|
| Edge Gateway & Journal | `cloud/edge-gateway/` | Cloudflare Worker + SQLite Durable Object journal (0-event-loss buffer, `connect()` WebSockets, Realtime SSE/WS, remote CLI/MCP & `vein pull` proxy) |
| Control Plane | `cloud/control-plane/` | Bun HTTP authority backed by PlanetScale Postgres catalog + 3 independent multi-region lease voters (4-distinct-hostnames invariant) |
| Cell Pool Host Agent | `cloud/host-agent/` | Per-tenant Blood `vein` engine + Litestream 0.5.x continuous LTX replication, isolated with `netns` + `nftables` + `setpriv` |
| Console UI | `cloud/console/` | Static SPA (`app.<domain>`) with Run Inspector, Step Waterfall, Queue Diagnostics, Pause/Rewind/Replay, and browser-side payload decryption |
| AWS Standby & Vault | `cloud/infra/aws.tf` | Cross-account immutable S3 vault + Ohio ARM64 warm standby (`direct.<domain>`) |

## Zero Lock-In (`vein pull`)

Move any tenant cleanly between Vein Cloud and a self-hosted Vein engine at any time:

```bash
VEIN_CLOUD_URL="https://api.vein.run" \
VEIN_CLOUD_TOKEN="<owner-token>" \
VEIN_TENANT_ID="<tenant-uuid>" \
  vein pull ./vein.db

# Inspect offline without dispatching pending work
vein runs --snapshot ./vein.db
```
