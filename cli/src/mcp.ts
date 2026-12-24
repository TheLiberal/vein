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
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Run ID to replay" },
      },
    },
  },
  {
    name: "vein_replay_failed",
    description: "Bulk-replay all FAILED runs in the Dead-Letter Queue (optionally scoped to one functionId).",
    inputSchema: {
      type: "object",
      properties: {
        functionId: { type: "string", description: "Optional function ID to scope DLQ replay" },
      },
    },
  },
  {
    name: "vein_cancel_run",
    description: "Cancel a specific run by runId, OR bulk-cancel all active runs for a functionId.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", description: "Single run ID to cancel" },
        functionId: { type: "string", description: "Cancel all active runs for this function ID" },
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
          version: "0.1.0",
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
        data = await fetch(`${api}/health`).then((r) => r.json());
      } else if (uri === "vein://functions") {
        data = await fetch(`${api}/v1/functions`).then((r) => r.json());
      } else if (uri === "vein://runs/failed") {
        const runs = (await fetch(`${api}/v1/runs`).then((r) => r.json())) as { data: any[] };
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
      let result: unknown;
      switch (toolName) {
        case "vein_status":
          result = await fetch(`${api}/health`).then((r) => r.json());
          break;
        case "vein_list_apps":
          result = await fetch(`${api}/v1/apps`).then((r) => r.json());
          break;
        case "vein_list_functions": {
          const all = (await fetch(`${api}/v1/functions`).then((r) => r.json())) as { data: any[] };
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
          result = await fetch(`${api}/api/v1/apps/sync`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: args.url }),
          }).then((r) => r.json());
          break;
        case "vein_send_event":
          result = await fetch(`${api}/e/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: args.name,
              data: args.data ?? {},
              ...(args.id ? { id: args.id } : {}),
              ...(args.user ? { user: args.user } : {}),
            }),
          }).then((r) => r.json());
          break;
        case "vein_list_events": {
          const evs = (await fetch(`${api}/v1/events`).then((r) => r.json())) as { data: any[] };
          let list = evs.data ?? [];
          if (args.name) {
            list = list.filter((e) => e.name.includes(args.name));
          }
          result = { data: list.slice(0, args.limit ?? 25) };
          break;
        }
        case "vein_list_runs": {
          const runs = (await fetch(`${api}/v1/runs`).then((r) => r.json())) as { data: any[] };
          let list = runs.data ?? [];
          if (args.status) list = list.filter((r) => r.status === args.status);
          if (args.functionId) list = list.filter((r) => r.functionId.includes(args.functionId));
          result = { data: list.slice(0, args.limit ?? 25) };
          break;
        }
        case "vein_inspect_run":
          result = await fetch(`${api}/v1/runs/${encodeURIComponent(args.runId)}`).then((r) => r.json());
          break;
        case "vein_replay_run":
          result = await fetch(`${api}/v1/runs/${encodeURIComponent(args.runId)}/replay`, {
            method: "POST",
          }).then((r) => r.json());
          break;
        case "vein_replay_failed":
          result = await fetch(`${api}/v1/runs/replay-failed`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ functionId: args.functionId ?? "" }),
          }).then((r) => r.json());
          break;
        case "vein_cancel_run":
          if (args.runId) {
            result = await fetch(`${api}/v1/runs/${encodeURIComponent(args.runId)}/cancel`, {
              method: "POST",
            }).then((r) => r.json());
          } else if (args.functionId) {
            result = await fetch(`${api}/v1/runs/cancel-fn`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ functionId: args.functionId }),
            }).then((r) => r.json());
          } else {
            throw new Error("Provide either runId or functionId");
          }
          break;
        case "vein_realtime_publish":
          result = await fetch(`${api}/v1/realtime/publish`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              channel: args.channel,
              topic: args.topic,
              data: args.data,
            }),
          }).then((r) => r.json());
          break;
        case "vein_search_runs":
          result = await fetch(
            `${api}/v1/runs/search/${encodeURIComponent(args.query)}`
          ).then((r) => r.json());
          break;
        case "vein_delete_env":
          result = await fetch(
            `${api}/v1/envs/${encodeURIComponent(args.env)}`,
            { method: "DELETE" }
          ).then((r) => r.json());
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
