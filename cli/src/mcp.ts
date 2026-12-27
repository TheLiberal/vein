import { diffRuns } from "./diff.js";
// Full-featured Model Context Protocol (MCP) server for Vein (JSON-RPC 2.0 over stdio).
// Gives AI coding agents (Claude Code, Cursor, Codex, Antigravity) native control over
// durable runs, Dead-Letter Queue replays, event emission, app syncing, and live step traces.

import { boundedText, inspect, logs, logPage, runPath } from "./inspection.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import { setTimeout as delay } from "node:timers/promises";
import { controlRequest, executeControl } from "./controls.js";
import { functionPage, noMatchingTrigger, registry } from "./functions.js";
import { isCloud } from "./cloud.js";
import { HttpError, adminHeaders, apiJson as requestJson, listPage, queryString } from "./http.js";

function readMcpVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"));
    if (typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch {}
  return "0.5.7";
}
const MCP_VERSION = readMcpVersion();

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

const eventEnv = { type: "string", pattern: "^[!-~](?:[ -~]*[!-~])?$", description: "Printable ASCII branch environment header (X-Inngest-Env)" };
const page = {
  limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
  cursor: { type: "string", pattern: "^[1-9][0-9]{0,18}$", description: "nextCursor from the previous page" },
  env: { type: "string", description: "Exact environment name" },
};
const guard = {
  dryRun: { type: "boolean", description: "Preview affected runs without writing" },
  confirm: { type: "boolean", description: "Set true to execute instead of previewing" },
};
const timeout = { type: "integer", minimum: 1, maximum: 300000, default: 15000 };

