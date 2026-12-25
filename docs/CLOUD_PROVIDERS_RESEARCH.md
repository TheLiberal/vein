# Cloud Infrastructure Providers Research for Vein Cloud

> **Scope:** Deep technical and operational evaluation of cloud infrastructure providers for **Vein Cloud's multi-cloud cell runtime** — running ~15 MB native Linux ARM64/x86_64 `vein` containers backed by local NVMe SQLite WAL + Litestream replication.
> **Date:** December 2026  
> **Target Architecture Constraints:** Zero fixed idle cost, pay-from-revenue unit economics (~75%+ gross margin), fast automated per-tenant cell provisioning (<15s ideal), true local NVMe I/O for SQLite WAL, and genuine multi-cloud outage independence (PlanetScale-style HA).

---

## 1. Executive Summary & Recommendation

After evaluating 13 cloud providers across 2023–2026 outage histories, developer/founder production sentiment, local NVMe economics, provisioning latencies, and API ergonomics, the data strongly validates the user's instinct:

* **#1 Primary Runtime: Fly.io (Machines API + Local NVMe Volumes)** — Unmatched for per-tenant cell economics ($0 idle compute, $2.19–$6.70/mo shared cells, $33/mo dedicated `performance-1x`), **250–600 ms** Firecracker microVM boot times, native local NVMe volumes, **$0.02/GB** egress, 30+ global regions, and 100% physical/network independence from AWS.
* **#2 Secondary / HA Standby & Enterprise Tier: AWS EC2 Nitro Graviton (`c7gd.medium` / `c8gd.medium` / `m7gd.medium`)** — The only hyperscaler that offers **right-sized, single-tenant local NVMe VMs** at ~$33–$39/mo (`59 GB` local NVMe) with **4–10 second** cold-start provisioning (Nitro + lean AMI) and zero supply-crunch risk. Beats GCP by **5×** on minimum local-NVMe cell cost ($33/mo vs. $176/mo).
* **Optional #3 (EU Sovereign / Zero-AWS Overflow): Vultr (Optimized Cloud Compute `VX1`)** for global 33-region local NVMe reach, or **UpCloud** for EU-heavy zero-egress workloads (both trade <15s boot for 45–90s VM provisioning, making them suited for warm standbys or async cell creation rather than interactive cold starts).
* **Explicitly Avoid for Automated Cell Provisioning:** **Hetzner** (chronic ARM64 `CAX` stockouts, dedicated provisioning waits, aggressive automated account bans), **GCP** (375 GiB Local SSD minimum forces ~$176/mo entry on `c4a-standard-4-lssd`), **Azure** (persistent regional `AllocationFailed` capacity crunches + Front Door/DNS outages), **Oracle Cloud** (notorious `"Out of host capacity"` lottery + coarse DenseIO NVMe increments), and **Cloudflare Containers** (ephemeral disks by default + September 2026 cross-tenant SQLite block-reuse security disclosure; keep Cloudflare strictly for **R2 object storage + DNS/edge routing**).

---

## 2. Historical Outages & Operational Track Record (2023–2026)

### Fly.io
* **Oct 22, 2024 — 6-Hour Fleet-Wide Orchestration & Certificate Outage:** A legacy **Consul** root key signing certificate expired, breaking mutual TLS (mTLS) across internal state systems (despite Fly having built its replacement, *Corrosion*). Forced reboots cascaded into other services with quietly expired TLS keys, while internal logging agents inadvertently DDoS'd an upstream transit provider. New deployments and app mutations were blocked for ~2 hours, with full recovery taking >6 hours.
* **Local NVMe Pinning & Host Failures (Ongoing 2023–2026):** Fly Volumes are physically pinned to a specific bare-metal host's local NVMe drive. Host motherboard faults, NVMe degradation, or rolling hypervisor/kernel security reboots (15–20 minute host reboot windows) take down single-Machine apps until the host recovers or failover triggers.
* **Proxy / Volume API Incidents:** Periodic regional Anycast proxy 502/504 spikes and occasional volume provisioning API timeouts leaving dangling volumes.
* **Operational Verdict:** Radically transparent *Infra Log* postmortems and rock-solid Firecracker data plane once running, **but** control-plane bugs and host-pinned NVMe mean you **must never** rely on a single Fly Machine without off-host Litestream WAL replication + cross-provider HA failover.

