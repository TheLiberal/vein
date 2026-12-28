# Working on Vein

- Use Blood 0.0.21 and Bun 1.4.5 as pinned in CI. The SDK, CLI and docs site have separate lockfiles. Run `bun install --frozen-lockfile` inside each package you work on.
- Build the native engine from the repository root with `mkdir -p bin && (cd engine && blood pkg update && blood check && blood test && blood build vein.main -o ../bin/vein --release)`. Integration tests use this binary.
- In `sdk/` and `cli/`, run `bun run build` and `bun test`. After building the SDK, run `bun bench/tsc-bench.ts --vein-only` from the root. Omit the flag for a comparison with an installed Inngest SDK (set `INNGEST_PATH` to its package directory).
- Use Litestream 0.3.13 for `bun test --timeout 25000 bench/litestream-restore.test.ts`. Set `LITESTREAM_BIN` to its absolute path if another version is on PATH. Keep replica credentials out of fixtures and logs.
- Check workflow changes with `actionlint`. Keep release jobs on main, use immutable action refs and verify downloaded archives before extraction.
- Use the Cloudflare CLI (`cf`) instead of `wrangler` for all Cloudflare Workers, static asset deployments, and Cloudflare resource operations.
- Build docs with `cd docs-site && bun run build`. Check MCP changes against `cli/src/mcp.ts` and update the CLI reference, README, package description and website together. Keep SDK and engine wire versions aligned with the package manifests.
