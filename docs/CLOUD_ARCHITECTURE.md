# Vein Cloud — Multi-Tenant Cellular Architecture

How to run **Vein Cloud** for thousands of customers with strong tenant isolation, predictable unit economics, and honest durability/availability guarantees — incorporating the consensus findings of our 3-model architecture review (see also [CLOUD_PROVIDERS_RESEARCH.md](CLOUD_PROVIDERS_RESEARCH.md)).

> **Implementation Status:** This document specifies the **target Vein Cloud architecture and launch prerequisites**. Today's self-hosted OSS engine (`v0.4.2`) ships only the request-header `X-Vein-Cell-Epoch` check, unsigned `PUT` registration, and a self-hosted `deploy/entrypoint.sh` using Litestream `0.3.13` (`1s` sync + `-if-replica-exists`). Active lease self-fencing, passive standby mode, fail-closed highest-`txid` restore, replay-stable SDK operation keys, and nonce-bound signed `PUT` ownership handshakes are required launch prerequisites before onboarding paid Vein Cloud tenants.

---

## Core Principle: Shared-Nothing Process & DB Isolation (1 Tenant = 1 Vein Process + 1 SQLite DB)

Traditional workflow clouds (Inngest, Temporal, Trigger.dev) funnel thousands of customers into shared Postgres + Redis + Kafka clusters, where noisy tenants cause lock contention and WAL bloat.

**Vein Cloud uses strict per-tenant process, database, and credential isolation:**

