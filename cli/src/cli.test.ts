import { createConnection } from "node:net";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleMcpRequest } from "./mcp.js";

let URL: string;
let tempDir: string;
let proc: ReturnType<typeof Bun.spawn>;

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "vein-mcp-"));
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  URL = probe.url.origin;
  probe.stop(true);
  const binPath = join(import.meta.dir, "../../bin/vein");
  proc = Bun.spawn([binPath, "--port", String(port), "--db", join(tempDir, "mcp.db"), "--poll-ms", "20"]);
  for (let i = 0; i < 60; i++) {
    if (proc.exitCode !== null) throw new Error(`Engine exited at startup (${proc.exitCode})`);
    try {
      if ((await fetch(`${URL}/health`)).ok) return;
    } catch {}
    await Bun.sleep(50);
  }
  throw new Error("Engine did not become ready");
});

afterAll(async () => {
  proc?.kill();
  await proc?.exited;
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Vein MCP Server", () => {
  test("initialize, tools/list, resources/list, and live tool calls", async () => {
    const init = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, URL);
    expect(init?.result.serverInfo.name).toBe("vein-mcp");

    const tools = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, URL);
    expect(tools?.result.tools.length).toBe(23);

    const metrics = await handleMcpRequest(
      { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "vein_metrics", arguments: {} } },
      URL
    );
    const metricsParsed = JSON.parse(metrics?.result.content[0].text);
    expect(metricsParsed.metrics.vein_up).toBe(1);

    const status = await handleMcpRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "vein_status", arguments: {} } },
      URL
    );
    const parsed = JSON.parse(status?.result.content[0].text);
    expect(parsed.engine).toBe("vein");
    expect(parsed.language).toBe("blood");

    const sent = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "vein_send_event", arguments: { name: "mcp/ping", data: { ok: true } } },
      },
      URL
    );
    const sentParsed = JSON.parse(sent?.result.content[0].text);
    expect(sentParsed.ids.length).toBe(1);

    const res = await handleMcpRequest(
      { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "vein://status" } },
      URL
    );
    expect(res?.result.contents[0].mimeType).toBe("application/json");
  });
});

function call(name: string, args: unknown, url = URL) {
  return handleMcpRequest({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name, arguments: args } }, url);
}

async function result(name: string, args: unknown, url = URL) {
  const reply = await call(name, args, url);
  if (!reply?.result || reply.result.isError) throw new Error(JSON.stringify(reply));
  return JSON.parse(reply.result.content[0].text);
}

test("schema and confirmation failures are invalid params before any HTTP request", async () => {
  for (const [name, args] of [
    ["pause_function", { functionId: "x" }],
    ["pause_function", { functionId: " x", confirm: true }],
    ["resume_function", { functionId: "x", confirm: true, dryRun: true }],
    ["resume_function", { functionId: "x", env: "dev", extra: true, confirm: true }],
    ["rewind_run", { runId: "x", confirm: true }],
    ["rewind_run", { runId: "../run", stepId: "x", confirm: true }],
    ["rewind_run", { runId: "run", stepId: " ", dryRun: true }],
    ["rewind_run", { runId: "run", stepId: "s", confirm: "true" }],
    ["replay_failed", { functionId: 123, confirm: true }],
    ["replay_failed", { functionID: "typo", confirm: true }],
    ["replay_failed", { functionId: " ", confirm: true }],
    ["replay_failed", { env: null, confirm: true }],
    ["replay_failed", { confirm: "true" }],
    ["replay_failed", {}],
    ["delete_env", { env: "preview" }],
    ["delete_env", { env: "prod", confirm: true }],
    ["cancel_function", { functionId: "x", confirm: true, dryRun: true }],
    ["cancel_run", { functionId: "x" }],
    ["cancel_run", { functionId: "x", runId: "y", confirm: true }],
    ["inspect_run", { runId: "\t " }],
    ["inspect_run", {}],
    ["list_functions", { limit: 0 }],
    ["list_functions", { limit: 101 }],
    ["list_functions", { limit: 1.5 }],
    ["list_functions", { cursor: "0" }],
    ["list_functions", { cursor: 1 }],
    ["list_functions", { cursor: "1x" }],
    ["list_functions", { compact: "true" }],
    ["list_functions", { typo: true }],
    ["send_event", { name: "x", env: "dev\n" }],
    ["send_event", { name: "x", env: "café" }],
    ["list_runs", { status: "done" }],
    ["list_runs", { limit: 1.5 }],
    ["list_runs", { cursor: "0" }],
    ["list_runs", { limit: 101 }],
    ["list_events", { limit: NaN }],
    ["trigger_and_wait", { name: "x", timeoutMs: -1 }],
    ["trigger_and_wait", { name: "x", env: "café" }],
    ["trigger_and_wait", { name: "x", env: "プレ" }],
    ["trigger_and_wait", { name: "x", env: "a\tb" }],
    ["send_event", { name: "x", data: [] }],
    ["sync_app", { url: "file:///tmp/x" }],
    ["status", []],
    ["status", null],
  ] as const) {
    expect((await call("vein_" + name, args, "http://127.0.0.1:1"))?.error?.code).toBe(-32602);
  }
});