const controlFields = {
  env: { type: "string", maxLength: 256, default: "prod" },
  dryRun: { type: "boolean", description: "Preview the target locally without writing" },
  confirm: guard.confirm,
};
const controlId = { type: "string", minLength: 1, maxLength: 256 };
const TOOLS = [
  {
    name: "vein_status",
    description: "Get live Vein Blood engine health, registered app/function counts, and run queue metrics.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "vein_metrics",
    description: "Fetch live Prometheus/OpenMetrics counters & gauges from /metrics (apps, functions, events, steps, runs by status).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "vein_list_apps",
    description: "List all apps synced with the Vein engine along with their URLs, versions, and SDK metadata.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "vein_list_functions",
    description: "Page through registrations with scheduling fields supplied by the engine (limited in v0.4.2). Use compact for identity and trigger summaries.",
    inputSchema: {
      type: "object",
      properties: {
        limit: page.limit,
        cursor: { ...page.cursor, maxLength: 15 },
        compact: { type: "boolean", default: false },
        search: { type: "string", description: "Optional substring filter on function ID or name" },
      },
    },
  },
  {
    name: "vein_sync_app",
    description: "Pull-sync an app endpoint (e.g. http://localhost:3000/api/inngest) to register its functions.",
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", description: "Full HTTP URL of the app's serve endpoint" },
      },
    },
  },
  {
    name: "vein_send_event",
    description: "Emit a durable event into Vein to trigger matching functions or wake waiting runs.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Event name (e.g. order/created)" },
        data: { type: "object", description: "JSON event payload data" },
        id: { type: "string", description: "Optional deduplication event ID" },
        env: eventEnv,
        user: { type: "object", description: "Optional actor/user metadata" },
      },
    },
  },
  {
    name: "vein_list_events",
    description: "List recently ingested events with optional name filter.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Filter by exact or substring event name" },
        ...page,
      },
    },
  },
  {
    name: "vein_list_runs",
    description: "List runs with engine-provided step telemetry, parent/child IDs and failure-handler markers when present (absent in v0.4.2).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["QUEUED", "RUNNING", "SLEEPING", "WAITING", "DEBOUNCING", "BATCHING", "COMPLETED", "FAILED", "CANCELLED"],
        },
        functionId: { type: "string", description: "Filter by function ID substring" },
        ...page,
      },
    },
  },
  {
    name: "vein_diff_runs",
    description: "Compare two run traces, including duration (B minus A), trigger, error and step changes. Output capped at 8 KiB.",
    inputSchema: { type: "object", required: ["runA", "runB"], properties: { runA: controlId, runB: controlId } },
  },
  {
    name: "vein_inspect_run",
    description: "Inspect a run. Large traces automatically return summaries. Use summary with stepOffset, step with stepId, or logs with filters and nextCursor as cursor. Full results are capped at 24 KiB.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Run ID to inspect" },
        view: { type: "string", enum: ["summary", "step", "logs", "full"] },
        search: { type: "string" }, level: { type: "string", enum: ["debug", "info", "warn", "error"] },
        cursor: page.cursor, limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        compact: { type: "boolean" }, stepId: { type: "string" }, stepOffset: { type: "integer", minimum: 0 },
      },
    },
  },
  ...["pause", "resume"].map(action => ({
    name: `vein_${action}_function`,
    description: (action === "pause"
      ? "Hold new and queued dispatch. In-flight work and timeouts continue."
      : "Resume dispatch, including queued work.") + " Set dryRun:true to preview or confirm:true to execute.",
    inputSchema: {
      type: "object", required: ["functionId"],
      properties: { functionId: controlId, ...controlFields },
    },
  })),
  {
    name: "vein_rewind_run",
    description: "Requeue a terminal run from the selected memoized step (inclusive). External effects may repeat. Set dryRun:true to preview or confirm:true to execute.",
    inputSchema: {
      type: "object", required: ["runId", "stepId"],
      properties: { runId: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,128}$" }, stepId: controlId, ...controlFields },
    },
  },
  {
    name: "vein_replay_run",
    description: "Replay a single run from attempt 0 with fresh step state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: {
        runId: { type: "string", minLength: 1, description: "Run ID to replay" },
      },
    },
  },
  {
    name: "vein_replay_failed",
    description: "Bulk-replay all FAILED runs in the Dead-Letter Queue (optionally scoped to one functionId and env).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...guard,
        functionId: { type: "string", minLength: 1, description: "Optional function ID to scope DLQ replay" },
        env: { type: "string", minLength: 1, description: "Optional environment name (defaults to prod)" },
      },
    },
  },
  {
    name: "vein_cancel_run",
    description: "Cancel a specific run by runId, OR bulk-cancel all active runs for a functionId.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...guard,
        runId: { type: "string", minLength: 1, description: "Single run ID to cancel" },
        functionId: { type: "string", minLength: 1, description: "Cancel all active runs for this function ID" },
        env: { type: "string", minLength: 1, description: "Optional environment name when cancelling by functionId (defaults to prod)" },
      },
    },
  },
  {
    name: "vein_realtime_publish",
    description: "Publish a message to a Vein realtime channel and topic.",
    inputSchema: {
      type: "object",
      required: ["channel", "topic", "data"],
      properties: {
        channel: { type: "string" },
        topic: { type: "string" },
        data: { description: "JSON value to publish" },
      },
    },
  },
  {
    name: "vein_search_runs",
    description: "Full-text search across runs by function ID, event payload, output, or error text.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        ...page,
        query: { type: "string", description: "Search substring" },
      },
    },
  },
  {
    name: "vein_delete_env",
    description: "Tear down a PR preview / branch environment and cancel its active runs.",
    inputSchema: {
      type: "object",
      required: ["env"],
      properties: {
        ...guard,
        env: { type: "string", description: "Branch environment name (e.g. preview-pr-42)" },
      },
    },
  },
  {
    name: "vein_wait_for_run",
    description: "Wait for a run to reach a terminal state (COMPLETED, FAILED, CANCELLED) and return its full step trace and output/error in one call.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Run ID to wait for" },
        timeoutMs: timeout,
      },
    },
  },
  {
    name: "vein_trigger_and_wait",
    description: "Emit an event and wait for matching runs with full traces and outputs. Report unmatched event names early after delivery.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Event name (e.g. order/created)" },
        data: { type: "object", description: "JSON event payload data" },
        id: { type: "string", description: "Optional deduplication event ID" },
        env: eventEnv,
        timeoutMs: timeout,
      },
    },
  },
  {
    name: "vein_cancel_function",
    description: "Bulk-cancel all active (QUEUED, RUNNING, SLEEPING, WAITING, DEBOUNCING, BATCHING) runs for a specific functionId.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["functionId"],
      properties: {
        ...guard,
        functionId: { type: "string", minLength: 1, description: "Function ID whose active runs should be cancelled" },
        env: { type: "string", minLength: 1, description: "Optional environment name (defaults to prod)" },
      },
    },
  },
  {
    name: "vein_diagnose_run",
    description: "Summarize root cause, failed step, queue or wait blockers and next steps from run evidence.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Run ID to diagnose" },
      },
    },
  },
].map(tool => ({
  ...tool,
  inputSchema: {
    ...tool.inputSchema,
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries(tool.inputSchema.properties).map(([name, schema]) =>
      [name, "type" in schema && schema.type === "string" ? { pattern: "\\S", ...schema } : schema]
    )),
  },
}));

