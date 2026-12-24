# Vein Cloud — Hyperscale Multi-Tenant Architecture

How to run **Vein Cloud** for **thousands of customers**, each bursting **600 to 10,000+ concurrent function runs** and holding **millions of sleeping/waiting workflows**, without inheriting the operational complexity or cost of Postgres + Redis + Kafka clusters.

---

## Core Principle: Shared-Nothing Cellular Architecture (1 Tenant = 1 Isolated Vein Cell)

Traditional workflow clouds (Inngest, Temporal, Trigger.dev) funnel thousands of customers into giant shared Postgres + Redis + Kafka clusters. One noisy tenant causes lock contention, WAL bloat, and cross-tenant latency spikes — forcing massive over-provisioning and per-step billing.

**Vein Cloud flips the model using a Cellular (Shared-Nothing) Architecture:**

```
                 Internet (Customer SDKs & Webhooks)
                                 │
                                 ▼
              ┌─────────────────────────────────────┐
              │   Stateless Edge Router (Anycast)   │
              │  Cloudflare / Envoy / Fly Proxy     │
              │  - Terminates TLS                   │
              │  - Extracts tenant from Event Key   │
              │  - Routes to Tenant's Vein Cell     │
              └──────────────────┬──────────────────┘
                                 │
         ┌───────────────────────┼───────────────────────┐
         ▼                       ▼                       ▼
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│  Tenant Cell A  │     │  Tenant Cell B  │     │  Tenant Cell C  │
│  (Startup: 24MB)│     │ (Acquisity: 600 │     │ (Enterprise:    │
│                 │     │  burst, 26MB!)  │     │  10k burst)     │
│ • Vein binary   │     │ • Vein binary   │     │ • Sharded Vein  │
│ • 1x SQLite WAL │     │ • 4x kqueue/    │     │   cells (N=4..8)│
│ • R2 WAL stream │     │   epoll reactors│     │ • Dedicated NVMe│
└─────────────────┘     │ • R2 WAL stream │     │ • HA Standby    │
                        └─────────────────┘     └─────────────────┘
                                 │
                                 ▼
              ┌─────────────────────────────────────┐
              │   Cloudflare R2 ($0 Egress Object)  │
              │   Continuous WAL Shipping (PITR)    │
              │   + Cold Trace Archive (>30 days)   │
              └─────────────────────────────────────┘
```

---

## Why This Scales to Thousands of Customers Cheaply

### 1. Zero Noisy-Neighbor Contention
- Every tenant has its **own isolated Blood `vein` process + its own SQLite WAL file** on local NVMe.
- Because a Vein binary uses **11.6 MB idle RSS** and **26 MB during a 600-run burst** (measured in `bench/concurrency-bench.ts`), a single **64 GB RAM / 2×1 TB NVMe Hetzner bare-metal host (~€45–€80/mo)** comfortably packs **150–400 active tenants** with strict cgroup CPU/RAM/IO limits!
- If Tenant A bursts 5,000 events/sec, Tenant B's SQLite WAL and kqueue/epoll reactor are 100% untouched.

### 2. Scaling a Single Huge Customer Beyond 10,000+ Concurrent Runs
When an enterprise customer outgrows a single Vein cell (~2,000–5,000 concurrent in-flight runs / ~15,000 steps/sec):
- **Horizontal Event-Key Sharding (Partitioned Cells):** The Edge Router hashes `(tenant_id, concurrency_key || run_id)` across **K Vein cells** (e.g. `K = 4` or `K = 16`).
- Because concurrency keys, debounce keys, and run IDs route consistently to the same shard, **no distributed locks are needed** between cells!
- Result: Linear scaling to **50,000+ concurrent in-flight runs** and **100,000+ steps/sec** for a single tenant while keeping each cell's SQLite WAL tiny and fast.

### 3. Sleeping Millions of Functions for Pennies
- Sleeping (`step.sleep`), waiting (`step.waitForEvent`), and debouncing runs hold **0 threads, 0 sockets, and ~0 RAM** — just indexed rows in SQLite WAL.
- Hot runs (<30 days) live on local NVMe; completed runs >30 days are asynchronously compacted to **Parquet/JSONL on Cloudflare R2** ($0.015/GB/mo, $0 egress) so local NVMe stays small and hot in the OS page cache.

### 4. High Availability & Zero-Data-Loss Failover
- Each Vein cell ships its SQLite WAL frames continuously to **Cloudflare R2** (via Litestream or a native Blood WAL shipper) every 100–500ms.
- **Standard tier:** If a bare-metal host dies, the Control Plane boots the tenant's Vein cell on a healthy host, restores from R2 in `<2 seconds`, and updates the Edge Router table automatically.
- **HA / Enterprise tier:** A warm passive standby cell tails the primary's WAL stream in another availability zone and promotes in `<500ms`.

### 5. Control Plane (Thin & Boring)
- **Database:** One small Postgres DB holding *only* `tenants`, `api_keys`, `cell_placement (tenant_id -> host:port)`, and `billing_plan` (never touched on the hot execution path!).
- **Placement Orchestrator:** Places new tenants onto the least-loaded bare-metal NVMe host (or Fly Machine), monitors `/health`, and auto-migrates hot tenants to dedicated nodes when their burst concurrency crosses a threshold.
- **Outbound Egress Proxy:** A lightweight Envoy/Caddy egress proxy per host handles outbound TLS 1.3, SSRF protection (blocking RFC1918 private IPs), and per-tenant egress bandwidth limits.

---

## Economics at Scale (2,000 Paying Customers)

| Fleet Layer | Hardware / Service | Monthly Cost |
|---|---|---:|
| **15× NVMe Bare-Metal Cell Hosts** (150 tenants/host, 64 GB RAM, 2 TB NVMe) | Hetzner AX52 / Bare Metal | ~$900/mo |
| **3× Stateless Edge Routers** (US-East, US-West, EU-Central) | Hetzner / Fly.io Anycast | ~$90/mo |
| **Control Plane + Billing + Auth** | Managed Postgres + 2 API nodes | ~$80/mo |
| **WAL Backups & Trace Archive** (10 TB on R2, $0 egress) | Cloudflare R2 | ~$150/mo |
| **Total Infrastructure COGS** | **Supports 2,000+ active customers** | **~$1,220/mo** |
| **Revenue (e.g., 1,600×$19 + 350×$79 + 50×$299)** | **Vein Cloud** | **~$73,000/mo** |
| **Gross Margin** | | **~98%** |
