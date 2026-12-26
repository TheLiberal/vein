# Vein Hosting & Resource Architecture Guide

> **TL;DR:** Because Vein is a single ~7 MB zero-GC Blood binary with embedded WAL SQLite (`bsqlite`), you do **not** need PostgreSQL, Redis, ClickHouse, or Kubernetes. A single **€3.79/mo ($4.20) Hetzner CAX11 ARM64 VPS** (2 vCPU, 4 GB RAM, 40 GB NVMe) comfortably runs **10,000+ durable steps/sec** and **millions of jobs per day**.

---

## 1. Why Traditional Durable Execution Is Expensive

| Platform | Required Infrastructure | Baseline RAM | Typical Monthly Cost (10M steps/mo) |
|---|---|---|---|
| **Inngest Cloud** | Managed (step-based billing) | N/A | **$150–$600+/mo** (per-step cliff at $99+) |
| **Inngest Self-Hosted** | Go server + Postgres + Redis | 4–8 GB | **$80–$180/mo** (managed DB + Redis + compute) |
| **Trigger.dev Self-Hosted** | Control plane + Postgres + Redis + ClickHouse + workers | 8–16 GB | **$120–$300/mo** |
| **Temporal Self-Hosted** | Frontend + History + Matching + Postgres/Cassandra | 8–32 GB | **$200–$800/mo** + SRE ops |
| **BullMQ** | Managed Redis (`noeviction`) + worker fleet + dashboard | 2–4 GB | **$50–$150/mo** (no multi-step durability) |
| **Vein (Blood + WAL SQLite)** | **1 single 7 MB native binary + local NVMe** | **~24 MB** | **$4–$6/mo** (unlimited steps!) |

---

## 2. Optimal Resource Profile for Vein

Vein's architecture is deliberately designed around **local NVMe IOPS** and **zero-GC memory efficiency**:

1. **Disk (Most Important):** Local **NVMe SSD** (not network-attached EBS/NFS) so SQLite WAL commits complete in `< 0.1ms` with zero network hops.
2. **CPU:** 2–4 vCPU (ARM64 Ampere/Graviton gives the best price/performance ratio; Blood compiles natively to `aarch64` and `x86_64`).
3. **RAM:** 2–4 GB is more than enough. Vein itself uses **~20–40 MB RSS**; the remaining RAM acts as Linux OS page cache, keeping hot SQLite WAL pages in RAM for sub-millisecond reads.
4. **Backups:** Stream WAL snapshots to **Cloudflare R2** ($0 egress, 10 GB free tier) or S3 via Litestream or a 5-minute cron `sqlite3 .backup` for point-in-time disaster recovery at ~$0.15/mo.

---

## Building the container

The GHCR image is unreleased. On Ubuntu 24.04 with Blood 0.0.21, use the same CPU architecture as the deployment target. From the repository root run

```bash
mkdir -p bin
(cd engine && blood pkg update && blood check && blood build vein.main -o ../bin/vein --release)
export VEIN_IMAGE=vein:local
docker build -f deploy/Dockerfile --build-arg BIN_PATH=bin/vein -t "$VEIN_IMAGE" .
docker run --rm --entrypoint litestream "$VEIN_IMAGE" version
```

Local Compose reads `VEIN_IMAGE`. For remote deployments, publish the image to a registry your host can access and replace the image reference in your template. Pass the built binary to `sudo sh deploy/vps-setup.sh vein.yourdomain.com ./bin/vein`. For Litestream, use the source-built engine above because GitHub v0.4.2 ignores `VEIN_LITESTREAM`.

## 3. Recommended Hosting Providers (Ranked by Value)

### Tier 1: Best Overall Value — **Hetzner Cloud (CAX11 / CPX11)**
- **Spec:** 2 vCPU ARM64, 4 GB RAM, 40 GB local NVMe, 20 TB egress
- **Cost:** **€3.79/mo (~$4.20/mo)**
- **Throughput:** ~10,000 steps/sec, 50M+ steps/month
- **Setup:** Use `deploy/vps-setup.sh` for systemd and Caddy. For manual installs, put the engine in `/usr/local/bin/vein`, create a `vein` user and group with write access to `/var/lib/vein`, and install `deploy/systemd/vein.service`. Before starting it, create a root-owned `/etc/vein.env` (mode `0600`) with separate random values for `VEIN_SIGNING_KEY`, `VEIN_EVENT_KEY` and `VEIN_ADMIN_TOKEN`, one assignment per line.
- **Best for:** Startups, SaaS apps (like Acquisity), indie hackers, high-volume multi-step AI/outreach pipelines.

### Tier 2: Best One-Command Global Edge — **Fly.io**
- **Spec:** `shared-cpu-2x` (512 MB–1 GB RAM) + 10 GB NVMe Volume
- **Cost:** **~$5.50–$7.50/mo**
- **Setup:** `fly deploy` using our included `deploy/fly.toml`.
- **Best for:** Teams deploying Next.js/Vercel apps who want a managed HTTPS endpoint in the same region (`iad` / `fra` / `sjc`) in 60 seconds.

### Tier 3: Best Docker PaaS — **Railway / Coolify / Render**
- **Spec:** 1 vCPU, 512 MB RAM + Persistent Volume
- **Cost:** **~$5–$8/mo**
- **Setup:** [Build and publish a Linux image](../docs-site/content/docs/self-hosting/deploy.mdx#build-the-container-image) for the target architecture; mount `/data` and set `VEIN_DB=/data/vein.db` along with strong secrets for `VEIN_SIGNING_KEY`, `VEIN_EVENT_KEY`, and `VEIN_ADMIN_TOKEN`. In production the source build warns about missing credentials and rejects requests that require them.

### Tier 4: Zero Ops — **Vein Cloud (Planned)**
*(Not yet open; launches first as an isolated async-DR design-partner tier. See [CLOUD_ARCHITECTURE.md](CLOUD_ARCHITECTURE.md) for full architecture, launch prerequisites, and unit economics.)*
- **Free / Sandbox:** Pooled NVMe host (1 process + 1 SQLite DB + 1 unique `signing_key`, capped quotas) — **$0/mo**
- **Pro (Async-DR):** Pooled Fly `perf-2x/4x` + warm AWS `c8gd` standby pool, 5–10s R2 LTX + 60s S3 WORM vault — **$29/mo**
- **Dedicated Cell (Async-DR):** Single-tenant dedicated NVMe VM + isolated async-DR failover — **$149+/mo**
- **Enterprise HA (3-Domain Quorum):** 3-domain synchronous/consensus HA across independent providers — **$299+/mo**

---

## 4. Production Hardening Checklist

1. **Set a strong signing key:** `--signing-key signkey-prod-<64-hex>` and match `INNGEST_SIGNING_KEY` in your app.
2. **Terminate TLS in front of Vein:** Use Caddy (included `deploy/Caddyfile`) or Fly.io / Cloudflare proxy.
3. **Mount a persistent local NVMe volume** at `/var/lib/vein` for `vein.db` + `vein.db-wal`.
4. **Enable WAL backups to Cloudflare R2** every 5 minutes (or continuous via Litestream).
5. **Monitor `/health`:** Returns live JSON counters for `apps`, `functions`, `events`, `runs.{queued,running,completed,failed}`.
