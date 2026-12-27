import { boundedText, inspect, logs, logPage, runPath } from "./inspection.js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import { controlRequest, executeControl } from "./controls.js";
import { functionPage, registry } from "./functions.js";
import { isCloud } from "./cloud.js";
import { adminHeaders, apiJson as requestJson, listPage, queryString } from "./http.js";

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

const text = { type: "string", pattern: "\\S" };
const target = { ...text, maxLength: 256, pattern: "^(?!\\s)(?!.*\\s$)[^\\x00-\\x1f\\x7f]+$" };
const runId = { type: "string", pattern: "^[a-zA-Z0-9_-]{1,128}$" };
const page = {
  limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
  cursor: { type: "string", pattern: "^[1-9][0-9]{0,18}$" },
  env: target,
};
const action = (...values: string[]) => ({ type: "string", enum: values });
type Fields = Record<string, object>;
function tool(name: string, description: string, properties: Fields, required: string[] = []) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
}

// Keep the top-level schema an object for MCP clients. Each variant rejects
// fields from other actions so a mistyped target cannot widen a bulk write.
function actions(name: string, description: string, variants: [string, Fields, string[]?][]) {
  const fields = Object.assign({}, ...variants.map(([, props]) => props));
  const spec = tool(name, description, { action: action(...new Set(variants.map(([key]) => key))), ...fields }, ["action"]);
  const oneOf = variants.map(([key, props, required = []]) =>
    tool(name, description, { action: { const: key }, ...props }, required).inputSchema);
  return { ...spec, inputSchema: { ...spec.inputSchema, allOf: [{ oneOf }] } };
}

const fn = { functionId: target, env: target };
const TOOLS = [
  tool("vein_status", "Engine health, queue depth, registered apps and Prometheus metrics.", {}),
  actions("vein_functions", "List registrations by search and env, sync an app URL, or pause/resume dispatch by functionId (default env prod).", [
    ["list", { ...page, search: text, compact: { type: "boolean" } }],
    ["sync", { url: text }, ["url"]],
    ["pause", fn, ["functionId"]],
    ["resume", fn, ["functionId"]],
  ]),
  actions("vein_events", "List events by name or send one immediately. Use the returned event ID with vein_runs.", [
    ["list", { ...page, name: text, compact: { type: "boolean", default: true } }],
    ["send", { name: text, data: { type: "object" }, user: { type: "object" }, id: text, env: target }, ["name"]],
  ]),
  tool("vein_runs", "List or search runs. Filter by status, functionId, eventId, env or query. Pass nextCursor as cursor.", {
    ...page, query: text, functionId: text, eventId: text,
    status: action("QUEUED", "RUNNING", "SLEEPING", "WAITING", "DEBOUNCING", "BATCHING", "COMPLETED", "FAILED", "CANCELLED"),
  }),
  tool("vein_run", "Inspect a run. Summary is the default. Step requires stepId. Logs support stepId, search, level and cursor. Full includes payloads. Responses capped at 24 KiB.", {
    runId, view: action("summary", "step", "logs", "full"), stepId: text,
    stepOffset: { type: "integer", minimum: 0 }, search: text, level: action("debug", "info", "warn", "error"),
    cursor: page.cursor, limit: { type: "integer", minimum: 1, maximum: 200 },
  }, ["runId"]),
  actions("vein_run_action", "Execute immediately. Replay by runId or failed:true (optional functionId/env), cancel by runId or functionId, or rewind from stepId inclusive. Effects may repeat.", [
    ["replay", { runId }, ["runId"]],
    ["replay", { failed: { const: true }, ...fn }, ["failed"]],
    ["cancel", { runId }, ["runId"]],
    ["cancel", fn, ["functionId"]],
    ["rewind", { runId, stepId: target, env: target }, ["runId", "stepId"]],
  ]),
  actions("vein_envs", "List Cloud inventory or locally registered environments. Delete a non-production env and cancel active runs.", [
    ["list", {}], ["delete", { env: target }, ["env"]],
  ]),
  tool("vein_realtime", "Publish data to a channel and topic immediately.", { channel: text, topic: text, data: {} }, ["channel", "topic", "data"]),
];

const ajv = new Ajv({ ownProperties: true });
const validators = new Map(TOOLS.map(tool => [tool.name, ajv.compile<Record<string, any>>(tool.inputSchema)]));

function validateCall(name: string, args: Record<string, any>): string | undefined {
  const validate = validators.get(name);
  if (!validate) return "Unknown tool";
  if (!validate(args)) return ajv.errorsText(validate.errors, { dataVar: "arguments" });
  if (args.cursor && BigInt(args.cursor) > 9223372036854775807n) return "Invalid cursor";
  if (args.env === "." || args.env === "..") return "Invalid environment";
  if (name === "vein_events" && args.action === "send" && args.env && !/^[ -~]+$/.test(args.env)) return "Expected printable ASCII environment";
  if (name === "vein_functions" && args.action === "sync") {
    try {
      if (!["http:", "https:"].includes(new URL(args.url).protocol)) return "Expected HTTP(S) URL";
    } catch { return "Invalid app URL"; }
  }
  if (name === "vein_run") {
    const view = args.view ?? "summary";
    if (view === "step" && !args.stepId) return "Step view requires stepId";
    if (args.stepId && view !== "step" && view !== "logs") return "stepId requires step or logs view";
    if (view !== "logs" && ["level", "search", "limit", "cursor"].some(k => k in args)) return "Log filters require logs view";
    if (view !== "summary" && "stepOffset" in args) return "stepOffset requires summary view";
  }
  if (name === "vein_envs" && args.action === "delete" && args.env === "prod") return "Cannot delete prod";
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
    description: "First 25 compact registrations. Continue with vein_functions.",
  },
  {
    uri: "vein://runs/failed",
    name: "Dead-Letter Queue (Failed Runs)",
    mimeType: "application/json",
    description: "Latest 100 failed runs. Continue with vein_runs and status FAILED.",
  },
];

