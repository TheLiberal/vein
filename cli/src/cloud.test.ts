import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tenant = crypto.randomUUID();
const run = { id: "run", status: "FAILED", steps: { charge: { error: { cause: "declined" } } } };
const call = (name: string, args: object = {}) => ({
  method: "tools/call",
  params: { name: "vein_" + name, arguments: args },
});
async function cli(args: string[], env: Record<string, string>, requests: object[] = []) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), ...args], {
    env: { PATH: process.env.PATH, ...env },
    stdin: Buffer.from(
      requests.map((req, id) => JSON.stringify({ jsonrpc: "2.0", id, ...req })).join("\n") + "\n",
    ),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  return { code: await proc.exited, stdout, stderr };
}

test("live tools share tenant auth, including metrics, pagination, polling and writes", async () => {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (
        req.headers.get("authorization") !== "Bearer test-secret" ||
        req.headers.get("x-vein-tenant-id") !== tenant
      )
        return new Response(null, { status: 401 });
      const path = new URL(req.url).pathname;
      seen.push(path);
      if (path === "/metrics") return new Response("total 42");
      if (path === "/e/cloud") return Response.json({ ids: [(await req.json()).id] });
      if (path === "/v1/runs/run/logs") return Response.json({ logs: [], total: 0, truncated: false, nextCursor: null });
      if (path === "/v1/runs/run") return Response.json(run);
      return Response.json({ data: [run], nextCursor: null });
    },
  });
  try {
    const env = {
      VEIN_CLOUD_URL: server.url.origin,
      VEIN_CLOUD_TOKEN: "test-secret",
      VEIN_CLOUD_TENANT_ID: tenant,
      VEIN_ADMIN_TOKEN: "wrong",
      VEIN_EVENT_KEY: "local-key",
    };
    const id = { runId: "run" },
      write = { confirm: true };
    const requests = [
      call("status"),
      call("metrics"),
      call("list_apps"),
      call("list_functions"),
      call("sync_app", { url: "https://example.com", ...write }),
      call("send_event", { name: "go", ...write }),
      call("list_events"),
      call("list_runs"),
      call("inspect_run", id),
      call("replay_run", { ...id, ...write }),
      call("replay_failed", { dryRun: true }),
      call("cancel_run", { ...id, ...write }),
      call("realtime_publish", { channel: "a", topic: "b", data: {}, ...write }),
      call("search_runs", { query: "x" }),
      call("delete_env", { env: "dev", dryRun: true }),
      call("wait_for_run", id),
      call("trigger_and_wait", { name: "go", ...write }),
      call("cancel_function", { functionId: "fn", dryRun: true }),
      call("diagnose_run", id),
      call("pause_function", { functionId: "fn", ...write }),
      call("resume_function", { functionId: "fn", ...write }),
      call("rewind_run", { ...id, stepId: "charge", ...write }),
      call("cancel_run", { ...id, dryRun: true }),
      call("inspect_run", { ...id, view: "logs" }),
      call("cancel_run", id),
      { method: "tools/list" },
    ];
    const result = await cli(["mcp", "--url", server.url.origin], env, requests);
    expect(result.code).toBe(0);
    const replies = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.id - b.id);
    expect(replies).toHaveLength(requests.length);
    for (const r of replies.slice(0, 24)) {
      expect(r.error).toBeUndefined();
      expect(r.result.isError).toBeFalsy();
    }
    expect(JSON.parse(replies[18].result.content[0].text)).toMatchObject({
      failingStep: "charge",
      cause: "declined",
    });
    expect(replies[24].error.code).toBe(-32602);
    expect(replies[25].result.tools).toHaveLength(23);
    for (const path of ["/v1/functions/pause", "/v1/functions/unpause", "/v1/runs/run/rewind"])
      expect(seen).toContain(path);
    expect(seen.filter((path) => path.endsWith("/cancel"))).toHaveLength(1);
    expect(seen.filter((path) => path === "/e/cloud")).toHaveLength(2);
  } finally {
    server.stop(true);
  }
});

