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

## 3. Blood Engine Runtime Performance

| Metric | Vein (Blood + `bsqlite` WAL) |
|---|---|
| **Release Binary Size** | **7.1 MB** (single static executable, zero external deps) |
| **Baseline Memory (RSS)** | **~24 MB** (zero GC pauses) |
| **Register 619 Acquisity Functions (SQLite WAL)** | **36.4 ms** (58 µs / function) |
| **Full E2E Suite (9 durable workflows: steps, sleep, waitForEvent, invoke, retry, cancelOn, debounce, idempotency)** | **2.40s** (9/9 pass) |
| **MCP Server Tool Round-Trip (`vein mcp`)** | **1.54 ms** |