test("filtered run and event pages reach older rows, omit payloads and keep inspect traces", async () => {
  const db = new Database(join(tempDir, "mcp.db"));
  try {
    db.exec("PRAGMA busy_timeout=2000");
    db.transaction(() => {
      for (let i = 0; i < 106; i++) {
        const name = i < 3 ? "old / %" : "recent";
        db.run("INSERT INTO events(id,name,ts_ms,raw_json,received_at_ms) VALUES(?,?,?,'{}',?)", [String(i), name, Date.now(), Date.now()]);
        db.run("INSERT INTO runs(id,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,created_at_ms,steps_json) VALUES(?,?,'connect://',?,'{}','[]',?,0,?,?)",
          [String(i), name, String(i), i < 3 ? "FAILED" : "COMPLETED", Date.now(), '{"memo":"large"}']);
      }
    })();
  } finally { db.close(); }
  for (const [tool, filters] of [
    ["vein_list_runs", { functionId: "old / %", status: "FAILED" }],
    ["vein_search_runs", { query: "old / %" }],
    ["vein_list_events", { name: "old / %" }],
  ] as const) {
    const first = await result(tool, { ...filters, limit: 2 });
    expect(first.data.map((r: any) => r.id)).toEqual(["2", "1"]);
    expect(first.data[0]).not.toHaveProperty("steps");
    expect(first.data[0]).not.toHaveProperty("data");
    expect(first.data[0]).not.toHaveProperty("output");
    const last = await result(tool, { ...filters, limit: 2, cursor: first.nextCursor });
    expect(last.data.map((r: any) => r.id)).toEqual(["0"]);
    expect(last.nextCursor).toBeNull();
  }
  expect((await result("vein_inspect_run", { runId: "1" })).steps.memo).toBe("large");
  for (const path of ["/v1/runs?status=FAILED", "/v1/runs/search/old?compact=false"]) {
    const full = await fetch(URL + path).then(r => r.json()) as any;
    expect(full.data[0].steps).toEqual({ memo: "large" });
  }
  for (const path of ["/v1/runs/replay-failed", "/v1/bulk/replay-failed", "/v1/preview/replay-failed"]) {
    for (const body of ['{"functionId":123}', '{"functionId":null}', '{"functionId":" "}', '{"env":false}', '[]', '{', '{"functionID":"x"}', new Uint8Array([255])]) {
      expect((await fetch(URL + path, { method: "POST", body })).status).toBe(400);
    }
    if (path !== "/v1/runs/replay-failed") {
      for (const body of ["", '{"functionId":""}']) {
        expect((await fetch(URL + path, { method: "POST", body })).status).toBe(400);
      }
    }
  }
  const scope = { functionId: "old / %" };
  expect((await result("vein_replay_failed", { ...scope, dryRun: true })).affectedRuns).toBe(3);
  expect((await result("vein_replay_failed", { ...scope, confirm: true })).count).toBe(3);
  expect((await result("vein_cancel_function", { ...scope, dryRun: true })).affectedRuns).toBe(3);
  expect((await result("vein_cancel_run", { ...scope, confirm: true })).count).toBe(3);
});

test("preview and execution distinguish missing targets and existing event-only environments", async () => {
  for (const [tool, args] of [
    ["vein_replay_failed", { functionId: "missing" }],
    ["vein_cancel_function", { functionId: "missing" }],
    ["vein_delete_env", { env: "missing" }],
  ] as const) {
    for (const guard of [{ dryRun: true }, { confirm: true }]) {
      expect((await call(tool, { ...args, ...guard }))?.result.content[0].text).toContain("HTTP 404");
    }
  }
  for (const name of ["inspect_run", "replay_run", "cancel_run"]) {
    expect((await call("vein_" + name, { runId: "missing" }))?.result.content[0].text).toContain("HTTP 404");
  }
  const env = "feature/foo +42";
  await fetch(URL + "/e/test", { method: "POST", headers: { "X-Inngest-Env": env }, body: '{"name":"example"}' });
  expect((await result("vein_delete_env", { env, dryRun: true })).dryRun).toBe(true);
  expect((await result("vein_delete_env", { env, confirm: true })).status).toBe("deleted");
  expect((await call("vein_delete_env", { env, confirm: true }))?.result.isError).toBe(true);
});

test("trigger waits past 500ms, reads subsequent pages and reports timeout", async () => {
  let start = 0;
  const server = Bun.serve({ port: 0, fetch(req) {
    const url = new globalThis.URL(req.url);
    if (req.method === "POST") {
      start = Date.now();
      return Response.json({ ids: ["ev"] });
    }
    if (url.pathname !== "/v1/runs") return Response.json({ id: url.pathname.split("/").pop(), steps: {}, status: "COMPLETED" });
    if (Date.now() - start < 620 || url.searchParams.get("eventId") !== "ev") return Response.json({ data: [], nextCursor: null });
    const first = !url.searchParams.has("cursor");
    return Response.json({ data: [{ id: first ? "2" : "1", status: "COMPLETED", env: "prod", eventId: "ev" }], nextCursor: first ? "2" : null });
  } });
  try {
    const run = (timeoutMs: number) => result("vein_trigger_and_wait", { name: "slow", id: "ev", timeoutMs }, server.url.href);
    expect((await run(100)).timedOut).toBe(true);
    expect((await run(2000)).runs.map((r: any) => r.id)).toEqual(["2", "1"]);
  } finally { server.stop(true); }
});

test("secondary batch events find their original run", async () => {
  const app = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true }) });
  try {
    const registered = await fetch(URL + "/fn/register", {
      method: "POST",
      body: JSON.stringify({
        appName: "batch-test", url: app.url.href,
        functions: [{ id: "batch-test-fn", triggers: [{ event: "batch/start" }], batchEvents: { maxSize: 2, timeout: "5s" } }],
      }),
    });
    expect(registered.status).toBe(200);
    await result("vein_send_event", { name: "batch/start", id: "primary" });
    const data = await result("vein_trigger_and_wait", { name: "batch/start", id: "secondary", timeoutMs: 2000 });
    expect(data.timedOut).toBe(false);
    expect(data.runs[0].eventId).toBe("primary");
    const registrations = await fetch(URL + "/v1/functions").then(r => r.json());
    const batch = registrations.data.find((f: any) => f.id === "batch-test-fn");
    expect((await result("vein_list_functions", { search: "batch-test-fn" })).data[0]).toEqual(batch);
    if (batch.batchEvents !== undefined) expect(batch.batchEvents.maxSize).toBe(2);
    const runs = await fetch(URL + "/v1/runs?functionId=batch-test-fn&limit=25&compact=true").then(r => r.json());
    expect(await result("vein_list_runs", { functionId: "batch-test-fn" })).toEqual(runs);
    const detail = await fetch(URL + "/v1/runs/" + data.runs[0].id).then(r => r.json());
    expect(await result("vein_inspect_run", { runId: data.runs[0].id })).toEqual(detail);
    if (detail.stepTelemetry !== undefined) {
      expect(runs.data[0].stepTelemetry).toEqual(detail.stepTelemetry);
      expect(runs.data[0].runKind).toBe(detail.runKind);
    }
    expect(data.runs[0].status).toBe("COMPLETED");
  } finally { app.stop(true); }
});

