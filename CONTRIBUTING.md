# Contributing to Vein

Contributions are welcome! Vein is MIT-licensed and organized as a small, fast monorepo:

- `engine/` — Pure-Blood durable execution engine (`blood check && blood test`)
- `sdk/` — Zero-dependency drop-in TypeScript SDK (`@vein-dev/sdk`, `bun run build && bun test`)
- `cli/` — CLI + 23-tool MCP server (`@vein-dev/cli`, `bun run build && bun test`)
- `docs-site/` — Fumadocs documentation (`bun run build`)
- `bench/` — Reproducible `tsc`, concurrency, `kill -9` chaos, and soak benchmarks

## Local Setup

```bash
# 1. Build the native Blood engine (requires https://blood-lang.org)
cd engine && blood pkg update && blood check && blood test
blood build vein.main -o ../bin/vein --release

# 2. Run SDK & CLI test suites
cd ../sdk && bun install && bun run build && bun test
cd ../cli && bun install && bun run build && bun test

# 3. Run the kill -9 crash-recovery chaos test
cd .. && bun test --timeout 15000 bench/chaos-kill9.test.ts
```

## Guidelines

- Keep the SDK zero-dependency and avoid recursive conditional TypeScript types that bloat `tsc` instantiations.
- Every engine change should pass `blood check`, `blood test`, `sdk` E2E tests, and `bench/chaos-kill9.test.ts`.
- Performance PRs should include before/after numbers from `bench/concurrency-bench.ts` or `bench/linux-soak.ts`.

## Preparing a release

Run `bun scripts/bump-version.ts <version>` from the checkout, then review and commit the diff. The helper checks all eight files before replacing any of them. Use a SemVer version without build metadata. Select `latest` for stable versions or `next` or `canary` for prereleases when dispatching Release Vein on `main`.

npm publishes independently of the platform builds. Until the matching GitHub Release assets are available, first-time CLI engine downloads may return 404. Retry after the binaries publish or point `VEIN_BIN` to a matching local build. If a binary job fails, repair the release before announcing CLI availability.
