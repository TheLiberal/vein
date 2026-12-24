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

## 3. Blood Engine Runtime & Concurrency Load Benchmarks

Reproducible via `bun bench/concurrency-bench.ts` (4× dedicated kqueue/epoll `http.Client.Reactor` dispatchers):

| Metric | Vein `v0.2.0` (Blood + `bsqlite` WAL) |
|---|---|
| **Release Binary Size** | **7.1 MB** (single static executable, zero external deps) |
| **Idle Baseline RSS** | **11.6 MB** (zero GC pauses) |
| **600-Concurrent Slow Burst (300ms/run; 180s sequential)** | **1,407 ms wall time** (600/600 completed, **128x** speedup, **26.0 MB RSS**) |
| **5,000 Concurrently Sleeping Functions (`step.sleep("1h")`)** | **2.53s ingest**, **45.1 MB total RSS** (0 threads/sockets held) |
| **Register 619 Acquisity Functions (SQLite WAL)** | **36.4 ms** (58 µs / function) |
| **Full E2E Suite (9 durable workflows)** | **2.46s** (9/9 pass) |
| **MCP Server Tool Round-Trip (`vein mcp`)** | **1.10 ms** |

## 4. Linux ARM64 (`epoll` + ext4 `synchronous=FULL`) Production Verification

Measured in an Ubuntu 24.04 Noble `aarch64` OrbStack VM (`Linux 7.2.12-orbstack`, Blood `0.0.22 --release`, native **7.7 MB** ELF binary on ext4):

| Benchmark | Command | Measured Result |
|---|---|---|
| **SDK E2E + v0.3 Parity Suite** | `cd sdk && bun test` | **16/16 pass** in **3.39s** |
| **600-Concurrent Slow Burst** | `bun bench/concurrency-bench.ts` | **600/600** in **1,907 ms** (`54 ms` ingest, **24.3 MB RSS**, baseline **11.4 MB**) |
| **5,000 Sleeping Functions** | `bun bench/concurrency-bench.ts` | **772 ms** ingest, **41.7 MB total RSS** |
| **`kill -9` Crash-Recovery Chaos (`sync=FULL`)** | `15× bun test bench/chaos-kill9.test.ts` | **15/15 pass (600/600 workflows recovered, 0 lost, 0 duplicate step-1, ~350 ms/run)** |
| **60s Sustained Multi-Step Soak (`sync=FULL`)** | `bun bench/linux-soak.ts` | **11,900/11,900 runs (23,800 steps)** at **198.0 runs/sec** (**0 failed**) |
| **Soak Tail Latency (2-step durable)** | `bun bench/linux-soak.ts` | **p50 = 98 ms · p95 = 208 ms · p99 = 249 ms · max = 265 ms** (zero GC spikes) |
| **Soak Stability (`VmRSS`, FDs, WAL)** | `/proc/$PID/{status,fd}` + ext4 | **VmRSS flat 37.4→39.1 MB**, **FDs flat at 222**, **WAL auto-checkpointed to 696 KB** |