test("wait deadlines interrupt slow requests, including final trace retrieval", async () => {
  const server = Bun.serve({ port: 0, async fetch(req) {
    if (req.method === "POST") return Response.json({ ids: ["x"] });
    if (req.url.includes("runs?")) return Response.json({ nextCursor: null, data: [{ id: "x", status: "COMPLETED" }] });
    await Bun.sleep(500);
    return Response.json({ status: "COMPLETED" });
  } });
  try {
    for (const [tool, args] of [["vein_wait_for_run", { runId: "x" }], ["vein_trigger_and_wait", { name: "x", id: "x" }]] as const) {
      const reply = await result(tool, { ...args, timeoutMs: 60 }, server.url.href);
      expect(reply.timedOut).toBe(true);
      if (tool === "vein_trigger_and_wait") expect(reply.runs[0].id).toBe("x");
    }
  } finally { server.stop(true); }
});

test("legacy engines cannot receive mutations on endpoints that discard scope", async () => {
  const server = Bun.serve({ port: 0, fetch(req) {
    if (req.url.includes("/v1/bulk/")) return new Response("unknown route", { status: 404 });
    return Response.json({ data: [] });
  } });
  try {
    for (const name of ["vein_replay_failed", "vein_cancel_function", "vein_delete_env", "vein_list_runs"]) {
      const args = name === "vein_list_runs" ? { status: "FAILED" }
        : { env: "preview", confirm: true, ...(name === "vein_delete_env" ? {} : { functionId: "demo" }) };
      expect((await call(name, args, server.url.href))?.result.isError).toBe(true);
    }
  } finally { server.stop(true); }
});

test("diagnosis separates failed invocations from completed steps", async () => {
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ steps: { ok: false, invoke: { error: { message: "missing function" } } } }) });
  try {
    const diagnosis = await result("vein_diagnose_run", { runId: "x" }, server.url.href);
    expect(diagnosis.completedSteps).toEqual([{ id: "ok", hasData: true }]);
    expect(diagnosis.failedSteps[0].id).toBe("invoke");
  } finally { server.stop(true); }
});

test("trigger timeout preserves active run IDs for follow-up", async () => {
  const running = { id: "in-flight", status: "RUNNING", eventId: "e", env: "prod" };
  const server = Bun.serve({ port: 0, fetch(req) {
    return Response.json(req.method === "POST" ? { ids: ["e"] } : { data: [running], nextCursor: null });
  } });
  try {
    const reply = await result("vein_trigger_and_wait", { name: "work", id: "e", timeoutMs: 150 }, server.url.href);
    expect(reply.timedOut).toBe(true);
    expect(reply.runs).toEqual([running]);
  } finally { server.stop(true); }
});

test("trigger preflights read compatibility and preserves the event ID on later HTTP errors", async () => {
  let sent = 0;
  let legacy = true;
  const server = Bun.serve({ port: 0, fetch(req) {
    if (req.method === "POST") {
      sent++;
      return Response.json({ ids: ["accepted"] });
    }
    if (legacy) return Response.json({ data: [] });
    if (sent) return new Response("denied", { status: 401 });
    return Response.json({ data: [], nextCursor: null });
  } });
  try {
    expect((await call("vein_trigger_and_wait", { name: "work", id: "accepted" }, server.url.href))?.result.isError).toBe(true);
    expect(sent).toBe(0);
    legacy = false;
    const reply = await result("vein_trigger_and_wait", { name: "work", id: "accepted" }, server.url.href);
    expect(sent).toBe(1);
    expect(reply.acknowledged).toBe(true);
    expect(reply.eventId).toBe("accepted");
    expect(reply.waitError).toContain("HTTP 401");
  } finally { server.stop(true); }
});

test("fan-out trace reads overlap with bounded concurrency and preserve order", async () => {
  const data = Array.from({ length: 25 }, (_, i) => ({ id: String(i), status: "COMPLETED" }));
  let active = 0, peak = 0;
  const server = Bun.serve({ port: 0, async fetch(req) {
    if (req.method === "POST") return Response.json({ ids: ["ev"] });
    if (req.url.includes("runs?")) return Response.json({ data, nextCursor: null });
    const index = Number(req.url.split("/").pop());
    peak = Math.max(peak, ++active);
    await Bun.sleep(index % 2 ? 5 : 20);
    active--;
    return Response.json({ ...data[index], steps: {} });
  } });
  try {
    const reply = await result("vein_trigger_and_wait", { name: "work", id: "ev" }, server.url.href);
    expect(reply.timedOut).toBe(false);
    expect(reply.runs.map((r: any) => r.id)).toEqual(data.map(r => r.id));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  } finally { server.stop(true); }
});

test("trigger rechecks run state when a failed run is replayed during trace retrieval", async () => {
  let detailReads = 0;
  const server = Bun.serve({ port: 0, fetch(req) {
    if (req.method === "POST") return Response.json({ ids: ["ev"] });
    if (req.url.includes("runs?")) return Response.json({ data: [{ id: "run", status: "FAILED" }], nextCursor: null });
    return Response.json({ id: "run", status: ++detailReads === 1 ? "QUEUED" : "COMPLETED" });
  } });
  try {
    const reply = await result("vein_trigger_and_wait", { name: "work", id: "ev", timeoutMs: 2000 }, server.url.href);
    expect(reply.timedOut).toBe(false);
    expect(reply.runs[0].status).toBe("COMPLETED");
    expect(detailReads).toBe(2);
  } finally { server.stop(true); }
});

test("only legacy replay accepts the released client's empty scope convention", async () => {
  const db = new Database(join(tempDir, "mcp.db"));
  try {
    db.exec("PRAGMA busy_timeout=2000");
    for (const [index, body] of ["", '{"functionId":""}'].entries()) {
      const env = "old-client-" + index;
      db.run("INSERT INTO runs(id,env,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,created_at_ms) VALUES(?,?,?,'connect://','e','{}','[]','FAILED',0,?)",
        [env, env, "old-client", Date.now()]);
      const reply = await fetch(URL + "/v1/runs/replay-failed", { method: "POST", headers: { "X-Inngest-Env": env }, body });
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ status: "replayed", count: 1 });
    }
  } finally { db.close(); }
});

