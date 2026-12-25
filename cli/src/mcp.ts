// Full-featured Model Context Protocol (MCP) server for Vein (JSON-RPC 2.0 over stdio).
// Gives AI coding agents (Claude Code, Cursor, Codex, Antigravity) native control over
// durable runs, Dead-Letter Queue replays, event emission, app syncing, and live step traces.

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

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
    description: "List all registered durable functions, triggers, retries, concurrency limits, and debounce settings.",
    inputSchema: {
      type: "object",
      properties: {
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
        limit: { type: "number", description: "Maximum events to return (default 25)" },
      },
    },
  },
  {
    name: "vein_list_runs",
    description: "List durable function runs with optional status or functionId filter.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["QUEUED", "RUNNING", "SLEEPING", "WAITING", "DEBOUNCING", "COMPLETED", "FAILED", "CANCELLED"],
        },
        functionId: { type: "string", description: "Filter by function ID substring" },
        limit: { type: "number", description: "Maximum runs to return (default 25)" },
      },
    },
  },
  {
    name: "vein_inspect_run",
    description: "Inspect a specific run's full step-by-step memoized trace, input event, output, and error.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Run ID to inspect" },
      },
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
        timeoutMs: { type: "number", description: "Max wait time in ms (default 15000)" },
      },
    },
  },
  {
    name: "vein_trigger_and_wait",
    description: "Emit an event and wait for all matching triggered runs to finish, returning their full step traces and outputs in a single tool call.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Event name (e.g. order/created)" },
        data: { type: "object", description: "JSON event payload data" },
        id: { type: "string", description: "Optional deduplication event ID" },
        env: { type: "string", description: "Optional branch environment header (X-Inngest-Env)" },
        timeoutMs: { type: "number", description: "Max wait time in ms (default 15000)" },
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
        functionId: { type: "string", minLength: 1, description: "Function ID whose active runs should be cancelled" },
        env: { type: "string", minLength: 1, description: "Optional environment name (defaults to prod)" },
      },
    },
  },
  {
    name: "vein_diagnose_run",
    description: "One-shot failure diagnosis for a run: returns status, error, attempts, output, step metadata and replay guidance.",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Run ID to diagnose" },
      },
    },
  },
];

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
    description: "All durable functions synced with the Vein engine.",
  },
  {
    uri: "vein://runs/failed",
    name: "Dead-Letter Queue (Failed Runs)",
    mimeType: "application/json",
    description: "All currently failed runs available for inspection or bulk replay.",
  },
];

function mcpHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { ...extra };
  const token = (globalThis as any).process?.env?.VEIN_ADMIN_TOKEN;
  if (token) h["Authorization"] = `Bearer ${token}`;
  return h;
}

function mcpEventKey(): string {
  const env = (globalThis as any).process?.env ?? {};
  return env.VEIN_EVENT_KEY || env.INNGEST_EVENT_KEY || "mcp";
}