test("private login, verified non-clobbering pull and offline inspection", async () => {
  const HOME = mkdtempSync(join(tmpdir(), "vein-login-"));
  const db = new Database(":memory:");
  db.run(
    "create table runs(id,env,fn_id,status,attempt,max_attempts,run_after_ms,event_id,event_json,output_json,error_json,steps_json,step_telemetry,waiting_child_id,origin_parent_id,is_failure_run)",
  );
  db.run("insert into runs values('run','prod','hello','WAITING',0,1,1,'ev','{}','null','','{}','','','',0)");
  db.run("insert into runs values('child','prod','cleanup','FAILED',0,1,1,'ev','{}',NULL,'','{}','','','run',1)");
  db.run("create table event_waiters(run_id,event_name,step_id,expires_at_ms)");
  db.run("insert into event_waiters values('run','payment','step',100)");
  const data = db.serialize();
  db.close();
  let bad = false;
  let short = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.headers.get("authorization") !== "Bearer secret" || new URL(req.url).pathname !== "/v1/snapshot")
        return new Response(null, { status: 403 });
      const bytes = short ? Buffer.from("SQLite format 3") : data;
      return new Response(bytes, {
        headers: { "X-Vein-SHA256": bad ? "wrong" : new Bun.CryptoHasher("sha256").update(bytes).digest("hex") },
      });
    },
  });
  try {
    const env = { HOME, VEIN_CLOUD_URL: server.url.origin };
    const file = join(HOME, "production.db");
    const login = await cli(["login"], { ...env, VEIN_TENANT_ID: tenant, VEIN_CLOUD_TOKEN: "secret" });
    expect(login.code).toBe(0);
    expect(login.stdout + login.stderr).not.toContain("secret");
    expect(statSync(join(HOME, ".config/vein/credentials.json")).mode & 0o777).toBe(0o600);
    const pull = (path: string) => cli(["pull", "--out", path], env);
    expect((await pull(file)).code).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await pull(file)).code).toBe(1);
    writeFileSync(file + "2-wal", "");
    expect((await pull(file + "2")).code).toBe(1);
    bad = true;
    expect((await pull(file + "3")).code).toBe(1);
    expect(existsSync(file + "3")).toBeFalse();
    bad = false;
    short = true;
    expect((await pull(file + "4")).code).toBe(1);
    expect(existsSync(file + "4")).toBeFalse();
    expect((await cli(["send", "go", "--snapshot", file], env)).stderr).toContain("only with");
    expect((await cli(["runs", "--snapshot", file], env)).stdout).toContain("hello");
    const offline = await cli(["mcp", "--snapshot", file], { ...env, VEIN_CLOUD_URL: "invalid" }, [
      call("diagnose_run", { runId: "run" }),
      call("cancel_run", { runId: "run" }),
      call("search_runs", { query: "hello{" }),
      call("inspect_run", { runId: "child" }),
      call("list_runs"),
    ]);
    const results = offline.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.id - b.id);
    const parsed = (i: number) => JSON.parse(results[i].result.content[0].text);
    expect(parsed(0).childRunIds).toEqual(["child"]);
    expect(parsed(2).data).toEqual([]);
    expect(parsed(3)).toMatchObject({ isFailureHandler: true, runKind: "failure", parentRunId: "run" });
    expect(parsed(4).data).toHaveLength(2);
    expect(offline.stdout).toContain("waitForEvent: payment");
    expect(offline.stdout).toContain("Unsupported offline operation");
  } finally {
    server.stop(true);
    rmSync(HOME, { recursive: true });
  }
});

test("diagnosis distinguishes caught errors and checks observed concurrency", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const fn = { env: "prod", functionId: "billing" };
      if (path === "/v1/runs/caught")
        return Response.json({
          ...run,
          id: "caught",
          error: { message: "handler crash" },
          stepTelemetry: [{ id: "charge", op: "StepError" }],
        });
      if (path === "/v1/runs/queued") return Response.json({ ...fn, status: "QUEUED" });
      if (path === "/v1/functions")
        return Response.json({ data: [{ id: "billing", env: "prod", concurrency: { limit: 1 } }] });
      if (!new URL(req.url).searchParams.has("cursor"))
        return Response.json({
          data: [{ ...fn, functionId: "billing-other", status: "RUNNING" }],
          nextCursor: "123",
        });
      return Response.json({ data: [{ ...fn, status: "RUNNING" }], nextCursor: null });
    },
  });
  try {
    const result = await cli(
      ["mcp", "--url", server.url.origin],
      {},
      ["caught", "queued"].map((runId) => call("diagnose_run", { runId })),
    );
    const replies = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(JSON.parse(line).result.content[0].text));
    expect(replies.find((r) => r.runId === "caught")).toMatchObject({ failingStep: null, cause: "handler crash" });
    expect(replies.find((r) => r.runId === "queued").blockingReason).toContain("concurrency limit reached");
  } finally {
    server.stop(true);
  }
});

