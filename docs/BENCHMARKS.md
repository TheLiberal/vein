# Vein Benchmarks — Real Acquisity 620-Function Monorepo

Measured locally on Apple Silicon (macOS) comparing `inngest@3.54.0` vs `vein-sdk@0.1.0` + native Blood `vein` engine (`v0.1.0`, compiled with Blood `0.0.21 --release`).

## 1. TypeScript Compiler Benchmark (`tsc --extendedDiagnostics`, 620 functions + 4-middleware stack)

Reproducible via `bun bench/tsc-bench.ts`:

| Metric | `inngest@3.54.0` | `vein-sdk@0.1.0` | Delta |
|---|---:|---:|---:|
| **Type Instantiations** | 814,900 | **294,506** | **-63.9% (2.77x fewer)** |
| **Total Types Created** | 101,615 | **56,277** | **-44.6% (1.81x fewer)** |
| **Compiler Memory Used** | 92,544 KB | **58,270 KB** | **-37.0% RAM** |
| **Type Check Time** | 0.216s | **0.115s** | **1.88x faster** |
| **Total `tsc` Time** | 0.250s | **0.133s** | **1.88x faster** |

## 2. Full Acquisity Production Monorepo (`feat/vein-blood-engine`, 4,000+ files, 620 served functions)

| Check | `inngest@3.54.0` | `vein-sdk@0.1.0` | Result |
|---|---:|---:|---|
| `backend-packages:build` (39 Turbo tasks incl. `@acquisity/jobs`) | 2.92s | **2.27s** | **22% faster**, 0 errors |
| `typecheck:trpc:phase` (incl. 4 strict portability contracts) | 5.87s | **5.84s** | **0 errors** |
| `trpc-types:build:phase` (TS2742/TS2883/TS4023 portability) | 4.10s | **3.97s** | **0 errors** |
| `tsconfig.tsc.json` (cold `tsrs --checkers 1`, all 620 fns) | 9.37s | **9.48s** | **0 errors** |
| `served-functions.test.ts` (620-function manifest & runtime test) | 6/6 pass | **6/6 pass** | **100% drop-in parity** |

## 3. Blood Engine Runtime & Concurrency Load Benchmarks (macOS Apple Silicon, `synchronous=NORMAL` default)

Measured locally on **Apple Silicon (macOS, `kqueue`, APFS, default `synchronous=NORMAL`)** — reproducible via `bun bench/concurrency-bench.ts` (4× dedicated kqueue/epoll `http.Client.Reactor` dispatchers):

| Metric | Vein `v0.2.0` (Blood + `bsqlite` WAL) |
|---|---|
| **Release Binary Size** | **7.1 MB** (single static executable, zero external deps) |
| **Idle Baseline RSS** | **11.6 MB** (zero GC pauses) |
| **600-Concurrent Slow Burst (300ms/run; 180s sequential)** | **1,407 ms wall time** (600/600 completed, **128x** speedup, **26.0 MB RSS**) |
| **5,000 Concurrently Sleeping Functions (`step.sleep("1h")`)** | **2.53s ingest**, **45.1 MB total RSS** (0 threads/sockets held) |
| **Register 619 Acquisity Functions (SQLite WAL)** | **36.4 ms** (58 µs / function) |
| **Full E2E Suite (9 durable workflows)** | **2.46s** (9/9 pass) |
| **MCP Server Tool Round-Trip (`vein mcp`)** | **1.10 ms** |

## 4. Linux ARM64 (`epoll` + ext4) Verification (OrbStack VM)

Measured in an **Ubuntu 24.04 Noble `aarch64` OrbStack VM on Apple Silicon** (`Linux 7.2.12-orbstack`, Blood `0.0.22 --release`, native **7.7 MB** ELF binary on ext4). The soak and `kill -9` suites run with `--sync-mode full` (`synchronous=FULL`); `bench/concurrency-bench.ts` runs with the engine's default `synchronous=NORMAL`.

> **Durability & Measurement Notes:**
> - The `kill -9` (`SIGKILL`) chaos suite verifies **OS process crash recovery** (SQLite WAL recovery + stale-lease reclamation when reopening the same local disk). Because the OS page cache survives `SIGKILL`, this does **not** test power-loss `fsync` durability, storage controller flush correctness, or off-host backup/failover recovery.
> - The 60s soak (`bench/linux-soak.ts`) is a **paced load test** at **200 runs/s offered load** (`50` runs every `250 ms`), not a peak saturation benchmark — hence the measured **198.0 runs/sec** tracks the offered rate rather than engine ceiling. Completion counts are recorded inside the SDK handler before final engine commit.

