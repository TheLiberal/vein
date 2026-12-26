# Migrating from Inngest to Vein (60 Seconds)

Vein is a **100% drop-in replacement** for Inngest v3.x — same `Inngest`, `createFunction`, `step.run`, `step.sleep`, `step.sleepUntil`, `step.waitForEvent`, `step.sendEvent`, `step.invoke`, `InngestMiddleware`, `NonRetriableError`, `RetryAfterError`, `StepError`, `serve` (`inngest/next`, `inngest/express`, `inngest/hono`, `inngest/edge`), and `INNGEST_*` environment variables.

## Step 1: Swap the SDK Package

In your `package.json`:

```diff
  "dependencies": {
-   "inngest": "3.54.0"
+   "inngest": "npm:@vein-dev/sdk@^0.4.0"
  }
```

Run your package manager’s install command to refresh the lockfile. The alias keeps existing `inngest` imports working. For a new project, install and import `@vein-dev/sdk` directly.

## Production SDK

The npm 0.4.0 SDK is for local evaluation with this guide. It cannot prove endpoint ownership to the hardened production engine. Build the SDK and engine from the same Vein checkout. From the repository root, package the SDK and copy the archive into your app:

```bash
(cd sdk && bun install --frozen-lockfile && bun run build && npm pack)
cp sdk/vein-dev-sdk-0.4.2.tgz /path/to/app/
```

Set `"inngest": "file:./vein-dev-sdk-0.4.2.tgz"` in the app's dependencies, reinstall, and include the archive and lockfile in your deployment. For direct imports use `"@vein-dev/sdk"` as the dependency name instead. Set `VEIN_SERVE_HOST=https://app.example.com` to the app's public HTTPS origin, set `INNGEST_BASE_URL` to the engine URL, and provide matching signing and event keys. Unset `INNGEST_DEV` and `VEIN_DEV`. Keep the admin token on the operator's machine for CLI sync.

## Step 2: Run the Vein Blood Engine

Build the [repository CLI](../README.md#quick-start-zero-blood-install-required) for automatic engine downloads and all 19 MCP tools. For production, [build the native engine](HOSTING.md#building-the-container) first. Run the following from the Vein checkout.

```bash
# Local development (replaces `inngest-cli dev` & Docker)
node cli/dist/cli.js dev --port 8288
# In another terminal, after starting your app
node cli/dist/cli.js sync http://localhost:3000/api/inngest

# Production requires the source-built engine and distinct secrets from your secret manager
export VEIN_BIN="$PWD/bin/vein"
test -x "$VEIN_BIN" || exit 1
export VEIN_PROD=true
export VEIN_SIGNING_KEY="${INNGEST_SIGNING_KEY:?Set the signing key}"
export VEIN_EVENT_KEY="${INNGEST_EVENT_KEY:?Set the event key}"
export VEIN_ADMIN_TOKEN="${VEIN_ADMIN_TOKEN:?Set a separate admin bearer token}"
node cli/dist/cli.js start --port 8288 --db /var/lib/vein/vein.db
```

## Step 3: Point Your App at Vein

For local development use the settings below. In production omit `INNGEST_DEV`, use the HTTPS engine URL and supply the matching signing and event keys.

```bash
INNGEST_DEV=1
INNGEST_BASE_URL=http://127.0.0.1:8288
```

After deploying the app, run `node cli/dist/cli.js sync https://app.example.com/api/inngest --url https://vein.example.com` from the checkout with `VEIN_ADMIN_TOKEN` set in the operator shell.

## Step 4: Connect Your AI Agent via MCP

Add Vein's built-in MCP server to Claude Code, Cursor, or Codex:

```json
{
  "mcpServers": {
    "vein": {
      "command": "node",
      "args": ["/absolute/path/to/vein/cli/dist/cli.js", "mcp", "--url", "http://127.0.0.1:8288"]
    }
  }
}
```
