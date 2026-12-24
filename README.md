<p align="center">
  <img src="./site/logo.svg" width="88" height="88" alt="Vein logo" />
</p>

<h1 align="center">VEIN</h1>

<p align="center">
  <strong>Zero-GC durable execution, written in Blood.</strong><br/>
  Drop-in replacement for Inngest with an O(1)-type TypeScript SDK, built-in Inspector UI, CLI, and MCP server — deployable as a single 7 MB binary on a $4/mo VPS.
</p>

---

## Why Vein?

- **100% Drop-In Inngest API:** Same `Inngest`, `createFunction`, `step.run`, `step.sleep`, `step.sleepUntil`, `step.waitForEvent`, `step.sendEvent`, `step.invoke`, `InngestMiddleware`, `NonRetriableError`, `RetryAfterError`, `StepError`, `serve` (`inngest/next`, `inngest/express`, `inngest/hono`, `inngest/edge`).
- **Written in [Blood](https://blood-lang.org):** Compiles to a single ~7 MB native binary with **zero garbage collector**, algebraic effects, and embedded pure-Blood SQLite 3 WAL (`bsqlite`).
- **No Postgres. No Redis. No Kubernetes.** Runs at 10,000+ steps/sec on a €3.79/mo Hetzner CAX11 or $5.50/mo Fly.io machine with ~24 MB baseline RSS.
- **Ultra-Fast TypeScript SDK:** Flat, non-recursive middleware & `Jsonify` types eliminate the massive type-instantiation explosion of `inngest@3.x` in large monorepos.
- **Fixes Every Major Ecosystem Pain Point:**
  - Zero per-step billing cliff (MIT open-source + flat-rate Vein Cloud)
  - Automatic stale-run lease recovery (no permanently hung jobs)
  - Dead-Letter Queue (DLQ) inspection & one-command bulk replay (`vein replay --failed`)
  - Bulk function cancellation (`vein cancel --fn <id>`)
  - Zero-RAM durable sleeps & `waitForEvent` with CEL expression evaluation
  - Built-in dark-mode Inspector UI at `http://localhost:8288/`
- **AI-Native MCP Server (`vein mcp`):** 14 MCP tools + 3 live resources so Claude Code, Cursor, Codex, and Antigravity can inspect step traces, emit test events, sync apps, and replay failed runs directly.

## Quick Start

```bash
# 1. Build the native Blood engine
cd engine && blood build vein.main -o ../bin/vein --release

# 2. Start Vein locally (replaces `inngest-cli dev` & Docker)
./bin/vein --port 8288 --db .vein-dev.db

# 3. Open the built-in Inspector UI
open http://127.0.0.1:8288/
```

## Monorepo Layout

| Directory | Description |
|---|---|
| `engine/` | Pure-Blood durable execution engine (`bsqlite` WAL, `http`, `schedule` cron, CEL evaluator, built-in Inspector UI) |
| `sdk/` | Zero-dependency, ultra-fast drop-in TypeScript SDK (`vein-sdk`) |
| `cli/` | Full-featured `vein` CLI + 14-tool Model Context Protocol (`vein mcp`) server |
| `examples/` | 3 open-source showcase apps (`ai-research-pipeline`, `human-in-the-loop-approvals`, `webhook-fanout-engine`) |
| `site/` | Crimson Glass marketing site and docs |
| `docs/` | [Benchmarks](./docs/BENCHMARKS.md), [Hosting Guide](./docs/HOSTING.md), [60s Migration Guide](./docs/MIGRATION.md), [Cloud Architecture](./docs/CLOUD_ARCHITECTURE.md) |
| `deploy/` | `Dockerfile`, `docker-compose.yml`, `fly.toml`, `systemd/vein.service` |

## License

MIT