| Benchmark | Command | Measured Result |
|---|---|---|
| **SDK E2E + v0.3 Parity Suite** | `cd sdk && bun test` | **16/16 pass** in **3.39s** |
| **600-Concurrent Slow Burst (`sync=NORMAL`)** | `bun bench/concurrency-bench.ts` | **600/600** in **1,907 ms** (`54 ms` ingest, **24.3 MB RSS**, baseline **11.4 MB**) |
| **5,000 Sleeping Functions (`sync=NORMAL`)** | `bun bench/concurrency-bench.ts` | **772 ms** ingest, **41.7 MB total RSS** |
| **`kill -9` OS Process Crash-Recovery Chaos (`sync=FULL`, historical `v0.4.0` run)** | `15× bun test bench/chaos-kill9.test.ts` | **15/15 pass (600/600 workflows recovered, 0 lost, ~350 ms/run)** *(test subsequently hardened to assert `total step-1 invocations == distinct IDs` and verify `RUNNING` stale-lease reclamation)* |
| **60s Paced Multi-Step Soak (`200 runs/s` offered, `sync=FULL`)** | `bun bench/linux-soak.ts` | **11,900/11,900 runs (23,800 steps)** at **198.0 runs/sec** (**0 failed**) |
| **Soak Tail Latency (2-step durable, `200 runs/s` offered)** | `bun bench/linux-soak.ts` | **p50 = 98 ms · p95 = 208 ms · p99 = 249 ms · max = 265 ms** (zero GC spikes) |
| **Soak Stability (`VmRSS`, FDs, WAL)** | `/proc/$PID/{status,fd}` + ext4 | **VmRSS flat 37.4→39.1 MB**, **FDs flat at 222**, **WAL auto-checkpointed to 696 KB** |

## 5. Engine Performance Hillclimb (`v0.4.1`, macOS Apple Silicon, `synchronous=FULL`)

Measured locally on **Apple Silicon (macOS, `kqueue`, APFS, loopback HTTP, `synchronous=FULL`)** — separate from the paced `200 runs/s` Linux ARM64 OrbStack VM soak in Section 4 (`198.0 runs/s`). These numbers represent single-node loopback throughput and latency on local developer hardware, not multi-tenant cloud or cross-network SLOs.

Optimizations landed without sacrificing a single feature or durability guarantee:
- `function_events` B-tree index (`(env, event_name)`) replacing full `functions` table scans on ingest
- `claim_due_runs` single-transaction WAL Group Commit (1 `fsync` per batch instead of `N`)
- `active_waiters` O(0) fast path skipping `event_waiters` JOINs when no waiters exist
- `complete_run_fast` & `save_step_fast` using preloaded `RunRecord` fields (eliminating ~32,000 redundant `SELECT`s / 10s)
- Coordinator-only timer/lease ticks + atomic `work_gen` generation broadcast + 1ms adaptive wake + 4×160 reactor burst balancing

| Metric (`sync=FULL` 2-step durable workflows) | Before (`v0.4.1` baseline) | After (Hillclimb Passes #1–#4) | Improvement |
|---|---:|---:|---:|
| **Steady Soak E2E p50 Latency (`500 runs/s`)** | 259 ms | **23–26 ms** | **~10–11× lower** |
| **Steady Soak E2E p95 Latency (`500 runs/s`)** | 456 ms | **39–40 ms** | **~11.5× lower** |
| **Steady Soak E2E p99 Latency (`500 runs/s`)** | 511 ms | **48–49 ms** | **~10.5× lower** |
| **Steady Soak E2E Max Latency (`500 runs/s`)** | 597 ms | **48–50 ms** | **~12× lower** |
| **Peak Sustained Throughput (`sync=FULL`)** | 417.6 runs/s (835 steps/s) | **1,601.4 runs/s (3,202.8 steps/s)** | **3.83× higher** |
| **5,000-Sleeping Event Ingest** | 1,303 ms | **422 ms** | **3.09× faster** |
| **600-Event Burst Ingest** | 88 ms | **40–49 ms** | **~2× faster** |
| **In-Memory Unit Test (`@vein-dev/sdk/test`)** | N/A | **1.79 ms** (4-turn multi-step + parallel) | **Zero-server TDD** |