const guarded = new Set(["vein_sync_app", "vein_send_event", "vein_trigger_and_wait", "vein_replay_run", "vein_cancel_run", "vein_realtime_publish"]);
const cloudTools = TOOLS.map(tool => guarded.has(tool.name) ? {
  ...tool, description: tool.description + " Cloud requires dryRun:true for a preview or confirm:true to execute.",
  inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, ...guard } },
} : tool);

const ajv = new Ajv({ ownProperties: true });
const validators = new Map(TOOLS.map(tool => [tool.name, ajv.compile<Record<string, any>>(tool.inputSchema)]));

function validateCall(name: string, args: Record<string, any>): string | undefined {
  const validate = validators.get(name);
  if (!validate) return "Unknown tool";
  if (!validate(args)) return ajv.errorsText(validate.errors, { dataVar: "arguments" });
  if (args.cursor && BigInt(args.cursor) > 9223372036854775807n) return "Invalid cursor";
  if (args.runId === "." || args.runId === ".." || args.env === "." || args.env === "..") return "Invalid path segment";
  if (args.env && (args.env.trim() !== args.env || /[\r\n\0]/.test(args.env))) return "Invalid environment";
  if (name === "vein_sync_app") {
    try {
      if (!["http:", "https:"].includes(new URL(args.url).protocol)) return "Expected HTTP(S) URL";
    } catch { return "Invalid app URL"; }
  }
  if (name === "vein_cancel_run") {
    if (!!args.runId === !!args.functionId) return "Provide exactly one of runId or functionId";
    if (args.runId && ("env" in args || "confirm" in args || "dryRun" in args)) return "Single cancellation accepts only runId";
  }
  if (name === "vein_delete_env" && args.env === "prod") return "Cannot delete prod";
  if (name === "vein_pause_function" || name === "vein_resume_function" || name === "vein_rewind_run" ||
      name === "vein_delete_env" || name === "vein_replay_failed" || name === "vein_cancel_function" ||
      (name === "vein_cancel_run" && args.functionId)) {
    if ((args.dryRun === true) === (args.confirm === true)) return "Set dryRun: true to preview or confirm: true to execute";
  }
}

const RESOURCES = [
  {
    uri: "vein://status",
    name: "Vein Engine Status",
    mimeType: "application/json",
    description: "Live Vein Blood engine health and run queue counters.",
  },
  {
    uri: "vein://functions",
    name: "Registered Functions",
    mimeType: "application/json",
    description: "First 25 compact registrations. Continue with vein_list_functions.",
  },
  {
    uri: "vein://runs/failed",
    name: "Dead-Letter Queue (Failed Runs)",
    mimeType: "application/json",
    description: "Latest 100 failed runs. Continue with vein_list_runs and status FAILED.",
  },
];

