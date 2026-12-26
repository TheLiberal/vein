# Changelog

## 0.5.0 - 2026-12-26

- **Engine & Durability:** Full Blood `pkg/verify` DST (50k+ seeds), `SimFs` subsector-tear crash-cut sweeps, model checking + `verify.breaks` mutation tests, `verify.property` fuzzing, `VEIN_CELL_EPOCH` fencing, per-turn leases, and v0.4.2 DB upgrade fixtures.
- **Inngest v3 Parity (30-workflow differential conformance + 641-function Acquisity dogfooding):** Feb 30 never-firing crons, 598 embedded IANA `TZ=` crons, CEL `lowercase(...)` & missing-field `null` semantics, durable top-level `inngestFetch`, Inngest v3 `getAsyncCtx()` shape, `transformOutput`/`finished` on `StepInterrupt`, error `cause` + `StepError` + `serializeError`, `Inngest.send(payload, { env })`, `?fnId=<id>-failure` + replay-suppressing logger middleware, `signkey-branch-` + `INNGEST_SIGNING_KEY_FALLBACK`, and `streaming: "force"` fixes.
- **CLI & MCP (19 tools, 3 resources):** Strict Ajv schema validation, `dryRun`/`confirm` guards, paginated/compact `vein_list_functions`, enriched `/v1/functions` & `/v1/runs/{id}` scheduling/step/lineage/`onFailure` telemetry, fast-fail `vein_trigger_and_wait`, and `env` on `vein_send_event`.
- **Vein Cloud Phase 1 + Launch Gates:** Control plane, Stripe prepaid billing, Cloudflare Worker + DO journal, Ohio DynamoDB fallback, dynamic R2 grant broker + `/retired` attestor, journal auto-pruning & backlog alarms, decoupled lease quorum, and automated failover orchestrator.
- Require environment-aware engine routes for bulk replay and cancellation in the CLI and MCP server. Older engines reject these operations.
- Pass signing keys to child engines through the environment and support a custom Compose image via `VEIN_IMAGE`.
- Support independent S3-compatible endpoints for primary and secondary Litestream replicas, including Cloudflare R2.
- Install Vein into the systemd binary directory on VPS hosts and remove shared DigitalOcean credentials. Set distinct signing, event and admin secrets before deployment. The standalone systemd unit reads them from `/etc/vein.env`.
- Pin Bun, enforce frozen installs, validate releases before publication and verify Linux Litestream archives. Docker publication includes provenance and an SBOM. Only the latest channel updates the latest image tag.
- Align SDK and engine headers with 0.5.0, migrate examples to `@vein-dev/sdk` and document 19 MCP tools and 3 resources.
- Type-check the SDK benchmark in CI and collect RSS and descriptor counts on macOS.
