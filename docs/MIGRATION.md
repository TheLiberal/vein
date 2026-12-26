# Migrating from Inngest to Vein (60 Seconds)

Vein is a **100% drop-in replacement** for Inngest v3.x — same `Inngest`, `createFunction`, `step.run`, `step.sleep`, `step.sleepUntil`, `step.waitForEvent`, `step.sendEvent`, `step.invoke`, `InngestMiddleware`, `NonRetriableError`, `RetryAfterError`, `StepError`, `serve` (`inngest/next`, `inngest/express`, `inngest/hono`, `inngest/edge`), and `INNGEST_*` environment variables.

## Step 1: Swap the SDK Package

In your `package.json`:

```diff
  "dependencies": {
-   "inngest": "3.54.0"
+   "inngest": "npm:vein-sdk@^0.1.0"
  }
```

Or install `vein-sdk` directly and keep all your existing `import { Inngest } from "inngest"` statements untouched via package aliasing!

## Step 2: Run the Vein Blood Engine

```bash
# Local development (replaces `inngest-cli dev` & Docker)
vein dev --port 8288 --app http://localhost:3000/api/inngest

# Production (single 7 MB binary, zero external DB)
# Load these secrets from your deployment environment.
export VEIN_SIGNING_KEY="${INNGEST_SIGNING_KEY:?Set the signing key}"
export VEIN_EVENT_KEY="${INNGEST_EVENT_KEY:?Set the event key}"
export VEIN_ADMIN_TOKEN="${VEIN_ADMIN_TOKEN:?Set a separate admin bearer token}"
vein start --port 8288 --db /var/lib/vein/vein.db
```

## Step 3: Point Your App at Vein

Your existing `INNGEST_BASE_URL` and `INNGEST_EVENT_KEY` environment variables work unchanged:

```bash
INNGEST_DEV=1
INNGEST_BASE_URL=http://127.0.0.1:8288
```

## Step 4: Connect Your AI Agent via MCP

Add Vein's built-in MCP server to Claude Code, Cursor, or Codex:

```json
{
  "mcpServers": {
    "vein": {
      "command": "vein",
      "args": ["mcp", "--url", "http://127.0.0.1:8288"]
    }
  }
}
```
