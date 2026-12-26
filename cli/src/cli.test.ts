import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleMcpRequest } from "./mcp.js";

const PORT = 18299;
const URL = `http://127.0.0.1:${PORT}`;
let tempDir: string;
let proc: ReturnType<typeof Bun.spawn>;

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "vein-mcp-"));
  const binPath = join(import.meta.dir, "../../bin/vein");
  proc = Bun.spawn([binPath, "--port", String(PORT), "--db", join(tempDir, "mcp.db"), "--poll-ms", "20"]);
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${URL}/health`)).ok) break;
    } catch {}
    await Bun.sleep(50);
  }
});

afterAll(() => {
  proc?.kill();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Vein MCP Server", () => {
  test("initialize, tools/list, resources/list, and live tool calls", async () => {
    const init = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, URL);
    expect(init?.result.serverInfo.name).toBe("vein-mcp");

    const tools = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, URL);
    expect(tools?.result.tools.length).toBe(19);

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

test("bulk tools require scoped routes and never fall back to a legacy global mutation", async () => {
  const calls: string[] = [];
  const legacy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      calls.push(req.url);
      return Response.json({ error: "Unknown route" }, { status: 404 });
    },
  });
  try {
    for (const name of ["vein_replay_failed", "vein_cancel_function", "vein_cancel_run"]) {
      const request = {
        jsonrpc: "2.0" as const, id: 1, method: "tools/call",
        params: { name, arguments: { functionId: "test", env: "preview" } },
      };
      const rejected = await handleMcpRequest(request, legacy.url.origin);
      expect(rejected?.result.isError).toBe(true);
      const accepted = await handleMcpRequest(request, URL);
      expect(JSON.parse(accepted?.result.content[0].text).count).toBe(0);
    }
    expect(calls).toEqual(["replay-failed", "cancel-fn", "cancel-fn"].map(
      action => `${legacy.url.origin}/v1/scoped/runs/${action}`
    ));
  } finally {
    legacy.stop(true);
  }
});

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

test("bulk CLI accepts equals syntax and rejects ambiguous filters before mutation", async () => {
  const calls: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      calls.push(await req.json());
      return Response.json({ count: 0 });
    },
  });
  const run = (...args: string[]) => Bun.spawn(
    [process.execPath, join(import.meta.dir, "cli.ts"), ...args],
    { env: { ...process.env, VEIN_BASE_URL: server.url.origin }, stderr: "pipe" }
  ).exited;
  try {
    for (const flags of [["--fn"], ["--fn", "--env", "preview"], ["--fn="], ["--env"], ["--env="],
      ["--env", "preview", "--env=prod"], ["--envr", "preview"], ["unexpected"]]) {
      expect(await run("replay", "--failed", ...flags)).toBe(1);
    }
    expect(await run("cancel", "--fn", "payments", "--env")).toBe(1);
    expect(calls).toHaveLength(0);
    expect(await run("replay", "--failed", "--fn=payments", "--env=preview")).toBe(0);
    expect(await run("cancel", "--fn", "payments", "--env=preview")).toBe(0);
    expect(calls).toEqual(Array(2).fill({ functionId: "payments", env: "preview" }));
  } finally {
    server.stop(true);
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

test("MCP rejects ambiguous or invalid mutation filters before contacting the engine", async () => {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return Response.json({ count: 0 });
    },
  });
  try {
    for (const [name, filters] of [
      ["vein_replay_failed", { environment: "preview", functionId: "payments" }],
      ["vein_replay_failed", { env: "preview", functionID: "payments" }],
      ["vein_replay_failed", { functionId: "" }],
      ["vein_replay_failed", { env: " " }],
      ["vein_replay_failed", null],
      ["vein_replay_failed", []],
      ["vein_cancel_function", { functionId: "payments", env: false }],
      ["vein_cancel_function", {}],
      ["vein_cancel_run", { runId: "run", functionId: "payments" }],
      ["vein_cancel_run", { runId: "run", env: "preview" }],
      ["vein_replay_run", { runID: "run" }],
    ]) {
      const result = await handleMcpRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: filters },
      }, server.url.origin);
      expect(result?.result.isError).toBe(true);
    }
    expect(calls).toBe(0);
  } finally {
    server.stop(true);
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