test("reused event IDs never return historical primary or secondary batch runs", async () => {
  const app = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true }) });
  const db = new Database(join(tempDir, "mcp.db"));
  try {
    db.exec("PRAGMA busy_timeout=2000");
    const reg = await fetch(URL + "/fn/register", {
      method: "POST",
      body: JSON.stringify({
        appName: "reuse", url: app.url.href,
        functions: [{ id: "reuse-fn", triggers: [{ event: "reuse/batch" }], batchEvents: { maxSize: 2, timeout: "5s" } }],
      }),
    });
    expect(reg.status).toBe(200);
    await result("vein_send_event", { name: "reuse/batch", id: "reuse-a" });
    const first = await result("vein_trigger_and_wait", { name: "reuse/batch", id: "reuse-b", timeoutMs: 2000 });
    expect(first.runs[0].status).toBe("COMPLETED");
    for (const id of ["reuse-a", "reuse-b"]) {
      const duplicate = await result("vein_trigger_and_wait", { name: "reuse/batch", id, timeoutMs: 1000 });
      expect(duplicate.runs[0].id).toBe(first.runs[0].id);
      db.run("UPDATE events SET received_at_ms = ? WHERE env='prod' AND id=?", [Date.now() - 86401000, id]);
      const reused = await result("vein_trigger_and_wait", { name: "reuse/no-listeners", id, timeoutMs: 180 });
      expect(reused).toMatchObject({ timedOut: false, matchedFunctions: 0, acknowledged: true });
      expect(reused.runs).toEqual([]);
    }
  } finally { db.close(); app.stop(true); }
});

test("preflight and POST timeouts distinguish unsent from uncertain delivery", async () => {
  for (const phase of ["preflight", "post", "disconnect"]) {
    let postedId: string | undefined;
    const server = Bun.serve({ port: 0, async fetch(req) {
      if (req.method === "POST") {
        postedId = (await req.json() as any).id;
        if (phase === "disconnect") server.stop(true);
        await Bun.sleep(400);
        return Response.json({ ids: [postedId] });
      }
      if (phase === "preflight") await Bun.sleep(400);
      return Response.json({ data: [], nextCursor: null });
    } });
    try {
      const reply = await result("vein_trigger_and_wait", { name: "work", timeoutMs: 150 }, server.url.href);
      expect(reply.eventId).toBeTruthy();
      if (phase !== "disconnect") expect(reply.timedOut).toBe(true);
      if (phase === "preflight") {
        expect(postedId).toBeUndefined();
        expect(reply.acknowledged).toBe(false);
      } else {
        expect(reply.eventId).toBe(postedId);
        expect(reply.acknowledged).toBe("unknown");
      }
    } finally { server.stop(true); }
  }
});

test("trigger reports rejected POSTs as tool errors and retains IDs for uncertain responses", async () => {
  let status = 401;
  let postedId = "";
  const server = Bun.serve({ port: 0, async fetch(req) {
    if (req.method !== "POST") return Response.json({ data: [], nextCursor: null });
    postedId = (await req.json() as any).id;
    return Response.json(status === 200 ? { ids: ["mismatch"] } : { error: "rejected" }, { status });
  } });
  try {
    for (status of [400, 401, 403, 429]) {
      const reply = await call("vein_trigger_and_wait", { name: "work" }, server.url.href);
      expect(reply?.result.isError).toBe(true);
      expect(reply?.result.content[0].text).toContain(`HTTP ${status}`);
      expect(reply?.result.content[0].text).toContain(postedId);
    }
    for (status of [408, 503, 200]) {
      const reply = await result("vein_trigger_and_wait", { name: "work" }, server.url.href);
      expect(reply.acknowledged).toBe("unknown");
      expect(reply.eventId).toBe(postedId);
    }
  } finally { server.stop(true); }
});