### AWS
* **July 2024 (`us-east-1`):** Amazon Kinesis Data Streams service event cascaded across dependent AWS services.
* **Oct 19–20, 2025 (`us-east-1`):** Major region-wide outage triggered by a **DynamoDB / DNS race condition**, taking down major consumer and enterprise platforms (Snapchat, Coinbase, Fortnite, Ring, etc.).
* **May 2026 (`us-east-1`):** Physical thermal/power event in a subset of `us-east-1` data centers caused localized overheating and multi-hour EC2/EBS disruption.
* **Nov 15, 2026 (`us-east-1`):** ~3-hour connectivity and sign-in outage affecting IAM Identity Center and isolated NLB cells in `use1-az1`.
* **Operational Verdict:** `us-east-1` remains AWS's highest-blast-radius region (use `us-east-2`, `us-west-2`, or `eu-central-1` for AWS cells when possible). Outside `us-east-1`, EC2 Nitro Graviton (`c7gd`/`m7gd`/`c8gd`/`i4g`) has the deepest capacity pool and highest hardware predictability in the industry.

### Google Cloud Platform (GCP)
* **June 12, 2025 — 3-Hour Global Service Control Outage:** An automated quota policy update hit an unprotected bug in **Service Control** (GCP's global API quota/policy enforcement layer) without feature-flag guards, crash-looping regional binaries and returning global `503` errors across IAM, BigQuery, API Gateway, and dozens of core GCP products.
* **2026 Regional Incidents:** Fiber-optic maintenance routing failures in `us-west1` (packet loss/latency spikes) and localized cooling/power constraints in `europe-west2` and `europe-west4`.
* **Operational Verdict:** Strong Titanium-offloaded compute (`c4a` Axion), but GCP's global control-plane coupling has shown a willingness to fail globally rather than staying strictly region-isolated.

### Microsoft Azure
* **Oct 29, 2025 — 8.5-Hour Global Azure Front Door Outage (`YKYN-BWZ`):** A valid customer configuration change triggered an asynchronous latent bug in the AFD data plane; "Last Known Good" rollback safeguards failed, crashing edge nodes globally and taking down Microsoft 365, Xbox, Azure Portal, and enterprise/airline workloads.
* **Dec 2026 — West Europe Internal DNS Recursive Resolver Outage:** Internal recursive DNS failure cascaded into AKS, App Service, and Front Door timeouts.
* **2024–2026 Persistent Capacity Crunch:** Massive first-party AI/Copilot demand caused chronic `AllocationFailed` and `ZonalAllocationFailed` errors across major US (Virginia, Texas) and EU (UK South, North Europe) regions. Stopping a VM to resize frequently strands teams without capacity to restart.
* **Operational Verdict:** Unacceptable provisioning reliability for automated per-tenant cell creation.

### Hetzner
* **Chronic ARM64 (`CAX`) Stockouts (2024–2026):** `CAX11`/`CAX21` ARM64 cloud instances are frequently sold out for weeks or months across `fsn1`, `nbg1`, and `hel1`, spawning community stock-sniper tools (`radar.iodev.org`).
* **Provisioning Delays & Dedicated Backlogs:** Status page incidents for ARM Cloud VM creation delays (e.g., `hel1`) and multi-day waits on dedicated server configurations during hardware supply crunches.
* **Automated Account Bans:** Aggressive, opaque anti-fraud/KYC filters routinely terminate new accounts minutes after signup (especially on VPNs, non-EU billing, or automated provisioning patterns) with slow human appeals.
* **Operational Verdict:** Best price/perf on earth for static, pre-provisioned EU bare metal — **dangerous** for automated, on-demand per-tenant SaaS cell provisioning.

### Cloudflare Containers
* **GA Status:** Reached General Availability in **April 2026** (paired 1:1 with SQLite-backed Durable Objects).
* **Sept 2026 — Cross-Tenant Storage & SQLite Exposure Disclosure:** Security researcher Oren Yomtov (Accomplish) disclosed via bug bounty that Cloudflare's thin-provisioned multi-tenant storage pools **skipped zeroing reused 64 KiB blocks** when container disks were deleted and recycled. Subsequent tenants could recover residual **SQLite databases**, `.env` files, and directory structures belonging to other customers across regions. Cloudflare promptly patched the flaw and found no evidence of in-the-wild exploitation, but the incident highlights the immaturity of Cloudflare Containers' multi-tenant block storage layer.
* **Storage Architecture Limit:** Container disks are **ephemeral by default** (wiped on sleep/eviction). Persisting SQLite requires either Durable Object snapshot scheduling, FUSE-to-R2 mounts, or Litestream restore on every wake — undermining the local-NVMe durability model.

### Mid-Tier & Neoclouds
* **DigitalOcean:** Isolated regional network/storage switch degradations (e.g., multi-hour `AMS3` packet loss events). Very clean API (`doctl`) and predictable operations, though historically stronger on network block storage than raw local NVMe.
* **Vultr:** Solid overall uptime across **33+ global regions**; occasional localized capacity spikes in high-demand edge cities (São Paulo, Tokyo). Strong local NVMe performance on AMD EPYC `VX1` / Optimized Cloud Compute.
* **Akamai / Linode:** Post-acquisition integration into Akamai's enterprise backbone; occasional multi-hour regional host degradations and Cloud Manager maintenance windows. Very strong bandwidth/egress economics ($0.005/GB overage).
* **OVHcloud:** Strong thermal engineering (proprietary water cooling) and improved multi-site DR discipline post-Strasbourg fire; implemented ~9–11% hardware price adjustments for 2026–2028 due to component inflation.
* **Scaleway:** Reliable EU-sovereign multi-AZ footprint (Paris, Amsterdam, Warsaw), zero egress fees, clean modern API — limited by EU-only geography.
* **UpCloud:** High uptime with redundant NVMe-backed **MaxIOPS** storage across 15 regions (EU, US, SG, SYD) and zero-cost egress (Fair Transfer Policy).
* **Oracle Cloud (OCI):** Physically resilient Availability Domains, **but** notorious for `"Out of host capacity"` API failures on ARM (`A1.Flex`) and DenseIO shapes, plus aggressive automated idle-instance reclamation on free tiers.
* **Latitude.sh:** Tier-3/4 bare-metal neocloud with fast API-driven VMs (5s–60s) and bare metal (minutes) across global IX hubs; smallest VM is `$18/mo` (`vm.micro`), with bare-metal NVMe nodes priced for multi-tenant host packing rather than 1-VM-per-tenant cells.

---

## 3. Developer & Founder Sentiment (HN, Reddit, Production Postmortems)

| Provider | What Production Teams Praise | What Production Teams Complain About |
| :--- | :--- | :--- |
| **Fly.io** | Best-in-class DX for Docker-to-Firecracker microVMs; sub-second cold starts; native SQLite/Litestream/LiteFS pedigree (Ben Johnson); radically honest postmortems. | Polarized for mission-critical prod: recurring control-plane hiccups, hanging volume APIs, single-host NVMe vulnerability if you don't engineer your own HA. |
| **AWS** | "Nobody gets fired for AWS"; unmatched regional capacity depth; EC2 Nitro + local NVMe + Litestream-to-S3 is rock solid; Graviton3/4 price-perf. | "AWS tax" (especially $0.09/GB egress and IAM/VPC complexity); SQLite on EFS is a notorious performance disaster (never use network FS for SQLite). |
| **Hetzner** | Cult favorite for escaping the AWS bill (5–10× cheaper); blazing bare-metal NVMe for SQLite monoliths. | Chronic ARM64 `CAX` stockouts breaking IaC/autoscaling; hair-trigger automated account bans; DIY HA burden. |
| **GCP** | Clean networking, strong Axion ARM silicon, good Kubernetes (GKE) DX. | Confusing/expensive Local SSD minimums (375 GiB); billing/support friction; June 2025 global Service Control blast radius. |
| **Azure** | Enterprise Microsoft/AD integration; Cobalt 200 ARM silicon looks promising on paper. | Worst-in-class portal/API ergonomics; constant `AllocationFailed` capacity crunches; slow VM boot times; Front Door outages. |
| **DigitalOcean / Vultr / Linode** | Simple, predictable pricing; zero IAM boilerplate; generous included bandwidth; Vultr praised for raw local NVMe benchmarks and 33+ regions. | Billed even when powered off (no scale-to-zero); 30–90s VM boot times too slow for interactive cold starts; less hype/tooling for SQLite-native workflows. |
| **Oracle Cloud** | 10 TB/mo free egress; globally flat pricing; generous Always Free tier (when you can get it). | Infamous `"Out of host capacity"` errors requiring GitHub retry-snipers; sudden account terminations / idle reclamation; clunky enterprise console. |
| **Cloudflare Containers** | Exciting edge-native 10ms billing + scale-to-zero + R2 zero egress. | Ephemeral disk model fights traditional stateful apps; Sept 2026 cross-tenant SQLite block-leak spooked security-conscious founders. |

**Key Consensus on SQLite + Litestream in Production (2024–2026):**
* **What works:** Single-writer SQLite on **local NVMe** + **Litestream v0.5.x** streaming WAL continuously to S3/R2. Teams report sub-millisecond reads/writes and 10× lower ops burden than managed Postgres.
* **What breaks:** Running SQLite on network filesystems (AWS EFS, Ceph/NFS), allowing concurrent multi-node writers without a strict lease/coordinator, or failing to use `BEGIN IMMEDIATE` transactions.

---

## 4. Hard Comparison Matrix

| Provider | Provisioning Latency | API Ergonomics (Per-Tenant Cells) | Local NVMe Availability | Smallest Dedicated VM w/ Local NVMe ($/mo) | Egress Cost ($/GB) | Global Regions | Outage Independence from AWS |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Fly.io** | **250–600 ms** (Firecracker) | **A+** (Machines REST API, purpose-built for per-tenant cells) | **Yes** (Fly Volumes = host-pinned local NVMe) | **$33.00/mo** (`performance-1x`, 1 vCPU / 2 GB) + $0.15/GB vol *(shared from $2.19/mo; $0 idle)* | **$0.02/GB** (NA/EU); $0.04 APAC/SA | **30+** | **100% Independent** (own bare metal + Anycast) |
| **AWS EC2 (Nitro Graviton)** | **4–10 sec** (`RunInstances` + lean AMI) | **B+** (Mature SDKs, IAM/VPC boilerplate) | **Yes** (`c7gd`, `c8gd`, `m7gd`, `i4g` NVMe instance store) | **$33.14/mo** (`c7gd.medium`, 1 Graviton3 vCPU / 2 GiB / 59 GB NVMe); **$35.77/mo** (`c8gd.medium`) | **$0.09/GB** (after 100 GB/mo free; S3 same-region $0) | **34+** | N/A (Baseline AWS) |
| **GCP Compute Engine** | **15–45 sec** (Titanium GCE) | **B** (Clean REST/gRPC, quota/project friction) | **Yes** (`c4a-*-lssd` Titanium SSD; **375 GiB min**) | **~$176.11/mo** (`c4a-standard-4-lssd`, 4 Axion vCPU / 16 GiB / 375 GiB Local SSD) | **$0.085–$0.12/GB** (tiered) | **40+** | **100% Independent** |
| **Azure VMs** | **45–180+ sec** (often stalled by capacity) | **C** (Verbose ARM/Bicep, frequent `AllocationFailed`) | **Yes** (`Dplds_v5/v6/v7` Cobalt ARM / `Lpsv5`) | **~$36–$58/mo** (`D2plds` 2 vCPU, varies by region/gen; capacity constrained) | **$0.087/GB** (after 100 GB/mo free) | **60+** | **100% Independent** |
| **Hetzner Cloud** | **10–30 sec** *(when in stock)*; **days/weeks** on stockout | **A-** (Clean REST API, broken by zero-stock errors) | **Yes** (Local NVMe on CX/CPX/CAX/CCX) | **~$52/mo US / €43 EU** (`CCX13`, 2 AMD vCPU / 8 GB / 80 GB NVMe); *CAX ARM often OOS* | **~$0.0012/GB** after 20 TB (EU) or **1 TB (US)** / 0.5 TB (SG) | **6** (3 EU, 2 US, 1 SG) | **100% Independent** |
| **Vultr** | **60–90 sec** | **A-** (Clean REST v2, `vultr-cli`, Terraform) | **Yes** (Local NVMe on Optimized `VX1` AMD EPYC) | **~$43–$55/mo** (`VX1` General Purpose Dedicated) *(shared NVMe from $6/mo)* | **$0.01/GB** (after 1–4 TB/mo included) | **33+** | **100% Independent** |
| **DigitalOcean** | **30–60 sec** | **A** (Gold-standard REST v2 + `doctl`) | **Partial** (NVMe on Premium/CPU-Optimized Droplets) | **~$42/mo** (CPU-Optimized 2 vCPU / 4 GB) | **$0.01/GB** (after 1–4 TB/mo pooled) | **14** | **100% Independent** |
| **Akamai / Linode** | **30–60 sec** | **A-** (Clean REST v4 + `linode-cli`) | **Yes** (NVMe on Dedicated AMD EPYC plans) | **~$45/mo** (Dedicated 2 vCPU / 4 GB) | **$0.005/GB** (generous included transfer) | **11–25+** | **100% Independent** |
| **UpCloud** | **~45 sec** | **A-** (Clean REST API, Terraform) | **Yes** (**MaxIOPS** redundant NVMe-backed) | **~€24–€35/mo** (Premium/Cloud Native 2 vCPU) *(Starter €5/mo)* | **$0.00/GB** (Fair Transfer Policy) | **15** (EU, US, SG, SYD) | **100% Independent** |
| **Scaleway** | **30–60 sec** | **A-** (Modern REST/gRPC, Terraform) | **Yes** (Local NVMe on `POP2`/`PRO2`) | **~€41.52/mo** (`POP2-HC-2C-4G`, 2 vCPU / 4 GB) | **$0.00/GB** (unmetered standard egress) | **3** (Paris, AMS, Warsaw) | **100% Independent** |
| **OVHcloud** | **60–120 sec** | **C+** (OpenStack-based; clunky UI/support) | **Partial** (Ceph default; `i1` local NVMe starts high) | **~$245/mo** (`i1` dedicated local NVMe); discovery/general from ~$7–$45/mo | **$0.08/GB** after 1 TB/mo (Public Cloud); $0 on EU/US Bare Metal | **30+ DCs** (EU, NA, APAC) | **100% Independent** |
| **Oracle Cloud (OCI)** | **30–90 sec** *(if capacity exists)* | **C+** (Verbose OCIDs; `"Out of host capacity"` errors) | **Yes** (`VM.DenseIO`, tied to large 8-OCPU NVMe blocks) | **~$33.58/mo** base 1 OCPU (DenseIO NVMe requires larger OCPU increments; A1.Flex has no local NVMe) | **$0.0085/GB** after **10 TB/mo free** | **50+ public** (100+ total) | **100% Independent** |
| **Cloudflare Containers** | **<1–3 sec** (Edge cold start) | **A** (Workers + Durable Objects RPC) | **No (Ephemeral)** — wiped on sleep/eviction | **$5/mo base** + active-CPU/mem usage (10ms billing; $0 idle) | **$0.025/GB** NA/EU (1 TB free) | **300+ PoPs** | **100% Independent** |
| **Latitude.sh** | **5–60 sec** (VMs); **2–5 min** (Bare Metal) | **A-** (Developer-first bare-metal API) | **Yes** (Raw NVMe on Bare Metal; NVMe VMs) | **$18/mo** (`vm.micro` 1 vCPU / 4 GB); Bare Metal ~$150+/mo | Generous / unmetered 10 Gbps ports | **15+ IX hubs** | **100% Independent** |

---

## 5. Principal-Engineer Judgement & Multi-Cloud Architecture for Vein Cloud

### The Winning Pairing: **Fly.io (Primary) + AWS EC2 Nitro Graviton (Secondary)**

For a PlanetScale-style HA cell runtime running 15 MB `vein` Linux binaries with local NVMe SQLite WAL + Litestream, **no other two-cloud combination satisfies all five hard constraints simultaneously**:

1. **Zero Fixed Idle Cost & 75%+ Gross Margins:**
   * On **Fly.io**, free/starter/dev cells run on `shared-cpu-1x` ($2.19–$6.70/mo when active, **$0 compute when stopped**) with a $0.15/GB/mo local NVMe volume. A $29/mo paid Pro cell on `shared-cpu-2x` or `performance-1x` ($33/mo for a $99–$149/mo dedicated tier) easily clears **75–85% gross margin**.
   * On **AWS**, `c7gd.medium` ($33.14/mo) and `c8gd.medium` ($35.77/mo) give each HA/Enterprise cell **1 dedicated Graviton3/4 core + 2 GiB RAM + 59 GB physical local NVMe** with per-second billing and zero idle cost when terminated.
2. **Sub-15-Second Automated Provisioning:**
   * **Fly.io Machines API:** **250–600 ms** cold start (and instant volume creation via REST).
   * **AWS EC2 Nitro:** **4–10 seconds** cold start using a pre-baked minimal ARM64 AMI with the 15 MB `vein` binary + Litestream pre-installed (zero `apt-get` in `user_data`).
   * *Contrast:* Vultr (60–90s), DigitalOcean/Linode (30–60s), Azure (45–180s + `AllocationFailed`), and Hetzner (stockout roulette) all miss the <15s interactive cell-creation bar.
3. **True Local NVMe Durability + Outage Independence:**
   * **Primary cell (Fly.io)** writes SQLite WAL directly to host-local NVMe at microsecond latency and streams WAL continuously via **Litestream** to **two independent object stores** (primary: **Cloudflare R2** for $0 egress; secondary mirror: **AWS S3** in `us-east-2` / `eu-central-1`).
   * **HA Failover / Standby (AWS EC2 Graviton `c7gd`/`c8gd`):**
     * *Warm HA tier (Enterprise):* A lightweight standby `vein` cell runs on AWS in a non-`us-east-1` region (`us-east-2` / `eu-central-1`), tailing Litestream WAL. If Fly.io suffers a host NVMe failure or a Consul-style control-plane outage, Vein's control plane flips DNS/routing to AWS in seconds.
     * *Cold-Failover tier (Pro):* Zero idle AWS cost — on Fly host failure, Vein's orchestrator calls AWS `RunInstances` (`c8gd.medium`, 4–10s boot), hydrates SQLite from R2/S3 via Litestream, and resumes traffic within ~15–30 seconds.
   * **Reverse Independence:** If AWS `us-east-1` (or even an entire AWS region) goes down, Fly.io cells backed by Cloudflare R2 continue operating completely unaffected.
4. **Egress Cost Control:**
   * Serve everyday tenant traffic from **Fly.io ($0.02/GB)** and restore/replicate Litestream snapshots via **Cloudflare R2 ($0.00/GB egress)**. Avoid paying AWS's $0.09/GB egress tax except during rare failover windows or enterprise AWS PrivateLink peering (where customer-side AWS traffic stays inside AWS).

### Optional #3 Provider: **Vultr (`VX1`)** or **UpCloud** (Not Hetzner, Not GCP)
* **When to add #3:** Only when EU data-sovereignty customers demand a non-US-hyperscaler secondary, or if you want a third warm-standby pool outside both Fly.io and AWS.
* **Pick Vultr** if you need **33+ global regions** with local NVMe and $0.01/GB egress.
* **Pick UpCloud** if your #3 demand is **EU-centric** and you want **zero-cost egress** + redundant MaxIOPS NVMe storage.
* **Revisit Cloudflare Containers in late 2027:** Once Cloudflare ships durable, non-ephemeral local NVMe volumes and proves multi-tenant block-hygiene maturity post-Sept 2026, it could become a compelling zero-idle-cost edge tier. Today, keep Cloudflare strictly as Vein's **R2 WAL replication backbone + Anycast DNS/WAF**.