test("saved credentials stay on their origin and metrics refuses redirects", async () => {
  const HOME = mkdtempSync(join(tmpdir(), "vein-target-"));
  const seen: (string | null)[] = [];
  const local = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      seen.push(req.headers.get("authorization"));
      return Response.json({});
    },
  });
  const remote = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.redirect(local.url.href);
    },
  });
  try {
    const env = { HOME, VEIN_CLOUD_URL: remote.url.origin };
    expect((await cli(["login"], { ...env, VEIN_CLOUD_TOKEN: "private", VEIN_TENANT_ID: tenant })).code).toBe(0);
    const result = await cli(["mcp", "--url", remote.url.origin], env, [call("metrics")]);
    expect(JSON.parse(result.stdout).result.isError).toBeTrue();
    expect(
      (await cli(["status", "--url", local.url.origin], { ...env, VEIN_CLOUD_URL: local.url.origin })).code,
    ).toBe(1);
    expect((await cli(["status", "--url", local.url.origin], env)).code).toBe(0);
    expect(seen).toEqual([null]);
  } finally {
    local.stop(true);
    remote.stop(true);
    rmSync(HOME, { recursive: true });
  }
});

test("Cloud CLI validates targets before sending and prefers the primary tenant variable", async () => {
  const received: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      received.push([req.method, new URL(req.url).pathname, req.headers.get("authorization"),
        req.headers.get("x-vein-tenant-id"), await req.json()]);
      return Response.json({ status: "rewound" });
    },
  });
  const env = { VEIN_BASE_URL: server.url.origin, VEIN_CLOUD_URL: server.url.origin,
    VEIN_CLOUD_TOKEN: "writer", VEIN_CLOUD_TENANT_ID: tenant };
  try {
    for (const args of [
      ["pause"], ["resume", "fn", "--en", "dev"], ["pause", "fn", "--env", "dev", "--env", "prod"],
      ["rewind", "run"], ["rewind", "../run", "s"], ["rewind", "run", "--step", " "],
      ["rewind", "run", "s", "--step", "other"], ["resume", "fn", "--step", "s"],
    ]) expect((await cli(args, env)).code).toBe(1);
    expect(received).toEqual([]);
    const primary = crypto.randomUUID();
    const res = await cli(["rewind", "run", "step/1", "--json"], { ...env, VEIN_TENANT_ID: primary });
    expect(JSON.parse(res.stdout)).toEqual({ status: "rewound" });
    expect((await cli(["pause", "fn", "--env", "dev"], env)).code).toBe(0);
    expect(received).toEqual([
      ["POST", "/v1/runs/run/rewind", "Bearer writer", primary, { env: "prod", stepId: "step/1" }],
      ["POST", "/v1/functions/pause", "Bearer writer", tenant, { env: "dev", functionId: "fn" }],
    ]);
  } finally { server.stop(true); }
});

test("single key selects Cloud for CLI and MCP, including previews and comparison",async () => {
  const key = "vein_ro_"+tenant+"_"+"a".repeat(43);
  const seen:string[]=[];
  const server = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    expect(req.headers.get("authorization")).toBe("Bearer "+key);
    expect(req.headers.get("x-vein-tenant-id")).toBe(tenant);
    const path = new URL(req.url).pathname;
    seen.push(path);
    if(req.method==="POST") {
      expect(path.startsWith("/v1/preview/")).toBeTrue();
      expect(await req.json()).toEqual({functionId:"fn",env:"dev"});
    }
    return Response.json(run);
  }});
  try {
    const env = {VEIN_API_KEY:key,VEIN_CLOUD_URL:server.url.origin};
    for (const cmd of [["envs"],["webhooks"],["apps"],["diff","a","b"],["replay","--failed","--dry-run","--fn","fn","--env","dev"],["cancel","--fn","fn","--env","dev","--dry-run"]])
      expect((await cli(cmd,env)).code).toBe(0);
    const mcp = await cli(["mcp"],env,[call("diff_runs",{runA:"a",runB:"b"})]);
    expect(JSON.parse(JSON.parse(mcp.stdout).result.content[0].text).status).toEqual(["FAILED","FAILED"]);
    expect(seen.slice(0,3)).toEqual(["/v1/envs","/v1/webhooks","/v1/apps"]);
    expect(seen.filter(path=>path.startsWith("/v1/preview/"))).toEqual(["/v1/preview/replay-failed","/v1/preview/cancel-fn"]);
    expect(seen.filter(path=>path.startsWith("/v1/runs/"))).toHaveLength(4);
  } finally {server.stop(true);}
});