async function apiJson(url: string, init?: RequestInit): Promise<any> {
  const headers = mcpHeaders((init?.headers as Record<string, string>) ?? {});
  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

async function waitForRunTerminal(api: string, runId: string, timeoutMs = 15_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    last = await apiJson(`${api}/v1/runs/${encodeURIComponent(runId)}`);
    const status = last?.status ?? last?.data?.status;
    if (status && TERMINAL_STATUSES.has(status)) return last;
    await new Promise((r) => setTimeout(r, 40));
  }
  return { timedOut: true, timeoutMs, lastState: last };
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  baseUrl: string
): Promise<Record<string, any> | null> {
  const api = baseUrl.replace(/\/$/, "");
  const id = req.id ?? null;

  if (req.method === "notifications/initialized" || req.method === "initialized") {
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
          version: "0.4.2",
        },
      },
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }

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
        data = await apiJson(`${api}/v1/functions`);
      } else if (uri === "vein://runs/failed") {
        const runs = (await apiJson(`${api}/v1/runs`)) as { data: any[] };
        data = { data: (runs.data ?? []).filter((r) => r.status === "FAILED") };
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
    const args = (req.params?.arguments ?? {}) as Record<string, any>;
    try {
      // A misspelled optional filter would otherwise widen a bulk mutation.
      if (["vein_replay_failed", "vein_cancel_function", "vein_cancel_run", "vein_replay_run"].includes(toolName)) {
        const schema = TOOLS.find(tool => tool.name === toolName)!.inputSchema;
        for (const key of Object.keys(req.params ?? {})) {
          if (!["name", "arguments", "_meta"].includes(key)) throw new Error(`Unknown mutation parameter: ${key}`);
        }
        if (req.params?.arguments === null || typeof args !== "object" || Array.isArray(args)) {
          throw new Error("Expected an object of run filters");
        }
        for (const [key, value] of Object.entries(args)) {
          if (!Object.hasOwn(schema.properties, key) || typeof value !== "string" || !value.trim()) {
            throw new Error(`Invalid run filter: ${key}`);
          }
        }
        for (const key of schema.required ?? []) {
          if (!Object.hasOwn(args, key)) throw new Error(`Missing run filter: ${key}`);
        }
        if (toolName === "vein_cancel_run" && args.runId && (args.functionId || args.env)) {
          throw new Error("Use runId alone or functionId with an optional env");
        }
      }
      let result: unknown;
      switch (toolName) {
        case "vein_status":
          result = await apiJson(`${api}/health`);
          break;
        case "vein_metrics": {
          const res = await fetch(`${api}/metrics`, { headers: mcpHeaders() });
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
        case "vein_list_apps":
          result = await apiJson(`${api}/v1/apps`);
          break;
        case "vein_list_functions": {
          const all = (await apiJson(`${api}/v1/functions`)) as { data: any[] };
          const q = (args.search ?? "").toLowerCase();
          result = {
            data: q
              ? (all.data ?? []).filter(
                  (f) => f.id.toLowerCase().includes(q) || f.name.toLowerCase().includes(q)
                )
              : all.data ?? [],
          };
          break;
        }
        case "vein_sync_app":
          result = await apiJson(`${api}/api/v1/apps/sync`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: args.url }),
          });
          break;
        case "vein_send_event":
          result = await apiJson(`${api}/e/${encodeURIComponent(mcpEventKey())}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: args.name,
              data: args.data ?? {},
              ...(args.id ? { id: args.id } : {}),
              ...(args.user ? { user: args.user } : {}),
            }),
          });
          break;
        case "vein_list_events": {
          const evs = (await apiJson(`${api}/v1/events`)) as { data: any[] };
          let list = evs.data ?? [];
          if (args.name) {
            list = list.filter((e) => e.name.includes(args.name));
          }
          result = { data: list.slice(0, args.limit ?? 25) };
          break;
        }
        case "vein_list_runs": {
          const runs = (await apiJson(`${api}/v1/runs`)) as { data: any[] };
          let list = runs.data ?? [];
          if (args.status) list = list.filter((r) => r.status === args.status);
          if (args.functionId) list = list.filter((r) => r.functionId.includes(args.functionId));
          result = { data: list.slice(0, args.limit ?? 25) };
          break;
        }
        case "vein_inspect_run":
          result = await apiJson(`${api}/v1/runs/${encodeURIComponent(args.runId)}`);
          break;
        case "vein_replay_run":
          result = await apiJson(`${api}/v1/runs/${encodeURIComponent(args.runId)}/replay`, {
            method: "POST",
          });
          break;
        case "vein_replay_failed":
          result = await apiJson(`${api}/v1/scoped/runs/replay-failed`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              functionId: args.functionId === undefined ? "" : args.functionId,
              env: args.env === undefined ? "prod" : args.env,
            }),
          });
          break;
        case "vein_cancel_run":
          if (args.runId) {
            result = await apiJson(`${api}/v1/runs/${encodeURIComponent(args.runId)}/cancel`, {
              method: "POST",
            });
          } else if (args.functionId) {
            result = await apiJson(`${api}/v1/scoped/runs/cancel-fn`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                functionId: args.functionId,
                env: args.env === undefined ? "prod" : args.env,
              }),
            });
          } else {
            throw new Error("Provide either runId or functionId");
          }
          break;
        case "vein_cancel_function":
          result = await apiJson(`${api}/v1/scoped/runs/cancel-fn`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              functionId: args.functionId,
              env: args.env === undefined ? "prod" : args.env,
            }),
          });
          break;
        case "vein_wait_for_run":
          result = await waitForRunTerminal(api, args.runId, args.timeoutMs ?? 15_000);
          break;
        case "vein_trigger_and_wait": {
          const timeoutMs = args.timeoutMs ?? 15_000;
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (args.env) headers["X-Inngest-Env"] = args.env;
          const sent = await apiJson(`${api}/e/${encodeURIComponent(mcpEventKey())}`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: args.name,
              data: args.data ?? {},
              ...(args.id ? { id: args.id } : {}),
            }),
          });
          const eventId = sent?.ids?.[0];
          if (!eventId) {
            result = { sent, runs: [] };
            break;
          }
          const targetEnv = args.env || "prod";
          const deadline = Date.now() + timeoutMs;
          let matched: any[] = [];
          while (Date.now() < deadline) {
            const allRuns = (await apiJson(`${api}/v1/runs`)) as { data: any[] };
            matched = (allRuns.data ?? []).filter(
              (r) => r.eventId === eventId && (!r.env || r.env === targetEnv)
            );
            if (matched.length > 0 && matched.every((r) => TERMINAL_STATUSES.has(r.status))) {
              break;
            }
            if (matched.length === 0 && Date.now() > deadline - timeoutMs + 500) {
              break;
            }
            await new Promise((r) => setTimeout(r, 40));
          }
          const detailed = await Promise.all(
            matched.map((r) => apiJson(`${api}/v1/runs/${encodeURIComponent(r.id)}`))
          );
          result = { eventId, runs: detailed };
          break;
        }
        case "vein_diagnose_run": {
          const run = await apiJson(`${api}/v1/runs/${encodeURIComponent(args.runId)}`);
          const steps: Record<string, unknown> = run.steps ?? {};
          result = {
            runId: run.id ?? args.runId,
            functionId: run.functionId,
            status: run.status,
            attempt: run.attempt,
            maxAttempts: run.maxAttempts,
            error: run.error ?? null,
            output: run.output ?? null,
            completedSteps: Object.entries(steps).map(([id, value]) => ({ id, hasData: value !== null })),
            replayable: run.status === "FAILED" || run.status === "CANCELLED",
            replayHint: `Call vein_replay_run({ runId: "${run.id ?? args.runId}" }) after fixing the handler.`,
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
        case "vein_search_runs":
          result = await apiJson(`${api}/v1/runs/search/${encodeURIComponent(args.query)}`);
          break;
        case "vein_delete_env":
          result = await apiJson(`${api}/v1/envs/${encodeURIComponent(args.env)}`, {
            method: "DELETE",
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
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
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

export async function runMcpStdioServer(baseUrl: string): Promise<void> {
  const proc = (globalThis as any).process;
  let buffer = "";
  proc.stdin.setEncoding("utf8");
  proc.stdin.on("data", async (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        const resp = await handleMcpRequest(req, baseUrl);
        if (resp) {
          proc.stdout.write(JSON.stringify(resp) + "\n");
        }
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