test("upgrade backfills large batch history without linking prior occurrences of identical JSON", async () => {
  const path = join(tempDir, "upgrade.db");
  const source = new Database(join(tempDir, "mcp.db"));
  try {
    source.run("VACUUM INTO ?", [path]);
  } finally { source.close(); }
  const db = new Database(path);
  const now = Date.now();
  const old = now - 86401000;
  try {
    db.exec("DROP TABLE event_runs; DELETE FROM runs; DELETE FROM events;");
    db.transaction(() => {
      const insertEvent = db.prepare("INSERT INTO events(id,name,ts_ms,raw_json,received_at_ms) VALUES(?,'demo',1,?,?)");
      const insertRun = db.prepare("INSERT INTO runs(id,fn_id,app_url,event_id,event_json,events_json,batch_count,debounce_key,status,run_after_ms,created_at_ms) VALUES(?,'demo','connect://',?,?,?,?,?,'COMPLETED',0,?)");
      // A dense array exceeds json_each's node budget despite fitting in 4 MiB.
      const zeros = Array(100_000).fill(0);
      const dense = Array.from({ length: 20 }, (_, i) => {
        const id = "dense" + i;
        const raw = JSON.stringify({ id, data: { nested: ['}\\"{', zeros] } });
        insertEvent.run(id, raw, now);
        return raw;
      });
      insertRun.run("dense-batch", "dense0", dense[0], '[' + dense.join(',') + ']', dense.length, "", now);
      // Secondary payloads alone exceed bsqlite's 128 MiB retained-result limit.
      const payload = "x".repeat(16 * 1024);
      for (let i = 0; i < 8193; i++) {
        const primary = JSON.stringify({ id: 'a' + i, ts: 1 });
        const secondary = JSON.stringify({ id: 'b' + i, ts: 1, payload });
        insertEvent.run("a" + i, primary, now);
        insertEvent.run("b" + i, secondary, now);
        insertRun.run("batch" + i, "a" + i, primary, `[${primary},${secondary}]`, 2, "", now);
        if (!i) {
          const dayBefore = now - 25 * 3600000;
          // The old batch sealed before ID reuse, but dispatched afterwards.
          const reused = JSON.stringify({ id: "reused", ts: 1 });
          insertEvent.run("reused", reused, now);
          for (const id of ["late-dispatch", "throttled"]) {
            insertRun.run(id, "a0", primary, `[${primary},${reused}]`, 2, "", dayBefore);
          }
          db.run("UPDATE runs SET started_at_ms = ?, run_after_ms = ? WHERE id = 'late-dispatch'", [now + 10, dayBefore + 100]);
          db.run("UPDATE runs SET status = 'QUEUED', run_after_ms = ? WHERE id = 'throttled'", [now + 20]);
          insertRun.run("new-occurrence", "reused", reused, `[${reused}]`, 1, "", now);
          insertRun.run("long-batch", "a0", primary, `[${primary},${secondary}]`, 2, "", dayBefore);
          insertRun.run("long-debounce", "a0", primary, `[${primary}]`, 1, "key", dayBefore);
          db.run("UPDATE runs SET started_at_ms = ? WHERE id IN ('long-batch','long-debounce')", [now + 100]);
          for (const id of ["sealed-old", "sealed-current", "open-batch"]) {
            insertRun.run(id, "a0", primary, `[${primary},${secondary}]`, 2, "", dayBefore);
            db.run("UPDATE runs SET status = ?, run_after_ms = ? WHERE id = ?",
              [id === "open-batch" ? "BATCHING" : "QUEUED", id === "sealed-current" ? now : dayBefore + 100, id]);
          }
          insertRun.run("old-batch", "a0", primary, `[${primary},${secondary}]`, 2, "", old);
          insertRun.run("old-debounce", "a0", primary, `[${primary}]`, 1, "key", old);
          insertRun.run("overdue", "a0", primary, `[${primary}]`, 1, "key", dayBefore);
          db.run("UPDATE runs SET status = 'DEBOUNCING', run_after_ms = ?, debounce_deadline_ms = ? WHERE id = 'overdue'", [now - 1000, now - 1000]);
          insertRun.run("replayed-batch", "a0", primary, `[${primary},${secondary}]`, 2, "", old);
          insertRun.run("replayed-debounce", "a0", primary, `[${primary}]`, 1, "key", old);
          db.run("UPDATE runs SET started_at_ms = ?, replay_count = 1 WHERE id LIKE 'replayed-%'", [now + 100]);
          insertRun.run("empty-key", "a0", primary, `[${primary}]`, 1, "", now - 50);
          db.run("UPDATE runs SET debounce_deadline_ms = ? WHERE id = 'empty-key'", [now + 500]);
          insertRun.run("current-debounce", "a0", primary, `[${primary}]`, 1, "key", now - 50);
          // Independent listeners can legitimately share the same event.
          db.run("UPDATE runs SET fn_id = id WHERE id NOT IN ('late-dispatch','throttled','new-occurrence')");
        }
      }
    })();
  } finally { db.close(); }
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const base = probe.url.origin;
  const port = String(probe.port);
  probe.stop(true);
  const child = Bun.spawn([join(import.meta.dir, "../../bin/vein"), "--port", port, "--db", path]);
  try {
    for (let i = 0; i < 1200; i++) {
      if (child.exitCode !== null) throw new Error("Upgrade failed");
      try { if ((await fetch(base + "/health")).ok) break; } catch {}
      await Bun.sleep(50);
    }
    const ids = async (id: string) => {
      const page: any = await fetch(base + "/v1/runs?env=prod&eventId=" + id).then(r => r.json());
      return page.data.map((r: any) => r.id).sort();
    };
    expect(await ids("reused")).toEqual(["new-occurrence"]);
    expect(await ids("dense19")).toEqual(["dense-batch"]);
    expect(await ids("a8192")).toEqual(["batch8192"]);
    expect(await ids("b8192")).toEqual(["batch8192"]);
    expect(await ids("b0")).toEqual(["batch0", "long-batch", "open-batch", "sealed-current"]);
    expect(await ids("a0")).toEqual(["batch0", "current-debounce", "empty-key", "long-debounce", "overdue"]);
  } finally { child.kill(); await child.exited; }
}, 90000);

test("undecodable and empty environment headers never fall back to prod", async () => {
  for (const env of ["caf\xe9", ""]) {
    const body = '{"name":"invalid/scope"}';
    const response = await new Promise<string>((resolve, reject) => {
      const conn = createConnection(Number(new globalThis.URL(URL).port), "127.0.0.1", () => {
        conn.write(`POST /e/test HTTP/1.1\r\nHost: localhost\r\nX-Inngest-Env: ${env}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`, "latin1");
      });
      let raw = "";
      conn.on("data", bytes => { raw += bytes; });
      conn.on("end", () => resolve(raw));
      conn.on("error", reject);
      conn.setTimeout(3000, () => conn.destroy(new Error("Missing HTTP response")));
    });
    expect(response).toMatch(/^HTTP\/1\.1 400/);
  }
  expect((await result("vein_list_events", { name: "invalid/scope" })).data).toEqual([]);
});

test("retention prunes multiple pages of expired runs and links while keeping failures and recent runs", async () => {
  const path = join(tempDir, "retention.db");
  const source = new Database(join(tempDir, "mcp.db"));
  try { source.run("VACUUM INTO ?", [path]); } finally { source.close(); }
  const db = new Database(path);
  try {
    db.exec(`
      DELETE FROM event_runs;
      DELETE FROM runs;
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 4100)
      INSERT INTO runs(id,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,created_at_ms,ended_at_ms)
      SELECT 'r'||i,'demo','connect://','ev','{}','[]',
        CASE WHEN i = 2 THEN 'FAILED' WHEN i % 2 = 0 THEN 'CANCELLED' ELSE 'COMPLETED' END,
        0,1,CASE WHEN i = 3 THEN ${Date.now()} ELSE 1 END FROM n;
      INSERT INTO event_runs SELECT 'ev','prod',id FROM runs;
      INSERT INTO event_runs SELECT 'secondary','prod',id FROM runs;
    `);
  } finally { db.close(); }
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const base = probe.url.origin;
  const port = String(probe.port);
  probe.stop(true);
  const child = Bun.spawn([join(import.meta.dir, "../../bin/vein"), "--port", port, "--db", path]);
  try {
    for (let i = 0; i < 200; i++) {
      if (child.exitCode !== null) throw new Error("Retention engine exited");
      try { if ((await fetch(base + "/v1/runs/r4100")).status === 404) break; } catch {}
      await Bun.sleep(50);
    }
  } finally { child.kill(); await child.exited; }
  const check = new Database(path, { readonly: true });
  try {
    expect(check.query("SELECT id FROM runs ORDER BY id").values()).toEqual([["r2"], ["r3"]]);
    expect(check.query("SELECT run_id, count(*) FROM event_runs GROUP BY run_id ORDER BY run_id").values())
      .toEqual([["r2", 2], ["r3", 2]]);
  } finally { check.close(); }
}, 15000);

