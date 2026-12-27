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
- **AI-Native MCP Server (`vein mcp`):** 23 MCP tools + 3 live resources so Claude Code, Cursor, Codex, and Antigravity can inspect step traces, emit test events, sync apps, and replay failed runs directly.

## Quick Start (Zero Blood Install Required)

```bash
# 1. Swap the SDK (zero code changes)
bun add inngest@npm:@vein-dev/sdk

# 2. In a separate terminal, build the CLI for verified binary downloads
git clone https://github.com/TheLiberal/vein.git
cd vein
(cd cli && bun install --frozen-lockfile && bun run build)
node cli/dist/cli.js dev

# 3. Open the built-in Inspector UI
open http://127.0.0.1:8288/
```

In the inspector, search by run ID, function or payload and select a run to see its step waterfall. Cancel active runs or replay finished ones. **Rewind** reruns the selected step and subsequent steps, so external effects may repeat. The queue shows each function’s concurrency rules and lets you pause or resume dispatch in its environment.

For encrypted events and step results, choose **Decrypt payloads** on localhost or HTTPS. The SDK key stays in tab memory until you lock the payloads or reload. The inspector ships inside the engine and loads no external assets.

For production registration, use the [source SDK and ownership proof setup](docs/MIGRATION.md#production-sdk).

## Self-hosting

The default GHCR image currently denies anonymous pulls. [Build the Linux engine and container](docs-site/content/docs/self-hosting/deploy.mdx) before running Compose or using the hosted templates. Use your own registry for Render, Fly.io, Coolify and DigitalOcean.

- **Docker Compose:** `VEIN_IMAGE=vein:local VEIN_SIGNING_KEY=$(openssl rand -hex 32) VEIN_EVENT_KEY=$(openssl rand -hex 24) VEIN_ADMIN_TOKEN=$(openssl rand -hex 24) docker compose -f deploy/docker-compose.yml up -d`
- **Ubuntu/Debian VPS (auto-HTTPS + systemd + random secrets):**
  ```bash
  sudo sh deploy/vps-setup.sh vein.yourdomain.com ./bin/vein
  ```
- **[S3/R2 backups](docs-site/content/docs/self-hosting/backups-and-monitoring.mdx)** use `VEIN_BACKUP_S3_URL=s3://your-bucket/vein.db` and AWS credentials. For R2 also set `VEIN_BACKUP_S3_ENDPOINT`. Litestream restores on cold boot and syncs WAL every 10 seconds by default.

The VPS command above requires a source-built engine. The CLI can download a release binary for local development. For fail-closed production authentication, Litestream backups and environment-scoped bulk actions, use the [source build](docs-site/content/docs/self-hosting/deploy.mdx#build-a-compatible-engine). GitHub v0.4.2 predates these features.

## MCP reference

With the built CLI on PATH, preview `vein mcp install --client all --skill --dry-run`. Choose a client and remove `--dry-run` to install. The [agent reference](docs-site/public/llms-full.txt) covers local `vein test`, bounded `vein diff`, inventory, bulk previews and owner-only snapshot imports with `vein push`. Confirmed imports create a paused cell by default. Overwriting the selected tenant requires `--replace --confirm`. On enabled Cloud deployments, set just `VEIN_API_KEY` to a tenant read key (`vein_ro_`) or write key (`vein_rw_`).

Run `node cli/dist/cli.js mcp` over stdio from the checkout above. The 23 tools below are in the repository CLI. The npm 0.4.0 CLI has fewer tools and requires an existing engine for local development. The [tool and resource reference](docs-site/content/docs/cli-and-mcp.mdx) lists parameters and authentication settings.

| Task | Tools |
|---|---|
| Inspect the engine | `vein_status`, `vein_metrics`, `vein_list_apps`, `vein_list_functions` |
| Register apps and send events | `vein_sync_app`, `vein_send_event`, `vein_list_events`, `vein_trigger_and_wait` |
| Trace runs | `vein_list_runs`, `vein_search_runs`, `vein_inspect_run`, `vein_diff_runs`, `vein_wait_for_run`, `vein_diagnose_run` |
| Dispatch and rewind | `vein_pause_function`, `vein_resume_function`, `vein_rewind_run` |
| Replay or cancel | `vein_replay_run`, `vein_replay_failed`, `vein_cancel_run`, `vein_cancel_function` |
| Publish and manage environments | `vein_realtime_publish`, `vein_delete_env` |

For long traces, start with `vein inspect RUN_ID --compact`. Use `vein inspect RUN_ID --step STEP_ID` for one payload or `vein logs RUN_ID --step STEP_ID --level warn` for one page of function logs. Follow a run with `vein tail --run RUN_ID`. Use `vein_inspect_run` with `view: "logs"` for filtered pages. MCP automatically summarizes large runs and returns continuation cursors for log pages. Logs are stored separately from encrypted payloads. Keep sensitive data out of logger calls.

Read `vein://status`, `vein://functions` and `vein://runs/failed` for health, registered functions and recent failures.

`vein://functions` shows 25 compact registrations. Continue with `vein_list_functions` using `compact: true` and the returned `nextCursor` as `cursor` (default limit 25, maximum 100). Omit `compact` for full registrations. Extended scheduling, step telemetry, lineage and failure-handler markers require engine support and are absent from v0.4.2 at `e1f831c`. Both event tools accept `env`. After delivery, `vein_trigger_and_wait` reports unmatched event names early. See the [CLI and MCP reference](docs-site/content/docs/cli-and-mcp.mdx).

### Cloud targets and offline inspection

On deployments with the Cloud management route enabled, set `VEIN_CLOUD_TOKEN` and `VEIN_TENANT_ID` in your secret manager. Run `vein login` to save them locally if needed. Use `vein mcp --url https://api.vein.run` for the same 23 tools. Cloud MCP writes require confirmation. `VEIN_CLOUD_TENANT_ID` is a fallback for `VEIN_TENANT_ID`.

With a matching engine or updated Cloud deployment, use `vein pause my-function`, `vein resume my-function` or `vein rewind RUN_ID --step STEP_ID`. All three default to `prod` and accept `--env`, `--url` and `--json`. Rewind repeats the selected step and can repeat external effects. These three MCP tools require `dryRun: true` or `confirm: true` locally and on Cloud.

Owners can run `vein pull --out ./vein-prod.db` and inspect the copy with `vein runs --snapshot ./vein-prod.db` or `vein mcp --snapshot ./vein-prod.db` on Node 22.13+. Offline inspection never starts workers. Protect this file like production data.

## Monorepo Layout

| Directory | Description |
|---|---|
| `engine/` | Pure-Blood durable execution engine (`bsqlite` WAL, `http`, `schedule` cron, CEL evaluator, built-in Inspector UI) |
| `sdk/` | Zero-dependency, ultra-fast drop-in TypeScript SDK (`@vein-dev/sdk`) |
| `cli/` | Full-featured `vein` CLI + 23-tool Model Context Protocol (`vein mcp`) server |
| `examples/` | 3 open-source showcase apps (`ai-research-pipeline`, `human-in-the-loop-approvals`, `webhook-fanout-engine`) |
| `site/` | Crimson Glass marketing site and docs |
| `cloud/` | Open-source Vein Cloud HA stack (Cloudflare Edge + DO Journal, PlanetScale 3-region quorum, Fly.io NVMe cell pool, Console UI, AWS standby) — see [Self-Hosted HA Guide](./cloud/SELF_HOSTING_HA.md) |
| `docs/` | [Benchmarks](./docs/BENCHMARKS.md), [Hosting Guide](./docs/HOSTING.md), [60s Migration Guide](./docs/MIGRATION.md), [Cloud Architecture](./docs/CLOUD_ARCHITECTURE.md) |
| `deploy/` | `Dockerfile`, `docker-compose.yml`, `fly.toml`, `systemd/vein.service` |

## License

MIT