function mcpEventKey(api: string): string {
  if (isCloud(api)) return "cloud";
  const env = (globalThis as any).process?.env ?? {};
  return env.VEIN_EVENT_KEY || env.INNGEST_EVENT_KEY || "mcp";
}

const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

async function waitForRuns(api: string, args: Record<string, any>, parent?: AbortSignal) {
  const timeoutMs = args.timeoutMs ?? 15_000;
  const deadline = AbortSignal.timeout(timeoutMs);
  const pending = new AbortController();
  const signal = AbortSignal.any([deadline, pending.signal, ...(parent ? [parent] : [])]);
  const getRun = (id: string) => requestJson(`${api}/v1/runs/${encodeURIComponent(id)}`, { signal });
  let lastState = null;
  const eventId: string = args.id ?? randomUUID();
  let acknowledged: boolean | "unknown" = false;
  const observed = new Map<string, { id: string; status: string }>();
  try {
    if (args.runId) {
      while (true) {
        lastState = await getRun(args.runId);
        if (TERMINAL_STATUSES.has(lastState?.status ?? lastState?.data?.status)) return lastState;
        await delay(40, undefined, { signal });
      }
    }
    const env = args.env ?? "prod";
    // Check read permission and pagination support before emitting work.
    await listPage(`${api}/v1/runs?limit=1&compact=true`, signal);
    signal.throwIfAborted();
    acknowledged = "unknown";
    const sent = await requestJson(`${api}/e/${encodeURIComponent(mcpEventKey(api))}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Inngest-Env": env },
      body: JSON.stringify({ name: args.name, data: args.data ?? {}, id: eventId }),
      signal,
    });
    if (sent?.ids?.length !== 1 || sent.ids[0] !== eventId) throw new Error("Engine did not acknowledge this event ID");
    acknowledged = true;
    let checkedTriggers = false;
    while (true) {
      const matched: { id: string; status: string }[] = [];
      let cursor: string | undefined;
      do {
        const query = queryString({ eventId, env, compact: "true", cursor });
        const page = await listPage(`${api}/v1/runs?${query}`, signal);
        // The engine also matches secondary batch members whose primary eventId differs.
        for (const run of page.data) {
          observed.set(run.id, run);
          matched.push(run);
        }
        cursor = page.nextCursor;
      } while (cursor);
      if (!observed.size && !checkedTriggers) {
        checkedTriggers = true;
        // A missing or slow registry must not prevent polling an accepted event.
        const probe = AbortSignal.any([signal, AbortSignal.timeout(Math.min(500, Math.ceil(timeoutMs / 4)))]);
        const unmatched = await noMatchingTrigger(api, args.name, env, probe).catch(() => false);
        signal.throwIfAborted();
        if (unmatched) return {
          eventId, acknowledged, runs: [], timedOut: false, matchedFunctions: 0,
          guidance: `No registered functions match event "${args.name}" in environment "${env}". Event accepted. It may have resumed or cancelled runs. Check the name and app registration before resending.`,
        };
      }
      if (matched.length && matched.every(run => TERMINAL_STATUSES.has(run.status))) {
        const runs = [];
        // Bound fan-out while preserving list order and the shared deadline.
        const width = 8;
        for (let i = 0; i < matched.length; i += width) {
          signal.throwIfAborted();
          const details = await Promise.all(matched.slice(i, i + width).map(async run => {
            const detail = await getRun(run.id);
            observed.set(run.id, { ...run, status: detail.status });
            return detail;
          }));
          if (details.some(detail => !TERMINAL_STATUSES.has(detail.status))) break; // Replayed since the list read.
          runs.push(...details);
        }
        if (runs.length === matched.length) return { eventId, acknowledged, runs, timedOut: false };
      }
      await delay(40, undefined, { signal });
    }
  } catch (error) {
    pending.abort(); // Cancel sibling trace requests if one failed.
    if (parent?.aborted) throw error;
    if (acknowledged === "unknown" && error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
      // The event endpoint rejected the POST. A later polling failure cannot undo an acknowledgment.
      throw new Error(`Event ${eventId} rejected. ${error.message}`);
    }
    if (!deadline.aborted && !acknowledged) throw error;
    if (args.runId) return { timedOut: true, timeoutMs, lastState };
    return {
      eventId, acknowledged, runs: [...observed.values()],
      ...(deadline.aborted ? { timedOut: true, timeoutMs }
        : { waitError: error instanceof Error ? error.message : String(error) }),
      guidance: acknowledged === false ? "Preflight timed out. No event was sent."
        : acknowledged === "unknown" ? "Delivery uncertain. Retry with this same event ID within 24 hours."
        : "Event accepted. Check existing runs before retrying.",
    };
  }
}

async function checkConcurrency(api: string, run: Record<string, any>, parent?: AbortSignal) {
  const signal = AbortSignal.any([AbortSignal.timeout(1500), ...(parent ? [parent] : [])]);
  const fn = (await registry(api, signal)).find(row => row.id === run.functionId && row.env === run.env);
  if (!fn || !("concurrency" in fn)) return;
  const rules = Array.isArray(fn.concurrency) ? fn.concurrency : [fn.concurrency];
  const limits = rules.map(rule => typeof rule === "number" ? rule : !rule?.key && rule?.limit)
    .filter(limit => Number.isInteger(limit) && limit > 0);
  if (!limits.length) return;
  const limit = Math.min(...limits);
  const seen = new Set<string>();
  let cursor: string | undefined;
  let count = 0;
  do {
    const query = queryString({ status: "RUNNING", functionId: run.functionId, env: run.env, compact: "true", limit: 100, cursor });
    const page = await listPage(api + "/v1/runs?" + query, signal);
    count += page.data.filter((row: any) => row.functionId === run.functionId && row.env === run.env && row.status === "RUNNING").length;
    if (count >= limit) {
      run.blockingReason = "function concurrency limit reached (" + limit + ")";
      return;
    }
    cursor = page.nextCursor;
    if (!cursor || seen.has(cursor)) return;
    seen.add(cursor);
  } while (!signal.aborted);
}

function diagnose(run: Record<string, any>, failures: { id: string; error: any }[]) {
  const last = Array.isArray(run.stepTelemetry) ? run.stepTelemetry.at(-1) : undefined;
  const failed = run.status === "FAILED";
  // Memoized errors may have been caught before a later handler failure.
  const matches = failures.filter(({ error }) => run.error == null ||
    (typeof error?.message === "string" && error.message === run.error.message && error.name === run.error.name) ||
    (typeof error === "string" && error === run.error));
  const failingStep = failed ? run.error?.stepId ?? (matches.length === 1 ? matches[0].id : null) : null;
  const stepError = failures.find(f => f.id === failingStep)?.error;
  const cause = run.error?.cause ?? stepError?.cause ?? run.error?.message ?? run.error ?? stepError?.message ?? stepError ?? null;
  let blockingReason = run.blockingReason ?? null;
  let nextStep = "Inspect the run trace and worker logs.";
  if (failed) nextStep = "Fix the failing handler and verify side effects before replay.";
  if (run.status === "WAITING") {
    blockingReason ??= run.waitForEvent ?? (last?.op === "WaitForEvent" ? "waitForEvent" :
      last?.op === "InvokeFunction" ? "child invocation" : "waiting for an event or child run");
    nextStep = "Check the matching event, environment and timeout or inspect child run IDs.";
  }
  if (run.status === "QUEUED") {
    blockingReason ??= run.concurrencyBlocked ? "concurrency limit" : run.runAfterMs > Date.now()
      ? "scheduled until " + run.runAfterMs : "queued, dispatch blocker unknown";
    nextStep = "Check worker availability, active runs and the function concurrency limit.";
  }
  const summary = failed ? "Failed" + (failingStep ? " at step " + failingStep : "") +
    ": " + (typeof cause === "string" ? cause : cause?.message ?? "inspect error details")
    : typeof blockingReason === "string" ? blockingReason : run.status;
  return { summary, cause, failingStep, blockingReason, nextStep };
}

const offlineTools = TOOLS.filter(t => ["vein_list_runs", "vein_search_runs", "vein_inspect_run", "vein_diagnose_run"].includes(t.name));

export async function handleMcpRequest(
  req: JsonRpcRequest,
  baseUrl: string,
  signal?: AbortSignal,
  snapshot?: string,
): Promise<Record<string, any> | null> {
  const apiJson = (url: string, init?: RequestInit) => requestJson(url, { ...init, signal });
  const api = baseUrl.replace(/\/$/, "");
  const id = req.id ?? null;

  if (req.method === "notifications/cancelled" || req.method === "notifications/initialized" || req.method === "initialized") {
    return null;
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: "vein-mcp",
          version: MCP_VERSION,
        },
      },
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: snapshot ? offlineTools : isCloud(api) ? cloudTools : TOOLS } };
  }

  if (snapshot && req.method === "resources/list") return { jsonrpc: "2.0", id, result: { resources: [] } };
  if (snapshot && req.method === "resources/read") return { jsonrpc: "2.0", id, error: { code: -32602, message: "Offline snapshot" } };
  if (req.method === "resources/list") {
    return { jsonrpc: "2.0", id, result: { resources: RESOURCES } };
  }

  if (req.method === "resources/read") {
    const uri = req.params?.uri as string;
    try {
      let data: unknown;
      if (uri === "vein://status") {
        data = await apiJson(`${api}/health`);
      } else if (uri === "vein://functions") {
        const first = await functionPage(api, { compact: true }, signal);
        data = {
          ...first,
          ...(first.nextCursor && { next: { name: "vein_list_functions", arguments: { compact: true, cursor: first.nextCursor } } }),
        };
      } else if (uri === "vein://runs/failed") {
        data = await listPage(`${api}/v1/runs?status=FAILED&compact=true`, signal);
      } else {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri}` },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
        },
      };
    } catch (err: any) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: err?.message ?? String(err) },
      };
    }
  }

  if (req.method === "tools/call") {
    const toolName = req.params?.name as string;
    let args = req.params?.arguments === undefined ? {} : req.params.arguments;
    if (snapshot && !offlineTools.some(t => t.name === toolName))
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "Unsupported offline operation" } };
    const single = !snapshot && isCloud(api) && guarded.has(toolName) && (toolName !== "vein_cancel_run" || args?.runId);
    let preview = false;
    if (single && args && typeof args === "object" && !Array.isArray(args)) {
      const { dryRun, confirm, ...rest } = args;
      if ((dryRun !== undefined && typeof dryRun !== "boolean") || (confirm !== undefined && typeof confirm !== "boolean") ||
          (dryRun === true) === (confirm === true))
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Set dryRun: true to preview or confirm: true to execute" } };
      preview = dryRun === true;
      args = rest;
    }
    const invalid = validateCall(toolName, args);
    if (invalid) return { jsonrpc: "2.0", id, error: { code: -32602, message: invalid } };
    if (toolName === "vein_inspect_run") {
      if (args.view === "step" && !args.stepId)
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Step view requires stepId" } };
      if (args.view === "logs" && snapshot)
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Log pages require a live engine" } };
      if (args.view === "summary") args = { ...args, compact: true, stepId: undefined };
    }
    try {
      let result: unknown;
      const offline = snapshot ? (await import("./snapshot.js")).inspectSnapshot(snapshot, args) : undefined;
      if (offline && toolName !== "vein_diagnose_run") result = toolName === "vein_inspect_run" && args.view !== "full" ? inspect(offline, args) : offline;
      else if (preview) result = { dryRun: true, tool: toolName, arguments: args };
      else switch (toolName) {
        case "vein_status":
          result = await apiJson(`${api}/health`);
          break;
        case "vein_metrics": {
          const res = await fetch(`${api}/metrics`, { headers: adminHeaders(api), redirect: "error", signal });
          const raw = await res.text();
          if (!res.ok) throw new Error(`HTTP ${res.status} from ${api}/metrics: ${raw.slice(0, 200)}`);
          const parsed: Record<string, number> = {};
          for (const line of raw.split("\n")) {
            if (!line || line.startsWith("#")) continue;
            const parts = line.trim().split(/\s+/);
            if (parts.length === 2) parsed[parts[0]!] = Number(parts[1]);
          }
          result = { metrics: parsed, raw };
          break;
        }
        case "vein_list_apps": {
          const apps = await apiJson(`${api}/v1/apps`);
          if (!Array.isArray(apps?.data)) throw new Error("Invalid app registry");
          result = { ...apps, data: apps.data.map((app: Record<string, unknown>) => {
            if (!app || typeof app !== "object" || Array.isArray(app)) throw new Error("Invalid app registration");
            const sdk = typeof app.sdk === "string" && app.sdk.trim() ? app.sdk : undefined;
            const version = typeof app.sdkVersion === "string" && app.sdkVersion.trim() ? app.sdkVersion : undefined;
            return { ...app, sdk: sdk ?? version ?? app.sdk, sdkVersion: version ?? sdk ?? app.sdkVersion };
          }) };
          break;
        }
        case "vein_list_functions":
          result = await functionPage(api, args, signal);
          break;
        case "vein_sync_app":
          result = await apiJson(`${api}/api/v1/apps/sync`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: args.url }),
          });
          break;
        case "vein_send_event":
          result = await apiJson(`${api}/e/${encodeURIComponent(mcpEventKey(api))}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(args.env && { "X-Inngest-Env": args.env }) },
            body: JSON.stringify({
              name: args.name,
              data: args.data ?? {},
              ...(args.id ? { id: args.id } : {}),
              ...(args.user ? { user: args.user } : {}),
            }),
          });
          break;
        case "vein_list_events":
        case "vein_search_runs":
        case "vein_list_runs": {
          const endpoint = toolName === "vein_list_events" ? "events" : "runs";
          const query = queryString({ limit: 25, ...args, compact: "true" });
          result = await listPage(`${api}/v1/${endpoint}?${query}`, signal);
          break;
        }
        case "vein_diff_runs":
          result = await diffRuns(api, args.runA, args.runB, signal);
          break;
        case "vein_inspect_run":
          if (args.view === "logs") result = logPage(await logs(api, args, signal));
          else if (args.view === "full") result = await apiJson(api + runPath(args.runId));
          else result = args.stepId ? await apiJson(api + runPath(args.runId, args.stepId))
            : inspect(await apiJson(api + runPath(args.runId) + (args.compact || args.stepOffset ? "?compact=true" : "?compact=auto")), args);
          break;
        case "vein_pause_function":
        case "vein_resume_function":
        case "vein_rewind_run": {
          const action = toolName === "vein_rewind_run" ? "rewind" : toolName === "vein_pause_function" ? "pause" : "resume";
          let request;
          try {
            request = controlRequest(action, args.runId ?? args.functionId, args.env, args.stepId);
          } catch (error) {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: String(error) } };
          }
          result = args.dryRun ? { dryRun: true, ...request } : await executeControl(api, request, signal);
          break;
        }
        case "vein_replay_run":
          result = await apiJson(`${api}/v1/runs/${encodeURIComponent(args.runId)}/replay`, {
            method: "POST",
          });
          break;
        case "vein_replay_failed":
        case "vein_delete_env":
        case "vein_cancel_run":
        case "vein_cancel_function": {
          if (args.runId) {
            result = await apiJson(`${api}/v1/runs/${encodeURIComponent(args.runId)}/cancel`, { method: "POST" });
            break;
          }
          const action = toolName === "vein_replay_failed" ? "replay-failed"
            : toolName === "vein_delete_env" ? "delete-env" : "cancel-fn";
          result = await apiJson(`${api}/v1/${args.dryRun ? "preview" : "bulk"}/${action}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ functionId: args.functionId, env: args.env }),
          });
          break;
        }
        case "vein_wait_for_run":
        case "vein_trigger_and_wait":
          result = await waitForRuns(api, args, signal);
          break;
        case "vein_diagnose_run": {
          const run = offline ?? await apiJson(`${api}/v1/runs/${encodeURIComponent(args.runId)}`);
          if (!offline && run.status === "QUEUED" && run.functionId && run.env && !run.blockingReason && !(run.runAfterMs > Date.now()))
            await checkConcurrency(api, run, signal).catch(() => undefined);
          const completedSteps = [];
          const failedSteps = [];
          for (const [id, value] of Object.entries(run.steps ?? {})) {
            if (value && typeof value === "object" && "error" in value && value.error) {
              failedSteps.push({ id, error: value.error });
            } else {
              completedSteps.push({ id, hasData: value !== null && value !== undefined });
            }
          }
          result = {
            runId: run.id ?? args.runId,
            functionId: run.functionId,
            env: run.env,
            stepTelemetry: run.stepTelemetry,
            parentRunId: run.parentRunId,
            childRunIds: run.childRunIds,
            isFailureHandler: run.isFailureHandler,
            runKind: run.runKind,
            status: run.status,
            attempt: run.attempt,
            maxAttempts: run.maxAttempts,
            error: run.error ?? null,
            output: run.output ?? null,
            ...diagnose(run, failedSteps),
            completedSteps,
            failedSteps,
            replayable: run.status === "FAILED" || run.status === "CANCELLED",
            replayHint: snapshot || !["FAILED", "CANCELLED"].includes(run.status) ? null :
              `After fixing the handler, call vein_replay_run({ runId: ${JSON.stringify(run.id ?? args.runId)}${isCloud(api) ? ", confirm: true" : ""} }).`,
          };
          break;
        }
        case "vein_realtime_publish":
          result = await apiJson(`${api}/v1/realtime/publish`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              channel: args.channel,
              topic: args.topic,
              data: args.data,
            }),
          });
          break;
        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unknown tool: ${toolName}` },
          };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: ["vein_inspect_run", "vein_wait_for_run", "vein_trigger_and_wait", "vein_diagnose_run"].includes(toolName)
            ? boundedText(result) : JSON.stringify(result, null, 2) }],
        },
      };
    } catch (err: any) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Error: ${err?.message ?? String(err)}` }],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

export async function runMcpStdioServer(baseUrl: string, snapshot?: string): Promise<void> {
  const proc = process;
  const active = new Map<string | number, AbortController>();
  async function dispatch(req: JsonRpcRequest) {
    if (req.method === "notifications/cancelled") {
      active.get(req.params?.requestId)?.abort();
      return;
    }
    const id = req.id;
    if (id == null) return;
    if (active.has(id)) {
      proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32600, message: "Duplicate request id" } }) + "\n");
      return;
    }
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const resp = await handleMcpRequest(req, baseUrl, controller.signal, snapshot);
      if (resp && !controller.signal.aborted) proc.stdout.write(JSON.stringify(resp) + "\n");
    } finally {
      active.delete(id);
    }
  }
  let buffer = "";
  proc.stdin.setEncoding("utf8");
  proc.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        void dispatch(req).catch(() => {
          proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } }) + "\n");
        });
      } catch (err: any) {
        proc.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: `Parse error: ${err?.message ?? String(err)}` },
          }) + "\n"
        );
      }
    }
  });
}