test("scoped bulk endpoints reject missing or malformed filters", async () => {
  for (const action of ["cancel-fn", "replay-failed"]) {
    for (const body of ["{", "{}", '{"env":"preview"}', '{"env":false,"functionId":"test"}', '{"env":"preview","functionId":false}']) {
      const response = await fetch(`${URL}/v1/scoped/runs/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      expect(response.status).toBe(400);
    }
  }
});

test("start and dev keep signing keys out of child arguments", () => {
  const stub = join(tempDir, "check-engine.sh");
  writeFileSync(stub, `#!/bin/sh
case "$*" in *--signing-key*|*fixture-key*) exit 1 ;; esac
test "$VEIN_SIGNING_KEY" = "$EXPECTED_KEY"
`, { mode: 0o700 });
  for (const cmd of ["start", "dev"]) {
    for (const override of [false, true]) {
      const result = Bun.spawnSync([
        process.execPath, join(import.meta.dir, "cli.ts"), cmd,
        ...(override ? ["--signing-key", "fixture-key-override"] : []),
      ], {
        env: {
          ...process.env,
          VEIN_BIN: stub,
          VEIN_SIGNING_KEY: "fixture-key",
          EXPECTED_KEY: override ? "fixture-key-override" : "fixture-key",
        },
      });
      expect(result.exitCode).toBe(0);
    }
  }
});

test("an invalid VEIN_BIN never falls back to another engine", () => {
  const file = join(tempDir, "not-executable");
  writeFileSync(file, "fixture", { mode: 0o600 });
  for (const path of ["", tempDir, file, join(tempDir, "missing")]) {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), "start"], {
      env: { ...process.env, VEIN_BIN: path },
      timeout: 3000,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("VEIN_BIN must point to an executable file");
  }
});

test("vein_diagnose_run summarizes step IDs without exposing memoized values", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return Response.json({
        status: "FAILED",
        steps: req.url.endsWith("/empty") ? {} : { charge: { id: "private" }, retry: false, sleep: null },
      });
    },
  });
  try {
    for (const runId of ["empty", "populated"]) {
      const result = await handleMcpRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "vein_diagnose_run", arguments: { runId } },
      }, server.url.origin);
      expect(result?.result.isError).toBeUndefined();
      expect(JSON.parse(result?.result.content[0].text).completedSteps).toEqual(runId === "empty" ? [] : [
        { id: "charge", hasData: true },
        { id: "retry", hasData: true },
        { id: "sleep", hasData: false },
      ]);
    }
  } finally {
    server.stop(true);
  }
});

test("function resource and tool page a large registry and filter before slicing", async () => {
  const scheduling = {
    throttle: { limit: 1 }, rateLimit: { period: "1m" }, batchEvents: { maxSize: 5 }, singleton: { mode: "skip" },
    idempotency: "event.id", cancelOn: [{ event: "stop" }], priority: { run: "1" }, timeouts: { finish: "2m" },
    hasOnFailure: true, env: "preview",
  };
  const data = Array.from({ length: 641 }, (_, i) => ({
    ...scheduling, id: String(i).padStart(3, "0"), name: i > 638 ? "Special" : "Job", triggers: [{ event: "go", if: "x".repeat(500) }],
  }));
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ data }) });
  try {
    const url = server.url.href;
    const resource = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "resources/read",
      params: { uri: "vein://functions" } }, url);
    const first = JSON.parse(resource?.result.contents[0].text);
    expect(first.total).toBe(641);
    expect(first.data).toHaveLength(25);
    expect(first.data[0]).toEqual({ id: "000", name: "Job", env: "preview", triggers: [{ event: "go" }] });
    const second = await result(first.next.name, first.next.arguments, url);
    expect(second.data[0].id).toBe("025");
    expect(second.data[0]).not.toHaveProperty("throttle");
    const page = await result("vein_list_functions", { search: "SPECIAL", limit: 1 }, url);
    expect(page.data[0]).toMatchObject({ ...scheduling, id: "639" });
    const last = await result("vein_list_functions", { search: "special", cursor: page.nextCursor }, url);
    expect(last.data.map((f: any) => f.id)).toEqual(["640"]);
    expect(last.nextCursor).toBeNull();
  } finally { server.stop(true); }
});

test("send forwards env only as a header and apps expose either SDK spelling", async () => {
  const server = Bun.serve({ port: 0, async fetch(req) {
    if (req.method === "POST") return Response.json({ header: req.headers.get("x-inngest-env"), body: await req.json() });
    return Response.json({ data: [{ sdk: "", sdkVersion: "a" }, { sdk: "b", sdkVersion: "" }] });
  } });
  try {
    const url = server.url.href;
    expect(await result("vein_send_event", { name: "go", env: "pr-1" }, url))
      .toEqual({ header: "pr-1", body: { name: "go", data: {} } });
    expect((await result("vein_send_event", { name: "go" }, url)).header).toBeNull();
    expect((await result("vein_list_apps", {}, url)).data)
      .toEqual([{ sdk: "a", sdkVersion: "a" }, { sdk: "b", sdkVersion: "b" }]);
  } finally { server.stop(true); }
});

test("trigger checks the full registry in the target environment and waits for delayed matches", async () => {
  let polls = 0;
  const server = Bun.serve({ port: 0, fetch(req) {
    if (req.method === "POST") return Response.json({ ids: ["ev"] });
    if (req.url.endsWith("/functions")) return Response.json({ data: [
      ...Array(100).fill({ id: "other", env: "prod", triggers: [{ event: "other" }] }),
      { id: "go", env: "preview", triggers: [{ event: "go" }] },
    ] });
    if (req.url.endsWith("/runs/r")) return Response.json({ id: "r", status: "COMPLETED" });
    const ready = req.url.includes("eventId=") && ++polls === 3;
    return Response.json({ data: ready ? [{ id: "r", status: "COMPLETED" }] : [], nextCursor: null });
  } });
  try {
    const trigger = (name: string) => result("vein_trigger_and_wait", { name, env: "preview", id: "ev", timeoutMs: 1500 }, server.url.href);
    const miss = await trigger("other");
    expect(miss).toMatchObject({ acknowledged: true, matchedFunctions: 0, timedOut: false, runs: [] });
    expect(miss.guidance).toContain("other");
    expect(polls).toBe(1);
    expect((await trigger("go")).runs[0].id).toBe("r");
  } finally { server.stop(true); }
});

test("run lists, CLI and inspection expose optional telemetry and failure lineage", async () => {
  const telemetry = { env: "test", runKind: "onFailure", isFailureHandler: true,
    stepTelemetry: { task: { durationMs: 4 } }, parentRunId: "parent", childRunIds: ["child"] };
  const run = { id: "r", status: "FAILED", functionId: "fn", attempt: 1, maxAttempts: 2, ...telemetry };
  const server = Bun.serve({ port: 0, fetch: req => Response.json(req.url.split("?")[0].endsWith("/runs/r")
    ? run : { data: [run], nextCursor: null }) });
  try {
    const url = server.url.href;
    expect((await result("vein_list_runs", {}, url)).data[0]).toEqual(run);
    expect(await result("vein_inspect_run", { runId: "r" }, url)).toEqual(run);
    expect(await result("vein_inspect_run", { runId: "r", view: "summary" }, url)).toMatchObject({ compact: true, steps: [] });
    const command = Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), "runs", "--url", url], { stdout: "pipe" });
    const output = await new Response(command.stdout).text();
    expect(await command.exited).toBe(0);
    for (const [field, value] of Object.entries(telemetry)) expect(output).toContain(`${field}=${JSON.stringify(value)}`);
  } finally { server.stop(true); }
});

test("641 live registrations are reachable exactly once across compact pages", async () => {
  const functions = Array.from({ length: 641 }, (_, i) => ({
    id: `catalog-job-${i}`, name: `Catalog job ${i}`, triggers: [{ event: `catalog/${i}` }],
  }));
  const registration = await fetch(URL + "/fn/register", {
    method: "POST", body: JSON.stringify({ appName: "catalog", url: "connect://", functions }),
  });
  expect(registration.status).toBe(200);
  const ids = [];
  let cursor: string | undefined;
  do {
    const page = await result("vein_list_functions", { search: "catalog-job-", compact: true, limit: 100, ...(cursor && { cursor }) });
    expect(page.data.length).toBeLessThanOrEqual(100);
    ids.push(...page.data.map((f: any) => f.id));
    cursor = page.nextCursor;
    expect(ids.length).toBeLessThanOrEqual(641);
  } while (cursor);
  expect(ids.sort()).toEqual(functions.map(f => f.id).sort());
});

test("compact discovery tolerates malformed trigger entries", async () => {
  const data = [{ id: "broken", triggers: {} }, { id: "mixed", triggers: [null, 1, { event: "go" }, { cron: "* * * * *" }] }];
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ data }) });
  try {
    const page = await result("vein_list_functions", { compact: true }, server.url.href);
    expect(page.data).toEqual([{ id: "broken", triggers: [] },
      { id: "mixed", triggers: [{ event: "go" }, { cron: "* * * * *" }] }]);
  } finally { server.stop(true); }
});

test("a prod-only listener cannot produce a preview run, even on engines omitting env", async () => {
  const name = "prod-only/start";
  const registration = await fetch(URL + "/fn/register", {
    method: "POST", body: JSON.stringify({ appName: "prod-only", env: "prod", url: "connect://",
      functions: [{ id: "prod-only-fn", triggers: [{ event: name }] }] }),
  });
  expect(registration.status).toBe(200);
  const registry = await result("vein_list_functions", { search: "prod-only-fn" });
  const reply = await result("vein_trigger_and_wait", { name, env: "preview", timeoutMs: 400 });
  expect(reply).toMatchObject({ acknowledged: true, runs: [] });
  if (registry.data[0].env === "prod") expect(reply.matchedFunctions).toBe(0);
  else expect(reply.timedOut).toBe(true);
});

test("function pages break ID ties across environments even if re-sync reverses registry order", async () => {
  const data = [{ id: "job", env: "prod" }, { id: "job", env: "preview" }];
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ data: data.reverse() }) });
  try {
    const first = await result("vein_list_functions", { limit: 1 }, server.url.href);
    const last = await result("vein_list_functions", { cursor: first.nextCursor }, server.url.href);
    expect([first.data[0].env, last.data[0].env]).toEqual(["preview", "prod"]);
  } finally { server.stop(true); }
});

test("registry reads follow opaque engine cursors and reject incomplete or cyclic responses", async () => {
  let next: string | null = null;
  let malformed = false;
  const server = Bun.serve({ port: 0, fetch(req) {
    const url = new globalThis.URL(req.url);
    if (url.pathname === "/v1/apps") return Response.json(malformed ? { data: [null] } : {});
    if (url.searchParams.get("cursor") === "a + b") {
      return Response.json({ data: malformed ? [null] : [{ id: "last" }], nextCursor: next });
    }
    return Response.json({ data: [{ id: "first" }], nextCursor: "a + b" });
  } });
  try {
    const url = server.url.href;
    expect((await result("vein_list_functions", { search: "last" }, url)).data).toEqual([{ id: "last" }]);
    next = "a + b";
    for (malformed of [false, true]) {
      for (const name of ["vein_list_functions", "vein_list_apps"]) {
        const response = await call(name, {}, url);
        expect(response?.result.isError).toBe(true);
        expect(response?.result.content[0].text).toContain("Invalid");
      }
    }
  } finally { server.stop(true); }
});

test("CLI and MCP share durable pause, inclusive rewind and resume on a live engine", async () => {
  const db = new Database(join(tempDir, "mcp.db"));
  const invoke = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), ...args, "--url", URL, "--json"],
      { stdout: "pipe", stderr: "pipe" });
    const output = await new Response(child.stdout).text();
    expect(await new Response(child.stderr).text()).toBe("");
    expect(await child.exited).toBe(0);
    return JSON.parse(output);
  };
  const scope = { env: "dev", functionId: "hold" };
  const rewind = { env: "dev", runId: "terminal", stepId: "chosen", confirm: true };
  const row = (id: string) => db.query("SELECT run_after_ms,steps_json,status FROM runs WHERE id=?").get(id) as any;
  const seed = (id: string, status = "QUEUED", env = "dev") =>
    db.run("INSERT INTO runs(id,env,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,created_at_ms,steps_json) VALUES(?,?,'hold','connect://',?,'{}','[]',?,123,1,?)",
      [id, env, id, status, '{"z":{"data":9007199254740993},"chosen":{"data":2},"a":{"data":3}}']);
  try {
    db.exec("PRAGMA busy_timeout=2000");
    db.run("INSERT INTO functions(env,id,app_id,slug,name,app_url,updated_at_ms) VALUES('dev','hold','app','hold','hold','connect://',1)");
    for (const [path, body] of [
      ["functions/pause", { functionId: "hold" }],
      ["functions/unpause", { ...scope, extra: true }],
      ["runs/terminal/rewind", { env: "dev", stepId: "" }],
    ] as const) {
      expect((await fetch(URL + "/v1/" + path, { method: "POST", body: JSON.stringify(body) })).status).toBe(400);
    }
    db.run("UPDATE functions SET debounce_json='{}' WHERE id='hold'");
    expect((await call("vein_pause_function", { ...scope, confirm: true }))?.result.isError).toBeTrue();
    db.run("UPDATE functions SET debounce_json='' WHERE id='hold'");
    seed("before");
    seed("terminal", "COMPLETED");
    seed("other", "QUEUED", "prod");
    expect(await result("vein_pause_function", { ...scope, dryRun: true })).toMatchObject({ dryRun: true });
    expect(row("before").run_after_ms).toBe(123);
    expect(await invoke("pause", "hold", "--env", "dev")).toEqual({ paused: true });
    seed("after");
    expect(await result("vein_pause_function", { ...scope, confirm: true })).toEqual({ paused: true });
    expect(row("before").run_after_ms).toBeGreaterThan(Date.now());
    expect(row("after").run_after_ms).toBe(row("before").run_after_ms);
    expect(row("other").run_after_ms).toBe(123);
    for (const invalid of [{ env: "prod" }, { stepId: "absent" }, { runId: "before" }])
      expect((await call("vein_rewind_run", { ...rewind, ...invalid }))?.result.isError).toBeTrue();
    expect(row("terminal").status).toBe("COMPLETED");
    expect(await result("vein_rewind_run", rewind)).toEqual({ status: "rewound" });
    expect(row("terminal")).toEqual({ status: "QUEUED", steps_json: '{"z":{"data":9007199254740993}}', run_after_ms: row("before").run_after_ms });
    expect(await result("vein_resume_function", { ...scope, confirm: true })).toEqual({ paused: false });
    expect(row("before").run_after_ms).toBe(123);
    expect(row("after").run_after_ms).toBe(123);
    expect(row("terminal").run_after_ms).toBeLessThanOrEqual(Date.now());
    seed("failed", "FAILED");
    expect(await invoke("rewind", "failed", "--step", "z", "--env", "dev")).toEqual({ status: "rewound" });
    expect(row("failed").steps_json).toBe("{}");
    expect(await result("vein_pause_function", { ...scope, confirm: true })).toEqual({ paused: true });
    expect(await invoke("resume", "hold", "--env", "dev")).toEqual({ paused: false });
  } finally { db.close(); }
});

test("large traces stay compact and log pages resume without gaps under the MCP byte budget", async () => {
  const db = new Database(join(tempDir, "mcp.db"));
  const steps = Object.fromEntries(Array.from({ length: 185 }, (_, i) =>
    ["stage/" + i, { data: "payload".repeat(1600) }]));
  try {
    db.exec("PRAGMA busy_timeout=2000");
    db.run("INSERT INTO runs(id,fn_id,app_url,event_id,event_json,events_json,status,run_after_ms,created_at_ms,steps_json) VALUES('huge','test','connect://','e','{}','[]','COMPLETED',0,1,?)", [JSON.stringify(steps)]);
    db.transaction(() => {
      for (let i = 0; i < 1002; i++)
        db.run("INSERT INTO run_logs(env,run_id,entry) VALUES('prod','huge',?)",
          [JSON.stringify({ ts: i, stepId: "stage/0", level: "info", message: "x".repeat(1000), meta: null })]);
    })();
    const run = await result("vein_inspect_run", { runId: "huge" });
    expect(run.compact).toBeTrue();
    expect(run.totalSteps).toBe(185);
    expect(await result("vein_inspect_run", { runId: "huge", view: "summary" })).toEqual(run);
    expect(await result("vein_inspect_run", { runId: "huge", view: "full" })).toMatchObject({ truncated: true });
    expect(JSON.stringify(run)).not.toContain("payload");
    expect(Buffer.byteLength(JSON.stringify(run))).toBeLessThan(24576);
    expect(await result("vein_inspect_run", { runId: "huge", view: "step", stepId: "stage/1" })).toEqual(steps["stage/1"]);
    const first = await result("vein_inspect_run", { view: "logs", runId: "huge" });
    expect(first.total).toBe(1000);
    expect(first.logs[0].ts).toBe(2);
    expect(first.logs.length).toBeLessThan(50);
    expect(first.truncated).toBeTrue();
    const second = await result("vein_inspect_run", { view: "logs", runId: "huge", cursor: first.nextCursor });
    expect(second.logs[0].ts).toBe(first.logs.at(-1).ts + 1);
    expect((await fetch(URL + "/v1/runs/huge/logs?limit=201")).status).toBe(400);
    const empty = await result("vein_inspect_run", { view: "logs", runId: "huge", level: "error" });
    expect(empty).toMatchObject({ logs: [], total: 0, truncated: true, nextCursor: null });
    db.run("DELETE FROM runs WHERE id='huge'");
    expect(db.query("SELECT count(*) FROM run_logs WHERE run_id='huge'").values()).toEqual([[0]]);
  } finally { db.close(); }
});
