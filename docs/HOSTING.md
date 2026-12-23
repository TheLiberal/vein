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

## 3. Recommended Hosting Providers (Ranked by Value)

### Tier 1: Best Overall Value — **Hetzner Cloud (CAX11 / CPX11)**
- **Spec:** 2 vCPU ARM64, 4 GB RAM, 40 GB local NVMe, 20 TB egress
- **Cost:** **€3.79/mo (~$4.20/mo)**
- **Throughput:** ~10,000 steps/sec, 50M+ steps/month
- **Setup:** Copy `bin/vein` + `deploy/systemd/vein.service` + Caddy for automatic TLS.
- **Best for:** Startups, SaaS apps (like Acquisity), indie hackers, high-volume multi-step AI/outreach pipelines.

### Tier 2: Best One-Command Global Edge — **Fly.io**
- **Spec:** `shared-cpu-2x` (512 MB–1 GB RAM) + 10 GB NVMe Volume
- **Cost:** **~$5.50–$7.50/mo**
- **Setup:** `fly deploy` using our included `deploy/fly.toml`.
- **Best for:** Teams deploying Next.js/Vercel apps who want a managed HTTPS endpoint in the same region (`iad` / `fra` / `sjc`) in 60 seconds.

### Tier 3: Best Docker PaaS — **Railway / Coolify / Render**
- **Spec:** 1 vCPU, 512 MB RAM + Persistent Volume
- **Cost:** **~$5–$8/mo**
- **Setup:** Point at `deploy/Dockerfile`, mount `/data`, set `VEIN_DB=/data/vein.db`.

### Tier 4: Zero Ops — **Vein Cloud (Managed)**
- **Free Tier:** 1M steps/mo, 100ms p99, built-in Inspector & MCP — **$0/mo**
- **Starter:** Dedicated NVMe Blood node, unlimited steps, 30-day traces — **$12/mo**
- **Scale:** Multi-region active-passive HA, R2 continuous PITR, SSO, SLA — **$49/mo**

---

## 4. Production Hardening Checklist

1. **Set a strong signing key:** `--signing-key signkey-prod-<64-hex>` and match `INNGEST_SIGNING_KEY` in your app.
2. **Terminate TLS in front of Vein:** Use Caddy (included `deploy/Caddyfile`) or Fly.io / Cloudflare proxy.
3. **Mount a persistent local NVMe volume** at `/var/lib/vein` for `vein.db` + `vein.db-wal`.
4. **Enable WAL backups to Cloudflare R2** every 5 minutes (or continuous via Litestream).
5. **Monitor `/health`:** Returns live JSON counters for `apps`, `functions`, `events`, `runs.{queued,running,completed,failed}`.