function mcpEventKey(api: string): string {
  if (isCloud(api)) return "cloud";
  const env = (globalThis as any).process?.env ?? {};
  return env.VEIN_EVENT_KEY || env.INNGEST_EVENT_KEY || "mcp";
}

const offlineTools = TOOLS.filter(t => t.name === "vein_runs" || t.name === "vein_run");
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
    return { jsonrpc: "2.0", id, result: { tools: snapshot ? offlineTools : TOOLS } };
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
          ...(first.nextCursor && { next: { name: "vein_functions", arguments: { action: "list", compact: true, cursor: first.nextCursor } } }),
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
    const args = req.params?.arguments === undefined ? {} : req.params.arguments;
    if (snapshot && !offlineTools.some(t => t.name === toolName))
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "Unsupported offline operation" } };
    if (snapshot && args?.view === "logs")
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "Log pages require a live engine" } };
    const invalid = validateCall(toolName, args);
    if (invalid) return { jsonrpc: "2.0", id, error: { code: -32602, message: invalid } };
    try {
      const post = (path: string, body?: unknown) => apiJson(api + path, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const { action, ...params } = args;
      let result: unknown;
      const offline = snapshot ? (await import("./snapshot.js")).inspectSnapshot(snapshot, args) : undefined;
      switch (toolName) {
        case "vein_status": {
          const [health, apps, res] = await Promise.all([
            apiJson(api + "/health"), apiJson(api + "/v1/apps"),
            fetch(api + "/metrics", { headers: adminHeaders(api), redirect: "error", signal }),
          ]);
          if (!res.ok) throw new Error(`HTTP ${res.status} from /metrics`);
          if (!Array.isArray(apps?.data)) throw Error("Invalid app registry");
          const metrics: Record<string, number> = {};
          for (const line of (await res.text()).split("\n")) {
            if (!line || line.startsWith("#")) continue;
            const [key, value] = line.trim().split(/\s+/);
            if (key && value) metrics[key] = Number(value);
          }
          // Health also counts sleeping and waiting runs in its queue.
          const queueDepth = metrics['vein_runs_total{status="queued"}'] ?? health.runs?.queued;
          result = { health, queueDepth, metrics, apps: apps.data.map((app: Record<string, any>) => {
            if (!app || typeof app !== "object" || Array.isArray(app)) throw Error("Invalid app registration");
            return { ...app, sdk: app.sdk || app.sdkVersion, sdkVersion: app.sdkVersion || app.sdk };
          }) };
          break;
        }
        case "vein_functions":
          if (action === "list") result = await functionPage(api, params, signal);
          else if (action === "sync") result = await post("/api/v1/apps/sync", params);
          else result = await executeControl(api, controlRequest(action, args.functionId, args.env), signal);
          break;
        case "vein_events":
          if (action === "list") {
            result = await listPage(api + "/v1/events?" + queryString({ limit: 25, ...params, compact: String(params.compact ?? true) }), signal);
          } else {
            const { env, ...event } = params;
            result = await apiJson(api + "/e/" + encodeURIComponent(mcpEventKey(api)), {
              method: "POST", headers: { "Content-Type": "application/json", ...(env && { "X-Inngest-Env": env }) },
              body: JSON.stringify({ data: {}, ...event }),
            });
          }
          break;
        case "vein_runs":
          result = offline ?? await listPage(api + "/v1/runs?" + queryString({ limit: 25, ...params, compact: "true" }), signal);
          break;
        case "vein_run":
          if (args.view === "logs") result = logPage(await logs(api, args, signal));
          else if (args.view === "full") result = offline ?? await apiJson(api + runPath(args.runId));
          else if (args.view === "step") result = offline ? inspect(offline, args) : await apiJson(api + runPath(args.runId, args.stepId));
          else result = inspect(offline ?? await apiJson(api + runPath(args.runId) + "?compact=true"), { ...args, compact: true });
          break;
        case "vein_run_action":
          if (action === "rewind") {
            result = await executeControl(api, controlRequest(action, args.runId, args.env, args.stepId), signal);
          } else if (args.runId) {
            result = await post(`/v1/runs/${args.runId}/${action}`);
          } else {
            result = await post(action === "replay" ? "/v1/bulk/replay-failed" : "/v1/bulk/cancel-fn",
              { functionId: args.functionId, env: args.env });
          }
          break;
        case "vein_envs":
          if (action === "delete") result = await post("/v1/bulk/delete-env", params);
          else if (isCloud(api)) result = await apiJson(api + "/v1/envs");
          else {
            const [functions, apps] = await Promise.all([registry(api, signal), apiJson(api + "/v1/apps")]);
            const names = new Set([...functions, ...apps.data].map(row => row.env ?? "prod"));
            result = { data: [...names].sort().map(env => ({ env })) };
          }
          break;
        case "vein_realtime":
          result = await post("/v1/realtime/publish", params);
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
          content: [{ type: "text", text: toolName === "vein_run" ? boundedText(result) : JSON.stringify(result, null, 2) }],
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