- **No shared-DB `X-Inngest-Env` multi-tenant packing.** Placing unrelated customers in a single shared-DB Vein process keyed only by `X-Inngest-Env` is explicitly rejected: global event/run IDs, function registration replacement semantics, and cell-wide admin/metrics views allow cross-tenant suppression and data leakage. Environments are namespaces *within* a tenant, never a tenant isolation boundary.
- **1 Process + 1 SQLite DB + 1 Unique `signing_key` per Tenant:** Every tenant — including Free and Pro — gets its own isolated `vein` process, its own private SQLite WAL file, its own unique `signing_key` / `event_key` / `admin_token`, and its own backup prefix.
- **Pooled NVMe Hosts for Free/Pro, Dedicated Cells for $149+/mo:**
  - **Free / Pro ($29/mo):** Pack isolated per-tenant `vein` processes (each ~11.6 MB idle RSS, ~26 MB under burst, enforced via cgroup CPU/RAM/IO limits) onto pooled NVMe hosts (**Fly.io `performance-2x`/`performance-4x`** with a **warm AWS `c8gd` standby** pool in `us-east-2`), achieving **~84% gross margin on Pro** (while Free sandboxes are $0 capped acquisition at ~$0.40–$0.80/mo COGS) without sacrificing per-tenant DB/process isolation.
  - **Dedicated Cell ($149+/mo):** Single-tenant Firecracker microVM / Nitro Graviton VM (`performance-1x` / `c8gd.medium`) with dedicated local NVMe and isolated async-DR failover.
  - **Enterprise HA ($299+/mo):** True 3-domain synchronous/consensus HA (see [Honest HA Pricing & Launch Phasing](#6-honest-ha-pricing--launch-phasing)).

```
                 Internet (Customer SDKs & Webhooks)
                                 │
                                 ▼
        ┌─────────────────────────────────────────────────┐
        │     Stateless Edge Gateways (Multi-Path)        │
        │  Cloudflare Workers + Fly Anycast / AWS NLB     │
        │  - TLS termination, size caps, auth             │
        │  - Signed route snapshots + epoch-retry routing │
        │  - Edge/Regional Event Journal (RPO=0 ingest)   │
        └────────────────────────┬────────────────────────┘
                                 │
         ┌───────────────────────┼───────────────────────┐
         ▼                       ▼                       ▼
┌─────────────────────┐ ┌─────────────────────┐ ┌─────────────────────┐
│ Pooled NVMe Host    │ │ Dedicated Cell      │ │ Enterprise HA Tier  │
│ (Free / Pro)        │ │ ($149+/mo)          │ │ ($299+/mo)          │
│ Fly perf-2x/4x +    │ │ 1 Tenant VM         │ │ 3-Domain Quorum     │
│ warm AWS c8gd pool  │ │ • 1 vein process    │ │ Consensus across    │
│ • N× (1 proc +      │ │ • 1 SQLite WAL      │ │ 3 independent       │
│   1 SQLite DB +     │ │ • Dedicated NVMe    │ │ failure domains     │
│   1 signing_key)    │ │ • Async DR standby  │ │ (Fly + AWS + #3)    │
└─────────┬───────────┘ └─────────┬───────────┘ └─────────┬───────────┘
          │                       │                       │
          └───────────────────────┼───────────────────────┘
                                  ▼
        ┌─────────────────────────────────────────────────┐
        │   Envoy / Caddy Outbound TLS + SSRF Egress      │
        │   - TLS 1.3, connect-time IP checks, no RFC1918 │
        │   - Signed PUT app-URL ownership verification   │
        └─────────────────────────────────────────────────┘
                                  │
                                  ▼
        ┌─────────────────────────────────────────────────┐
        │     Durable WAL Replication & Immutable Vault   │
        │  1. Litestream v0.5: 5–10s LTX compaction -> R2 │
        │  2. Async 60s R2 -> S3 Object Lock (WORM)       │
        │     (separate vault account, append-only)       │
        └─────────────────────────────────────────────────┘
```

---

## 1. Replication, Backup Economics & RPO=0 Ingest

### Why 1s Dual-Replica Litestream PUTs Do Not Scale
Streaming continuous 1-second WAL updates directly to two object stores (R2 + S3) generates up to **2,592,000 PUTs/month per active database** per destination — roughly **$24.62/mo/cell** in Class A / PUT request fees alone ($11.66 R2 + $12.96 S3), destroying margins on $29 Pro plans and even $149 plans. Furthermore, **Litestream v0.5+** moved to **single-replica behavior** (one replica destination per database), making dual-sink fan-out from inside Litestream an anti-pattern.

### Consensus Backup Pipeline (~$1.40/mo/cell requests at 10s R2 + bundled 60s S3)
1. **5–10s LTX Compaction to Cloudflare R2:** Each tenant DB streams LTX segments to **Cloudflare R2** on a **5–10s** sync cadence (with LTX compaction) via Litestream v0.5 (single replica, $0 egress).
   - At a **10s** continuous sync cadence, R2 Class A PUTs ($4.50/M) cost **$1.17/mo** (259,200 PUTs/mo). At a **5s** continuous cadence, R2 PUTs alone are **$2.33/mo** (518,400 PUTs/mo). Additional LTX compaction levels (~$0.43/mo under default v0.5 settings), reads, snapshots, and object storage are billed separately.
2. **Async Bundled 60s R2 → S3 Object Lock (WORM) Mirror:** An out-of-band asynchronous replicator aggregates/bundles recent LTX segments into **one consolidated object PUT per minute** every **60 seconds** from R2 into a **separate AWS account's S3 bucket with S3 Object Lock (WORM)** in `us-east-2` / `eu-central-1` (43,200 PUTs/mo = **$0.22/mo** at $5.00/M; mirroring individual 5–10s segments without bundling would NOT reduce S3 PUT count and would add $1.30–$2.59/mo).
   - Combined request cost drops from **~$24.62/mo/cell** (1s dual-replica PUTs) to **~$1.38/mo/cell** (**~$1.40/mo/cell** requests-only at 10s R2 + bundled 60s S3, or **~$2.55/mo/cell** requests-only at 5s R2 + bundled 60s S3, before storage/snapshots/compactions).
   - The shipper identity has **append-only** permissions (no `DeleteObject` / `DeleteObjectVersion`); an independent janitor with narrow scope prunes expired complete chains after retention windows elapse.
3. **Edge/Regional Event Journal (RPO=0 Event Ingest Replay):** Because 5–10s LTX compaction leaves a small async replication window if a primary NVMe host dies suddenly, acknowledged event ingests are durably written to an **Edge/Regional Event Journal** keyed by `(tenant_id, event_id)` before returning `200 OK`. During disaster recovery, the replacement cell hydrates from R2/S3 and replays any tail events from the journal so acknowledged ingests are not silently lost.
4. **Cold Trace Archive:** Completed runs older than 30 days are asynchronously compacted to Parquet/JSONL on R2 ($0.015/GB/mo, $0 egress) so local NVMe remains bounded and hot.

---

## 2. Split-Brain Prevention & Safe Failover (Launch Prerequisites)

Passive HTTP header checks (`X-Vein-Cell-Epoch`) alone cannot prevent split-brain: a network-partitioned primary can still run background timers, dispatch callbacks, and overwrite shared backup prefixes while a promoted standby is active.

Vein Cloud requires three mandatory fencing invariants before enabling automated failover:

1. **Active Lease-Based Self-Fencing:**
   - Every active cell must hold a renewable lease from the failover coordinator (hosted outside `us-east-1`).
   - Background schedulers, dispatchers, and write paths check lease validity before committing or dispatching; if lease renewal fails past the grace threshold, the cell **self-fences** (stops accepting writes and halts dispatch immediately).
   - Standby/restore instances must boot in a **genuinely passive mode** (no dispatchers, no timer ticks, no external egress) until explicitly promoted.
2. **Per-Epoch Backup Prefixes:**
   - Each ownership epoch writes to a distinct, immutable prefix (e.g. `tenants/{tenant_id}/epoch-{N}/`).
   - A stale or partitioned primary at `epoch-(N-1)` cannot corrupt, overwrite, or interleave LTX frames with the new owner's `epoch-N` stream, and its backup credentials are revoked on promotion.
3. **Fail-Closed Highest-`txid` Restore & Credential Reconciliation:**
   - Replacement restores **never** use silent empty-database fallbacks (`-if-replica-exists` is forbidden for cloud replacements; first-time tenant creation requires an explicit bootstrap token).
   - Restore stages candidates from R2 and S3 WORM, validates tenant ID, database lineage, SQLite integrity, and contiguous LTX history, and selects the **highest valid `txid`**. Divergent forks halt automatic promotion for operator reconciliation rather than silently discarding state.
   - Before promoting a restored cell to serve traffic, the orchestrator must **reconcile the cell's active key set and `credential_version`** against the authoritative credential store so an asynchronous restore can never re-enable a previously revoked key.

> **At-Least-Once External Effects & Replay-Stable Operation Keys (Prerequisite):** Even with strict fencing, a callback can complete on the customer's server just before a network drop, and journal replay can generate a new engine run ID. As a launch prerequisite, the SDK and engine must expose a **replay-stable operation/idempotency key** (derived from immutable event/step identity rather than an ephemeral run ID) so downstream handlers can enforce exactly-once business effects across attempts, migrations, and restores.

---

## 3. Edge Routing, Cloudflare Failure Modes & Mitigations

Cloudflare provides strong Anycast TLS and $0-egress R2 storage, **but** production architecture must account for Cloudflare's real-world failure modes and platform limits:

- **2025 Cloudflare Outages:**
  - **June 2025 (Workers KV Outage):** Control-plane/storage outage disrupted Workers KV reads/writes globally.
  - **November 18, 2025:** Major global Cloudflare proxy/edge outage impacting request routing across regions.
  - **December 5, 2025:** Global Cloudflare edge/routing disruption affecting traffic delivery.
  - *Mitigation:* Never make Cloudflare a single point of failure for paid HA traffic or control state. Maintain an independent secondary ingress path (Fly Anycast / AWS NLB with pre-issued certificates) and teach the SDK dual-endpoint failover with preserved idempotency keys.
- **Cloudflare KV 60s Eventual Consistency:**
  - KV caches both hits and negative lookups (misses) for **60 seconds or longer**, which breaks immediate post-signup routing and emergency credential revocation.
  - *Mitigation — Self-Healing Epoch-Retry Routing & Credential-Version Revocation:* Distribute signed, versioned route snapshots with short refresh TTLs to edge gateways (with a durable local stale-while-revalidate copy so existing routes remain servable if the directory is temporarily unreachable). On an unknown tenant key or a stale-epoch rejection from a cell, the gateway performs a bounded live lookup against the authoritative directory and retries transparently. Provisioning returns a signed initial route token to bridge propagation immediately. For **emergency credential revocation**, revoking a key immediately increments the tenant's `credential_version` / active key set on the authoritative cell (so the cell rejects the revoked credential even if an edge cache still holds a stale hit) and pushes an out-of-band invalidation to edge gateways.
- **Cloudflare Queues Limits:**
  - **128 KB max message size**, **at-least-once delivery (duplicates)**, and **no ordering guarantee (reordering)** — e.g., a queued event creation and a direct cancellation can arrive out of order. In addition, 5,000 msg/s per queue and per-operation pricing make always-queued hot paths prohibitively expensive (~$1,555/mo at 500 events/s).
  - *Mitigation:* Do not route normal hot-path traffic through Cloudflare Queues. Use queues only for bounded outage buffering or async notification after durable commit, with explicit payload size validation, per-tenant fairness, and idempotent/order-independent consumers.

---

## 4. Control Plane Placement & Security Boundaries

### Control Plane Outside `us-east-1`
- **Placement:** Host the **failover orchestrator** and **PlanetScale Postgres** catalog **outside AWS `us-east-1`** — specifically in **AWS `us-east-2` (Ohio)** paired with **Fly `ord` (Chicago)** — eliminating correlated blast radius with AWS `us-east-1`'s recurring regional incidents.
- **Data-Plane Independence & Lease-Bounded Availability:** The management catalog (PlanetScale Postgres) stores only `tenants`, `api_keys`, `cell_placement`, `epoch`, and `billing_ledger` (never on the hot execution path). Cells and edge gateways persist last-known signed routes, verification keys, and quotas locally so existing workflows continue executing during **management catalog, console, or billing outages**. Active lease renewal is served by a separate, independently available multi-region lease authority (outside `us-east-1`); if the lease authority itself becomes unreachable, a cell continues executing **only up to its remaining bounded lease TTL** before self-fencing to prevent split-brain.

### Security & Egress Hardening
- **Outbound TLS + SSRF Egress Proxy (Envoy / Caddy):** All engine outbound traffic (both pull-sync and step dispatch) routes through a per-host **Envoy or Caddy egress proxy** that enforces TLS 1.3, connect-time IP resolution checks, redirect validation, RFC1918/link-local/cloud-metadata (`169.254.169.254`) denial, response size caps, timeouts, and per-tenant egress budgets. Direct outbound sockets from tenant `vein` processes are blocked at the network namespace/firewall level.
- **Signed `PUT` App-URL Ownership Handshake (Launch Prerequisite):** Registering or updating a customer callback URL must require a cryptographically **signed, nonce-bound `PUT` ownership handshake** (the engine sends a fresh challenge nonce and verifies the SDK's HMAC-signed response under the tenant's unique `signing_key`) before Vein will dispatch events or sync functions to that URL, preventing unauthenticated registration hijacking and SSRF reflection.
- **Single-Shard Scope (No Premature Linear Sharding Claim):** Initially, each tenant maps cleanly to **one shard/cell**. Multi-shard horizontal partitioning is deferred until cross-shard concurrency keys, global throttles, `waitForEvent` wakeups, and `cancelOn` invariants have explicit cross-shard delivery and coordination semantics.

---

## 5. Billing & Agent Access

- **Prepaid Credits Before x402:** Launch billing on **Stripe + a prepaid credit ledger** with atomic spend reservation prior to machine/cell allocation, signature-verified idempotent webhook fulfillment, and reconciliation for reversals/abandoned holds. Defer **x402** agentic/crypto settlement until real customer settlement demand exists (verification alone does not guarantee on-chain settlement, and facilitator downtime must never block workflow execution).
- **Safe Agent Provisioning:** Expose discovery metadata, cost quotes bound to `(org, plan, expiry, operation_id)`, and idempotent provisioning with strict trial caps (lifetime, fan-out, stored bytes, egress, destinations). Treat workflow outputs as untrusted data in MCP tools.

---

## 6. Honest HA Pricing & Launch Phasing

A single-writer SQLite engine with async object-store replication provides strong local durability and fast disaster recovery, **not** zero-data-loss automatic failover across a sudden provider outage. Pricing and tier labels must reflect the actual failure domain:

### Launch Order
1. **Phase 1 — Isolated Async-DR Design-Partner Tier (Launch First):**
   - 1 process + 1 SQLite DB + 1 `signing_key` per tenant on pooled NVMe hosts (Fly `performance-2x/4x` + warm AWS `c8gd` standby) or dedicated cells.
   - 5–10s LTX compaction to R2 + async 60s R2→S3 Object Lock (WORM) mirror + Edge/Regional Event Journal.
   - Explicitly labeled as **local durability + asynchronous disaster recovery** with measured RPO/RTO and rehearsed manual/fenced failover.
2. **Phase 2 — Enterprise 3-Domain Synchronous/Consensus HA ($299+/mo):**
   - True provider-independent automatic HA requires a **3-domain consensus quorum** (e.g., Fly.io + AWS `us-east-2` + independent 3rd voting/data domain) where authoritative commands, deduplication, claims, and ownership commit to a majority before returning success.
   - Priced honestly at **$299+/mo** (funding multi-provider compute, quorum round-trip overhead, warm standby capacity, and immutable vaulting at sustainable margins).

### Realistic Unit Economics

| Tier | Architecture | Direct Monthly COGS / Tenant | Target Price | Est. Gross Margin |
|---|---|---:|---:|---:|
| **Free / Sandbox** | Pooled Fly `perf-2x/4x` (1 proc + 1 DB + 1 key, capped bursty/low-activity quotas, 10s R2 LTX) | ~$0.40–$0.80 *(idle/bursty)* | $0 (capped) | Acquisition |
| **Pro (Async-DR)** | Pooled Fly `perf-2x/4x` + warm AWS `c8gd` standby pool + ~$1.40 LTX/WORM requests (10s/60s) + Stripe | **~$4.60** *(~80% at 5s)* | **$29/mo** | **~84%** *(at 10s)* |
| **Dedicated Cell (Async-DR)** | Dedicated Fly `perf-1x` or AWS `c8gd.medium` + ~$1.40 LTX/WORM requests (10s/60s) + shared standby + Stripe | **~$42–$48** | **$149+/mo** | **~68–72%** |
| **Enterprise HA (3-Domain Quorum)** | 3-domain synchronous/consensus HA (Fly + AWS `us-east-2` + 3rd domain) + WORM vault + Stripe | **~$85–$110** | **$299+/mo** | **~63–72%** |

> *Notes:* Estimates include compute share, local NVMe allocation, ~10s R2 LTX + bundled 60s S3 WORM request cost (~$1.38/mo/cell requests-only; ~$2.55/mo/cell at 5s R2 + bundled 60s S3; LTX compaction levels, snapshots, and object storage are additional), and Stripe domestic card fees (2.9% + $0.30). Free-tier COGS assumes low/bursty activity (Litestream uploads only on WAL mutations, so idle sandboxes incur minimal PUTs; continuously active Free DBs are rate-limited/capped). Dedicated-cell and Enterprise HA plans meter sustained storage/egress beyond included entitlements (at 500 sustained runs/s, 1 KiB/run generates ~41 GiB/day before WAL/indexes, so sustained high-volume workloads require explicit storage/retention tiers).
